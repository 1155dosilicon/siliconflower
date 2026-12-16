/** One completion candidate shown in the CLI prompt dropdown. */
export interface CompletionSuggestion {
  /** Text shown in the popup (e.g. `src/cli/index.ts` or `/agent`). */
  label: string;
  /** Text that replaces [from, to) when accepted (includes `@` or `/`). */
  insert: string;
  hint?: string;
}

/** Completion popup state: which slice of the input the items replace. */
export interface CompletionResult {
  kind: "command" | "file";
  from: number;
  to: number;
  query: string;
  items: CompletionSuggestion[];
}

export interface SlashCommandInfo {
  name: string;
  hint?: string;
}

/** Ranks repository files against a typed query (prefix first, then basename, then substring). */
export function rankFiles(files: readonly string[], query: string, limit = 8): string[] {
  const q = query.toLowerCase().replace(/^\.\//, "");
  if (!q) {
    return [...files].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)).slice(0, limit);
  }
  const scored: { file: string; score: number }[] = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    let score = -1;
    if (lower === q) score = 0;
    else if (lower.startsWith(q)) score = 1;
    else if (base.startsWith(q)) score = 2;
    else if (lower.includes(`/${q}`)) score = 3;
    else if (base.includes(q)) score = 4;
    else if (lower.includes(q)) score = 5;
    if (score >= 0) scored.push({ file, score });
  }
  scored.sort((a, b) => a.score - b.score || a.file.length - b.file.length || a.file.localeCompare(b.file));
  return scored.slice(0, limit).map((entry) => entry.file);
}

/** Matches slash commands by prefix (or substring), keeping the declaration order. */
export function rankCommands(commands: readonly SlashCommandInfo[], query: string, limit = 8): SlashCommandInfo[] {
  const q = query.toLowerCase().replace(/^\/+/, "");
  const prefix: SlashCommandInfo[] = [];
  const rest: SlashCommandInfo[] = [];
  for (const cmd of commands) {
    const bare = cmd.name.toLowerCase().replace(/^\/+/, "");
    if (!q || bare.startsWith(q)) prefix.push(cmd);
    else if (bare.includes(q)) rest.push(cmd);
  }
  return [...prefix, ...rest].slice(0, limit);
}

/**
 * Computes the autocomplete suggestion for the token under the cursor. `/` at the start of the
 * message completes slash commands; `@...` anywhere completes repository files.
 */
export function getCompletion(
  text: string,
  cursor: number,
  options: { commands: readonly SlashCommandInfo[]; files: readonly string[]; limit?: number }
): CompletionResult | undefined {
  const before = text.slice(0, cursor);
  const tokenStart = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\n")) + 1;
  const token = before.slice(tokenStart);
  const limit = options.limit ?? 8;
  if (token.startsWith("/") && tokenStart === 0 && !token.includes("/", 1)) {
    const query = token.slice(1);
    const matches = rankCommands(options.commands, query, limit);
    if (!matches.length) return undefined;
    return {
      kind: "command",
      from: 0,
      to: cursor,
      query,
      items: matches.map((cmd) => ({
        label: cmd.name,
        insert: `${cmd.name} `,
        ...(cmd.hint ? { hint: cmd.hint } : {}),
      })),
    };
  }
  if (token.startsWith("@")) {
    const query = token.slice(1);
    const matches = rankFiles(options.files, query, limit);
    if (!matches.length) return undefined;
    return {
      kind: "file",
      from: tokenStart,
      to: cursor,
      query,
      items: matches.map((file) => ({ label: file, insert: `@${file} ` })),
    };
  }
  return undefined;
}
