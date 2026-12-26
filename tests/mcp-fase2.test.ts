import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TS, importPath, serve } from "./helpers/node.js";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createStyler } from "../src/cli/ansi.js";
import { handleSlashCommand, parsePromptArgs } from "../src/cli/commands.js";
import type { ChatOptions } from "../src/llm.js";
import {
  LAZY_MCP_TOOL_THRESHOLD,
  McpManager,
  fetchMcpOAuthToken,
  formatMcpToolIndex,
  mcpTransportKind,
  qualifyMcpToolName,
  shouldDeferMcpTools,
} from "../src/mcp.js";
import {
  expandMcpEnv,
  readProjectMcp,
  resolveProjectMcpServers,
  trustedMcpFile,
} from "../src/mcp-project.js";
import { resolveWorkspaceRoot } from "../src/project.js";
import { AgentSession } from "../src/session.js";
import { isToolAllowedInMode } from "../src/tool-policy.js";
import { runBuiltin } from "../src/tools.js";
import type { AppConfig, McpTool, StreamEvent, ToolResult } from "../src/types.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp2-"));
  dirs.push(dir);
  return dir;
}

const sdk = join(import.meta.dirname, "..", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
let mockServerFile = "";

beforeAll(() => {
  const dir = tempDir();
  mockServerFile = join(dir, "mock-server.mts");
  writeFileSync(
    mockServerFile,
    `
import { Server } from ${JSON.stringify(importPath(sdk, "server", "index.js"))};
import { StdioServerTransport } from ${JSON.stringify(importPath(sdk, "server", "stdio.js"))};
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from ${JSON.stringify(importPath(sdk, "types.js"))};

const many = process.env.MANY_TOOLS === "1";
const png = ${JSON.stringify(PNG)};
console.error("mock-boot: pronto");

let tools = many
  ? Array.from({ length: 18 }, (_, i) => ({
      name: "t" + String(i).padStart(2, "0"),
      description: "Ferramenta de teste " + i,
      inputSchema: { type: "object", properties: { x: { type: "string" } } },
      annotations: { readOnlyHint: i % 2 === 0 },
    }))
  : [
      {
        name: "echo",
        description: "Repete o texto",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        annotations: { readOnlyHint: true },
      },
      {
        name: "roots_probe",
        description: "Consulta roots/list",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      },
      { name: "bump_tools", description: "Muda a lista e notifica", inputSchema: { type: "object", properties: {} } },
    ];

const server = new Server(
  { name: "mock-mcp", version: "1.0.0" },
  {
    capabilities: {
      tools: { listChanged: true },
      resources: { listChanged: true },
      prompts: { listChanged: true },
    },
    instructions: "Servidor mock para testes.",
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  if (name === "echo") {
    return { content: [{ type: "text", text: "echo:" + String(req.params.arguments?.text ?? "") }] };
  }
  if (name === "roots_probe") {
    const res = await server.listRoots();
    return { content: [{ type: "text", text: JSON.stringify(res.roots ?? res) }] };
  }
  if (name === "bump_tools") {
    tools = [
      ...tools,
      {
        name: "extra_tool",
        description: "Extra",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      },
    ];
    await server.sendToolListChanged();
    return { content: [{ type: "text", text: "ok" }] };
  }
  return { content: [{ type: "text", text: "tool:" + name }] };
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    { uri: "anvil://skills/rust", name: "rust", description: "Skill de Rust", mimeType: "text/markdown" },
    { uri: "anvil://skills/ts", name: "ts", description: "Skill de TS", mimeType: "text/markdown" },
    { uri: "anvil://img.png", name: "img", mimeType: "image/png" },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  const uri = req.params.uri;
  if (uri === "anvil://skills/rust") return { contents: [{ uri, mimeType: "text/markdown", text: "Skill Rust: use cargo." }] };
  if (uri === "anvil://skills/ts") return { contents: [{ uri, mimeType: "text/markdown", text: "Skill TS: use bun." }] };
  if (uri === "anvil://img.png") return { contents: [{ uri, mimeType: "image/png", blob: png }] };
  throw new Error("unknown resource " + uri);
});

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [
    { name: "review", description: "Revisa um arquivo", arguments: [{ name: "file", required: true, description: "Arquivo" }] },
    { name: "hello", description: "Saudação" },
  ],
}));

server.setRequestHandler(GetPromptRequestSchema, async (req) => {
  if (req.params.name === "review") {
    return {
      description: "Revisão",
      messages: [{ role: "user", content: { type: "text", text: "Revisar " + String(req.params.arguments?.file) } }],
    };
  }
  if (req.params.name === "hello") {
    return {
      messages: [
        { role: "user", content: { type: "text", text: "Olá" } },
        { role: "assistant", content: { type: "text", text: "Oi" } },
      ],
    };
  }
  throw new Error("unknown prompt " + req.params.name);
});

await server.connect(new StdioServerTransport());
`
  );
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timeout esperando condição");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const normalServer = () => ({ command: process.execPath, args: [...TS, mockServerFile], timeoutMs: 30_000 });

describe("MCP fase 2 — helpers", () => {
  test("deferred loading kicks in above 15 tools or 8K schema tokens", () => {
    const tool = (i: number, description = "curta"): McpTool => ({
      server: "s",
      name: `mcp_s_t${i}_${String(i).padStart(8, "0")}`,
      originalName: `t${i}`,
      description,
      inputSchema: { type: "object", properties: { x: { type: "string" } } },
    });
    expect(LAZY_MCP_TOOL_THRESHOLD).toBe(15);
    expect(shouldDeferMcpTools(Array.from({ length: 15 }, (_, i) => tool(i)))).toBe(false);
    expect(shouldDeferMcpTools(Array.from({ length: 16 }, (_, i) => tool(i)))).toBe(true);
    // Few tools, huge schema: crosses the token threshold.
    const huge = [tool(1, "x".repeat(30_000)), tool(2)];
    expect(shouldDeferMcpTools(huge)).toBe(true);
  });

  test("compact index lists qualified names grouped by server", () => {
    const index = formatMcpToolIndex([
      { server: "anvil", name: "mcp_anvil_lsp_aaaa1111", originalName: "lsp", description: "Diagnósticos", annotations: { readOnlyHint: true }, inputSchema: {} },
      { server: "anvil", name: "mcp_anvil_cargo_bbbb2222", originalName: "cargo", description: "Build", inputSchema: {} },
      { server: "outro", name: "mcp_outro_ping_cccc3333", originalName: "ping", inputSchema: {} },
    ]);
    expect(index).toContain('servidor "anvil" (2 ferramenta(s))');
    expect(index).toContain("mcp_anvil_lsp_aaaa1111 [somente leitura] — Diagnósticos");
    expect(index).toContain("mcp_outro_ping_cccc3333");
    expect(formatMcpToolIndex([])).toBe("");
  });

  test("parsePromptArgs accepts quoted values and reports invalid syntax", () => {
    expect(parsePromptArgs('file="meu arquivo.rs" modo=fast')).toEqual({
      args: { file: "meu arquivo.rs", modo: "fast" },
    });
    expect(parsePromptArgs("so-valor").error).toContain("nome=valor");
    expect(parsePromptArgs('file="sem fim').error).toContain("Aspas");
  });

  test("MCP resource/protocol tools are allowed in plano mode", () => {
    for (const name of ["mcp_list_resources", "mcp_read_resource", "mcp_describe_tool", "mcp_activate_tool"]) {
      expect(isToolAllowedInMode("plano", name)).toBe(true);
    }
  });

  test("selects SSE/HTTP/stdio and fetches an OAuth client-credentials token", async () => {
    expect(mcpTransportKind({ url: "https://x/mcp", transport: "sse" })).toBe("sse");
    expect(mcpTransportKind({ url: "https://x/mcp" })).toBe("http");
    expect(mcpTransportKind({ url: "https://x/mcp", type: "sse" })).toBe("sse");
    expect(mcpTransportKind({ command: "anvil" })).toBe("stdio");

    let seenBody = "";
    let seenAuth = "";
    const server = await serve({
      async fetch(req) {
        seenAuth = req.headers.get("authorization") ?? "";
        seenBody = await req.text();
        return Response.json({ access_token: "tok-123", expires_in: 120 });
      },
    });
    try {
      const res = await fetchMcpOAuthToken("oauth-srv", {
        tokenUrl: `http://localhost:${server.port}/token`,
        clientId: "cid",
        clientSecret: "csec",
        scope: "read",
      });
      expect(res.token).toBe("tok-123");
      expect(res.expiresAt).toBeGreaterThan(Date.now());
      const params = new URLSearchParams(seenBody);
      expect(params.get("grant_type")).toBe("client_credentials");
      expect(params.get("client_id")).toBe("cid");
      expect(params.get("client_secret")).toBe("csec");
      expect(params.get("scope")).toBe("read");
      expect(seenAuth).toBe("");
      expect((await fetchMcpOAuthToken("x", { accessToken: "abc" })).token).toBe("abc");
    } finally {
      server.stop(true);
    }
  });
});

describe("MCP fase 2 — .mcp.json por projeto", () => {
  const project = () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          anvil: {
            command: "${ANVIL_BIN}",
            args: ["mcp", "--token", "${ANVIL_TOKEN}"],
            env: { KEY: "${ANVIL_TOKEN}", FALLBACK: "${NAO_DEFINIDA:-padrao}" },
            disabledTools: ["ruim"],
            eager: true,
          },
        },
      })
    );
    return dir;
  };

  test("expands ${VAR} and ${VAR:-default}, hashing the raw file", async () => {
    expect(expandMcpEnv("a-${X}-${Y:-b}", { X: "1" })).toBe("a-1-b");
    const dir = project();
    const loaded = await readProjectMcp(dir, { ANVIL_BIN: "/bin/anvil", ANVIL_TOKEN: "segredo123" });
    expect(loaded).not.toBeNull();
    expect(loaded!.servers.anvil).toMatchObject({
      command: "/bin/anvil",
      args: ["mcp", "--token", "segredo123"],
      env: { KEY: "segredo123", FALLBACK: "padrao" },
      disabledTools: ["ruim"],
      eager: true,
    });
    expect(loaded!.hash).toMatch(/^[0-9a-f]{64}$/);

    const missing = await readProjectMcp(dir, { ANVIL_BIN: "/bin/anvil" });
    expect(missing!.warnings.join(" ")).toContain("ANVIL_TOKEN");
  });

  test("requires explicit approval and re-asks after the file changes", async () => {
    const dir = project();
    const env = { ANVIL_BIN: "/bin/anvil", ANVIL_TOKEN: "t" };

    const unapproved = await resolveProjectMcpServers(dir, { env });
    expect(unapproved.status).toBe("unapproved");
    expect(unapproved.servers).toEqual({});
    // The proposal never leaks arguments or expanded env values.
    expect(unapproved.proposal!.servers[0]).toEqual({ name: "anvil", summary: "stdio: /bin/anvil" });

    const denied = await resolveProjectMcpServers(dir, { env, confirm: () => false });
    expect(denied.status).toBe("denied");
    expect(denied.servers).toEqual({});

    let asked = 0;
    const approved = await resolveProjectMcpServers(dir, { env, confirm: () => { asked++; return true; } });
    expect(approved.status).toBe("approved");
    expect(asked).toBe(1);
    expect(Object.keys(approved.servers)).toEqual(["anvil"]);
    expect(existsSync(trustedMcpFile(dir))).toBe(true);

    const trustedAgain = await resolveProjectMcpServers(dir, { env, confirm: () => { throw new Error("não deve perguntar"); } });
    expect(trustedAgain.status).toBe("trusted");
    expect(Object.keys(trustedAgain.servers)).toEqual(["anvil"]);

    // Editing the file invalidates the saved hash.
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { anvil: { command: "${ANVIL_BIN}", args: ["mcp"] } } })
    );
    const changed = await resolveProjectMcpServers(dir, { env });
    expect(changed.status).toBe("unapproved");
  });

  test("invalid JSON returns status invalid with a message", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, ".mcp.json"), "{ quebrado");
    const res = await resolveProjectMcpServers(dir, {});
    expect(res.status).toBe("invalid");
    expect(res.error).toContain("JSON válido");
  });
});

