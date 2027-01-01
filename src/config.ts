import { join } from "node:path";
import { chmod, readFile, realpath, rename, rm, stat, writeFile, access } from "node:fs/promises";
import { ensureDir, getGlobalDataDir, tempSiblingPath } from "./fs-util.js";
import { contextBudget } from "./context.js";
import { isWindows } from "./platform.js";
import { parsePrices } from "./cost.js";
import { isAlibabaEndpoint } from "./reasoning.js";
import { DEFAULT_WEIGHTS, type TokenWeights } from "./turn-limits.js";
import type { AppConfig, McpOAuthConfig, McpServerConfig, Mode, ModelProfiles, PermissionRules, ProviderId } from "./types.js";
import { PROVIDER_IDS, REASONING_LEVELS } from "./types.js";

const CONFIG_DIR = getGlobalDataDir();
const CONFIG_FILE = join(CONFIG_DIR, "config.json");
// It holds the API key: only the owner may read it.
const CONFIG_MODE = 0o600;

export function configDir(): string {
  return CONFIG_DIR;
}

export function configFile(): string {
  return CONFIG_FILE;
}

/** Addresses offered by the setup wizard (the Token Plan and the API of each region). */
export const ALIBABA_ENDPOINTS: { name: string; url: string }[] = [
  { name: "Token Plan (Singapura)", url: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic" },
  { name: "API Model Studio internacional (Singapura)", url: "https://dashscope-intl.aliyuncs.com/apps/anthropic" },
  { name: "API Model Studio China (Pequim)", url: "https://dashscope.aliyuncs.com/apps/anthropic" },
];

/**
 * The address the agent uses, from what is in the config: the Chat Completions ones of earlier
 * versions (`/compatible-mode/v1`, or `/v1` on the Coding Plan) become `/apps/anthropic`, and a
 * pasted `/v1/messages` is dropped, because the SDK adds it.
 */
export function messagesBaseURL(raw: string): string {
  const url = raw.trim().replace(/\/+$/, "");
  if (/\/compatible-mode(?:\/v1)?$/i.test(url)) return url.replace(/\/compatible-mode(?:\/v1)?$/i, "/apps/anthropic");
  const base = url.replace(/\/v1(?:\/messages)?$/i, "");
  return base !== url && isAlibabaEndpoint(base) && new URL(base).pathname === "/" ? `${base}/apps/anthropic` : base;
}

export async function configExists(): Promise<boolean> {
  try {
    await access(CONFIG_FILE);
    return true;
  } catch {
    return false;
  }
}

/**
 * Effective runtime config: config.json with SILICONFLOWER_API_KEY / _BASE_URL / _MODEL
 * applied on top. Never pass the result to saveConfig (it would persist the env values).
 */
export async function loadConfig(): Promise<AppConfig | null> {
  return readConfigFile(true);
}

/** config.json exactly as stored (no environment overrides); use it for editing/saving. */
export async function loadStoredConfig(): Promise<AppConfig | null> {
  return readConfigFile(false);
}

/**
 * config.json exists but cannot be used. Never treated as a missing file: the wizard would then
 * save a new one over it, losing what only the file had (hooks, MCP).
 */
export class ConfigFileError extends Error {
  constructor(detail: string) {
    super(`O arquivo de configuração ${CONFIG_FILE} ${detail}. Ele não foi alterado: corrija-o num editor de texto, ou apague-o para configurar do zero.`);
    this.name = "ConfigFileError";
  }
}

/** Null only when the file does not exist; throws ConfigFileError when it cannot be used. */
async function readConfigFile(applyEnv: boolean): Promise<AppConfig | null> {
  let raw: string;
  try {
    raw = await readFile(CONFIG_FILE, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ConfigFileError(`não pôde ser lido (${e instanceof Error ? e.message : String(e)})`);
  }
  await restrictConfigAccess();
  let data: unknown;
  try {
    // Notepad and other Windows editors may save UTF-8 with a BOM.
    data = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new ConfigFileError(`não é um JSON válido (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ConfigFileError("precisa conter um objeto JSON ({ ... })");
  }
  return normalize(data as Partial<AppConfig>, { applyEnv });
}

/** Fixes files saved by older versions. May fail on a read-only target (Nix store): that is fine. */
async function restrictConfigAccess(): Promise<void> {
  if (isWindows()) return; // no permission bits: the user's folder is already only theirs
  try {
    if (((await stat(CONFIG_FILE)).mode & 0o077) !== 0) await chmod(CONFIG_FILE, CONFIG_MODE);
  } catch {
    // The config still works; there is nothing more to do from here.
  }
}

export function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
}

/** Applies the SILICONFLOWER_* environment overrides to an already normalized config. */
export function applyEnvOverrides(config: AppConfig): AppConfig {
  const provider = process.env.SILICONFLOWER_PROVIDER?.trim().toLowerCase();
  const bypassEnv = parseBoolEnv(process.env.SILICONFLOWER_BYPASS_PERMISSIONS);
  const bypassPermissions = bypassEnv ?? config.bypassPermissions;
  const out: AppConfig = {
    ...config,
    apiKey: process.env.SILICONFLOWER_API_KEY?.trim() || config.apiKey,
    baseURL: messagesBaseURL(process.env.SILICONFLOWER_BASE_URL?.trim() || config.baseURL),
    model: process.env.SILICONFLOWER_MODEL?.trim() || config.model,
    ...(provider && PROVIDER_IDS.includes(provider as ProviderId) ? { provider: provider as ProviderId } : {}),
  };
  if (bypassPermissions) out.bypassPermissions = true;
  else delete out.bypassPermissions;
  return out;
}

/** Shorter values are not treated as secrets: replacing them would garble ordinary output. */
const MIN_SECRET_LENGTH = 8;
/** MCP `env` entries whose value is a secret (the others are paths, flags, ...). */
const SECRET_ENV_NAME = /key|token|secret|pass|auth|cookie|credential/i;

/** The API key and the MCP keys and headers of a config, as written. */
export function configSecrets(config: AppConfig): string[] {
  const out = [config.apiKey];
  for (const server of Object.values(config.mcpServers ?? {})) {
    if (!server || typeof server !== "object" || Array.isArray(server)) continue;
    const env = server.env && typeof server.env === "object" && !Array.isArray(server.env) ? server.env : {};
    for (const [name, value] of Object.entries(env)) {
      if (SECRET_ENV_NAME.test(name) && typeof value === "string") out.push(value);
    }
    const headers = server.headers && typeof server.headers === "object" && !Array.isArray(server.headers) ? server.headers : {};
    for (const value of Object.values(headers)) if (typeof value === "string") out.push(value);
    const oauth = server.oauth && typeof server.oauth === "object" ? server.oauth : undefined;
    if (oauth && typeof oauth.accessToken === "string") out.push(oauth.accessToken);
    if (oauth && typeof oauth.clientSecret === "string") out.push(oauth.clientSecret);
  }
  return out;
}

/** Masks a secret for display: `***` plus the last four characters, or just `***` when very short. */
function maskSecretValue(value: string): string {
  return value.length > 4 ? `***${value.slice(-4)}` : "***";
}

/** OAuth fields that hold credentials; `tokenUrl` is an endpoint, not a secret. */
function isSecretOAuthField(key: string): boolean {
  return key !== "tokenUrl" && SECRET_ENV_NAME.test(key);
}

function maskRecord(value: unknown, maskKey: (key: string) => boolean): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      maskKey(key) && typeof item === "string" && item ? maskSecretValue(item) : item,
    ])
  );
}

/**
 * The config as `siliconflower show` prints it: the API key and the MCP secrets (`env` values
 * with secret-looking names, every header, OAuth credentials) masked, everything else as stored.
 * Keys and types are kept, so the output still shows the config's shape without the secrets.
 */
export function maskConfigForShow(config: AppConfig): AppConfig {
  const masked: AppConfig = { ...config, apiKey: config.apiKey ? `***${config.apiKey.slice(-4)}` : "" };
  const servers = config.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return masked;
  const maskedServers: Record<string, McpServerConfig> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (!server || typeof server !== "object" || Array.isArray(server)) {
      maskedServers[name] = server;
      continue;
    }
    maskedServers[name] = {
      ...server,
      ...(server.env !== undefined
        ? { env: maskRecord(server.env, (key) => SECRET_ENV_NAME.test(key)) as Record<string, string> | undefined }
        : {}),
      ...(server.headers !== undefined ? { headers: maskRecord(server.headers, () => true) as Record<string, string> | undefined } : {}),
      ...(server.oauth !== undefined ? { oauth: maskRecord(server.oauth, isSecretOAuthField) as McpOAuthConfig | undefined } : {}),
    };
  }
  return { ...masked, mcpServers: maskedServers };
}

/**
 * Every secret siliconflower knows: those of the running config, SILICONFLOWER_API_KEY and those
 * stored in config.json (they differ when the environment overrides the file). Tool results pass
 * through redactKnownSecrets with them, so `cat ~/.siliconflower/config.json` reaches the model
 * without the key.
 */
export async function knownSecrets(config: AppConfig): Promise<string[]> {
  const found = [...configSecrets(config), process.env.SILICONFLOWER_API_KEY ?? ""];
  try {
    const stored = await loadStoredConfig();
    if (stored) found.push(...configSecrets(stored));
  } catch {
    // A damaged config.json: the running config was already counted.
  }
  const unique = new Set(found.map((s) => (typeof s === "string" ? s.trim() : "")).filter((s) => s.length >= MIN_SECRET_LENGTH));
  // Longest first, so a secret that contains another is replaced whole.
  return [...unique].sort((a, b) => b.length - a.length);
}

/** Replaces each occurrence of the given secrets with `***`. */
export function redactKnownSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join("***");
  return out;
}

export async function saveConfig(config: AppConfig): Promise<void> {
  await ensureDir(CONFIG_DIR);
  // Atomic: a crash in the middle of a save must not cost the user the API key.
  // rename() replaces the path itself, so resolve links (dotfile managers, Nix/Home Manager).
  const target = await realpath(CONFIG_FILE).catch(() => CONFIG_FILE);
  const temp = tempSiblingPath(target);
  try {
    await writeFile(temp, JSON.stringify(config, null, 2), { encoding: "utf8", mode: CONFIG_MODE });
    await rename(temp, target);
  } catch (e) {
    await rm(temp, { force: true }).catch(() => {});
    throw e;
  }
}

/** A hand-edited file may have any type in any field: a wrong one must not stop the app. */
const text = (value: unknown): string => (typeof value === "string" ? value : "");

function stringValues(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** Tool steps of one turn before asking whether to go on (`askAfterSteps`): a loop stops there. */
export const DEFAULT_ASK_AFTER_STEPS = 150;
const MAX_ASK_AFTER_STEPS = 100_000;
/**
 * Tokens of one turn (every request summed: each step sends the history again) before asking
 * (`askAfterTokens`). A loop of 140 steps once spent 5.6M. What is counted is the cost of the
 * turn, not the raw sum: input counts at `PREFILL_WEIGHT` (see `turn-limits.ts`), so the limit
 * does not move with the size of the context.
 */
export const DEFAULT_ASK_AFTER_TOKENS = 8_000_000;
const MAX_ASK_AFTER_TOKENS = 1_000_000_000;
/** Minutes of one turn before asking (`askAfterMinutes`); checked between steps. */
export const DEFAULT_ASK_AFTER_MINUTES = 60;
const MAX_ASK_AFTER_MINUTES = 24 * 60;

/**
 * How the tokens of a request weigh against `askAfterTokens` (`tokenWeights`), when the defaults
 * of `turn-limits.ts` do not match what the provider charges. `1` and `1` count the raw sum.
 */
export function tokenWeights(value: unknown): TokenWeights {
  const data = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const ratio = (raw: unknown, fallback: number) => {
    const n = Number(raw);
    return raw !== undefined && raw !== null && raw !== "" && Number.isFinite(n) ? Math.min(10, Math.max(0, n)) : fallback;
  };
  return { prefill: ratio(data.prefill, DEFAULT_WEIGHTS.prefill), cacheHit: ratio(data.cacheHit, DEFAULT_WEIGHTS.cacheHit) };
}

/** A whole number from 0 to `max`; the default when absent or not a number. */
function boundedCount(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  return value !== undefined && value !== null && value !== "" && Number.isFinite(n)
    ? Math.min(max, Math.max(0, Math.floor(n)))
    : fallback;
}

/** `askAfterSteps` of config.json, bounded; 0 never asks; the default when absent or not a number. */
export function askAfterSteps(value: unknown): number {
  return boundedCount(value, DEFAULT_ASK_AFTER_STEPS, MAX_ASK_AFTER_STEPS);
}

/** `askAfterTokens` of config.json, bounded; 0 never asks. */
export function askAfterTokens(value: unknown): number {
  return boundedCount(value, DEFAULT_ASK_AFTER_TOKENS, MAX_ASK_AFTER_TOKENS);
}

/** `askAfterMinutes` of config.json, bounded; 0 never asks. */
export function askAfterMinutes(value: unknown): number {
  return boundedCount(value, DEFAULT_ASK_AFTER_MINUTES, MAX_ASK_AFTER_MINUTES);
}

/** `provider` of config.json (or SILICONFLOWER_PROVIDER), only when it is a known adapter id. */
function parseProvider(raw: unknown): ProviderId | undefined {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return PROVIDER_IDS.includes(value as ProviderId) ? (value as ProviderId) : undefined;
}

/** Model profiles from config.json: only the three known roles, non-empty strings. */
function parseModelProfiles(value: unknown): ModelProfiles | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const data = value as Record<string, unknown>;
  const out: ModelProfiles = {};
  for (const role of ["main", "subagent", "compaction"] as const) {
    const name = text(data[role]).trim();
    if (name) out[role] = name;
  }
  return Object.keys(out).length ? out : undefined;
}

function ruleList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  return out.length ? [...new Set(out)].slice(0, 500) : undefined;
}

/** Permission rules from config.json (`allow`/`ask`/`deny`), empty lists dropped. */
function parsePermissions(value: unknown): PermissionRules | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const data = value as Record<string, unknown>;
  const out: PermissionRules = {};
  for (const decision of ["allow", "ask", "deny"] as const) {
    const list = ruleList(data[decision]);
    if (list) out[decision] = list;
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalize(data: Partial<AppConfig>, opts: { applyEnv?: boolean } = {}): AppConfig {
  const applyEnv = opts.applyEnv ?? true;
  const env = (name: string) => (applyEnv ? process.env[name]?.trim() : undefined);
  const apiKey = (env("SILICONFLOWER_API_KEY") || text(data.apiKey)).trim();
  const baseURL = messagesBaseURL(env("SILICONFLOWER_BASE_URL") || text(data.baseURL));
  const model = (env("SILICONFLOWER_MODEL") || text(data.model)).trim();
  const provider = parseProvider(env("SILICONFLOWER_PROVIDER") || data.provider);
  const modelProfiles = parseModelProfiles(data.modelProfiles);
  const permissions = parsePermissions(data.permissions);
  const prices = parsePrices(data.prices);
  const bypassEnv = parseBoolEnv(env("SILICONFLOWER_BYPASS_PERMISSIONS"));
  const bypassPermissions = bypassEnv ?? (data.bypassPermissions === true);
  const reasoning = data.reasoning && REASONING_LEVELS.includes(data.reasoning) ? data.reasoning : "high";

  let mode: Mode = "programação";
  if (typeof data.mode === "string") {
    const rawMode = data.mode.toLowerCase().trim();
    if (rawMode === "programacao" || rawMode === "programação" || rawMode === "prog") {
      mode = "programação";
    } else if (rawMode === "sistema" || rawMode === "sys") {
      mode = "sistema";
    } else if (rawMode === "plano" || rawMode === "plan") {
      mode = "plano";
    }
  }

  // Drop malformed MCP entries (null, arrays, scalars) so a bad config.json never breaks a turn.
  const rawMcp = data.mcpServers && typeof data.mcpServers === "object" && !Array.isArray(data.mcpServers)
    ? (data.mcpServers as Record<string, unknown>)
    : {};
  const mcpServers: Record<string, McpServerConfig> = {};
  for (const [name, server] of Object.entries(rawMcp)) {
    if (server && typeof server === "object" && !Array.isArray(server)) mcpServers[name] = server as McpServerConfig;
  }

  // A legacy "provider" key may still sit in config.json; it is dropped on the next save.
  return {
    baseURL,
    apiKey,
    model,
    ...(provider ? { provider } : {}),
    ...(modelProfiles ? { modelProfiles } : {}),
    ...(permissions ? { permissions } : {}),
    ...(bypassPermissions ? { bypassPermissions: true } : {}),
    reasoning,
    mode,
    system: text(data.system).trim() || undefined,
    ...(data.contextTokens !== undefined && Number.isFinite(Number(data.contextTokens))
      ? { contextTokens: contextBudget(data.contextTokens, model) }
      : {}),
    ...(data.askAfterSteps !== undefined && Number.isFinite(Number(data.askAfterSteps))
      ? { askAfterSteps: askAfterSteps(data.askAfterSteps) }
      : {}),
    ...(data.askAfterTokens !== undefined && Number.isFinite(Number(data.askAfterTokens))
      ? { askAfterTokens: askAfterTokens(data.askAfterTokens) }
      : {}),
    ...(data.askAfterMinutes !== undefined && Number.isFinite(Number(data.askAfterMinutes))
      ? { askAfterMinutes: askAfterMinutes(data.askAfterMinutes) }
      : {}),
    ...(data.tokenWeights !== undefined ? { tokenWeights: tokenWeights(data.tokenWeights) } : {}),
    mcpServers,
    hooks: stringValues(data.hooks),
    ...(prices ? { prices } : {}),
  };
}

export function isValid(config: AppConfig): boolean {
  return Boolean(config.baseURL && config.apiKey && (config.model || config.modelProfiles?.main));
}
