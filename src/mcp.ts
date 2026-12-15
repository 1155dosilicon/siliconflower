import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createHash } from "node:crypto";
import type { McpServerConfig, McpTool, McpToolAnnotations, MediaAttachment, ToolResult } from "./types.js";
import { APP_VERSION } from "./version.js";
import { log, redactSecrets } from "./logger.js";
import { withoutSecrets } from "./shell.js";
import { MAX_MEDIA_BYTES } from "./services/media.js";

interface ConnectedServer {
  name: string;
  config: McpServerConfig;
  client: Client;
  transport: Transport;
  tools: McpTool[];
  instructions?: string;
  stderrLines: string[];
  /** The server process ended or the connection dropped: reconnect before the next call. */
  closed: boolean;
}

const MCP_CONNECT_TIMEOUT_MS = 20_000;
/** Default 5 min: covers slow Cargo/CMake builds (e.g. anvil-unix 180 s defaults) with headroom. */
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 300_000;
const MIN_MCP_CALL_TIMEOUT_MS = 5_000;
const MAX_MCP_CALL_TIMEOUT_MS = 1_800_000;
const MAX_INSTRUCTIONS_PER_SERVER_CHARS = 4_000;
const MAX_STDERR_LINES = 30;
const MAX_STDERR_LINE_CHARS = 400;

export function mcpCallTimeoutMs(value: unknown): number {
  const n = Number(value);
  return value !== undefined && value !== null && Number.isFinite(n)
    ? Math.min(MAX_MCP_CALL_TIMEOUT_MS, Math.max(MIN_MCP_CALL_TIMEOUT_MS, Math.floor(n)))
    : DEFAULT_MCP_CALL_TIMEOUT_MS;
}

export interface McpConnectFailure {
  server: string;
  error: string;
}

export interface McpServerInstructions {
  server: string;
  instructions: string;
}

export interface McpProgressUpdate {
  progress: number;
  total?: number;
  message?: string;
}

export interface McpCallOptions {
  signal?: AbortSignal;
  onProgress?: (update: McpProgressUpdate) => void;
}

