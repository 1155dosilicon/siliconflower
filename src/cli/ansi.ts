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
  const lines = diff.split(/\r?\n/);
  const rendered: string[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  let seenHunk = false;
  const gutter = (oldNum: string, newNum: string) => `${oldNum.padStart(4)} ${newNum.padStart(4)} │ `;
  for (const line of lines) {
    // `---`/`+++` are file headers only before the first hunk. Inside a hunk they can be
    // content lines (a removal whose text starts with `--`, an addition starting with `++`).
    if (!seenHunk && (line.startsWith("+++") || line.startsWith("---"))) {
      inHunk = false;
      rendered.push(`${indent}${styler.bold(styler.gray(line))}`);
      continue;
    }
    if (line.startsWith("@@")) {
      seenHunk = true;
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match) {
        oldNo = Number(match[1]);
        newNo = Number(match[2]);
        inHunk = true;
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
      rendered.push(`${indent}${styler.green(gutter("", String(newNo++)) + line)}`);
    } else if (sign === "-") {
      rendered.push(`${indent}${styler.red(gutter(String(oldNo++), "") + line)}`);
    } else if (sign === " ") {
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

export function visibleLength(text: string): number {
  return [...stripAnsi(text)].length;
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
