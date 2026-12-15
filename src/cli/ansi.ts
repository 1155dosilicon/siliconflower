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

export function visibleLength(text: string): number {
  return [...stripAnsi(text)].length;
}

export function divider(columns = process.stdout.columns ?? 80, styler = createStyler()): string {
  const width = Math.max(20, Math.min(columns, 140));
  return styler.gray("─".repeat(width));
}

export function formatStatusBar(
  state: Pick<SessionState, "model" | "reasoning" | "mode" | "toolCount" | "skillCount" | "apiTokens" | "estimatedTokens">,
  baseURL: string,
  styler = createStyler()
): string {
  const tokens = formatTokenCount(state.apiTokens || state.estimatedTokens);
  const parts = [
    `${styler.green("Model:")} ${state.model}`,
    `${styler.magenta("Reasoning:")} ${reasoningLabel(state.reasoning, baseURL)}`,
    `${styler.blue("Mode:")} ${modeLabel(state.mode)}`,
    `${styler.yellow("Tools:")} ${state.toolCount}`,
    `${styler.cyan("Skills:")} ${state.skillCount}`,
    `${styler.red("Tokens:")} ${tokens}`,
  ];
  return parts.join("  ");
}
