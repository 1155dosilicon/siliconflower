import { readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureDir, getGlobalDataDir } from "./fs-util.js";
import type { ChatMessage, TodoItem } from "./types.js";
import { log } from "./logger.js";
import { isToolMediaMessage } from "./services/media.js";
import { contextWindowFor } from "./providers/catalog.js";

function outputDir(): string {
  return join(getGlobalDataDir(), "outputs");
}

const OUTPUT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
let outputsPruned = false;

/** Full outputs are only useful for the conversation that produced them: old ones are deleted. */
export async function pruneOldOutputs(now = Date.now(), maxAgeMs = OUTPUT_MAX_AGE_MS): Promise<number> {
  let removed = 0;
  try {
    const dir = outputDir();
    for (const name of await readdir(dir)) {
      if (!/^output_.*\.txt$/.test(name)) continue;
      const file = join(dir, name);
      const info = await stat(file).catch(() => null);
      if (info && now - info.mtimeMs > maxAgeMs) {
        await rm(file, { force: true });
        removed++;
      }
    }
  } catch {
    // No folder yet, or no permission: nothing to clean.
  }
  return removed;
}

/**
 * Formats a token count nicely (e.g. 850 -> "850", 1250 -> "1.3K", 35200 -> "35.2K").
 */
export function formatTokenCount(count: number): string {
  if (count < 1000) return `${count}`;
  if (count < 1000000) return `${(count / 1000).toFixed(1)}K`;
  return `${(count / 1000000).toFixed(2)}M`;
}

/** Measured on the Portuguese prompts: about 3.4 with cl100k_base, 3.9 with o200k_base. */
const CHARS_PER_TOKEN = 3.5;
// Accented Latin letters (Portuguese included) cost more than plain ASCII but far less than CJK.
const LATIN_CHARS_PER_TOKEN = 2;
// Cyrillic, Greek, Arabic, Hebrew, CJK, emoji: these can cost a full token per character.
const WIDE_CHAR_START = 0x250;

/** Everything sent in one request should fit here: system prompt, tool schemas and history. */
export const CONTEXT_TOKEN_BUDGET = 90_000;
export const MIN_CONTEXT_TOKENS = 8_000;
export const MAX_CONTEXT_TOKENS = 2_000_000;
/** Room kept for the conversation even when many MCP tools fill most of the context budget. */
export const MIN_HISTORY_TOKENS = 20_000;

/** Share of the effective history budget at which semantic compaction is triggered. */
export const SEMANTIC_COMPACTION_THRESHOLD = 0.8;
/** Share of the effective history budget kept as recent turns after a semantic compaction. */
export const SEMANTIC_KEEP_RECENT_SHARE = 0.4;
/** `/compact` keeps this share of the current history, up to the token limit below. */
export const MANUAL_KEEP_RECENT_SHARE = 0.2;
export const MANUAL_KEEP_RECENT_TOKENS = 20_000;

/** Tokens the automatic compaction keeps as recent turns. */
function autoKeepRecentTokens(budgetTokens: number): number {
  return Math.max(500, Math.floor(budgetTokens * SEMANTIC_KEEP_RECENT_SHARE));
}

/**
 * Tokens `/compact` keeps as recent turns. It follows the size of the conversation, not of the
 * window: 40% of a 1M window is more than most conversations, so only the first turn was summarized.
 */
export function manualKeepRecentTokens(messages: ChatMessage[], budgetTokens: number): number {
  const share = Math.max(500, Math.floor(estimateMessagesTokens(messages) * MANUAL_KEEP_RECENT_SHARE));
  return Math.min(autoKeepRecentTokens(budgetTokens), MANUAL_KEEP_RECENT_TOKENS, share);
}

/** Effective history budget: context budget minus system prompt and tool schemas. */
export function historyBudgetTokens(
  contextTokens: number | undefined,
  model: string,
  systemTokens: number,
  toolSchemaTokens: number
): number {
  return Math.max(MIN_HISTORY_TOKENS, contextBudget(contextTokens, model) - systemTokens - toolSchemaTokens);
}

/** Whether the history is at the point where the old turns should be summarized by the LLM. */
export function needsSemanticCompaction(messages: ChatMessage[], historyBudget: number): boolean {
  return historyBudget > 0 && estimateMessagesTokens(messages) >= historyBudget * SEMANTIC_COMPACTION_THRESHOLD;
}

