import { join } from "node:path";
import { readFile, access } from "node:fs/promises";
import { log } from "../logger.js";
import { getWorkspaceDataDir, getGlobalDataDir } from "../fs-util.js";
import { runShell, describeFailure } from "../shell.js";
import { resolveWorkspaceRoot } from "../project.js";

const HOOK_TIMEOUT_MS = 30_000;
// Environment values are limited (128 KB each on Linux, 32,767 characters on Windows): above
// that the hook does not even start. A write_file of a big file would pass it in TOOL_ARGS.
const MAX_HOOK_ENV_CHARS = 16_000;
const MAX_HOOK_ARG_CHARS = 2_000;

export type HookEvent =
  | "preTool"
  | "postTool"
  | "onEdit"
  | "onCommand"
  | "onSessionStart"
  | "onSessionEnd"
  | "onPromptSubmit"
  | "onCompact"
  | "onTurnEnd";

export interface HookConfig {
  preTool?: string;
  postTool?: string;
  onEdit?: string;
  onCommand?: string;
  onSessionStart?: string;
  onSessionEnd?: string;
  onPromptSubmit?: string;
  onCompact?: string;
  onTurnEnd?: string;
}

/** Status of a finished turn, passed to `onTurnEnd` as SILICONFLOWER_TURN_STATUS. */
export type TurnEndStatus = "completed" | "error" | "cancelled" | "limit";

/** How a compaction happened, passed to `onCompact` as SILICONFLOWER_COMPACT_MODE. */
export type CompactMode = "semantic" | "deterministic";

export interface HookContext {
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  command?: string;
  cwd?: string;
  filePath?: string;
  /** `onPromptSubmit`: the user's message. */
  prompt?: string;
  /** `onCompact`: how many messages the compaction replaced. */
  droppedMessages?: number;
  /** `onCompact`: which compaction ran. */
  compactMode?: CompactMode;
  /** `onTurnEnd`: how the turn ended. */
  turnStatus?: TurnEndStatus;
}

export interface HookResult {
  executed: boolean;
  command?: string;
  output?: string;
  error?: string;
}

