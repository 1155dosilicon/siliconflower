import { runTurn } from "../src/run.js";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentSession } from "../src/session.js";
import { streamChat, type ChatOptions } from "../src/llm.js";
import { runBuiltin } from "../src/tools.js";
import { isConcurrencySafeTool } from "../src/tool-policy.js";
import { buildSubagentSystemPrompt, runSubagentTask, SubagentRegistry } from "../src/services/subagent.js";
import { BackgroundTasks } from "../src/services/background-tasks.js";
import { createMcpServer } from "../src/mcp-server.js";
import { WorkspaceRuntime } from "../src/workspace-runtime.js";
import { handleSlashCommand } from "../src/cli/commands.js";
import { createStyler } from "../src/cli/ansi.js";
import {
  buildCompactionTranscript,
  buildSummaryMessage,
  splitHistoryForCompaction,
} from "../src/context.js";
import type { AppConfig, ChatMessage, McpTool, StreamEvent } from "../src/types.js";

const dirs: string[] = [];
function tempDir(): string {
  // The real path is what a shell prints: on Windows the temp folder may have a short name (RUNNER~1).
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sf-fase3-")));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const CONFIG: AppConfig = { baseURL: "http://127.0.0.1:9/v1", apiKey: "k", model: "teste", reasoning: "none", mcpServers: {} };

function sse(chunks: unknown[]): Response {
  return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function chunk(delta: unknown, finish_reason: string | null = null) {
  return { id: "x", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason }] };
}

function toolCallChunk(index: number, id: string, name: string, args = "{}") {
  return chunk({ tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }] });
}

async function until(check: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await Bun.sleep(10);
  }
  return false;
}

describe("Fase 3: execução paralela somente-leitura", () => {
  test("marca nativas e MCP pela política de leitura", () => {
    expect(isConcurrencySafeTool({ server: "builtin", name: "read_file", concurrencySafe: true })).toBe(true);
    expect(isConcurrencySafeTool({ server: "builtin", name: "write_file", concurrencySafe: undefined })).toBe(false);
    expect(isConcurrencySafeTool({ server: "anvil", name: "lsp", annotations: { readOnlyHint: true } })).toBe(true);
    expect(isConcurrencySafeTool({ server: "anvil", name: "lsp", annotations: { readOnlyHint: true, destructiveHint: true } })).toBe(false);
    expect(isConcurrencySafeTool({ server: "anvil", name: "cargo" })).toBe(false);
  });

  test("lotes concorrentes respeitam o pool de 6 e mantêm a ordem exata dos resultados", async () => {
    const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const tools: McpTool[] = names.map((name) => ({
      server: "builtin",
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
      concurrencySafe: true,
    }));
    const bodies: { messages: { role: string; content?: string; tool_call_id?: string }[] }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push((await req.json()) as (typeof bodies)[number]);
        if (bodies.length === 1) {
          return sse([...names.map((name, i) => toolCallChunk(i, `c${i}`, name)), chunk({}, "tool_calls")]);
        }
        return sse([chunk({ content: "fim" }, "stop")]);
      },
    });
    let active = 0;
    let maxActive = 0;
    try {
      const events: StreamEvent[] = [];
      for await (const ev of streamChat({
        config: { ...CONFIG, baseURL: `http://127.0.0.1:${server.port}/v1` },
        messages: [{ role: "user", content: "oi" }],
        tools,
        reasoning: "none",
        executeTool: async (name) => {
          active++;
          maxActive = Math.max(maxActive, active);
          await Bun.sleep(20);
          active--;
          return { result: `r:${name}`, isError: false };
        },
      })) {
        events.push(ev);
      }
      expect(maxActive).toBeGreaterThan(1);
      expect(maxActive).toBeLessThanOrEqual(6);
      const results = events.filter((e) => e.type === "tool_result").map((e) => [(e as { id: string }).id, (e as { result: string }).result]);
      expect(results).toEqual(names.map((name, i) => [`c${i}`, `r:${name}`]));
      // The next request carries the tool messages in the same order as the calls.
      const sent = bodies[1]!.messages.filter((m) => m.role === "tool");
      expect(sent.map((m) => m.tool_call_id)).toEqual(names.map((_, i) => `c${i}`));
      expect(sent.map((m) => m.content)).toEqual(names.map((name) => `r:${name}`));
    } finally {
      server.stop(true);
    }
  });

  test("uma chamada de escrita separa os lotes e não roda junto com leituras", async () => {
    const tools: McpTool[] = [
      { server: "builtin", name: "a", description: "a", inputSchema: { type: "object" }, concurrencySafe: true },
      { server: "builtin", name: "b", description: "b", inputSchema: { type: "object" }, concurrencySafe: true },
      { server: "builtin", name: "w", description: "w", inputSchema: { type: "object" }, concurrencySafe: false },
      { server: "builtin", name: "c", description: "c", inputSchema: { type: "object" }, concurrencySafe: true },
    ];
    const calls = [toolCallChunk(0, "c1", "a"), toolCallChunk(1, "c2", "b"), toolCallChunk(2, "c3", "w"), toolCallChunk(3, "c4", "c")];
    let request = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        request++;
        if (request === 1) return sse([...calls, chunk({}, "tool_calls")]);
        return sse([chunk({ content: "fim" }, "stop")]);
      },
    });
    let active = 0;
    let maxActive = 0;
    let activeAtWrite = -1;
    const execution: string[] = [];
    try {
      for await (const _ of streamChat({
        config: { ...CONFIG, baseURL: `http://127.0.0.1:${server.port}/v1` },
        messages: [{ role: "user", content: "oi" }],
        tools,
        reasoning: "none",
        executeTool: async (name) => {
          active++;
          maxActive = Math.max(maxActive, active);
          execution.push(name);
          if (name === "w") activeAtWrite = active;
          await Bun.sleep(15);
          active--;
          return { result: name, isError: false };
        },
      })) {
        /* consume */
      }
      expect(maxActive).toBe(2); // a + b
      expect(activeAtWrite).toBe(1); // w ran alone
      expect(execution.indexOf("c")).toBeGreaterThan(execution.indexOf("w"));
      expect(execution.slice(0, 2).sort()).toEqual(["a", "b"]);
    } finally {
      server.stop(true);
    }
  });
});

