import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { join, sep } from "node:path";
import { createStyler, extractDiffFromToolResult } from "./cli/ansi.js";
import { handleSlashCommand, SLASH_COMMANDS } from "./cli/commands.js";
import { loadCommands } from "./commands.js";
import { formatTokenCount } from "./context.js";
import { getWorkspaceDataDir } from "./fs-util.js";
import { log } from "./logger.js";
import { isWindows, terminationSignals } from "./platform.js";
import { reasoningLabel, reasoningOptions } from "./reasoning.js";
import { readUploads } from "./run.js";
import { ConversationStore, type ToolActivity } from "./services/conversations.js";
import { AgentSession, WAKEUP_PREFIX, type SessionDeps, type SessionOverrides, type SessionQuestion, type SessionState, type UIMessage } from "./session.js";
import { REASONING_LEVELS, type AppConfig, type StreamEvent, type TodoItem } from "./types.js";
import { MODES } from "./modes.js";
import { CHAT_MODELS, isChatModel } from "./providers/catalog.js";
import { passiveUpdateNotice } from "./update.js";

/**
 * The session behind the Rust interface (`tela/`): one JSON object per line, commands on stdin
 * and events on stdout. The interface starts this process and owns its life: when stdin closes
 * (the interface quit, crashed or was killed) the turn is cancelled, saved and everything ends.
 *
 * The slash commands are the ones of the CLI (`cli/commands.ts`), run here; the interface only
 * shows what they write, colors included. Events: see `BridgeEvent`.
 */
export type BridgeCommand =
  | { type: "send"; text: string; files?: string[] }
  | { type: "steer"; text: string }
  | { type: "cancel" }
  /** `id` names the question being answered: an answer to another one is refused. */
  | { type: "answer"; id: number; text: string }
  /** A slash command; `id` comes back in what it writes. `columns` is the width to wrap at. */
  | { type: "command"; id: number; text: string; columns?: number; files?: string[] }
  | { type: "cycle"; what: "mode" }
  | { type: "set"; what: keyof Choices; value: string }
  /** Asks for the saved conversations: `conversations` comes back. */
  | { type: "list_conversations" };

/** One value of a list to choose from; `hint` goes beside it. */
export interface Choice {
  value: string;
  label: string;
  hint?: string;
}

export interface Choices {
  /** The levels the current model takes. */
  reasoning: Choice[];
  model: Choice[];
  mode: Choice[];
}

const MODE_HINTS: Record<(typeof MODES)[number], string> = {
  programação: "foco em código",
  sistema: `foco em scripts, serviços e configuração do ${isWindows() ? "Windows" : "Linux"}`,
  plano: "somente leitura: analisa e propõe, sem alterar nada",
};

export interface CommandItem {
  name: string;
  hint: string;
  /** Useless without an argument: choosing it must not run it yet. */
  needsArgument?: boolean;
  /** Names that can be completed as `nome=`. */
  args?: { name: string; hint: string }[];
}

/** What the interface had chosen in an engine that died, for the one that takes its place. */
export interface BridgeRestore {
  model?: string;
  level?: string;
  mode?: string;
  agent?: string | null;
  bypass?: boolean;
}

export type ConversationItem =
  | { type: "message"; role: "user" | "assistant"; text: string; reasoning?: string }
  | { type: "note"; text: string }
  | { type: "tool"; id: string; name: string; args: string; result?: string; isError?: boolean; diff?: string };

export type BridgeEvent =
  | {
      type: "state";
      /** False while the tools and MCP servers are still being connected. */
      ready: boolean;
      model: string;
      reasoning: string;
      /** What `/reasoning` takes; `reasoning` is how it is shown. */
      level: string;
      choices: Choices;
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
  | { type: "note"; text: string }
  /** The saved ones, newest first; `value` is the id `/resume` takes. */
  | { type: "conversations"; items: Choice[] }
  /** What the interface offers after `/`. */
  | { type: "commands"; items: CommandItem[] }
  /** `text` may have colors (SGR sequences). */
  | { type: "command_output"; id: number; text: string; diff?: string }
  | { type: "command_end"; id: number }
  /** The conversation open now. From a command (`id`), it replaces what came before the command. */
  | { type: "conversation"; id?: number; items: ConversationItem[] }
  | {
      type: "panel";
      todos: Pick<TodoItem, "content" | "status">[];
      tasks: { id: string; type: string; description: string }[];
      tools: number;
      skills: number;
      /** Null while they are still connecting. */
      mcp: { server: string; tools: number; error?: string; disabled?: boolean }[] | null;
    };

export interface BridgeOptions {
  resumeId?: string;
  continueLatest?: boolean;
  restore?: BridgeRestore;
  input?: Readable;
  output?: Writable;
  /** Replaceable in tests. */
  deps?: SessionDeps;
}

const MAX_RESULT_CHARS = 50_000;
/** In a reopened conversation each tool shows less: hundreds of them arrive at once. */
const MAX_REPLAY_CHARS = 5_000;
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
  const root = `${process.cwd()}${sep}`;
  return path.startsWith(root) ? `${mark} ${path.slice(root.length).replaceAll(sep, "/")}` : line;
}

