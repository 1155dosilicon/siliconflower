import type { ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { globToRegex } from "./glob-util.js";
import { blockedInside, IGNORED_SOURCE_DIRS } from "./fs-util.js";
import { executableCandidates } from "./platform.js";
import { killProcessTree, spawnTree } from "./shell.js";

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
  /** Takes the known keys out of each line before it is cut, which could split one in half. */
  redact?: (text: string) => string;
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
 * Lightweight parser behind the ReDoS guard. It does not validate the regex; it only tracks
 * enough structure to spot the shapes that make backtracking explode:
 * - a group that can repeat many times and already contains a quantifier (`(a+)+`,
 *   `((a+))+`, `(\w*)*`, `(a{0,3}){2,}`);
 * - a repeated group whose alternatives can match the same text (`(a|aa)+`, `(a|a)+`,
 *   `((a|aa))+`, `(a|a?)+`).
 * Escaped parentheses and parentheses inside character classes are ignored.
 */
type FirstSet = Set<string> | null; // null means any character

const NO_FIRST: FirstSet = new Set<string>();
const ANY_FIRST: FirstSet = null;
const DIGITS_FIRST: FirstSet = new Set("0123456789".split(""));
const WORD_FIRST: FirstSet = new Set("abcdefghijklmnopqrstuvwxyz0123456789_".split(""));

function unionFirst(a: FirstSet, b: FirstSet): FirstSet {
  if (a === null || b === null) return null;
  if (a.size === 0) return b;
  if (b.size === 0) return a;
  const out = new Set(a);
  for (const ch of b) out.add(ch);
  return out;
}

function firstOverlaps(a: FirstSet, b: FirstSet): boolean {
  if (a === null) return b === null ? true : b.size > 0;
  if (b === null) return a.size > 0;
  if (a.size === 0 || b.size === 0) return false;
  for (const ch of a) if (b.has(ch)) return true;
  return false;
}

interface RegexPart {
  first: FirstSet;
  nullable: boolean;
  /** Exact text when the part is a plain literal (used to compare `(a|aa)`-style alternatives). */
  literal?: string;
  /** Has a quantifier that can match a variable number of times (`*`, `+`, `?`, `{m,n}`). */
  hasQuantifier: boolean;
  /** Contains an alternation whose alternatives can match the same prefix. */
  hasAmbiguousAlternation: boolean;
  /** Contains a repeated group that is itself risky. */
  unsafe: boolean;
}

interface Quantifier {
  min: number;
  max: number | null;
  /** `{n}` with min === max: repeating it cannot multiply backtracking paths. */
  fixed: boolean;
}

function literalPart(ch: string): RegexPart {
  return {
    first: new Set([ch.toLowerCase()]),
    nullable: false,
    literal: ch,
    hasQuantifier: false,
    hasAmbiguousAlternation: false,
    unsafe: false,
  };
}

function emptyPart(overrides: Partial<RegexPart> & Pick<RegexPart, "first" | "nullable">): RegexPart {
  return { hasQuantifier: false, hasAmbiguousAlternation: false, unsafe: false, ...overrides };
}

function quantify(part: RegexPart, q: Quantifier | undefined): RegexPart {
  if (!q) return part;
  return {
    first: q.max === 0 ? NO_FIRST : part.first,
    nullable: q.min === 0 ? true : part.nullable,
    literal: undefined,
    hasQuantifier: part.hasQuantifier || !q.fixed,
    hasAmbiguousAlternation: part.hasAmbiguousAlternation,
    unsafe: part.unsafe,
  };
}

/** True when a quantifier applied to a group can repeat it more than once. */
function canRepeatMany(q: Quantifier): boolean {
  return q.max === null || q.max > 1;
}

function alternationAmbiguous(alternatives: RegexPart[]): boolean {
  if (alternatives.length < 2) return false;
  if (alternatives.some((alt) => alt.nullable)) return true;
  const literals = alternatives.map((alt) => alt.literal);
  if (literals.every((lit): lit is string => lit !== undefined)) {
    // Plain literals are only ambiguous when one is a prefix of another (including equal).
    const lowered = literals.map((lit) => lit.toLowerCase());
    for (let a = 0; a < lowered.length; a++) {
      for (let b = a + 1; b < lowered.length; b++) {
        if (lowered[a]!.startsWith(lowered[b]!) || lowered[b]!.startsWith(lowered[a]!)) return true;
      }
    }
    return false;
  }
  for (let a = 0; a < alternatives.length; a++) {
    for (let b = a + 1; b < alternatives.length; b++) {
      if (firstOverlaps(alternatives[a]!.first, alternatives[b]!.first)) return true;
    }
  }
  return false;
}

class PatternSafety {
  private index = 0;

  constructor(private readonly pattern: string) {}

  parse(): boolean {
    return this.parseAlternation(false).unsafe;
  }

  private parseAlternation(inGroup: boolean): RegexPart {
    const alternatives: RegexPart[] = [this.parseSequence(inGroup)];
    while (this.index < this.pattern.length && this.pattern[this.index] === "|") {
      this.index++;
      alternatives.push(this.parseSequence(inGroup));
    }
    let first: FirstSet = NO_FIRST;
    for (const alt of alternatives) first = unionFirst(first, alt.first);
    return {
      first,
      nullable: alternatives.some((alt) => alt.nullable),
      literal: alternatives.length === 1 ? alternatives[0]!.literal : undefined,
      hasQuantifier: alternatives.some((alt) => alt.hasQuantifier),
      hasAmbiguousAlternation:
        alternationAmbiguous(alternatives) || alternatives.some((alt) => alt.hasAmbiguousAlternation),
      unsafe: alternatives.some((alt) => alt.unsafe),
    };
  }

  private parseSequence(inGroup: boolean): RegexPart {
    let first: FirstSet = NO_FIRST;
    let firstDone = false;
    let nullable = true;
    let literal: string | undefined = "";
    let hasQuantifier = false;
    let hasAmbiguousAlternation = false;
    let unsafe = false;
    while (this.index < this.pattern.length) {
      const ch = this.pattern[this.index];
      if (ch === "|" || (inGroup && ch === ")")) break;
      const atom = this.parseAtom();
      if (!firstDone) {
        first = unionFirst(first, atom.first);
        if (!atom.nullable) firstDone = true;
      }
      nullable = nullable && atom.nullable;
      literal = literal !== undefined && atom.literal !== undefined ? literal + atom.literal : undefined;
      hasQuantifier = hasQuantifier || atom.hasQuantifier;
      hasAmbiguousAlternation = hasAmbiguousAlternation || atom.hasAmbiguousAlternation;
      unsafe = unsafe || atom.unsafe;
    }
    return { first, nullable, literal, hasQuantifier, hasAmbiguousAlternation, unsafe };
  }

  private parseAtom(): RegexPart {
    const ch = this.pattern[this.index]!;
    if (ch === "(") return this.parseGroup();
    if (ch === "[") return this.applyQuantifier(this.parseClass());
    if (ch === "\\") return this.applyQuantifier(this.parseEscape());
    if (ch === ".") {
      this.index++;
      return this.applyQuantifier(emptyPart({ first: ANY_FIRST, nullable: false }));
    }
    if (ch === "^" || ch === "$") {
      this.index++;
      return this.applyQuantifier(emptyPart({ first: NO_FIRST, nullable: true }));
    }
    this.index++;
    return this.applyQuantifier(literalPart(ch));
  }

  private applyQuantifier(part: RegexPart): RegexPart {
    return quantify(part, this.parseQuantifier());
  }

  private parseQuantifier(): Quantifier | undefined {
    const ch = this.pattern[this.index];
    let q: Quantifier | undefined;
    if (ch === "*") {
      q = { min: 0, max: null, fixed: false };
      this.index++;
    } else if (ch === "+") {
      q = { min: 1, max: null, fixed: false };
      this.index++;
    } else if (ch === "?") {
      q = { min: 0, max: 1, fixed: false };
      this.index++;
    } else if (ch === "{") {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(this.pattern.slice(this.index));
      if (match) {
        const min = Number(match[1]);
        if (match[2] === undefined) q = { min, max: min, fixed: true };
        else if (match[2] === "") q = { min, max: null, fixed: false };
        else {
          const max = Number(match[2]);
          q = { min, max, fixed: min === max };
        }
        this.index += match[0].length;
      }
    }
    if (!q) return undefined;
    if (this.pattern[this.index] === "?") this.index++; // lazy modifier
    return q;
  }

  private parseGroup(): RegexPart {
    this.index++; // "("
    let zeroWidth = false;
    const pattern = this.pattern;
    if (pattern[this.index] === "?") {
      const next = pattern[this.index + 1];
      if (next === ":" || next === "=" || next === "!") {
        zeroWidth = next === "=" || next === "!";
        this.index += 2;
      } else if (next === "<") {
        const after = pattern[this.index + 2];
        if (after === "=" || after === "!") {
          zeroWidth = true;
          this.index += 3;
        } else {
          this.index += 2;
          const close = pattern.indexOf(">", this.index);
          this.index = close === -1 ? pattern.length : close + 1;
        }
      } else if (next === ">") {
        this.index += 2;
      } else {
        // Inline flags such as `(?i:...)`: skip the flags and keep the group body.
        const colon = pattern.indexOf(":", this.index + 1);
        const close = pattern.indexOf(")", this.index + 1);
        if (colon !== -1 && (close === -1 || colon < close)) this.index = colon + 1;
        else if (close !== -1) this.index = close;
      }
    }
    const body = this.parseAlternation(true);
    if (pattern[this.index] === ")") this.index++;
    const base = emptyPart({
      first: zeroWidth ? NO_FIRST : body.first,
      nullable: zeroWidth ? true : body.nullable,
      literal: zeroWidth ? undefined : body.literal,
      hasQuantifier: body.hasQuantifier,
      hasAmbiguousAlternation: body.hasAmbiguousAlternation,
      unsafe: body.unsafe,
    });
    const q = this.parseQuantifier();
    if (!q) return base;
    if (canRepeatMany(q) && (body.hasQuantifier || body.hasAmbiguousAlternation)) base.unsafe = true;
    return quantify(base, q);
  }

  private parseEscape(): RegexPart {
    const pattern = this.pattern;
    this.index++; // "\\"
    if (this.index >= pattern.length) return literalPart("\\");
    const ch = pattern[this.index++]!;
    if (ch === "b" || ch === "B") return emptyPart({ first: NO_FIRST, nullable: true });
    if (ch === "d") return emptyPart({ first: DIGITS_FIRST, nullable: false });
    if (ch === "w") return emptyPart({ first: WORD_FIRST, nullable: false });
    if (ch === "D" || ch === "W" || ch === "s" || ch === "S") {
      return emptyPart({ first: ANY_FIRST, nullable: false });
    }
    if (ch === "p" || ch === "P") {
      if (pattern[this.index] === "{") {
        const close = pattern.indexOf("}", this.index);
        if (close !== -1) this.index = close + 1;
      }
      return emptyPart({ first: ANY_FIRST, nullable: false });
    }
    if (ch >= "1" && ch <= "9") {
      while (this.index < pattern.length && pattern[this.index]! >= "0" && pattern[this.index]! <= "9") {
        this.index++;
      }
      return emptyPart({ first: ANY_FIRST, nullable: true });
    }
    if (ch === "k" && pattern[this.index] === "<") {
      const close = pattern.indexOf(">", this.index);
      if (close !== -1) this.index = close + 1;
      return emptyPart({ first: ANY_FIRST, nullable: true });
    }
    if (ch === "x") {
      const hex = pattern.slice(this.index, this.index + 2);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        this.index += 2;
        return literalPart(String.fromCharCode(parseInt(hex, 16)));
      }
      return emptyPart({ first: ANY_FIRST, nullable: false });
    }
    if (ch === "u") {
      const braced = /^\{([0-9a-fA-F]+)\}/.exec(pattern.slice(this.index));
      if (braced) {
        this.index += braced[0].length;
        const code = parseInt(braced[1]!, 16);
        if (code <= 0x10ffff) return literalPart(String.fromCodePoint(code));
        return emptyPart({ first: ANY_FIRST, nullable: false });
      }
      const hex = pattern.slice(this.index, this.index + 4);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        this.index += 4;
        return literalPart(String.fromCharCode(parseInt(hex, 16)));
      }
      return emptyPart({ first: ANY_FIRST, nullable: false });
    }
    if (ch === "c") {
      if (this.index < pattern.length) this.index++;
      return emptyPart({ first: ANY_FIRST, nullable: false });
    }
    if (ch === "0") return literalPart("\0");
    return literalPart(ch);
  }

  private parseClass(): RegexPart {
    const pattern = this.pattern;
    this.index++; // "["
    let negated = false;
    if (pattern[this.index] === "^") {
      negated = true;
      this.index++;
    }
    const bodyStart = this.index;
    if (pattern[this.index] === "]") this.index++; // leading "]" is a literal member
    while (this.index < pattern.length && pattern[this.index] !== "]") {
      if (pattern[this.index] === "\\" && this.index + 1 < pattern.length) this.index++;
      this.index++;
    }
    const bodyEnd = this.index;
    if (pattern[this.index] === "]") this.index++;
    if (negated) return emptyPart({ first: ANY_FIRST, nullable: false });
    if (bodyStart === bodyEnd) return emptyPart({ first: NO_FIRST, nullable: false });

    const readToken = (pos: number): { char?: string; set?: FirstSet; next: number } => {
      if (pattern[pos] !== "\\") return { char: pattern[pos]!, next: pos + 1 };
      let k = pos + 1;
      if (k >= bodyEnd) return { char: "\\", next: pos + 1 };
      const esc = pattern[k++]!;
      if (esc === "d") return { set: DIGITS_FIRST, next: k };
      if (esc === "w") return { set: WORD_FIRST, next: k };
      if (esc === "D" || esc === "W" || esc === "s" || esc === "S") return { set: ANY_FIRST, next: k };
      if (esc === "p" || esc === "P") {
        if (pattern[k] === "{") {
          const close = pattern.indexOf("}", k);
          if (close !== -1 && close < bodyEnd) k = close + 1;
        }
        return { set: ANY_FIRST, next: k };
      }
      if (esc === "x") {
        const hex = pattern.slice(k, k + 2);
        if (/^[0-9a-fA-F]{2}$/.test(hex) && k + 2 <= bodyEnd) {
          return { char: String.fromCharCode(parseInt(hex, 16)), next: k + 2 };
        }
        return { set: ANY_FIRST, next: k };
      }
      if (esc === "u") {
        const hex = pattern.slice(k, k + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex) && k + 4 <= bodyEnd) {
          return { char: String.fromCharCode(parseInt(hex, 16)), next: k + 4 };
        }
        return { set: ANY_FIRST, next: k };
      }
      if (esc === "c" && k < bodyEnd) return { char: pattern[k++]!, next: k };
      if (esc === "b") return { char: "\b", next: k };
      return { char: esc, next: k };
    };

    const chars = new Set<string>();
    let any = false;
    let k = bodyStart;
    while (k < bodyEnd) {
      const token = readToken(k);
      if (token.set !== undefined) {
        if (token.set === null) any = true;
        else for (const ch of token.set) chars.add(ch);
        k = token.next;
        continue;
      }
      if (k + 1 < bodyEnd && pattern[token.next] === "-" && token.next + 1 < bodyEnd) {
        const endToken = readToken(token.next + 1);
        if (endToken.char !== undefined) {
          const from = token.char!.codePointAt(0)!;
          const to = endToken.char.codePointAt(0)!;
          if (from <= to && to - from <= 256) {
            for (let cp = from; cp <= to; cp++) chars.add(String.fromCodePoint(cp).toLowerCase());
            k = endToken.next;
            continue;
          }
        }
        any = true;
        k = endToken.next;
        continue;
      }
      chars.add(token.char!.toLowerCase());
      k = token.next;
    }
    return emptyPart({ first: any ? ANY_FIRST : chars, nullable: false });
  }
}

