import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { configFile } from "../src/config.js";
import { runDoctor, type DoctorCheck, type DoctorReport } from "../src/doctor.js";
import { getWorkspaceDataDir } from "../src/fs-util.js";
import type { ChatOptions } from "../src/llm.js";
import { qualifyMcpToolName } from "../src/mcp.js";
import { createMcpServer, parseAsk, ToolInputError } from "../src/mcp-server.js";
import { AgentSession } from "../src/session.js";
import { BackgroundTasks } from "../src/services/background-tasks.js";
import { ConversationStore } from "../src/services/conversations.js";
import { handleElicitation } from "../src/services/elicitation.js";
import { sendSubagentMessage, SubagentRegistry, type SubagentSession } from "../src/services/subagent.js";
import { enterWorktree, exitWorktree } from "../src/services/worktree.js";
import { WorkspaceRuntime } from "../src/workspace-runtime.js";
import type { AppConfig, StreamEvent } from "../src/types.js";

const dirs: string[] = [];
function tempDir(prefix = "sf-fase12-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
    rmSync(getWorkspaceDataDir(dir), { recursive: true, force: true });
  }
});

const find = (report: DoctorReport, id: string): DoctorCheck => report.checks.find((c) => c.id === id)!;
const textOf = (r: unknown): string => ((r as { content?: { text: string }[] }).content ?? []).map((c) => c.text).join("\n");

async function connectMcp(options: Parameters<typeof createMcpServer>[0] = {}) {
  const server = createMcpServer(options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "teste-fase12", version: "1" });
  await client.connect(clientSide);
  return { client, server };
}

