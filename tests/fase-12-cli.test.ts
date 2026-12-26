import { afterAll, describe, expect, test } from "vitest";
import { TS } from "./helpers/node.js";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { renderLogo } from "../src/ascii.js";
import { createStyler, divider, formatUnifiedDiff, stripAnsi } from "../src/cli/ansi.js";
import { headerColumns, renderBannerLines } from "../src/cli/index.js";
import { parsePrices } from "../src/cost.js";
import { log, logFile } from "../src/logger.js";
import { formatRunErrorJson, type RunResult } from "../src/run.js";
import { runUpgrade } from "../src/update.js";

const ROOT = join(import.meta.dirname, "..");
const ENTRY = join(ROOT, "src", "index.tsx");

const dirs: string[] = [];

function tempDir(prefix = "sf-fase12-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const VALID_CONFIG = {
  baseURL: "https://exemplo.invalid/v1",
  apiKey: "chave-local",
  model: "modelo-local",
  reasoning: "high",
  mcpServers: {},
};

function writeConfig(dataDir: string, config: Record<string, unknown> = VALID_CONFIG): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify(config));
}

/** Environment for a child CLI: only the temporary data dir and config file (no model/env shortcuts). */
function cleanEnv(dataDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      ["SILICONFLOWER_DATA_DIR", "SILICONFLOWER_MODEL", "SILICONFLOWER_BASE_URL", "SILICONFLOWER_API_KEY", "SILICONFLOWER_PROVIDER", "SILICONFLOWER_BYPASS_PERMISSIONS"].includes(key)
    ) {
      continue;
    }
    env[key] = value;
  }
  env.SILICONFLOWER_DATA_DIR = dataDir;
  env.SILICONFLOWER_NO_UPDATE_CHECK = "1";
  return env;
}