/**
 * Default budget when `contextTokens` is absent: 80% of the model's catalog window, which leaves
 * room for the output. A fixed 90K would make a 1M model compact itself constantly, and every
 * compaction changes the prompt prefix the provider cache hits on. Unknown models keep 90K.
 */
export function defaultContextBudget(model = ""): number {
  const window = contextWindowFor(model);
  if (window) return Math.min(MAX_CONTEXT_TOKENS, Math.max(MIN_CONTEXT_TOKENS, Math.floor(window * 0.8)));
  return CONTEXT_TOKEN_BUDGET;
}

/** `contextTokens` of config.json, bounded; the default when absent or not a number. */
export function contextBudget(value: unknown, model = ""): number {
  const n = Number(value);
  return value !== undefined && value !== null && Number.isFinite(n)
    ? Math.min(MAX_CONTEXT_TOKENS, Math.max(MIN_CONTEXT_TOKENS, Math.floor(n)))
    : defaultContextBudget(model);
}
/**
 * Estimates token count for text.
 *
 * A single ratio over `text.length` silently undercounts anything that is not ASCII: a file
 * full of CJK or emoji costs about one token per character, not one per 3.5, so a 90K budget
 * could turn into a request the provider refuses. Non-Latin text is counted heavier on
 * purpose: an estimate below the real size overflows the window, one above only compacts early.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let latin = 0;
  let wide = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) ascii++;
    else if (code < WIDE_CHAR_START) latin++;
    // Surrogate halves of an emoji count as two, which errs on the safe side again.
    else wide++;
  }
  return Math.ceil(ascii / CHARS_PER_TOKEN) + Math.ceil(latin / LATIN_CHARS_PER_TOKEN) + wide;
}

// Rough value per file: the real cost depends on resolution and duration, which are not read here.
const MEDIA_TOKEN_ESTIMATE = 2000;

/**
 * Estimates token count for a message list.
 */
export function estimateMessagesTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateTokens(msg.content);
    if (msg.reasoning) total += estimateTokens(msg.reasoning);
    // The text of the blocks is the `reasoning` above: what they add is the encrypted part.
    for (const block of msg.thinkingBlocks ?? []) total += estimateTokens(block.type === "thinking" ? block.signature : block.data);
    if (msg.media) total += msg.media.filter((a) => a.data).length * MEDIA_TOKEN_ESTIMATE;
    if (msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        total += estimateTokens(tc.function.name + tc.function.arguments);
      }
    }
  }
  return total;
}

/** Every tool result passes through processToolOutput in llm.ts, also MCP and subagents. */
export const MAX_TOOL_OUTPUT_CHARS = 32_000;
const TRUNCATED_HEADER = "[SAÍDA GRANDE TRUNCADA:";

/**
 * Handles large outputs from tools/commands.
 * If output exceeds maxChars (default 32000), saves the full output to a temp file
 * and returns a truncated version with a clear reference and total lines/size.
 * An output it already truncated is returned as is, so applying it twice is harmless.
 */
export async function processToolOutput(output: string, maxChars = MAX_TOOL_OUTPUT_CHARS): Promise<string> {
  if (output.length <= maxChars || output.startsWith(TRUNCATED_HEADER)) {
    return output;
  }

  const safeMaxChars = Number.isFinite(maxChars) ? Math.max(100, Math.floor(maxChars)) : 32000;
  const preview = buildBoundedPreview(output, safeMaxChars);

  try {
    const dir = outputDir();
    await ensureDir(dir);
    if (!outputsPruned) {
      outputsPruned = true; // once per process, before the first new file
      await pruneOldOutputs();
    }
    const filename = `output_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`;
    const fullPath = join(dir, filename);
    await writeFile(fullPath, output, "utf8");

    await log("info", `Output de ferramenta salvo em ${fullPath} (${output.length} chars)`);
    return `${preview.header}\n[Saída completa salva em: ${fullPath}]\n${preview.body}`;
  } catch (err) {
    await log("warn", `Erro ao salvar output longo: ${String(err)}`);
    return `${preview.header}\n[Não foi possível salvar a saída completa]\n${preview.body}`;
  }
}

