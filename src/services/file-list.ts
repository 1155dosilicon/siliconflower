import { readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { ripgrepPath } from "../grep.js";
import { runProgram } from "../shell.js";

const DEFAULT_MAX_FILES = 20_000;
const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "target", "__pycache__", ".cache"]);

export interface ListFilesOptions {
  max?: number;
  signal?: AbortSignal;
}

async function gitFiles(cwd: string, signal?: AbortSignal): Promise<string[] | null> {
  try {
    const res = await runProgram("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd, timeout: 8_000, signal });
    if (res.exitCode !== 0) return null;
    // `-z`: without it, a name with accents comes quoted and escaped.
    return res.stdout.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

async function walkFiles(root: string, max: number, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  const stack: string[] = [root];
  while (stack.length && out.length < max) {
    if (signal?.aborted) break;
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= max) break;
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push(relative(root, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

/**
 * Lists the files of a workspace for autocomplete, respecting `.gitignore`: `rg --files` when
 * available, then `git ls-files`, then a bounded directory walk skipping hidden folders.
 * Paths come relative to `cwd`, with `/` separators.
 */
export async function listWorkspaceFiles(cwd: string = process.cwd(), opts: ListFilesOptions = {}): Promise<string[]> {
  const root = resolve(cwd);
  const max = Math.max(1, Math.floor(opts.max ?? DEFAULT_MAX_FILES));
  const rg = ripgrepPath();
  if (rg) {
    try {
      const res = await runProgram(rg, ["--files", "--no-require-git"], { cwd: root, timeout: 8_000, signal: opts.signal, maxBuffer: 4 * 1024 * 1024 });
      if (res.exitCode === 0 || res.stdout.trim()) {
        const files = res.stdout.split(/\r?\n/).filter(Boolean);
        if (files.length) return files.slice(0, max).map((file) => file.replaceAll(sep, "/"));
      }
    } catch {
      /* fall through to git and walk */
    }
  }
  const git = await gitFiles(root, opts.signal);
  if (git && git.length) return git.slice(0, max);
  return walkFiles(root, max, opts.signal);
}
