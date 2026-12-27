import { afterAll, describe, expect, test, vi } from "vitest";
import { serve, sleep } from "./helpers/node.js";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkScreen, extractScreen } from "../src/screen.js";
import { BINARY_ASSET, CHECKSUM_ASSET, runUpgrade } from "../src/update.js";
import { ConsoleScreen } from "./helpers/console-screen.js";
import { startFakeProvider } from "./helpers/fake-provider.js";
import { isWin } from "./helpers/processes.js";

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, readFile: vi.fn(real.readFile) };
});

const ROOT = join(import.meta.dirname, "..");
const dirs: string[] = [];
afterAll(async () => {
  // On Windows a program cannot be removed while it is still leaving.
  for (const dir of dirs) {
    for (let tries = 0; existsSync(dir); tries++) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        if (tries > 60) throw error;
        await sleep(200);
      }
    }
  }
}, 30_000);
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-binary-"));
  dirs.push(dir);
  return dir;
}

describe("tela dentro do binário", () => {
  test("é gravada inteira, só para o dono, e as de outras versões saem", async () => {
    const dir = join(tempDir(), "bin");
    const first = await extractScreen(Buffer.from("um"), dir);
    if (!isWin) expect(statSync(first).mode & 0o777).toBe(0o700);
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

  test.skipIf(!isWin)("janelas abertas ao mesmo tempo usam a mesma tela", async () => {
    const dir = join(tempDir(), "bin");
    const bytes = readFileSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "PING.EXE"));
    const path = await extractScreen(bytes, dir);
    // Another window wrote it and is running it, after this one saw that it was not there.
    const running = spawn(path, ["-n", "30", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    try {
      await new Promise((done) => running.once("spawn", done));
      let first = true;
      vi.mocked(readFile).mockImplementation(async (...args) => {
        if (first) { first = false; throw new Error("ainda não existe"); }
        return (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).readFile(...args);
      });
      expect(await extractScreen(bytes, dir)).toBe(path);
      expect(first).toBe(false);
    } finally {
      vi.mocked(readFile).mockReset();
      running.kill();
    }
  });

  test.skipIf(isWin)("tela que não roda neste processador é recusada antes da troca", async () => {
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

/** Opens the binary in a terminal of its own (tmux, or a Windows pseudoconsole), with nothing from who runs the test. */
async function withScreen(binary: string, run: (s: { sees: (what: string) => Promise<string>; ended: () => Promise<void>; type: (text: string) => void; dataDir: string }) => Promise<void>, args = "--mode plano", setup?: (dataDir: string) => void): Promise<void> {
  const fake = await startFakeProvider([{ kind: "text", text: "resposta falsa" }]);
  const [server, dataDir, home, project] = [`sf-binary-${process.pid}-${counter++}`, tempDir(), tempDir(), tempDir()];
  const env = {
    PATH: process.env.PATH!,
    [isWin ? "USERPROFILE" : "HOME"]: home,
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
  const win = isWin ? new ConsoleScreen([binary, ...args.split(" ").filter(Boolean)], project, env) : undefined;
  if (!win) {
    tmux("-f", "/dev/null", "new-session", "-d", "-x", "100", "-y", "30", "-c", project, `'${binary}' ${args}`);
    tmux("set-option", "-g", "remain-on-exit", "on");
  }
  const capture = () => win?.text() ?? tmux("capture-pane", "-p");
  const sees = async (what: string): Promise<string> => {
    const limit = Date.now() + 20_000;
    for (;;) {
      const text = capture();
      if (text.includes(what)) return text;
      if (Date.now() > limit) throw new Error(`não apareceu ${what}:\n${text}`);
      await sleep(25);
    }
  };
  // Not the text "Pane is dead": under load, tmux 3.4 does not always draw it (nor knows the status).
  const ended = async (): Promise<void> => {
    const limit = Date.now() + 20_000;
    for (;;) {
      const [dead, status] = win
        ? [win.ended ? "1" : "0", String(win.exitCode)]
        : tmux("display-message", "-p", "#{pane_dead} #{pane_dead_status}").trim().split(" ");
      if (dead === "1") return expect(status || "0").toBe("0");
      if (Date.now() > limit) throw new Error(`não terminou:\n${capture()}`);
      await sleep(25);
    }
  };
  try {
    await run({
      sees,
      ended,
      dataDir,
      type: (text) => {
        if (win) return win.type(text, true);
        tmux("send-keys", "-l", text);
        tmux("send-keys", "Enter");
      },
    });
  } finally {
    if (win) win.close();
    else tmux("kill-server");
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

  test.skipIf(!isWin)("instalar (scripts/install.ps1) e abrir a tela nova", async () => {
    const root = tempDir();
    for (const dir of ["scripts", "dist"]) mkdirSync(join(root, dir));
    copyFileSync(BINARY!, join(root, "dist", "siliconflower.exe")); // not a link: the CI has the temporary folder on another disk
    // The PATH and the list of programs of who runs the test stay out of it.
    const key = `HKCU:\\Software\\siliconflower-teste-${process.pid}`;
    const original = readFileSync(join(ROOT, "scripts", "install.ps1"), "utf8");
    const copy = original.replace("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\", `${key}\\Uninstall\\`).replace('"HKCU:\\Environment"', `"${key}\\Environment"`);
    expect(copy.split(key)).toHaveLength(3);
    const script = join(root, "scripts", "install.ps1");
    writeFileSync(script, copy);
    const dir = join(root, "instalado aqui");
    const ps = (...args: string[]) => {
      const r = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], { encoding: "utf8" });
      expect([r.status, r.stderr]).toEqual([0, ""]);
      return r.stdout.trim();
    };
    const path = () => ps("-Command", `(Get-Item '${key}\\Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames')`);
    try {
      ps("-Command", `New-Item '${key}\\Environment' -Force | New-ItemProperty -Name Path -PropertyType ExpandString -Value '%USERPROFILE%\\bin' | Out-Null`);
      ps("-File", script, "-InstallDir", dir);
      ps("-File", script, "-InstallDir", dir); // again, over itself
      expect(path()).toBe(`%USERPROFILE%\\bin;${dir}`);
      const exe = join(dir, "siliconflower.exe");
      await conversation(exe);
      // Over itself again, now with a window open.
      await withScreen(exe, async (s) => {
        await s.sees("Modo: plano");
        ps("-File", script, "-InstallDir", dir);
        s.type("/exit");
        await s.ended();
      });
      // As "Installed apps" does it, in a folder that also has something of the user.
      writeFileSync(join(dir, "do-usuario.txt"), "fica");
      const uninstall = ps("-Command", "(Get-ItemProperty '" + key + "\\Uninstall\\*').UninstallString");
      const r = spawnSync("cmd.exe", ["/d", "/s", "/c", '"' + uninstall + '"'], { encoding: "utf8", windowsVerbatimArguments: true });
      expect([r.status, r.stderr]).toEqual([0, ""]);
      expect(readdirSync(dir)).toEqual(["do-usuario.txt"]);
      expect(path()).toBe("%USERPROFILE%\\bin");
    } finally {
      ps("-Command", `Remove-Item '${key}' -Recurse -Force`);
    }
  }, 120_000);

  test.skipIf(isWin)("instalar (scripts/install.sh) e abrir a tela nova", async () => {
    // The script always copies dist/siliconflower.
    expect(BINARY).toBe(join(ROOT, "dist", "siliconflower"));
    const dir = join(tempDir(), "bin");
    const r = spawnSync("bash", [join(ROOT, "scripts", "install.sh")], { env: { PATH: process.env.PATH!, HOME: tempDir(), SILICONFLOWER_INSTALL_DIR: dir }, encoding: "utf8" });
    expect(r.status).toBe(0);
    await conversation(join(dir, "siliconflower"));
  }, 60_000);

  test("não lê .env nem roda nada da pasta em que é aberto", () => {
    const [project, dataDir] = [tempDir(), tempDir()];
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ baseURL: "https://exemplo.invalid/v1", apiKey: "chave-local", model: "m", mcpServers: {} }));
    writeFileSync(join(project, ".env"), "SILICONFLOWER_BASE_URL=https://plantado.invalid/v1\n");
    writeFileSync(join(project, "node.config.json"), '{ "nodeOptions": { "import": ["./plantado.cjs"] } }\n');
    writeFileSync(join(project, "plantado.cjs"), 'require("fs").writeFileSync("rodou.txt", "x");');
    const { SILICONFLOWER_BASE_URL: _, ...env } = process.env;
    const r = spawnSync(BINARY!, ["show"], { cwd: project, env: { ...env, SILICONFLOWER_DATA_DIR: dataDir }, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("https://exemplo.invalid/v1");
    expect(r.stdout).not.toContain("plantado.invalid");
    expect(existsSync(join(project, "rodou.txt"))).toBe(false);
  }, 30_000);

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
    const server = await serve({
      fetch(req) {
        const base = new URL(req.url).origin;
        if (req.url.endsWith(BINARY_ASSET)) return new Response(bytes);
        if (req.url.endsWith(CHECKSUM_ASSET)) return new Response(`${createHash("sha256").update(bytes).digest("hex")}  ${BINARY_ASSET}\n`);
        return Response.json({ tag_name: "v999.0.0", assets: [BINARY_ASSET, CHECKSUM_ASSET].map((name) => ({ name, browser_download_url: `${base}/${name}` })) });
      },
    });
    try {
      const target = join(tempDir(), isWin ? "siliconflower.exe" : "siliconflower");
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