async function readHooksFile(path: string): Promise<HookConfig | undefined> {
  try {
    await access(path);
  } catch {
    // File does not exist at this location; caller falls back to the next one.
    return undefined;
  }
  try {
    const raw = await readFile(path, "utf8");
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as HookConfig) : undefined;
  } catch (err) {
    // File exists but is unreadable or not valid JSON: warn instead of silently
    // falling back to a different (unexpected) hooks source.
    await log("warn", `Falha ao ler/parsear hooks.json em ${path}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

const warnedRepoHooks = new Set<string>();

/**
 * A hooks.json inside the repository (`<root>/.siliconflower/hooks.json`, read by older
 * versions) is never run: a cloned project could otherwise run its own commands as soon as
 * the agent ran anything there. Returns its path when there is one, to tell the user.
 */
export async function ignoredRepoHooksFile(cwd: string = process.cwd()): Promise<string | undefined> {
  const repoFile = join(resolveWorkspaceRoot(cwd), ".siliconflower", "hooks.json");
  try {
    await access(repoFile);
  } catch {
    return undefined;
  }
  if (!warnedRepoHooks.has(repoFile)) {
    warnedRepoHooks.add(repoFile);
    await log("warn", `hooks.json do repositorio ignorado: ${repoFile}. Para manter esses hooks, mova o arquivo para ${workspaceHooksFile(cwd)}`);
  }
  return repoFile;
}

export function workspaceHooksFile(cwd: string = process.cwd()): string {
  return join(getWorkspaceDataDir(cwd), "hooks.json");
}

/**
 * Hooks from the user's data folder only: the workspace's
 * (~/.siliconflower/workspaces/<workspace-id>/hooks.json), else the global one (~/.siliconflower/hooks.json).
 */
export async function loadHooksConfig(cwd: string = process.cwd()): Promise<HookConfig | undefined> {
  await ignoredRepoHooksFile(cwd);
  return (await readHooksFile(workspaceHooksFile(cwd))) ?? (await readHooksFile(join(getGlobalDataDir(), "hooks.json")));
}

const HOOK_EVENTS: HookEvent[] = [
  "preTool",
  "postTool",
  "onEdit",
  "onCommand",
  "onSessionStart",
  "onSessionEnd",
  "onPromptSubmit",
  "onCompact",
  "onTurnEnd",
];

/**
 * The hooks in force: each event comes from config.json when set there, otherwise from
 * hooks.json (workspace, else global). Undefined when no event has a command.
 */
export async function resolveHooks(inline: HookConfig | undefined, cwd: string = process.cwd()): Promise<HookConfig | undefined> {
  const fromFile = await loadHooksConfig(cwd);
  const merged: HookConfig = {};
  for (const event of HOOK_EVENTS) {
    const command = [inline?.[event], fromFile?.[event]].find((c) => typeof c === "string" && c.trim());
    if (command) merged[event] = command;
  }
  return Object.keys(merged).length ? merged : undefined;
}

export interface HookEntry {
  event: HookEvent;
  command: string;
  origin: "config" | "hooks.json";
  /** File the command came from when `origin` is `hooks.json`. */
  originPath?: string;
  /** `preTool`, `onCommand` and `onPromptSubmit` can block the action (see hookBlockReason). */
  blocking: boolean;
}

export interface HooksOverview {
  entries: HookEntry[];
  ignoredRepoFile?: string;
  workspaceFile: string;
  globalFile: string;
}

/**
 * Hooks actually in force, one entry per event with where it comes from (config.json first,
 * then the workspace hooks.json, else the global one), plus the ignored hooks.json of a repo.
 */
export async function hooksOverview(inline: HookConfig | undefined, cwd: string = process.cwd()): Promise<HooksOverview> {
  const ignoredRepoFile = await ignoredRepoHooksFile(cwd);
  const workspaceFile = workspaceHooksFile(cwd);
  const globalFile = join(getGlobalDataDir(), "hooks.json");
  let fileHooks: HookConfig | undefined;
  let fileUsed: string | undefined;
  const fromWorkspace = await readHooksFile(workspaceFile);
  if (fromWorkspace) {
    fileHooks = fromWorkspace;
    fileUsed = workspaceFile;
  } else {
    const fromGlobal = await readHooksFile(globalFile);
    if (fromGlobal) {
      fileHooks = fromGlobal;
      fileUsed = globalFile;
    }
  }
  const entries: HookEntry[] = [];
  for (const event of HOOK_EVENTS) {
    const blocking = event === "preTool" || event === "onCommand" || event === "onPromptSubmit";
    const inlineCommand = typeof inline?.[event] === "string" && inline[event]!.trim() ? inline[event]!.trim() : undefined;
    const fileCommand = typeof fileHooks?.[event] === "string" && fileHooks[event]!.trim() ? fileHooks[event]!.trim() : undefined;
    if (inlineCommand) {
      entries.push({ event, command: inlineCommand, origin: "config", blocking });
    } else if (fileCommand) {
      entries.push({ event, command: fileCommand, origin: "hooks.json", ...(fileUsed ? { originPath: fileUsed } : {}), blocking });
    }
  }
  return { entries, ...(ignoredRepoFile ? { ignoredRepoFile } : {}), workspaceFile, globalFile };
}

/** The tool's arguments as JSON, short enough to fit in an environment variable. */
export function hookToolArgs(args: Record<string, unknown>): string {
  const full = JSON.stringify(args);
  if (full.length <= MAX_HOOK_ENV_CHARS) return full;
  const shortened = JSON.stringify(args, (_key, value: unknown) =>
    typeof value === "string" && value.length > MAX_HOOK_ARG_CHARS
      ? `${value.slice(0, MAX_HOOK_ARG_CHARS)}... [${value.length - MAX_HOOK_ARG_CHARS} caracteres omitidos]`
      : value
  );
  if (shortened.length <= MAX_HOOK_ENV_CHARS) return shortened;
  // Still too long (e.g. many apply_patch blocks): only the short top-level values.
  const short = Object.entries(args).filter(([, v]) => v === null || (typeof v !== "object" && String(v).length <= MAX_HOOK_ARG_CHARS));
  return JSON.stringify({ ...Object.fromEntries(short), _truncado: true });
}

function capEnv(value: string): string {
  return value.length <= MAX_HOOK_ENV_CHARS
    ? value
    : `${value.slice(0, MAX_HOOK_ENV_CHARS)}... [${value.length - MAX_HOOK_ENV_CHARS} caracteres omitidos]`;
}

/**
 * Why a hook blocked the action, or undefined when it allows it. A hook blocks by exiting with
 * a non-zero status (its stdout/stderr is the reason shown to the model) or by printing a line
 * starting with `block:` / `bloquear:` (exit 0, custom reason). `preTool`, `onCommand` and
 * `onPromptSubmit` consult this before the action runs.
 */
export function hookBlockReason(result: HookResult | undefined): string | undefined {
  if (!result?.executed) return undefined;
  const output = (result.output ?? "").trim();
  if (result.error) return output || result.error;
  const match = /^\s*(?:block|bloquear)\s*:\s*(.+)$/im.exec(result.output ?? "");
  return match?.[1]?.trim() || undefined;
}

/**
 * Runs a configured hook shell command for a given event. `signal` is the turn's: cancelling
 * it stops the hook too.
 */
export async function runHook(
  event: HookEvent,
  config?: HookConfig,
  context: HookContext = {},
  signal?: AbortSignal
): Promise<HookResult> {
  const effectiveCwd = context.cwd || process.cwd();

  // If no explicit config provided, try loading from workspace/global
  const effectiveConfig = config || (await loadHooksConfig(effectiveCwd));
  if (!effectiveConfig) return { executed: false };

  const command: unknown = effectiveConfig[event];
  if (typeof command !== "string" || !command.trim()) {
    return { executed: false };
  }

  try {
    await log("info", `Executando hook [${event}]: ${command}`);

    // Pass hook context as environment variables
    const env = {
      ...process.env,
      SILICONFLOWER_EVENT: event,
      SILICONFLOWER_TOOL_NAME: context.toolName || "",
      SILICONFLOWER_TOOL_ARGS: context.toolArgs ? hookToolArgs(context.toolArgs) : "",
      SILICONFLOWER_COMMAND: capEnv(context.command || ""),
      SILICONFLOWER_FILE_PATH: context.filePath || "",
      SILICONFLOWER_PROMPT: capEnv(context.prompt || ""),
      SILICONFLOWER_DROPPED_MESSAGES: context.droppedMessages !== undefined ? String(context.droppedMessages) : "",
      SILICONFLOWER_COMPACT_MODE: context.compactMode || "",
      SILICONFLOWER_TURN_STATUS: context.turnStatus || "",
    };

    const res = await runShell(command, { cwd: effectiveCwd, env, timeout: HOOK_TIMEOUT_MS, signal });
    const output = (res.stdout + (res.stderr ? `\nStderr: ${res.stderr}` : "")).trim();
    const failure = describeFailure(res, HOOK_TIMEOUT_MS);
    if (failure) {
      await log("error", `Erro ao executar hook [${event}]: ${failure}`);
      return { executed: true, command, output, error: failure };
    }
    return { executed: true, command, output };
  } catch (e: any) {
    const errorMsg = e.message || String(e);
    await log("error", `Erro ao executar hook [${event}]: ${errorMsg}`);
    return { executed: true, command, error: errorMsg };
  }
}
