import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { globToRegex } from "./glob-util.js";
import { IGNORED_SOURCE_DIRS, isPathBlocked } from "./fs-util.js";
import { killProcessTree } from "./shell.js";

export const GREP_MAX_MATCHES = 200;
export const GREP_MAX_CONTEXT_LINES = 20;

export interface GrepOptions {
  basePath: string;
  pattern: string;
  includePattern?: string;
  maxMatches?: number;
  /** Stops the walk: a search from a big folder can take minutes. */
  signal?: AbortSignal;
  contextLines?: number;
  /** Default false (case-insensitive), like the original grep_content. */
  caseSensitive?: boolean;
  /** Return one entry per file (line 0) instead of each matching line. */
  filesOnly?: boolean;
  /** Test hook: force the JavaScript fallback even when ripgrep is installed. */
  useRipgrep?: boolean;
}

export interface GrepContextLine {
  line: number;
  content: string;
}

export interface GrepMatch {
  file: string;
  line: number;
  content: string;
  before?: GrepContextLine[];
  after?: GrepContextLine[];
}

function matchesGlob(relPath: string, filename: string, pattern: string, re: RegExp): boolean {
  // Patterns without a path separator match the basename at any depth (like ripgrep --glob);
  // patterns with a separator (e.g. "src/**/*.tsx") match the full path relative to basePath.
  return pattern.includes("/") ? re.test(relPath) : re.test(filename);
}

// A regex runs to the end once started: nothing can cancel it, not even "Parar". Longer lines
// (minified files) are only tested up to here.
const MAX_TESTED_LINE_CHARS = 2_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * A repetition applied to a group that already repeats, like `(a+)+` or `(\w*)*`: on a line
 * that almost matches, the time doubles with every character and the whole agent freezes.
 */
export function hasNestedRepetition(pattern: string): boolean {
  return /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\d*\})/.test(pattern);
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

let ripgrepCache: string | null | undefined;

/** Path of the installed ripgrep binary, or null. */
export function ripgrepPath(): string | null {
  if (ripgrepCache !== undefined) return ripgrepCache;
  ripgrepCache = null;
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const candidate = join(dir, "rg");
    try {
      accessSync(candidate, constants.X_OK);
      ripgrepCache = candidate;
      break;
    } catch {
      /* keep looking */
    }
  }
  return ripgrepCache;
}

/** True when `rg` is installed on PATH. */
export function hasRipgrep(): boolean {
  return ripgrepPath() !== null;
}

function cleanLine(text: string): string {
  return text.replace(/\r?\n$/, "").trim().slice(0, 300);
}

export async function searchContent(opts: GrepOptions): Promise<GrepMatch[]> {
  const {
    basePath,
    pattern,
    includePattern,
    maxMatches = GREP_MAX_MATCHES,
    signal,
    contextLines = 0,
    caseSensitive = false,
    filesOnly = false,
  } = opts;
  if (hasNestedRepetition(pattern)) {
    throw new Error(
      "padrão com repetição aninhada, como (a+)+ ou (\\w*)*, pode travar a busca. Reescreva sem repetir um grupo que já repete."
    );
  }
  const limit = Number.isFinite(maxMatches) && maxMatches > 0 ? Math.floor(maxMatches) : GREP_MAX_MATCHES;
  const context = Number.isFinite(contextLines)
    ? Math.min(GREP_MAX_CONTEXT_LINES, Math.max(0, Math.floor(contextLines)))
    : 0;

  let regexSource = pattern;
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, caseSensitive ? "" : "i");
  } catch {
    regexSource = escapeRegex(pattern);
    regex = new RegExp(regexSource, caseSensitive ? "" : "i");
  }

  if (opts.useRipgrep !== false && hasRipgrep() && !signal?.aborted) {
    try {
      return await searchWithRipgrep({
        basePath,
        pattern: regexSource,
        ...(includePattern !== undefined ? { includePattern } : {}),
        maxMatches: limit,
        ...(signal ? { signal } : {}),
        contextLines: context,
        caseSensitive,
        filesOnly,
      });
    } catch {
      // Unsupported rg option, missing binary in between calls, etc.: fall back to JS.
      if (signal?.aborted) return [];
    }
  }

  return searchWithJs({
    basePath,
    ...(includePattern !== undefined ? { includePattern } : {}),
    maxMatches: limit,
    ...(signal ? { signal } : {}),
    contextLines: context,
    filesOnly,
    regex,
  });
}

