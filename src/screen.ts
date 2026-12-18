import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getGlobalDataDir, tempSiblingPath } from "./fs-util.js";
import { screenBinary } from "./screen-binary.js";

/** Missing in the types of this version of Bun. */
type ExecProcess = NodeJS.Process & { execve(file: string, args: string[], env: Record<string, string>): never };

const PREFIX = "siliconflower-tela-";

/**
 * Puts the program in `dir`, under a name that has its hash, and returns the path. What is
 * already there is only used if it is identical. Copies left by other versions are removed; an
 * interface still running from one of them is not affected.
 */
export async function extractScreen(bytes: Uint8Array, dir: string): Promise<string> {
  const path = join(dir, PREFIX + createHash("sha256").update(bytes).digest("hex").slice(0, 16));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const current = await readFile(path).catch(() => undefined);
  if (!current || Buffer.compare(current, bytes) !== 0) {
    const temp = tempSiblingPath(path);
    try {
      await writeFile(temp, bytes, { mode: 0o700, flag: "wx" });
      await rename(temp, path);
    } catch (e) {
      await rm(temp, { force: true }).catch(() => {});
      throw e;
    }
  }
  for (const name of await readdir(dir)) {
    if (/^siliconflower-tela-[0-9a-f]{16}$/.test(name) && name !== basename(path)) await rm(join(dir, name), { force: true }).catch(() => {});
  }
  return path;
}

/** False from the source, in a build without the interface, and in a terminal that cannot draw. */
export function hasScreen(): boolean {
  return Boolean(screenBinary) && process.env.TERM !== "dumb";
}

/**
 * Opens the Rust interface in place of this process, so that the terminal, the signals and
 * Ctrl+Z reach it directly. It starts this same binary again as its engine (`bridge.ts`).
 * Only returns by throwing.
 */
export async function openScreen(args: string[]): Promise<void> {
  const path = await extractScreen(await readFile(screenBinary!), join(getGlobalDataDir(), "bin"));
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  try {
    (process as ExecProcess).execve(path, ["siliconflower", ...args], { ...env, SILICONFLOWER_ENGINE: process.execPath });
  } catch (e) {
    throw new Error(`não consegui abrir a tela (${path}): ${e instanceof Error ? e.message : String(e)}. A pasta ${dirname(path)} precisa permitir programas.`);
  }
}