function buildBoundedPreview(output: string, maxChars: number): { header: string; body: string } {
  const lines = output.split(/\r?\n/).length;
  const separator = `\n... (${output.length - maxChars} caracteres omitidos) ...\n`;
  const available = Math.max(0, maxChars - separator.length);
  const headSize = Math.ceil(available * 0.65);
  const tailSize = Math.max(0, available - headSize);
  const head = output.slice(0, headSize);
  const tail = tailSize > 0 ? output.slice(-tailSize) : "";
  return {
    header: `${TRUNCATED_HEADER} ${lines} linhas, ${output.length} caracteres]`,
    body: `--- INÍCIO DA SAÍDA ---\n${head}${separator}${tail}\n--- FIM DA SAÍDA ---`,
  };
}

const SHRINK_ABOVE_CHARS = 160;
const SHRUNK_CHARS = 120;
// The plan in the compaction note stays short: a note longer than the history it replaces is useless.
const MAX_PLAN_LINES_IN_NOTE = 12;
const MAX_SHRUNK_ITEMS = 20;
const MAX_SHRUNK_DEPTH = 3;

export interface CompressOptions {
  /** Every assistant message keeps its whole reasoning (the model needs it back). */
  keepReasoning?: boolean;
  /** Current plan (`todowrite`): it is the one thing the model cannot rebuild from the files. */
  plan?: TodoItem[];
}

/** The text and the blocks are the same thinking: one never goes without the other. */
const NO_REASONING = { reasoning: undefined, thinkingBlocks: undefined } satisfies Partial<ChatMessage>;

function shorten(text: string, max: number, note: string): string {
  return text.length > max ? `${text.slice(0, max)}${note}` : text;
}

/**
 * Shortens the long values of a tool call's arguments. The result is always a JSON object:
 * cutting the text itself leaves broken JSON, which makes providers refuse every later request.
 */
export function shrinkToolArguments(raw: string): string {
  if (raw.length <= SHRINK_ABOVE_CHARS) return raw;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return "{}";
  }
  const shrink = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return shorten(v, SHRUNK_CHARS, "... [reduzido]");
    if (Array.isArray(v)) return depth >= MAX_SHRUNK_DEPTH ? [] : v.slice(0, MAX_SHRUNK_ITEMS).map((x) => shrink(x, depth + 1));
    if (v && typeof v === "object") {
      if (depth >= MAX_SHRUNK_DEPTH) return {};
      return Object.fromEntries(Object.entries(v).slice(0, MAX_SHRUNK_ITEMS).map(([k, x]) => [k, shrink(x, depth + 1)]));
    }
    return v;
  };
  const shrunk = shrink(value, 0);
  return shrunk && typeof shrunk === "object" && !Array.isArray(shrunk) ? JSON.stringify(shrunk) : "{}";
}

function shrinkMessage(message: ChatMessage): void {
  if (message.content.length > SHRINK_ABOVE_CHARS) {
    // Only results of earlier steps get here: the model saw them, so it should not ask again.
    const note = message.role === "tool"
      ? "[resultado já visto num passo anterior, reduzido por limite de contexto]"
      : "[conteúdo reduzido por limite de contexto]";
    message.content = `${message.content.slice(0, SHRUNK_CHARS)}\n... ${note}`;
  }
  if (message.toolCalls) {
    message.toolCalls = message.toolCalls.map((call) => ({
      ...call,
      function: { ...call.function, arguments: shrinkToolArguments(call.function.arguments) },
    }));
  }
}

/** The user's request being worked on: the last user message that is not a read_media attachment. */
function currentRequestIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user" && !isToolMediaMessage(messages[i]!)) return i;
  }
  return -1;
}

/**
 * Where the current turn starts: its first request. An adjustment sent while the turn runs is the
 * last user message, but what comes before it is still this turn, not an old one.
 */
function currentTurnStart(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user" && !message.steering && !isToolMediaMessage(message)) return i;
  }
  return currentRequestIndex(messages);
}

/**
 * The results of the step that just ran, at the end of the history (only the step's media note
 * may come after them). The model has not seen them yet: cutting them to a few characters made
 * it read the same files again and again.
 */
