import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { MAX_UPLOADS, type AgentSession, type SessionQuestion, type SessionUpload } from "./session.js";
import { MAX_MEDIA_BYTES } from "./services/media.js";
import { knownSecrets, redactKnownSecrets } from "./config.js";
import { weightedCost } from "./turn-limits.js";
import type { LimitReason } from "./types.js";

/** How `siliconflower run` talks to the terminal. Replaceable in tests. */
export interface RunIO {
  /** The answer (stdout). */
  out: (text: string) => void;
  /** Progress, warnings and errors (stderr), so a script can keep only the answer. */
  err: (text: string) => void;
  /** Asks the person at the terminal; absent when nobody can answer (session not interactive). */
  ask?: (question: SessionQuestion) => Promise<string>;
}

export interface RunOptions {
  prompt: string;
  uploads?: SessionUpload[];
  /** Writes the answer as it arrives; otherwise only the final answer, at the end. */
  stream?: boolean;
  /** One line of JSON at the end in place of the text. */
  json?: boolean;
  /** No tool lines on stderr. */
  quiet?: boolean;
  /** Aborted before the turn starts, when `session.cancel()` still has nothing to cancel: it never starts. */
  signal?: AbortSignal;
}

export interface RunTool {
  name: string;
  args: string;
  isError?: boolean;
}

/** The turn ended at a limit, before a final answer: `text` is then the summary. */
export interface RunStop {
  reason: LimitReason;
  steps: number;
  tokens: number;
  elapsedSeconds: number;
  detail?: string;
}

export interface RunResult {
  ok: boolean;
  cancelled: boolean;
  text: string;
  error: string | null;
  conversationId: string | null;
  tools: RunTool[];
  /** Size of the last request (how full the context is). */
  tokens: number;
  /** Every request of the turn summed: what it cost, raw. */
  turnTokens: number;
  /** The same turn, as it counts against `askAfterTokens` (input weighted). */
  turnCost: number;
  /** Share of the input the provider served from its prompt cache (it is what makes `turnCost` fall). */
  cachedTokens: number;
  /** Cost of this turn in money, when the model has a price in config.json `prices`. */
  turnCostMoney?: number;
  /** Cost of the session so far in money (includes this turn), when priced. */
  sessionCost?: number;
  /** Currency of `turnCostMoney` / `sessionCost`. */
  currency?: string;
  stopped: RunStop | null;
}

/**
 * One JSON line for a `run --json` that failed before the turn existed (missing/invalid config,
 * bad `--max-steps`, missing attachment, ...). Same shape as `RunResult`, with `ok: false` and
 * `error`, so scripts and the MCP server can read the failure as they read a turn result.
 */
