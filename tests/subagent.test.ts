import { describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSubagentSystemPrompt,
  getSubagentSession,
  isSubagentToolAllowed,
  resolveSubagentReasoning,
  runSubagentTask,
  sendSubagentMessage,
  subagentTools,
} from "../src/services/subagent.js";
import type { McpManager } from "../src/mcp.js";
import { killBackgroundTask } from "../src/services/background-tasks.js";
import type { AppConfig, McpTool } from "../src/types.js";

describe("subagent service", () => {
  const mockConfig: AppConfig = {
    baseURL: "https://api.mock.test/v1",
    apiKey: "mock-key",
    model: "mock-model",
    reasoning: "none",
  };

  test("creates background subagent task and registers session", async () => {
    const res = await runSubagentTask({
      config: mockConfig,
      description: "Explore test repository structure",
      prompt: "Find all typescript files",
      role: "research",
      runInBackground: true,
    });

    expect(res).toContain("Subagente iniciado em background");
    expect(res).toContain("ID do Subagente: sub_");

    const matchId = res.match(/ID do Subagente: (sub_[a-zA-Z0-9_]+)/);
    expect(matchId).not.toBeNull();
    if (matchId) {
      const session = getSubagentSession(matchId[1]);
      expect(session).toBeDefined();
      expect(session?.role).toBe("research");
      expect(session?.description).toBe("Explore test repository structure");
    }
  });

  test("read-only roles lose write tools, in the schema list and at execution", () => {
    for (const role of ["research", "plan"] as const) {
      const names = subagentTools(role).map((t) => t.name);
      expect(names).toContain("read_file");
      for (const blocked of ["write_file", "edit_file", "delete_path", "execute_command", "send_subagent_message", "run_task"]) {
        expect(names).not.toContain(blocked);
        expect(isSubagentToolAllowed(role, blocked)).toBe(false);
      }
      // Stays in the list for "recall", but "save" is refused when it runs.
      expect(names).toContain("memory");
      expect(isSubagentToolAllowed(role, "memory", { action: "recall" })).toBe(true);
      expect(isSubagentToolAllowed(role, "memory", { action: "save" })).toBe(false);
    }
  });

  test("other roles keep the write tools but never run_task", () => {
    for (const role of ["general", "coder", "verification", "custom"] as const) {
      const names = subagentTools(role).map((t) => t.name);
      expect(names).toContain("write_file");
      expect(names).toContain("execute_command");
      expect(names).not.toContain("run_task");
      expect(isSubagentToolAllowed(role, "write_file")).toBe(true);
    }
  });

  // send_subagent_message started more agents (recursion); todowrite replaced the user's list.
  test("no role gets the tools that belong to the main agent", () => {
    for (const role of ["general", "research", "verification", "plan", "coder", "custom"] as const) {
      const names = subagentTools(role).map((t) => t.name);
      for (const name of ["run_task", "send_subagent_message", "todowrite"]) expect(names).not.toContain(name);
    }
  });

  test("refuses a follow-up while the subagent is still working", async () => {
    // A provider that never answers keeps the background subagent running.
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) });
    try {
      const started = await runSubagentTask({
        config: { ...mockConfig, baseURL: `http://127.0.0.1:${server.port}/v1` },
        description: "lento",
        prompt: "x",
        role: "research",
        runInBackground: true,
      });
      const id = /ID do Subagente: (sub_[a-zA-Z0-9_]+)/.exec(started)![1]!;
      const followUp = await sendSubagentMessage(id, "e então?", mockConfig);
      expect(followUp.isError).toBe(true);
      expect(followUp.result).toContain("ainda está trabalhando");
      expect(getSubagentSession(id)?.history.map((m) => m.content)).toEqual(["x"]);
      killBackgroundTask(id);
    } finally {
      server.stop(true);
    }
  });

  test("the system prompt carries role, preferences and project instructions", async () => {
    const dir = join(tmpdir(), `subagent_project_${Date.now()}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "AGENTS.md"), "REGRA_DO_PROJETO", "utf8");
    const previous = process.cwd();
    process.chdir(dir);
    try {
      const prompt = await buildSubagentSystemPrompt("coder", "corrigir bug", undefined, "PREFERENCIA_DO_USUARIO");
      expect(prompt).toContain("subagente de implementação");
      expect(prompt).toContain("corrigir bug");
      expect(prompt).toContain("REGRA_DO_PROJETO");
      expect(prompt).toContain("PREFERENCIA_DO_USUARIO");
    } finally {
      process.chdir(previous);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects follow-up message when session is not found", async () => {
    const res = await sendSubagentMessage("non_existent_session", "followup", mockConfig);
    expect(res.isError).toBe(true);
    expect(res.result).toContain("não encontrada");
  });

  test("inherits MCP tools respecting read-only roles and injects MCP instructions", async () => {
    const roTool: McpTool = {
      server: "anvil",
      name: "mcp_anvil_lsp_hover_11111111",
      originalName: "lsp_hover",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    };
    const rwTool: McpTool = {
      server: "anvil",
      name: "mcp_anvil_rust_cargo_22222222",
      originalName: "rust_cargo",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: false, destructiveHint: true },
    };
    const fakeMcp = {
      allTools: () => [roTool, rwTool],
      offeredTools: () => [roTool, rwTool],
      deferredTools: () => [],
      serverInstructions: () => [{ server: "anvil", instructions: "Prefira lsp_hover para tipos." }],
    } as unknown as McpManager;

    expect(subagentTools("research", fakeMcp).map((t) => t.name)).toContain(roTool.name);
    expect(subagentTools("research", fakeMcp).map((t) => t.name)).not.toContain(rwTool.name);
    expect(subagentTools("coder", fakeMcp).map((t) => t.name)).toContain(rwTool.name);
    expect(subagentTools("verification", fakeMcp).map((t) => t.name)).toContain(rwTool.name);
    expect(isSubagentToolAllowed("research", roTool.name, {}, roTool)).toBe(true);
    expect(isSubagentToolAllowed("research", rwTool.name, {}, rwTool)).toBe(false);

    const prompt = await buildSubagentSystemPrompt("research", "checar tipos", undefined, undefined, fakeMcp.serverInstructions());
    expect(prompt).toContain('<instrucoes_mcp server="anvil">');
    expect(prompt).toContain("Prefira lsp_hover para tipos.");
  });

  test("resolves role-appropriate reasoning instead of forcing none", () => {
    expect(resolveSubagentReasoning("coder", "https://api.deepseek.com/v1", "high")).toBe("high");
    expect(resolveSubagentReasoning("research", "https://api.deepseek.com/v1", "high")).toBe("low");
    expect(resolveSubagentReasoning("research", "https://api.xiaomimimo.com/v1", "high")).toBe("high");
    expect(resolveSubagentReasoning("coder", "https://api.deepseek.com/v1", "none")).toBe("none");
  });
});
