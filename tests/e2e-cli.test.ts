import { afterAll, afterEach, describe, expect, test } from "vitest";
import { TS } from "./helpers/node.js";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startFakeProvider, type FakeProvider, type FakeScript } from "./helpers/fake-provider.js";
import { flat } from "./helpers/wire.js";
import { PTY_AVAILABLE, ptyTestName, startPty, type PtyProcess } from "./helpers/pty.js";
import { isWin, processIds } from "./helpers/processes.js";

const ROOT = join(import.meta.dirname, "..");
const ENTRY = join(ROOT, "src", "index.tsx");

const dirs: string[] = [];
const providers: FakeProvider[] = [];
const ptys: PtyProcess[] = [];

function tempDir(prefix = "sf-e2e-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

afterEach(async () => {
  for (const pty of ptys.splice(0)) await pty.close();
  for (const provider of providers.splice(0)) await provider.close();
});

function writeConfig(dataDir: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(dataDir, { recursive: true });
  const config = {
    baseURL: "https://exemplo.invalid/v1",
    apiKey: "chave-local",
    model: "modelo-local",
    reasoning: "high",
    mcpServers: {},
    ...extra,
  };
  writeFileSync(join(dataDir, "config.json"), JSON.stringify(config));
}

function cliEnv(dataDir: string, baseURL: string): Record<string, string> {
  return {
    SILICONFLOWER_DATA_DIR: dataDir,
    SILICONFLOWER_BASE_URL: baseURL,
    SILICONFLOWER_API_KEY: "chave-local",
    SILICONFLOWER_MODEL: "fake-model",
    // The passive update check must never reach the network in tests.
    SILICONFLOWER_NO_UPDATE_CHECK: "1",
  };
}

describe("run no terminal", () => {
  test.skipIf(!PTY_AVAILABLE)(ptyTestName("Ctrl+C na pergunta do .mcp.json cancela, em vez de valer como não"), async () => {
    const [cwd, dataDir] = [tempDir(), tempDir()];
    writeConfig(dataDir);
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { x: { command: "true" } } }));
    const fake = await provider([{ kind: "text", text: "não devia" }]);
    const pty = startPty({ command: [process.execPath, ...TS, ENTRY, "run", "oi"], cwd, env: cliEnv(dataDir, fake.baseURL) });
    ptys.push(pty);
    await pty.waitFor(/Confiar e conectar/);
    pty.send("\x03");
    expect(await pty.waitExit()).toBe(130);
    expect(fake.requests).toHaveLength(0);
  }, 30_000);
});

async function provider(scripts: FakeScript[] = []): Promise<FakeProvider> {
  const server = await startFakeProvider(scripts);
  providers.push(server);
  return server;
}

function spawnCli(dataDir: string, baseURL: string, cwd: string): PtyProcess {
  const p = startPty({
    command: [process.execPath, ...TS, ENTRY],
    cwd,
    env: cliEnv(dataDir, baseURL),
  });
  ptys.push(p);
  return p;
}

async function waitUntil(check: () => boolean, timeoutMs = 8000, label = "condição"): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timeout esperando ${label}`);
}

const promptCount = (pty: PtyProcess): number => pty.text().split("digite para a LLM").length - 1;

async function waitNewPrompt(pty: PtyProcess, previous: number): Promise<void> {
  await waitUntil(() => promptCount(pty) > previous, 10_000, "novo prompt");
}

async function exitPty(pty: PtyProcess): Promise<void> {
  pty.send("/exit\r");
  const code = await pty.waitExit(10_000);
  expect(code).toBe(0);
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} falhou: ${result.stderr}`);
}