describe("MCP fase 2 — roots, resources, prompts e list_changed", () => {
  test("server sees the workspace root; resources, prompts and tool list updates work", async () => {
    const mcp = new McpManager();
    try {
      const tools = await mcp.connectAll({ anvil: normalServer() });
      expect(tools.map((t) => t.originalName)).toEqual(["echo", "roots_probe", "bump_tools"]);

      // roots/list answered with the workspace root as file:// URI.
      const rootsRes = await mcp.callTool("roots_probe", {});
      const root = resolve(resolveWorkspaceRoot(process.cwd()));
      expect(JSON.parse(rootsRes.result)).toEqual([{ uri: pathToFileURL(root).href, name: basename(root) }]);

      // resources/list and resources/read (text and image).
      expect(mcp.allResources("anvil").map((r) => r.uri)).toContain("anvil://skills/rust");
      const textRes = await mcp.readResource({ uri: "anvil://skills/rust" });
      expect(textRes.isError).toBe(false);
      expect(textRes.result).toContain("Skill Rust: use cargo.");
      const imgRes = await mcp.readResource({ uri: "anvil://img.png" });
      expect(imgRes.media?.[0]).toMatchObject({ kind: "image", mime: "image/png", data: PNG });
      await expect(mcp.readResource({ uri: "anvil://nao-existe" })).rejects.toThrow();

      // prompts/list and prompts/get, with required argument validation.
      expect(mcp.allPrompts("anvil").map((p) => p.name)).toEqual(["review", "hello"]);
      const review = await mcp.getPrompt("anvil", "review", { file: "src/main.rs" });
      expect(review.text).toContain("Revisar src/main.rs");
      await expect(mcp.getPrompt("anvil", "review", {})).rejects.toThrow(/Faltam argumentos.*file/);
      const hello = await mcp.getPrompt("anvil", "hello");
      expect(hello.text).toContain("[user]\nOlá");
      expect(hello.text).toContain("[assistant]\nOi");

      // tools/list_changed refreshes the tool list at runtime.
      let changes = 0;
      const stop = mcp.onChange(() => { changes++; });
      await mcp.callTool("bump_tools", {});
      await waitFor(() => mcp.allTools().some((t) => t.originalName === "extra_tool"));
      await waitFor(() => changes > 0);
      stop();
      expect(mcp.allTools().map((t) => t.originalName)).toContain("extra_tool");
    } finally {
      await mcp.close();
    }
  }, 30_000);

  test("allowedTools and disabledTools filter by original or qualified name", async () => {
    const mcp = new McpManager();
    try {
      const tools = await mcp.connectAll({
        filtrado: { ...normalServer(), allowedTools: ["echo", "roots_probe"], disabledTools: ["roots_probe"] },
      });
      expect(tools.map((t) => t.originalName)).toEqual(["echo"]);
    } finally {
      await mcp.close();
    }
  }, 30_000);
});

