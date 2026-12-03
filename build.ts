import { existsSync, mkdirSync, readFileSync, rmSync, readdirSync, renameSync, statSync, cpSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Build script: produces a standalone siliconflower binary via `bun build --compile`.
 *
 * Usage:
 *   bun run build                # -> dist/siliconflower[.exe] for the current platform
 *
 * Notes:
 *  - `bun build --compile` embeds the Bun runtime + all JS into a single binary.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = here;
const outDir = join(root, "dist");

/** Only Windows and Linux on x86_64 are supported: anything else stops here with the reason. */
function resolveBunTarget(): { target: string; binName: string; binExt: string } {
  const { platform, arch } = process;
  if (arch !== "x64" || (platform !== "win32" && platform !== "linux")) {
    console.error(`[erro] O Siliconflower só é compilado para Windows e Linux em x86_64 (esta máquina: ${platform} ${arch}).`);
    process.exit(1);
  }
  return platform === "win32"
    ? { target: "bun-windows-x64", binName: "siliconflower", binExt: ".exe" }
    : { target: "bun-linux-x64", binName: "siliconflower", binExt: "" };
}

const { target: bunTarget, binName, binExt } = resolveBunTarget();
const finalBin = `${binName}${binExt}`;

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

// Clean previous output
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// Skills are embedded in the binary via EMBEDDED_SKILLS in skills.ts
// No need to copy skills/ directory to dist/

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string };
const rawVersion = (pkg.version ?? "0.0.0").split("-")[0] ?? "0.0.0";
const verParts = rawVersion.split(".").map((n) => Number.parseInt(n, 10) || 0);
while (verParts.length < 4) verParts.push(0);
const winVersion = verParts.slice(0, 4).join(".");
const winIcon = join(root, "desktop", "resources", "icon.ico");

const compileOption: Bun.BuildConfig["compile"] =
  process.platform === "win32"
    ? {
        target: "bun-windows-x64",
        windows: {
          ...(existsSync(winIcon) ? { icon: winIcon } : {}),
          title: "Siliconflower",
          publisher: "1155dosilicon",
          version: winVersion,
          description: "Siliconflower - Agente de IA para Windows e Linux",
          copyright: "Copyright (c) 1155dosilicon",
        },
      }
    : true;

const result = await Bun.build({
  entrypoints: [join(root, "src", "index.tsx")],
  outdir: outDir,
  compile: compileOption,
  target: bunTarget as "bun-windows-x64",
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

// `bun build --compile` names the binary after the entrypoint (e.g. `src.exe`
// for `src/index.tsx`). We rename it to the canonical `siliconflower[.exe]`.
const produced = readdirSync(outDir)
  .filter((f) => (binExt ? f.endsWith(binExt) : !f.includes(".")) || f === finalBin)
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
