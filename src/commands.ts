import { join, resolve, basename } from "node:path";
import { readdir, readFile, stat } from "node:fs/promises";
import { getGlobalDataDir } from "./fs-util.js";
import { resolveWorkspaceRoot } from "./project.js";
import { parseSkillFrontmatter } from "./skills.js";
import { log } from "./logger.js";

/** Custom slash commands: `<nome>.md` files whose body becomes a user message. */
export interface CommandDef {
  name: string;
  description?: string;
  /** Prompt body: `$ARGUMENTS` is replaced by what the user typed after the command. */
  prompt: string;
  path: string;
  scope: "user" | "project";
}

/** The largest prompt a command file may carry; nothing beyond it is sent. */
export const MAX_COMMAND_CHARS = 20_000;
export const COMMAND_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** `~/.siliconflower/commands` */
export function userCommandsDir(): string {
  return join(getGlobalDataDir(), "commands");
}

/** `<workspace root>/.siliconflower/commands` (plus `<cwd>/.siliconflower/commands` when different). */
export function projectCommandsDirs(cwd: string = process.cwd()): string[] {
  const abs = resolve(cwd);
  const dirs: string[] = [];
  try {
    dirs.push(join(resolveWorkspaceRoot(abs), ".siliconflower", "commands"));
  } catch {
    /* no project root: only cwd */
  }
  const cwdDir = join(abs, ".siliconflower", "commands");
  if (!dirs.includes(cwdDir)) dirs.push(cwdDir);
  return dirs;
}

/** Parses one command `.md`: optional YAML frontmatter (`description`) and the prompt body. */
export function parseCommand(raw: string, path: string, defaultName: string, scope: "user" | "project"): CommandDef {
  const { meta, body } = parseSkillFrontmatter(raw);
  const name = defaultName.trim().toLowerCase();
  const description = (meta.description ?? "").trim() || undefined;
  const full = body.trim();
  const prompt =
    full.length > MAX_COMMAND_CHARS
      ? `${full.slice(0, MAX_COMMAND_CHARS)}\n\n[... ${full.length - MAX_COMMAND_CHARS} caracteres omitidos do comando ${name}]`
      : full;
  return {
    name,
    ...(description ? { description } : {}),
    prompt,
    path,
    scope,
  };
}

async function readCommandsFromDir(dir: string, scope: "user" | "project"): Promise<CommandDef[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch {
    return [];
  }
  const out: CommandDef[] = [];
  for (const fileName of names) {
    if (!fileName.toLowerCase().endsWith(".md")) continue;
    const full = join(dir, fileName);
    try {
      if (!(await stat(full)).isFile()) continue;
      const name = basename(fileName, fileName.slice(-3)).toLowerCase();
      if (!COMMAND_NAME_RE.test(name)) {
        await log("warn", `Comando / ignorado (nome inválido): ${full}`);
        continue;
      }
      const raw = await readFile(full, "utf8");
      const command = parseCommand(raw, full, name, scope);
      if (!command.prompt) {
        await log("warn", `Comando / ignorado (corpo vazio): ${full}`);
        continue;
      }
      out.push(command);
    } catch {
      /* skip unreadable command */
    }
  }
  return out;
}

/**
 * Loads `~/.siliconflower/commands/*.md` and `<projeto>/.siliconflower/commands/*.md`; the
 * project's command wins over a user command with the same name. Names colliding with a fixed
 * command (`reserved`, with or without `/`) are ignored with a warning in the log.
 */
export async function loadCommands(
  cwd: string = process.cwd(),
  opts: { reserved?: Iterable<string> } = {}
): Promise<CommandDef[]> {
  const reserved = new Set([...(opts.reserved ?? [])].map((name) => name.trim().replace(/^\/+/, "").toLowerCase()));
  const merged = new Map<string, CommandDef>();
  const accept = async (command: CommandDef) => {
    if (reserved.has(command.name)) {
      await log("warn", `Comando /${command.name} ignorado: colide com um comando fixo (${command.path})`);
      return;
    }
    merged.set(command.name, command);
  };
  for (const command of await readCommandsFromDir(userCommandsDir(), "user")) await accept(command);
  for (const dir of projectCommandsDirs(cwd)) {
    for (const command of await readCommandsFromDir(dir, "project")) await accept(command);
  }
  return [...merged.values()];
}

/**
 * Expands a custom command with the typed arguments: `$ARGUMENTS` is replaced everywhere it
 * appears; without the placeholder the arguments are appended at the end.
 *
 * Arguments are inserted literally: `$&`, `$$` or `$'` typed by the user stay as typed instead
 * of being interpreted as `String.replace` patterns. Without arguments, only the whitespace
 * around the removed placeholder is cleaned up, so indentation and code in the prompt survive.
 */
export function expandCommand(command: Pick<CommandDef, "prompt">, args: string): string {
  const typed = args.trim();
  if (!command.prompt.includes("$ARGUMENTS")) {
    if (!typed) return command.prompt;
    return `${command.prompt}\n\n${typed}`;
  }
  if (typed) return command.prompt.replaceAll("$ARGUMENTS", () => typed).trim();
  return command.prompt
    .split("\n")
    .map(removeArgumentsFromLine)
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .trimEnd();
}

/**
 * Removes `$ARGUMENTS` from one line when there are no arguments. Only the horizontal whitespace
 * at the place where the placeholder stood is adjusted (one space between two remaining words,
 * none at the edges); spacing and indentation elsewhere in the line are kept as written.
 */
function removeArgumentsFromLine(line: string): string {
  if (!line.includes("$ARGUMENTS")) return line;
  const parts = line.split("$ARGUMENTS");
  let out = parts[0]!;
  for (let i = 1; i < parts.length; i++) {
    const right = parts[i]!;
    const leftWs = /[ \t]*$/.exec(out)![0];
    const rightWs = /^[ \t]*/.exec(right)![0];
    const left = out.slice(0, out.length - leftWs.length);
    const rest = right.slice(rightWs.length);
    const hasBefore = left.length > 0;
    const hasAfter = rest.length > 0 || parts.slice(i + 1).some((part) => part.trim().length > 0);
    if (!hasBefore) out = rest;
    else if (!hasAfter) out = left;
    else out = `${left}${leftWs || rightWs ? " " : ""}${rest}`;
  }
  return out;
}