interface RipgrepSearchOptions {
  basePath: string;
  pattern: string;
  includePattern?: string;
  maxMatches: number;
  signal?: AbortSignal;
  contextLines: number;
  caseSensitive: boolean;
  filesOnly: boolean;
}

interface RgJsonEvent {
  type?: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
  };
}

function rgBaseArgs(opts: { contextLines: number; caseSensitive: boolean; includePattern?: string }): string[] {
  const args: string[] = [];
  if (!opts.caseSensitive) args.push("-i");
  if (opts.contextLines > 0) args.push("-C", String(opts.contextLines));
  args.push("--max-filesize", "2M");
  for (const dir of IGNORED_SOURCE_DIRS) args.push("--glob", `!${dir}/**`);
  if (opts.includePattern && opts.includePattern !== "*") args.push("--glob", opts.includePattern);
  // Respect .gitignore even when the searched folder is not inside a git work tree.
  args.push("--no-require-git");
  return args;
}

async function searchWithRipgrep(opts: RipgrepSearchOptions): Promise<GrepMatch[]> {
  const rg = ripgrepPath();
  if (!rg) throw new Error("rg indisponível");
  const basePath = resolve(opts.basePath);
  const args = opts.filesOnly
    ? ["--null", "-l", ...rgBaseArgs({ ...opts, contextLines: 0 }), "--", opts.pattern, basePath]
    : ["--json", ...rgBaseArgs(opts), "--", opts.pattern, basePath];

  return new Promise<GrepMatch[]>((resolvePromise, rejectPromise) => {
    const child = spawn(rg, args, {
      cwd: basePath,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let stderr = "";
    let settled = false;
    let limitReached = false;
    let matchCount = 0;
    const filesSeen: string[] = [];
    const fileSet = new Set<string>();
    const entriesByFile = new Map<string, { kind: "match" | "context"; line: number; content: string }[]>();

    const stop = () => {
      if (limitReached) return;
      limitReached = true;
      void killProcessTree(child).catch(() => {});
    };

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      if (error) return rejectPromise(error);
      if (opts.filesOnly) {
        return resolvePromise(
          filesSeen.filter((file) => !isPathBlocked(file)).map((file) => ({ file, line: 0, content: "" }))
        );
      }
      resolvePromise(
        buildMatchesFromRg(entriesByFile, opts.contextLines).filter((match) => !isPathBlocked(match.file))
      );
    };

    const onAbort = () => {
      stop();
      finish();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const processLine = (line: string) => {
      if (!line.trim() || limitReached) return;
      let event: RgJsonEvent;
      try {
        event = JSON.parse(line) as RgJsonEvent;
      } catch {
        return;
      }
      if (event.type !== "match" && event.type !== "context") return;
      const pathText = event.data?.path?.text;
      const lineNumber = event.data?.line_number;
      const text = event.data?.lines?.text;
      if (!pathText || typeof lineNumber !== "number" || typeof text !== "string") return;
      const file = isAbsolute(pathText) ? pathText : resolve(basePath, pathText);
      if (event.type === "match") {
        matchCount++;
        if (matchCount > opts.maxMatches) {
          stop();
          return;
        }
      }
      let entries = entriesByFile.get(file);
      if (!entries) {
        entries = [];
        entriesByFile.set(file, entries);
      }
      entries.push({ kind: event.type, line: lineNumber, content: cleanLine(text) });
      if (event.type === "match" && matchCount >= opts.maxMatches) stop();
    };

    const processFilesChunk = (text: string) => {
      const parts = text.split("\0");
      const tail = parts.pop() ?? "";
      buffer = tail;
      for (const part of parts) {
        const file = part.trim();
        if (!file || fileSet.has(file)) continue;
        fileSet.add(file);
        filesSeen.push(file);
        matchCount++;
        if (matchCount >= opts.maxMatches) {
          stop();
          break;
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      const text = decoder.write(chunk);
      if (opts.filesOnly) {
        processFilesChunk(buffer + text);
        return;
      }
      buffer += text;
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        processLine(line);
        nl = buffer.indexOf("\n");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (settled) return;
      if (!limitReached && code !== 0 && code !== 1) {
        finish(new Error(`rg falhou (código ${code ?? "?"}): ${stderr.trim().slice(0, 300)}`));
        return;
      }
      if (opts.filesOnly) {
        const tail = buffer.trim();
        if (tail && !fileSet.has(tail) && filesSeen.length < opts.maxMatches) filesSeen.push(tail);
      }
      finish();
    });
  });
}

function buildMatchesFromRg(
  entriesByFile: Map<string, { kind: "match" | "context"; line: number; content: string }[]>,
  contextLines: number
): GrepMatch[] {
  const out: GrepMatch[] = [];
  for (const [file, entries] of entriesByFile) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.kind !== "match") continue;
      const match: GrepMatch = { file, line: entry.line, content: entry.content };
      if (contextLines > 0) {
        const before: GrepContextLine[] = [];
        for (let j = i - 1; j >= 0 && before.length < contextLines && entries[j]!.kind === "context"; j--) {
          before.unshift({ line: entries[j]!.line, content: entries[j]!.content });
        }
        const after: GrepContextLine[] = [];
        for (let j = i + 1; j < entries.length && after.length < contextLines && entries[j]!.kind === "context"; j++) {
          after.push({ line: entries[j]!.line, content: entries[j]!.content });
        }
        if (before.length) match.before = before;
        if (after.length) match.after = after;
      }
      out.push(match);
    }
  }
  return out;
}

