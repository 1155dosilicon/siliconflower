import type { McpTool, Mode } from "./types.js";

const PLAN_READ_ONLY_TOOLS = new Set([
  "read_file",
  "read_media",
  "grep_content",
  "repo_map",
  "find_symbol",
  "list_worktrees",
  "ask_question",
  "read_logs",
  "list_directory",
  "file_info",
  "search_files",
  "web_fetch",
  "web_search",
  "show_hooks",
  "read_skill",
  "todowrite",
  "mcp_list_resources",
  "mcp_read_resource",
  "mcp_describe_tool",
  "mcp_activate_tool",
]);

/** Tools whose read-only use depends on the `action` argument (see isToolAllowedInMode). */
const ACTION_GATED_TOOLS = new Set(["manage_background_task", "memory", "artifact"]);

/**
 * An MCP tool is allowed under read-only policies only when the server explicitly declares
 * `readOnlyHint: true` and does not declare `destructiveHint: true` (e.g. `lsp_*` in anvil-unix).
 */
export function isReadOnlyMcpTool(tool?: Pick<McpTool, "server" | "annotations">): boolean {
  if (!tool || tool.server === "builtin" || tool.server === "skill") return false;
  return tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true;
}

/** Whether a tool has any use under the read-only policy, to leave the others out of the schema list. */
export function hasReadOnlyUse(name: string, tool?: Pick<McpTool, "server" | "annotations">): boolean {
  return PLAN_READ_ONLY_TOOLS.has(name) || ACTION_GATED_TOOLS.has(name) || isReadOnlyMcpTool(tool);
}

export function isToolAllowedInMode(
  mode: Mode,
  name: string,
  args: Record<string, unknown> = {},
  tool?: Pick<McpTool, "server" | "annotations">
): boolean {
  if (mode !== "plano") return true;
  if (name === "manage_background_task") {
    return args.action === "list" || args.action === "status";
  }
  if (name === "memory") return args.action === "recall";
  if (name === "artifact") return args.action === "read" || args.action === "list";
  return PLAN_READ_ONLY_TOOLS.has(name) || isReadOnlyMcpTool(tool);
}

/** Native read-only tools that can safely run at the same time as each other. */
const BUILTIN_CONCURRENCY_SAFE = new Set([
  "read_file",
  "read_media",
  "grep_content",
  "repo_map",
  "find_symbol",
  "list_worktrees",
  "read_logs",
  "list_directory",
  "file_info",
  "search_files",
  "web_fetch",
  "web_search",
  "show_hooks",
  "mcp_list_resources",
  "mcp_read_resource",
  "mcp_describe_tool",
]);

/**
 * Whether a tool call may run concurrently with other read-only calls of the same step.
 * MCP tools follow `annotations.readOnlyHint` (and never `destructiveHint`); native tools
 * carry the flag explicitly, with the read-only list above as a fallback.
 */
export function isConcurrencySafeTool(
  tool: Pick<McpTool, "server" | "name" | "annotations"> & { concurrencySafe?: boolean }
): boolean {
  if (tool.concurrencySafe !== undefined) return tool.concurrencySafe;
  if (tool.server === "builtin") return BUILTIN_CONCURRENCY_SAFE.has(tool.name);
  if (tool.server === "skill") return true;
  return isReadOnlyMcpTool(tool);
}
