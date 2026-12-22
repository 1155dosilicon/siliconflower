import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { configFile } from "../src/config.js";
import { AgentSession } from "../src/session.js";
import { createStyler } from "../src/cli/ansi.js";
import { handleSlashCommand, SLASH_COMMANDS } from "../src/cli/commands.js";
import type { AppConfig, StreamEvent } from "../src/types.js";

const dirs: string[] = [];
function tempDir(prefix = "sf-fase7-tasks-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const BASE = {
  baseURL: "https://api.exemplo.test/v1",
  apiKey: "chave-local",
  model: "modelo-teste",
  reasoning: "high",
};

let savedConfig: string | undefined;

beforeAll(() => {
  savedConfig = existsSync(configFile()) ? readFileSync(configFile(), "utf8") : undefined;
});

afterAll(() => {
  if (savedConfig === undefined) rmSync(configFile(), { force: true });
  else writeFileSync(configFile(), savedConfig);
});

afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeSession(cwd: string): Promise<AgentSession> {
  const config: AppConfig = { ...BASE, mcpServers: {} };
  const stream = async function* (): AsyncGenerator<StreamEvent> {
    yield { type: "done", content: "", reasoning: "", messages: [] };
  };
  return new AgentSession(config, {}, { cwd, stream });
}

function makeCtx(session: AgentSession) {
  const chunks: string[] = [];
  return {
    ctx: {
      session,
      write: (text: string) => void chunks.push(text),
      clearScreen: () => {},
      styler: createStyler(false),
    },
    output: () => chunks.join(""),
  };
}

