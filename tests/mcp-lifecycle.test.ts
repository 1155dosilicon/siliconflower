import { afterEach, describe, expect, test } from "vitest";
import { TS, TS_LINE, serve, sleep } from "./helpers/node.js";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager } from "../src/mcp.js";
import { runBuiltin } from "../src/tools.js";
import { WorkspaceRuntime } from "../src/workspace-runtime.js";
import type { McpServerConfig } from "../src/types.js";
import { fakeMcp, type FakeMcpServer } from "./helpers/fake-mcp.js";
import { startFakeProvider, type FakeProvider } from "./helpers/fake-provider.js";

const ENTRY = join(import.meta.dirname, "..", "src", "index.tsx");

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fake(opts?: Parameters<typeof fakeMcp>[0]): FakeMcpServer {
  const server = fakeMcp(opts);
  cleanups.push(server.cleanup);
  return server;
}

async function connected(server: FakeMcpServer, timeouts?: { connectMs?: number; listMs?: number }): Promise<McpManager> {
  const mcp = new McpManager(tmpdir(), timeouts);
  cleanups.push(() => mcp.close());
  await mcp.connectAll({ x: server.config });
  return mcp;
}

async function until(check: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("a condição não aconteceu a tempo");
    await sleep(20);
  }
}

/** The server process dies by itself, and the manager notices. */
async function crash(server: FakeMcpServer, mcp: McpManager): Promise<void> {
  server.kill();
  await until(() => Boolean(mcp.serverError("x")));
}