describe("Fase 3: SessionContext e cwd", () => {
  test("as ferramentas usam o cwd do contexto em arquivos e shell", async () => {
    const dir = tempDir();
    const write = await runBuiltin("write_file", { path: "sub/relatorio.txt", content: "conteúdo" }, { cwd: dir });
    expect(write.isError).toBe(false);
    const read = await runBuiltin("read_file", { path: "sub/relatorio.txt" }, { cwd: dir });
    expect(read.result).toContain("conteúdo");
    const pwd = await runBuiltin("execute_command", { command: "pwd" }, { cwd: join(dir, "sub") });
    expect(pwd.result).toContain(join(dir, "sub"));
  });

  test("todos, tarefas em background e sessões de subagente são da sessão, não globais", async () => {
    const dirA = tempDir();
    const dirB = tempDir();
    const sessionA = new AgentSession(CONFIG, {}, { cwd: dirA, stream: async function* () { yield { type: "done", content: "", reasoning: "", messages: [] }; } });
    const sessionB = new AgentSession(CONFIG, {}, { cwd: dirB, stream: async function* () { yield { type: "done", content: "", reasoning: "", messages: [] }; } });
    expect(sessionA.cwd).toBe(dirA);
    expect(sessionB.cwd).toBe(dirB);
    sessionA.context.todos.set([{ id: "1", content: "da A", status: "pending", priority: "low" }]);
    expect(sessionB.context.todos.get()).toEqual([]);
    const idA = sessionA.context.backgroundTasks.startCommand("sleep 5", dirA, 60_000);
    expect(sessionA.context.backgroundTasks.list().map((t) => t.id)).toContain(idA);
    expect(sessionB.context.backgroundTasks.list()).toEqual([]);
    await sessionA.killAllBackgroundTasks();
    const regA = new SubagentRegistry();
    const regB = new SubagentRegistry();
    expect(regA).not.toBe(regB);
  });

  test("subagente recebe o cwd (worktree) nas ferramentas e no prompt", async () => {
    const dir = tempDir();
    const subdir = join(dir, "worktree");
    await runBuiltin("create_directory", { path: subdir }, { cwd: dir });
    const prompt = await buildSubagentSystemPrompt("coder", "x", undefined, undefined, undefined, undefined, subdir);
    expect(prompt).toContain(`Diretório de trabalho: ${subdir.replaceAll("\\", "/")}`);

    const bodies: { messages: { role: string; content?: string }[] }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push((await req.json()) as (typeof bodies)[number]);
        if (bodies.length === 1) {
          const args = JSON.stringify({ command: "pwd" });
          return sse([toolCallChunk(0, "c1", "execute_command", args), chunk({}, "tool_calls")]);
        }
        return sse([chunk({ content: "fim" }, "stop")]);
      },
    });
    try {
      const subagents = new SubagentRegistry();
      const backgroundTasks = new BackgroundTasks();
      const config: AppConfig = { ...CONFIG, baseURL: `http://127.0.0.1:${server.port}/v1` };
      const res = await runSubagentTask({
        config,
        description: "pwd no worktree",
        prompt: "rode pwd",
        role: "coder",
        cwd: subdir,
        subagents,
        backgroundTasks,
      });
      expect(res).toContain("fim");
      const toolMessage = bodies[1]!.messages.find((m) => m.role === "tool");
      expect(toolMessage?.content).toContain(subdir);
    } finally {
      server.stop(true);
    }
  });
});