describe("Fase 12 — doctor (M15 e B27)", () => {
  const ENV_NAMES = ["SILICONFLOWER_API_KEY", "SILICONFLOWER_BASE_URL", "SILICONFLOWER_MODEL"] as const;
  const UPDATE_ENV = "SILICONFLOWER_NO_UPDATE_CHECK";
  let savedConfig: string | undefined;
  const savedEnv = new Map<string, string | undefined>();

  beforeAll(() => {
    savedConfig = existsSync(configFile()) ? readFileSync(configFile(), "utf8") : undefined;
    for (const name of [...ENV_NAMES, UPDATE_ENV]) savedEnv.set(name, process.env[name]);
  });

  afterAll(() => {
    if (savedConfig === undefined) rmSync(configFile(), { force: true });
    else writeFileSync(configFile(), savedConfig);
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    for (const name of ENV_NAMES) delete process.env[name];
    process.env[UPDATE_ENV] = "1";
    rmSync(configFile(), { force: true });
  });

  afterEach(() => {
    rmSync(configFile(), { force: true });
  });

  function writeConfig(config: unknown): void {
    mkdirSync(dirname(configFile()), { recursive: true });
    writeFileSync(configFile(), JSON.stringify(config));
  }

  test("M15: config válida só com modelProfiles.main passa no doctor e testa o modelo do perfil", async () => {
    const cwd = tempDir("sf-fase12-doctor-");
    writeConfig({ baseURL: "https://api.exemplo.test/v1", apiKey: "chave-teste", modelProfiles: { main: "deepseek-v4" } });

    const offline = await runDoctor({ cwd, offline: true });
    const offlineConfig = find(offline, "config");
    expect(offlineConfig.status).toBe("ok");
    expect(offlineConfig.detail).toContain("modelo deepseek-v4 em api.exemplo.test");
    expect(find(offline, "provider")).toMatchObject({ status: "skip", detail: "não testado (--offline)" });

    const bodies: { model?: string }[] = [];
    const spy = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as { model?: string });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const online = await runDoctor({ cwd, fetchImpl: spy });
    expect(find(online, "config").status).toBe("ok");
    const provider = find(online, "provider");
    expect(provider.status).toBe("ok");
    expect(provider.detail).toContain("modelo deepseek-v4");
    expect(bodies.map((b) => b.model)).toContain("deepseek-v4");

    // The global --model option wins over the saved profile, as it does in a session.
    const overridden = await runDoctor({ cwd, fetchImpl: spy, overrides: { model: "outro-modelo" } });
    expect(find(overridden, "config").detail).toContain("modelo outro-modelo");
    expect(bodies.at(-1)?.model).toBe("outro-modelo");
  }, 90_000);

  test("M15: sem model nem modelProfiles.main continua faltando o modelo", async () => {
    const cwd = tempDir("sf-fase12-doctor-");
    writeConfig({ baseURL: "https://api.exemplo.test/v1", apiKey: "chave-teste" });
    const report = await runDoctor({ cwd, offline: true });
    const config = find(report, "config");
    expect(config.status).toBe("fail");
    expect(config.detail).toContain("o modelo (model ou modelProfiles.main)");
    expect(report.ok).toBe(false);
  }, 90_000);

  test("B27: o denominador de 'n falhou de N' só conta servidores habilitados", async () => {
    const cwd = tempDir("sf-fase12-doctor-");
    writeConfig({
      baseURL: "https://api.exemplo.test/v1",
      apiKey: "chave-teste",
      model: "modelo-teste",
      mcpServers: { desligado: { enabled: false }, quebrado: {} },
    });
    const known = [
      { server: "desligado", tools: 0, disabled: true },
      { server: "quebrado", tools: 0, error: "comando não encontrado" },
    ];
    const mcp = find(await runDoctor({ cwd, offline: true, mcp: known }), "mcp");
    expect(mcp.status).toBe("warn");
    expect(mcp.detail).toBe("1 de 1 servidor não conectou");
    expect(mcp.items?.[0]).toContain("desligado: desativado (enabled: false)");
    expect(mcp.items?.[1]).toContain("quebrado: não conectou");

    writeConfig({
      baseURL: "https://api.exemplo.test/v1",
      apiKey: "chave-teste",
      model: "modelo-teste",
      mcpServers: { desligado: { enabled: false }, saudavel: {}, quebrado: {} },
    });
    const knownMore = [
      { server: "desligado", tools: 0, disabled: true },
      { server: "saudavel", tools: 2 },
      { server: "quebrado", tools: 0, error: "comando não encontrado" },
    ];
    const more = find(await runDoctor({ cwd, offline: true, mcp: knownMore }), "mcp");
    expect(more.detail).toBe("1 de 2 servidores não conectou");
  }, 90_000);
});