function runCli(args: string[], cwd: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...TS, ENTRY, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (data: Buffer) => {
      stdout += data.toString("utf8");
    });
    child.stderr?.on("data", (data: Buffer) => {
      stderr += data.toString("utf8");
    });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("Fase 7 — CLI real em PTY", () => {
  const ptyTest = test.skipIf(!PTY_AVAILABLE);

  ptyTest(ptyTestName("boot: banner, prompt, barra de status e /exit"), async () => {
    const dataDir = tempDir("sf-e2e-data-");
    const project = tempDir("sf-e2e-proj-");
    const fake = await provider();
    writeConfig(dataDir);
    const pty = spawnCli(dataDir, fake.baseURL, project);

    const text = await pty.waitFor(/Model:/, 20_000);
    expect(text).toMatch(/█|SILICONFLOWER/);
    expect(text).toContain("Reasoning:");
    expect(text).toContain("Mode: PROG");
    expect(text).toContain("Tools:");
    await exitPty(pty);
  }, 40_000);

  ptyTest(ptyTestName("turno com streaming, cartão de ferramenta, saída ao vivo e permissão [S]"), async () => {
    const dataDir = tempDir("sf-e2e-data-");
    const project = tempDir("sf-e2e-proj-");
    const fake = await provider([
      { kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: "echo vivo-e2e-permissao" } }] },
      { kind: "text", text: "Tudo **certo** no teste e2e.", chunks: 4, chunkDelayMs: 30 },
    ]);
    writeConfig(dataDir, { permissions: { ask: ["command:echo vivo-e2e-permissao"] } });
    const pty = spawnCli(dataDir, fake.baseURL, project);
    await pty.waitFor(/Model:/, 20_000);
    const initialPrompt = promptCount(pty);

    pty.send("rode o comando\r");
    await pty.waitFor(/Permitir a execução de execute_command\?/, 15_000);
    const prompt = await pty.waitFor(/\[S\]im/, 10_000);
    expect(prompt).toContain("[N]ão");
    expect(prompt).toContain("[E]sta sessão");
    expect(prompt).toContain("[P]rojeto");

    pty.send("S\r");
    const output = await pty.waitFor(/Tudo certo no teste e2e\./, 15_000);
    expect(output).toContain("🔨 execute_command");
    expect(output).toContain("│ vivo-e2e-permissao");
    expect(fake.requests.length).toBe(2);
    expect(flat(fake.requests[1]!.json).some((m) => m.role === "tool")).toBe(true);
    await waitNewPrompt(pty, initialPrompt);
    await exitPty(pty);
  }, 45_000);

  ptyTest(ptyTestName("Esc cancela o turno em andamento sem sair da CLI"), async () => {
    const dataDir = tempDir("sf-e2e-data-");
    const project = tempDir("sf-e2e-proj-");
    const fake = await provider([{ kind: "text", text: "parcial\ndepois\n", pieces: ["parcial\n", "depois\n"], chunkDelayMs: 2000 }]);
    writeConfig(dataDir);
    const pty = spawnCli(dataDir, fake.baseURL, project);
    await pty.waitFor(/Model:/, 20_000);

    pty.send("responda devagar\r");
    await pty.waitFor(/parcial/, 15_000);
    const promptsBefore = pty.text().split("digite para a LLM").length - 1;
    pty.send("\x1b");
    await pty.waitFor(/cancelando/, 10_000);

    // The CLI is still at the prompt: wait for another prompt draw and exit normally.
    await waitUntil(() => pty.text().split("digite para a LLM").length - 1 > promptsBefore, 10_000, "prompt depois do cancelamento");
    await exitPty(pty);
  }, 45_000);

  ptyTest(ptyTestName("autocomplete: /comando e @arquivo com Tab, setas e Esc"), async () => {
    const dataDir = tempDir("sf-e2e-data-");
    const project = tempDir("sf-e2e-proj-");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src", "cli.ts"), "export const cli = 1;\n");
    writeFileSync(join(project, "docs.md"), "# doc\n");
    const fake = await provider();
    writeConfig(dataDir);
    const pty = spawnCli(dataDir, fake.baseURL, project);
    await pty.waitFor(/Model:/, 20_000);
    await new Promise((resolve) => setTimeout(resolve, 400)); // file index refresh

    pty.send("/mod");
    await pty.waitFor(/troca o modo/, 10_000);
    pty.send("\t");
    await pty.waitFor(/\/mode /, 10_000);

    pty.send("\x03");
    pty.send("@cli");
    await pty.waitFor(/src\/cli\.ts/, 10_000);
    pty.send("\t");
    const accepted = await pty.waitFor(/@src\/cli\.ts/, 10_000);
    expect(accepted).toContain("@src/cli.ts");

    pty.send("\x03");
    pty.send("/mo");
    await pty.waitFor(/troca o modo/, 10_000);
    pty.send("\x1b"); // Esc closes the suggestion popup
    pty.send("\x03"); // clears the line without leaving
    await exitPty(pty);
  }, 45_000);

  ptyTest(ptyTestName("/mode, /diff e /undo depois de uma edição de arquivo"), async () => {
    const dataDir = tempDir("sf-e2e-data-");
    const project = tempDir("sf-e2e-proj-");
    writeFileSync(join(project, "a.txt"), "antigo\n");
    git(project, "init", "-q");
    git(project, "config", "user.email", "teste@exemplo.invalid");
    git(project, "config", "user.name", "Teste");
    git(project, "add", "a.txt");
    git(project, "commit", "-q", "-m", "inicial");

    const fake = await provider([
      { kind: "tool_calls", calls: [{ name: "edit_file", arguments: { path: "a.txt", oldText: "antigo", newText: "novo" } }] },
      { kind: "text", text: "arquivo editado" },
    ]);
    writeConfig(dataDir);
    const pty = spawnCli(dataDir, fake.baseURL, project);
    await pty.waitFor(/Model:/, 20_000);
    let prompts = promptCount(pty);

    pty.send("mude a.txt\r");
    await pty.waitFor(/arquivo editado/, 15_000);
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("novo\n");
    await waitNewPrompt(pty, prompts);
    prompts = promptCount(pty);

    pty.send("/diff\r");
    await pty.waitFor(/\+novo/, 10_000);
    await waitNewPrompt(pty, prompts);
    prompts = promptCount(pty);

    pty.send("/undo\r");
    await pty.waitFor(/desfeito/, 10_000);
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("antigo\n");
    await waitNewPrompt(pty, prompts);
    prompts = promptCount(pty);

    pty.send("/mode plano\r");
    await pty.waitFor(/Modo atual: plano/, 10_000);
    await waitNewPrompt(pty, prompts);
    await exitPty(pty);
  }, 60_000);
});

