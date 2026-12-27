import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getGlobalDataDir, tempSiblingPath } from "./fs-util.js";
import { isWindows } from "./platform.js";
import { screenBinary } from "./screen-binary.js";


const PREFIX = "siliconflower-tela-";
const SUFFIX = isWindows() ? ".exe" : "";

/**
 * Puts the program in `dir`, under a name that has its hash, and returns the path. What is
 * already there is only used if it is identical. Copies left by other versions are removed; an
 * interface still running from one of them is not affected.
 */
export async function extractScreen(bytes: Uint8Array, dir: string): Promise<string> {
  const path = join(dir, PREFIX + createHash("sha256").update(bytes).digest("hex").slice(0, 16) + SUFFIX);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const current = await readFile(path).catch(() => undefined);
  if (!current || Buffer.compare(current, bytes) !== 0) {
    const temp = tempSiblingPath(path);
    try {
      await writeFile(temp, bytes, { mode: 0o700, flag: "wx" });
      await rename(temp, path);
    } catch (e) {
      await rm(temp, { force: true }).catch(() => {});
      // Another window may have put it there, and be running it, at the same moment.
      const other = await readFile(path).catch(() => undefined);
      if (!other || Buffer.compare(other, bytes) !== 0) throw e;
    }
  }
  for (const name of await readdir(dir)) {
    if (/^siliconflower-tela-[0-9a-f]{16}(\.exe)?$/.test(name) && name !== basename(path)) await rm(join(dir, name), { force: true }).catch(() => {});
  }
  return path;
}

/** Throws if the program does not run here. After `execve` it would be too late to open the other interface. */
export function checkScreen(path: string): void {
  const { error, status, signal } = spawnSync(path, ["--version"], { stdio: "ignore", timeout: 5000 });
  if (status === 0) return;
  const reason = signal === "SIGILL" ? "este processador não tem uma instrução que ela usa" : (error?.message ?? signal ?? `saída ${status}`);
  throw new Error(`a tela não roda neste computador (${path}): ${reason}.`);
}

/** False from the source, in a build without the interface, and in a terminal that cannot draw. */
export function hasScreen(): boolean {
  return screenBinary !== undefined && process.env.TERM !== "dumb";
}

/**
 * Opens the Rust interface in place of this process, so that the terminal, the signals and
 * Ctrl+Z reach it directly. It starts this same binary again as its engine (`bridge.ts`).
 * Only returns by throwing. Windows cannot replace a process: this one waits, out of the way,
 * and leaves with the same code.
 */
export async function openScreen(args: string[]): Promise<void> {
  const path = await extractScreen(screenBinary!(), join(getGlobalDataDir(), "bin"));
  checkScreen(path);
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  env.SILICONFLOWER_ENGINE = process.execPath;
  try {
    if (isWindows()) {
      const { error, status } = spawnSync(path, args, { stdio: "inherit", env });
      if (error) throw error;
      process.exit(status ?? 1);
    }
    process.execve!(path, ["siliconflower", ...args], env);
  } catch (e) {
    throw new Error(`não consegui abrir a tela (${path}): ${e instanceof Error ? e.message : String(e)}. A pasta ${dirname(path)} precisa permitir programas.`);
  }
}
