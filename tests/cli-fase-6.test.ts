import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAgents, mergePermissionRules, parseAgent, userAgentsDir } from "../src/agents.js";
import { createStyler, extractDiffFromToolResult, formatUnifiedDiff, stripAnsi } from "../src/cli/ansi.js";
import { handleSlashCommand, SLASH_COMMANDS } from "../src/cli/commands.js";
import { tailLines } from "../src/cli/index.js";
import { getCompletion, rankCommands, rankFiles } from "../src/services/completion.js";
import { listWorkspaceFiles } from "../src/services/file-list.js";
import { getGlobalDataDir } from "../src/fs-util.js";
import { runShell } from "../src/shell.js";
import { AgentSession } from "../src/session.js";
import { runBuiltin } from "../src/tools.js";
import type { ChatOptions } from "../src/llm.js";
import type { AppConfig, StreamEvent, ToolResult } from "../src/types.js";
import { isWin } from "./helpers/processes.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-fase6-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const BASE: AppConfig = {
  baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  apiKey: "k",
  model: "modelo-base",
  reasoning: "high",
  mode: "programação",
  mcpServers: {},
};

describe("Fase 6 — agentes customizados", () => {
  test("parseAgent lê frontmatter (model, reasoning, mode, permissões, MCP) e o prompt", () => {
    const agent = parseAgent(
      [
        "---",
        "name: revisor",
        "description: Revisão rigorosa",
        "model: Qwen/Qwen3-Max",
        "reasoning: low",
        "mode: plano",
        "permissions-allow: read_file, grep_content",
        "permissions-deny: write_*, edit_file",
        "mcp: anvil, docs",
        "---",
        "",
        "Você revisa código com rigor.",
      ].join("\n"),
      "/tmp/revisor.md",
      "revisor",
      "project"
    );
    expect(agent.name).toBe("revisor");
    expect(agent.description).toBe("Revisão rigorosa");
    expect(agent.model).toBe("Qwen/Qwen3-Max");
    expect(agent.reasoning).toBe("low");
    expect(agent.mode).toBe("plano");
    expect(agent.permissions).toEqual({ allow: ["read_file", "grep_content"], deny: ["write_*", "edit_file"] });
    expect(agent.mcp).toEqual(["anvil", "docs"]);
    expect(agent.prompt).toBe("Você revisa código com rigor.");
  });

  test("mergePermissionRules coloca as regras do agente na frente das da config", () => {
    const merged = mergePermissionRules(
      { allow: ["read_file"], deny: ["execute_command"] },
      { allow: ["write_file"], ask: ["execute_command"] }
    );
    expect(merged).toEqual({
      deny: ["execute_command"],
      allow: ["write_file", "read_file"],
      ask: ["execute_command"],
    });
    expect(mergePermissionRules({ allow: ["read_file"] }, undefined)).toEqual({ allow: ["read_file"] });
  });

  test("loadAgents lê ~/.siliconflower/agents e .siliconflower/agents (projeto sobrescreve)", async () => {
    const dir = tempDir();
    const name = `agente-${Date.now().toString(36)}`;
    mkdirSync(userAgentsDir(), { recursive: true });
    const userFile = join(userAgentsDir(), `${name}.md`);
    writeFileSync(userFile, `---\nname: ${name}\n---\nPrompt do usuário\n`);
    const projectDir = join(dir, ".siliconflower", "agents");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, `${name}.md`), `---\nname: ${name}\ndescription: Do projeto\n---\nPrompt do projeto\n`);
    const agents = await loadAgents(dir);
    const found = agents.find((a) => a.name === name);
    expect(found?.scope).toBe("project");
    expect(found?.prompt).toBe("Prompt do projeto");
    rmSync(userFile, { force: true });
  });

  test("setAgent aplica modelo, raciocínio, modo, prompt e permissões; /agent off restaura", async () => {
    const dir = tempDir();
    const agentsDir = join(dir, ".siliconflower", "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, "revisor.md"),
      [
        "---",
        "name: revisor",
        "description: Revisão de código",
        "model: Qwen/Qwen3-Max",
        "reasoning: low",
        "permissions-deny: write_file",
        "---",
        "Você é um revisor rigoroso.",
      ].join("\n")
    );

    let lastSystem = "";
    const state: { last?: ToolResult } = {};
    const stream = async function* (opts: ChatOptions): AsyncGenerator<StreamEvent> {
      lastSystem = opts.config.system ?? "";
      const res = await opts.executeTool("write_file", { path: join(dir, "x.txt"), content: "oi" });
      state.last = res;
      yield { type: "done", content: res.result, reasoning: "", messages: [{ role: "assistant", content: res.result }] };
    };
    const session = new AgentSession(BASE, {}, { cwd: dir, stream });

    const activated = await session.setAgent("revisor");
    expect(activated.ok).toBe(true);
    expect(session.getState().agent).toBe("revisor");
    expect(session.getState().model).toBe("Qwen/Qwen3-Max");
    expect(session.getState().reasoning).toBe("low");

    await session.send("revise");
    expect(lastSystem).toContain("# Agente: revisor — Revisão de código");
    expect(lastSystem).toContain("Você é um revisor rigoroso.");
    expect(state.last?.isError).toBe(true);
    expect(state.last?.result).toContain("PERMISSÃO NEGADA");

    const restored = await session.setAgent("off");
    expect(restored.ok).toBe(true);
    expect(session.getState().agent).toBeNull();
    expect(session.getState().model).toBe("modelo-base");
    expect(session.getState().reasoning).toBe("high");

    await session.send("normal");
    expect(lastSystem).not.toContain("# Agente: revisor");
    expect(state.last?.isError).toBe(false);
  });

  test("/agent lista, ativa e informa agente inexistente", async () => {
    const dir = tempDir();
    const agentsDir = join(dir, ".siliconflower", "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "planejador.md"), "---\nname: planejador\nmode: plano\n---\nPlaneje antes de agir.\n");

    const session = new AgentSession(BASE, {}, { cwd: dir, stream: async function* () {} as any });
    const chunks: string[] = [];
    const ctx = {
      session,
      write: (t: string) => void chunks.push(t),
      clearScreen: () => {},
      styler: createStyler(false),
    };

    expect(await handleSlashCommand("/agent", ctx)).toBe("handled");
    expect(chunks.join("")).toContain("planejador");
    expect(chunks.join("")).toContain("Nenhum agente ativo");

    chunks.length = 0;
    expect(await handleSlashCommand("/agent planejador", ctx)).toBe("handled");
    expect(chunks.join("")).toContain('Agente "planejador" ativado');
    expect(session.getState().mode).toBe("plano");

    chunks.length = 0;
    expect(await handleSlashCommand("/agent ninguem", ctx)).toBe("handled");
    expect(chunks.join("")).toContain("não encontrado");
    expect(getGlobalDataDir()).toBeTruthy();
  });
});

