/**
 * Reads the Rust interface (`tela/`) inside the standalone binary. From the source there is
 * none: `build.ts` replaces this module with one that reads the embedded program.
 */
export const screenBinary: (() => Uint8Array) | undefined = undefined;
