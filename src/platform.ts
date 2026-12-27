import { accessSync, constants, existsSync, lstatSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

export function isLinux(): boolean {
  return process.platform === "linux";
}

export function isWindows(): boolean {
  return process.platform === "win32";
}

/** Shell used to run commands and hooks: Windows PowerShell 5.1, which every Windows has, or `$SHELL`. */
export function getDefaultShell(): string {
  if (isWindows()) return join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return process.env.SHELL || "/bin/bash";
}

/** Human-readable shell label for prompts and tool descriptions. */
export function getShellLabel(): string {
  return isWindows() ? "Windows PowerShell 5.1" : "o shell do sistema (bash/sh)";
}

/** OS label for the agent persona. */
export function getOsLabel(): string {
  return isWindows() ? "Windows (PowerShell, Node)" : "Linux (shell do usuário, Node)";
}

/** Signals that ask this process to end, besides Ctrl+C. Closing the console window is SIGHUP on both. */
export function terminationSignals(): NodeJS.Signals[] {
  return isWindows() ? ["SIGTERM", "SIGHUP", "SIGBREAK"] : ["SIGTERM", "SIGHUP"];
}

/**
 * Where a program may be, in the order the system looks: each folder of PATH and, on Windows,
 * each extension of PATHEXT (`rg` is `rg.exe`, `npx` is `npx.cmd`).
 */
export function executableCandidates(name: string): string[] {
  return (process.env.PATH ?? "").split(delimiter).filter(Boolean).flatMap((dir) => withExtensions(join(dir, name)));
}

const systemDir = () => join(process.env.SystemRoot || "C:\\Windows", "System32");

/**
 * The file a program name stands for on Windows, looking only where it is installed (PATH and
 * System32); undefined when it is not there. Windows itself looks first in the current folder: a
 * `git.cmd` in a cloned repository would run in place of Git. Elsewhere, and with a path, the
 * name goes back as it came.
 */
export function resolveProgram(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!isWindows() || /[\\/:]/.test(name)) return name;
  const path = Object.entries(env).filter(([key]) => key.toUpperCase() === "PATH").at(-1)?.[1] ?? "";
  const names = /\.(?:com|exe|bat|cmd)$/i.test(name) ? [name] : [".com", ".exe", ".bat", ".cmd"].map((ext) => name + ext);
  for (const dir of [...path.split(delimiter).map((entry) => entry.replace(/"/g, "")).filter((entry) => isAbsolute(entry)), systemDir()]) {
    for (const file of names) {
      try {
        // Not stat: it fails on the aliases of the Microsoft Store, which do run.
        if (!lstatSync(join(dir, file)).isDirectory()) return join(dir, file);
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

/** Like `resolveProgram`, for a direct `spawn`: a program that is missing fails as not found. */
export function programPath(name: string): string {
  return resolveProgram(name) ?? join(systemDir(), name);
}

/** On Windows, whether there is a program to start: a missing one goes through cmd.exe, which hides the reason. */
export function programExists(name: string, env: NodeJS.ProcessEnv, cwd: string): boolean {
  if (!isWindows()) return true;
  if (!/[\\/:]/.test(name)) return resolveProgram(name, env) !== undefined;
  const path = resolve(cwd, name);
  return [path, ...withExtensions(path)].some((file) => existsSync(file));
}

/**
 * The path of a program found in the PATH of this process, or its name as it came. For a program
 * started with another PATH, which is where it would be looked for. On Windows `spawnTree` does it.
 */
export function installedProgram(name: string): string {
  if (isWindows() || name.includes("/")) return name;
  const found = executableCandidates(name).find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return !lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  });
  return found ?? name;
}

/** The path itself or, on Windows and without an extension that runs, with each one of PATHEXT. */
export function withExtensions(path: string): string[] {
  if (!isWindows()) return [path];
  const extensions = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean);
  return extensions.some((ext) => path.toLowerCase().endsWith(ext)) ? [path] : extensions.map((ext) => path + ext);
}