function withTimeout<T>(promise: Promise<T>, ms: number, serverName: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout de ${ms / 1000}s ao conectar ao servidor MCP "${serverName}"`));
    }, ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

/** How one configured server stands: the tools it listed, or why it did not connect. */
export interface McpServerStatus {
  server: string;
  tools: number;
  error?: string;
  disabled?: boolean;
}

function extractAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const a = raw as Record<string, unknown>;
  const out: McpToolAnnotations = {};
  if (typeof a.title === "string") out.title = a.title;
  if (typeof a.readOnlyHint === "boolean") out.readOnlyHint = a.readOnlyHint;
  if (typeof a.destructiveHint === "boolean") out.destructiveHint = a.destructiveHint;
  if (typeof a.idempotentHint === "boolean") out.idempotentHint = a.idempotentHint;
  if (typeof a.openWorldHint === "boolean") out.openWorldHint = a.openWorldHint;
  return Object.keys(out).length ? out : undefined;
}

function attachStderrCapture(name: string, transport: Transport, bucket: string[]): void {
  if (!(transport instanceof StdioClientTransport)) return;
  const stream = transport.stderr;
  if (!stream) return;
  let pending = "";
  stream.on("data", (chunk: Buffer | string) => {
    pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const rawLine of lines) {
      const clean = redactSecrets(rawLine.trim()).slice(0, MAX_STDERR_LINE_CHARS);
      if (!clean) continue;
      bucket.push(clean);
      if (bucket.length > MAX_STDERR_LINES) bucket.shift();
      void log("info", `[MCP:${name} stderr] ${clean}`);
    }
  });
}

export class McpManager {
  private servers = new Map<string, ConnectedServer>();
  private failures: McpConnectFailure[] = [];
  private configured: string[] = [];
  private disabledServers = new Set<string>();
  private stderrHistory = new Map<string, string[]>();

  /**
   * Connects every configured server (skipping those with `enabled: false`).
   * Failures never throw: they are logged and exposed via connectFailures().
   */
  async connectAll(config: Record<string, McpServerConfig> | undefined): Promise<McpTool[]> {
    this.failures = [];
    this.configured = Object.keys(config ?? {});
    this.disabledServers.clear();
    if (!config) return [];
    const entries = Object.entries(config).filter(([name, cfg]) => {
      if (cfg?.enabled === false) {
        this.disabledServers.add(name);
        return false;
      }
      return true;
    });
    const results = await Promise.allSettled(
      entries.map(async ([name, cfg]) => this.connect(name, cfg))
    );
    for (const [i, r] of results.entries()) {
      if (r.status === "rejected") {
        const server = entries[i]?.[0] ?? "?";
        const baseError = r.reason instanceof Error ? r.reason.message : String(r.reason);
        const tail = this.stderrHistory.get(server)?.slice(-5) ?? [];
        const error = tail.length ? `${baseError} (stderr: ${tail.join(" | ")})` : baseError;
        this.failures.push({ server, error });
        await log("error", `[MCP] falha ao conectar "${server}": ${error}`);
      }
    }
    return this.allTools();
  }

  connectFailures(): McpConnectFailure[] {
    return [...this.failures];
  }

  /** Every server given to connectAll, in the order of the config, for diagnosis and `/mcp`. */
  status(): McpServerStatus[] {
    return this.configured.map((server) => ({
      server,
      tools: this.servers.get(server)?.tools.length ?? 0,
      ...(this.disabledServers.has(server) ? { disabled: true } : {}),
      error: this.failures.find((f) => f.server === server)?.error,
    }));
  }

  /** Recent stderr lines captured from a stdio MCP server (for `/mcp` diagnostics). */
  serverLogs(server: string): string[] {
    return [...(this.servers.get(server)?.stderrLines ?? this.stderrHistory.get(server) ?? [])];
  }

  /** Protocol-level instructions advertised by connected servers in the initialize handshake. */
  serverInstructions(): McpServerInstructions[] {
    const out: McpServerInstructions[] = [];
    for (const s of this.servers.values()) {
      const text = s.instructions?.trim();
      if (!text) continue;
      const bounded = text.length > MAX_INSTRUCTIONS_PER_SERVER_CHARS
        ? `${text.slice(0, MAX_INSTRUCTIONS_PER_SERVER_CHARS)}\n... [instruções do servidor "${s.name}" truncadas]`
        : text;
      out.push({ server: s.name, instructions: bounded });
    }
    return out;
  }

  private transportFor(name: string, cfg: McpServerConfig): Transport {
    if (typeof cfg.url === "string" && cfg.url.trim()) {
      const url = new URL(cfg.url.trim());
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error(`"url" do servidor MCP "${name}" precisa ser http:// ou https://`);
      }
      return new StreamableHTTPClientTransport(url, cfg.headers ? { requestInit: { headers: cfg.headers } } : undefined);
    }
    if (typeof cfg.command !== "string" || !cfg.command.trim()) {
      throw new Error(`o servidor MCP "${name}" precisa de "command" (stdio) ou "url" (HTTP)`);
    }
    // The API key stays out of the server unless its own "env" sets it explicitly.
    const rawEnv = { ...withoutSecrets(process.env), ...(cfg.env ?? {}) };
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawEnv)) {
      if (v !== undefined && v !== null) {
        cleanEnv[k] = String(v);
      }
    }

    let resolvedCommand = cfg.command;
    if (typeof Bun !== "undefined" && typeof (Bun as any).which === "function") {
      const found = (Bun as any).which(resolvedCommand);
      if (found) {
        resolvedCommand = found;
      } else if (resolvedCommand === "npx" && (Bun as any).which("bunx")) {
        resolvedCommand = (Bun as any).which("bunx")!;
      }
    }

    return new StdioClientTransport({
      command: resolvedCommand,
      args: cfg.args ?? [],
      env: cleanEnv,
      ...(typeof cfg.cwd === "string" && cfg.cwd.trim() ? { cwd: cfg.cwd.trim() } : {}),
      stderr: "pipe",
    });
  }

  private async connect(name: string, cfg: McpServerConfig): Promise<void> {
    const stderrLines: string[] = [];
    this.stderrHistory.set(name, stderrLines);
    const transport = this.transportFor(name, cfg);
    attachStderrCapture(name, transport, stderrLines);

    const client = new Client(
      { name: "siliconflower", version: APP_VERSION },
      { capabilities: {} }
    );
    try {
      await withTimeout(client.connect(transport), MCP_CONNECT_TIMEOUT_MS, name);
    } catch (err) {
      // client.connect() already spawned the child process; if the handshake fails
      // or times out, close the transport so we don't leak an orphan process.
      await transport.close().catch(() => {});
      throw err;
    }

    const instructions = client.getInstructions?.()?.trim() || undefined;
    let toolList: McpTool[] = [];
    try {
      const res = await client.listTools();
      toolList = (res.tools ?? []).map((t) => {
        const annotations = extractAnnotations((t as { annotations?: unknown }).annotations);
        return {
          server: name,
          name: qualifyMcpToolName(name, t.name),
          originalName: t.name,
          description: t.description,
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
          ...(annotations ? { annotations } : {}),
        };
      });
    } catch (err) {
      // The server stays connected, but with no tool to offer: say why in the log.
      await log("warn", `[MCP] "${name}" conectou mas nao listou ferramentas: ${err instanceof Error ? err.message : String(err)}`);
      toolList = [];
    }
    const server: ConnectedServer = { name, config: cfg, client, transport, tools: toolList, instructions, stderrLines, closed: false };
    client.onclose = () => {
      server.closed = true;
      void log("warn", `[MCP] conexao com "${name}" encerrada`);
    };
    this.servers.set(name, server);
  }

  /**
   * A server that died is started again before the next call. The call itself is never
   * repeated: it may have had an effect before the connection dropped.
   */
  private async reconnect(server: ConnectedServer): Promise<ConnectedServer> {
    await log("info", `[MCP] reconectando "${server.name}"`);
    await server.transport.close().catch(() => {});
    const previousTools = server.tools;
    const previousInstructions = server.instructions;
    await this.connect(server.name, server.config);
    const fresh = this.servers.get(server.name)!;
    // The schemas the model already has stay valid even if the list could not be read again.
    if (!fresh.tools.length) fresh.tools = previousTools;
    if (!fresh.instructions && previousInstructions) fresh.instructions = previousInstructions;
    return fresh;
  }

  /** The tool a name from the model refers to, also without the hash suffix or bare originalName when unique. */
  resolveTool(name: string): McpTool | undefined {
    const tool = resolveMcpToolName(name, [...this.servers.values()].flatMap((s) => s.tools));
    if (tool && tool.name !== name) void log("info", `[MCP] "${name}" resolvido para "${tool.name}"`);
    return tool;
  }

  allTools(): McpTool[] {
    const out: McpTool[] = [];
    const seen = new Set<string>();
    for (const s of this.servers.values()) {
      for (const tool of s.tools) {
        if (seen.has(tool.name)) {
          void log("warn", `[MCP] ferramenta qualificada duplicada ignorada: "${tool.name}"`);
          continue;
        }
        seen.add(tool.name);
        out.push(tool);
      }
    }
    return out;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signalOrOpts?: AbortSignal | McpCallOptions
  ): Promise<ToolResult> {
    const tool = this.resolveTool(name);
    const known = tool && this.servers.get(tool.server);
    if (!tool || !known) throw new Error(toolNotFoundMessage(name, this.allTools().map((t) => t.name)));
    const s = known.closed ? await this.reconnect(known) : known;
    const opts: McpCallOptions = signalOrOpts instanceof AbortSignal ? { signal: signalOrOpts } : (signalOrOpts ?? {});
    const timeout = mcpCallTimeoutMs(s.config.timeoutMs);

    const res = await s.client.callTool(
      { name: tool.originalName ?? tool.name, arguments: args },
      undefined,
      {
        signal: opts.signal,
        timeout,
        resetTimeoutOnProgress: true,
        ...(opts.onProgress
          ? {
              onprogress: (p) => {
                opts.onProgress?.({
                  progress: p.progress,
                  total: p.total,
                  message: typeof p.message === "string" ? p.message : undefined,
                });
              },
            }
          : {}),
      }
    );

    const content = (res.content as unknown[]) ?? [];
    const structured = (res as { structuredContent?: unknown }).structuredContent;
    const { text, media } = mcpContentParts(content, tool.server);
    const finalText = text || (structured !== undefined ? JSON.stringify(structured, null, 2) : "(empty content)");
    // MCP servers report tool failures in-band via `isError`, not by rejecting the call.
    return {
      result: finalText,
      isError: res.isError === true,
      ...(media.length ? { media } : {}),
    };
  }

  serverCount(): number {
    return this.servers.size;
  }

  async close(): Promise<void> {
    await Promise.allSettled(
      [...this.servers.values()].map(async (s) => {
        try {
          await s.transport.close();
        } catch {
          /* ignore */
        }
      })
    );
    this.servers.clear();
  }
}