function unseenResultIndexes(messages: ChatMessage[]): number[] {
  let i = messages.length - 1;
  while (i >= 0 && isToolMediaMessage(messages[i]!)) i--;
  const indexes: number[] = [];
  for (; i >= 0 && messages[i]!.role === "tool"; i--) indexes.unshift(i);
  return indexes.length && messages[i]?.role === "assistant" && messages[i]!.toolCalls?.length ? indexes : [];
}

// Room kept in a cut result for the note that says how to get the rest.
const CUT_NOTE_CHARS = 320;
// Below this share per unseen result, the request is shortened first (it is usually short, but
// it can be a huge paste).
const MIN_UNSEEN_TOKENS = 300;

const lineNumberOf = (line: string): number | undefined => {
  const match = /^(\d+): /.exec(line);
  return match ? Number(match[1]) : undefined;
};

/** Where to go on in a read_file result ("N: text" lines) cut after `kept`. */
function readFileCutNote(content: string, kept: string): string | undefined {
  const first = lineNumberOf(content);
  if (first === undefined) return undefined; // an error message, not lines of the file
  const keptLines = kept ? kept.split("\n") : [];
  const lastLineWhole = content[kept.length] === "\n";
  let next = first;
  for (let i = keptLines.length - 1; i >= 0; i--) {
    const n = lineNumberOf(keptLines[i]!);
    if (n === undefined) continue;
    next = i === keptLines.length - 1 && !lastLineWhole ? n : n + 1;
    break;
  }
  const allLines = content.split("\n");
  let lastRead = first;
  for (let i = allLines.length - 1; i >= 0; i--) {
    const n = lineNumberOf(allLines[i]!);
    if (n !== undefined) {
      lastRead = n;
      break;
    }
  }
  const shown = next > first
    ? `só couberam as linhas ${first}–${next - 1} das ${first}–${lastRead} lidas`
    : kept ? `só coube o começo da linha ${first}` : "não coube nenhuma linha";
  return `[resultado cortado para caber no contexto: ${shown}. Para o resto, chame read_file com offset=${next} e um limit menor, ou leia um arquivo por vez.]`;
}

/**
 * The start of a result the model has not seen, in at most about `maxChars`, ending at a line
 * break when there is one, and a note that says how to get the rest.
 */
export function cutUnseenResult(content: string, toolName: string | undefined, maxChars: number): string {
  if (content.length <= maxChars) return content;
  let kept = content.slice(0, Math.max(0, maxChars - CUT_NOTE_CHARS));
  const lastBreak = kept.lastIndexOf("\n");
  if (lastBreak > 0 && lastBreak >= kept.length / 2) kept = kept.slice(0, lastBreak);
  const note = (toolName === "read_file" ? readFileCutNote(content, kept) : undefined)
    ?? `[resultado cortado para caber no contexto: mostrados ${kept.length} de ${content.length} caracteres. Para ver o resto, peça uma parte menor (filtre a saída ou use offset e limit, se a ferramenta tiver) ou faça uma chamada por vez.]`;
  return kept ? `${kept}\n... ${note}` : note;
}

/**
 * Fits the unseen results in `roomTokens`: the small ones stay whole and the large ones share
 * the rest equally, instead of each becoming a few characters.
 */
function fitUnseenResults(messages: ChatMessage[], indexes: number[], roomTokens: number): void {
  // estimateTokens rounds each message up.
  let room = Math.max(0, Math.floor((roomTokens - indexes.length) * CHARS_PER_TOKEN));
  const bySize = [...indexes].sort((a, b) => messages[a]!.content.length - messages[b]!.content.length);
  for (const [k, i] of bySize.entries()) {
    const message = messages[i]!;
    const share = Math.floor(room / (bySize.length - k));
    message.content = cutUnseenResult(message.content, message.toolName, share);
    room = Math.max(0, room - message.content.length);
  }
}

/**
 * What was dropped from the start of the history, said to the model. It cannot tell that the
 * conversation was cut, and "I do not have that" reads as "it was never asked" instead of
 * "read it again" — which is what made old turns get redone step by step.
 */
