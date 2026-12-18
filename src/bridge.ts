import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { join } from "node:path";
import { extractDiffFromToolResult } from "./cli/ansi.js";
import { formatTokenCount } from "./context.js";
import { getWorkspaceDataDir } from "./fs-util.js";
import { log } from "./logger.js";
import { reasoningLabel } from "./reasoning.js";
import { readUploads } from "./run.js";
import { ConversationStore } from "./services/conversations.js";
import { AgentSession, type SessionDeps, type SessionOverrides, type SessionQuestion, type SessionState } from "./session.js";
import type { AppConfig, StreamEvent } from "./types.js";

/**
 * The session behind the Rust interface (`tela/`): one JSON object per line, commands on stdin
 * and events on stdout. The interface starts this process and owns its life: when stdin closes
 * (the interface quit, crashed or was killed) the turn is cancelled, saved and everything ends.
 *
 * Commands: send, steer, cancel, answer. Events: see `BridgeEvent`.
 */
export type BridgeCommand =
  | { type: "send"; text: string; files?: string[] }
  | { type: "steer"; text: string }
  | { type: "cancel" }
  /** `id` names the question being answered: an answer to another one is refused. */
  | { type: "answer"; id: number; text: string };

export type BridgeEvent =
  | {
      type: "state";
      /** False while the tools and MCP servers are still being connected. */
      ready: boolean;
      model: string;
      reasoning: string;
      mode: string;
      agent: string | null;
      bypass: boolean;
      tokens: string;
      conversation: string | null;
    }
  | ({ type: "question"; id: number } & SessionQuestion)
  | { type: "question_closed"; id: number }
  | { type: "turn_start" }
  | { type: "turn_end"; cancelled: boolean }
  /** The model finished one response: text that comes later is another one. */
  | { type: "response_end" }
  | { type: "tool_result"; id: string; name: string; result: string; isError: boolean; diff?: string }
  | Extract<StreamEvent, { type: "thinking" | "text" | "tool_call" | "tool_output" | "tool_progress" | "retry" | "compact" }>
  | { type: "error"; message: string }
  | { type: "note"; text: string };

export interface BridgeOptions {
  resumeId?: string;
  input?: Readable;
  output?: Writable;
  /** Replaceable in tests. */
  deps?: SessionDeps;
}

const MAX_RESULT_CHARS = 50_000;
const CANCEL_RETRY_MS = 100;
const CLOSE_TIMEOUT_MS = 5_000;

/** Calls `onLine` for each line. Not `readline`: it also breaks at U+2028, which JSON leaves as is. */
export function readLines(input: Readable, onLine: (line: string) => void): void {
  const decoder = new StringDecoder("utf8");
  let rest: string[] = [];
  input.on("data", (chunk: Buffer | string) => {
    const parts = (typeof chunk === "string" ? chunk : decoder.write(chunk)).split("\n");
    for (const part of parts.slice(0, -1)) {
      const line = rest.join("") + part;
      rest = [];
      if (line.trim()) onLine(line);
    }
    rest.push(parts[parts.length - 1]!);
  });
}

/** Paths of the diff header as the user knows them: relative to the folder the session is in. */
function shortPath(line: string, mark: string, path: string): string {
  const root = `${process.cwd()}/`;
  return path.startsWith(root) ? `${mark} ${path.slice(root.length)}` : line;
}

