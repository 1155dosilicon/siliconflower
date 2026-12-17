import { createHash } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ensureDir, getWorkspaceDataDir, tempSiblingPath } from "./fs-util.js";
import { resolveWorkspaceRoot } from "./project.js";
import type { McpOAuthConfig, McpServerConfig, McpTransport } from "./types.js";

/** Project-level MCP servers, reviewed and trusted by its content hash before they connect. */
export const PROJECT_MCP_FILE = ".mcp.json";
/** Trusted hashes live with the workspace data, never inside the project. */
export const TRUSTED_MCP_FILE = "trusted-mcp.json";

export interface ProjectMcpProposalServer {
  name: string;
  /** Short, secret-free description (no arguments or expanded env values). */
  summary: string;
}

export interface ProjectMcpProposal {
  path: string;
  hash: string;
  servers: ProjectMcpProposalServer[];
}

export interface LoadedProjectMcp {
  path: string;
  hash: string;
  servers: Record<string, McpServerConfig>;
  warnings: string[];
}

export interface ProjectMcpResolution {
  status: "none" | "trusted" | "approved" | "denied" | "unapproved" | "invalid";
  servers: Record<string, McpServerConfig>;
  proposal?: ProjectMcpProposal;
  warnings: string[];
  error?: string;
}

export function projectMcpPath(cwd: string = process.cwd()): string {
  return join(resolveWorkspaceRoot(cwd), PROJECT_MCP_FILE);
}

export function trustedMcpFile(cwd: string = process.cwd()): string {
  return join(getWorkspaceDataDir(cwd), TRUSTED_MCP_FILE);
}

/**
 * Trust hash of a `.mcp.json`: the raw file plus the servers after `${VAR}` expansion. Changing
 * a variable used by the file changes what runs, so it must invalidate the approval and ask again.
 */
function hashOf(raw: string, expandedServers: Record<string, McpServerConfig>): string {
  return createHash("sha256")
    .update(raw)
    .update("\0")
    .update(JSON.stringify(expandedServers))
    .digest("hex");
}

/** Expands `${VAR}` and `${VAR:-default}` in a string; missing variables become empty and are reported. */
export function expandMcpEnv(value: string, env: NodeJS.ProcessEnv = process.env, missing?: Set<string>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_all, name: string, fallback: string | undefined) => {
    const found = env[name];
    if (found !== undefined) return found;
    if (fallback !== undefined) return fallback;
    missing?.add(name);
    return "";
  });
}

function expandedString(value: unknown, env: NodeJS.ProcessEnv, missing: Set<string>): string | undefined {
  return typeof value === "string" ? expandMcpEnv(value, env, missing) : undefined;
}

function expandedRecord(value: unknown, env: NodeJS.ProcessEnv, missing: Set<string>): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") out[key] = expandMcpEnv(raw, env, missing);
  }
  return Object.keys(out).length ? out : undefined;
}

function expandedList(value: unknown, env: NodeJS.ProcessEnv, missing: Set<string>): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string").map((item) => expandMcpEnv(item, env, missing));
}

function transportKind(value: unknown): McpTransport | undefined {
  return value === "stdio" || value === "http" || value === "sse" ? value : undefined;
}

/** Expands a raw `.mcp.json` server entry into a runtime `McpServerConfig`. */
export function expandProjectServer(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env
): { config?: McpServerConfig; warnings: string[] } {
  const warnings: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { warnings: ["entrada de servidor ignorada: precisa ser um objeto"] };
  }
  const data = raw as Record<string, unknown>;
  const missing = new Set<string>();
  const command = expandedString(data.command, env, missing);
  const url = expandedString(data.url, env, missing);
  if (!command?.trim() && !url?.trim()) {
    return { warnings: ["entrada de servidor ignorada: precisa de \"command\" (stdio) ou \"url\" (HTTP/SSE)"] };
  }
  const args = expandedList(data.args, env, missing);
  const serverEnv = expandedRecord(data.env, env, missing);
  const headers = expandedRecord(data.headers, env, missing);
  const cwd = expandedString(data.cwd, env, missing);
  const roots = expandedList(data.roots, env, missing);
  const transport = transportKind(data.transport) ?? transportKind(data.type);
  const oauthRaw = data.oauth && typeof data.oauth === "object" && !Array.isArray(data.oauth) ? (data.oauth as Record<string, unknown>) : undefined;
  let oauth: McpOAuthConfig | undefined;
  if (oauthRaw) {
    oauth = {
      ...(typeof oauthRaw.accessToken === "string" ? { accessToken: expandMcpEnv(oauthRaw.accessToken, env, missing) } : {}),
      ...(typeof oauthRaw.tokenUrl === "string" ? { tokenUrl: expandMcpEnv(oauthRaw.tokenUrl, env, missing) } : {}),
      ...(typeof oauthRaw.clientId === "string" ? { clientId: expandMcpEnv(oauthRaw.clientId, env, missing) } : {}),
      ...(typeof oauthRaw.clientSecret === "string" ? { clientSecret: expandMcpEnv(oauthRaw.clientSecret, env, missing) } : {}),
      ...(typeof oauthRaw.scope === "string" ? { scope: expandMcpEnv(oauthRaw.scope, env, missing) } : {}),
    };
  }
  const timeoutMs = Number(data.timeoutMs);
  const config: McpServerConfig = {
    ...(command?.trim() ? { command } : {}),
    ...(args ? { args } : {}),
    ...(serverEnv ? { env: serverEnv } : {}),
    ...(cwd?.trim() ? { cwd } : {}),
    ...(url?.trim() ? { url } : {}),
    ...(headers ? { headers } : {}),
    ...(data.enabled === false ? { enabled: false } : {}),
    ...(transport ? { transport } : {}),
    ...(oauth ? { oauth } : {}),
    ...(roots ? { roots } : {}),
    ...(data.eager === true ? { eager: true } : {}),
    ...(data.sampling === false ? { sampling: false } : {}),
    ...(Array.isArray(data.allowedTools) ? { allowedTools: data.allowedTools.filter((t): t is string => typeof t === "string") } : {}),
    ...(Array.isArray(data.disabledTools) ? { disabledTools: data.disabledTools.filter((t): t is string => typeof t === "string") } : {}),
    ...(data.timeoutMs !== undefined && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
  };
  if (missing.size) warnings.push(`variáveis de ambiente não definidas: ${[...missing].sort().join(", ")}`);
  return { config, warnings };
}