const MEDIA_NAMES: Record<string, string> = { image: "imagem", audio: "áudio" };
const SUPPORTED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"]);

/**
 * Extracts text and valid image attachments from MCP tool content blocks.
 * Images within size/format limits become `MediaAttachment`s so multimodal models can see them;
 * oversized images, audio and binary resources become short notes instead of Base64 spam.
 */
export function mcpContentParts(content: unknown[], serverName = "mcp"): { text: string; media: MediaAttachment[] } {
  const parts: string[] = [];
  const media: MediaAttachment[] = [];

  for (const [index, c] of content.entries()) {
    if (!c || typeof c !== "object") {
      parts.push(String(c));
      continue;
    }
    const block = c as {
      type?: unknown;
      text?: unknown;
      data?: unknown;
      mimeType?: unknown;
      resource?: { uri?: unknown; text?: unknown; mimeType?: unknown };
    };
    if ("text" in block) {
      parts.push(String(block.text));
      continue;
    }
    if (block.type === "resource" && block.resource) {
      if (typeof block.resource.text === "string") {
        parts.push(block.resource.text);
      } else {
        parts.push(
          `[recurso ${String(block.resource.uri ?? "")} omitido: conteúdo binário (${String(block.resource.mimeType ?? "tipo desconhecido")})]`
        );
      }
      continue;
    }
    if (block.type === "image" && typeof block.data === "string") {
      const mime = String(block.mimeType ?? "").toLowerCase();
      const approxBytes = Math.floor((block.data.length * 3) / 4);
      if (SUPPORTED_IMAGE_MIMES.has(mime) && block.data.length > 0 && approxBytes <= MAX_MEDIA_BYTES) {
        const ext = mime.split("/")[1] ?? "png";
        media.push({
          kind: "image",
          path: `mcp-${serverName}-${index + 1}.${ext}`,
          mime,
          data: block.data,
        });
        parts.push(`[imagem anexada do servidor MCP "${serverName}" (${mime})]`);
        continue;
      }
    }
    if (typeof block.data === "string") {
      const kind = MEDIA_NAMES[String(block.type)] ?? String(block.type ?? "conteúdo");
      parts.push(
        `[${kind} omitido(a) (${String(block.mimeType ?? "tipo desconhecido")}, ${block.data.length} caracteres em Base64): o modelo não recebe esse conteúdo]`
      );
      continue;
    }
    parts.push(JSON.stringify(c));
  }

  return { text: parts.join("\n"), media };
}

