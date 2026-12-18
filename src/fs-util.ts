import { mkdir } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join, basename, resolve } from "node:path";
import { homedir } from "node:os";
import { resolveWorkspaceRoot } from "./project.js";

/**
 * Directories skipped by grep_content, repo_map and find_symbol (dot-directories such as
 * .git, .vscode, .worktrees and .siliconflower are skipped separately by every walker).
 */
export const IGNORED_SOURCE_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  "vendor",
  "__pycache__",
]);

const BLOCKED_PATHS = [
  "/etc",
  "/root",
  "/boot",
  // Process metadata: environ, cmdline and mem expose secrets of processes of the same user.
  "/proc",
];

/**
 * Sensitive folders the file, search and grep tools never touch: neither as the path they get
 * nor when a recursive walk reaches them. Use isPathBlockedSafe (tools.ts) for a path from the
 * model, which also resolves links.
 */
export function isPathBlocked(p: string): boolean {
  const normalized = p.replace(/\\/g, "/");
  for (const blocked of BLOCKED_PATHS) {
    const normalizedBlocked = blocked.replace(/\/$/, "");
    if (normalized === normalizedBlocked || normalized.startsWith(`${normalizedBlocked}/`)) return true;
  }
  if (normalized.includes("/.ssh/") || normalized.endsWith("/.ssh")) return true;
  if (normalized.includes("/.aws/") || normalized.endsWith("/.aws")) return true;
  return isGlobalConfigFile(p);
}

/**
 * The global config.json (it holds the API key) and the temporary copies written while saving
 * it (`config.json.<pid>.<random>.tmp`). Only this exact file: other config.json files stay accessible.
 * The program itself (config.ts, doctor.ts) reads it directly, without this check.
 */
function isGlobalConfigFile(p: string): boolean {
  const target = resolve(p);
  // The default folder too: SILICONFLOWER_DATA_DIR must not expose the keys of the usual config.
  for (const dir of [...globalDataDirForms(), join(homedir(), ".siliconflower")]) {
    const config = `${dir.replace(/\/$/, "")}/config.json`;
    if (target === config || target.startsWith(`${config}.`)) return true;
  }
  return false;
}

let dirFormsCache: { dir: string; forms: string[] } | undefined;

/** The global data dir as configured and with links resolved (e.g. /tmp -> /var/tmp). */
function globalDataDirForms(): string[] {
  const dir = getGlobalDataDir();
  if (dirFormsCache?.dir !== dir) {
    const forms = [dir];
    try {
      const real = realpathSync(dir);
      if (real !== dir) forms.push(real);
    } catch {
      /* the folder may not exist yet */
    }
    dirFormsCache = { dir, forms };
  }
  return dirFormsCache.forms;
}

/**
 * Returns the global siliconflower data and configuration directory (~/.siliconflower).
 */
export function getGlobalDataDir(): string {
  const override = process.env.SILICONFLOWER_DATA_DIR?.trim();
  return override ? resolve(override) : join(homedir(), ".siliconflower");
}

/**
 * Generates a unique, deterministic, filesystem-safe workspace ID for a given directory path.
 * Format: `<sanitized-folder-name>-<sha256-short-hash>` (e.g., `my-project-8f3a1b2c`)
 */
export function getWorkspaceId(cwd: string = process.cwd()): string {
  const resolved = resolve(cwd);
  const folderName = basename(resolved).replace(/[^a-zA-Z0-9_-]/g, "_").toLowerCase() || "workspace";
  const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 8);
  return `${folderName}-${hash}`;
}

/**
 * Returns the centralized, isolated data directory for a specific project/workspace.
 * Located at: `~/.siliconflower/workspaces/<workspace-id>/`
 */
export function getWorkspaceDataDir(cwd: string = process.cwd()): string {
  return join(getGlobalDataDir(), "workspaces", getWorkspaceId(resolveWorkspaceRoot(cwd)));
}

/**
 * A sibling temporary path for writing `target` atomically: process id plus random bytes for
 * every write, so concurrent writes in the same process never share a temporary file.
 */
export function tempSiblingPath(target: string): string {
  return `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
}

/** Creates a directory recursively (like `mkdir -p`). */
export async function ensureDir(dirPath: string): Promise<string | undefined> {
  return mkdir(dirPath, { recursive: true });
}
