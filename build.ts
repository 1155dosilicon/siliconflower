import { copyFileSync, chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { build, type Plugin } from "esbuild";
// @ts-expect-error: it comes without types
import { inject } from "postject";
import { NtExecutable, NtExecutableResource, Resource } from "resedit";
import { APP_VERSION } from "./src/version.js";

/**
 * Build script: produces a standalone x86_64 siliconflower binary for this system (Linux or Windows).
 * It is a copy of the Node that runs this script with the program (one file, joined by esbuild)
 * and the Rust interface (`tela/`) inside it, as Node calls a "single executable application".
 *
 * Usage:
 *   npm run build                          # -> dist/siliconflower[.exe] (needs cargo)
 *   SILICONFLOWER_SEM_TELA=1 npm run build # only the previous interface
 */

const root = import.meta.dirname;
const outDir = join(root, "dist");
const isWin = process.platform === "win32";

/** Only Linux and Windows on x86_64 are supported. */
if (process.arch !== "x64" || (process.platform !== "linux" && !isWin)) {
  console.error(`[erro] O Siliconflower só é compilado para Linux e Windows em x86_64 (esta máquina: ${process.platform} ${process.arch}).`);
  process.exit(1);
}
if (Number(process.versions.node.split(".")[0]) < 24) {
  console.error(`[erro] O build precisa do Node 24 ou mais novo, que vai dentro do binário (este: ${process.version}).`);
  process.exit(1);
}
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
rmSync(outDir, { recursive: true, force: true });
const workDir = join(outDir, "build");
mkdirSync(workDir, { recursive: true });

/** The modules that read from the disk when run from the source, and from the binary here. */
const embedded: Plugin = {
  name: "embedded",
  setup({ onLoad }) {
    const replace = (filter: RegExp, contents: string) => onLoad({ filter }, () => ({ contents, loader: "ts", resolveDir: join(root, "src") }));
    replace(/[\\/]src[\\/]koffi-native\.ts$/, 'export { loadEmbeddedKoffi as loadKoffi } from "./embedded.js";');
    if (screen) replace(/[\\/]src[\\/]screen-binary\.ts$/, 'import { embeddedFile } from "./embedded.js";\nexport const screenBinary = () => embeddedFile("screen");');
  },
};

const bundle = join(workDir, "siliconflower.cjs");
await build({
  entryPoints: [join(root, "src", "index.tsx")],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  minifyWhitespace: true,
  minifySyntax: true,
  supported: { "dynamic-import": false }, // the program inside a binary only has `require`
  plugins: [embedded],
  logLevel: "warning",
});

const blob = join(workDir, "siliconflower.blob");
const config = join(workDir, "sea.json");
writeFileSync(
  config,
  JSON.stringify({
    main: bundle,
    output: blob,
    disableExperimentalSEAWarning: true,
    useCodeCache: true,
    execArgvExtension: "none", // NODE_OPTIONS is for the programs of the user, not for this one
    assets: {
      ...(screen ? { screen } : {}),
      ...(isWin ? { "koffi.node": join(root, "node_modules", "@koromix", "koffi-win32-x64", "win32_x64", "koffi.node") } : {}),
    },
  })
);
const sea = spawnSync(process.execPath, ["--experimental-sea-config", config], { stdio: "inherit" });
if (sea.status !== 0) {
  console.error("[erro] O Node não conseguiu preparar o binário.");
  process.exit(1);
}

const finalPath = join(outDir, isWin ? "siliconflower.exe" : "siliconflower");
const SEA_NAME = "NODE_SEA_BLOB";
const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
if (isWin) {
  writeFileSync(finalPath, windowsProgram(readFileSync(process.execPath), readFileSync(blob)));
} else {
  copyFileSync(process.execPath, finalPath);
  chmodSync(finalPath, 0o755);
  await inject(finalPath, SEA_NAME, readFileSync(blob), { sentinelFuse: SEA_FUSE });
}
rmSync(workDir, { recursive: true, force: true });

/**
 * Node with the program as a resource (postject damages the relocation table of the .exe) and with
 * the name, the version and the author that Windows shows. The signature of Node no longer applies.
 */
function windowsProgram(node: Buffer, program: Buffer): Buffer {
  const exe = NtExecutable.from(node, { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);
  const info = Resource.VersionInfo.fromEntries(resources.entries)[0]!;
  const [major, minor, patch] = APP_VERSION.split(".").map(Number) as [number, number, number];
  info.setFileVersion(major, minor, patch, 0);
  info.setProductVersion(major, minor, patch, 0);
  for (const lang of info.getAllLanguagesForStringValues()) {
    info.setStringValues(lang, {
      ProductName: "siliconflower",
      InternalName: "siliconflower",
      OriginalFilename: "siliconflower.exe",
      CompanyName: "1155dosilicon",
      FileDescription: "Siliconflower (CLI)",
      LegalCopyright: "No-OpenAI License 1.0, 1155dosilicon",
      FileVersion: `${APP_VERSION}.0`,
      ProductVersion: `${APP_VERSION}.0`,
    });
  }
  info.outputToResourceEntries(resources.entries);
  // The icon of Node would say this is another program.
  resources.entries = resources.entries.filter((entry) => entry.type !== 3 && entry.type !== 14);
  const RCDATA = 10;
  resources.entries.push({ type: RCDATA, id: SEA_NAME, lang: 1033, codepage: 1200, bin: new Uint8Array(program).buffer });
  resources.outputResource(exe);
  const result = Buffer.from(exe.generate());
  // The mark that makes Node look for the program inside itself.
  const mark = result.indexOf(`${SEA_FUSE}:0`);
  if (mark === -1 || result.indexOf(`${SEA_FUSE}:0`, mark + 1) !== -1) throw new Error("não achei a marca de programa embutido neste Node");
  result.write("1", mark + SEA_FUSE.length + 1);
  return result;
}

const sizeMB = (statSync(finalPath).size / (1024 * 1024)).toFixed(1);
console.log(`\n[ok] binário gerado: ${finalPath} (${sizeMB} MB) [Node ${process.versions.node}]`);