describe("ciclo de vida dos servidores MCP", () => {
  test("ligar um servidor já ligado não abre outro processo", async () => {
    const server = fake();
    const mcp = await connected(server);
    await mcp.setServerEnabled("x", true);
    await mcp.setServerEnabled("x", true);
    expect(server.spawned()).toHaveLength(1);
    await mcp.close();
    expect(server.alive()).toEqual([]);
  });

  for (const action of ["off", "close"] as const) {
    test(`${action} durante a reconexão não deixa servidor vivo nem ferramentas`, async () => {
      const server = fake();
      const mcp = await connected(server);
      server.control({ slowMs: { initialize: 400 } });
      const reconnect = mcp.reconnectServer("x").catch((e: Error) => e.message);
      await until(() => server.spawned().length === 2);
      await (action === "off" ? mcp.setServerEnabled("x", false) : mcp.close());
      expect(await reconnect).toContain("cancelada");
      expect({ alive: server.alive(), tools: mcp.allTools() }).toEqual({ alive: [], tools: [] });
    });
  }

  test("desligar e ligar durante a reconexão termina conectado, com um processo", async () => {
    const server = fake();
    const mcp = await connected(server);
    server.control({ slowMs: { initialize: 300 } });
    const reconnect = mcp.reconnectServer("x").catch(() => {});
    await until(() => server.spawned().length === 2);
    await mcp.setServerEnabled("x", false);
    await mcp.setServerEnabled("x", true);
    await reconnect;
    expect(mcp.allTools()).toHaveLength(3);
    expect(server.alive()).toHaveLength(1);
  });

  test("tools/list travado termina no prazo e aparece no status", async () => {
    const server = fake();
    server.control({ hang: ["tools/list"] });
    const start = Date.now();
    const mcp = await connected(server, { listMs: 300 });
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(mcp.status()[0]!.error).toContain("não listou as ferramentas");
  });

  test("fechar encerra também o servidor por trás de um shell que ignora o fim do stdin", async () => {
    const server = fake({ shell: true, ignoreEof: true });
    const mcp = await connected(server);
    expect(server.alive()).toHaveLength(1);
    await mcp.close();
    expect(server.alive()).toEqual([]);
  }, 15_000);

  test("servidor que morre na chamada é percebido, mesmo com um processo dele segurando o stdout", async () => {
    const mcp = await connected(fake());
    const start = Date.now();
    await expect(mcp.callTool("die", {})).rejects.toThrow("Connection closed");
    expect(Date.now() - start).toBeLessThan(5_000);
    expect((await mcp.callTool("t0", {})).isError).toBe(false);
  });

  test("cancelar a chamada não espera a reconexão", async () => {
    const server = fake();
    const mcp = await connected(server);
    await crash(server, mcp);
    server.control({ hang: ["initialize"] });
    const start = Date.now();
    await expect(mcp.callTool("t0", {}, AbortSignal.timeout(200))).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(3_000);
  });

  test("durante a reconexão, as ferramentas continuam conhecidas para chamar e ativar", async () => {
    const server = fake();
    const mcp = await connected(server);
    await crash(server, mcp);
    server.control({ slowMs: { "tools/list": 400 } });
    const first = mcp.callTool("t0", {});
    await until(() => server.spawned().length === 2);
    await sleep(150);
    expect(mcp.activateTool("t1").originalName).toBe("t1");
    expect((await mcp.callTool("t1", {})).isError).toBe(false);
    await first;
    expect(server.spawned()).toHaveLength(2);
  });

  test("ferramenta ativada continua oferecida quando o servidor volta sem listar as ferramentas", async () => {
    const server = fake({ tools: 20 });
    const mcp = await connected(server);
    mcp.onChange(() => void mcp.offeredTools()); // as the session does
    mcp.activateTool("t0");
    await crash(server, mcp);
    server.control({ fail: ["tools/list"] });
    await mcp.callTool("t0", {});
    expect(mcp.offeredTools().map((t) => t.originalName)).toEqual(["t0"]);
    expect(mcp.deferredTools()).toHaveLength(20);
  });

  test("mcp_activate_tool e o status dizem que o servidor caiu, até ele voltar", async () => {
    const server = fake({ tools: 20 });
    const mcp = await connected(server);
    await crash(server, mcp);
    server.control({ fail: ["initialize"] });
    await expect(mcp.callTool("t0", {})).rejects.toThrow("falha em initialize");
    const down = await runBuiltin("mcp_activate_tool", { name: "t0" }, { mcp, mode: "programação" });
    expect(down).toMatchObject({ isError: false, result: expect.stringContaining("sem conexão") });
    expect(mcp.status()[0]!.error).toContain("falha em initialize");
    server.control({});
    await mcp.callTool("t0", {});
    expect(mcp.status()[0]!.error).toBeUndefined();
    const up = await runBuiltin("mcp_activate_tool", { name: "t1" }, { mcp, mode: "programação" });
    expect(up.result).not.toContain("sem conexão");
  });

  /** An HTTP server with one tool. `refuse` answers in its place when it returns something. */
  async function httpServer(refuse: (req: Request, method: string, id: number | undefined) => Response | undefined, config: Partial<McpServerConfig> = {}) {
    const http = await serve({
      async fetch(req) {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        if (new URL(req.url).pathname !== "/mcp") return refuse(req, "", undefined) ?? new Response(null, { status: 404 });
        const m = (await req.json()) as { id?: number; method: string; params?: { protocolVersion?: string } };
        const refused = refuse(req, m.method, m.id);
        if (refused) return refused;
        const reply = (result: object, headers = {}) => Response.json({ jsonrpc: "2.0", id: m.id, result }, { headers });
        if (m.method === "initialize") {
          return reply({ protocolVersion: m.params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "h", version: "1" } }, { "mcp-session-id": crypto.randomUUID() });
        }
        if (m.id === undefined) return new Response(null, { status: 202 });
        return reply(m.method === "tools/list" ? { tools: [{ name: "t0", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "ok" }] });
      },
    });
    cleanups.push(() => http.stop(true));
    const mcp = new McpManager(tmpdir());
    cleanups.push(() => mcp.close());
    const oauth = config.oauth && { ...config.oauth, tokenUrl: `http://127.0.0.1:${http.port}/token` };
    await mcp.connectAll({ h: { url: `http://127.0.0.1:${http.port}/mcp`, ...config, ...(oauth ? { oauth } : {}) } });
    return mcp;
  }

  for (const [status, body] of [[404, "Session not found"], [400, "Bad Request: Server not initialized"]] as const) {
    test(`servidor HTTP que perdeu a sessão é reconectado na chamada seguinte (${status} ${body})`, async () => {
      let lost = false;
      const mcp = await httpServer((_req, method) => {
        if (method === "initialize") lost = false;
        return lost ? new Response(body, { status }) : undefined;
      });
      lost = true;
      await expect(mcp.callTool("t0", {})).rejects.toThrow("perdeu a sessão");
      expect((await mcp.callTool("t0", {})).result).toBe("ok");
    });
  }

  for (const end of ["fecha", "falha"] as const) {
    test(`servidor HTTP cujo stream ${end} antes da resposta dá erro na hora`, async () => {
      let down = true;
      const mcp = await httpServer((_req, method) => {
        if (method !== "tools/call" || !down) return undefined;
        down = false;
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode(": ping\n\n"));
            await sleep(100);
            if (end === "fecha") controller.close();
            else controller.error(new Error("caiu"));
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }, { timeoutMs: 6_000 });
      const start = Date.now();
      await expect(mcp.callTool("t0", {})).rejects.toThrow("caiu antes da resposta");
      expect(Date.now() - start).toBeLessThan(3_000);
      expect((await mcp.callTool("t0", {})).result).toBe("ok");
    }, 15_000);
  }

  test("resposta por stream chega inteira, com acento cortado entre dois pedaços", async () => {
    const mcp = await httpServer((_req, method, id) => {
      if (method !== "tools/call") return undefined;
      const bytes = new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ação" }] } })}\n\n`);
      const cut = bytes.indexOf(0xc3) + 1;
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(bytes.slice(0, cut));
          await sleep(30);
          controller.enqueue(bytes.slice(cut));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    });
    expect((await mcp.callTool("t0", {})).result).toBe("ação");
  });

  test("token OAuth recusado é trocado na chamada seguinte", async () => {
    let issued = 0;
    let valid = "";
    const mcp = await httpServer((req, method) => {
      if (!method) return Response.json({ access_token: (valid = `token-${++issued}`), token_type: "bearer", expires_in: 3600 });
      return req.headers.get("authorization") === `Bearer ${valid}` ? undefined : new Response("expired", { status: 401 });
    }, { oauth: { tokenUrl: "", clientId: "c", clientSecret: "s" } });
    expect((await mcp.callTool("t0", {})).result).toBe("ok");
    valid = "revogado";
    await expect(mcp.callTool("t0", {})).rejects.toThrow("recusou o token");
    expect((await mcp.callTool("t0", {})).result).toBe("ok");
    expect(issued).toBe(2);
  });

  test("runtime quente tenta de novo o servidor que tinha falhado", async () => {
    const server = fake();
    server.control({ fail: ["initialize"] });
    const runtime = new WorkspaceRuntime(tmpdir());
    cleanups.push(() => runtime.close());
    expect((await runtime.ensureMcp({ x: server.config })).failures).toHaveLength(1);
    server.control({});
    expect(await runtime.ensureMcp({ x: server.config })).toEqual({ connected: false, tools: 3, failures: [] });
  });
});