function compactionNote(dropped: number, plan: TodoItem[] = []): ChatMessage {
  const open = plan.filter((item) => item.status !== "completed" && item.status !== "cancelled");
  // The plan can be long, but it is the cheapest summary of a turn there is: one line each.
  const planText = open.length
    ? `\nPlano em andamento (a lista de tarefas da sessão, mantida fora do histórico):\n${open
        .slice(0, MAX_PLAN_LINES_IN_NOTE)
        .map((item) => `- [${item.status === "in_progress" ? "em andamento" : "pendente"}] ${item.content.slice(0, 160)}`)
        .join("\n")}${open.length > MAX_PLAN_LINES_IN_NOTE ? `\n- ... e mais ${open.length - MAX_PLAN_LINES_IN_NOTE}` : ""}\n`
    : "";
  return {
    role: "user",
    content:
      `[compactação] O começo desta conversa (${dropped} mensagens) foi descartado para caber no contexto. ` +
      "O que já foi feito continua valendo: não refaça o que está pronto. Se precisar de algo que foi " +
      "descartado, use as ferramentas de novo (ler o arquivo, rodar o comando) em vez de supor." +
      planText,
  };
}

/**
 * Compresses chat history when the token budget is exceeded.
 * Keeps system/recent messages intact, compresses old tool outputs.
 */