/** Serves one session until the interface goes away. */
export async function runBridge(config: AppConfig, overrides: SessionOverrides = {}, opts: BridgeOptions = {}): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output: Writable = opts.output ?? process.stdout;
  let gone = false;
  const send = (event: BridgeEvent) => {
    // Text cut in the middle of an emoji is not valid Unicode, and the interface would have to
    // refuse the whole message.
    if (!gone) output.write(`${JSON.stringify(event, (_key, value: unknown) => (typeof value === "string" ? value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD") : value))}\n`);
  };

  let nextId = 1;
  let open: { id: number; source: SessionQuestion; answer: (text: string) => boolean } | null = null;
  const show = (source: SessionQuestion | null, answer: (text: string) => boolean) => {
    if ((open?.source ?? null) === source) return;
    if (open) send({ type: "question_closed", id: open.id });
    open = source ? { id: nextId++, source, answer } : null;
    if (open) send({ type: "question", id: open.id, ...open.source });
  };

  /** A question of the bridge itself, before the session can ask any. */
  let asking = false;
  let refuse: (() => void) | undefined;
  const session = new AgentSession(config, overrides, {
    store: new ConversationStore(join(getWorkspaceDataDir(process.cwd()), "sessions")),
    ...opts.deps,
    interactive: true,
    confirmProjectMcp: (proposal) =>
      new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          asking = false;
          show(null, () => false);
          resolve(ok);
        };
        refuse = () => finish(false);
        asking = true;
        const servers = proposal.servers.map((s) => `- ${s.name}: ${s.summary}`).join("\n");
        show(
          {
            question: `O projeto traz servidores MCP ainda não aprovados. Confiar e conectar?\n${proposal.path}\n${servers}`,
            options: ["Sim", "Não"],
            shortcuts: [{ key: "S", value: "Sim" }, { key: "N", value: "Não" }],
          },
          (text) => {
            const yes = /^(1|s|sim)$/i.test(text.trim());
            if (!yes && !/^(2|n|n[aã]o)$/i.test(text.trim())) return false;
            finish(yes);
            return true;
          }
        );
      }),
  });

  let ready = false;
  let lastState = "";
  const sendState = (state: SessionState) => {
    const event: BridgeEvent = {
      type: "state",
      ready,
      model: state.model,
      reasoning: reasoningLabel(state.reasoning, state.model),
      mode: state.mode,
      agent: state.agent ?? null,
      bypass: Boolean(state.bypassPermissions),
      tokens: formatTokenCount(state.apiTokens || state.estimatedTokens),
      conversation: state.conversationId,
    };
    const text = JSON.stringify(event);
    if (text === lastState) return;
    lastState = text;
    send(event);
  };

  let lastError: string | null = null;
  let failed = false;
  session.subscribe((state) => {
    if (state.error && state.error !== lastError) {
      failed = true;
      send({ type: "error", message: state.error });
    }
    lastError = state.error;
    sendState(state);
    if (!asking) show(state.question, (text) => session.answer(text));
  });

  let streamed = "";
  /** First half of an emoji the provider split between two chunks: goes with the next one. */
  let half = "";
  const whole = (text: string): string => {
    const all = half + text;
    half = /[\uD800-\uDBFF]$/.test(all) ? all.slice(-1) : "";
    return half ? all.slice(0, -1) : all;
  };
  session.onStreamEvent((ev) => {
    switch (ev.type) {
      case "text":
        streamed += ev.text;
        send({ ...ev, text: whole(ev.text) });
        break;
      case "thinking":
        send({ ...ev, text: whole(ev.text) });
        break;
      case "tool_call":
      case "tool_output":
      case "tool_progress":
      case "compact":
      case "retry":
        send(ev);
        break;
      case "tool_result": {
        const diff = /^(edit_file|apply_patch|write_file)$/.test(ev.name) && !ev.isError ? extractDiffFromToolResult(ev.result)?.replace(/^(---|\+\+\+) (.*)$/gm, shortPath) : undefined;
        const result = ev.result.length > MAX_RESULT_CHARS ? `${ev.result.slice(0, MAX_RESULT_CHARS)}\n[... cortado na tela]` : ev.result;
        send({ type: "tool_result", id: ev.id, name: ev.name, result, isError: ev.isError, ...(diff ? { diff } : {}) });
        break;
      }
      case "usage":
        send({ type: "response_end" });
        break;
      // `error` arrives through the state, together with the failures that have no event.
    }
  });

  let busy = false;
  let cancelled = false;
  /** Sent while no turn could take it: goes as the next message. */
  let waiting: { text: string; files: string[] }[] = [];

  const runTurn = async (text: string, files: string[]): Promise<void> => {
    send({ type: "turn_start" });
    streamed = "";
    failed = false;
    cancelled = false;
    await started;
    if (!cancelled) {
      try {
        await session.send(text, await readUploads(files));
      } catch (e) {
        failed = true;
        send({ type: "error", message: e instanceof Error ? e.message : String(e) });
      }
      // Notices that close a turn (an empty answer, the output limit) are only in the message.
      const last = session.getState().messages.at(-1);
      const shown = streamed.trim();
      if (!failed && !cancelled && last?.role === "assistant" && last.content.startsWith(shown) && last.content.length > shown.length) {
        send({ type: "response_end" });
        send({ type: "text", text: last.content.slice(shown.length).trimStart() });
      }
    }
    send({ type: "turn_end", cancelled });
  };

  const enqueue = (text: string, files: string[] = []) => {
    waiting.push({ text, files });
    if (busy) return;
    busy = true;
    void (async () => {
      while (waiting.length && !gone) {
        const batch = waiting.splice(0);
        await runTurn(batch.map((m) => m.text).join("\n\n"), batch.flatMap((m) => m.files));
      }
      busy = false;
    })();
  };

  const cancel = () => {
    cancelled = true;
    waiting = [];
    // A turn still preparing (attachments, hooks) has nothing to abort yet: insist until it ends.
    const insist = () => {
      if (!busy || !cancelled || gone) return;
      session.cancel();
      setTimeout(insist, CANCEL_RETRY_MS);
    };
    insist();
  };

  const onCommand = (line: string) => {
    let command: BridgeCommand;
    try {
      command = JSON.parse(line) as BridgeCommand;
    } catch {
      void log("warn", "Mensagem invalida da tela ignorada");
      return;
    }
    switch (command?.type) {
      case "send":
        enqueue(String(command.text ?? ""), Array.isArray(command.files) ? command.files.map(String) : []);
        break;
      case "steer":
        // Once the answer ended `steer` still accepts the text, but only the next turn would see
        // it; and a cancelled turn throws away what it was holding.
        if (cancelled || !session.getState().streaming || !session.steer(String(command.text ?? ""))) enqueue(String(command.text ?? ""));
        break;
      case "cancel":
        cancel();
        break;
      case "answer":
        if (open?.id !== command.id) send({ type: "note", text: "Essa resposta chegou tarde: a pergunta já tinha sido encerrada." });
        else open.answer(String(command.text ?? ""));
        break;
    }
  };

  const finished = new Promise<void>((resolve) => {
    const finish = () => resolve();
    input.once("end", finish);
    input.once("close", finish);
    input.once("error", finish);
    output.once("error", finish);
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.once(signal, finish);
  });

  const started = (async () => {
    try {
      await session.loadConversations();
      if (opts.resumeId && !(await session.resumeConversation(opts.resumeId))) {
        send({ type: "error", message: `Conversa "${opts.resumeId}" não encontrada neste projeto.` });
      }
      sendState(session.getState());
      await session.start();
    } catch (e) {
      send({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
    ready = true;
    sendState(session.getState());
  })();

  readLines(input, onCommand);
  await finished;
  gone = true;
  refuse?.();
  session.cancel();
  await Promise.race([
    Promise.allSettled([session.close(), session.killAllBackgroundTasks()]),
    new Promise((done) => setTimeout(done, CLOSE_TIMEOUT_MS)),
  ]);
}