describe("Fase 7 — fluxos sem TTY", () => {
  test("run avisa o modelo e o usuário da tarefa em background que acaba com a resposta", async () => {
    const dataDir = tempDir();
    const project = tempDir();
    writeConfig(dataDir);
    const fake = await provider([
      { kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: "sleep 47", runInBackground: true } }] },
      { kind: "text", text: "deixei rodando" },
    ]);
    const res = await runCli(["run", "--json", "oi"], project, cliEnv(dataDir, fake.baseURL));
    expect(JSON.parse(res.stdout).ok).toBe(true);
    expect(JSON.stringify(fake.requests[1]!.messages)).toContain("encerrada quando você der a resposta final");
    expect(res.stderr).toContain("foi encerrada: Comando: sleep 47");
    if (isWin) expect(processIds(/sleep 47\b/)).toEqual([]);
    else expect(spawnSync("pgrep", ["-fx", "sleep 47"]).status).toBe(1);
  }, 30_000);

  test("siliconflower run --json -q devolve uma linha de JSON válida contra o provedor falso", async () => {
    const dataDir = tempDir("sf-e2e-data-");
    const project = tempDir("sf-e2e-proj-");
    const fake = await provider([{ kind: "text", text: "resposta json" }]);
    writeConfig(dataDir);
    const res = await runCli(["run", "--json", "-q", "oi"], project, cliEnv(dataDir, fake.baseURL));
    expect(res.code).toBe(0);
    const lines = res.stdout.trim().split("\n");
    expect(lines.length).toBe(1);
    const json = JSON.parse(lines[0]!) as { ok: boolean; text: string; error: string | null };
    expect(json.ok).toBe(true);
    expect(json.text).toBe("resposta json");
    expect(json.error).toBeNull();
    expect(fake.requests.length).toBe(1);
    expect(fake.requests[0]!.stream).toBe(true);
    expect(JSON.stringify(fake.requests[0]!.messages)).toContain("oi");
  }, 30_000);

  test("siliconflower mcp responde initialize e tools/list pelo stdio", async () => {
    const dataDir = tempDir("sf-e2e-data-");
    const project = tempDir("sf-e2e-proj-");
    const fake = await provider();
    writeConfig(dataDir);
    const env = { ...process.env, ...cliEnv(dataDir, fake.baseURL) };
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [...TS, ENTRY, "mcp"],
      cwd: project,
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
      stderr: "pipe",
    });
    const client = new Client({ name: "e2e", version: "1" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["ask", "list_conversations", "read_conversation"]);
    } finally {
      await client.close();
    }
  }, 30_000);
});