function toolDiff(name: string, result: string): string | undefined {
  if (!/^(edit_file|apply_patch|write_file)$/.test(name)) return undefined;
  return extractDiffFromToolResult(result)?.replace(/^(---|\+\+\+) (.*)$/gm, shortPath);
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n[... cortado na tela]` : text);

/** Messages and tools in the order they happened. */
export function conversationItems(messages: UIMessage[], activities: ToolActivity[]): ConversationItem[] {
  const items: ConversationItem[] = [];
  const tools = (check: (a: ToolActivity) => boolean) => {
    for (const a of activities.filter(check)) {
      const diff = a.result !== undefined && !a.isError ? toolDiff(a.name, a.result) : undefined;
      items.push({
        type: "tool",
        id: a.id,
        name: a.name,
        args: a.args.length > MAX_REPLAY_CHARS ? JSON.stringify({ cortado: a.args.slice(0, 200) }) : a.args,
        ...(a.result !== undefined ? { result: clip(a.result, MAX_REPLAY_CHARS) } : {}),
        ...(a.isError ? { isError: true } : {}),
        ...(diff ? { diff } : {}),
      });
    }
  };
  messages.forEach((m, index) => {
    tools((a) => a.afterMessage === index);
    if (m.role === "user" && m.content.startsWith(WAKEUP_PREFIX)) items.push({ type: "note", text: wakeupNote(m.content) });
    else items.push({ type: "message", role: m.role, text: m.content, ...(m.reasoning ? { reasoning: m.reasoning } : {}) });
  });
  tools((a) => a.afterMessage >= messages.length);
  return items;
}

/** Commands that only look at things, or that a running answer does not mind. */
function worksDuringTurn(text: string): boolean {
  const [name = "", first = ""] = text.trim().toLowerCase().split(/\s+/);
  if (name === "/mcp") return !/^(reconnect|restart|on|off|enable|disable)$/.test(first);
  if (name === "/model" || name === "/doctor") return !first;
  return /^\/(help|h|cost|tasks|permissions|hooks|skills|logs|conversations|list|commands)$/.test(name);
}

/** The line shown when a background task ends and wakes the agent. */
function wakeupNote(text: string): string {
  const task = /tarefa em background (\S+)\] \S+ — (.*)/.exec(text.split("\n")[0]!);
  return task ? `Tarefa em segundo plano ${task[1]}: ${clip(task[2]!, 200)}` : clip(text.replace(/\s+/g, " "), 200);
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
  /** Last event of each kind that only goes out when it changes. */
  const lastSent = new Map<string, string>();
  const sendChanged = (event: BridgeEvent) => {
    const text = JSON.stringify(event);
    if (lastSent.get(event.type) === text) return;
    lastSent.set(event.type, text);
    send(event);
  };
  const choicesFor = ({ model }: SessionState): Choices => {
    const { subagent, compaction } = session.config.modelProfiles ?? {};
    // A model outside the tested ones can be in use: it goes first.
    const models = CHAT_MODELS.includes(model) ? CHAT_MODELS : [model, ...CHAT_MODELS];
    return {
      reasoning: reasoningOptions(model).map((value) => ({ value, label: reasoningLabel(value, model) })),
      model: models.map((value) => {
        const roles = [value === subagent && "subagentes", value === compaction && "compactação"].filter(Boolean);
        return { value, label: value, ...(roles.length ? { hint: `perfil: ${roles.join(", ")}` } : {}) };
      }),
      mode: MODES.map((value) => ({ value, label: value, hint: MODE_HINTS[value] })),
    };
  };
  const sendState = (state: SessionState) => {
    const event: BridgeEvent = {
      type: "state",
      ready,
      model: state.model,
      reasoning: reasoningLabel(state.reasoning, state.model),
      level: state.reasoning,
      choices: choicesFor(state),
      mode: state.mode,
      agent: state.agent ?? null,
      bypass: Boolean(state.bypassPermissions),
      tokens: formatTokenCount(state.apiTokens || state.estimatedTokens),
      conversation: state.conversationId,
    };
    sendChanged(event);
    sendChanged({
      type: "panel",
      todos: state.todos.map(({ content, status }) => ({ content, status })),
      tasks: state.backgroundTasks.map(({ id, type, description }) => ({ id, type, description })),
      tools: state.toolCount,
      skills: state.skillCount,
      mcp: session.mcpStatus()?.map(({ server, tools, error, disabled }) => ({ server, tools, error, disabled })) ?? null,
    });
  };

  const sendCommands = async () => {
    const custom = await loadCommands(session.cwd, { reserved: SLASH_COMMANDS.map((c) => c.name) }).catch(() => []);
    sendChanged({
      type: "commands",
      items: [
        ...SLASH_COMMANDS,
        ...custom.map((c) => ({
          name: `/${c.name}`,
          hint: c.description ?? "comando do usuário",
          ...(c.prompt.includes("$ARGUMENTS") ? { needsArgument: true } : {}),
        })),
        ...session.mcpPrompts().map((p) => ({
          name: `/mcp:${p.server}:${p.name}`,
          hint: p.description || "prompt MCP",
          needsArgument: (p.arguments ?? []).some((a) => a.required),
          args: (p.arguments ?? []).map((a) => ({
            name: a.name,
            hint: [a.required ? "obrigatório" : "opcional", a.description].filter(Boolean).join(" — "),
          })),
        })),
      ],
    });
  };

  const sendConversations = async () => {
    try {
      await session.loadConversations();
    } catch (e) {
      send({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
    const when = (date: string) => new Date(date).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
    send({
      type: "conversations",
      items: session.getState().conversations.map((c) => ({ value: c.id, label: c.title, hint: `${when(c.updatedAt)} · ${c.messageCount} msgs` })),
    });
  };

  /** One thing at a time: turns, and the commands that cannot run beside one. */
  let running: "turn" | "command" | null = null;
  let working = false;
  let lastError: string | null = null;
  let failed = false;
  let tasks = new Map<string, string>();
  session.subscribe((state) => {
    // Idle, the wakeup tells it; in the middle of a turn only the model is told.
    const still = new Map(state.backgroundTasks.map((t) => [t.id, t.description]));
    if (running === "turn") for (const [id, what] of tasks) if (!still.has(id)) send({ type: "note", text: `Tarefa em segundo plano terminou: ${clip(what, 200)}` });
    tasks = still;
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
        const diff = ev.isError ? undefined : toolDiff(ev.name, ev.result);
        send({ type: "tool_result", id: ev.id, name: ev.name, result: clip(ev.result, MAX_RESULT_CHARS), isError: ev.isError, ...(diff ? { diff } : {}) });
        break;
      }
      case "usage":
        send({ type: "response_end" });
        break;
      // `error` arrives through the state, together with the failures that have no event.
    }
  });

  type Turn = { kind: "turn"; text: string; files: string[]; automatic?: boolean };
  type Command = { kind: "command"; id: number; text: string; files: string[]; columns?: number };
  let cancelled = false;
  let waiting: (Turn | Command)[] = [];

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

  const runCommand = async ({ id, text, files, columns }: Command): Promise<void> => {
    await started;
    let written = "";
    let diff: string | undefined;
    const before = session.getState().messages;
    const styler = createStyler(true);
    let result: Awaited<ReturnType<typeof handleSlashCommand>> = "handled";
    try {
      result = await handleSlashCommand(text, {
        session,
        write: (t) => void (written += t),
        clearScreen: () => {},
        styler,
        columns,
        showDiff: (d) => void (diff = d),
        showsConversation: true,
      });
    } catch (e) {
      written += styler.red(e instanceof Error ? e.message : String(e));
    }
    const { messages } = session.getState();
    if (messages !== before && running !== "turn") send({ type: "conversation", id, items: conversationItems(messages, session.getActivities()) });
    if (typeof result === "object") written += styler.gray(clip(result.text.trim(), 400));
    send({ type: "command_output", id, text: written.trimEnd(), ...(diff ? { diff } : {}) });
    send({ type: "command_end", id });
    if (typeof result === "object") {
      running = "turn";
      await runTurn(result.text, files);
    }
  };

  const work = async () => {
    working = true;
    while (waiting.length && !gone) {
      const job = waiting.shift()!;
      running = job.kind;
      if (job.kind === "command") await runCommand(job);
      else {
        // What piled up goes as one message; the notice of a task is not the user talking.
        const batch = [job];
        while (!job.automatic && waiting[0]?.kind === "turn" && !waiting[0].automatic) batch.push(waiting.shift() as Turn);
        await runTurn(batch.map((m) => m.text).join("\n\n"), batch.flatMap((m) => m.files));
      }
      running = null;
      await sendCommands(); // the turn may have created one
    }
    working = false;
  };
  const enqueue = (job: Turn | Command) => {
    waiting.push(job);
    if (!working) void work();
  };

  const cancel = () => {
    // The end of a task is not something the user can take back: it goes with the next message.
    for (const job of waiting) if (job.kind === "turn" && job.automatic) session.holdWakeup(job.text);
    const dropped = waiting.filter((job) => job.kind !== "turn" || !job.automatic);
    waiting = [];
    for (const job of dropped) if (job.kind === "command") send({ type: "command_end", id: job.id });
    if (running !== "turn") {
      // A command goes on (nothing in it can be interrupted); a message behind it does not.
      if (dropped.some((job) => job.kind === "turn")) send({ type: "turn_end", cancelled: true });
      return;
    }
    cancelled = true;
    // A turn still preparing (attachments, hooks) has nothing to abort yet: insist until it ends.
    const insist = () => {
      if (running !== "turn" || !cancelled || gone) return;
      session.cancel();
      setTimeout(insist, CANCEL_RETRY_MS);
    };
    insist();
  };

  const pathsOf = (files: unknown): string[] => (Array.isArray(files) ? files.map(String) : []);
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
        enqueue({ kind: "turn", text: String(command.text ?? ""), files: pathsOf(command.files) });
        break;
      case "steer":
        // Once the answer ended `steer` still accepts the text, but only the next turn would see
        // it; and a cancelled turn throws away what it was holding.
        if (cancelled || !session.getState().streaming || !session.steer(String(command.text ?? ""))) enqueue({ kind: "turn", text: String(command.text ?? ""), files: [] });
        break;
      case "command": {
        const job: Command = { kind: "command", id: Number(command.id), text: String(command.text ?? ""), files: pathsOf(command.files), columns: Number(command.columns) || undefined };
        if (running !== "turn") enqueue(job);
        else if (worksDuringTurn(job.text)) void runCommand(job);
        else {
          send({ type: "command_output", id: job.id, text: "Espere a resposta acabar para usar este comando (Esc cancela a resposta)." });
          send({ type: "command_end", id: job.id });
        }
        break;
      }
      case "cycle":
        if (command.what === "mode") session.cycleMode();
        break;
      case "set": {
        const value = String(command.value ?? "");
        const level = REASONING_LEVELS.find((l) => l === value);
        const mode = MODES.find((m) => m === value);
        if (command.what === "reasoning" && level) session.setReasoning(level);
        else if (command.what === "mode" && mode) session.setMode(mode);
        else if (command.what === "model" && isChatModel(value)) session.setModel(value);
        break;
      }
      case "list_conversations":
        void sendConversations();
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
    for (const signal of ["SIGINT", ...terminationSignals()] as const) process.once(signal, finish);
  });

  const started = (async () => {
    try {
      if (opts.restore?.agent) await session.setAgent(opts.restore.agent);
      if (opts.restore) {
        // The agent brings its own; what was chosen after it wins.
        const { model, level, mode } = opts.restore;
        if (model) session.setModel(model);
        const known = REASONING_LEVELS.find((l) => l === level);
        if (known) session.setReasoning(known);
        const same = MODES.find((m) => m === mode);
        if (same) session.setMode(same);
      }
      await session.loadConversations({ resumeLatest: Boolean(opts.continueLatest) });
      if (opts.resumeId && !(await session.resumeConversation(opts.resumeId))) {
        send({ type: "error", message: `Conversa "${opts.resumeId}" não encontrada neste projeto.` });
      }
      const { messages, conversationId } = session.getState();
      if (conversationId) {
        send({ type: "conversation", items: conversationItems(messages, session.getActivities()) });
        send({ type: "note", text: `Conversa retomada (${messages.length} mensagens).` });
      } else if (opts.continueLatest) {
        send({ type: "note", text: "Ainda não há conversa salva neste projeto: esta é nova." });
      }
      sendState(session.getState());
      await sendCommands();
      await session.start();
    } catch (e) {
      send({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
    ready = true;
    sendState(session.getState());
    await sendCommands();
  })();
  session.onWakeup((text) => {
    send({ type: "note", text: wakeupNote(text) });
    enqueue({ kind: "turn", text, files: [], automatic: true });
  });
  const updateAbort = new AbortController();
  void passiveUpdateNotice({ signal: updateAbort.signal }).then((notice) => {
    if (notice) send({ type: "note", text: notice });
  });

  readLines(input, onCommand);
  await finished;
  gone = true;
  updateAbort.abort();
  refuse?.();
  session.cancel();
  await Promise.race([
    Promise.allSettled([session.close(), session.killAllBackgroundTasks()]),
    new Promise((done) => setTimeout(done, CLOSE_TIMEOUT_MS)),
  ]);
}
