import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "fs/promises";
import { log } from "../logger.js";
import { isInside, realpathOrSelf } from "../fs-util.js";

export interface FileState {
  mtimeMs: number;
  size: number;
  hash: string;
}

const HASH_CONTENT_LIMIT = 2 * 1024 * 1024;

/** Fingerprint of a file (mtime + size + content hash, capped for huge files). */
export async function fingerprintFile(path: string, content?: string): Promise<FileState | null> {
  try {
    const st = await stat(path);
    if (!st.isFile()) return null;
    let hash: string;
    // The size decides first: with and without `content`, the same file has the same fingerprint.
    if (st.size > HASH_CONTENT_LIMIT) {
      hash = `size:${st.size}:mtime:${st.mtimeMs}`;
    } else if (content !== undefined) {
      hash = createHash("sha256").update(content, "utf8").digest("hex");
    } else {
      hash = createHash("sha256").update(await readFile(path)).digest("hex");
    }
    return { mtimeMs: st.mtimeMs, size: st.size, hash };
  } catch {
    return null;
  }
}

/**
 * Text of a file about to be edited, with its BOM. Decoding another encoding as UTF-8 swaps each
 * unknown byte for U+FFFD, and writing it back would ruin the whole file: it throws instead.
 */
export async function readUtf8(path: string): Promise<string> {
  const bytes = await readFile(path);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("o arquivo não está em UTF-8, e editá-lo como texto estragaria os acentos. Nada foi gravado");
  }
}

/**
 * Remembers the fingerprint of files the model read or wrote, so an edit after an external
 * modification (another program, a formatter, the user) is refused until the file is read again.
 */
export class FileStateStore {
  private readonly states = new Map<string, FileState>();

  async remember(path: string, content?: string): Promise<void> {
    await this.record(path, await fingerprintFile(path, content));
  }

  /** Stores a fingerprint already taken (null: the file could not be read). */
  async record(path: string, state: FileState | null): Promise<void> {
    const key = await realpathOrSelf(path); // the same file through a link is not another one
    if (state) this.states.set(key, state);
    else this.states.delete(key);
  }

  async check(path: string): Promise<{ stale: boolean; detail?: string }> {
    const key = await realpathOrSelf(path);
    const previous = this.states.get(key);
    if (!previous) return { stale: false };
    const current = await fingerprintFile(path);
    if (!current) return { stale: true, detail: "arquivo removido" };
    if (current.hash !== previous.hash) return { stale: true, detail: "conteúdo mudou" };
    if (current.size !== previous.size) return { stale: true, detail: "tamanho mudou" };
    if (current.mtimeMs !== previous.mtimeMs) return { stale: true, detail: "mtime mudou" };
    return { stale: false };
  }

  /** The file or folder `from` is now `to` (both with links resolved): what was read goes along. */
  moved(from: string, to: string): void {
    for (const [key, state] of [...this.states]) {
      if (!isInside(from, key)) continue;
      this.states.delete(key);
      this.states.set(to + key.slice(from.length), state);
    }
  }

  clear(): void {
    this.states.clear();
  }
}

export function staleFileMessage(path: string, detail?: string): string {
  return `Arquivo ${path} foi modificado externamente desde a última leitura${detail ? ` (${detail})` : ""}. Leia o arquivo novamente com read_file antes de editar.`;
}

export interface EditOptions {
  path: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
  /** When given, refuses edits to a file changed externally since the last read/write. */
  fileStates?: FileStateStore;
  /** Takes the known keys out of the excerpt shown when the edit fails, before its lines are cut. */
  redact?: (text: string) => string;
}

export interface EditResult {
  result: string;
  isError: boolean;
  matchType?: "exact" | "normalized_newlines" | "fuzzy_whitespace";
  /** Compact unified diff between the old and the new content. */
  diff?: string;
}