describe("Fase 6 — autocomplete de @arquivo e /comando", () => {
  test("rankFiles prioriza prefixo e basename", () => {
    const files = ["src/cli/index.ts", "src/cli/markdown.ts", "docs/index.md", "src/index.ts"];
    expect(rankFiles(files, "src/cl")[0]).toBe("src/cli/index.ts");
    expect(rankFiles(files, "mark")[0]).toBe("src/cli/markdown.ts");
    expect(rankFiles(files, "INDEX")).toContain("docs/index.md");
    expect(rankFiles(files, "index.ts")[0]).toBe("src/index.ts");
    expect(rankFiles(files, "")).toContain("src/index.ts");
  });

  test("rankCommands e getCompletion completam /comando e @arquivo no token certo", () => {
    expect(rankCommands(SLASH_COMMANDS, "ag")[0]?.name).toBe("/agent");
    // Prefix matches come before substring matches (e.g. "p" -> /permissions before /help).
    expect(rankCommands(SLASH_COMMANDS, "p")[0]?.name).toBe("/permissions");
    expect(rankCommands(SLASH_COMMANDS, "c")[0]?.name).toBe("/compact");
    expect(SLASH_COMMANDS.some((c) => c.name === "/help")).toBe(true);

    const files = ["src/cli/prompt.ts", "src/cli/index.ts", "docs/GUIA.md"];
    const cmd = getCompletion("/ag", 3, { commands: SLASH_COMMANDS, files });
    expect(cmd?.kind).toBe("command");
    expect(cmd?.items[0]?.insert).toBe("/agent ");

    const text = "olhe @prom";
    const file = getCompletion(text, text.length, { commands: SLASH_COMMANDS, files });
    expect(file?.kind).toBe("file");
    expect(file?.items[0]?.insert).toBe("@src/cli/prompt.ts ");
    expect(file?.from).toBe(5);

    // Cursor no meio preserva o resto do texto ao aceitar: from/to cobrem só o token.
    const mid = "olhe @pro mais";
    const midRes = getCompletion(mid, 9, { commands: SLASH_COMMANDS, files });
    expect(midRes?.from).toBe(5);
    expect(midRes?.to).toBe(9);
    expect(getCompletion("sem arroba", 10, { commands: SLASH_COMMANDS, files })).toBeUndefined();
  });

  test("listWorkspaceFiles devolve caminhos relativos e respeita .gitignore/hidden", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(dir, ".oculto"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, "node_modules", "pkg", "x.js"), "x");
    writeFileSync(join(dir, ".oculto", "y.ts"), "y");
    const files = await listWorkspaceFiles(dir);
    expect(files).toContain("src/a.ts");
    expect(files).not.toContain("node_modules/pkg/x.js");
    expect(files.some((f) => f.startsWith(".oculto"))).toBe(false);
  });
});