describe("Fase 3: steering e wakeup", () => {
  test("mensagem digitada durante o turno entra no próximo passo via takeSteering", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const received: string[] = [];
    const session = new AgentSession(CONFIG, {}, {
      stream: async function* (opts) {
        started();
        await gate;
        received.push(...(opts.takeSteering?.() ?? []));
        yield { type: "done", content: "fim", reasoning: "", messages: [{ role: "assistant", content: "fim" }] };
      },
    });
    const turn = session.send("pedido inicial");
    await ready;
    expect(session.steer("ajuste no rumo")).toBe(true);
    expect(session.steer("   ")).toBe(false);
    release();
    await turn;
    expect(received).toEqual(["ajuste no rumo"]);
    expect(session.getState().messages.map((m) => m.content)).toEqual(["pedido inicial", "ajuste no rumo", "fim"]);
    expect(session.steer("depois do fim")).toBe(false);
    await session.close();
  });

  test("llm injeta o steering no histórico do próximo passo", async () => {
    const bodies: { messages: { role: string; content?: string }[] }[] = [];
    let request = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push((await req.json()) as (typeof bodies)[number]);
        request++;
        if (request === 1) return sse([toolCallChunk(0, "c1", "read_file"), chunk({}, "tool_calls")]);
        return sse([chunk({ content: "fim" }, "stop")]);
      },
    });
    const queue: string[] = [];
    try {
      for await (const _ of streamChat({
        config: { ...CONFIG, baseURL: `http://127.0.0.1:${server.port}/v1` },
        messages: [{ role: "user", content: "faça" }],
        tools: [{ server: "builtin", name: "read_file", description: "r", inputSchema: { type: "object" }, concurrencySafe: true }],
        reasoning: "none",
        executeTool: async () => {
          queue.push("mude para o arquivo b");
          return { result: "ok", isError: false };
        },
        takeSteering: () => queue.splice(0),
      })) {
        /* consume */
      }
      const sent = bodies[1]!.messages;
      expect(sent.some((m) => m.role === "user" && m.content === "mude para o arquivo b")).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("tarefa em background que termina acorda o agente quando ocioso", async () => {
    const session = new AgentSession(CONFIG, {}, { stream: async function* () { yield { type: "done", content: "", reasoning: "", messages: [] }; } });
    await session.start();
    const wakeups: string[] = [];
    const stop = session.onWakeup((text) => wakeups.push(text));
    try {
      const tasks = session.context.backgroundTasks;
      tasks.register({ id: "t1", type: "subagent", description: "build", status: "running", startedAt: new Date().toISOString() });
      tasks.settle("t1", "completed", "resultado-42");
      expect(await until(() => wakeups.length > 0)).toBe(true);
      expect(wakeups[0]).toContain("Mensagem automática do siliconflower, não do usuário");
      expect(wakeups[0]).toContain("resultado-42");
      expect(wakeups[0]).toContain("concluída");
      expect(session.getState().backgroundTasks).toEqual([]);
    } finally {
      stop();
      await session.close();
    }
  });

  test("tarefa que termina durante o turno é injetada como steering", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const received: string[] = [];
    const session = new AgentSession(CONFIG, {}, {
      stream: async function* (opts) {
        started();
        await gate;
        received.push(...(opts.takeSteering?.() ?? []));
        yield { type: "done", content: "fim", reasoning: "", messages: [{ role: "assistant", content: "fim" }] };
      },
    });
    await session.start();
    const turn = session.send("comece");
    await ready;
    session.context.backgroundTasks.register({ id: "t2", type: "command", description: "Comando: echo", status: "running", startedAt: new Date().toISOString() });
    session.context.backgroundTasks.settle("t2", "completed", "saida-7");
    expect(await until(() => session.getState().backgroundTasks.length === 0)).toBe(true);
    // give the async wakeup (knownSecrets) a moment to reach the steering queue
    await Bun.sleep(30);
    release();
    await turn;
    expect(received.some((t) => t.includes("saida-7"))).toBe(true);
    await session.close();
  });
});

