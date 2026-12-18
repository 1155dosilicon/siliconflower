import { formatTokenCount } from "../context.js";
import { modeLabel } from "../modes.js";
import { reasoningLabel } from "../reasoning.js";
import type { SessionState } from "../session.js";

const ANSI_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/g;

export function colorsEnabled(stream: { isTTY?: boolean } = process.stdout): boolean {
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  return Boolean(stream.isTTY);
}

export interface Styler {
  enabled: boolean;
  reset: string;
  bold: (s: string) => string;
  dim: (s: string) => string;
  italic: (s: string) => string;
  strike: (s: string) => string;
  magenta: (s: string) => string;
  brightMagenta: (s: string) => string;
  cyan: (s: string) => string;
  green: (s: string) => string;
  blue: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  gray: (s: string) => string;
}

export function createStyler(enabled = colorsEnabled()): Styler {
  const wrap = (open: string, close = "\x1b[0m") =>
    enabled ? (s: string) => `${open}${s}${close}` : (s: string) => s;
  return {
    enabled,
    reset: enabled ? "\x1b[0m" : "",
    bold: wrap("\x1b[1m"),
    dim: wrap("\x1b[2m"),
    italic: wrap("\x1b[3m"),
    strike: wrap("\x1b[9m"),
    magenta: wrap("\x1b[35m"),
    brightMagenta: wrap("\x1b[95m"),
    cyan: wrap("\x1b[36m"),
    green: wrap("\x1b[32m"),
    blue: wrap("\x1b[34m"),
    yellow: wrap("\x1b[33m"),
    red: wrap("\x1b[31m"),
    gray: wrap("\x1b[90m"),
  };
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/** Extracts the compact unified diff that edit_file/apply_patch append to the tool result. */
export function extractDiffFromToolResult(result: string): string | undefined {
  const marker = "\nDiff:\n";
  const index = result.indexOf(marker);
  if (index === -1) return undefined;
  let diff = result.slice(index + marker.length);
  const diagnostics = diff.indexOf("\n\n--- Diagnósticos");
  if (diagnostics !== -1) diff = diff.slice(0, diagnostics);
  const trimmed = diff.trimEnd();
  return trimmed || undefined;
}

/** Colors a unified diff for the terminal: additions green, removals red, hunks cyan. */
export function formatUnifiedDiff(diff: string, styler: Styler, indent = "     ", maxLines = 240): string {
  const lines = stripControls(diff).split("\n");
  const rendered: string[] = [];
  let oldNo = 0;
  let newNo = 0;
  // Lines left in the current hunk: they tell content from the headers of the next file.
  let oldLeft = 0;
  let newLeft = 0;
  const gutter = (oldNum: string, newNum: string) => `${oldNum.padStart(4)} ${newNum.padStart(4)} │ `;
  for (const line of lines) {
    const inHunk = oldLeft > 0 || newLeft > 0;
    // `---`/`+++` are file headers only outside a hunk. Inside a hunk they can be
    // content lines (a removal whose text starts with `--`, an addition starting with `++`).
    if (!inHunk && (line.startsWith("+++") || line.startsWith("---"))) {
      rendered.push(`${indent}${styler.bold(styler.gray(line))}`);
      continue;
    }
    if (line.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (match) {
        oldNo = Number(match[1]);
        oldLeft = Number(match[2] ?? 1);
        newNo = Number(match[3]);
        newLeft = Number(match[4] ?? 1);
      }
      rendered.push(`${indent}${styler.cyan(line)}`);
      continue;
    }
    if (!inHunk || line.length === 0) {
      rendered.push(`${indent}${styler.gray(line)}`);
      continue;
    }
    const sign = line[0];
    if (sign === "+") {
      newLeft--;
      rendered.push(`${indent}${styler.green(gutter("", String(newNo++)) + line)}`);
    } else if (sign === "-") {
      oldLeft--;
      rendered.push(`${indent}${styler.red(gutter(String(oldNo++), "") + line)}`);
    } else if (sign === " ") {
      oldLeft--;
      newLeft--;
      rendered.push(`${indent}${styler.gray(gutter(String(oldNo++), String(newNo++)) + line)}`);
    } else {
      // Truncation note or other non-diff text.
      rendered.push(`${indent}${styler.italic(styler.gray(line))}`);
    }
  }
  if (rendered.length > maxLines) {
    const omitted = rendered.length - maxLines;
    return [...rendered.slice(0, maxLines), `${indent}${styler.italic(styler.gray(`… (${omitted} linha(s) de diff omitidas))`))}`].join("\n");
  }
  return rendered.join("\n");
}

/**
 * Removes terminal control sequences (CSI, OSC, DCS...) and control characters from untrusted
 * text (command output, model text, file contents), keeping only line breaks and tabs. Without
 * this, a command that runs `clear` would erase the user's screen.
 */
