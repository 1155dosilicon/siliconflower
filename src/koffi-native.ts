import { createRequire } from "node:module";

/** What `windows-job.ts` uses of koffi, which calls functions of the Windows DLLs. */
export interface Koffi {
  load(library: string): { func(prototype: string): (...args: never[]) => unknown };
}

/** From the source. In the binary, `build.ts` puts `loadEmbeddedKoffi` (`embedded.ts`) in place of this file. */
export function loadKoffi(): Koffi {
  return createRequire(import.meta.url)("koffi") as Koffi;
}