describe("Fase 3: compactação semântica", () => {
  test("separa turnos recentes num limite seguro e monta o resumo estruturado", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "primeiro pedido" },
      { role: "assistant", content: "resposta antiga" },
      { role: "user", content: "segundo pedido" },
      { role: "assistant", content: "resposta recente" },
    ];
    const split = splitHistoryForCompaction(messages, 20_000);
    expect(split?.cutIndex).toBe(2);
    expect(split?.oldMessages.length).toBe(2);
    expect(split?.recentMessages[0]!.content).toBe("segundo pedido");
    expect(buildCompactionTranscript(split!.oldMessages)).toContain("primeiro pedido");
    const summary = buildSummaryMessage("## Objetivo\nFazer X", 2);
    expect(summary.role).toBe("user");
    expect(summary.content).toContain("compactação semântica");
    expect(summary.content).toContain("## Objetivo");
  });

  test("ao passar de 80% do orçamento, o turno começa com o resumo do LLM e preserva o turno recente", async () => {
    const seen: ChatMessage[][] = [];
    const summarized: number[] = [];
    const big1 = `TURNO1_MARCA ${"a".repeat(32_000)}`;
    const big2 = `TURNO2_MARCA ${"b".repeat(32_000)}`;
    const answers = [big1, big2, "fim"];
    let turn = 0;
    const session = new AgentSession({ ...CONFIG, contextTokens: 8000 }, {}, {
      stream: async function* (opts) {
        seen.push(opts.messages);
        const content = answers[turn++] ?? "fim";
        yield { type: "text", text: content };
        yield { type: "done", content, reasoning: "", messages: [{ role: "assistant", content }] };
      },
      summarize: async (opts) => {
        summarized.push(opts.messages.length);
        return "## Objetivo\nRESUMO_ESTRUTURADO";
      },
    });
    try {
      await session.send("pedido um");
      await session.send("pedido dois");
      await session.send("pedido três");
      expect(summarized.length).toBeGreaterThanOrEqual(1);
      expect(summarized[0]).toBe(2);
      const third = seen[2]!;
      expect(third[0]!.content).toContain("compactação semântica");
      expect(third[0]!.content).toContain("RESUMO_ESTRUTURADO");
      const joined = JSON.stringify(third);
      expect(joined).not.toContain("TURNO1_MARCA");
      expect(joined).toContain("TURNO2_MARCA");
      expect(third.at(-1)).toMatchObject({ role: "user", content: "pedido três" });
    } finally {
      await session.close();
    }
  });

  test("/compact usa resumo semântico e cai para a compactação determinística", async () => {
    const makeSession = (summarize: () => Promise<string | undefined>) => {
      let call = 0;
      return new AgentSession({ ...CONFIG, contextTokens: 8000 }, {}, {
        stream: async function* () {
          call++;
          const content = call === 1 ? `ANTIGO ${"x".repeat(20_000)}` : `RECENTE ${"y".repeat(20_000)}`;
          yield { type: "done", content, reasoning: "", messages: [{ role: "assistant", content }] };
        },
        summarize: async () => summarize(),
      });
    };

    const semanticSession = makeSession(async () => "## Objetivo\nRESUMO");
    await semanticSession.send("a");
    await semanticSession.send("b");
    const semantic = await semanticSession.compact();
    expect(semantic.compacted).toBe(true);
    expect(semantic.method).toBe("semantic");
    expect(semantic.messagesAfter).toBeLessThan(semantic.messagesBefore);

    const fallbackSession = makeSession(async () => undefined);
    await fallbackSession.send("a");
    await fallbackSession.send("b");
    const fallback = await fallbackSession.compact();
    expect(fallback.compacted).toBe(true);
    expect(fallback.method).toBe("deterministic");
    expect(fallback.tokensAfter).toBeLessThan(fallback.tokensBefore);

    // The CLI command prints the result of session.compact().
    const cliSession = makeSession(async () => "## Objetivo\nRESUMO");
    await cliSession.send("a");
    await cliSession.send("b");
    let output = "";
    const slash = await handleSlashCommand("/compact", {
      session: cliSession,
      write: (t) => { output += t; },
      clearScreen: () => {},
      styler: createStyler(false),
    });
    expect(slash).toBe("handled");
    expect(output).toContain("Histórico compactado");
    await semanticSession.close();
    await fallbackSession.close();
    await cliSession.close();
  });

  test("/compact numa janela de 1M resume quase tudo e mantém só os últimos pedidos", async () => {
    const run = async (summary: string | undefined) => {
      let call = 0;
      let summarized = 0;
      const session = new AgentSession({ ...CONFIG, contextTokens: 800_000 }, {}, {
        stream: async function* () {
          const content = `RESPOSTA_${++call}. ${"x".repeat(14_000)}`;
          yield { type: "done", content, reasoning: "", messages: [{ role: "assistant", content }] };
        },
        summarize: async (opts) => {
          summarized = opts.messages.length;
          return summary;
        },
      });
      try {
        for (let i = 1; i <= 20; i++) await session.send(`pedido ${i}`);
        return { res: await session.compact(), summarized };
      } finally {
        await session.close();
      }
    };

    const semantic = await run("## Objetivo\nRESUMO");
    expect(semantic.res.method).toBe("semantic");
    expect(semantic.summarized).toBeGreaterThanOrEqual(30); // of 40 messages
    expect(semantic.summarized).toBeLessThan(40); // the last requests stay whole
    expect(semantic.res.tokensAfter).toBeLessThan(semantic.res.tokensBefore * 0.3);

    const fallback = await run(undefined);
    expect(fallback.res.method).toBe("deterministic");
    expect(fallback.res.tokensAfter).toBeLessThanOrEqual(fallback.res.tokensBefore * 0.6);
  }, 90_000);

  test("um resumo que falha não é pedido de novo a cada mensagem", async () => {
    const tries: number[] = [];
    let turn = 0;
    const allowed: (boolean | undefined)[] = [];
    const session = new AgentSession({ ...CONFIG, contextTokens: 8000 }, {}, {
      stream: async function* (opts) {
        allowed.push(opts.semanticCompaction);
        const content = "x".repeat(40_000);
        yield { type: "done", content, reasoning: "", messages: [{ role: "assistant", content }] };
      },
      summarize: async () => {
        tries.push(turn);
        return undefined;
      },
    });
    try {
      for (turn = 1; turn <= 9; turn++) await session.send(`pedido ${turn}`);
      // Waits 1, then 2, then 4 turns.
      expect(tries).toEqual([3, 5, 8]); // the history only nears the budget on turn 3
      // Where it failed or is waiting, llm.ts does not ask again in the same turn.
      expect(allowed).toEqual([true, true, ...Array(7).fill(false)]);
      await session.compact();
      expect(tries.length).toBe(4);
    } finally {
      await session.close();
    }
  });

  test("resposta cortada: run devolve ok false, o motivo e o texto parcial", async () => {
    const session = new AgentSession(CONFIG, {}, {
      stream: async function* () {
        const content = "metade\n\n[Resposta interrompida: caiu]";
        yield { type: "done", content, reasoning: "", messages: [{ role: "assistant", content }], incomplete: "Resposta interrompida: caiu" };
      },
    });
    let out = "";
    try {
      const result = await runTurn(session, { prompt: "oi" }, { out: (t) => { out += t; }, err: () => {} });
      expect(result).toMatchObject({ ok: false, cancelled: false, error: "Resposta interrompida: caiu" });
      expect(result.text).toContain("metade");
      expect(out).toContain("metade");
    } finally {
      await session.close();
    }
  });

  test("num pedido único e longo, resume os passos antigos e mantém o pedido, os ajustes e os pares de ferramenta", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "PEDIDO" }];
    for (let i = 0; i < 20; i++) {
      messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }] });
      messages.push({ role: "tool", toolCallId: `c${i}`, content: "x".repeat(5000) });
      if (i === 3) messages.push({ role: "user", content: "AJUSTE", steering: true });
    }
    const split = splitHistoryForCompaction(messages, 20_000)!;
    expect(split.keptRequests.map((m) => m.content)).toEqual(["PEDIDO", "AJUSTE"]);
    expect(split.recentMessages[0]!.role).toBe("assistant");
    expect(split.oldMessages.at(-1)!.role).toBe("tool");
    expect(split.recentMessages.length).toBeGreaterThanOrEqual(2);
    // The next compaction finds the same request again, now after the summary.
    const next = [buildSummaryMessage("S", 10), ...split.keptRequests, ...messages.slice(1).filter((m) => !m.steering)];
    expect(splitHistoryForCompaction(next, 20_000)!.keptRequests.map((m) => m.content)).toEqual(["PEDIDO", "AJUSTE"]);
  });

  test("o resumo anterior entra inteiro na compactação seguinte", () => {
    const earlier = buildSummaryMessage(`${"a".repeat(9000)} PENDENCIA_FINAL`, 10);
    expect(buildCompactionTranscript([earlier])).toContain("PENDENCIA_FINAL");
  });
});