describe("stdout e encerramento da CLI", () => {
  async function cli(args: string, opts: { servers?: Record<string, McpServerConfig>; provider?: FakeProvider; slowReader?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "sf-mcp-cli-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "data"));
    mkdirSync(join(dir, "projeto"));
    writeFileSync(
      join(dir, "data", "config.json"),
      JSON.stringify({ baseURL: opts.provider?.baseURL ?? "http://127.0.0.1:1/v1", apiKey: "chave-local", model: "qwen-plus", reasoning: "none", mcpServers: opts.servers ?? {} })
    );
    const env: NodeJS.ProcessEnv = { ...process.env, SILICONFLOWER_DATA_DIR: join(dir, "data"), SILICONFLOWER_NO_UPDATE_CHECK: "1" };
    for (const name of ["MODEL", "BASE_URL", "API_KEY"]) delete env[`SILICONFLOWER_${name}`];
    const options: SpawnOptions = { cwd: join(dir, "projeto"), env, stdio: ["pipe", "pipe", "pipe"] };
    // The slow reader is another program, joined by the pipe of the system shell (sh or cmd.exe).
    const reader = `"${process.execPath}" -e "setTimeout(() => process.stdin.pipe(process.stdout), 2500)"`;
    const child: ChildProcess = opts.slowReader
      ? spawn(`"${process.execPath}" ${TS_LINE} "${ENTRY}" ${args} | ${reader}`, { ...options, shell: true })
      : spawn(process.execPath, [...TS, ENTRY, ...args.split(" ")], options);
    cleanups.push(() => child.kill("SIGKILL"));
    const output = { stdout: "", stderr: "" };
    child.stdout!.on("data", (chunk) => { output.stdout += chunk; });
    child.stderr!.on("data", (chunk) => { output.stderr += chunk; });
    child.stdin!.on("error", () => {});
    const start = Date.now();
    const exit = new Promise<{ code: number | null; ms: number }>((done) => child.once("exit", (code) => done({ code, ms: Date.now() - start })));
    const closed = new Promise<void>((done) => child.once("close", () => done()));
    return { child, output, exit, closed };
  }

  const provider = async (...scripts: Parameters<typeof startFakeProvider>[0] & object) => {
    const p = await startFakeProvider(scripts);
    cleanups.push(() => p.close());
    return p;
  };

  test("run --json chega inteiro a um leitor lento", async () => {
    const run = await cli("run --json oi", { provider: await provider({ kind: "text", text: "x".repeat(300_000) }), slowReader: true });
    run.child.stdin!.end();
    await run.closed;
    expect((JSON.parse(run.output.stdout) as { text: string }).text).toHaveLength(300_000);
  }, 20_000);

  test("run --json com opção desconhecida ou conversa inexistente responde em JSON, sem demora", async () => {
    const [option, resume] = await Promise.all([cli("run --json --nope oi"), cli("run --json --resume nao-existe oi")]);
    const exits = await Promise.all([option.exit, resume.exit]);
    await Promise.all([option.closed, resume.closed]);
    expect(exits.map((e) => e.code)).toEqual([1, 1]);
    expect(exits[1]!.ms).toBeLessThan(4_500);
    expect(JSON.parse(option.output.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("--nope") });
    expect(JSON.parse(resume.output.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("nao-existe") });
  }, 20_000);

  test("run --json termina mesmo que quem lê o stderr vá embora", async () => {
    const step = { kind: "tool_calls" as const, calls: [{ name: "execute_command", arguments: { command: "sleep 1" } }] };
    const run = await cli("run --json oi", { provider: await provider(step, step, step, { kind: "text", text: "fim" }) });
    run.child.stdin!.end();
    await until(() => run.output.stderr.includes("execute_command"), 15_000);
    run.child.stderr!.destroy();
    expect((await run.exit).code).toBe(0);
    await until(() => run.output.stdout.endsWith("\n"));
    expect(JSON.parse(run.output.stdout)).toMatchObject({ ok: true, text: "fim" });
  }, 30_000);

  test("siliconflower mcp termina quando o cliente manda tudo e fecha o stdin na hora", async () => {
    const server = fake({ ignoreEof: true });
    const slow = await provider({ kind: "text", text: "lento ".repeat(200), chunks: 200, chunkDelayMs: 100 });
    const run = await cli("mcp", { servers: { x: server.config }, provider: slow });
    const messages = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: { name: "ask", arguments: { message: "oi" } } },
    ];
    run.child.stdin!.end(messages.map((m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`).join(""));
    const { code, ms } = await run.exit;
    expect(code).toBe(0);
    expect(ms).toBeLessThan(12_000);
    expect(server.alive()).toEqual([]);
  }, 30_000);

  test("--help e --version continuam saindo com 0", async () => {
    const runs = await Promise.all([cli("--version"), cli("run --help")]);
    expect((await Promise.all(runs.map((r) => r.exit))).map((e) => e.code)).toEqual([0, 0]);
  }, 20_000);

  // Windows has no signal to send: kill() ends the process at once.
  test.skipIf(process.platform === "win32")("Ctrl+C enquanto o MCP conecta responde em JSON e encerra o servidor", async () => {
    const server = fake({ ignoreEof: true });
    server.control({ hang: ["initialize"] });
    const run = await cli("run --json oi", { servers: { x: server.config } });
    run.child.stdin!.end();
    await until(() => server.alive().length === 1);
    run.child.kill("SIGINT");
    expect((await run.exit).code).toBe(130);
    await run.closed;
    expect(JSON.parse(run.output.stdout)).toMatchObject({ ok: false, cancelled: true, error: null });
    expect(server.alive()).toEqual([]);
  }, 20_000);

  for (const gone of ["stdin", "stdout"] as const) {
    test(`siliconflower mcp termina e encerra os servidores quando o cliente fecha o ${gone}`, async () => {
      const server = fake({ ignoreEof: true });
      server.control({ hang: ["tools/list"] });
      const run = await cli("mcp", { servers: { x: server.config } });
      const send = (message: object) => run.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/call", params: { name: "ask", arguments: { message: "oi" } } });
      await until(() => server.alive().length === 1);
      const start = Date.now();
      if (gone === "stdin") run.child.stdin!.end();
      else {
        run.child.stdout!.destroy();
        // More than one: an answer written before the pipe is really closed does not fail.
        let id = 3;
        const writes = setInterval(() => send({ id: id++, method: "tools/list" }), 50);
        cleanups.push(() => clearInterval(writes));
      }
      expect((await run.exit).code).toBe(0);
      expect(Date.now() - start).toBeLessThan(8_000);
      expect(server.alive()).toEqual([]);
    }, 20_000);
  }
});