interface DiffOp {
  kind: " " | "-" | "+";
  text: string;
  oldBefore: number;
  newBefore: number;
}

function lcsOps(a: string[], b: string[]): Array<{ kind: " " | "-" | "+"; text: string }> {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text) => ({ kind: "+" as const, text }));
  if (m === 0) return a.map((text) => ({ kind: "-" as const, text }));
  // A huge rewrite has no useful small diff; mark the whole block instead of allocating a matrix.
  if (n * m > 2_000_000) {
    return [
      ...a.map((text) => ({ kind: "-" as const, text })),
      ...b.map((text) => ({ kind: "+" as const, text })),
    ];
  }
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i] === b[j]
          ? dp[(i + 1) * width + j + 1]! + 1
          : Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!);
    }
  }
  const ops: Array<{ kind: " " | "-" | "+"; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: " ", text: a[i]! });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      ops.push({ kind: "-", text: a[i]! });
      i++;
    } else {
      ops.push({ kind: "+", text: b[j]! });
      j++;
    }
  }
  while (i < n) ops.push({ kind: "-", text: a[i++]! });
  while (j < m) ops.push({ kind: "+", text: b[j++]! });
  return ops;
}

export interface UnifiedDiffOptions {
  /** Lines of context around each change (default 3). */
  context?: number;
  /** Maximum diff lines before truncating (default 160). */
  maxLines?: number;
}

/**
 * Compact unified diff between two texts, with line numbers and a bounded number of lines.
 * Used as feedback after edit_file/apply_patch (rendered with colors by the CLI).
 */
export function unifiedDiff(
  before: string,
  after: string,
  filePath = "arquivo",
  options: UnifiedDiffOptions = {}
): string {
  if (before === after) return "";
  const oldLines = normalizeNewlines(before).split("\n");
  const newLines = normalizeNewlines(after).split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const middle = lcsOps(
    oldLines.slice(prefix, oldLines.length - suffix),
    newLines.slice(prefix, newLines.length - suffix)
  );
  const rawOps: Array<{ kind: " " | "-" | "+"; text: string }> = [];
  for (let i = 0; i < prefix; i++) rawOps.push({ kind: " ", text: oldLines[i]! });
  for (const op of middle) rawOps.push(op); // spread as arguments, a huge file overflows the stack
  for (let i = oldLines.length - suffix; i < oldLines.length; i++) rawOps.push({ kind: " ", text: oldLines[i]! });

  let oldLine = 0;
  let newLine = 0;
  const ops: DiffOp[] = rawOps.map((op) => {
    const annotated: DiffOp = { ...op, oldBefore: oldLine, newBefore: newLine };
    if (op.kind !== "+") oldLine++;
    if (op.kind !== "-") newLine++;
    return annotated;
  });
  const changed = ops.map((op, index) => (op.kind !== " " ? index : -1)).filter((index) => index >= 0);
  if (changed.length === 0) return "";

  const context = Math.max(0, Math.min(10, Math.floor(options.context ?? 3)));
  const clusters: Array<[number, number]> = [];
  let start = changed[0]!;
  let end = changed[0]!;
  for (let i = 1; i < changed.length; i++) {
    const index = changed[i]!;
    if (index - end <= 2 * context + 1) {
      end = index;
    } else {
      clusters.push([start, end]);
      start = index;
      end = index;
    }
  }
  clusters.push([start, end]);

  const out: string[] = [`--- ${filePath}`, `+++ ${filePath}`];
  for (const [first, last] of clusters) {
    const from = Math.max(0, first - context);
    const to = Math.min(ops.length, last + 1 + context);
    const slice = ops.slice(from, to);
    const oldCount = slice.filter((op) => op.kind !== "+").length;
    const newCount = slice.filter((op) => op.kind !== "-").length;
    const oldStart = oldCount === 0 ? slice[0]!.oldBefore : slice[0]!.oldBefore + 1;
    const newStart = newCount === 0 ? slice[0]!.newBefore : slice[0]!.newBefore + 1;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) out.push(`${op.kind}${op.text}`);
  }

  const maxLines = Math.max(10, Math.floor(options.maxLines ?? 160));
  if (out.length > maxLines) {
    const omitted = out.length - maxLines;
    return [...out.slice(0, maxLines), `... (diff truncado: ${omitted} linha(s) omitida(s))`].join("\n");
  }
  return out.join("\n");
}

