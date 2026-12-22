import { isWindows } from "./platform.js";

/**
 * Splits a shell command into the simple commands it runs, so a permission rule is checked
 * against each one (`pkexec apt update; pkexec id` is two commands). It is not a full shell
 * parser: whatever it cannot follow comes back as `opaque`, and wildcard `allow` rules do not
 * apply to it. On Windows the shell is PowerShell: the backtick escapes, `\\` is an ordinary
 * character (it ends folders, as in `cd C:\\; x`), `{ }` holds commands and the typographic quotes
 * count as the straight ones.
 */
export interface SplitCommand {
  /** Commands between operators, plus the ones inside `$(...)`, backticks and `<(...)`. */
  parts: string[];
  /** Heredoc or unbalanced quotes/parentheses: the parts may be wrong. */
  opaque: boolean;
}

/** Words that may precede a command without being one. */
const LEADING_KEYWORDS = /^(?:(?:then|do|else|elif|if|while|until|time|!|\{)\s+)+/;

/** In PowerShell, what may come before a command in the same statement: `$x = cmd`, `return cmd`, `. cmd`. */
const POWERSHELL_LEADING = /^(?:(?:return|throw|exit|\.|(?:\[[^\]]*\]\s*)*\$[^\s=]+\s*[-+*/%?]*=)\s*)+(?=\S)/i;

/**
 * What PowerShell reads in a way not followed here: `--%` (the rest of the line is literal, even a
 * quote) and spaces other than the usual ones, which decide whether a `#` starts a comment.
 */
const POWERSHELL_OPAQUE = /--%|[^\S \t\n]|\u0085|`\s#/;

export function splitCommand(source: string, powershell: boolean = isWindows()): SplitCommand {
  const escape = powershell ? "`" : "\\";
  // PowerShell also ends a line at a lone carriage return.
  const command = powershell ? source.replace(/\r\n?/g, "\n") : source;
  const isDouble = (ch: string | undefined) => ch === '"' || (powershell && ch !== undefined && "\u201c\u201d\u201e".includes(ch));
  const isSingle = (ch: string | undefined) => ch === "'" || (powershell && ch !== undefined && "\u2018\u2019\u201a\u201b".includes(ch));
  const parts: string[] = [];
  let opaque = powershell && POWERSHELL_OPAQUE.test(command);
  let i = 0;

  const parseNested = (source: string) => {
    const nested = splitCommand(source, powershell);
    parts.push(...nested.parts);
    opaque ||= nested.opaque;
  };

  /** Reads a backtick substitution starting at `i`; returns its raw text. */
  const readBackticks = (): string => {
    const start = i++;
    let inner = "";
    while (i < command.length && command[i] !== "`") {
      if (command[i] === "\\" && i + 1 < command.length) i++;
      inner += command[i++];
    }
    if (i >= command.length) opaque = true;
    i++;
    parseNested(inner);
    return command.slice(start, i);
  };

  /** Reads `$(`, `<(` or `>(` starting at `i`; returns its raw text. */
  const readSubstitution = (): string => {
    const start = i;
    i += 2;
    parseList(true);
    return command.slice(start, i);
  };

  /** PowerShell: reads `${name}`, which may hold quotes, starting at `i`. */
  const readBracedVariable = (): string => {
    const text = /^\$\{(?:`[\s\S]|[^`}])*\}/.exec(command.slice(i))?.[0];
    if (text === undefined) opaque = true;
    const raw = text ?? command.slice(i);
    i += raw.length;
    return raw;
  };

  const readDoubleQuotes = (): string => {
    let raw = command[i++]!;
    while (i < command.length && !isDouble(command[i])) {
      if (command[i] === escape) {
        raw += command.slice(i, i + 2);
        i += 2;
      } else if (command[i] === "`") raw += readBackticks();
      else if (command.startsWith("$(", i)) raw += readSubstitution();
      else if (powershell && command.startsWith("${", i)) raw += readBracedVariable();
      else raw += command[i++];
    }
    if (i >= command.length) opaque = true;
    return raw + (command[i++] ?? '"');
  };

  const readSingleQuotes = (ansi: boolean): string => {
    const start = i++;
    while (i < command.length && !isSingle(command[i])) i += ansi && command[i] === "\\" ? 2 : 1;
    if (i >= command.length) opaque = true;
    i++;
    return command.slice(start, i);
  };

  /** Reads commands up to the end, or up to the `)` that closes a substitution. */
  function parseList(nested: boolean): void {
    let current = "";
    let depth = 0;
    const flush = () => {
      // A line break left here is inside quotes; `*` in a rule does not cross lines.
      const part = current.replace(/\s*\n\s*/g, " ").trim().replace(LEADING_KEYWORDS, "");
      if (part && part !== "}") parts.push(part);
      // Besides the whole: a `deny` finds the command, and an `allow` must cover both.
      const inner = powershell ? part.replace(POWERSHELL_LEADING, "") : part;
      if (inner && inner !== part) parts.push(inner);
      current = "";
    };
    while (i < command.length) {
      const ch = command[i]!;
      const next = command[i + 1];
      if (ch === escape) {
        if (next !== "\n") current += command.slice(i, i + 2);
        i += 2;
      } else if (isSingle(ch)) current += readSingleQuotes(!powershell && /(?:^|[^\\])\$$/.test(current));
      else if (isDouble(ch)) current += readDoubleQuotes();
      else if (ch === "`") current += readBackticks();
      else if ((ch === "$" || ch === "<" || ch === ">") && next === "(") current += readSubstitution();
      else if (ch === "#" && (current === "" || /\s$/.test(current))) {
        while (i < command.length && command[i] !== "\n") i++;
      } else if (powershell && ((ch === "@" && (isDouble(next) || isSingle(next))) || (ch === "<" && next === "#"))) {
        // A here-string or a block comment: like a heredoc, not followed.
        opaque = true;
        current += ch;
        i++;
      } else if (powershell && ch === "$" && next === "{") {
        current += readBracedVariable();
      } else if (powershell && (ch === "{" || ch === "}")) {
        flush();
        i++;
      } else if (command.startsWith("<<<", i)) {
        current += "<<<";
        i += 3;
      } else if (command.startsWith("<<", i)) {
        opaque = true;
        current += "<<";
        i += 2;
      } else if ((ch === ">" || ch === "<") && (next === "&" || next === "|")) {
        // `2>&1`, `<&3`, `>|`: redirections, not separators.
        current += ch + next;
        i += 2;
      } else if (ch === "&" && next === ">") {
        current += "&>";
        i += 2;
      } else if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
        flush();
        i++;
      } else if (ch === "(") {
        flush();
        depth++;
        i++;
      } else if (ch === ")") {
        flush();
        i++;
        if (depth > 0) depth--;
        else if (nested) return;
        else opaque = true;
      } else {
        current += ch;
        i++;
      }
    }
    flush();
    if (nested || depth > 0) opaque = true;
  }

  parseList(false);
  return { parts, opaque };
}
