/**
 * Splits a shell command into the simple commands it runs, so a permission rule is checked
 * against each one (`pkexec apt update; pkexec id` is two commands). It is not a full shell
 * parser: whatever it cannot follow comes back as `opaque`, and wildcard `allow` rules do not
 * apply to it.
 */
export interface SplitCommand {
  /** Commands between operators, plus the ones inside `$(...)`, backticks and `<(...)`. */
  parts: string[];
  /** Heredoc or unbalanced quotes/parentheses: the parts may be wrong. */
  opaque: boolean;
}

/** Words that may precede a command without being one. */
const LEADING_KEYWORDS = /^(?:(?:then|do|else|elif|if|while|until|time|!|\{)\s+)+/;

export function splitCommand(command: string): SplitCommand {
  const parts: string[] = [];
  let opaque = false;
  let i = 0;

  const parseNested = (source: string) => {
    const nested = splitCommand(source);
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

  const readDoubleQuotes = (): string => {
    let raw = command[i++]!;
    while (i < command.length && command[i] !== '"') {
      if (command[i] === "\\") {
        raw += command.slice(i, i + 2);
        i += 2;
      } else if (command[i] === "`") raw += readBackticks();
      else if (command.startsWith("$(", i)) raw += readSubstitution();
      else raw += command[i++];
    }
    if (i >= command.length) opaque = true;
    i++;
    return `${raw}"`;
  };

  const readSingleQuotes = (ansi: boolean): string => {
    const start = i++;
    while (i < command.length && command[i] !== "'") i += ansi && command[i] === "\\" ? 2 : 1;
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
      current = "";
    };
    while (i < command.length) {
      const ch = command[i]!;
      const next = command[i + 1];
      if (ch === "\\") {
        if (next !== "\n") current += command.slice(i, i + 2);
        i += 2;
      } else if (ch === "'") current += readSingleQuotes(/(?:^|[^\\])\$$/.test(current));
      else if (ch === '"') current += readDoubleQuotes();
      else if (ch === "`") current += readBackticks();
      else if ((ch === "$" || ch === "<" || ch === ">") && next === "(") current += readSubstitution();
      else if (ch === "#" && (current === "" || /\s$/.test(current))) {
        while (i < command.length && command[i] !== "\n") i++;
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