describe("Fase 6 — streaming de saída e progresso", () => {
  test("runShell entrega chunks em tempo real via onOutput", async () => {
    const chunks: string[] = [];
    const res = await runShell(isWin ? "echo linha1; echo linha2" : "printf 'linha1\\nlinha2\\n'", {
      onOutput: (_stream, chunk) => chunks.push(chunk),
    });
    expect(res.exitCode).toBe(0);
    expect(chunks.join("")).toContain("linha1");
    expect(res.stdout).toContain("linha2");
  });

  test("execute_command emite tool_output para a interface", async () => {
    const dir = tempDir();
    const events: StreamEvent[] = [];
    const stream = async function* (opts: ChatOptions): AsyncGenerator<StreamEvent> {
      const res = await opts.executeTool("execute_command", { command: "echo streaming-vivo" });
      yield { type: "done", content: res.result, reasoning: "", messages: [{ role: "assistant", content: res.result }] };
    };
    const session = new AgentSession(BASE, {}, { cwd: dir, stream });
    session.onStreamEvent((ev) => events.push(ev));
    await session.send("rode");
    const outputs = events.filter((e) => e.type === "tool_output") as { type: "tool_output"; name: string; text: string }[];
    expect(outputs.length).toBeGreaterThan(0);
    expect(outputs.some((e) => e.name === "execute_command" && e.text.includes("streaming-vivo"))).toBe(true);
  });

  test("tailLines mantém as últimas linhas e corta pela largura", () => {
    expect(tailLines("um\ndois\ntres\nquatro\n", 2, 80)).toEqual(["tres", "quatro"]);
    expect(tailLines("x".repeat(50), 3, 10)).toEqual(["xxxxxxxxx…"]);
    expect(tailLines("\n", 3, 10)).toEqual([]);
  });
});

describe("Fase 6 — diff colorido aprimorado", () => {
  test("write_file em sobrescrita anexa diff; CLI extrai e colore com numeração", async () => {
    const dir = tempDir();
    const file = join(dir, "nota.txt");
    const first = await runBuiltin("write_file", { path: file, content: "um\ndois\n" }, { cwd: dir });
    expect(first.result).not.toContain("Diff:");
    const second = await runBuiltin("write_file", { path: file, content: "um\ntres\n" }, { cwd: dir });
    expect(second.isError).toBe(false);
    expect(second.result).toContain("Diff:");
    expect(second.result).toContain("-dois");
    expect(second.result).toContain("+tres");

    const diff = extractDiffFromToolResult(second.result)!;
    const colored = formatUnifiedDiff(diff, createStyler(true));
    expect(colored).toContain("\x1b[31m");
    expect(colored).toContain("\x1b[32m");
    const plain = stripAnsi(colored);
    expect(plain).toContain("│ -dois");
    expect(plain).toContain("│ +tres");
    expect(plain).toMatch(/\d+\s+\d+ │ /);

    const clipped = stripAnsi(formatUnifiedDiff(diff, createStyler(false), "", 3));
    expect(clipped).toContain("omitidas");
  });
});
