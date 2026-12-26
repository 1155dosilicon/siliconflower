import { afterAll, describe, expect, test } from "vitest";
import { TS, importPath } from "./helpers/node.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager, qualifyMcpToolName } from "../src/mcp.js";
import {
  DiagnosticsStore,
  collectDiagnostics,
  diagnosticsFeedback,
  languagesCoveredByMcp,
  resetDiagnosticsState,
} from "../src/services/diagnostics.js";
import { languageForFile, type LspManager } from "../src/services/lsp.js";
import type { McpTool, ToolResult } from "../src/types.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-fase11-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------- B07: MCP reconnect ------------------------------- */

interface FakeConnectedServer {
  name: string;
  config: Record<string, unknown>;
  client: { callTool: (params: { name: string; arguments?: unknown }) => Promise<unknown> };
  transport: { close: () => Promise<void> };
  tools: McpTool[];
  resources: unknown[];
  prompts: unknown[];
  stderrLines: string[];
  closed: boolean;
}

function lspDiagnosticsTool(server = "anvil"): McpTool {
  return {
    server,
    name: qualifyMcpToolName(server, "lsp_diagnostics"),
    originalName: "lsp_diagnostics",
    inputSchema: { type: "object", properties: { file: { type: "string" } } },
  };
}

describe("B07: reconnect concorrente do MCP", () => {
  test("chamadas concorrentes compartilham uma única tentativa de reconexão", async () => {
    const tool = lspDiagnosticsTool();
    let transportCloses = 0;
    let connects = 0;
    let toolCalls = 0;
    const created: FakeConnectedServer[] = [];
    const oldServer: FakeConnectedServer = {
      name: "anvil",
      config: {},
      client: {
        callTool: async () => {
          toolCalls++;
          return { content: [{ type: "text", text: "old" }] };
        },
      },
      transport: {
        close: async () => {
          transportCloses++;
        },
      },
      tools: [tool],
      resources: [],
      prompts: [],
      stderrLines: [],
      closed: true,
    };
    const mcp = new McpManager();
    const priv = mcp as unknown as {
      servers: Map<string, FakeConnectedServer>;
      connect: (name: string, cfg: Record<string, unknown>) => Promise<void>;
    };
    priv.servers.set("anvil", oldServer);
    priv.connect = async (name, cfg) => {
      connects++;
      // Keep the attempt in flight long enough for the other callers to join it.
      await new Promise((r) => setTimeout(r, 30));
      const fresh: FakeConnectedServer = {
        name,
        config: cfg,
        client: {
          callTool: async () => {
            toolCalls++;
            return { content: [{ type: "text", text: "fresh" }] };
          },
        },
        transport: {
          close: async () => {
            transportCloses++;
          },
        },
        tools: [tool],
        resources: [],
        prompts: [],
        stderrLines: [],
        closed: false,
      };
      created.push(fresh);
      priv.servers.set(name, fresh);
    };

    const [a, b] = await Promise.all([
      mcp.callTool(tool.name, { file: "a.rs" }),
      mcp.callTool(tool.name, { file: "b.rs" }),
      mcp.reconnectServer("anvil"),
    ]);
    expect(a).toMatchObject({ result: "fresh", isError: false });
    expect(b).toMatchObject({ result: "fresh", isError: false });
    // One connect(), one close() of the dead transport, one fresh client in `servers`.
    expect(connects).toBe(1);
    expect(created).toHaveLength(1);
    expect(transportCloses).toBe(1);
    expect(toolCalls).toBe(2);
    expect(priv.servers.get("anvil")).toBe(created[0]);

    // The in-flight entry is cleaned after settling: a later reconnect starts a new attempt.
    await mcp.reconnectServer("anvil");
    expect(connects).toBe(2);
    expect(created).toHaveLength(2);
  });

  test("reconexão que falha limpa a entrada e a próxima chamada tenta de novo", async () => {
    const tool = lspDiagnosticsTool();
    let connects = 0;
    const oldServer: FakeConnectedServer = {
      name: "anvil",
      config: {},
      client: { callTool: async () => ({ content: [] }) },
      transport: { close: async () => {} },
      tools: [tool],
      resources: [],
      prompts: [],
      stderrLines: [],
      closed: true,
    };
    const mcp = new McpManager();
    const priv = mcp as unknown as {
      servers: Map<string, FakeConnectedServer>;
      connect: (name: string, cfg: Record<string, unknown>) => Promise<void>;
    };
    priv.servers.set("anvil", oldServer);
    priv.connect = async (name, cfg) => {
      connects++;
      if (connects === 1) throw new Error("falha temporária");
      priv.servers.set(name, {
        name,
        config: cfg,
        client: { callTool: async () => ({ content: [{ type: "text", text: "fresh" }] }) },
        transport: { close: async () => {} },
        tools: [tool],
        resources: [],
        prompts: [],
        stderrLines: [],
        closed: false,
      });
    };

    const failed = await Promise.allSettled([
      mcp.callTool(tool.name, { file: "a.rs" }),
      mcp.callTool(tool.name, { file: "b.rs" }),
    ]);
    expect(failed.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(connects).toBe(1);

    // The old closed server is still in the map; the next call retries instead of staying stuck.
    const ok = await mcp.callTool(tool.name, { file: "c.rs" });
    expect(ok).toMatchObject({ result: "fresh", isError: false });
    expect(connects).toBe(2);
  });

  test("reconnect concorrente não duplica o processo do servidor MCP", async () => {
    const dir = tempDir();
    const spawnLog = join(dir, "spawns.log");
    const serverFile = join(dir, "mock-server.mts");
    const sdk = join(import.meta.dirname, "..", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");
    writeFileSync(
      serverFile,
      `
import { appendFileSync } from "node:fs";
import { Server } from ${JSON.stringify(importPath(sdk, "server", "index.js"))};
import { StdioServerTransport } from ${JSON.stringify(importPath(sdk, "server", "stdio.js"))};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(importPath(sdk, "types.js"))};

appendFileSync(process.env.SPAWN_LOG, "spawn\\n");
const server = new Server({ name: "mock-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name: "lsp_diagnostics",
    description: "Read-only diagnostics",
    inputSchema: { type: "object", properties: { file: { type: "string" } } },
    annotations: { readOnlyHint: true },
  }],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => ({
  content: [{ type: "text", text: JSON.stringify({ complete: true, diagnostics: [] }) }],
}));
await server.connect(new StdioServerTransport());
`
    );
    const spawnCount = () => readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean).length;
    const mcp = new McpManager(dir);
    try {
      await mcp.connectAll({
        mock: {
          command: process.execPath,
          args: [...TS, serverFile],
          env: { SPAWN_LOG: spawnLog },
          timeoutMs: 30_000,
        },
      });
      expect(spawnCount()).toBe(1);

      // Simulate the server process dying, then fire three parallel tool calls.
      const priv = mcp as unknown as { servers: Map<string, { closed: boolean }> };
      priv.servers.get("mock")!.closed = true;
      const tool = mcp.allTools()[0]!;
      const results = await Promise.all([
        mcp.callTool(tool.name, { file: "a.vue" }),
        mcp.callTool(tool.name, { file: "b.vue" }),
        mcp.callTool(tool.name, { file: "c.vue" }),
      ]);
      expect(results.every((r) => !r.isError)).toBe(true);
      // Initial process + exactly one replacement process (not one per concurrent call).
      expect(spawnCount()).toBe(2);
    } finally {
      await mcp.close();
    }
  }, 30_000);
});

/* --------------------------- B16: diagnostics + MCP --------------------------- */

interface FakeMcpOptions {
  description?: string;
  calls?: string[];
  result?: ToolResult | (() => Promise<ToolResult>);
}

function fakeMcp(opts: FakeMcpOptions = {}): McpManager {
  const tool: McpTool = {
    server: "anvil-unix",
    name: qualifyMcpToolName("anvil-unix", "lsp_diagnostics"),
    originalName: "lsp_diagnostics",
    description: opts.description ?? "1-based LSP diagnostics for a Rust/C/C++ file. Call again if complete false.",
    inputSchema: { type: "object", properties: { file: { type: "string" }, wait_ms: { type: "number" } } },
  };
  return {
    allTools: () => [tool],
    serverInstructions: () => [],
    resolveTool: (name: string) => (name === tool.name || name === "lsp_diagnostics" ? tool : undefined),
    callTool: async (_name: string, args: Record<string, unknown>) => {
      opts.calls?.push(String(args.file ?? ""));
      const r: ToolResult | (() => Promise<ToolResult>) = opts.result ?? {
        result: JSON.stringify({
          complete: true,
          diagnostics: [{ line: 1, col: 1, severity: "error", message: "erro MCP", source: "mcp-lsp", code: "E1" }],
        }),
        isError: false,
      };
      return typeof r === "function" ? r() : r;
    },
  } as unknown as McpManager;
}

function fakeLsp(calls: string[]): LspManager {
  return {
    getDiagnostics: async (filePath: string) => {
      calls.push(filePath);
      return {
        language: "typescript" as const,
        diagnostics: [{ line: 2, column: 1, severity: "error" as const, message: "erro TS" }],
        incomplete: false,
      };
    },
  } as unknown as LspManager;
}

describe("B16: diagnóstico pós-edição em extensões sem idioma mapeado", () => {
  test("consulta o lsp_diagnostics do MCP conectado mesmo quando a extensão não tem idioma nativo", async () => {
    const dir = tempDir();
    const file = join(dir, "Component.vue");
    writeFileSync(file, "<template />\n");
    expect(languageForFile(file)).toBeNull();
    const mcpCalls: string[] = [];
    const lspCalls: string[] = [];
    const mcp = fakeMcp({ calls: mcpCalls });
    // The server declares Rust/C coverage; it must still be asked about an unmapped extension.
    expect([...languagesCoveredByMcp(mcp)].sort()).toEqual(["c", "rust"]);

    const snap = await collectDiagnostics(file, { mcp, lsp: fakeLsp(lspCalls) });
    expect(snap).toMatchObject({ source: "mcp", server: "anvil-unix", file });
    expect(snap?.diagnostics).toHaveLength(1);
    expect(snap?.diagnostics[0]).toMatchObject({
      line: 1,
      column: 1,
      severity: "error",
      message: "erro MCP",
      source: "mcp-lsp",
      code: "E1",
    });
    expect(mcpCalls).toEqual([file]);
    expect(lspCalls).toEqual([]);
  });

  test("extensão sem idioma mapeado não cai no LSP nativo quando o MCP falha", async () => {
    const dir = tempDir();
    const file = join(dir, "component.svelte");
    writeFileSync(file, "<script />\n");
    const mcpCalls: string[] = [];
    const lspCalls: string[] = [];
    const mcp = fakeMcp({ calls: mcpCalls, result: { result: "", isError: true } });
    const snap = await collectDiagnostics(file, { mcp, lsp: fakeLsp(lspCalls) });
    expect(snap).toBeNull();
    expect(mcpCalls).toEqual([file]);
    expect(lspCalls).toEqual([]);
  });

  test("comportamento atual preservado: idioma mapeado usa MCP quando coberto e LSP nativo quando não", async () => {
    const dir = tempDir();
    const rs = join(dir, "main.rs");
    const ts = join(dir, "app.ts");
    writeFileSync(rs, "fn main() {}\n");
    writeFileSync(ts, "const x = 1;\n");
    const mcpCalls: string[] = [];
    const lspCalls: string[] = [];
    const mcp = fakeMcp({ calls: mcpCalls });
    const lsp = fakeLsp(lspCalls);

    const rsSnap = await collectDiagnostics(rs, { mcp, lsp });
    expect(rsSnap?.source).toBe("mcp");
    expect(lspCalls).toEqual([]);

    const tsSnap = await collectDiagnostics(ts, { mcp, lsp });
    expect(tsSnap?.source).toBe("lsp");
    expect(tsSnap?.diagnostics[0]?.message).toBe("erro TS");
    expect(mcpCalls).toEqual([rs]);
    expect(lspCalls).toEqual([ts]);
  });

  test("stores por sessão da Fase 10 continuam valendo para extensão sem idioma mapeado", async () => {
    resetDiagnosticsState();
    const dir = tempDir();
    const file = join(dir, "App.vue");
    writeFileSync(file, "<template />\n");
    let calls = 0;
    const mcp = fakeMcp({
      result: () => {
        calls++;
        return Promise.resolve({
          result: JSON.stringify({
            complete: true,
            diagnostics: [{ line: 3, col: 2, severity: "error", message: "erro MCP" }],
          }),
          isError: false,
        });
      },
    });
    const sessionA = new DiagnosticsStore();
    const sessionB = new DiagnosticsStore();

    const first = await diagnosticsFeedback(file, { mcp, lsp: fakeLsp([]), store: sessionA });
    expect(first).toContain("Diagnósticos pós-edição (lsp_diagnostics (anvil-unix))");
    expect(first).toContain("erro MCP");
    expect(sessionA.get(file)).toBeDefined();

    // Same session: the same error is not reported again.
    const second = await diagnosticsFeedback(file, { mcp, lsp: fakeLsp([]), store: sessionA });
    expect(second).toBe("");

    // Another session has its own store and starts clean.
    const other = await diagnosticsFeedback(file, { mcp, lsp: fakeLsp([]), store: sessionB });
    expect(other).toContain("erro MCP");
    expect(calls).toBe(3);
  });
});
