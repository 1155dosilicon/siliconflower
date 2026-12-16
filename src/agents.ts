import { join, resolve, basename } from "node:path";
import { readdir, readFile, stat } from "node:fs/promises";
import { getGlobalDataDir } from "./fs-util.js";
import { resolveWorkspaceRoot } from "./project.js";
import { parseSkillFrontmatter } from "./skills.js";
import { REASONING_LEVELS, type Mode, type PermissionRules, type ReasoningLevel } from "./types.js";

export interface AgentDef {
  name: string;
  description?: string;
  /** Prompt body appended to the system prompt (the agent's personality/instructions). */
  prompt: string;
  model?: string;
  reasoning?: ReasoningLevel;
  mode?: Mode;
  /** Permission rules of the agent, merged in front of the project/user rules. */
  permissions?: PermissionRules;
  /** MCP server names exposed to the agent (absent: all configured servers). */
  mcp?: string[];
  path: string;
  scope: "user" | "project";
}

/** `~/.siliconflower/agents` */
export function userAgentsDir(): string {
  return join(getGlobalDataDir(), "agents");
}

/** `<workspace root>/.siliconflower/agents` (plus `<cwd>/.siliconflower/agents` when different). */
export function projectAgentsDirs(cwd: string = process.cwd()): string[] {
  const abs = resolve(cwd);
  const dirs: string[] = [];
  try {
    dirs.push(join(resolveWorkspaceRoot(abs), ".siliconflower", "agents"));
  } catch {
    /* no project root: only cwd */
  }
  const cwdDir = join(abs, ".siliconflower", "agents");
  if (!dirs.includes(cwdDir)) dirs.push(cwdDir);
  return dirs;
}

function parseMode(raw: string | undefined): Mode | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return undefined;
  if (value === "programacao" || value === "programação" || value === "prog") return "programação";
  if (value === "sistema" || value === "sys") return "sistema";
  if (value === "plano" || value === "plan") return "plano";
  return undefined;
}

function parseReasoning(raw: string | undefined): ReasoningLevel | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "off") return "none";
  if (value === "on") return "high";
  if (value === "med") return "medium";
  return (REASONING_LEVELS as string[]).includes(value) ? (value as ReasoningLevel) : undefined;
}

/** Splits a comma (or newline) separated frontmatter list; empty entries dropped. */
function splitList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Parses one agent `.md`: YAML frontmatter (scalar fields, lists as comma-separated) and prompt body. */
export function parseAgent(raw: string, path: string, defaultName: string, scope: "user" | "project"): AgentDef {
  const { meta, body } = parseSkillFrontmatter(raw);
  const name = (meta.name ?? "").trim() || defaultName;
  const permissions: PermissionRules = {};
  const allow = splitList(meta["permissions-allow"] ?? meta["permission-allow"]);
  const ask = splitList(meta["permissions-ask"] ?? meta["permission-ask"]);
  const deny = splitList(meta["permissions-deny"] ?? meta["permission-deny"]);
  if (allow.length) permissions.allow = allow;
  if (ask.length) permissions.ask = ask;
  if (deny.length) permissions.deny = deny;
  const mcpRaw = meta.mcp ?? meta.mcps;
  const mcp = mcpRaw === undefined ? undefined : splitList(mcpRaw);
  const model = (meta.model ?? "").trim() || undefined;
  const reasoning = parseReasoning(meta.reasoning);
  const mode = parseMode(meta.mode);
  const description = (meta.description ?? "").trim() || undefined;
  return {
    name,
    ...(description ? { description } : {}),
    prompt: body.trim(),
    ...(model ? { model } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(mode ? { mode } : {}),
    ...(Object.keys(permissions).length ? { permissions } : {}),
    ...(mcp !== undefined ? { mcp } : {}),
    path,
    scope,
  };
}

async function readAgentsFromDir(dir: string, scope: "user" | "project"): Promise<AgentDef[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch {
    return [];
  }
  const out: AgentDef[] = [];
  for (const fileName of names) {
    if (!fileName.toLowerCase().endsWith(".md")) continue;
    const full = join(dir, fileName);
    try {
      if (!(await stat(full)).isFile()) continue;
      const raw = await readFile(full, "utf8");
      out.push(parseAgent(raw, full, basename(fileName, ".md"), scope));
    } catch {
      /* skip unreadable agent */
    }
  }
  return out;
}

/** Loads `~/.siliconflower/agents/*.md` and `<projeto>/.siliconflower/agents/*.md`; project wins. */
export async function loadAgents(cwd: string = process.cwd()): Promise<AgentDef[]> {
  const merged = new Map<string, AgentDef>();
  for (const agent of await readAgentsFromDir(userAgentsDir(), "user")) merged.set(agent.name, agent);
  for (const dir of projectAgentsDirs(cwd)) {
    for (const agent of await readAgentsFromDir(dir, "project")) merged.set(agent.name, agent);
  }
  return [...merged.values()];
}

/** Merges base permission rules with the agent's rules: deny > allow > ask, agent rules first. */
export function mergePermissionRules(base: PermissionRules | undefined, agent: PermissionRules | undefined): PermissionRules | undefined {
  if (!agent) return base;
  const out: PermissionRules = {};
  for (const decision of ["deny", "allow", "ask"] as const) {
    const combined = [...(agent[decision] ?? []), ...(base?.[decision] ?? [])];
    if (combined.length) out[decision] = [...new Set(combined)];
  }
  return Object.keys(out).length ? out : undefined;
}
