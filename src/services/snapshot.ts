import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, rm, writeFile, symlink, rmdir } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { withoutSecrets } from "../shell.js";
import { log } from "../logger.js";
import { isWindows, programPath } from "../platform.js";

/** State of the working tree captured as a Git tree object (no commit, no ref, no index). */
export interface SnapshotInfo {
  tree: string;
  repoRoot: string;
  capturedAt: number;
  /** Where Git may give CRLF back (Windows, or `core.autocrlf`): files that had LF on disk. */
  lf?: string[];
}

export interface RestoreResult {
  restored: string[];
  deleted: string[];
}

interface GitResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

function runGit(
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = { cwd: process.cwd() }
): Promise<GitResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(programPath("git"), args, {
      cwd: opts.cwd,
      env: withoutSecrets({ ...process.env, ...(opts.env ?? {}) }),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (code: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        code,
        stdout: Buffer.concat(out),
        stderr: error ?? Buffer.concat(err).toString("utf8"),
      });
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish(null, "tempo limite do git esgotado");
    }, opts.timeoutMs ?? 30_000);
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (e) => finish(null, e.message));
    child.on("close", (code) => finish(code));
  });
}

function parseNameStatus(output: Buffer): { status: string; path: string }[] {
  const tokens = output.toString("utf8").split("\0");
  const entries: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i]!;
    const path = tokens[i + 1]!;
    if (status && path) entries.push({ status, path });
  }
  return entries;
}

/**
 * Per-turn snapshots using Git plumbing only: the working tree (tracked files + untracked
 * files not ignored by .gitignore) is staged into a temporary index (`GIT_INDEX_FILE`) and
 * written as a tree object with `git write-tree`. The repository's real index, HEAD, branches
 * and stash are never touched, so `git status` stays exactly as the user left it.
 */
export class SnapshotManager {
  private rootCache: string | null | undefined;

  constructor(private readonly cwd: string) {}

  /** Repository root of the session cwd, or undefined when it is not inside a Git repo. */
  async repoRoot(): Promise<string | undefined> {
    if (this.rootCache !== undefined) return this.rootCache ?? undefined;
    const res = await runGit(["rev-parse", "--show-toplevel"], { cwd: this.cwd });
    if (res.code !== 0) {
      this.rootCache = null;
      return undefined;
    }
    const root = res.stdout.toString("utf8").trim();
    this.rootCache = root ? resolve(root) : null; // Git for Windows answers with `/`
    return this.rootCache ?? undefined;
  }

  private async worktreeTree(root: string): Promise<{ tree: string; lf?: string[] } | undefined> {
    const indexFile = join(tmpdir(), `sf-snapshot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.index`);
    const env = { ...process.env, GIT_INDEX_FILE: indexFile };
    try {
      const head = await runGit(["rev-parse", "--verify", "HEAD"], { cwd: root });
      const readTree = head.code === 0
        ? await runGit(["read-tree", "HEAD"], { cwd: root, env })
        : await runGit(["read-tree", "--empty"], { cwd: root, env });
      if (readTree.code !== 0) return undefined;
      const add = await runGit(["add", "-A"], { cwd: root, env });
      if (add.code !== 0) {
        void log("warn", `Snapshot: git add falhou: ${add.stderr.trim().slice(0, 200)}`);
        return undefined;
      }
      const tree = await runGit(["write-tree"], { cwd: root, env });
      if (tree.code !== 0) return undefined;
      const hash = tree.stdout.toString("utf8").trim();
      if (!hash) return undefined;
      const crlf = await runGit(["config", "--get", "core.autocrlf"], { cwd: root });
      if (!isWindows() && !/^(?:true|yes|on|1)$/i.test(crlf.stdout.toString("utf8").trim())) return { tree: hash };
      // The tree has LF, and Git may give a file back with CRLF (on Windows, .gitattributes is enough).
      const eol = await runGit(["ls-files", "--eol", "-z"], { cwd: root, env });
      const lf = eol.stdout.toString("utf8").split("\0").filter((line) => /^i\/lf +w\/lf /.test(line)).map((line) => line.slice(line.indexOf("\t") + 1));
      return { tree: hash, lf };
    } finally {
      await rm(indexFile, { force: true }).catch(() => {});
    }
  }

  /** Captures the current working tree; undefined outside a Git repo (or on git failure). */
  async capture(): Promise<SnapshotInfo | undefined> {
    const root = await this.repoRoot();
    if (!root) return undefined;
    const state = await this.worktreeTree(root);
    if (!state) return undefined;
    return { ...state, repoRoot: root, capturedAt: Date.now() };
  }

  /** Tree of HEAD (to diff against when no turn was captured yet), if there is one commit. */
  async headTree(): Promise<string | undefined> {
    const root = await this.repoRoot();
    if (!root) return undefined;
    const res = await runGit(["rev-parse", "--verify", "HEAD^{tree}"], { cwd: root });
    if (res.code !== 0) return undefined;
    return res.stdout.toString("utf8").trim() || undefined;
  }

