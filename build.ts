import { existsSync, mkdirSync, rmSync, readdirSync, renameSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_VERSION } from "./src/version.js";

/**
 * Build script: produces a standalone x86_64 siliconflower binary for this system (Linux or Windows) via `bun build --compile`,
 * with the Rust interface (`tela/`) inside it.
 *
 * Usage:
 *   bun run build                          # -> dist/siliconflower[.exe] (needs cargo)
 *   SILICONFLOWER_SEM_TELA=1 bun run build # only the previous interface
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = here;
const outDir = join(root, "dist");

/** Only Linux and Windows on x86_64 are supported. */
function resolveBunTarget(): { target: "bun-linux-x64" | "bun-windows-x64"; finalBin: string } {
  const { platform, arch } = process;
  if (arch !== "x64" || (platform !== "linux" && platform !== "win32")) {
    console.error(`[erro] O Siliconflower só é compilado para Linux e Windows em x86_64 (esta máquina: ${platform} ${arch}).`);
    process.exit(1);
  }
  return platform === "win32"
    ? { target: "bun-windows-x64", finalBin: "siliconflower.exe" }
    : { target: "bun-linux-x64", finalBin: "siliconflower" };
}

const { target: bunTarget, finalBin } = resolveBunTarget();

const STAINLESS_SHIMS = `
export const auto = false;
export const kind = "bun";
export const fetch = globalThis.fetch;
export const Request = globalThis.Request;
export const Response = globalThis.Response;
export const Headers = globalThis.Headers;
export const FormData = globalThis.FormData;
export const Blob = globalThis.Blob;
export const File = globalThis.File;
export const ReadableStream = globalThis.ReadableStream;
export const getMultipartRequestOptions = async (form, opts) => ({ ...opts, body: form });
export const getDefaultAgent = (url) => undefined;
export const fileFromPath = () => { throw new Error("fileFromPath not supported"); };
export const isFsReadStream = (val) => false;
export function setShims() {}
export function init() {}
export function getRuntime() {
  return {
    kind,
    fetch,
    Request,
    Response,
    Headers,
    FormData,
    Blob,
    File,
    ReadableStream,
    getMultipartRequestOptions,
    getDefaultAgent,
    fileFromPath,
    isFsReadStream,
  };
}
export default {
  auto,
  kind,
  fetch,
  Request,
  Response,
  Headers,
  FormData,
  Blob,
  File,
  ReadableStream,
  getMultipartRequestOptions,
  getDefaultAgent,
  fileFromPath,
  isFsReadStream,
  setShims,
  init,
  getRuntime,
};
`;

/** Compiles the interface with libc inside, so it runs on any distribution the rest runs on. */
/** The C library goes inside, and the paths of who builds stay out. */
const RUST_FLAGS = ["-C", "target-feature=+crt-static", `--remap-path-prefix=${homedir()}=~`];

/** On Windows, the one this Rust was made for (msvc or gnullvm): it has the linker for it. */
function resolveRustTarget(): string {
  if (process.platform === "linux") return "x86_64-unknown-linux-gnu";
  const host = /^host: (\S+)/m.exec(spawnSync("rustc", ["-vV"], { encoding: "utf8" }).stdout ?? "")?.[1];
  return host ?? "x86_64-pc-windows-msvc";
}

function buildScreen(): string | undefined {
  if (process.env.SILICONFLOWER_SEM_TELA === "1") return undefined;
  const rustTarget = resolveRustTarget();
  const { error, status } = spawnSync("cargo", ["build", "--release", "--locked", "--target", rustTarget], {
    cwd: join(root, "tela"),
    stdio: "inherit",
    env: { ...process.env, CARGO_TARGET_DIR: join(root, "tela", "target"), CARGO_ENCODED_RUSTFLAGS: RUST_FLAGS.join("\x1f") },
  });
  if (error || status !== 0) {
    console.error(
      error
        ? "[erro] A tela precisa do Rust (cargo): instale por https://rustup.rs, ou gere sem ela com SILICONFLOWER_SEM_TELA=1."
        : "[erro] A tela (tela/) não compilou."
    );
    process.exit(1);
  }
  return join(root, "tela", "target", rustTarget, "release", process.platform === "win32" ? "siliconflower-tela.exe" : "siliconflower-tela");
}
const screen = buildScreen();

const screenPlugin = {
  name: "embed-screen",
  setup(build: import("bun").PluginBuilder) {
    if (!screen) return;
    build.onLoad({ filter: /[\\/]src[\\/]screen-binary\.ts$/ }, () => ({
      contents: `import path from ${JSON.stringify(screen)} with { type: "file" };\nexport const screenBinary = path;`,
      loader: "js",
    }));
  },
};

const shimPlugin = {
  name: "optional-deps-shim",
  setup(build: import("bun").PluginBuilder) {
    // Stainless shims (openai) -> static Bun shims (prevents minified mutable live binding bug)
    build.onResolve({ filter: /(?:openai\/_shims|_shims\/(?:index|registry|auto\/runtime))/ }, () => ({
      path: "stainless-shims",
      namespace: "sf-stainless-shims",
    }));
    build.onLoad({ filter: /.*/, namespace: "sf-stainless-shims" }, () => ({
      contents: STAINLESS_SHIMS,
      loader: "js",
    }));
  },
};

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "src", "index.tsx")],
  outdir: outDir,
  compile: {
    target: bunTarget,
    // Bun would read both from the folder where siliconflower is opened: a cloned repository could
    // point the API key at another server (.env) or run code of its own (preload in bunfig.toml).
    autoloadDotenv: false,
    autoloadBunfig: false,
    ...(process.platform === "win32"
      ? { windows: { title: "siliconflower", publisher: "1155dosilicon", version: `${APP_VERSION}.0`, description: "Siliconflower (CLI)", copyright: "MIT" } }
      : {}),
  },
  minify: {
    whitespace: true,
    syntax: true,
    identifiers: false,
  },
  plugins: [shimPlugin, screenPlugin],
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

const produced = readdirSync(outDir)
  .filter((f) => !f.includes(".") || f.endsWith(".exe") || f === finalBin)
  .map((f) => {
    const p = join(outDir, f);
    return { f, p, size: statSync(p).size };
  })
  .sort((a, b) => b.size - a.size)[0];

if (!produced) {
  console.error(`Nenhum binário '${finalBin}' foi gerado em:`, outDir);
  console.error("Conteúdo:", readdirSync(outDir));
  process.exit(1);
}

if (produced.f !== finalBin) {
  const target = join(outDir, finalBin);
  rmSync(target, { force: true });
  renameSync(produced.p, target);
}

const finalPath = join(outDir, finalBin);
if (!existsSync(finalPath)) {
  console.error("Binário final não encontrado:", finalPath);
  process.exit(1);
}

const sizeMB = (statSync(finalPath).size / (1024 * 1024)).toFixed(1);
console.log(`\n[ok] binário gerado: ${finalPath} (${sizeMB} MB) [${bunTarget}]`);
