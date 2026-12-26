import { afterAll, describe, expect, test } from "vitest";
import { TS, importPath } from "./helpers/node.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  McpManager,
  mcpCallTimeoutMs,
  mcpContentParts,
  mcpContentText,
  qualifyMcpToolName,
  resolveMcpToolName,
} from "../src/mcp.js";
import type { McpTool } from "../src/types.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("MCP tool names and timeouts", () => {
  test("qualifies names deterministically without collisions", () => {
    const first = qualifyMcpToolName("filesystem", "read_file");
    expect(first).toBe(qualifyMcpToolName("filesystem", "read_file"));
    expect(first).not.toBe(qualifyMcpToolName("other", "read_file"));
    expect(first).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(first.length).toBeLessThanOrEqual(64);
  });

  test("resolves exact, without-hash, and unique bare originalName", () => {
    const diag: McpTool = {
      server: "anvil",
      name: qualifyMcpToolName("anvil", "lsp_diagnostics"),
      originalName: "lsp_diagnostics",
      inputSchema: { type: "object", properties: {} },
    };
    const aDup: McpTool = {
      server: "s1",
      name: qualifyMcpToolName("s1", "ping"),
      originalName: "ping",
      inputSchema: { type: "object", properties: {} },
    };
    const bDup: McpTool = {
      server: "s2",
      name: qualifyMcpToolName("s2", "ping"),
      originalName: "ping",
      inputSchema: { type: "object", properties: {} },
    };
    const list = [diag, aDup, bDup];

    expect(resolveMcpToolName(diag.name, list)).toBe(diag);
    expect(resolveMcpToolName("mcp_anvil_lsp_diagnostics", list)).toBe(diag);
    expect(resolveMcpToolName("lsp_diagnostics", list)).toBe(diag);
    // Ambiguous bare name returns undefined instead of guessing.
    expect(resolveMcpToolName("ping", list)).toBeUndefined();
  });

  test("bounds per-server call timeout and defaults to 300s", () => {
    expect(mcpCallTimeoutMs(undefined)).toBe(DEFAULT_MCP_CALL_TIMEOUT_MS);
    expect(mcpCallTimeoutMs(300_000)).toBe(300_000);
    expect(mcpCallTimeoutMs(100)).toBe(5_000);
    expect(mcpCallTimeoutMs(99_999_999)).toBe(1_800_000);
  });
});

describe("MCP tool results", () => {
  // A screenshot came to the model as megabytes of Base64 text.
  test("images and audio become a short note in mcpContentText; text and text resources stay", () => {
    const image = "iVBORw0KGgo".repeat(100_000);
    const text = mcpContentText([
      { type: "text", text: "linha 1" },
      { type: "image", data: image, mimeType: "image/png" },
      { type: "audio", data: "UklGR", mimeType: "audio/wav" },
      { type: "resource", resource: { uri: "file:///a.txt", text: "conteúdo do recurso" } },
      { type: "resource", resource: { uri: "file:///b.bin", blob: "AAAA", mimeType: "application/octet-stream" } },
    ]);
    expect(text).toContain("linha 1");
    expect(text).toContain("conteúdo do recurso");
    expect(text).toContain("imagem omitido(a) (image/png");
    expect(text).toContain("áudio omitido(a) (audio/wav");
    expect(text).toContain("file:///b.bin");
    expect(text).not.toContain("iVBORw0KGgo");
    expect(text.length).toBeLessThan(1_000);
  });

  test("mcpContentParts turns valid images into MediaAttachment and keeps audio omitted", () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const { text, media } = mcpContentParts(
      [
        { type: "text", text: "captura pronta" },
        { type: "image", data: png, mimeType: "image/png" },
        { type: "audio", data: "UklGR", mimeType: "audio/wav" },
      ],
      "browser"
    );
    expect(text).toContain("captura pronta");
    expect(text).toContain('imagem anexada do servidor MCP "browser"');
    expect(text).toContain("áudio omitido(a)");
    expect(media).toHaveLength(1);
    expect(media[0]).toMatchObject({ kind: "image", mime: "image/png", data: png });
  });
});

describe("MCP handshake, annotations, progress, structuredContent, stderr and enabled flag", () => {
  test("captures instructions, annotations, progress notifications, structuredContent and stderr", async () => {
    const dir = tempDir();
    const serverFile = join(dir, "rich-server.mts");
    const sdk = join(import.meta.dirname, "..", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");
    writeFileSync(
      serverFile,
      `
import { Server } from ${JSON.stringify(importPath(sdk, "server", "index.js"))};
import { StdioServerTransport } from ${JSON.stringify(importPath(sdk, "server", "stdio.js"))};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(importPath(sdk, "types.js"))};

console.error("anvil-boot: clangd ready");
const server = new Server(
  { name: "anvil-mock", version: "1.0.0" },
  {
    capabilities: { tools: {} },
    instructions: "Use lsp_diagnostics before editing and rust_cargo for Rust builds.",
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "lsp_diagnostics",
      description: "Read-only diagnostics",
      inputSchema: { type: "object", properties: { file: { type: "string" } } },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    {
      name: "rust_cargo",
      description: "Build cargo project",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  const token = req.params._meta?.progressToken;
  if (token !== undefined) {
    await extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken: token, progress: 1, total: 2, message: "analisando" },
    });
    // Give the client time to process the notification before the result arrives.
    await new Promise((r) => setTimeout(r, 20));
  }
  if (req.params.name === "lsp_diagnostics") {
    return { content: [], structuredContent: { complete: true, diagnostics: [] } };
  }
  return { content: [{ type: "text", text: "ok" }] };
});

await server.connect(new StdioServerTransport());
`
    );

    const mcp = new McpManager();
    try {
      const tools = await mcp.connectAll({
        anvil: { command: process.execPath, args: [...TS, serverFile], timeoutMs: 30_000 },
        desligado: { command: "nao-deve-rodar", enabled: false },
      });

      expect(mcp.connectFailures()).toEqual([]);
      expect(mcp.status()).toEqual([
        { server: "anvil", tools: 2, error: undefined },
        { server: "desligado", tools: 0, disabled: true, error: undefined },
      ]);
      expect(mcp.serverInstructions()).toEqual([
        { server: "anvil", instructions: "Use lsp_diagnostics before editing and rust_cargo for Rust builds." },
      ]);

      const diag = tools.find((t) => t.originalName === "lsp_diagnostics")!;
      const cargo = tools.find((t) => t.originalName === "rust_cargo")!;
      expect(diag.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(cargo.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });

      const progressSeen: { progress: number; total?: number; message?: string }[] = [];
      // Also exercises bare originalName resolution + structuredContent fallback.
      const res = await mcp.callTool("lsp_diagnostics", { file: "src/main.rs" }, {
        onProgress: (p) => progressSeen.push(p),
      });
      expect(res.isError).toBe(false);
      expect(JSON.parse(res.result)).toEqual({ complete: true, diagnostics: [] });
      expect(progressSeen).toEqual([{ progress: 1, total: 2, message: "analisando" }]);

      // Stderr from the child server was captured without polluting stdout.
      await new Promise((r) => setTimeout(r, 50));
      expect(mcp.serverLogs("anvil").some((line) => line.includes("anvil-boot: clangd ready"))).toBe(true);
    } finally {
      await mcp.close();
    }
  }, 30_000);
});