  /**
   * Restores the working tree to the snapshot: files created after it are removed, modified or
   * deleted ones get their content and mode back. The real index/HEAD remain untouched.
   */
  async restore(snapshot: SnapshotInfo): Promise<RestoreResult> {
    const current = await this.capture();
    if (!current) throw new Error("não foi possível capturar o estado atual do repositório");
    if (current.repoRoot !== snapshot.repoRoot) throw new Error("o snapshot é de outro repositório");
    const root = snapshot.repoRoot;
    const changes = async (tree: string) => {
      const diff = await runGit(["diff", "--name-status", "--no-renames", "-z", snapshot.tree, tree], { cwd: root });
      if (diff.code !== 0) throw new Error(`git diff falhou: ${diff.stderr.trim()}`);
      return parseNameStatus(diff.stdout);
    };
    const restored: string[] = [];
    const deleted: string[] = [];
    const entries = await changes(current.tree);
    // The ignore rules go back first: under the rules of the turn, files that were ignored before
    // it (.env, node_modules) look like files it created, and would be deleted.
    const rules = entries.filter((e) => basename(e.path) === ".gitignore");
    if (rules.length) {
      await this.apply(rules, snapshot, restored, deleted);
      const now = await this.capture();
      if (!now) throw new Error("não foi possível capturar o estado atual do repositório");
      await this.apply(await changes(now.tree), snapshot, restored, deleted);
    } else await this.apply(entries, snapshot, restored, deleted);
    return { restored, deleted };
  }

  private async apply(entries: { status: string; path: string }[], snapshot: SnapshotInfo, restored: string[], deleted: string[]): Promise<void> {
    const root = snapshot.repoRoot;
    const insideRoot = (abs: string): boolean => abs !== root && abs.startsWith(`${root}${sep}`);
    const removePath = async (abs: string): Promise<void> => {
      // recursive: a path that was a file when the snapshot was taken may be a directory now.
      await rm(abs, { recursive: true, force: true }).catch(() => {});
    };

    // Remove paths added after the snapshot first. When a snapshot file became a directory, Git
    // reports the file as D and its children as A; clearing the children (and the now-empty
    // directory) before restoring the file avoids EISDIR and leaves no partial state behind.
    for (const entry of entries) {
      if (entry.status !== "A") continue;
      const abs = resolve(root, entry.path);
      if (!insideRoot(abs)) continue;
      await removePath(abs);
      await removeEmptyParents(dirname(abs), root);
      deleted.push(entry.path);
    }

    for (const entry of entries) {
      if (entry.status === "A") continue;
      const abs = resolve(root, entry.path);
      if (!insideRoot(abs)) continue;
      const modeRes = await runGit(["ls-tree", "-z", snapshot.tree, "--", entry.path], { cwd: root });
      const line = modeRes.stdout.toString("utf8").split("\0")[0] ?? "";
      const mode = line.split(" ")[0] ?? "100644";
      const blob = await runGit(["cat-file", "--filters", `${snapshot.tree}:${entry.path}`], { cwd: root });
      if (blob.code !== 0) continue;
      // latin1 keeps every byte as it is.
      const content = snapshot.lf?.includes(entry.path) ? Buffer.from(blob.stdout.toString("latin1").replace(/\r\n/g, "\n"), "latin1") : blob.stdout;
      // Rebuild parent directories; a parent path may currently be a file (a snapshot directory
      // replaced by a file), so clear non-directory ancestors before mkdir.
      await ensureParentDirs(abs, root);
      await removePath(abs);
      if (mode === "120000") {
        await symlink(blob.stdout.toString("utf8"), abs);
      } else {
        await writeFile(abs, content);
        if (mode === "100755") await chmod(abs, 0o755).catch(() => {});
      }
      restored.push(entry.path);
    }
  }

  /** Paths that differ between the snapshot and the working tree. */
  async changedPaths(snapshot: SnapshotInfo): Promise<string[]> {
    const current = await this.capture();
    if (!current || current.repoRoot !== snapshot.repoRoot) throw new Error("o snapshot é de outro repositório");
    const diff = await runGit(["diff", "--name-status", "--no-renames", "-z", snapshot.tree, current.tree], { cwd: snapshot.repoRoot });
    if (diff.code !== 0) throw new Error(`git diff falhou: ${diff.stderr.trim()}`);
    return parseNameStatus(diff.stdout).map((entry) => entry.path);
  }

  /** Unified diff (no colors) between two tree objects. */
  async diffTrees(fromTree: string, toTree: string): Promise<string> {
    const root = await this.repoRoot();
    if (!root) return "";
    const res = await runGit(["diff", "--no-color", "--no-ext-diff", fromTree, toTree], { cwd: root });
    return res.code === 0 ? res.stdout.toString("utf8") : "";
  }
}

async function removeEmptyParents(dir: string, stopAt: string): Promise<void> {
  let current = dir;
  while (current.startsWith(`${stopAt}${sep}`) && current !== stopAt) {
    try {
      await rmdir(current);
    } catch {
      break;
    }
    current = dirname(current);
  }
}

/** Creates the parent chain of `file`, replacing any non-directory ancestor inside `stopAt`. */
async function ensureParentDirs(file: string, stopAt: string): Promise<void> {
  const chain: string[] = [];
  let current = dirname(file);
  while (current.startsWith(`${stopAt}${sep}`) && current !== stopAt) {
    chain.push(current);
    current = dirname(current);
  }
  for (const ancestor of chain.reverse()) {
    try {
      const info = await lstat(ancestor);
      if (!info.isDirectory()) await rm(ancestor, { recursive: true, force: true });
    } catch {
      /* missing: mkdir creates it below */
    }
  }
  await mkdir(dirname(file), { recursive: true });
}

/** Reads a snapshot blob as text (for tests and artifacts that show the captured content). */
export async function readSnapshotFile(snapshot: SnapshotInfo, path: string): Promise<string | undefined> {
  const res = await runGit(["cat-file", "blob", `${snapshot.tree}:${path}`], { cwd: snapshot.repoRoot });
  return res.code === 0 ? res.stdout.toString("utf8") : undefined;
}