export function formatRunErrorJson(error: unknown, { cancelled = false }: { cancelled?: boolean } = {}): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${JSON.stringify(cancelled ? cancelledResult() : { ...cancelledResult(), cancelled: false, error: message })}\n`;
}

/** A run cancelled before its turn existed. */
function cancelledResult(): RunResult {
  return {
    ok: false,
    cancelled: true,
    text: "",
    error: null,
    conversationId: null,
    tools: [],
    tokens: 0,
    turnTokens: 0,
    turnCost: 0,
    cachedTokens: 0,
    stopped: null,
  };
}

const TOOL_LINE_CHARS = 160;

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Runs one turn of an already started session and reports it on `io`. The session must have
 * been created with `interactive: false` when `io.ask` is absent, or a question would hang.
 */
export async function runTurn(session: AgentSession, options: RunOptions, io: RunIO): Promise<RunResult> {
  const stream = Boolean(options.stream) && !options.json;
  const tools: RunTool[] = [];
  const toolIndexById = new Map<string, number>();
  // What leaves this process (the answer, tool lines, the JSON an MCP client reads) goes
  // without the API key, as tool results already reach the model. Streamed text is redacted
  // chunk by chunk, so a key split across two chunks would pass: only a terminal streams.
  const secrets = await knownSecrets(session.config);
  const redact = (text: string) => redactKnownSecrets(text, secrets);
  // Nothing is awaited from here to session.send, which can be cancelled as soon as it is called.
  if (options.signal?.aborted) {
    if (options.json) io.out(formatRunErrorJson("", { cancelled: true }));
    else io.err("[cancelado]\n");
    return cancelledResult();
  }
  let wroteText = false;
  let endsWithNewline = true;
  let turnTokens = 0;
  let turnCost = 0;
  let cachedTokens = 0;
  let stopped: RunStop | null = null;
  let incomplete: string | null = null;

  const stopStream = session.onStreamEvent((ev) => {
    switch (ev.type) {
      case "text":
        if (stream && ev.text) {
          io.out(redact(ev.text));
          wroteText = true;
          endsWithNewline = ev.text.endsWith("\n");
        }
        break;
      case "tool_call":
        toolIndexById.set(ev.id, tools.length);
        tools.push({ name: ev.name, args: redact(ev.args) });
        if (!options.quiet) {
          if (stream && wroteText && !endsWithNewline) {
            io.out("\n");
            endsWithNewline = true;
          }
          io.err(`🔨 ${ev.name} ${oneLine(redact(ev.args), TOOL_LINE_CHARS)}\n`);
        }
        break;
      case "tool_result": {
        const byId = toolIndexById.get(ev.id);
        const tool = byId !== undefined
          ? tools[byId]
          : [...tools].reverse().find((t) => t.name === ev.name && t.isError === undefined);
        if (tool) tool.isError = ev.isError;
        if (ev.isError && !options.quiet) io.err(`   ✗ ${oneLine(ev.result, TOOL_LINE_CHARS)}\n`);
        break;
      }
      case "retry":
        // What was already written cannot be taken back: say that it is being redone.
        if (!options.quiet) io.err(`\n[${ev.message}]\n`);
        break;
      case "usage": {
        const input = ev.promptTokens ?? 0;
        const output = ev.completionTokens ?? (ev.totalTokens ?? 0) - input;
        const cached = ev.cachedTokens ?? 0;
        turnTokens += ev.totalTokens ?? input + output;
        turnCost += weightedCost(input, output, cached, session.config.tokenWeights);
        cachedTokens += cached;
        break;
      }
      case "done":
        incomplete = ev.incomplete ?? null;
        break;
      case "limit":
        stopped = {
          reason: ev.reason,
          steps: ev.steps,
          tokens: ev.tokens,
          elapsedSeconds: Math.round(ev.elapsedMs / 1000),
          ...(ev.detail ? { detail: redact(ev.detail) } : {}),
        };
        break;
    }
  });

  // Questions (ask_question, "continue?" every askAfterSteps) go to the person at the terminal.
  let asked: SessionQuestion | null = null;
  const stopState = io.ask
    ? session.subscribe((state) => {
        if (!state.question || state.question === asked) return;
        asked = state.question;
        const question = state.question;
        if (stream && wroteText && !endsWithNewline) {
          io.out("\n");
          endsWithNewline = true;
        }
        void io.ask!(question).then(
          (answer) => {
            if (!session.answer(answer)) session.answer(question.options?.[0] ?? "ok");
          },
          () => session.cancel()
        );
      })
    : () => {};

  const before = session.getState().messages.length;
  try {
    await session.send(options.prompt, options.uploads ?? []);
  } finally {
    stopStream();
    stopState();
  }

  const state = session.getState();
  // Whoever calls runTurn closes the session next, and these go with it.
  if (!options.quiet) {
    for (const task of state.backgroundTasks) {
      io.err(`Aviso: ainda rodava em background e foi encerrada: ${oneLine(redact(task.description), TOOL_LINE_CHARS)}\n`);
    }
  }
  const added = state.messages.slice(before);
  const reply = redact(added.length && added[added.length - 1]!.role === "assistant" ? added[added.length - 1]!.content : "");
  const cancelled = state.status === "cancelado";
  const failure = state.error || incomplete;
  const error = cancelled || !failure ? null : redact(failure);
  const costs = session.costSummary();
  const sessionMoney = costs.session.money;
  const turnMoney = costs.turn.money;
  const result: RunResult = {
    ok: !error && !cancelled && added.length > 0,
    cancelled,
    text: reply,
    error: error ?? (added.length ? null : "a mensagem não foi enviada"),
    conversationId: state.conversationId,
    tools,
    tokens: state.apiTokens,
    turnTokens,
    turnCost,
    cachedTokens,
    ...(turnMoney ? { turnCostMoney: turnMoney.total } : {}),
    ...(sessionMoney ? { sessionCost: sessionMoney.total } : {}),
    ...(turnMoney || sessionMoney ? { currency: (sessionMoney ?? turnMoney)!.currency } : {}),
    stopped,
  };

  if (options.json) {
    io.out(`${JSON.stringify(result)}\n`);
  } else if (stream) {
    if (wroteText && !endsWithNewline) io.out("\n");
    // Nothing streamed (e.g. the "empty answer" note, or an error before any text).
    if (!wroteText && reply && result.ok) io.out(`${reply}\n`);
  } else if ((result.ok || incomplete) && reply) {
    io.out(`${reply}\n`);
  }
  if (!options.json) {
    if (cancelled) io.err("[cancelado]\n");
    else if (result.error) io.err(`Erro: ${result.error}\n`);
  }
  return result;
}

/** Reads the files given with --attach, with the same limits as the interface. */
export async function readUploads(paths: string[]): Promise<SessionUpload[]> {
  if (paths.length > MAX_UPLOADS) throw new Error(`no máximo ${MAX_UPLOADS} anexos por mensagem`);
  const uploads: SessionUpload[] = [];
  for (const path of paths) {
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (e) {
      throw new Error(`não consegui ler o anexo ${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (bytes.length > MAX_MEDIA_BYTES) throw new Error(`${path} tem ${bytes.length} bytes; o limite é ${MAX_MEDIA_BYTES}`);
    uploads.push({ name: basename(path), data: bytes.toString("base64") });
  }
  return uploads;
}

/** Joins the words of the command line and, when asked, what came through the pipe. */
export function buildPrompt(words: string[], piped: string | undefined): string {
  const typed = words.join(" ").trim();
  const extra = piped?.replace(/\r\n?/g, "\n").trim() ?? "";
  if (typed && extra) return `${typed}\n\n${extra}`;
  return typed || extra;
}

/** Everything that came through stdin, until it closes. */
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}
