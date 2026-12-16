import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProvider, type FakeProvider } from "./helpers/fake-provider.js";
import { configForAgent, isSubagentToolAllowed, subagentPolicy, subagentTools, sendSubagentMessage, SubagentRegistry } from "../src/services/subagent.js";
import { BackgroundTasks } from "../src/services/background-tasks.js";
import { AgentSession } from "../src/session.js";
import { handleSlashCommand } from "../src/cli/commands.js";
import { createStyler } from "../src/cli/ansi.js";
import { runBuiltin } from "../src/tools.js";
import type { McpManager } from "../src/mcp.js";
import type { AppConfig, McpTool, StreamEvent } from "../src/types.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-fase8-agente-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeAgent(dir: string, name: string, content: string): void {
  mkdirSync(join(dir, ".siliconflower", "agents"), { recursive: true });
  writeFileSync(join(dir, ".siliconflower", "agents", `${name}.md`), content, "utf8");
}

const REVISOR = `---
name: revisor
description: Revisa código
model: modelo-do-agente
reasoning: low
mode: programação
permissions-deny: execute_command
mcp: permitido
---
Você é o revisor: analise o código com atenção.`;

let provider: FakeProvider;
beforeAll(async () => {
  provider = await startFakeProvider();
});
afterAll(async () => {
  await provider.close();
});

function config(): AppConfig {
  return { baseURL: provider.baseURL, apiKey: "k", model: "modelo-base", reasoning: "none", mcpServers: {} };
}