/* ------------------------------- JS fallback ------------------------------- */

function translateGitignoreGlob(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      if (i + 1 < pattern.length) {
        i++;
        out += escapeRegex(pattern[i]!);
      } else {
        out += "\\\\";
      }
    } else if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) {
        out += "\\[";
      } else {
        let cls = pattern.slice(i + 1, end);
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
        out += `[${cls.replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else {
      out += escapeRegex(ch);
    }
  }
  return out;
}

interface IgnoreRule {
  baseDir: string;
  regex: RegExp;
  negate: boolean;
  dirOnly: boolean;
}

class GitIgnore {
  private readonly rules: IgnoreRule[] = [];

  addFile(dir: string, content: string): void {
    const baseDir = resolve(dir);
    for (let rawLine of content.split(/\r?\n/)) {
      let line = rawLine.replace(/^\uFEFF/, "").replace(/\s+$/, "");
      if (!line || line.startsWith("#")) continue;
      let negate = false;
      if (line.startsWith("!")) {
        negate = true;
        line = line.slice(1);
      }
      if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1);
      if (!line) continue;
      let dirOnly = false;
      if (line.endsWith("/")) {
        dirOnly = true;
        line = line.slice(0, -1);
      }
      let anchored = false;
      if (line.startsWith("/")) {
        anchored = true;
        line = line.slice(1);
      } else if (line.includes("/")) {
        anchored = true;
      }
      if (!line) continue;
      const core = translateGitignoreGlob(line);
      const prefix = anchored ? "^" : "(?:^|/)";
      let regex: RegExp;
      try {
        regex = new RegExp(`${prefix}${core}(?:/|$)`);
      } catch {
        continue;
      }
      this.rules.push({ baseDir, regex, negate, dirOnly });
    }
  }

  isIgnored(fullPath: string, isDir: boolean): boolean {
    let ignored = false;
    for (const rule of this.rules) {
      const rel = relative(rule.baseDir, fullPath).replace(/\\/g, "/");
      if (!rel || rel === ".." || rel.startsWith("../")) continue;
      let matched = false;
      if (rule.dirOnly) {
        const parts = rel.split("/");
        const candidates: string[] = [];
        if (isDir) candidates.push(rel);
        const maxPrefix = isDir ? parts.length - 1 : parts.length - 1;
        for (let k = maxPrefix; k >= 1; k--) candidates.push(parts.slice(0, k).join("/"));
        matched = candidates.some((candidate) => rule.regex.test(candidate));
      } else {
        matched = rule.regex.test(rel);
      }
      if (matched) ignored = !rule.negate;
    }
    return ignored;
  }
}

async function loadAncestorIgnores(root: string, ignore: GitIgnore): Promise<void> {
  const chain: string[] = [];
  let dir = dirname(root);
  for (;;) {
    chain.push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const ancestor of chain.reverse()) {
    try {
      ignore.addFile(ancestor, await readFile(join(ancestor, ".gitignore"), "utf8"));
    } catch {
      /* no .gitignore here */
    }
  }
}

function searchWithJs(opts: {
  basePath: string;
  includePattern?: string;
  maxMatches: number;
  signal?: AbortSignal;
  contextLines: number;
  filesOnly: boolean;
  regex: RegExp;
}): Promise<GrepMatch[]> {
  const { basePath, includePattern, maxMatches, signal, contextLines, filesOnly, regex } = opts;
  const matches: GrepMatch[] = [];
  const root = resolve(basePath);
  const includeRe = includePattern && includePattern !== "*" ? globToRegex(includePattern) : undefined;
  const ignore = new GitIgnore();
  const loadedIgnores = new Set<string>();

  const ensureIgnore = async (dir: string) => {
    const key = resolve(dir);
    if (loadedIgnores.has(key)) return;
    loadedIgnores.add(key);
    try {
      ignore.addFile(key, await readFile(join(key, ".gitignore"), "utf8"));
    } catch {
      /* no .gitignore here */
    }
  };

  const lineContent = (lines: string[], index: number): string => {
    const text = lines[index] ?? "";
    return text.length > MAX_TESTED_LINE_CHARS ? text.slice(0, MAX_TESTED_LINE_CHARS) : text;
  };

  async function walk(dir: string): Promise<void> {
    if (matches.length >= maxMatches || signal?.aborted) return;
    await ensureIgnore(dir);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (matches.length >= maxMatches || signal?.aborted) break;
      if (entry.name.startsWith(".")) continue; // like ripgrep: hidden files and folders
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        if (IGNORED_SOURCE_DIRS.has(entry.name)) continue;
        if (isPathBlocked(fullPath)) continue;
        if (ignore.isIgnored(fullPath, true)) continue;
        await walk(fullPath);
      } else if (entry.isFile()) {
        if (isPathBlocked(fullPath)) continue;
        if (includePattern && includeRe) {
          const relPath = relative(root, fullPath).replace(/\\/g, "/");
          if (!matchesGlob(relPath, entry.name, includePattern, includeRe)) continue;
        }
        if (ignore.isIgnored(fullPath, false)) continue;

        try {
          const st = await stat(fullPath);
          if (st.size > MAX_FILE_BYTES) continue;
          const content = await readFile(fullPath, "utf8");
          if (content.slice(0, 8192).includes("\0")) continue;
          const lines = content.split(/\r?\n/);

          for (let i = 0; i < lines.length; i++) {
            if (!regex.test(lineContent(lines, i))) continue;
            if (filesOnly) {
              matches.push({ file: fullPath, line: 0, content: "" });
              break;
            }
            const match: GrepMatch = {
              file: fullPath,
              line: i + 1,
              content: (lines[i] ?? "").trim().slice(0, 300),
            };
            if (contextLines > 0) {
              if (i > 0) {
                match.before = [];
                for (let j = Math.max(0, i - contextLines); j < i; j++) {
                  match.before.push({ line: j + 1, content: (lines[j] ?? "").trim().slice(0, 300) });
                }
              }
              if (i + 1 < lines.length) {
                match.after = [];
                for (let j = i + 1; j < Math.min(lines.length, i + 1 + contextLines); j++) {
                  match.after.push({ line: j + 1, content: (lines[j] ?? "").trim().slice(0, 300) });
                }
              }
            }
            matches.push(match);
            if (matches.length >= maxMatches) break;
          }
        } catch {
          // Ignore unreadable/binary files
        }
      }
    }
  }

  return (async () => {
    await loadAncestorIgnores(root, ignore);
    await walk(root);
    return matches;
  })();
}