describe("MCP fase 2 — lazy loading e ferramentas nativas", () => {
  test("many tools are deferred; describe and activate bring them back", async () => {
    const mcp = new McpManager();
    try {
      const tools = await mcp.connectAll({ many: { ...normalServer(), env: { MANY_TOOLS: "1" } } });
      expect(tools.length).toBe(18);
      expect(mcp.isLazy()).toBe(true);
      expect(mcp.offeredTools()).toEqual([]);
      expect(mcp.deferredTools().length).toBe(18);

      const describe = await runBuiltin("mcp_describe_tool", { name: "t01" }, { mcp, mode: "programação" });
      expect(describe.isError).toBe(false);
      expect(describe.result).toContain("Ferramenta MCP:");
      expect(describe.result).toContain('"type": "object"');

      const activate = await runBuiltin("mcp_activate_tool", { name: "t00" }, { mcp, mode: "programação" });
      expect(activate.isError).toBe(false);
      expect(mcp.offeredTools().map((t) => t.originalName)).toEqual(["t00"]);
      expect(mcp.deferredTools().length).toBe(17);

      // Plan mode refuses to activate a mutating tool, allows a read-only one.
      const denied = await runBuiltin("mcp_activate_tool", { name: "t01" }, { mcp, mode: "plano" });
      expect(denied.isError).toBe(true);
      expect(denied.result).toContain("MODO PLANO");
      const allowed = await runBuiltin("mcp_activate_tool", { server: "many" }, { mcp, mode: "plano" });
      expect(allowed.isError).toBe(false);
      expect(mcp.offeredTools().length).toBe(18);
    } finally {
      await mcp.close();
    }
  }, 30_000);

  test("eager server is never deferred", async () => {
    const mcp = new McpManager();
    try {
      await mcp.connectAll({ many: { ...normalServer(), env: { MANY_TOOLS: "1" }, eager: true } });
      expect(mcp.isLazy()).toBe(false);
      expect(mcp.offeredTools().length).toBe(18);
      expect(mcp.deferredTools()).toEqual([]);
    } finally {
      await mcp.close();
    }
  }, 30_000);

  test("mcp_list_resources and mcp_read_resource are native read-only tools", async () => {
    const mcp = new McpManager();
    try {
      await mcp.connectAll({ anvil: normalServer() });
      const list = await runBuiltin("mcp_list_resources", {}, { mcp });
      expect(list.isError).toBe(false);
      expect(list.result).toContain("anvil://skills/rust");
      expect(list.result).toContain("[anvil]");
      const read = await runBuiltin("mcp_read_resource", { uri: "anvil://skills/ts" }, { mcp });
      expect(read.result).toContain("Skill TS: use bun.");
      const missing = await runBuiltin("mcp_read_resource", { uri: "anvil://nada" }, { mcp });
      expect(missing.isError).toBe(true);
    } finally {
      await mcp.close();
    }
  }, 30_000);
});