/**
 * The text the model gets from a tool's content blocks without attaching media.
 * Images and audio arrive in Base64: as text they are only noise that fills the context.
 */
export function mcpContentText(content: unknown[]): string {
  return content
    .map((c) => {
      if (!c || typeof c !== "object") return String(c);
      const block = c as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown; resource?: { uri?: unknown; text?: unknown; mimeType?: unknown } };
      if ("text" in block) return String(block.text);
      if (block.type === "resource" && block.resource) {
        if (typeof block.resource.text === "string") return block.resource.text;
        return `[recurso ${String(block.resource.uri ?? "")} omitido: conteúdo binário (${String(block.resource.mimeType ?? "tipo desconhecido")})]`;
      }
      if (typeof block.data === "string") {
        const kind = MEDIA_NAMES[String(block.type)] ?? String(block.type ?? "conteúdo");
        return `[${kind} omitido(a) (${String(block.mimeType ?? "tipo desconhecido")}, ${block.data.length} caracteres em Base64): o modelo não recebe esse conteúdo]`;
      }
      return JSON.stringify(c);
    })
    .join("\n");
}

const HASH_SUFFIX = /_[0-9a-f]{8}$/;
const withoutHash = (name: string) => name.replace(HASH_SUFFIX, "");

/**
 * The MCP tool a name from the model refers to:
 * 1. Exact qualified name (`mcp_anvil_lsp_diagnostics_a1b2c3d4`);
 * 2. Without the 8-char hash suffix (`mcp_anvil_lsp_diagnostics`), when unique;
 * 3. Bare `originalName` (`lsp_diagnostics`), when unique (so instructions/skills work seamlessly).
 */