/**
 * True when `pattern` has a shape that can make JavaScript's regex engine backtrack
 * exponentially: nested repetition (`(a+)+`, `((a+))+`, `(\w*)*`) or ambiguity inside a
 * repeated group (`(a|aa)+`, `(a|a)+`, `((a|aa))+`).
 */
export function hasNestedRepetition(pattern: string): boolean {
  return new PatternSafety(pattern).parse();
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

let ripgrepCache: string | null | undefined;

/** Test hook: forget which ripgrep binary was found on PATH. */
export function resetRipgrepCache(): void {
  ripgrepCache = undefined;
}

/** Path of the installed ripgrep binary, or null. */
export function ripgrepPath(): string | null {
  if (ripgrepCache !== undefined) return ripgrepCache;
  ripgrepCache = null;
  for (const candidate of executableCandidates("rg")) {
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

function cleanLine(text: string, redact?: (text: string) => string): string {
  const line = text.replace(/\r?\n$/, "").trim();
  return (redact ? redact(line) : line).slice(0, 300);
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
    redact,
  } = opts;
  if (hasNestedRepetition(pattern)) {
    throw new Error(
      "padrão com repetição aninhada ou alternância ambígua, como (a+)+, ((a+))+, (a|aa)+ ou (\\w*)*, pode travar a busca. Reescreva sem repetir um grupo que já repete nem repetir alternativas que casam o mesmo início."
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

  if (opts.useRipgrep !== false && hasRipgrep()) {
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
        ...(redact ? { redact } : {}),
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
    ...(redact ? { redact } : {}),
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
  redact?: (text: string) => string;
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
  const blocked = blockedInside(basePath);
  const args = opts.filesOnly
    ? ["--null", "-l", ...rgBaseArgs({ ...opts, contextLines: 0 }), "--", opts.pattern, basePath]
    : ["--json", ...rgBaseArgs(opts), "--", opts.pattern, basePath];

  return new Promise<GrepMatch[]>((resolvePromise, rejectPromise) => {
    const decoder = new StringDecoder("utf8");
    let child: ChildProcess | undefined;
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
      if (child) void killProcessTree(child).catch(() => {});
    };

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      if (error) return rejectPromise(error);
      if (opts.filesOnly) {
        return resolvePromise(
          filesSeen.filter((file) => !blocked(file)).map((file) => ({ file, line: 0, content: "" }))
        );
      }
      resolvePromise(
        buildMatchesFromRg(entriesByFile, opts.contextLines).filter((match) => !blocked(match.file))
      );
    };

    const onAbort = () => {
      stop();
      finish();
    };
    // Register the listener before checking signal.aborted (and before spawning): an abort in
    // the gap between the caller's check and the listener registration must still stop the
    // search without starting or leaving an rg process behind.
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) {
      onAbort();
      return;
    }

    const proc = spawnTree(rg, args, {
      cwd: basePath,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;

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
      entries.push({ kind: event.type, line: lineNumber, content: cleanLine(text, opts.redact) });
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

    proc.stdout?.on("data", (chunk: Buffer) => {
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
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString("utf8");
    });
    proc.on("error", (err) => finish(err));
    proc.on("close", (code) => {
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
  redact?: (text: string) => string;
}): Promise<GrepMatch[]> {
  const { basePath, includePattern, maxMatches, signal, contextLines, filesOnly, regex, redact } = opts;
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

  const blocked = blockedInside(root);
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
        if (blocked(fullPath)) continue;
        if (ignore.isIgnored(fullPath, true)) continue;
        await walk(fullPath);
      } else if (entry.isFile()) {
        if (blocked(fullPath)) continue;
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
              content: cleanLine(lines[i] ?? "", redact),
            };
            if (contextLines > 0) {
              if (i > 0) {
                match.before = [];
                for (let j = Math.max(0, i - contextLines); j < i; j++) {
                  match.before.push({ line: j + 1, content: cleanLine(lines[j] ?? "", redact) });
                }
              }
              if (i + 1 < lines.length) {
                match.after = [];
                for (let j = i + 1; j < Math.min(lines.length, i + 1 + contextLines); j++) {
                  match.after.push({ line: j + 1, content: cleanLine(lines[j] ?? "", redact) });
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
