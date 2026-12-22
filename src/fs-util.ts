import { access, mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { constants, realpathSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join, basename, dirname, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { isWindows } from "./platform.js";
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

const BLOCKED_PATHS_WINDOWS = ["c:/windows/system32", "c:/windows/syswow64"];

/**
 * Windows opens the same file by other spellings: `\\?\C:\x`, `\\pc\C$\x`, `C:\x.` and
 * `C:\x::$DATA` are all `C:/x`, the form that comes back.
 */
export function plainWindowsPath(p: string): string {
  const path = p
    .replace(/\\/g, "/")
    .replace(/^(?:\/\/[?.]|\/\?\?)\/(unc\/)?/i, (_, unc) => (unc ? "//" : ""))
    .replace(/^\/\/[^/]+\/([a-z])\$(?=\/|$)/i, "$1:");
  const drive = /^[a-z]:/i.exec(path)?.[0] ?? "";
  const names = path.slice(drive.length).split("/");
  return drive + names.map((name) => (name === "." || name === ".." ? name : name.replace(/:.*$/, "").replace(/[. ]+$/, ""))).join("/");
}

/** A path in the form the rules compare: with `/` and, on Windows, without telling case apart. */
function comparable(p: string): string {
  return isWindows() ? plainWindowsPath(p).toLowerCase() : p.replace(/\\/g, "/");
}

/**
 * Sensitive folders the file, search and grep tools never touch: neither as the path they get
 * nor when a recursive walk reaches them. Use isPathBlockedSafe (tools.ts) for a path from the
 * model, which also resolves links.
 */
export function isPathBlocked(p: string): boolean {
  const normalized = comparable(p);
  for (const blocked of isWindows() ? [...BLOCKED_PATHS, ...BLOCKED_PATHS_WINDOWS] : BLOCKED_PATHS) {
    const normalizedBlocked = blocked.replace(/\/$/, "");
    if (normalized === normalizedBlocked || normalized.startsWith(`${normalizedBlocked}/`)) return true;
  }
  if (normalized.includes("/.ssh/") || normalized.endsWith("/.ssh")) return true;
  if (normalized.includes("/.aws/") || normalized.endsWith("/.aws")) return true;
  return isGlobalConfigFile(p);
}

/**
 * `isPathBlocked` for what a walk of `root` finds, also by the real place of `root`: it may be a
 * link to a blocked folder, or its short name on Windows (`C:\Users\JOAOSI~1`).
 */
export function blockedInside(root: string): (path: string) => boolean {
  let real = root;
  try {
    real = realpathSync.native(root);
  } catch {
    /* the walk itself will fail */
  }
  return (path) => isPathBlocked(path) || (real !== root && isPathBlocked(join(real, relative(root, path))));
}

/**
 * The global config.json (it holds the API key) and the temporary copies written while saving
 * it (`config.json.<pid>.<random>.tmp`). Only this exact file: other config.json files stay accessible.
 * The program itself (config.ts, doctor.ts) reads it directly, without this check.
 */
function isGlobalConfigFile(p: string): boolean {
  const target = comparable(resolve(p));
  // The default folder too: SILICONFLOWER_DATA_DIR must not expose the keys of the usual config.
  for (const dir of [...globalDataDirForms(), join(homedir(), ".siliconflower")]) {
    const config = `${comparable(dir).replace(/\/$/, "")}/config.json`;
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
      const real = realpathSync.native(dir);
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
 * Format: `<sanitized-folder-name>-<sha256-short-hash>` (e.g., `my-project-8f3a1b2c`). On Windows
 * the same folder in another case, or with `/`, is the same workspace.
 */
export function getWorkspaceId(cwd: string = process.cwd()): string {
  const resolved = isWindows() ? comparable(resolve(cwd)) : resolve(cwd);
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

/** Whether `path` is `dir` itself or something inside it. */
export function isInside(dir: string, path: string): boolean {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
}

/** The path with its links resolved; for a file that does not exist yet, those of its folder. */
export async function realpathOrSelf(path: string): Promise<string> {
  const full = resolve(path);
  try {
    return await realpath(full);
  } catch {
    const parent = await realpath(dirname(full)).catch(() => dirname(full));
    return join(parent, basename(full));
  }
}

/** Work in progress, or waiting its turn, and the files or folders it holds. */
const fileLocks = new Set<{ held: string[]; ended: Promise<unknown> }>();

/**
 * Runs `work` alone on these files, in order of arrival; a folder also holds what is inside it.
 * The main turn and the background subagents share this process: without it, two edits read the
 * same content and the last one to write erases the other. Not reentrant: `work` must not lock
 * the same files again.
 */
export async function withFileLock<T>(paths: string[], work: () => Promise<T>): Promise<T> {
  const held = await Promise.all(paths.map(realpathOrSelf));
  const before = [...fileLocks].filter((lock) => lock.held.some((a) => held.some((b) => isInside(a, b) || isInside(b, a))));
  const result = Promise.all(before.map((lock) => lock.ended)).then(work);
  const entry = { held, ended: result.catch(() => {}) };
  fileLocks.add(entry);
  try {
    return await result;
  } finally {
    fileLocks.delete(entry);
  }
}

/** A write takes milliseconds: a lock this old belongs to a process that died. */
const LOCK_STALE_MS = 5_000;
const LOCK_RETRY_MS = 15;

/** Runs `work` while this process holds the file `lock`, which other siliconflower processes respect. */
export async function withLockFile<T>(lock: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  for (;;) {
    try {
      await (await open(lock, "wx")).close();
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      // Windows refuses for an instant the name of a file that another process is deleting.
      const leaving = isWindows() && ["EPERM", "EACCES", "EBUSY"].includes(code) && Date.now() - started < LOCK_STALE_MS;
      if (code !== "EEXIST" && !leaving) throw error;
    }
    const held = await stat(lock).catch(() => undefined);
    if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) await rm(lock, { force: true });
    else await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true }).catch(() => {});
  }
}

/** `withFileLock` for a change: other windows on the same files wait too (each path by itself). */
export async function withEditLock<T>(paths: string[], work: () => Promise<T>): Promise<T> {
  return withFileLock(paths, async () => {
    const dir = join(getGlobalDataDir(), "locks");
    // A data folder that cannot be written must not prevent the edit.
    if (!(await ensureDir(dir).then(() => access(dir, constants.W_OK)).then(() => true, () => false))) return work();
    // Always in the same order, or two windows could wait for each other.
    const keys = [...new Set(await Promise.all(paths.map(realpathOrSelf)))].sort();
    return keys.reduceRight<() => Promise<T>>(
      (next, key) => () => withLockFile(join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lock`), next),
      work
    )();
  });
}