function runCli(args: string[], cwd: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...TS, ENTRY, ...args], {
      cwd,
      env,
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
    child.on("error", () => resolve({ code: 1, stdout, stderr }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parseSingleJsonLine(stdout: string): RunResult {
  const lines = stdout.trim().split("\n");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as RunResult;
}

describe("Fase 12 — B17 formatUnifiedDiff", () => {
  test("linhas de conteúdo ---/+++ dentro do hunk mantêm cor e numeração; cabeçalho só antes do primeiro @@", () => {
    const diff = [
      "--- a/regras.txt",
      "+++ b/regras.txt",
      "@@ -1,4 +1,4 @@",
      " manter",
      "--- removed rule",
      "+++ added rule",
      " end",
    ].join("\n");
    const colored = formatUnifiedDiff(diff, createStyler(true), "");
    const lines = colored.split("\n");
    const plain = lines.map((line) => stripAnsi(line));

    // File headers before the first hunk are still gray/bold headers, not diff content.
    expect(plain[0]).toBe("--- a/regras.txt");
    expect(plain[1]).toBe("+++ b/regras.txt");
    expect(lines[0]).not.toContain("\x1b[31m");
    expect(lines[1]).not.toContain("\x1b[32m");

    // A removed line starting with `--` and an added line starting with `++` stay in the hunk.
    expect(plain[4]).toMatch(/^\s*2\s+│ --- removed rule$/);
    expect(plain[5]).toMatch(/^\s+2 │ \+\+\+ added rule$/);
    expect(plain[6]).toMatch(/^\s*3\s+3 │  end$/);
    expect(lines[4]).toContain("\x1b[31m");
    expect(lines[5]).toContain("\x1b[32m");
    expect(lines[6]).toContain("\x1b[90m");
  });

  test("continua colorindo e numerando um diff comum", () => {
    const diff = ["--- a/f.txt", "+++ b/f.txt", "@@ -1,2 +1,2 @@", " um", "-dois", "+tres"].join("\n");
    const plain = stripAnsi(formatUnifiedDiff(diff, createStyler(false), ""));
    const lines = plain.split("\n");
    expect(lines[4]).toMatch(/^\s*2\s+│ -dois$/);
    expect(lines[5]).toMatch(/^\s+2 │ \+tres$/);
  });
});

describe("Fase 12 — B18 mcp --model", () => {
  test("mcp --model X aceita config sem model e sobe o servidor", async () => {
    const dataDir = tempDir("sf-fase12-data-");
    const project = tempDir("sf-fase12-proj-");
    // Config valid except for the model, which comes only from the command line.
    writeConfig(dataDir, {
      baseURL: "https://exemplo.invalid/v1",
      apiKey: "chave-local",
      reasoning: "high",
      mcpServers: {},
    });
    const env = cleanEnv(dataDir);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [...TS, ENTRY, "mcp", "--model", "modelo-cli"],
      cwd: project,
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "fase12", version: "1" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["ask", "list_conversations", "read_conversation"]);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe("Fase 12 — B19 run --json em erro de pré-voo", () => {
  test("config ausente emite {ok:false,error} em stdout e erro em stderr", async () => {
    const dataDir = tempDir("sf-fase12-data-");
    const project = tempDir("sf-fase12-proj-");
    const res = await runCli(["run", "--json", "-q", "oi"], project, cleanEnv(dataDir));
    expect(res.code).toBe(1);
    const json = parseSingleJsonLine(res.stdout);
    expect(json.ok).toBe(false);
    expect(json.error).toContain("Falta configurar");
    expect(json).toMatchObject({ cancelled: false, text: "", conversationId: null, tools: [], stopped: null });
    expect(res.stderr).toContain("Erro:");
  }, 30_000);

  test("config inválida (JSON quebrado) emite {ok:false,error} em stdout", async () => {
    const dataDir = tempDir("sf-fase12-data-");
    const project = tempDir("sf-fase12-proj-");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), "{ isto não é JSON");
    const res = await runCli(["run", "--json", "-q", "oi"], project, cleanEnv(dataDir));
    expect(res.code).toBe(1);
    const json = parseSingleJsonLine(res.stdout);
    expect(json.ok).toBe(false);
    expect(json.error).toContain("JSON válido");
    expect(res.stderr).toContain("Erro:");
  }, 30_000);

  test("config existente mas incompleta (sem apiKey) emite {ok:false,error} em stdout", async () => {
    const dataDir = tempDir("sf-fase12-data-");
    const project = tempDir("sf-fase12-proj-");
    writeConfig(dataDir, { baseURL: "https://exemplo.invalid/v1", mcpServers: {} });
    const res = await runCli(["run", "--json", "-q", "oi"], project, cleanEnv(dataDir));
    expect(res.code).toBe(1);
    const json = parseSingleJsonLine(res.stdout);
    expect(json.ok).toBe(false);
    expect(json.error).toContain("Falta configurar");
    expect(res.stderr).toContain("Erro:");
  }, 30_000);

  test("--max-steps inválido emite {ok:false,error} em stdout", async () => {
    const dataDir = tempDir("sf-fase12-data-");
    const project = tempDir("sf-fase12-proj-");
    writeConfig(dataDir);
    const res = await runCli(["run", "--json", "-q", "--max-steps", "abc", "oi"], project, cleanEnv(dataDir));
    expect(res.code).toBe(1);
    const json = parseSingleJsonLine(res.stdout);
    expect(json.ok).toBe(false);
    expect(json.error).toContain("--max-steps inválido");
    expect(res.stderr).toContain("Erro:");
  }, 30_000);

  test("anexo inexistente emite {ok:false,error} em stdout", async () => {
    const dataDir = tempDir("sf-fase12-data-");
    const project = tempDir("sf-fase12-proj-");
    writeConfig(dataDir);
    const missing = join(project, "nao-existe.png");
    const res = await runCli(["run", "--json", "-q", "oi", "--attach", missing], project, cleanEnv(dataDir));
    expect(res.code).toBe(1);
    const json = parseSingleJsonLine(res.stdout);
    expect(json.ok).toBe(false);
    expect(json.error).toContain("não consegui ler o anexo");
    expect(json.error).toContain(missing);
    expect(res.stderr).toContain("Erro:");
  }, 30_000);

  test("formatRunErrorJson tem o mesmo formato do RunResult", () => {
    const json = JSON.parse(formatRunErrorJson(new Error("falhou antes do turno"))) as RunResult;
    expect(json).toEqual({
      ok: false,
      cancelled: false,
      text: "",
      error: "falhou antes do turno",
      conversationId: null,
      tools: [],
      tokens: 0,
      turnTokens: 0,
      turnCost: 0,
      cachedTokens: 0,
      stopped: null,
    });
    expect(formatRunErrorJson("texto puro").trim()).toContain('"error":"texto puro"');
  });
});

describe("Fase 12 — B20 comando desconhecido", () => {
  test("rejeita com erro e saída diferente de zero em vez de cair no help/ação padrão", async () => {
    const dataDir = tempDir("sf-fase12-data-");
    const project = tempDir("sf-fase12-proj-");
    const res = await runCli(["bogus-command"], project, cleanEnv(dataDir));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("comando desconhecido");
    expect(res.stderr).toContain("bogus-command");
    expect(res.stdout).not.toContain("Usage:");
  }, 30_000);
});

describe("Fase 12 — B21 upgrade e signal", () => {
  test("runUpgrade repassa opts.signal para a consulta da release", async () => {
    const controller = new AbortController();
    let calls = 0;
    let abortedWithSignal = false;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls++;
      const signal = init?.signal;
      controller.abort();
      abortedWithSignal = Boolean(signal?.aborted);
      throw new DOMException("The operation was aborted.", "AbortError");
    }) as typeof fetch;
    const result = await runUpgrade({
      fetchImpl,
      apiUrl: "https://example.invalid/releases/latest",
      currentVersion: "0.19.0",
      signal: controller.signal,
    });
    expect(calls).toBe(1);
    expect(abortedWithSignal).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.messages.join("\n")).toContain("não respondeu a tempo");
  });
});

describe("Fase 12 — B22 rotação do logger", () => {
  test("linhas gravadas durante a rotação não são perdidas", async () => {
    const file = logFile();
    const original = await readFile(file, "utf8").catch(() => null);
    await mkdir(dirname(file), { recursive: true });
    const PREFILL_LINES = 100_000;
    // 2,5 MB guardados, em linhas de pouco mais de 120 bytes.
    const tailStart = PREFILL_LINES - 20_000;
    const prefill = Array.from({ length: PREFILL_LINES }, (_, i) => `[2020-01-01 00:00:00.000] INFO  prefill-${String(i).padStart(6, "0")} ${"x".repeat(80)}`).join("\n") + "\n";
    try {
      await writeFile(file, prefill, "utf8");
      const total = 80;
      const pending: Promise<void>[] = [log("info", "concorrente-0")];
      for (let i = 1; i < total; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        pending.push(log("info", `concorrente-${i}`));
      }
      await Promise.all(pending);
      const text = await readFile(file, "utf8");
      for (let i = 0; i < total; i++) expect(text).toContain(`concorrente-${i}`);
      const lines = text.split("\n").filter(Boolean);
      const kept = lines.flatMap((line) => /prefill-(\d+)/.exec(line)?.[1] ?? []).map(Number);
      expect(kept[0]).toBeLessThanOrEqual(tailStart);
      expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => PREFILL_LINES - kept.length + i));
      expect(lines.length).toBe(kept.length + total);
      expect(lines[0]).toStartWith("[2020-01-01");
      expect(Buffer.byteLength(text)).toBeLessThan(3 * 1024 * 1024);
    } finally {
      if (original === null) await rm(file, { force: true });
      else await writeFile(file, original, "utf8");
    }
  }, 30_000);
});