describe("MCP fase 2 — sessão, CLI e runtime", () => {
  const baseConfig = (mcpServers: AppConfig["mcpServers"]): AppConfig => ({
    baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    apiKey: "sk-test",
    model: "teste",
    reasoning: "none",
    mcpServers,
  });

  test("session sends only index in lazy mode and activates mid-turn for the next step", async () => {
    let seenTools: string[] = [];
    let afterTools: string[] = [];
    let systemPrompt = "";
    let activateResult: ToolResult | undefined;
    let deferredResult: ToolResult | undefined;
    const stream = (opts: ChatOptions) =>
      (async function* (): AsyncGenerator<StreamEvent> {
        seenTools = opts.tools.map((t) => t.originalName ?? t.name);
        systemPrompt = opts.config.system ?? "";
        // Deferred tool called without activation is refused.
        deferredResult = await opts.executeTool(qualifyMcpToolName("many", "t01"), {});
        activateResult = await opts.executeTool("mcp_activate_tool", { name: "t00" });
        afterTools = (opts.getTools?.() ?? []).map((t) => t.originalName ?? t.name);
        const text = "ok";
        yield { type: "text", text };
        yield { type: "done", content: text, reasoning: "", messages: [{ role: "assistant", content: text }] };
      })();

    const session = new AgentSession(baseConfig({ many: { ...normalServer(), env: { MANY_TOOLS: "1" } } }), {}, { stream });
    try {
      await session.start();
      const before = session.getState().toolCount;
      await session.send("faça algo");
      expect(seenTools).toContain("mcp_activate_tool");
      expect(seenTools).toContain("mcp_describe_tool");
      expect(seenTools).not.toContain("t00");
      expect(systemPrompt).toContain("# Ferramentas MCP sob demanda");
      expect(systemPrompt).toContain("Ferramenta de teste 17");
      expect(deferredResult!.isError).toBe(true);
      expect(deferredResult!.result).toContain("adiada");
      expect(activateResult!.isError).toBe(false);
      expect(afterTools).toContain("t00");
      expect(session.getState().toolCount).toBe(before + 1);
    } finally {
      await session.close();
    }
  }, 30_000);

  test("CLI /mcp shows details, toggles servers at runtime and runs /mcp:<server>:<prompt>", async () => {
    const session = new AgentSession(baseConfig({ anvil: normalServer() }), {}, { interactive: false });
    const styler = createStyler(false);
    let output = "";
    const ctx = { session, styler, write: (t: string) => { output += t; }, clearScreen: () => {} };
    try {
      await session.start();

      output = "";
      expect(await handleSlashCommand("/mcp", ctx)).toBe("handled");
      expect(output).toContain("anvil: 3 ferramenta(s)");
      expect(output).toContain("3 recurso(s)");
      expect(output).toContain("2 prompt(s)");

      output = "";
      expect(await handleSlashCommand("/mcp anvil", ctx)).toBe("handled");
      expect(output).toContain("roots_probe");
      expect(output).toContain("mock-boot: pronto");
      expect(output).toContain("anvil://skills/rust");

      output = "";
      expect(await handleSlashCommand("/mcp resources anvil", ctx)).toBe("handled");
      expect(output).toContain("anvil://skills/ts");
      output = "";
      expect(await handleSlashCommand("/mcp prompts anvil", ctx)).toBe("handled");
      expect(output).toContain("/mcp:anvil:review");

      // MCP prompt exposed as a CLI slash command, with quoted arguments.
      const sent = await handleSlashCommand('/mcp:anvil:review file="meu arquivo.rs"', ctx);
      expect(sent).toMatchObject({ type: "send", label: "mcp:anvil:review" });
      expect(typeof sent === "object" && sent.type === "send" ? sent.text : "").toContain("Revisar meu arquivo.rs");

      output = "";
      expect(await handleSlashCommand("/mcp:anvil:review", ctx)).toBe("handled");
      expect(output).toContain("Faltam argumentos");

      // Runtime off/on and reconnect update the offered tools without closing the session.
      const countBefore = session.getState().toolCount;
      expect(await handleSlashCommand("/mcp off anvil", ctx)).toBe("handled");
      const off = session.mcpStatus() ?? [];
      expect(off[0]).toMatchObject({ server: "anvil", disabled: true, tools: 0 });
      expect(session.getState().toolCount).toBeLessThan(countBefore);

      expect(await handleSlashCommand("/mcp on anvil", ctx)).toBe("handled");
      const on = session.mcpStatus() ?? [];
      expect(on[0]).toMatchObject({ server: "anvil", tools: 3 });
      expect(session.getState().toolCount).toBe(countBefore);

      expect(await handleSlashCommand("/mcp reconnect anvil", ctx)).toBe("handled");
      expect((session.mcpStatus() ?? [])[0]).toMatchObject({ server: "anvil", tools: 3 });
    } finally {
      await session.close();
    }
  }, 30_000);
});