export function compressHistory(messages: ChatMessage[], maxTokens = CONTEXT_TOKEN_BUDGET, opts: CompressOptions = {}): ChatMessage[] {
  // Only the token budget decides: a count of messages says nothing about their size, and
  // cutting old tool results in a small conversation makes the model forget what it read.
  if (estimateMessagesTokens(messages) <= maxTokens) {
    return messages;
  }
  const keepsReasoning = (message: ChatMessage) => Boolean(opts.keepReasoning && message.role === "assistant");

  // Preserve message ordering/protocol while progressively reducing oversized content.
  const KEEP_RECENT = 20;
  const unseen = unseenResultIndexes(messages);
  // The step being answered is never old, however many calls it made.
  const stepStart = unseen.length ? unseen[0]! - 1 : messages.length;
  const splitAt = Math.max(0, Math.min(messages.length - KEEP_RECENT, stepStart));
  const oldMessages = messages.slice(0, splitAt);
  const recentMessages = messages.slice(splitAt);

  const compressedOld: ChatMessage[] = oldMessages.map((msg) => {
    if (msg.role === "tool" && msg.content.length > 500) {
      return {
        ...msg,
        content: msg.content.slice(0, 300) + `\n... [Resultado antigo de ferramenta reduzido (${msg.content.length} chars)]`,
      };
    }
    if (msg.role === "assistant" && msg.content.length > 1500) {
      return {
        ...msg,
        content: msg.content.slice(0, 1000) + `\n... [Resposta antiga reduzida]`,
        ...(keepsReasoning(msg) ? {} : NO_REASONING),
      };
    }
    return msg;
  });

  const result = [...compressedOld, ...recentMessages].map((message) => ({ ...message }));
  if (estimateMessagesTokens(result) <= maxTokens) return result;

  // Remove reasoning first; it is useful for display but not required for protocol continuity
  // (except on the families that preserve it for their thinking mode and prefix cache, where it
  // stays complete and unmodified — shortening it would break both the preserved thinking and
  // the cached prefix).
  for (const message of result) {
    if (!keepsReasoning(message)) Object.assign(message, NO_REASONING);
  }

  // Keep every message so tool-call role ordering remains valid, and shrink what the model
  // needs least first: tool results it already saw, then its own messages, then the user's.
  // The results of the step that just ran come next, cut to a share each instead of a few
  // characters, and the request being worked on goes last: without it the model loses the task.
  let request = currentRequestIndex(result);
  let turnStart = currentTurnStart(result);
  let unseenNow = unseenResultIndexes(result);
  const isUnseen = new Set(unseenNow);
  const indexes = (keep: (m: ChatMessage, i: number) => boolean) => result.flatMap((m, i) => (keep(m, i) ? [i] : []));
  const order = [
    ...indexes((m, i) => m.role === "tool" && !isUnseen.has(i)),
    ...indexes((m) => m.role === "assistant"),
    ...indexes((m, i) => m.role === "user" && i !== request && i !== turnStart),
  ];
  let total = estimateMessagesTokens(result);
  const shrunk = new Set<ChatMessage>();
  const shrinkAt = (i: number) => {
    const message = result[i]!;
    const before = estimateMessagesTokens([message]);
    shrinkMessage(message);
    total += estimateMessagesTokens([message]) - before;
    shrunk.add(message);
  };
  /** The request that opened the turn, then its last adjustment (often the same message). */
  const shrinkRequests = (needed: () => boolean) => {
    for (const i of new Set([turnStart, request])) {
      if (i >= 0 && !shrunk.has(result[i]!) && needed()) shrinkAt(i);
    }
  };
  for (const i of order) {
    if (total <= maxTokens) break;
    shrinkAt(i);
  }

  // If metadata and many small messages still exceed the budget, discard the oldest turns.
  // Discard whole turns at once: dropping only the leading "assistant" message of a
  // tool-call turn would leave an orphan "tool" message at the front, which breaks the
  // assistant(tool_calls) -> tool(result) pairing the API requires.
  // Discarding costs a few tokens for the note that says so: count it from the first drop,
  // but never drop anything to make room for a note that would not exist otherwise.
  const noteSize = estimateMessagesTokens([compactionNote(messages.length, opts.plan)]);
  let dropped = 0;
  let noted = false;
  const dropOldTurn = (): number => {
    if (result.length <= 1) return 0;
    let count = 0;
    const dropOne = () => {
      const message = result.shift()!;
      total -= estimateMessagesTokens([message]);
      count++;
    };
    dropOne();
    // The tool results of the dropped assistant (or any leading orphan result) go with it.
    while (result.length && result[0]!.role === "tool") dropOne();
    // Finish the whole turn: stop only at the next real user message (steering and the media
    // note of a tool step are part of the current turn). Removing the turn halfway would keep
    // an answer without the request or the tool call that produced it.
    while (result.length && !(result[0]!.role === "user" && !result[0]!.steering && !isToolMediaMessage(result[0]!))) {
      dropOne();
      while (result.length && result[0]!.role === "tool") dropOne();
    }
    dropped += count;
    if (!noted) {
      total += noteSize;
      noted = true;
    }
    return count;
  };

  if (total > maxTokens && unseenNow.length) {
    // The results of the step that just ran are the newest context. When old turns (or the
    // protected reasoning they carry) leave no room even for the small ones, discard old
    // turns first: fitting the results before the drops cut them to zero and threw the old
    // turns away right after, so the model received an empty file it had just read. The
    // request and the step's own messages are never dropped here.
    const tokensOf = (idx: number[]) => estimateMessagesTokens(idx.map((i) => result[i]!));
    const keepFrom = () => {
      const start = currentTurnStart(result);
      if (start >= 0) return start;
      const idx = unseenResultIndexes(result);
      return idx.length ? Math.max(0, idx[0]! - 1) : 0;
    };
    while (keepFrom() > 0 && total > maxTokens) {
      const idx = unseenResultIndexes(result);
      if (!idx.length) break;
      const unseenTokens = tokensOf(idx);
      const others = total - unseenTokens;
      const floor = Math.min(unseenTokens, idx.length * MIN_UNSEEN_TOKENS);
      if (others + floor <= maxTokens) break;
      const count = dropOldTurn();
      if (!count) break;
    }
    unseenNow = unseenResultIndexes(result);
    request = currentRequestIndex(result);
    turnStart = currentTurnStart(result);
    if (total > maxTokens && unseenNow.length) {
      const unseenTokens = () => estimateMessagesTokens(unseenNow.map((i) => result[i]!));
      const floor = () => Math.min(unseenTokens(), unseenNow.length * MIN_UNSEEN_TOKENS);
      shrinkRequests(() => maxTokens - (total - unseenTokens()) < unseenNow.length * MIN_UNSEEN_TOKENS);
      // With no old turns left to discard, a protected reasoning bigger than the budget would
      // leave no room even for the small unseen results: drop that reasoning (last resort) now
      // so the results the model just asked for are not cut to zero first.
      if (maxTokens - (total - unseenTokens()) < floor() && keepFrom() === 0) {
        for (const message of result) {
          if (message.reasoning === undefined) continue;
          const before = estimateMessagesTokens([message]);
          Object.assign(message, NO_REASONING);
          total += estimateMessagesTokens([message]) - before;
        }
      }
      const others = total - unseenTokens();
      fitUnseenResults(result, unseenNow, maxTokens - others);
      total = others + unseenTokens();
    }
  }
  shrinkRequests(() => total > maxTokens);

  // Old turns before the current request and step go first.
  const currentStart = () => {
    const start = currentTurnStart(result);
    if (start >= 0) return start;
    const idx = unseenResultIndexes(result);
    return idx.length ? Math.max(0, idx[0]! - 1) : 0;
  };
  while (total > maxTokens && currentStart() > 0) {
    if (!dropOldTurn()) break;
  }
  // Last resort before discarding the request or the step's tool pair: protected reasoning
  // (or an oversized message) can exceed the whole budget on its own. Drop the reasoning
  // first, then shrink the remaining content; the task the model is working on survives.
  if (total > maxTokens) {
    for (let i = 0; i < result.length && total > maxTokens; i++) shrinkAt(i);
  }
  if (total > maxTokens) {
    for (const message of result) {
      if (message.reasoning === undefined) continue;
      const before = estimateMessagesTokens([message]);
      Object.assign(message, NO_REASONING);
      total += estimateMessagesTokens([message]) - before;
    }
  }
  while (total > maxTokens && result.length > 1) {
    if (!dropOldTurn()) break;
  }

  // Discarding is not silent: the model has to know what it lost to go and look again.
  if (dropped > 0) result.unshift(compactionNote(dropped, opts.plan));

  // A single recent message can exceed the whole context budget; bound it as a last resort.
  if (total > maxTokens && result.length <= 2) {
    const last = result[result.length - 1]!;
    Object.assign(last, NO_REASONING);
    last.toolCalls = undefined;
    let charBudget = Math.max(0, Math.floor(maxTokens * CHARS_PER_TOKEN));
    last.content = last.content.slice(0, charBudget);
    // Accented text costs more per character: shrink until the estimate itself fits.
    while (charBudget > 0 && estimateTokens(last.content) > maxTokens) {
      charBudget = Math.floor(charBudget * 0.8);
      last.content = last.content.slice(0, charBudget);
    }
  }

  return result;
}