describe("Fase 12 — B23 parsePrices", () => {
  test("exige número finito e não negativo; rejeita true, [5], string, NaN e Infinity", () => {
    const parsed = parsePrices({
      booleano: { input: true, output: false },
      array: { input: [5] },
      string: { input: "5" },
      nan: { input: Number.NaN },
      infinito: { input: Infinity },
      negativo: { input: -1 },
      zero: { input: 0 },
      valido: { input: 0.27, output: 1.1, cacheHit: 0.07, currency: "usd" },
    });
    expect(parsed).toEqual({
      zero: { input: 0 },
      valido: { input: 0.27, output: 1.1, cacheHit: 0.07, currency: "USD" },
    });
    expect(parsePrices({ a: { input: true } })).toBeUndefined();
    expect(parsePrices({ a: { input: [5] } })).toBeUndefined();
    expect(parsePrices({ a: { output: "10" } })).toBeUndefined();
  });
});

describe("Fase 12 — B26 largura do banner", () => {
  test("headerColumns normaliza 0/NaN/undefined para 80, como cols() e o redraw", () => {
    for (const bad of [undefined, 0, Number.NaN]) expect(headerColumns(bad)).toBe(80);
    expect(headerColumns(120)).toBe(120);
    expect(headerColumns(30)).toBe(30);
    for (const negative of [-5, -1, Number.NEGATIVE_INFINITY]) expect(headerColumns(negative)).toBe(1);
  });

  test("renderBannerLines usa a largura normalizada no logo e no divisor", () => {
    const plain = createStyler(false);
    for (const bad of [undefined, 0, Number.NaN]) {
      const lines = renderBannerLines(bad, plain);
      expect(lines.slice(0, -1)).toEqual(renderLogo(80).art.split("\n"));
      expect(lines.at(-1)).toBe(divider(80, plain));
      // The old `??` logic rendered the compact logo and a 1-column divider for columns=0.
      expect(lines.slice(0, -1)).not.toEqual(["SILICONFLOWER"]);
      expect(lines.at(-1)).toBe("─".repeat(80));
    }
    const narrow = renderBannerLines(30, plain);
    expect(narrow.slice(0, -1)).toEqual(renderLogo(30).art.split("\n"));
    expect(narrow.at(-1)).toBe(divider(30, plain));
    expect(narrow.at(-1)).toBe("─".repeat(30));
  });
});