describe("Fase 8 — agentes customizados como subagentes", () => {
  test("run_task com agent aplica prompt, modelo e raciocínio do agente", async () => {
    const cwd = tempDir();
    writeAgent(cwd, "revisor", REVISOR);
    provider.requests.length = 0;
    provider.enqueue({ kind: "text", text: "revisado" });

    const res = await runBuiltin(
      "run_task",
      { description: "revisar diff", prompt: "revise src/a.ts", agent: "revisor" },
      { config: config(), cwd, subagents: new SubagentRegistry(), backgroundTasks: new BackgroundTasks() }
    );
    expect(res.isError).toBe(false);
    expect(res.result).toBe("revisado");

    const request = provider.requests[0]!;
    expect(request.model).toBe("modelo-do-agente");
    const system = request.messages[0] as { role: string; content: string };
    expect(system.role).toBe("system");
    expect(system.content).toContain("Você é o revisor: analise o código com atenção.");
    expect(system.content).toContain("Tarefa: revisar diff");
    expect(JSON.stringify(request.messages)).toContain("revise src/a.ts");
  });

  test("erros claros para agente desconhecido, nome inválido e role+agent", async () => {
    const cwd = tempDir();
    writeAgent(cwd, "revisor", REVISOR);
    const ctx = { config: config(), cwd, subagents: new SubagentRegistry(), backgroundTasks: new BackgroundTasks() };

    const unknown = await runBuiltin("run_task", { description: "d", prompt: "p", agent: "outro" }, ctx);
    expect(unknown.isError).toBe(true);
    expect(unknown.result).toContain('Agente "outro" não encontrado');
    expect(unknown.result).toContain("revisor");

    const invalid = await runBuiltin("run_task", { description: "d", prompt: "p", agent: "Revisor!" }, ctx);
    expect(invalid.isError).toBe(true);
    expect(invalid.result).toContain("Nome de agente inválido");

    const both = await runBuiltin("run_task", { description: "d", prompt: "p", role: "coder", agent: "revisor" }, ctx);
    expect(both.isError).toBe(true);
    expect(both.result).toContain("não os dois");
  });

  test("permissoes do agente valem no subagente (deny nega de verdade)", async () => {
    const cwd = tempDir();
    writeAgent(cwd, "revisor", REVISOR);
    const target = join(cwd, "nao-deve-existir.txt");
    provider.requests.length = 0;
    provider.enqueue(
      { kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: `touch ${target}` } }] },
      { kind: "text", text: "fim" }
    );

    const res = await runBuiltin(
      "run_task",
      { description: "testar permissão", prompt: "rode o comando", agent: "revisor" },
      { config: config(), cwd, subagents: new SubagentRegistry(), backgroundTasks: new BackgroundTasks() }
    );
    expect(res.isError).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(JSON.stringify(provider.requests[1]!.messages)).toContain("PERMISSÃO NEGADA");
  });

  test("filtro de MCP e mode: plano do agente restringem ferramentas", () => {
    const tool = (server: string, name: string): McpTool => ({
      server,
      name,
      originalName: name,
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: false },
    });
    const fakeMcp = {
      offeredTools: () => [tool("permitido", "t_ok"), tool("outro", "t_no")],
      deferredTools: () => [],
      resolveTool: () => undefined,
      serverInstructions: () => [],
    } as unknown as McpManager;

    const policy = { readOnly: false, mcpServers: ["permitido"] };
    const names = subagentTools("custom", fakeMcp, policy).map((t) => t.name);
    expect(names).toContain("t_ok");
    expect(names).not.toContain("t_no");
    expect(isSubagentToolAllowed("custom", "t_no", {}, tool("outro", "t_no"), policy)).toBe(false);
    expect(isSubagentToolAllowed("custom", "t_ok", {}, tool("permitido", "t_ok"), policy)).toBe(true);

    // mode: plano turns the custom agent read-only (write tools and non-readOnly MCP blocked).
    const readOnly = subagentPolicy("custom", {
      name: "plano-agente",
      prompt: "planeje",
      mode: "plano",
      path: "/tmp/x.md",
      scope: "user",
    });
    expect(readOnly.readOnly).toBe(true);
    const readOnlyTools = subagentTools("custom", fakeMcp, readOnly).map((t) => t.name);
    expect(readOnlyTools).not.toContain("write_file");
    expect(readOnlyTools).not.toContain("t_ok");
    expect(isSubagentToolAllowed("custom", "write_file", {}, undefined, readOnly)).toBe(false);
  });

  test("configForAgent mescla permissões (agente na frente) e troca o modelo", () => {
    const base: AppConfig = { ...config(), permissions: { allow: ["read_file"], deny: ["delete_path"] } };
    const agent = {
      name: "revisor",
      prompt: "p",
      model: "modelo-do-agente",
      permissions: { deny: ["execute_command"], allow: ["grep_content"] },
      path: "/tmp/revisor.md",
      scope: "user" as const,
    };
    const merged = configForAgent(base, agent);
    expect(merged.model).toBe("modelo-do-agente");
    expect(merged.permissions?.deny).toEqual(["execute_command", "delete_path"]);
    expect(merged.permissions?.allow).toEqual(["grep_content", "read_file"]);
    expect(base.model).toBe("modelo-base");
  });

  test("send_subagent_message mantém o agente aplicado (modelo e prompt)", async () => {
    const cwd = tempDir();
    writeAgent(cwd, "revisor", REVISOR);
    const subagents = new SubagentRegistry();
    provider.requests.length = 0;
    provider.enqueue({ kind: "text", text: "primeira" }, { kind: "text", text: "seguimento" });

    const configBase = config();
    await runBuiltin(
      "run_task",
      { description: "revisar", prompt: "parte 1", agent: "revisor" },
      { config: configBase, cwd, subagents, backgroundTasks: new BackgroundTasks() }
    );
    const session = subagents.list()[0]!;
    expect(session.agent).toBe("revisor");
    expect(session.agentDef?.name).toBe("revisor");

    const follow = await sendSubagentMessage(session.id, "parte 2", configBase, undefined, { subagents });
    expect(follow.isError).toBe(false);
    expect(follow.result).toBe("seguimento");
    expect(provider.requests[1]!.model).toBe("modelo-do-agente");
    expect((provider.requests[1]!.messages[0] as { content: string }).content).toContain("Você é o revisor");
  });

  test("/tasks mostra o agente e o prompt de sistema lista os agentes", async () => {
    const cwd = tempDir();
    writeAgent(cwd, "revisor", REVISOR);

    let systemSeen = "";
    let toolsSeen: McpTool[] = [];
    const session = new AgentSession(config(), {}, {
      cwd,
      stream: async function* (opts) {
        systemSeen = opts.config.system ?? "";
        toolsSeen = opts.tools;
        yield { type: "done", content: "ok", reasoning: "", messages: [{ role: "assistant", content: "ok" }] } as StreamEvent;
      },
    });
    // The session's own context holds the subagent registry used by /tasks.
    session.context.subagents.set({
      id: "sub_1",
      description: "revisar diff",
      role: "custom",
      agent: "revisor",
      history: [],
      createdAt: new Date().toISOString(),
    });
    try {
      await session.start();
      await session.send("oi");
      expect(systemSeen).toContain("# Agentes customizados");
      expect(systemSeen).toContain("- revisor: Revisa código");
      const runTask = toolsSeen.find((t) => t.name === "run_task");
      expect(runTask?.description).toContain("Agentes customizados disponíveis (agent): revisor: Revisa código");
      expect(runTask?.inputSchema.properties).toHaveProperty("agent");

      let output = "";
      await handleSlashCommand("/tasks sub_1", {
        session,
        write: (t) => { output += t; },
        clearScreen: () => {},
        styler: createStyler(false),
      });
      expect(output).toContain("papel:");
      expect(output).toContain("revisor");

      let listOutput = "";
      await handleSlashCommand("/tasks", {
        session,
        write: (t) => { listOutput += t; },
        clearScreen: () => {},
        styler: createStyler(false),
      });
      expect(listOutput).toContain("sub_1");
    } finally {
      await session.close();
    }
  });
});