describe("Fase 12 — serviço MCP e sessões", () => {
  test("M27: parseAsk e ConversationStore validam conversation_id pela mesma regra", async () => {
    const work = tempDir("sf-fase12-m27-");
    expect(() => parseAsk({ message: "oi", cwd: work, conversation_id: "ABC" }, work)).toThrow(ToolInputError);
    expect(() => parseAsk({ message: "oi", cwd: work, conversation_id: "abc_1" }, work)).toThrow("conversation_id inválido");
    expect(() => parseAsk({ message: "oi", cwd: work, conversation_id: "a".repeat(65) }, work)).toThrow("conversation_id inválido");

    const validId = "abc-123";
    expect(parseAsk({ message: "oi", cwd: work, conversation_id: validId }, work).conversationId).toBe(validId);
    const maxId = "a".repeat(64);
    expect(parseAsk({ message: "oi", cwd: work, conversation_id: maxId }, work).conversationId).toBe(maxId);

    const store = new ConversationStore(join(getWorkspaceDataDir(work), "sessions"));
    await expect(store.stamp("ABC")).rejects.toThrow("id de conversa inválido");
    await expect(store.stamp(validId)).resolves.toBeUndefined();

    const { client, server } = await connectMcp({ cwd: work });
    try {
      const res = await client.callTool({ name: "read_conversation", arguments: { cwd: work, conversation_id: "ABC" } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("conversation_id inválido");
    } finally {
      await server.stopRuns?.();
      await client.close();
    }
  }, 30_000);

  test("M24: o LRU não fecha WorkspaceRuntime em uso por ask ativo", async () => {
    const cwds = Array.from({ length: 9 }, () => tempDir("sf-fase12-ws-"));
    interface Gate {
      started: Promise<void>;
      openStart: () => void;
      gate: Promise<void>;
      release: () => void;
    }
    const makeGate = (): Gate => {
      let openStart!: () => void;
      const started = new Promise<void>((resolve) => { openStart = resolve; });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      return { started, openStart, gate, release };
    };
    const gates = new Map<string, Gate>();
    for (let i = 0; i < cwds.length; i++) gates.set(`w${i}`, makeGate());

    const fakeStream = async function* (opts: ChatOptions): AsyncGenerator<StreamEvent> {
      const lastUser = [...opts.messages].reverse().find((m) => m.role === "user");
      const key = typeof lastUser?.content === "string" ? lastUser.content : "";
      const gate = gates.get(key);
      if (!gate) throw new Error(`sem gate para ${key}`);
      gate.openStart();
      await gate.gate;
      yield { type: "text", text: `ok ${key}` };
      yield { type: "done", content: `ok ${key}`, reasoning: "", messages: [{ role: "assistant", content: `ok ${key}` }] };
    };

    const closed: WorkspaceRuntime[] = [];
    const originalClose = WorkspaceRuntime.prototype.close;
    WorkspaceRuntime.prototype.close = async function (this: WorkspaceRuntime) {
      closed.push(this);
      await originalClose.call(this);
    };

    const config: AppConfig = {
      baseURL: "http://127.0.0.1:9/v1",
      apiKey: "k",
      model: "teste",
      reasoning: "none",
      mcpServers: {},
    };
    const { client, server } = await connectMcp({ cwd: cwds[0], config, stream: fakeStream });
    try {
      const calls = cwds.map((cwd, i) => client.callTool({ name: "ask", arguments: { message: `w${i}`, cwd } }));
      await Promise.all([...gates.values()].map((g) => g.started));
      // Every workspace is in use: the 9th ask must not have closed the oldest runtime.
      expect(closed).toHaveLength(0);

      for (const gate of gates.values()) gate.release();
      const results = await Promise.all(calls);
      for (const result of results) expect(result.isError).toBe(false);
      // Once the asks finish, the LRU trims back to MAX_WORKSPACES (8), closing one idle runtime.
      expect(closed).toHaveLength(1);
      expect(cwds).toContain(closed[0]!.cwd);
    } finally {
      await server.stopRuns?.();
      await client.close();
      WorkspaceRuntime.prototype.close = originalClose;
    }
  }, 60_000);

  test("M25: fechar uma sessão não apaga os hooks MCP de outra sessão do runtime compartilhado", async () => {
    const cwd = tempDir("sf-fase12-m25-");
    const mockDir = tempDir("sf-fase12-mock-");
    const sdk = join(import.meta.dir, "..", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");
    const mockServer = join(mockDir, "mock-elicit.ts");
    writeFileSync(
      mockServer,
      `
import { Server } from ${JSON.stringify(join(sdk, "server", "index.js"))};
import { StdioServerTransport } from ${JSON.stringify(join(sdk, "server", "stdio.js"))};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(join(sdk, "types.js"))};

const server = new Server(
  { name: "mock-fase12", version: "1.0.0" },
  { capabilities: { tools: {} } }
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "elicit", description: "pede um nome", inputSchema: { type: "object", properties: {} } }],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name !== "elicit") return { content: [{ type: "text", text: "?" }] };
  const res = await server.elicitInput({
    message: "Informe o nome",
    requestedSchema: { type: "object", properties: { nome: { type: "string", title: "Nome" } } },
  });
  return { content: [{ type: "text", text: JSON.stringify(res) }] };
});
await server.connect(new StdioServerTransport());
`,
      "utf8"
    );

    const config: AppConfig = {
      baseURL: "http://127.0.0.1:1/v1",
      apiKey: "k",
      model: "teste",
      reasoning: "none",
      mcpServers: { mock: { command: process.execPath, args: ["run", mockServer], timeoutMs: 30_000 } },
    };
    const runtime = new WorkspaceRuntime(cwd);
    const toolResults: string[] = [];
    const elicitStream = async function* (opts: ChatOptions): AsyncGenerator<StreamEvent> {
      const res = await opts.executeTool(qualifyMcpToolName("mock", "elicit"), {});
      toolResults.push(res.result);
      yield { type: "text", text: "fim" };
      yield { type: "done", content: "fim", reasoning: "", messages: [{ role: "assistant", content: "fim" }] };
    };
    const idleStream = async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "done", content: "fim", reasoning: "", messages: [{ role: "assistant", content: "fim" }] };
    };
    const sessionA = new AgentSession(config, {}, { cwd, runtime, interactive: true, stream: elicitStream });
    const sessionB = new AgentSession(config, {}, { cwd, runtime, interactive: true, stream: idleStream });
    try {
      await sessionA.start();
      await sessionB.start();
      // B registered its hooks after A; closing B must remove only B's hooks, leaving A's working.
      await sessionB.close();

      const stop = sessionA.subscribe((state) => {
        if (!state.question) return;
        queueMicrotask(() => { sessionA.answer("Ana"); });
      });
      await sessionA.send("use a ferramenta");
      stop();
      expect(toolResults).toHaveLength(1);
      expect(JSON.parse(toolResults[0]!)).toEqual({ action: "accept", content: { nome: "Ana" } });

      // Closing the last session removes its hooks too: a server request then falls back to decline.
      await sessionA.close();
      const afterClose = await runtime.mcp.callTool(qualifyMcpToolName("mock", "elicit"), {});
      expect(JSON.parse(afterClose.result).action).toBe("decline");
    } finally {
      await Promise.allSettled([sessionA.close(), sessionB.close()]);
      await runtime.close();
    }
  }, 45_000);
});

describe("Fase 12 — serviços (B08, B09, B10 e B28)", () => {
  test("B08: dois send_subagent_message concorrentes não rodam sobre o mesmo histórico", async () => {
    const cwd = tempDir("sf-fase12-b08-");
    const registry = new SubagentRegistry();
    const session: SubagentSession = {
      id: "sub-concorrente",
      description: "teste",
      role: "general",
      history: [],
      createdAt: new Date().toISOString(),
      cwd,
    };
    registry.set(session);
    const config: AppConfig = {
      baseURL: "http://127.0.0.1:9/v1",
      apiKey: "k",
      model: "teste",
      reasoning: "none",
      mcpServers: {},
    };
    const backgroundTasks = new BackgroundTasks();
    const signal = AbortSignal.abort();
    const first = sendSubagentMessage(session.id, "primeira", config, signal, { subagents: registry, backgroundTasks });
    const second = sendSubagentMessage(session.id, "segunda", config, signal, { subagents: registry, backgroundTasks });
    const results = await Promise.all([first, second]);

    const rejected = results.filter((r) => r.isError && r.result.includes("ainda está trabalhando"));
    expect(rejected).toHaveLength(1);
    expect(session.running).toBe(false);
    const userMessages = session.history.filter((m) => m.role === "user").map((m) => m.content);
    expect(userMessages).toEqual(["primeira"]);
  }, 30_000);

  test("B09: campo numérico vazio não vira 0 na elicitation", async () => {
    const optionalSchema = { type: "object", properties: { n: { type: "number", title: "N" } } };
    const emptyOptional = await handleElicitation({
      server: "mock",
      message: "Preencha",
      requestedSchema: optionalSchema,
      ask: async () => "",
    });
    expect(emptyOptional).toEqual({ action: "accept", content: {} });

    const requiredSchema = { type: "object", required: ["n"], properties: { n: { type: "integer", title: "N" } } };
    const emptyRequired = await handleElicitation({
      server: "mock",
      message: "Preencha",
      requestedSchema: requiredSchema,
      ask: async () => "   ",
    });
    expect(emptyRequired).toEqual({ action: "decline" });

    // "0" and decimal answers still work; a non-number is still refused.
    const zero = await handleElicitation({ server: "mock", message: "Preencha", requestedSchema: optionalSchema, ask: async () => "0" });
    expect(zero).toEqual({ action: "accept", content: { n: 0 } });
    const decimal = await handleElicitation({ server: "mock", message: "Preencha", requestedSchema: optionalSchema, ask: async () => "1,5" });
    expect(decimal).toEqual({ action: "accept", content: { n: 1.5 } });
    const invalid = await handleElicitation({ server: "mock", message: "Preencha", requestedSchema: optionalSchema, ask: async () => "abc" });
    expect(invalid).toEqual({ action: "decline" });
  });

  test("B10: a poda de background tasks usa a conclusão, não a ordem de inserção", () => {
    const tasks = new BackgroundTasks();
    const base = Date.UTC(2020, 0, 1);
    const at = (offsetMs: number) => new Date(base + offsetMs).toISOString();
    // Inserted first but completed long after the 200 old tasks: it must survive the pruning.
    tasks.register({
      id: "recente",
      type: "command",
      description: "recente",
      status: "completed",
      result: "ok",
      startedAt: at(0),
      completedAt: at(500_000),
    });
    for (let i = 0; i < 200; i++) {
      tasks.register({
        id: `antiga-${i}`,
        type: "command",
        description: `antiga ${i}`,
        status: "completed",
        result: "ok",
        startedAt: at(i),
        completedAt: at(i * 100),
      });
    }
    // Finishing this task triggers pruning with 202 finished tasks (excess 2).
    tasks.register({
      id: "gatilho",
      type: "command",
      description: "gatilho",
      status: "running",
      startedAt: at(600_000),
    });
    tasks.settle("gatilho", "completed", "ok");

    expect(tasks.list()).toHaveLength(200);
    expect(tasks.get("recente")).toBeDefined();
    expect(tasks.get("antiga-0")).toBeUndefined();
    expect(tasks.get("antiga-1")).toBeUndefined();
    expect(tasks.get("antiga-2")).toBeDefined();
    expect(tasks.get("gatilho")).toBeDefined();
  });

  const gitAvailable = Bun.spawnSync(["git", "--version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  function runGit(args: string[], cwd: string): void {
    const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} falhou: ${res.stderr.toString()}`);
  }

  test.skipIf(process.platform !== "linux" || !gitAvailable)("B28: exitWorktree só casa o caminho exato no Linux", async () => {
    const repo = tempDir("sf-fase12-wt-");
    runGit(["init", "-q"], repo);
    runGit(["config", "user.email", "teste@exemplo.test"], repo);
    runGit(["config", "user.name", "Teste"], repo);
    writeFileSync(join(repo, "arquivo.txt"), "ola\n");
    runGit(["add", "arquivo.txt"], repo);
    runGit(["commit", "-qm", "inicial"], repo);

    const created = await enterWorktree("wt-caixa", repo);
    expect(created.isError).toBe(false);
    const wtPath = created.worktreePath!;
    expect(existsSync(wtPath)).toBe(true);

    const wrongCase = wtPath.toUpperCase();
    expect(wrongCase).not.toBe(wtPath);
    const refused = await exitWorktree(wrongCase, true, repo);
    expect(refused.isError).toBe(true);
    expect(refused.result).toContain("Worktree não registrado neste repositório");
    expect(existsSync(wtPath)).toBe(true);

    const removed = await exitWorktree(wtPath, true, repo);
    expect(removed.isError).toBe(false);
    expect(existsSync(wtPath)).toBe(false);
  }, 30_000);
});
