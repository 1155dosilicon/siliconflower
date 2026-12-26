import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getAsset } from "node:sea";
import { getGlobalDataDir, tempSiblingPath } from "./fs-util.js";
import type { Koffi } from "./koffi-native.js";

/** A file that `build.ts` put inside the binary. */
export function embeddedFile(name: string): Buffer {
  return Buffer.from(getAsset(name));
}

/**
 * Windows only loads a library from the disk: it goes to `lib/`, under a name with its hash, and is
 * only used if identical. Copies of other versions are removed, except one still in use.
 */
export function loadEmbeddedKoffi(): Koffi {
  const bytes = embeddedFile("koffi.node");
  const dir = join(getGlobalDataDir(), "lib");
  const path = join(dir, `koffi-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.node`);
  if (!isSame(path, bytes)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = tempSiblingPath(path);
    try {
      writeFileSync(temp, bytes, { mode: 0o700, flag: "wx" });
      renameSync(temp, path);
    } catch (e) {
      rmSync(temp, { force: true });
      // Another window may have put it there at the same moment.
      if (!isSame(path, bytes)) throw e;
    }
  }
  for (const name of readdirSync(dir)) {
    if (!/^koffi-[0-9a-f]{16}\.node$/.test(name) || name === basename(path)) continue;
    try { rmSync(join(dir, name), { force: true }); } catch { /* in use by an older window */ }
  }
  const module = { exports: {} as Koffi };
  process.dlopen(module, path);
  return module.exports;
}

function isSame(path: string, bytes: Buffer): boolean {
  try {
    return readFileSync(path).equals(bytes);
  } catch {
    return false;
  }
}
