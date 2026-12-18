import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkScreen, extractScreen } from "../src/screen.js";
import { BINARY_ASSET, CHECKSUM_ASSET, runUpgrade } from "../src/update.js";
import { startFakeProvider } from "./helpers/fake-provider.js";

const ROOT = join(import.meta.dir, "..");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-binary-"));
  dirs.push(dir);
  return dir;
}

describe("tela dentro do binário", () => {
  test("é gravada inteira, só para o dono, e as de outras versões saem", async () => {
    const dir = join(tempDir(), "bin");
    const first = await extractScreen(Buffer.from("um"), dir);
    expect(statSync(first).mode & 0o777).toBe(0o700);
    writeFileSync(join(dir, "outra-coisa"), "fica");
    const second = await extractScreen(Buffer.from("dois"), dir);
    expect(readdirSync(dir).sort()).toEqual(["outra-coisa", second.slice(dir.length + 1)].sort());
    const { mtimeMs } = statSync(second);
    expect(await extractScreen(Buffer.from("dois"), dir)).toBe(second);
    expect(statSync(second).mtimeMs).toBe(mtimeMs);
  });

  test("arquivo alterado é trocado, sem escrever através de um atalho", async () => {
    const dir = tempDir();
    const path = await extractScreen(Buffer.from("certo"), dir);
    writeFileSync(path, "mexido");
    await extractScreen(Buffer.from("certo"), dir);
    expect(readFileSync(path, "utf8")).toBe("certo");
    const other = join(tempDir(), "alvo");
    writeFileSync(other, "não mexa");
    rmSync(path);
    symlinkSync(other, path);
    await extractScreen(Buffer.from("certo"), dir);
    expect([readFileSync(path, "utf8"), readFileSync(other, "utf8")]).toEqual(["certo", "não mexa"]);
  });

  test("tela que não roda neste processador é recusada antes da troca", async () => {
    const dir = tempDir();
    expect(() => checkScreen("/bin/true")).not.toThrow();
    const broken = await extractScreen(Buffer.from("#!/bin/sh\nkill -ILL $$\n"), dir);
    expect(() => checkScreen(broken)).toThrow("processador");
    expect(() => checkScreen(join(dir, "nada"))).toThrow("não roda");
  });
});

// The finished program, as it is downloaded: SILICONFLOWER_TEST_BINARY=dist/siliconflower.
// Not on by default because dist/ may be older than the code.
const BINARY = process.env.SILICONFLOWER_TEST_BINARY && resolve(process.env.SILICONFLOWER_TEST_BINARY);
let counter = 0;

/** Opens the binary in a tmux of its own, with nothing from who runs the test. */
async function withScreen(binary: string, run: (s: { sees: (what: string) => Promise<string>; ended: () => Promise<void>; type: (text: string) => void; dataDir: string }) => Promise<void>, args = "--mode plano", setup?: (dataDir: string) => void): Promise<void> {
  const fake = await startFakeProvider([{ kind: "text", text: "resposta falsa" }]);
  const [server, dataDir, home, project] = [`sf-binary-${process.pid}-${counter++}`, tempDir(), tempDir(), tempDir()];
  const env = {
    PATH: process.env.PATH!,
    HOME: home,
    LANG: "C.UTF-8",
    SILICONFLOWER_DATA_DIR: dataDir,
    SILICONFLOWER_BASE_URL: fake.baseURL,
    SILICONFLOWER_API_KEY: "chave-local",
    SILICONFLOWER_MODEL: "fake-model",
    SILICONFLOWER_NO_UPDATE_CHECK: "1",
  };
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ baseURL: "https://exemplo.invalid/v1", apiKey: "chave-local", model: "m", mcpServers: {} }));
  setup?.(dataDir);
  const tmux = (...args: string[]) => spawnSync("tmux", ["-L", server, ...args], { encoding: "utf8", env }).stdout;
  tmux("-f", "/dev/null", "new-session", "-d", "-x", "100", "-y", "30", "-c", project, `'${binary}' ${args}`);
  tmux("set-option", "-g", "remain-on-exit", "on");
  const sees = async (what: string): Promise<string> => {
    const limit = Date.now() + 20_000;
    for (;;) {
      const text = tmux("capture-pane", "-p");
      if (text.includes(what)) return text;
      if (Date.now() > limit) throw new Error(`não apareceu ${what}:\n${text}`);
      await Bun.sleep(25);
    }
  };
  // Not the text "Pane is dead": under load, tmux 3.4 does not always draw it (nor knows the status).
  const ended = async (): Promise<void> => {
    const limit = Date.now() + 20_000;
    for (;;) {
      const [dead, status] = tmux("display-message", "-p", "#{pane_dead} #{pane_dead_status}").trim().split(" ");
      if (dead === "1") return expect(status || "0").toBe("0");
      if (Date.now() > limit) throw new Error(`não terminou:\n${tmux("capture-pane", "-p")}`);
      await Bun.sleep(25);
    }
  };
  try {
    await run({
      sees,
      ended,
      dataDir,
      type: (text) => {
        tmux("send-keys", "-l", text);
        tmux("send-keys", "Enter");
      },
    });
  } finally {
    tmux("kill-server");
    await fake.close();
  }
}