/* ------------------------------ Semantic compaction ------------------------------ */

export interface CompactionSplit {
  /** Index of the first message kept intact; everything before it is summarized. */
  cutIndex: number;
  oldMessages: ChatMessage[];
  recentMessages: ChatMessage[];
  /**
   * User messages of the current turn that come before the cut (the request and the adjustments
   * sent while it ran): they go back word for word between the summary and the recent messages.
   */
  keptRequests: ChatMessage[];
}

/**
 * Cuts inside a turn that alone exceeds the recent share: a long task is often one request with
 * hundreds of steps, and without this its old steps were never summarized, only cut. The cut is
 * always at the start of a step, so no tool call is separated from its results.
 */
function splitInsideTurn(messages: ChatMessage[], request: number, keepRecentTokens: number): CompactionSplit | undefined {
  // The first step after the request is the earliest that can be summarized.
  const steps: number[] = [];
  for (let i = request + 1; i < messages.length; i++) if (messages[i]!.role === "assistant") steps.push(i);
  if (steps.length < 2) return undefined;
  const cut = steps.slice(1).find((i) => estimateMessagesTokens(messages.slice(i)) <= keepRecentTokens) ?? steps[steps.length - 1]!;
  return {
    cutIndex: cut,
    oldMessages: messages.slice(0, cut),
    recentMessages: messages.slice(cut),
    keptRequests: messages.slice(request, cut).filter((m) => m.role === "user" && !isToolMediaMessage(m)),
  };
}

/**
 * Finds a safe turn boundary for a semantic compaction: the earliest real user message whose
 * tail (including it) fits in `keepRecentTokens`. Cutting there keeps the recent turns intact
 * and never splits an assistant(tool_calls) -> tool(results) pair. Returns undefined when there
 * is nothing meaningfully older than the current turn to summarize.
 */