type Eol = "\r\n" | "\n";

/**
 * Normalizes line endings to \n for consistent comparisons.
 */
function normalizeNewlines(str: string): string {
  return str.replace(/\r\n/g, "\n");
}

/**
 * Normalizes indentation and whitespace per line for fuzzy matching.
 */
function normalizeLineWhitespace(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

/** The line ending most lines of the text use. */
export function dominantEol(text: string): Eol {
  const crlf = text.split("\r\n").length - 1;
  const lf = text.split("\n").length - 1 - crlf;
  return crlf > lf ? "\r\n" : "\n";
}

/** The ending the replaced stretch uses; the file's own when the stretch is a single line. */
export function eolOf(stretch: string, fallback: Eol): Eol {
  if (stretch.includes("\r\n")) return "\r\n";
  return stretch.includes("\n") ? "\n" : fallback;
}

export const withEol = (text: string, eol: Eol) => (eol === "\n" ? normalizeNewlines(text) : normalizeNewlines(text).replace(/\n/g, "\r\n"));

/** Position in `original` of the character at `index` of its newline-normalized form. */
function originalIndex(original: string, index: number): number {
  let o = 0;
  for (let n = 0; n < index; n++) {
    if (original[o] === "\r" && original[o + 1] === "\n") o++;
    o++;
  }
  return o;
}

const EXCERPT_CONTEXT_LINES = 3;
const EXCERPT_MAX_LINES = 60;
const EXCERPT_MAX_LINE_CHARS = 500;
const EXCERPT_MAX_CHARS = 6000;
/** Below this share of oldText's (weighted) words, a stretch is a coincidence, not a candidate. */
const EXCERPT_MIN_COVERAGE = 0.3;
/** Taller than this, the runner-up costs more than it helps. */
const EXCERPT_SECOND_MAX_HEIGHT = 10;

const wordsOf = (text: string): string[] => text.match(/[\p{L}\p{N}_]+/gu) ?? [];

/**
 * What the file has now where oldText was expected, to end the error of a failed edit. After a
 * compaction the model edits from memory; with only "not found" it guesses again. Picks the
 * stretch of the same height sharing the most words with oldText, rare words counting more.
 * Starts on a new line: the first line of the error is what the loop detector compares.
 */
export function currentExcerpt(content: string, oldText: string): string {
  const reread = "\nNenhum trecho parecido no arquivo. Leia-o de novo com read_file antes de editar.";
  const fileLines = normalizeNewlines(content).split("\n");
  const oldLines = normalizeNewlines(oldText).replace(/^\n+|\n+$/g, "").split("\n");
  const wanted = new Set(wordsOf(oldText));
  if (wanted.size === 0) return reread;

  const lineWords = fileLines.map((line) => [...new Set(wordsOf(line))].filter((word) => wanted.has(word)));
  const frequency = new Map<string, number>();
  for (const words of lineWords) for (const word of words) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  const weight = (word: string) => Math.log(1 + fileLines.length / (frequency.get(word) ?? 1));
  let total = 0;
  for (const word of wanted) total += weight(word);

  const height = Math.min(oldLines.length, fileLines.length);
  const inWindow = new Map<string, number>();
  let score = 0;
  /** Weighted words of oldText in the window starting at each line. */
  const scores: number[] = [];
  for (let end = 0; end < fileLines.length; end++) {
    for (const word of lineWords[end]!) {
      const count = inWindow.get(word) ?? 0;
      if (count === 0) score += weight(word);
      inWindow.set(word, count + 1);
    }
    const start = end - height + 1;
    if (start < 0) continue;
    scores.push(score);
    for (const word of lineWords[start]!) {
      const count = inWindow.get(word)! - 1;
      inWindow.set(word, count);
      if (count === 0) score -= weight(word);
    }
  }

  const flatOld = oldLines.slice(0, height).map(normalizeLineWhitespace);
  const flatFile = fileLines.map(normalizeLineWhitespace);
  const pick = (min: number, allowed: (start: number) => boolean) => {
    let top = 0;
    scores.forEach((value, start) => {
      if (value > top && allowed(start)) top = value;
    });
    let best = { start: -1, equalLines: -1 };
    if (top < min) return best;
    // Windows shifted by a few lines tie: the right one has its lines where oldText has them.
    scores.forEach((value, start) => {
      if (value < top - total * 0.05 || !allowed(start)) return;
      let equalLines = 0;
      for (let i = 0; i < height; i++) if (flatOld[i] && flatOld[i] === flatFile[start + i]) equalLines++;
      const ahead = equalLines - best.equalLines || value - (scores[best.start] ?? 0);
      if (ahead > 1e-9) best = { start, equalLines };
    });
    return best;
  };

  const best = pick(total * EXCERPT_MIN_COVERAGE, () => true);
  if (best.start < 0) return reread;

  const show = (start: number, maxChars: number) => {
    const from = Math.max(0, start - EXCERPT_CONTEXT_LINES);
    const to = Math.min(fileLines.length, start + height + EXCERPT_CONTEXT_LINES);
    const shown: string[] = [];
    let size = 0;
    for (let i = from; i < to && shown.length < EXCERPT_MAX_LINES; i++) {
      const line = fileLines[i]!;
      const entry = `${i + 1}: ${line.length > EXCERPT_MAX_LINE_CHARS ? `${line.slice(0, EXCERPT_MAX_LINE_CHARS)}... [linha cortada]` : line}`;
      if (shown.length > 0 && size + entry.length > maxChars) break;
      shown.push(entry);
      size += entry.length + 1;
    }
    const next = from + shown.length;
    const more = next < to ? `\n... [continua: read_file com offset=${next + 1}]` : "";
    return { lines: `linhas ${from + 1} a ${next}`, text: shown.join("\n") + more, size };
  };
  const first = show(best.start, EXCERPT_MAX_CHARS);
  let result =
    `\nO trecho mais parecido está assim agora (${first.lines}; o número e os dois-pontos não fazem parte do arquivo). ` +
    `Se for este, copie o oldText daqui:\n${first.text}`;

  // Few of oldText's lines there: the words alone may point at the wrong place, so the runner-up goes along.
  const there = new Set(flatFile.slice(best.start, best.start + height + EXCERPT_CONTEXT_LINES));
  const known = flatOld.filter((line) => line && there.has(line)).length;
  if (height <= EXCERPT_SECOND_MAX_HEIGHT && known < height / 2) {
    const apart = height + EXCERPT_CONTEXT_LINES;
    const min = Math.max(total * EXCERPT_MIN_COVERAGE, scores[best.start]! * 0.5);
    const other = pick(min, (start) => Math.abs(start - best.start) >= apart);
    if (other.start >= 0) {
      const second = show(other.start, EXCERPT_MAX_CHARS - first.size);
      result += `\nOutro trecho parecido (${second.lines}):\n${second.text}`;
    }
  }
  return result;
}

const indentOf = (line: string): string => /^[ \t]*/.exec(line)![0];

/**
 * When oldText's indentation is off by the same amount on every line, newText's is off too:
 * shifts it to match the file. With an uneven difference newText stays as written.
 */
function reindent(newLines: string[], oldLines: string[], fileLines: string[]): string[] {
  const pairs = oldLines.map((line, i) => [indentOf(line), indentOf(fileLines[i]!)] as const).filter((_, i) => oldLines[i]!.trim());
  const [firstOld, firstFile] = pairs[0]!;
  const shift = firstFile.length - firstOld.length;
  const extra = shift > 0 ? firstFile.slice(0, shift) : firstOld.slice(0, -shift);
  const even = pairs.every(([old, file]) => (shift > 0 ? extra + old === file : extra + file === old));
  if (shift === 0 || !even) return newLines;
  const indented = pairs.every(([old]) => old);
  return newLines.map((line) => {
    // A line at the margin, when oldText had none there, is meant to be at the margin.
    if (!line.trim() || (indented && !indentOf(line))) return line;
    if (shift > 0) return extra + line;
    return line.startsWith(extra) ? line.slice(extra.length) : line.trimStart();
  });
}

/**
 * Replaces the whole lines that equal oldText except for spacing. `lines` has where they begin
 * (1-based); `content` is missing when there is none, or several without replaceAll.
 * Lines outside the replaced stretch keep their own endings.
 */
export function editIgnoringSpacing(
  original: string,
  oldText: string,
  newText: string,
  replaceAll = false
): { lines: number[]; content?: string } {
  if (!oldText.trim()) return { lines: [] };
  const origLines = normalizeNewlines(original).split("\n");
  const oldLines = normalizeNewlines(oldText).split("\n");
  const flatOld = oldLines.map(normalizeLineWhitespace);
  const flatOrig = origLines.map(normalizeLineWhitespace);
  const height = oldLines.length;

  const found: number[] = [];
  for (let i = 0; i <= origLines.length - height; i++) {
    if (!flatOld.every((line, j) => line === flatOrig[i + j])) continue;
    found.push(i);
    i += height - 1; // skip past this block so matches don't overlap
  }
  const lines = found.map((i) => i + 1);
  if (found.length === 0 || (found.length > 1 && !replaceAll)) return { lines };

  // Each line keeps its own ending ("" on a last line without one).
  const endings: string[] = [];
  let pos = 0;
  for (const line of origLines) {
    pos += line.length;
    const ending = original.startsWith("\r\n", pos) ? "\r\n" : original[pos] === "\n" ? "\n" : "";
    endings.push(ending);
    pos += ending.length;
  }
  const fileEol = dominantEol(original);
  const newLines = normalizeNewlines(newText).split("\n");
  const joinLines = (from: number, to: number) => {
    let text = "";
    for (let i = from; i < to; i++) text += origLines[i]! + endings[i]!;
    return text;
  };
  let content = "";
  let cursor = 0;
  for (const idx of found) {
    content += joinLines(cursor, idx);
    const last = idx + height - 1;
    const blockEol = (endings.slice(idx, last).find(Boolean) ?? endings[last]) || fileEol;
    // The block ends as the replaced one did: with its line ending, or none at the end of the file.
    content += reindent(newLines, oldLines, origLines.slice(idx, idx + height)).join(blockEol) + endings[last]!;
    cursor = idx + height;
  }
  return { lines, content: content + joinLines(cursor, origLines.length) };
}

export function ambiguousSpacingMessage(path: string, lines: number[]): string {
  return `oldText corresponde a ${lines.length} trechos diferentes em ${path} (linhas: ${lines.join(", ")}) apenas com espaçamento flexível — ambíguo. Forneça mais contexto em oldText para identificar um único trecho`;
}

/**
 * Smart file edit function that handles exact, newline-normalized, and fuzzy whitespace matches.
 * Only the replaced stretch is rewritten: the line endings of the rest of the file stay as
 * they are, also in a file that mixes CRLF and LF.
 */
export async function smartEditFile(options: EditOptions): Promise<EditResult> {
  const { path, oldText, newText, replaceAll = false, fileStates, redact = (text: string) => text } = options;

  if (!oldText) {
    return { result: "oldText não pode ser vazio", isError: true };
  }

  try {
    if (fileStates) {
      const stale = await fileStates.check(path);
      if (stale.stale) {
        return { result: staleFileMessage(path, stale.detail), isError: true };
      }
    }
    const originalRaw = await readUtf8(path);
    const fileEol = dominantEol(originalRaw);

    // Strategy 1: Exact match
    if (originalRaw.includes(oldText)) {
      // A single-line oldText can match exactly in a CRLF file while newText arrives with
      // bare LF, which would mix line endings.
      const replacement = withEol(newText, eolOf(oldText, fileEol));
      let updated: string;
      if (replaceAll) {
        updated = originalRaw.split(oldText).join(replacement);
      } else {
        const idx = originalRaw.indexOf(oldText);
        updated = originalRaw.slice(0, idx) + replacement + originalRaw.slice(idx + oldText.length);
      }
      if (updated === originalRaw) {
        await fileStates?.remember(path, originalRaw).catch(() => {});
        return { result: `Nenhuma alteração em ${path}`, isError: false };
      }
      await writeFile(path, updated, "utf8");
      await fileStates?.remember(path, updated).catch(() => {});
      await log("info", `smartEditFile (exact): ${path}`);
      return {
        result: `Editado (correspondência exata): ${path}`,
        isError: false,
        matchType: "exact",
        diff: unifiedDiff(originalRaw, updated, path),
      };
    }

    // Strategy 2: Normalized Newlines (\r\n vs \n)
    const normOriginal = normalizeNewlines(originalRaw);
    const normOld = normalizeNewlines(oldText);

    if (normOriginal.includes(normOld)) {
      const starts: number[] = [];
      for (let idx = normOriginal.indexOf(normOld); idx !== -1; idx = normOriginal.indexOf(normOld, idx + normOld.length)) {
        starts.push(idx);
        if (!replaceAll) break;
      }
      let updated = "";
      let cursor = 0;
      for (const start of starts) {
        const from = originalIndex(originalRaw, start);
        const to = originalIndex(originalRaw, start + normOld.length);
        updated += originalRaw.slice(cursor, from) + withEol(newText, eolOf(originalRaw.slice(from, to), fileEol));
        cursor = to;
      }
      updated += originalRaw.slice(cursor);
      await writeFile(path, updated, "utf8");
      await fileStates?.remember(path, updated).catch(() => {});
      await log("info", `smartEditFile (normalized_newlines): ${path}`);
      return {
        result: `Editado (correspondência de quebras de linha ajustadas): ${path}`,
        isError: false,
        matchType: "normalized_newlines",
        diff: unifiedDiff(originalRaw, updated, path),
      };
    }

    // Strategy 3: Fuzzy Line-by-Line Whitespace Matching
    const { lines, content } = editIgnoringSpacing(originalRaw, oldText, newText, replaceAll);
    if (content !== undefined) {
      await writeFile(path, content, "utf8");
      await fileStates?.remember(path, content).catch(() => {});
      await log("info", `smartEditFile (fuzzy_whitespace): ${path}`);
      return {
        result:
          lines.length > 1
            ? `Editado (correspondência flexível de espaçamento, ${lines.length} ocorrências): ${path}`
            : `Editado (correspondência flexível de espaçamento): ${path}`,
        isError: false,
        matchType: "fuzzy_whitespace",
        diff: unifiedDiff(originalRaw, content, path),
      };
    }
    if (lines.length > 1) {
      return {
        result: `${ambiguousSpacingMessage(path, lines)}, ou use replaceAll: true se a intenção é editar todas as ocorrências.`,
        isError: true,
      };
    }

    return { result: `oldText não encontrado em ${path}.${currentExcerpt(redact(originalRaw), oldText)}`, isError: true };
  } catch (e) {
    return { result: `Erro ao editar ${path}: ${String(e)}`, isError: true };
  }
}