export function stripControls(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\x1b[\]PX^_][^\x07\x1b\n]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]?/g, "")
    .replace(/\x1b[ -/]*[0-~]?/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Latin text and box drawing: every UTF-16 unit is exactly one terminal cell. */
const SINGLE_CELL_ONLY = /^[\u0000-\u02ff\u2500-\u257f]*$/;
const ZERO_WIDTH = /^[\p{M}\u200b-\u200d\u2060\ufeff]+$/u;
const EMOJI = /^\p{Emoji_Presentation}|\ufe0f/u;
const EAST_ASIAN_WIDE =
  /^[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u;

/** User-perceived characters: an emoji with modifiers or a letter with accents is one item. */
export function graphemes(text: string): string[] {
  return Array.from(SEGMENTER.segment(text), (part) => part.segment);
}

/** Terminal cells taken by one grapheme (0, 1 or 2). */
function graphemeWidth(grapheme: string): number {
  if (ZERO_WIDTH.test(grapheme)) return 0;
  return EMOJI.test(grapheme) || EAST_ASIAN_WIDE.test(grapheme) ? 2 : 1;
}

/** Terminal cells taken by the text, ignoring ANSI styles (emoji and CJK take two). */
export function visibleLength(text: string): number {
  const plain = stripAnsi(text);
  if (SINGLE_CELL_ONLY.test(plain)) return plain.length;
  return graphemes(plain).reduce((sum, grapheme) => sum + graphemeWidth(grapheme), 0);
}

/**
 * Cell offset (`row * columns + col`) where the text ends in a terminal of that width. It
 * includes the blank cell left when a wide character does not fit at the end of a row.
 */
export function wrappedLength(text: string, columns: number): number {
  const width = Math.max(1, columns);
  const plain = stripAnsi(text);
  if (SINGLE_CELL_ONLY.test(plain)) return plain.length;
  let offset = 0;
  for (const grapheme of graphemes(plain)) {
    const cells = Math.min(graphemeWidth(grapheme), width);
    const col = offset % width;
    if (cells === 2 && col === width - 1) offset++;
    offset += cells;
  }
  return offset;
}

/** Cuts plain text to at most `cells` terminal cells, marking the cut with `…`. */
export function clipCells(text: string, cells: number, keep: "start" | "end" = "start"): string {
  if (visibleLength(text) <= cells) return text;
  const parts = graphemes(text);
  if (keep === "end") parts.reverse();
  const kept: string[] = [];
  let used = 1;
  for (const part of parts) {
    used += graphemeWidth(part);
    if (used > cells) break;
    kept.push(part);
  }
  return keep === "end" ? `…${kept.reverse().join("")}` : `${kept.join("")}…`;
}

/** Joins items into lines of at most `columns` cells, breaking only between items. */
export function wrapItems(items: readonly string[], separator: string, columns: number): string[] {
  const lines: string[] = [];
  for (const item of items) {
    const last = lines[lines.length - 1];
    if (last !== undefined && visibleLength(last) + separator.length + visibleLength(item) <= columns) {
      lines[lines.length - 1] = `${last}${separator}${item}`;
    } else {
      lines.push(item);
    }
  }
  return lines;
}

export function divider(columns = process.stdout.columns ?? 80, styler = createStyler()): string {
  const width = Math.max(1, Math.min(Math.floor(columns) || 1, 140));
  return styler.gray("─".repeat(width));
}

export function formatStatusBar(
  state: Pick<
    SessionState,
    | "model"
    | "reasoning"
    | "mode"
    | "toolCount"
    | "skillCount"
    | "mcpActive"
    | "mcpTotal"
    | "apiTokens"
    | "estimatedTokens"
    | "agent"
    | "bypassPermissions"
  >,
  baseURL: string,
  styler = createStyler()
): string {
  const tokens = formatTokenCount(state.apiTokens || state.estimatedTokens);
  const mcpTotal = state.mcpTotal ?? 0;
  const mcpActive = state.mcpActive ?? 0;
  const mcpLabel =
    mcpTotal === 0
      ? `${styler.gray("MCP:")} ${styler.gray("0")}`
      : mcpActive === mcpTotal
        ? `${styler.green("MCP:")} ${mcpActive}/${mcpTotal}`
        : mcpActive > 0
          ? `${styler.yellow("MCP:")} ${mcpActive}/${mcpTotal}`
          : `${styler.red("MCP:")} 0/${mcpTotal}`;
  const parts = [
    `${styler.green("Model:")} ${state.model}`,
    `${styler.magenta("Reasoning:")} ${reasoningLabel(state.reasoning, baseURL, state.model)}`,
    `${styler.blue("Mode:")} ${modeLabel(state.mode)}`,
    ...(state.bypassPermissions ? [styler.bold(styler.yellow("Bypass: ON"))] : []),
    ...(state.agent ? [`${styler.brightMagenta("Agent:")} ${state.agent}`] : []),
    mcpLabel,
    `${styler.yellow("Tools:")} ${state.toolCount}`,
    `${styler.cyan("Skills:")} ${state.skillCount}`,
    `${styler.red("Tokens:")} ${tokens}`,
  ];
  return parts.join("  ");
}
