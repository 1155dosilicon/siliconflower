import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { plainWindowsPath } from "./fs-util.js";
import { isWindows } from "./platform.js";
import type { McpTool, Mode, PermissionRules } from "./types.js";
import { globToRegex } from "./glob-util.js";
import { commandRisk, usesTerminalElevation } from "./command-risk.js";
import { splitCommand } from "./command-split.js";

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
    return args.action === "list" || args.action === "status" || args.action === "wait";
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

export type PermissionDecision = "allow" | "ask" | "deny";

/** What a permission rule is evaluated against. */
export interface PermissionRequest {
  toolName: string;
  args: Record<string, unknown>;
  cwd?: string;
  mcpTool?: Pick<McpTool, "server" | "name" | "originalName" | "annotations">;
  /** Builtin marked destructive (e.g. delete_path). */
  destructive?: boolean;
}

export interface PermissionEvaluation {
  decision: PermissionDecision;
  /** Rule that decided; absent when the default decided. */
  rule?: string;
  /** Why the default asks, shown to the user. */
  reason?: string;
  /** True when no rule matched and the smart default decided. */
  defaulted: boolean;
}

/** Glob for names and shell commands: `*` crosses `/` too (a command has paths in it). */
function wildcardRegex(pattern: string): RegExp {
  let re = "";
  for (const ch of pattern) {
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

function matchesWildcard(pattern: string, value: string): boolean {
  if (pattern === "=") return value === "";
  if (pattern.startsWith("=")) return value === pattern.slice(1);
  return wildcardRegex(pattern).test(value);
}

/** Short names of Windows (`SEGRED~1`) written in full; a file that does not exist yet, by its folder. */
function withoutShortNames(path: string): string {
  if (!isWindows() || !/~\d/.test(path)) return path;
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(withoutShortNames(parent), basename(path));
  }
}

function pathCandidates(value: string, cwd: string): { abs: string; rel: string } {
  const plain = isWindows() ? plainWindowsPath(value) : value;
  const abs = withoutShortNames(isAbsolute(plain) ? resolve(plain) : resolve(cwd, plain));
  const rel = relative(withoutShortNames(cwd), abs).replace(/\\/g, "/");
  return { abs: abs.replace(/\\/g, "/"), rel };
}

function matchesPath(pattern: string, value: string, cwd: string): boolean {
  const { abs, rel } = pathCandidates(value, cwd);
  // Windows does not tell case apart: neither may a rule that protects a file.
  const same = (a: string, b: string) => (isWindows() ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (pattern.startsWith("=")) return same(pattern.slice(1), abs) || same(pattern.slice(1), rel);
  let re: RegExp;
  try {
    re = new RegExp(globToRegex(pattern.replace(/\\/g, "/")).source, isWindows() ? "i" : "");
  } catch {
    // A hand-edited or old config may hold an invalid glob (e.g. `path:[z-a]`): an unusable
    // rule must never throw and break every tool call that carries a path.
    return false;
  }
  return re.test(pattern.startsWith("/") || (isWindows() && /^[a-z]:/i.test(pattern)) ? abs : rel);
}

function pathArguments(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["path", "destination", "source"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) out.push(value);
  }
  return out;
}

const RULE_PREFIXES = ["tool:", "mcp:", "command:", "shell:", "path:"] as const;

/**
 * Splits a recognised rule prefix, normalised to lowercase so `TOOL:`/`COMMAND:`/`SHELL:`/
 * `PATH:`/`MCP:` behave like their lowercase forms (validation already accepts any case).
 */
function splitRulePrefix(rule: string): { prefix: string; rest: string } | undefined {
  const colon = rule.indexOf(":");
  if (colon === -1) return undefined;
  const prefix = rule.slice(0, colon + 1).toLowerCase();
  if (!(RULE_PREFIXES as readonly string[]).includes(prefix)) return undefined;
  return { prefix, rest: rule.slice(colon + 1) };
}

/** Whether `rule` applies to the request, by tool, MCP server/tool, command or path. */
function ruleMatches(rule: string, req: PermissionRequest): boolean {
  const cwd = req.cwd ?? process.cwd();
  if (rule === "*" || rule === "all") return true;
  const prefixed = splitRulePrefix(rule);
  if (prefixed?.prefix === "mcp:") {
    if (!req.mcpTool) return false;
    const rest = prefixed.rest;
    const slash = rest.indexOf("/");
    const serverPattern = slash === -1 ? rest : rest.slice(0, slash);
    const toolPattern = slash === -1 ? "*" : rest.slice(slash + 1);
    if (!matchesWildcard(serverPattern || "*", req.mcpTool.server)) return false;
    const names = [req.toolName, req.mcpTool.name, req.mcpTool.originalName].filter((n): n is string => Boolean(n));
    return names.some((name) => matchesWildcard(toolPattern || "*", name));
  }
  if (prefixed?.prefix === "command:" || prefixed?.prefix === "shell:") {
    if (req.toolName !== "execute_command") return false;
    const pattern = prefixed.rest;
    const command = typeof req.args.command === "string" ? req.args.command.trim() : "";
    return matchesWildcard(pattern, command);
  }
  if (prefixed?.prefix === "path:") {
    const pattern = prefixed.rest;
    return pathArguments(req.args).some((value) => matchesPath(pattern, value, cwd));
  }
  const toolPattern = prefixed?.prefix === "tool:" ? prefixed.rest : rule;
  const names = [req.toolName, req.mcpTool?.originalName, req.mcpTool?.name].filter((n): n is string => Boolean(n));
  return names.some((name) => matchesWildcard(toolPattern, name));
}

/**
 * Smart default when no rule matches: `pkexec` and global installs ask (see command-risk.ts), and so do destructive tools (builtin `destructive` or MCP
 * `destructiveHint`) ask; read-only and ordinary tools run. MCP tools marked `readOnlyHint`
 * are always allowed by default; an unannotated MCP tool is not destructive by declaration.
 */
export function defaultPermission(req: PermissionRequest): PermissionDecision {
  if (req.mcpTool) {
    const annotations = req.mcpTool.annotations;
    if (annotations?.destructiveHint === true) return "ask";
    return "allow";
  }
  return req.destructive || requestRisk(req) ? "ask" : "allow";
}

function requestRisk(req: PermissionRequest): string | undefined {
  return req.toolName === "execute_command" ? commandRisk(String(req.args.command ?? "")) : undefined;
}

/**
 * Evaluates allow/ask/deny rules for a tool call. Precedence: `deny` (never runs), then `allow`
 * (explicitly permitted, even if a broader `ask` rule also matches), then `ask`. Rules match:
 * - tool name globs (`edit_file`, `mcp_*`), or `tool:<glob>`;
 * - `mcp:<servidor>/<ferramenta>` (either side may be `*` or omitted);
 * - `command:<glob>` / `shell:<glob>` against `execute_command` (prefix `=` for exact text);
 * - `path:<glob>` against file arguments (relative to cwd; absolute when starting with `/` or, on Windows, `C:`).
 * A chained command is checked piece by piece (see evaluateChainedCommand).
 */
export function evaluateToolPermission(rules: PermissionRules | undefined, req: PermissionRequest): PermissionEvaluation {
  if (req.toolName === "execute_command" && !req.mcpTool) return evaluateChainedCommand(rules, req);
  for (const [decision, list] of [
    ["deny", rules?.deny],
    ["allow", rules?.allow],
    ["ask", rules?.ask],
  ] as const) {
    for (const rule of list ?? []) {
      if (ruleMatchesSafe(rule, req)) return { decision, rule, defaulted: false };
    }
  }
  return defaultEvaluation(req);
}

function ruleMatchesSafe(rule: string, req: PermissionRequest): boolean {
  try {
    return ruleMatches(rule, req);
  } catch {
    // A broken rule (e.g. a hand-edited invalid glob) is inert instead of failing the tool.
    return false;
  }
}

/** A `command:` rule whose `*` covers only part of the text, so it must not cover a second command. */
function isPartialCommandRule(rule: string): boolean {
  const prefixed = splitRulePrefix(rule);
  if (prefixed?.prefix !== "command:" && prefixed?.prefix !== "shell:") return false;
  return !prefixed.rest.startsWith("=") && !/^\*+$/.test(prefixed.rest);
}

/**
 * Permission of a shell command, which may chain several (`a; b`, `a && b`, `$(b)`): `deny` and
 * `ask` apply when any piece matches; `allow` with a wildcard only when every piece is allowed.
 */
function evaluateChainedCommand(rules: PermissionRules | undefined, req: PermissionRequest): PermissionEvaluation {
  const { parts, opaque } = splitCommand(String(req.args.command ?? ""));
  const pieces = parts.map((command) => ({ ...req, args: { ...req.args, command } }));
  const find = (list: string[] | undefined, targets: PermissionRequest[]) =>
    list?.find((rule) => targets.some((target) => ruleMatchesSafe(rule, target)));

  const denied = find(rules?.deny, [req, ...pieces]);
  if (denied !== undefined) return { decision: "deny", rule: denied, defaulted: false };

  const allow = rules?.allow ?? [];
  const whole = find(allow.filter((rule) => !isPartialCommandRule(rule)), [req]);
  if (whole !== undefined) return { decision: "allow", rule: whole, defaulted: false };
  const allowedBy = pieces.map((piece) => (opaque ? undefined : find(allow, [piece])));
  if (allowedBy.length > 0 && allowedBy.every((rule) => rule !== undefined)) {
    return { decision: "allow", rule: allowedBy[0]!, defaulted: false };
  }

  const asked = find(rules?.ask, [req, ...pieces.filter((_, index) => allowedBy[index] === undefined)]);
  if (asked !== undefined) return { decision: "ask", rule: asked, defaulted: false };
  return defaultEvaluation(req);
}

/** Whether every `sudo`/`su`/`doas` of the command is released by an `allow` rule that names it. */
export function isElevationAllowed(allow: string[] | undefined, command: string): boolean {
  const rules = (allow ?? []).filter((rule) => /^(?:command|shell):.*\b(?:sudo|doas|su)\b/i.test(rule));
  const matches = (text: string, list: string[]) =>
    list.some((rule) => ruleMatchesSafe(rule, { toolName: "execute_command", args: { command: text } }));
  if (matches(command, rules.filter((rule) => !isPartialCommandRule(rule)))) return true;
  const { parts, opaque } = splitCommand(command);
  const elevated = parts.filter(usesTerminalElevation);
  return !opaque && elevated.length > 0 && elevated.every((part) => matches(part, rules));
}

function defaultEvaluation(req: PermissionRequest): PermissionEvaluation {
  const reason = requestRisk(req);
  return { decision: defaultPermission(req), ...(reason ? { reason } : {}), defaulted: true };
}

/** Identity of one permission decision as the model asked it, for the session cache. */
export function permissionRequestKey(req: PermissionRequest): string {
  if (req.mcpTool) return `mcp:${req.mcpTool.server}:${req.mcpTool.originalName ?? req.mcpTool.name}`;
  if (req.toolName === "execute_command") return `command:${String(req.args.command ?? "")}`;
  const target = req.args.path ?? req.args.destination ?? req.args.source ?? "";
  return `${req.toolName}:${String(target)}`;
}

/**
 * Syntax check for a permission rule typed by the user (`/permissions allow|ask|deny <regra>`).
 * Returns a message explaining what is wrong, or undefined when the rule is valid. Accepted
 * formats: `tool:<glob>`, `mcp:<servidor>/<ferramenta>`, `command:<glob>` (or `shell:<glob>`),
 * `path:<glob>` and a plain tool name/glob.
 */
export function validatePermissionRule(raw: string): string | undefined {
  const rule = raw.trim();
  if (!rule) {
    return "Regra vazia. Use tool:<glob>, mcp:<servidor>/<ferramenta>, command:<glob>, path:<glob> ou nome da ferramenta.";
  }
  if (/[\r\n]/.test(rule)) return "A regra não pode ter quebras de linha.";
  if (rule.length > 500) return "A regra é longa demais (máximo 500 caracteres).";
  const colon = rule.indexOf(":");
  if (colon !== -1) {
    const prefix = rule.slice(0, colon + 1).toLowerCase();
    const rest = rule.slice(colon + 1).trim();
    if (!(RULE_PREFIXES as readonly string[]).includes(prefix)) {
      return `Prefixo desconhecido "${prefix}". Use tool:, mcp:, command: (ou shell:) ou path:.`;
    }
    if (!rest) return `Regra sem valor depois de "${prefix}".`;
    if (prefix === "mcp:") {
      if (/\s/.test(rest)) return "Regra MCP não pode ter espaços: use mcp:<servidor>/<ferramenta>.";
      const slash = rest.indexOf("/");
      if (slash !== -1) {
        const server = rest.slice(0, slash);
        const tool = rest.slice(slash + 1);
        if (!server || !tool) return "Regra MCP inválida: use mcp:<servidor>/<ferramenta> (cada lado pode ser *).";
        if (tool.includes("/")) return "Regra MCP inválida: use só um / entre servidor e ferramenta.";
      }
      return undefined;
    }
    if (prefix === "tool:" && /\s/.test(rest)) return "Regra de ferramenta não pode ter espaços: use tool:<glob>.";
    if (prefix === "path:" && !rest.startsWith("=")) {
      try {
        globToRegex(rest.replace(/\\/g, "/"));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return `Glob de caminho inválido: o glob não compila (${detail}).`;
      }
    }
    return undefined;
  }
  if (/\s/.test(rule)) return "Nome de ferramenta inválido: use tool:<glob> para padrões com outros caracteres.";
  return undefined;
}

/** Rule saved when the user answers "Projeto": exact command for shell, tool name otherwise. */
export function rememberedPermissionRule(req: PermissionRequest): string {
  if (req.toolName === "execute_command") return `command:=${String(req.args.command ?? "").trim()}`;
  return req.toolName;
}

/** Ends a refusal for lack of approval: without it, models went looking for a way around the rule. */
export function approvalAdvice(req: PermissionRequest): string {
  const rule = rememberedPermissionRule(req);
  // A long or multi-line command does not fit in a rule typed by the user.
  const shown = validatePermissionRule(rule) ? "command:=<comando exato>" : rule;
  const scope = req.toolName === "execute_command" ? "só esse comando" : "essa ferramenta";
  return `Pare aqui e não tente contornar (outro comando equivalente, editar a configuração): diga ao usuário o que precisa ser aprovado. Ele pode repetir o pedido na CLI interativa ou liberar ${scope} com /permissions allow ${shown}.`;
}