describe.skipIf(!BINARY)("binário pronto", () => {
  const conversation = (binary: string) =>
    withScreen(binary, async (s) => {
      await s.sees("Modo: plano");
      s.type("oi");
      await s.sees("● resposta falsa");
      expect(readdirSync(join(s.dataDir, "bin"))).toHaveLength(1);
      s.type("/exit");
      await s.ended();
    });

  test("instalar (scripts/install.sh) e abrir a tela nova", async () => {
    // The script always copies dist/siliconflower.
    expect(BINARY).toBe(join(ROOT, "dist", "siliconflower"));
    const dir = join(tempDir(), "bin");
    const r = spawnSync("bash", [join(ROOT, "scripts", "install.sh")], { env: { PATH: process.env.PATH!, HOME: tempDir(), SILICONFLOWER_INSTALL_DIR: dir }, encoding: "utf8" });
    expect(r.status).toBe(0);
    await conversation(join(dir, "siliconflower"));
  }, 60_000);

  test("--tela-antiga abre a de antes; e ela abre sozinha se a nova não puder rodar", async () => {
    await withScreen(BINARY!, async (s) => {
      await s.sees("Model: fake-model");
      expect(existsSync(join(s.dataDir, "bin"))).toBe(false);
    }, "--tela-antiga");
    // A file where the folder should be: the interface cannot be written.
    await withScreen(BINARY!, async (s) => {
      expect(await s.sees("Model: fake-model")).toContain("Abrindo a tela antiga");
    }, "", (dataDir) => writeFileSync(join(dataDir, "bin"), ""));
  }, 60_000);

  test("atualizar troca o arquivo inteiro, tela junto", async () => {
    const bytes = readFileSync(BINARY!);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const base = new URL(req.url).origin;
        if (req.url.endsWith(BINARY_ASSET)) return new Response(bytes);
        if (req.url.endsWith(CHECKSUM_ASSET)) return new Response(`${createHash("sha256").update(bytes).digest("hex")}  ${BINARY_ASSET}\n`);
        return Response.json({ tag_name: "v999.0.0", assets: [BINARY_ASSET, CHECKSUM_ASSET].map((name) => ({ name, browser_download_url: `${base}/${name}` })) });
      },
    });
    try {
      const target = join(tempDir(), "siliconflower");
      writeFileSync(target, "#!/bin/sh\necho antigo\n");
      chmodSync(target, 0o755);
      const result = await runUpgrade({ execPath: target, apiUrl: `${server.url}latest`, yes: true });
      expect(result).toMatchObject({ ok: true, updated: true });
      expect(existsSync(`${target}.old`)).toBe(true);
      await conversation(target);
    } finally {
      server.stop(true);
    }
  }, 60_000);
});