export function resolveMcpToolName(name: string, tools: McpTool[]): McpTool | undefined {
  const exact = tools.find((t) => t.name === name);
  if (exact) return exact;
  const noHash = tools.filter((t) => withoutHash(t.name) === name);
  if (noHash.length === 1) return noHash[0];
  if (noHash.length > 1) return undefined;
  const bare = tools.filter((t) => t.originalName === name);
  return bare.length === 1 ? bare[0] : undefined;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

const MAX_SUGGESTIONS = 3;

/** The answer to a call of an unknown tool: the right names, so the next call gets it right. */
export function toolNotFoundMessage(name: string, names: string[]): string {
  const ambiguous = names.filter((n) => withoutHash(n) === name);
  if (ambiguous.length > 1) {
    return `Ferramenta não encontrada: ${name}. Mais de uma ferramenta tem esse nome; chame uma destas, com o nome exato: ${ambiguous.join(", ")}.`;
  }
  // The bare name of an MCP tool ("brave_web_search") is the end of its qualified name.
  const distance = (n: string) => (withoutHash(n).endsWith(`_${name}`) ? 0 : editDistance(name, withoutHash(n)));
  const similar = names
    .map((n) => ({ n, d: distance(n) }))
    .filter(({ d }) => d <= Math.max(2, Math.floor(name.length / 4)))
    .sort((a, b) => a.d - b.d)
    .slice(0, MAX_SUGGESTIONS)
    .map(({ n }) => n);
  return similar.length
    ? `Ferramenta não encontrada: ${name}. Nomes parecidos: ${similar.join(", ")}. Chame com o nome exato, como aparece na lista de ferramentas.`
    : `Ferramenta não encontrada: ${name}. Use um dos nomes da lista de ferramentas.`;
}

export function qualifyMcpToolName(server: string, tool: string): string {
  const slug = (value: string, max: number) =>
    value.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "").slice(0, max) || "unnamed";
  const hash = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 8);
  return `mcp_${slug(server, 14)}_${slug(tool, 30)}_${hash}`;
}
