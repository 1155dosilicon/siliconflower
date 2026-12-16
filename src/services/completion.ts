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

/* ------------------------ MCP `completion/complete` ------------------------ */

/** Prompts and resources of the connected servers, enough to answer completions from the cache. */
export interface McpPromptInfo {
  server: string;
  name: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

export interface McpResourceInfo {
  server: string;
  uri: string;
  name?: string;
}

/** The `completion/complete` response: at most 100 values, filtered by the typed prefix. */
export interface McpCompletionResult {
  completion: { values: string[]; total: number; hasMore: boolean };
}

export const MAX_COMPLETION_VALUES = 100;

/**
 * Answers MCP `completion/complete` from the manager's caches: argument names (and prompt names)
 * for a prompt reference, URIs for a resource reference, filtered by the prefix the server sent.
 */
export function completeFromCache(
  params: { ref: { type?: string; name?: string; uri?: string }; argument?: { name?: string; value?: string } },
  prompts: readonly McpPromptInfo[],
  resources: readonly McpResourceInfo[]
): McpCompletionResult {
  const prefix = (params.argument?.value ?? "").toLowerCase();
  const candidates: string[] = [];
  const ref = params.ref ?? {};
  if (ref.type === "ref/prompt") {
    const prompt = prompts.find((p) => p.name === ref.name);
    for (const arg of prompt?.arguments ?? []) candidates.push(arg.name);
    for (const p of prompts) candidates.push(p.name);
  } else if (ref.type === "ref/resource") {
    for (const resource of resources) candidates.push(resource.uri);
    if (ref.uri) for (const resource of resources) if (resource.name) candidates.push(resource.name);
  } else {
    for (const p of prompts) candidates.push(p.name);
    for (const resource of resources) candidates.push(resource.uri);
  }
  const seen = new Set<string>();
  const matches: string[] = [];
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    if (prefix && !candidate.toLowerCase().startsWith(prefix)) continue;
    seen.add(candidate);
    matches.push(candidate);
  }
  matches.sort((a, b) => a.localeCompare(b));
  const total = matches.length;
  const values = matches.slice(0, MAX_COMPLETION_VALUES);
  return { completion: { values, total, hasMore: total > values.length } };
}

/**
 * CLI autocomplete for MCP prompts: `/mcp:<servidor>:<prompt>` (names from the connected
 * servers' cache) and the prompt's argument names after it.
 */
export function getMcpPromptCompletion(
  text: string,
  cursor: number,
  prompts: readonly McpPromptInfo[],
  limit = 8
): CompletionResult | undefined {
  const before = text.slice(0, cursor);
  if (!before.startsWith("/mcp:")) return undefined;
  const token = /^\/mcp:([^\s:]*)(?::([^\s]*))?$/.exec(before);
  if (token) {
    const serverQuery = (token[1] ?? "").toLowerCase();
    const promptQuery = token[2];
    if (promptQuery === undefined) {
      const servers = [...new Set(prompts.map((p) => p.server))]
        .filter((server) => server.toLowerCase().startsWith(serverQuery))
        .slice(0, limit);
      if (!servers.length) return undefined;
      return {
        kind: "command",
        from: 0,
        to: cursor,
        query: token[1] ?? "",
        items: servers.map((server) => ({ label: `/mcp:${server}:`, insert: `/mcp:${server}:`, hint: "prompt MCP" })),
      };
    }
    const query = promptQuery.toLowerCase();
    const matches = prompts
      .filter((p) => p.server.toLowerCase() === serverQuery && p.name.toLowerCase().startsWith(query))
      .slice(0, limit);
    if (!matches.length) return undefined;
    return {
      kind: "command",
      from: 0,
      to: cursor,
      query: promptQuery,
      items: matches.map((p) => ({
        label: `/mcp:${p.server}:${p.name}`,
        insert: `/mcp:${p.server}:${p.name} `,
        ...(p.description ? { hint: p.description } : {}),
      })),
    };
  }
  // Argument names after the prompt: `/mcp:<servidor>:<prompt> arg=valor ...`
  const argsMatch = /^\/mcp:([^\s:]+):(\S+)\s+(.*)$/.exec(before);
  if (!argsMatch) return undefined;
  const [, server, promptName, typed] = argsMatch!;
  const prompt = prompts.find((p) => p.server === server && p.name === promptName);
  if (!prompt?.arguments?.length) return undefined;
  // The token being typed: after the last space of the argument text.
  const partial = (typed ?? "").slice((typed ?? "").lastIndexOf(" ") + 1);
  if (partial.includes("=")) return undefined;
  const query = partial.toLowerCase();
  const args = prompt.arguments.filter((arg) => arg.name.toLowerCase().startsWith(query)).slice(0, limit);
  if (!args.length) return undefined;
  const from = before.length - partial.length;
  return {
    kind: "command",
    from,
    to: cursor,
    query: partial,
    items: args.map((arg) => ({
      label: `${arg.name}=`,
      insert: `${arg.name}=`,
      ...(arg.description ? { hint: arg.description } : {}),
    })),
  };
}