describe("Fase 3: WorkspaceRuntime e MCP quente", () => {
  const serverScript = (dir: string) => {
    const file = join(dir, "pid-server.ts");
    const sdk = join(import.meta.dir, "..", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");
    writeFileSync(
      file,
      `
import { McpServer } from ${JSON.stringify(join(sdk, "server", "mcp.js"))};
import { StdioServerTransport } from ${JSON.stringify(join(sdk, "server", "stdio.js"))};
const server = new McpServer({ name: "pid", version: "1.0.0" });
server.registerTool("pid", { description: "pid do servidor" }, async () => ({ content: [{ type: "text", text: String(process.pid) }] }));
await server.connect(new StdioServerTransport());
`
    );
    return file;
  };

  test("ensureMcp reaproveita conexões quentes do mesmo workspace", async () => {
    const dir = tempDir();
    const script = serverScript(dir);
    const runtime = new WorkspaceRuntime(dir);
    try {
      const servers = { local: { command: process.execPath, args: ["run", script] } };
      const first = await runtime.ensureMcp(servers);
      expect(first.connected).toBe(true);
      const tool = runtime.mcp.allTools().find((t) => t.originalName === "pid")!;
      const pid1 = Number((await runtime.mcp.callTool(tool.name, {})).result);
      const second = await runtime.ensureMcp(servers);
      expect(second.connected).toBe(false);
      const pid2 = Number((await runtime.mcp.callTool(tool.name, {})).result);
      expect(pid2).toBe(pid1);
    } finally {
      await runtime.close();
    }
  }, 30_000);

  test("siliconflower mcp em processo reutiliza os MCPs quentes entre asks", async () => {
    const dir = tempDir();
    const script = serverScript(dir);
    const config: AppConfig = {
      ...CONFIG,
      baseURL: "http://127.0.0.1:9/v1",
      mcpServers: { local: { command: process.execPath, args: ["run", script] } },
    };
    const pids: string[] = [];
    const fakeStream = async function* (opts: ChatOptions): AsyncGenerator<StreamEvent> {
      const tool = opts.tools.find((t) => t.originalName === "pid");
      if (!tool) throw new Error("ferramenta pid não oferecida");
      const r = await opts.executeTool(tool.name, {});
      pids.push(r.result);
      yield { type: "text", text: r.result };
      yield { type: "done", content: r.result, reasoning: "", messages: [{ role: "assistant", content: r.result }] };
    };
    const server = createMcpServer({ cwd: dir, config, stream: fakeStream });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "teste", version: "1" });
    await client.connect(clientSide);
    try {
      const first = await client.callTool({ name: "ask", arguments: { message: "um" } });
      const second = await client.callTool({ name: "ask", arguments: { message: "dois" } });
      expect(first.isError).toBe(false);
      expect(second.isError).toBe(false);
      expect(pids.length).toBe(2);
      expect(Number(pids[0])).toBeGreaterThan(0);
      expect(pids[1]).toBe(pids[0]);
    } finally {
      await server.stopRuns?.();
      await client.close();
    }
  }, 30_000);
});