/**
 * Reads `<workspace-root>/.mcp.json`; null when the file does not exist. The hash covers the
 * raw content and the expanded servers (see `hashOf`).
 */
export async function readProjectMcp(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): Promise<LoadedProjectMcp | null> {
  const path = projectMcpPath(cwd);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`não foi possível ler ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new Error(`${path} não é um JSON válido (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${path} precisa conter um objeto JSON com "mcpServers"`);
  }
  const rawServers = (data as { mcpServers?: unknown }).mcpServers;
  if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) {
    throw new Error(`${path} precisa conter { "mcpServers": { ... } }`);
  }
  const servers: Record<string, McpServerConfig> = {};
  const warnings: string[] = [];
  for (const [name, entry] of Object.entries(rawServers as Record<string, unknown>)) {
    const expanded = expandProjectServer(entry, env);
    for (const warning of expanded.warnings) warnings.push(`${name}: ${warning}`);
    if (expanded.config) servers[name] = expanded.config;
  }
  return { path, hash: hashOf(raw, servers), servers, warnings };
}

interface TrustEntry {
  hash: string;
  approvedAt?: string;
}

async function readTrustedMap(cwd: string): Promise<Record<string, TrustEntry>> {
  try {
    const raw = await readFile(trustedMcpFile(cwd), "utf8");
    const data = JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    const out: Record<string, TrustEntry> = {};
    for (const [file, value] of Object.entries(data)) {
      if (typeof value === "string") out[resolve(file)] = { hash: value };
      else if (value && typeof value === "object" && typeof (value as { hash?: unknown }).hash === "string") {
        const entry = value as { hash: string; approvedAt?: unknown };
        out[resolve(file)] = { hash: entry.hash, ...(typeof entry.approvedAt === "string" ? { approvedAt: entry.approvedAt } : {}) };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function isProjectMcpTrusted(cwd: string, filePath: string, hash: string): Promise<boolean> {
  const map = await readTrustedMap(cwd);
  return map[resolve(filePath)]?.hash === hash;
}

export async function trustProjectMcp(cwd: string, filePath: string, hash: string): Promise<void> {
  const target = trustedMcpFile(cwd);
  await ensureDir(join(target, ".."));
  const map = await readTrustedMap(cwd);
  map[resolve(filePath)] = { hash, approvedAt: new Date().toISOString() };
  const temp = tempSiblingPath(target);
  try {
    await writeFile(temp, JSON.stringify(map, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(temp, target);
  } catch (e) {
    await rm(temp, { force: true }).catch(() => {});
    throw e;
  }
}

function safeUrlSummary(urlText: string): string {
  try {
    const url = new URL(urlText);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "url inválida";
  }
}

function serverSummary(cfg: McpServerConfig): string {
  const transport = cfg.transport ?? cfg.type;
  if (cfg.url) return `${transport === "sse" ? "sse" : "http"}: ${safeUrlSummary(cfg.url)}`;
  if (cfg.command) return `stdio: ${cfg.command}`;
  return "configuração inválida";
}

export function projectMcpProposal(loaded: LoadedProjectMcp): ProjectMcpProposal {
  const servers = Object.entries(loaded.servers).map(([name, config]) => ({
    name,
    summary: serverSummary(config),
  }));
  return { path: loaded.path, hash: loaded.hash, servers };
}

/**
 * Loads the project `.mcp.json` and enforces explicit approval: a file whose content hash
 * (raw file plus expanded `${VAR}` values) was never trusted is only used after `confirm`
 * returns true; the approval saves the hash in the workspace data dir, so editing the file
 * or changing a variable it uses asks again.
 */
export async function resolveProjectMcpServers(
  cwd: string = process.cwd(),
  opts: {
    confirm?: (proposal: ProjectMcpProposal) => Promise<boolean> | boolean;
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<ProjectMcpResolution> {
  let loaded: LoadedProjectMcp | null;
  try {
    loaded = await readProjectMcp(cwd, opts.env);
  } catch (e) {
    return { status: "invalid", servers: {}, warnings: [], error: e instanceof Error ? e.message : String(e) };
  }
  if (!loaded) return { status: "none", servers: {}, warnings: [] };
  if (await isProjectMcpTrusted(cwd, loaded.path, loaded.hash)) {
    return { status: "trusted", servers: loaded.servers, warnings: loaded.warnings };
  }
  const proposal = projectMcpProposal(loaded);
  if (!opts.confirm) {
    return { status: "unapproved", servers: {}, proposal, warnings: loaded.warnings };
  }
  let approved = false;
  try {
    approved = await opts.confirm(proposal);
  } catch {
    approved = false;
  }
  if (!approved) return { status: "denied", servers: {}, proposal, warnings: loaded.warnings };
  await trustProjectMcp(cwd, loaded.path, loaded.hash);
  return { status: "approved", servers: loaded.servers, proposal, warnings: loaded.warnings };
}