export function splitHistoryForCompaction(
  messages: ChatMessage[],
  budgetTokens: number,
  keepRecentTokens = autoKeepRecentTokens(budgetTokens)
): CompactionSplit | undefined {
  const candidates: number[] = [];
  // An adjustment sent while the turn runs (steering) belongs to its turn and starts no other.
  let request = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "user" || isToolMediaMessage(m)) continue;
    candidates.push(i);
    if (!m.steering) request = i;
  }
  if (!candidates.length) return undefined;
  let cut = -1;
  for (const i of candidates) {
    if (i === 0) continue;
    if (estimateMessagesTokens(messages.slice(i)) <= keepRecentTokens) {
      cut = i;
      break;
    }
  }
  // The current turn alone exceeds the recent share: summarize its old steps too. With no step to
  // summarize, keep the turn whole and summarize everything before it.
  if (cut === -1) {
    const inside = request >= 0 && estimateMessagesTokens(messages.slice(request)) > keepRecentTokens
      ? splitInsideTurn(messages, request, keepRecentTokens)
      : undefined;
    if (inside) return inside;
    cut = candidates[candidates.length - 1]!;
  }
  if (cut <= 0) return undefined;
  const oldMessages = messages.slice(0, cut);
  if (oldMessages.length < 2) return undefined;
  // A cut at an adjustment is inside a turn: its request goes back word for word too.
  let start = cut;
  while (start > 0 && messages[start]!.steering) start = candidates[candidates.indexOf(start) - 1] ?? 0;
  const keptRequests = messages.slice(start, cut).filter((m) => m.role === "user" && !isToolMediaMessage(m));
  return { cutIndex: cut, oldMessages, recentMessages: messages.slice(cut), keptRequests };
}

const SUMMARY_MARK = "[compactação semântica]";

/** The summary left by an earlier compaction. */
export function isSummaryMessage(message: ChatMessage): boolean {
  return message.role === "user" && message.content.startsWith(SUMMARY_MARK);
}

/** A note that replaced older turns (summary or plain cut): it is not a request of the user. */
export function isCompactionMessage(message: ChatMessage): boolean {
  return isSummaryMessage(message) || (message.role === "user" && message.content.startsWith("[compactação] "));
}

function clipTranscript(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n... [${text.length - maxChars} caracteres omitidos]` : text;
}

/** Plain-text transcript of the messages to summarize, bounded per message. */
export function buildCompactionTranscript(messages: ChatMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      if (m.content.trim()) {
        // The earlier summary goes whole: its last section is what is still to be done. What the
        // user asked is clipped late, because it holds the rules of the task.
        parts.push(isSummaryMessage(m) ? `## resumo anterior\n${m.content}` : `## usuário\n${clipTranscript(m.content, 12_000)}`);
      }
    } else if (m.role === "assistant") {
      const bits: string[] = [];
      if (m.content.trim()) bits.push(clipTranscript(m.content, 4000));
      for (const call of m.toolCalls ?? []) {
        bits.push(`[chamada ${call.function.name}] ${clipTranscript(shrinkToolArguments(call.function.arguments), 1000)}`);
      }
      if (bits.length) parts.push(`## assistente\n${bits.join("\n")}`);
    } else if (m.role === "tool") {
      const name = m.toolName ? ` ${m.toolName}` : "";
      parts.push(`## ferramenta${name}\n${clipTranscript(m.content, 2000)}`);
    }
  }
  return parts.join("\n\n");
}

/** The structured summary message that replaces the older turns of a history. */
export function buildSummaryMessage(summary: string, droppedMessages: number, plan: TodoItem[] = []): ChatMessage {
  const open = plan.filter((item) => item.status !== "completed" && item.status !== "cancelled");
  const planText = open.length
    ? `\nPlano em andamento (lista de tarefas da sessão):\n${open
        .slice(0, MAX_PLAN_LINES_IN_NOTE)
        .map((item) => `- [${item.status === "in_progress" ? "em andamento" : "pendente"}] ${item.content.slice(0, 160)}`)
        .join("\n")}${open.length > MAX_PLAN_LINES_IN_NOTE ? `\n- ... e mais ${open.length - MAX_PLAN_LINES_IN_NOTE}` : ""}\n`
    : "";
  return {
    role: "user",
    content:
      `${SUMMARY_MARK} O começo desta conversa (${droppedMessages} mensagens) foi resumido para caber no contexto. ` +
      "Use o resumo abaixo como contexto do que já foi feito: não refaça o que está pronto e, se precisar de um detalhe " +
      "descartado, leia o arquivo ou rode o comando de novo em vez de supor. Antes de editar um arquivo, leia de novo o " +
      "trecho: o texto exato dele não está mais aqui.\n\n" +
      summary.trim() +
      planText,
  };
}
