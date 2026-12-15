import { existsSync, mkdirSync, rmSync, readdirSync, renameSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Build script: produces a standalone Linux x86_64 siliconflower binary via `bun build --compile`.
 *
 * Usage:
 *   bun run build                # -> dist/siliconflower
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = here;
const outDir = join(root, "dist");

/** Only Linux on x86_64 is supported. */
function resolveBunTarget(): { target: "bun-linux-x64"; finalBin: string } {
  const { platform, arch } = process;
  if (arch !== "x64" || platform !== "linux") {
    console.error(`[erro] O Siliconflower só é compilado para Linux em x86_64 (esta máquina: ${platform} ${arch}).`);
    process.exit(1);
  }
  return { target: "bun-linux-x64", finalBin: "siliconflower" };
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
  compile: true,
  target: bunTarget,
  minify: {
    whitespace: true,
    syntax: true,
    identifiers: false,
  },
  plugins: [shimPlugin],
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

const produced = readdirSync(outDir)
  .filter((f) => !f.includes(".") || f === finalBin)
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