function waitFor(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("timeout"));
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe("Fase 7 — /tasks", () => {
  test("lista vazia responde em uma linha", async () => {
    const session = await makeSession(tempDir());
    try {
      const { ctx, output } = makeCtx(session);
      expect(await handleSlashCommand("/tasks", ctx)).toBe("handled");
      const text = output();
      expect(text).toContain("Nenhuma tarefa em background");
      expect(text.trim().split("\n").length).toBe(1);
    } finally {
      await session.close();
    }
  });

  test("comando em background aparece com id, tipo, status e tempo, e /tasks stop encerra", async () => {
    const cwd = tempDir();
    const session = await makeSession(cwd);
    try {
      const id = session.context.backgroundTasks.startCommand("echo pronto-bg; sleep 30", cwd);
      await waitFor(() => (session.context.backgroundTasks.get(id)?.result ?? "").includes("pronto-bg"));

      const { ctx, output } = makeCtx(session);
      expect(await handleSlashCommand("/tasks", ctx)).toBe("handled");
      let text = output();
      expect(text).toContain(id);
      expect(text).toContain("command");
      expect(text).toContain("rodando");
      expect(text).toContain("sleep 30");

      const beforeDetail = text.length;
      expect(await handleSlashCommand(`/tasks ${id}`, ctx)).toBe("handled");
      text = output().slice(beforeDetail);
      expect(text).toContain("comando:");
      expect(text).toContain("sleep 30");
      expect(text).toContain(`cwd:`);
      expect(text).toContain(cwd);
      expect(text).toContain("pronto-bg");

      const beforeStop = output().length;
      expect(await handleSlashCommand(`/tasks stop ${id}`, ctx)).toBe("handled");
      expect(output().slice(beforeStop)).toContain("encerrada");
      expect(session.context.backgroundTasks.get(id)?.status).toBe("killed");
    } finally {
      await session.context.backgroundTasks.killAll();
      await session.close();
    }
  }, 20_000);

  test("subagente em background e sessão de subagente aparecem na lista", async () => {
    const cwd = tempDir();
    const session = await makeSession(cwd);
    try {
      let cancelled = false;
      const subId = "sub_bg_teste";
      session.context.subagents.set({
        id: subId,
        description: "Pesquisar a arquitetura",
        role: "research",
        history: [{ role: "user", content: "pesquise" }],
        createdAt: new Date().toISOString(),
      });
      session.context.backgroundTasks.register({
        id: subId,
        type: "subagent",
        description: "Pesquisar a arquitetura",
        cwd,
        role: "research",
        status: "running",
        startedAt: new Date().toISOString(),
        cancel: () => {
          cancelled = true;
        },
      });
      const idleId = "sub_ocioso";
      session.context.subagents.set({
        id: idleId,
        description: "Plano antigo",
        role: "plan",
        history: [
          { role: "user", content: "planeje" },
          { role: "assistant", content: "primeira linha\nresultado final do plano" },
        ],
        createdAt: new Date().toISOString(),
      });

      const { ctx, output } = makeCtx(session);
      await handleSlashCommand("/tasks", ctx);
      let text = output();
      expect(text).toContain(subId);
      expect(text).toContain("subagent");
      expect(text).toContain("Pesquisar a arquitetura");
      expect(text).toContain(idleId);
      expect(text).toContain("Plano antigo");
      expect(text).toContain("ociosa");

      const before = text.length;
      await handleSlashCommand(`/tasks ${idleId}`, ctx);
      text = output().slice(before);
      expect(text).toContain("plan");
      expect(text).toContain("resultado final do plano");

      const beforeBg = output().length;
      await handleSlashCommand(`/tasks ${subId}`, ctx);
      text = output().slice(beforeBg);
      expect(text).toContain("research");
      expect(text).toContain(cwd);

      const beforeStop = output().length;
      await handleSlashCommand(`/tasks stop ${subId}`, ctx);
      expect(output().slice(beforeStop)).toContain("encerrada");
      expect(cancelled).toBe(true);

      const beforeIdleStop = output().length;
      await handleSlashCommand(`/tasks stop ${idleId}`, ctx);
      expect(output().slice(beforeIdleStop)).toContain("não é uma tarefa em background");
    } finally {
      await session.context.backgroundTasks.killAll();
      await session.close();
    }
  });

  test("/tasks stop all encerra todas as tarefas rodando", async () => {
    const cwd = tempDir();
    const session = await makeSession(cwd);
    try {
      let cancelled = 0;
      session.context.backgroundTasks.register({
        id: "t1",
        type: "command",
        description: "Comando: sleep 30",
        command: "sleep 30",
        cwd,
        status: "running",
        startedAt: new Date().toISOString(),
        cancel: () => {
          cancelled++;
        },
      });
      session.context.backgroundTasks.register({
        id: "t2",
        type: "subagent",
        description: "Outro",
        role: "general",
        status: "running",
        startedAt: new Date().toISOString(),
        cancel: () => {
          cancelled++;
        },
      });
      const realId = session.context.backgroundTasks.startCommand("sleep 30", cwd);

      const { ctx, output } = makeCtx(session);
      expect(await handleSlashCommand("/tasks stop all", ctx)).toBe("handled");
      expect(output()).toContain("3 tarefa(s) em background encerrada(s)");
      expect(cancelled).toBe(2);
      expect(session.context.backgroundTasks.get("t1")?.status).toBe("killed");
      expect(session.context.backgroundTasks.get("t2")?.status).toBe("killed");
      expect(session.context.backgroundTasks.get(realId)?.status).toBe("killed");

      const before = output().length;
      await handleSlashCommand("/tasks stop all", ctx);
      expect(output().slice(before)).toContain("Nenhuma tarefa em background rodando");
    } finally {
      await session.context.backgroundTasks.killAll();
      await session.close();
    }
  });

  test("id inexistente devolve erro claro; /tasks entra em SLASH_COMMANDS e /help", async () => {
    const session = await makeSession(tempDir());
    try {
      const { ctx, output } = makeCtx(session);
      expect(await handleSlashCommand("/tasks nao_existe", ctx)).toBe("handled");
      expect(output()).toContain('Tarefa "nao_existe" não encontrada');
      const before = output().length;
      expect(await handleSlashCommand("/tasks stop nao_existe", ctx)).toBe("handled");
      expect(output().slice(before)).toContain('Tarefa "nao_existe" não encontrada');
      const beforeUsage = output().length;
      expect(await handleSlashCommand("/tasks stop", ctx)).toBe("handled");
      expect(output().slice(beforeUsage)).toContain("Informe o que parar");

      expect(SLASH_COMMANDS.some((c) => c.name === "/tasks")).toBe(true);
      const beforeHelp = output().length;
      await handleSlashCommand("/help", ctx);
      expect(output().slice(beforeHelp)).toContain("/tasks");
    } finally {
      await session.close();
    }
  });
});
