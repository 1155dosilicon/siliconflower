import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CompleteRequestSchema,
  CreateMessageRequestSchema,
  ElicitRequestSchema,
  ErrorCode,
  ListRootsRequestSchema,
  LoggingMessageNotificationSchema,
  McpError,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  SetLevelRequestSchema,
  ToolListChangedNotificationSchema,
  type ClientCapabilities,
  type CompleteRequest,
  type CreateMessageRequest,
  type CreateMessageResult,
  type ElicitRequest,
  type ElicitResult,
  type LoggingMessageNotification,
  type SetLevelRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { McpOAuthConfig, McpServerConfig, McpTool, McpToolAnnotations, MediaAttachment, ToolResult } from "./types.js";
import { APP_VERSION } from "./version.js";
import { log, redactSecrets } from "./logger.js";
import { untilAborted } from "./abort.js";
import { StdioTransport } from "./mcp-stdio.js";
import { fetchWithStreamEnd } from "./mcp-http.js";
import { withoutSecrets } from "./shell.js";
import { isWindows } from "./platform.js";
import { MAX_MEDIA_BYTES } from "./services/media.js";
import { completeFromCache } from "./services/completion.js";
import { estimateTokens } from "./context.js";
import { resolveWorkspaceRoot } from "./project.js";

export interface McpResource {
  server: string;
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpPrompt {
  server: string;
  name: string;
  description?: string;
  arguments?: McpPromptArgument[];
}

export interface McpPromptResult {
  description?: string;
  text: string;
}

export interface McpServerDetails {
  server: string;
  disabled: boolean;
  error?: string;
  tools: McpTool[];
  resources: McpResource[];
  prompts: McpPrompt[];
  stderr: string[];
  /** Lines of `notifications/message` (MCP logging) received from the server. */
  logs: string[];
}

interface ConnectedServer {
  name: string;
  config: McpServerConfig;
  client: Client;
  transport: Transport;
  tools: McpTool[];
  resources: McpResource[];
  prompts: McpPrompt[];
  instructions?: string;
  stderrLines: string[];
  /** The server process ended or the connection dropped: reconnect before the next call. */
  closed: boolean;
}

const MCP_CONNECT_TIMEOUT_MS = 20_000;
/** For all the lists read after the handshake together (tools, resources, prompts). */
const MCP_LIST_TIMEOUT_MS = 20_000;
/** What status() says of a server that died and was not called again yet. */
const CLOSED_ERROR = "conexão encerrada; será refeita na próxima chamada";
/** Default 5 min: covers slow Cargo/CMake builds (e.g. anvil-unix 180 s defaults) with headroom. */
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 300_000;
const MIN_MCP_CALL_TIMEOUT_MS = 5_000;
const MAX_MCP_CALL_TIMEOUT_MS = 1_800_000;
const MAX_INSTRUCTIONS_PER_SERVER_CHARS = 4_000;
const MAX_STDERR_LINES = 30;
const MAX_STDERR_LINE_CHARS = 400;
const MAX_SERVER_LOG_LINES = 30;
const MAX_SERVER_LOG_CHARS = 400;
const MAX_LIST_PAGES = 100;

/** Above this many deferred MCP tools (or their schema size), only a compact index is sent. */
export const LAZY_MCP_TOOL_THRESHOLD = 15;
/** Estimated tokens of MCP tool schemas above which deferred loading kicks in. */
export const LAZY_MCP_SCHEMA_TOKEN_THRESHOLD = 8_000;

export function mcpCallTimeoutMs(value: unknown): number {
  const n = Number(value);
  return value !== undefined && value !== null && Number.isFinite(n)
    ? Math.min(MAX_MCP_CALL_TIMEOUT_MS, Math.max(MIN_MCP_CALL_TIMEOUT_MS, Math.floor(n)))
    : DEFAULT_MCP_CALL_TIMEOUT_MS;
}

/** Transport chosen for a server entry: explicit `transport`/`type`, else inferred from `url`. */
export function mcpTransportKind(cfg: Pick<McpServerConfig, "transport" | "type" | "url">): "stdio" | "http" | "sse" {
  const kind = cfg.transport ?? cfg.type;
  if (kind === "sse" || kind === "http" || kind === "stdio") return kind;
  return typeof cfg.url === "string" && cfg.url.trim() ? "http" : "stdio";
}

/**
 * Basic OAuth: resolves a bearer token from a static `accessToken` or by the client-credentials
 * grant at `tokenUrl`. Exported so tests can exercise the token request without a transport.
 */
export async function fetchMcpOAuthToken(
  name: string,
  oauth: McpOAuthConfig,
  fetchImpl: typeof fetch = fetch
): Promise<{ token: string; expiresAt: number }> {
  if (oauth.accessToken?.trim()) return { token: oauth.accessToken.trim(), expiresAt: Number.MAX_SAFE_INTEGER };
  if (!oauth.tokenUrl?.trim() || !oauth.clientId?.trim()) {
    throw new Error(`oauth do servidor MCP "${name}" precisa de "accessToken" ou de "tokenUrl" e "clientId"`);
  }
  const form = new URLSearchParams({ grant_type: "client_credentials", client_id: oauth.clientId });
  if (oauth.clientSecret) form.set("client_secret", oauth.clientSecret);
  if (oauth.scope) form.set("scope", oauth.scope);
  let res: Response;
  try {
    res = await fetchImpl(oauth.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new Error(`oauth do servidor MCP "${name}": falha ao pedir token: ${e instanceof Error ? e.message : String(e)}`);
  }
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`oauth do servidor MCP "${name}": HTTP ${res.status} ao pedir token${body.trim() ? ` (${redactSecrets(body.trim().slice(0, 200))})` : ""}`);
  }
  let data: { access_token?: unknown; expires_in?: unknown };
  try {
    data = JSON.parse(body) as { access_token?: unknown; expires_in?: unknown };
  } catch {
    throw new Error(`oauth do servidor MCP "${name}": resposta do token não é JSON`);
  }
  if (typeof data.access_token !== "string" || !data.access_token) {
    throw new Error(`oauth do servidor MCP "${name}": resposta do token sem "access_token"`);
  }
  const expiresIn = Number(data.expires_in);
  const ttlMs = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 300_000;
  return { token: data.access_token, expiresAt: Date.now() + ttlMs };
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

/**
 * Client-side handlers for the MCP capabilities siliconflower announces: `elicitation` (a form
 * for the user) and `sampling` (a completion through the configured provider).
 */
export interface McpSamplingAnswer {
  model: string;
  role: "assistant";
  content: { type: "text"; text: string };
  stopReason?: string;
}

export interface McpClientHooks {
  elicit?: (server: string, params: ElicitRequest["params"], signal?: AbortSignal) => Promise<ElicitResult>;
  sample?: (server: string, params: CreateMessageRequest["params"], signal?: AbortSignal) => Promise<McpSamplingAnswer | undefined>;
}

/** MCP logging levels mapped to the levels of logger.ts. */
export function mcpLogLevel(level: string | undefined): "info" | "warn" | "error" {
  switch ((level ?? "").toLowerCase()) {
    case "warning":
      return "warn";
    case "error":
    case "critical":
    case "alert":
    case "emergency":
      return "error";
    default:
      return "info";
  }
}

/** The HTTP server no longer knows this session (it was restarted): only a new handshake helps. */
function isLostSession(e: unknown): boolean {
  return e instanceof StreamableHTTPError && (e.code === 404 || (e.code === 400 && /session|not initialized/i.test(e.message)));
}

/** The server refused the token before running anything. */
function isUnauthorized(e: unknown): boolean {
  if (e instanceof StreamableHTTPError) return e.code === 401;
  return e instanceof Error && /\(HTTP 401\)/.test(e.message); // the SSE transport has no error class for it
}

function oauthCacheKey(oauth: McpOAuthConfig): string {
  return `${oauth.tokenUrl}|${oauth.clientId}|${oauth.scope ?? ""}`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, serverName: string): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout de ${ms / 1000}s ao conectar ao servidor MCP "${serverName}"`));
    }, ms);
    promise.then(
      (v) => { clearTimeout(timer); resolvePromise(v); },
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
  resources?: number;
  prompts?: number;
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
  if (!(transport instanceof StdioTransport)) return;
  const keep = (rawLine: string) => {
    const clean = redactSecrets(rawLine.trim()).slice(0, MAX_STDERR_LINE_CHARS);
    if (!clean) return;
    bucket.push(clean);
    if (bucket.length > MAX_STDERR_LINES) bucket.shift();
    void log("info", `[MCP:${name} stderr] ${clean}`);
  };
  let pending = "";
  transport.stderr.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) keep(line);
  });
  // The reason of a crash often comes without a final line break.
  transport.stderr.on("end", () => keep(pending));
}

function mapSdkTool(serverName: string, t: { name: string; description?: string; inputSchema?: unknown; annotations?: unknown }): McpTool {
  const annotations = extractAnnotations(t.annotations);
  return {
    server: serverName,
    name: qualifyMcpToolName(serverName, t.name),
    originalName: t.name,
    description: t.description,
    inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
    ...(annotations ? { annotations } : {}),
    // Read-only MCP tools (e.g. LSP queries) can run in parallel with each other.
    concurrencySafe: annotations?.readOnlyHint === true && annotations?.destructiveHint !== true,
  };
}

function toolMatchesList(list: string[] | undefined, tool: McpTool): boolean {
  if (!Array.isArray(list) || !list.length) return false;
  return list.some((name) => name === tool.name || name === tool.originalName || name === withoutHash(tool.name));
}

/** Applies per-server `allowedTools` / `disabledTools` (qualified, hashed or original names). */
export function filterServerTools(tools: McpTool[], cfg: Pick<McpServerConfig, "allowedTools" | "disabledTools">): McpTool[] {
  let out = tools;
  if (Array.isArray(cfg.allowedTools) && cfg.allowedTools.length) out = out.filter((t) => toolMatchesList(cfg.allowedTools, t));
  if (Array.isArray(cfg.disabledTools) && cfg.disabledTools.length) out = out.filter((t) => !toolMatchesList(cfg.disabledTools, t));
  return out;
}

function rootsFor(cfg: McpServerConfig, cwd: string = process.cwd()): { uri: string; name: string }[] {
  const paths = cfg.roots?.length ? cfg.roots : [resolveWorkspaceRoot(cwd)];
  return paths.map((p) => {
    const abs = resolve(cwd, p);
    return { uri: pathToFileURL(abs).href, name: basename(abs) || abs };
  });
}

export class McpManager {
  /** Working directory of the workspace this manager belongs to (roots and stdio servers). */
  readonly cwd: string;
  private servers = new Map<string, ConnectedServer>();
  private failures: McpConnectFailure[] = [];
  private configured: string[] = [];
  private disabledServers = new Set<string>();
  private stderrHistory = new Map<string, string[]>();
  private configs = new Map<string, McpServerConfig>();
  /** Qualified names activated on demand (deferred loading). */
  private activeTools = new Set<string>();
  private changeListeners = new Set<() => void>();
  private oauthCache = new Map<string, { token: string; expiresAt: number }>();
  /** Fallback handlers for server-initiated requests (elicitation, sampling). */
  private defaultClientHooks: McpClientHooks = {};
  /**
   * Handlers registered by owner (one per session): a shared manager can have several sessions
   * attached, and closing one must not drop the handlers of another.
   */
  private clientHookSets = new Map<string, { hooks: McpClientHooks; seq: number }>();
  private clientHookSeq = 0;
  /** Last `logging/setLevel` requested by each server (informative). */
  private logLevels = new Map<string, string>();
  /** Recent `notifications/message` lines per server (shown by `/mcp <servidor>`). */
  private messageLogs = new Map<string, string[]>();
  /** Bumped on every state change; memoizes lazy selection for the hot path (estimateTokens). */
  private revision = 0;
  private toolCache: { revision: number; lazy: boolean; offered: McpTool[]; deferred: McpTool[] } | undefined;
  /** One reconnect attempt in flight per server: concurrent callers share it instead of racing. */
  private reconnects = new Map<string, Promise<ConnectedServer>>();
  /** Bumped by connectAll() and close(): the one that waited and is no longer the last gives up. */
  private generation = 0;
  /**
   * Aborted when a server is turned off, replaced by a new config or the manager closes: a
   * connection still being made for it is then dropped, never published.
   */
  private lives = new Map<string, AbortController>();
  /** Connections being made and transports being closed: close() waits for both. */
  private connecting = new Set<Promise<unknown>>();
  private disposing = new Set<Promise<void>>();
  private readonly connectTimeoutMs: number;
  private readonly listTimeoutMs: number;

  constructor(cwd: string = process.cwd(), timeouts: { connectMs?: number; listMs?: number } = {}) {
    this.cwd = resolve(cwd);
    this.connectTimeoutMs = timeouts.connectMs ?? MCP_CONNECT_TIMEOUT_MS;
    this.listTimeoutMs = timeouts.listMs ?? MCP_LIST_TIMEOUT_MS;
  }

  private life(name: string): AbortSignal {
    let life = this.lives.get(name);
    if (!life) this.lives.set(name, (life = new AbortController()));
    return life.signal;
  }

  private endLife(name: string): void {
    this.lives.get(name)?.abort(new Error(`Conexão com o servidor MCP "${name}" cancelada.`));
    this.lives.delete(name);
    this.reconnects.delete(name);
  }

  /** Closes a transport without failing; close() and setServerEnabled() wait for it. */
  private dispose(transport: Transport): Promise<void> {
    const closing = transport.close().catch(() => {}).finally(() => this.disposing.delete(closing));
    this.disposing.add(closing);
    return closing;
  }

  /** Ends every server and every connection in progress, and waits for their processes. */
  private async disposeAll(): Promise<void> {
    for (const name of [...this.lives.keys()]) this.endLife(name);
    const previous = [...this.servers.values()];
    this.servers.clear();
    for (const s of previous) {
      s.closed = true;
      void this.dispose(s.transport);
    }
    await Promise.allSettled([...this.connecting]);
    await Promise.allSettled([...this.disposing]);
  }

  private setFailure(server: string, error: string | undefined): void {
    this.failures = this.failures.filter((f) => f.server !== server);
    if (error) this.failures.push({ server, error });
  }

  /** The error of a connection attempt, with the last stderr lines of the server. */
  private failureText(server: string, e: unknown): string {
    const base = e instanceof Error ? e.message : String(e);
    const tail = this.stderrHistory.get(server)?.slice(-5) ?? [];
    return tail.length ? `${base} (stderr: ${tail.join(" | ")})` : base;
  }

  /** Why a server cannot be used right now; undefined when it can. */
  serverError(server: string): string | undefined {
    return this.failures.find((f) => f.server === server)?.error ?? (this.servers.get(server)?.closed ? CLOSED_ERROR : undefined);
  }

  /** Sets the fallback handlers used when no registered owner provides the capability. */
  setClientHooks(hooks: McpClientHooks | undefined): void {
    this.defaultClientHooks = hooks ?? {};
  }

  /**
   * Registers the handlers of one owner (a session) for server-initiated elicitation and
   * sampling. When several owners are registered, the most recent registration wins; removing
   * an owner only removes its own handlers.
   */
  registerClientHooks(owner: string, hooks: McpClientHooks): void {
    this.clientHookSets.set(owner, { hooks, seq: ++this.clientHookSeq });
  }

  /** Removes the handlers registered by `owner`; other owners are left untouched. */
  unregisterClientHooks(owner: string): void {
    this.clientHookSets.delete(owner);
  }

  /** The most recent registered handler for `kind`, then the fallback set by `setClientHooks`. */
  private hookFor<K extends keyof McpClientHooks>(kind: K): McpClientHooks[K] {
    let chosen: { hooks: McpClientHooks; seq: number } | undefined;
    for (const entry of this.clientHookSets.values()) {
      if (entry.hooks[kind] && (!chosen || entry.seq > chosen.seq)) chosen = entry;
    }
    return chosen ? chosen.hooks[kind] : this.defaultClientHooks[kind];
  }

  /** Called whenever the offered tools or server state change (list_changed, activation, reconnect). */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private notifyChange(): void {
    this.revision++;
    this.toolCache = undefined;
    for (const listener of [...this.changeListeners]) {
      try {
        listener();
      } catch (e) {
        void log("warn", `[MCP] listener de mudanca falhou: ${String(e)}`);
      }
    }
  }

  /**
   * Connects every configured server (skipping those with `enabled: false`).
   * Failures never throw: they are logged and exposed via connectFailures().
   */
  async connectAll(config: Record<string, McpServerConfig> | undefined): Promise<McpTool[]> {
    this.failures = [];
    this.configured = Object.keys(config ?? {});
    // A reconnect with a new config must not leave the previous server processes alive.
    const generation = ++this.generation;
    await this.disposeAll();
    if (generation !== this.generation) return this.allTools(); // closed or replaced meanwhile
    this.configs.clear();
    for (const [name, cfg] of Object.entries(config ?? {})) this.configs.set(name, cfg ?? {});
    this.disabledServers.clear();
    this.activeTools.clear();
    this.revision++;
    this.toolCache = undefined;
    if (!config) return [];
    const entries = Object.entries(config).filter(([name, cfg]) => {
      if (cfg?.enabled === false) {
        this.disabledServers.add(name);
        return false;
      }
      return true;
    });
    const results = await Promise.allSettled(
      entries.map(([name, cfg]) => this.open(name, cfg ?? {}))
    );
    for (const [i, r] of results.entries()) {
      if (r.status === "rejected") {
        const server = entries[i]?.[0] ?? "?";
        await log("error", `[MCP] falha ao conectar "${server}": ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
      }
    }
    return this.allTools();
  }

  connectFailures(): McpConnectFailure[] {
    return [...this.failures];
  }

  /** Every server given to connectAll, in the order of the config, for diagnosis and `/mcp`. */
  status(): McpServerStatus[] {
    return this.configured.map((server) => {
      const s = this.servers.get(server);
      return {
        server,
        tools: s?.tools.length ?? 0,
        ...(this.disabledServers.has(server) ? { disabled: true } : {}),
        error: this.serverError(server),
        ...(s?.resources.length ? { resources: s.resources.length } : {}),
        ...(s?.prompts.length ? { prompts: s.prompts.length } : {}),
      };
    });
  }

  /** Everything `/mcp <servidor>` shows: tools, resources, prompts and the stderr tail. */
  serverDetails(server: string): McpServerDetails | undefined {
    if (!this.configured.includes(server) && !this.servers.has(server)) return undefined;
    const s = this.servers.get(server);
    return {
      server,
      disabled: this.disabledServers.has(server),
      error: this.serverError(server),
      tools: s ? [...s.tools] : [],
      resources: s ? [...s.resources] : [],
      prompts: s ? [...s.prompts] : [],
      stderr: this.serverLogs(server),
      logs: this.serverMessageLogs(server),
    };
  }

  /** Recent stderr lines captured from a stdio MCP server (for `/mcp` diagnostics). */
  serverLogs(server: string): string[] {
    return [...(this.servers.get(server)?.stderrLines ?? this.stderrHistory.get(server) ?? [])];
  }

  /** Recent lines of MCP logging (`notifications/message`) received from a server. */
  serverMessageLogs(server: string): string[] {
    return [...(this.messageLogs.get(server) ?? [])];
  }

  /** Last `logging/setLevel` accepted for a server. */
  serverLogLevel(server: string): string | undefined {
    return this.logLevels.get(server);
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

  private async oauthToken(name: string, oauth: McpOAuthConfig): Promise<string> {
    if (oauth.accessToken?.trim()) return oauth.accessToken.trim();
    const key = oauthCacheKey(oauth);
    const cached = this.oauthCache.get(key);
    if (cached && cached.expiresAt > Date.now() + 10_000) return cached.token;
    const fresh = await fetchMcpOAuthToken(name, oauth);
    this.oauthCache.set(key, { token: fresh.token, expiresAt: fresh.expiresAt });
    return fresh.token;
  }

  private async headersFor(name: string, cfg: McpServerConfig): Promise<Record<string, string>> {
    const headers: Record<string, string> = { ...(cfg.headers ?? {}) };
    if (!cfg.oauth) return headers;
    if (Object.keys(headers).some((h) => h.toLowerCase() === "authorization")) return headers;
    headers.Authorization = `Bearer ${await this.oauthToken(name, cfg.oauth)}`;
    return headers;
  }

  private async transportFor(name: string, cfg: McpServerConfig): Promise<Transport> {
    const kind = mcpTransportKind(cfg);
    if (typeof cfg.url === "string" && cfg.url.trim()) {
      const url = new URL(cfg.url.trim());
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error(`"url" do servidor MCP "${name}" precisa ser http:// ou https://`);
      }
      const headers = await this.headersFor(name, cfg);
      const opts = Object.keys(headers).length ? { requestInit: { headers } } : undefined;
      return kind === "sse" ? new SSEClientTransport(url, opts) : new StreamableHTTPClientTransport(url, { ...opts, fetch: fetchWithStreamEnd });
    }
    if (kind === "sse" || kind === "http") {
      throw new Error(`o servidor MCP "${name}" com transporte "${kind}" precisa de "url"`);
    }
    if (typeof cfg.command !== "string" || !cfg.command.trim()) {
      throw new Error(`o servidor MCP "${name}" precisa de "command" (stdio) ou "url" (HTTP/SSE)`);
    }
    // The API key stays out of the server unless its own "env" sets it explicitly.
    const rawEnv = { ...withoutSecrets(process.env), ...(cfg.env ?? {}) };
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawEnv)) {
      if (v !== undefined && v !== null) {
        // To Windows `Path` and `PATH` are one variable: the server's own value, which comes last, wins.
        if (isWindows()) for (const same of Object.keys(cleanEnv)) if (same.toUpperCase() === k.toUpperCase()) delete cleanEnv[same];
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

    return new StdioTransport({
      command: resolvedCommand,
      args: cfg.args ?? [],
      env: cleanEnv,
      cwd: typeof cfg.cwd === "string" && cfg.cwd.trim() ? resolve(this.cwd, cfg.cwd.trim()) : this.cwd,
    });
  }

  private async listServerTools(s: ConnectedServer, limits?: () => RequestOptions): Promise<McpTool[]> {
    const out: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await s.client.listTools(cursor ? { cursor } : undefined, limits?.());
      for (const t of res.tools ?? []) out.push(mapSdkTool(s.name, t));
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    return out;
  }

  private async listServerResources(s: ConnectedServer, limits?: () => RequestOptions): Promise<McpResource[]> {
    const out: McpResource[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await s.client.listResources(cursor ? { cursor } : undefined, limits?.());
      for (const r of res.resources ?? []) {
        out.push({
          server: s.name,
          uri: r.uri,
          ...(r.name ? { name: r.name } : {}),
          ...(r.description ? { description: r.description } : {}),
          ...(r.mimeType ? { mimeType: r.mimeType } : {}),
        });
      }
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    return out;
  }

  private async listServerPrompts(s: ConnectedServer, limits?: () => RequestOptions): Promise<McpPrompt[]> {
    const out: McpPrompt[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await s.client.listPrompts(cursor ? { cursor } : undefined, limits?.());
      for (const p of res.prompts ?? []) {
        out.push({
          server: s.name,
          name: p.name,
          ...(p.description ? { description: p.description } : {}),
          ...(p.arguments?.length
            ? {
                arguments: p.arguments.map((a) => ({
                  name: a.name,
                  ...(a.description ? { description: a.description } : {}),
                  ...(a.required ? { required: true } : {}),
                })),
              }
            : {}),
        });
      }
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    return out;
  }

  private async refreshServerTools(s: ConnectedServer): Promise<void> {
    const name = s.name;
    if (s.closed) return;
    try {
      const tools = filterServerTools(await this.listServerTools(s), s.config);
      s.tools = tools;
      await log("info", `[MCP] "${name}" atualizou a lista de ferramentas (${tools.length})`);
      this.notifyChange();
    } catch (e) {
      await log("warn", `[MCP] "${name}": falha ao reler ferramentas: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async refreshServerResources(s: ConnectedServer): Promise<void> {
    const name = s.name;
    if (s.closed) return;
    try {
      s.resources = await this.listServerResources(s);
      await log("info", `[MCP] "${name}" atualizou a lista de recursos (${s.resources.length})`);
      this.notifyChange();
    } catch (e) {
      await log("warn", `[MCP] "${name}": falha ao reler recursos: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async refreshServerPrompts(s: ConnectedServer): Promise<void> {
    const name = s.name;
    if (s.closed) return;
    try {
      s.prompts = await this.listServerPrompts(s);
      await log("info", `[MCP] "${name}" atualizou a lista de prompts (${s.prompts.length})`);
      this.notifyChange();
    } catch (e) {
      await log("warn", `[MCP] "${name}": falha ao reler prompts: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Makes the connection and publishes it in `servers` once its lists were read, so nobody sees
   * a server without tools. `previous` is the dead connection it replaces, which stays published
   * until then and lends what the new one could not read.
   */
  private connect(name: string, cfg: McpServerConfig, previous?: ConnectedServer): Promise<void> {
    const attempt = this.openServer(name, cfg, this.life(name), previous).finally(() => this.connecting.delete(attempt));
    this.connecting.add(attempt);
    return attempt;
  }

  private async openServer(name: string, cfg: McpServerConfig, life: AbortSignal, previous?: ConnectedServer): Promise<void> {
    const stderrLines: string[] = [];
    this.stderrHistory.set(name, stderrLines);
    const transport = await untilAborted(this.transportFor(name, cfg), life);
    attachStderrCapture(name, transport, stderrLines);

    const client = new Client(
      { name: "siliconflower", version: APP_VERSION },
      {
        capabilities: {
          roots: { listChanged: true },
          // Elicitation is always announced: without an interactive terminal the fallback is `decline`.
          elicitation: {},
          // Sampling is announced per server: `"sampling": false` turns it off.
          ...(cfg.sampling === false ? {} : { sampling: {} }),
        } satisfies ClientCapabilities,
      }
    );
    const roots = rootsFor(cfg, this.cwd);
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots }));
    // Server-initiated requests: elicitation (form for the user), sampling (configured provider),
    // completion (caches of prompts/resources) and logging level.
    client.setRequestHandler(ElicitRequestSchema, async (req, extra) => {
      const params = req.params as ElicitRequest["params"];
      if ("mode" in params && params.mode !== undefined && params.mode !== "form") {
        await log("warn", `[MCP:${name}] elicitation em modo "${String(params.mode)}" não suportada; respondendo decline`);
        return { action: "decline" as const };
      }
      const elicit = this.hookFor("elicit");
      if (!elicit) {
        await log(
          "warn",
          `[MCP:${name}] elicitation recebida sem terminal interativo; respondendo decline: ${String((params as { message?: string }).message ?? "").slice(0, 160)}`
        );
        return { action: "decline" as const };
      }
      try {
        return await elicit(name, params, extra.signal);
      } catch (e) {
        await log("warn", `[MCP:${name}] elicitation falhou: ${e instanceof Error ? e.message : String(e)}`);
        return { action: "cancel" as const };
      }
    });
    // The SDK only lets the sampling handler be registered when the capability is announced.
    if (cfg.sampling !== false) {
      client.setRequestHandler(CreateMessageRequestSchema, async (req, extra) => {
        const sample = this.hookFor("sample");
        if (!sample) {
          throw new McpError(ErrorCode.InternalError, `sampling solicitado por "${name}" sem provedor configurado nesta sessão`);
        }
        const result = await sample(name, req.params, extra.signal);
        if (!result) throw new McpError(ErrorCode.InternalError, `sampling de "${name}" falhou: o provedor não respondeu`);
        return result as CreateMessageResult;
      });
    }
    client.setRequestHandler(CompleteRequestSchema, (req) => this.complete(name, req.params));
    client.setRequestHandler(SetLevelRequestSchema, async (req: SetLevelRequest) => {
      this.logLevels.set(name, req.params.level);
      await log("info", `[MCP:${name}] logging/setLevel: ${req.params.level}`);
      return {};
    });
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification: LoggingMessageNotification) => {
      void this.recordServerLog(name, notification.params);
    });
    try {
      life.throwIfAborted();
      await untilAborted(withTimeout(client.connect(transport, { timeout: this.connectTimeoutMs + 1_000, signal: life }), this.connectTimeoutMs, name), life);
    } catch (err) {
      // client.connect() already spawned the child process; if the handshake fails
      // or times out, close the transport so we don't leak an orphan process.
      const closed = this.dispose(transport);
      if (!life.aborted) await closed;
      throw err;
    }

    const instructions = client.getInstructions?.()?.trim() || previous?.instructions;
    const server: ConnectedServer = {
      name,
      config: cfg,
      client,
      transport,
      tools: [],
      resources: [],
      prompts: [],
      instructions,
      stderrLines,
      closed: false,
    };
    client.onclose = () => {
      const expected = server.closed;
      server.closed = true;
      void log("warn", `[MCP] conexao com "${name}" encerrada`);
      if (!expected && this.servers.get(name) === server) this.notifyChange();
    };
    // Manual handlers: react even if the server did not advertise listChanged in capabilities.
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => { void this.refreshServerTools(server); });
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () => { void this.refreshServerResources(server); });
    client.setNotificationHandler(PromptListChangedNotificationSchema, () => { void this.refreshServerPrompts(server); });

    // One deadline for everything below: each request alone would wait for the SDK's 60 s.
    const deadline = Date.now() + this.listTimeoutMs;
    const limits = (): RequestOptions => ({ signal: life, timeout: Math.max(1, deadline - Date.now()) });
    const caps = client.getServerCapabilities();
    let listError: string | undefined;
    try {
      server.tools = filterServerTools(await this.listServerTools(server, limits), cfg);
    } catch (err) {
      // The server stays connected. The schemas the model already has are still valid; without
      // them there is no tool to offer, and status() says why.
      const reason = err instanceof Error ? err.message : String(err);
      server.tools = previous?.tools ?? [];
      if (caps?.tools && !server.tools.length) listError = `conectou, mas não listou as ferramentas: ${reason}`;
      await log("warn", `[MCP] "${name}" conectou mas nao listou ferramentas: ${reason}`);
    }
    if (caps?.resources) {
      try {
        server.resources = await this.listServerResources(server, limits);
      } catch (err) {
        server.resources = previous?.resources ?? [];
        await log("warn", `[MCP] "${name}" nao listou recursos: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (caps?.prompts) {
      try {
        server.prompts = await this.listServerPrompts(server, limits);
      } catch (err) {
        server.prompts = previous?.prompts ?? [];
        await log("warn", `[MCP] "${name}" nao listou prompts: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (caps?.logging) {
      // Servers only send notifications/message after logging/setLevel; ask for info and up.
      try {
        await client.setLoggingLevel("info", limits());
        this.logLevels.set(name, "info");
      } catch (err) {
        await log("warn", `[MCP] "${name}" recusou logging/setLevel: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (life.aborted) {
      server.closed = true;
      void this.dispose(transport);
      life.throwIfAborted();
    }
    if (server.closed) {
      await this.dispose(transport);
      throw new Error("o servidor encerrou a conexão logo depois de conectar");
    }
    this.servers.set(name, server);
    this.setFailure(name, listError);
    this.notifyChange();
  }

  /**
   * Runs one reconnect attempt per server name. Concurrent callers (parallel tool calls,
   * `/mcp reconnect`, resource/prompt reads) share the same promise: only one `connect()`
   * runs, so the previous client/process is closed once and no fresh connection is leaked
   * when the last `servers.set()` wins. The entry is removed when the attempt settles, so a
   * failed reconnect is retried by the next call.
   */
  private dedupeReconnect(name: string, attempt: () => Promise<ConnectedServer>): Promise<ConnectedServer> {
    const inFlight = this.reconnects.get(name);
    if (inFlight) return inFlight;
    const promise = attempt().finally(() => {
      if (this.reconnects.get(name) === promise) this.reconnects.delete(name);
    });
    this.reconnects.set(name, promise);
    return promise;
  }

  /**
   * A server that died is started again before the next call. The call itself is never
   * repeated: it may have had an effect before the connection dropped.
   */
  private reconnect(server: ConnectedServer): Promise<ConnectedServer> {
    return this.open(server.name, server.config, server);
  }

  /** Connects (or reconnects) one server and records how it went for status(). */
  private open(name: string, cfg: McpServerConfig, previous?: ConnectedServer): Promise<ConnectedServer> {
    const life = this.life(name);
    return this.dedupeReconnect(name, async () => {
      try {
        if (previous) {
          await log("info", `[MCP] reconectando "${name}"`);
          previous.closed = true; // calls arriving now join this attempt
          await untilAborted(this.dispose(previous.transport), life);
        }
        life.throwIfAborted();
        await this.connect(name, cfg, previous);
      } catch (e) {
        if (life.aborted) throw e;
        const error = this.failureText(name, e);
        this.setFailure(name, error);
        this.notifyChange();
        throw new Error(error);
      }
      return this.servers.get(name)!;
    });
  }

  /** `/mcp reconnect <servidor>`: closes and connects again, refreshing tools/resources/prompts. */
  async reconnectServer(name: string): Promise<void> {
    const existing = this.servers.get(name);
    if (existing) {
      await this.reconnect(existing);
      return;
    }
    const cfg = this.configs.get(name);
    if (!cfg) throw new Error(`Servidor MCP "${name}" não está configurado.`);
    if (cfg.enabled === false) this.configs.set(name, { ...cfg, enabled: true });
    this.disabledServers.delete(name);
    await this.open(name, this.configs.get(name)!);
  }

  /** Tries again the servers that failed to connect (a warm runtime outlives a passing failure). */
  async retryFailed(): Promise<void> {
    const names = this.failures.map((f) => f.server).filter((name) => !this.disabledServers.has(name) && this.configs.has(name));
    await Promise.allSettled(names.map((name) => this.reconnectServer(name)));
  }

  /** `/mcp off <servidor>` / `/mcp on <servidor>` without closing the session. */
  async setServerEnabled(name: string, enabled: boolean): Promise<void> {
    const cfg = this.configs.get(name);
    if (!cfg) throw new Error(`Servidor MCP "${name}" não está configurado.`);
    if (!this.configured.includes(name)) this.configured.push(name);
    if (!enabled) {
      const s = this.servers.get(name);
      const inFlight = this.reconnects.get(name);
      this.endLife(name);
      this.servers.delete(name);
      this.disabledServers.add(name);
      this.setFailure(name, undefined);
      this.notifyChange();
      if (s) {
        s.closed = true;
        void this.dispose(s.transport);
      }
      await Promise.allSettled([inFlight]);
      await Promise.allSettled([...this.disposing]);
      await log("info", `[MCP] servidor "${name}" desativado`);
      return;
    }
    this.disabledServers.delete(name);
    const current = this.servers.get(name);
    // Already connected: a second process would replace it and leave the first one running.
    if (!current) await this.open(name, { ...cfg, enabled: true });
    else if (current.closed) await this.reconnect(current);
    else this.notifyChange();
    await log("ok", `[MCP] servidor "${name}" ativado`);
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

  /* ----------------------------- Lazy / deferred tools ----------------------------- */

  private computeToolSelection(): { lazy: boolean; offered: McpTool[]; deferred: McpTool[] } {
    if (this.toolCache?.revision === this.revision) return this.toolCache;
    const all = this.allTools();
    const candidates = all.filter((t) => this.servers.get(t.server)?.config.eager !== true);
    const lazy = shouldDeferMcpTools(candidates);
    const offered = lazy
      ? all.filter((t) => this.servers.get(t.server)?.config.eager === true || this.activeTools.has(t.name))
      : all;
    const offeredNames = new Set(offered.map((t) => t.name));
    const deferred = lazy ? all.filter((t) => !offeredNames.has(t.name)) : [];
    this.toolCache = { revision: this.revision, lazy, offered, deferred };
    return this.toolCache;
  }

  /** True while the non-eager MCP tools exceed the count or schema-size threshold. */
  isLazy(): boolean {
    return this.computeToolSelection().lazy;
  }

  /** Tools whose full schemas are sent now: all, or only eager/activated ones in lazy mode. */
  offeredTools(): McpTool[] {
    return [...this.computeToolSelection().offered];
  }

  /** Tools kept out of the request in lazy mode (listed compactly in the system prompt). */
  deferredTools(): McpTool[] {
    return [...this.computeToolSelection().deferred];
  }

  activateTool(name: string): McpTool {
    const tool = this.resolveTool(name);
    if (!tool) throw new Error(toolNotFoundMessage(name, this.allTools().map((t) => t.name)));
    if (!this.activeTools.has(tool.name)) {
      this.activeTools.add(tool.name);
      void log("info", `[MCP] ferramenta ativada sob demanda: ${tool.name}`);
      this.notifyChange();
    }
    return tool;
  }

  activateServer(server: string): McpTool[] {
    const s = this.servers.get(server);
    if (!s) throw new Error(`Servidor MCP "${server}" não conectado ou desconhecido.`);
    let changed = false;
    for (const t of s.tools) {
      if (!this.activeTools.has(t.name)) {
        this.activeTools.add(t.name);
        changed = true;
      }
    }
    if (changed) {
      void log("info", `[MCP] servidor ativado sob demanda: ${server} (${s.tools.length} ferramentas)`);
      this.notifyChange();
    }
    return [...s.tools];
  }

  allResources(server?: string): McpResource[] {
    const list = server ? [this.servers.get(server)].filter((s): s is ConnectedServer => Boolean(s)) : [...this.servers.values()];
    return list.flatMap((s) => s.resources);
  }

  allPrompts(server?: string): McpPrompt[] {
    const list = server ? [this.servers.get(server)].filter((s): s is ConnectedServer => Boolean(s)) : [...this.servers.values()];
    return list.flatMap((s) => s.prompts);
  }

  /**
   * Runs a request on a live connection, reconnecting first when it dropped. The reconnect is
   * shared with other callers, so cancelling only stops this one from waiting.
   */
  private async onLiveServer<T>(known: ConnectedServer, signal: AbortSignal | undefined, request: (s: ConnectedServer) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    const s = known.closed ? await untilAborted(this.reconnect(known), signal) : known;
    try {
      return await request(s);
    } catch (e) {
      const { oauth } = s.config;
      // The token goes in the headers fixed when connecting: a new one needs a new connection.
      if (oauth?.tokenUrl && !oauth.accessToken?.trim() && isUnauthorized(e)) {
        this.oauthCache.delete(oauthCacheKey(oauth));
        s.closed = true;
        this.notifyChange();
        throw new Error(`o servidor MCP "${s.name}" recusou o token de acesso (vencido ou revogado), sem executar o pedido; repita a chamada, que a conexão será refeita com um token novo`);
      }
      if (!isLostSession(e)) throw e;
      s.closed = true;
      this.notifyChange();
      throw new Error(`o servidor MCP "${s.name}" reiniciou e perdeu a sessão, sem executar o pedido; repita a chamada, que a conexão será refeita`);
    }
  }

  async readResource(opts: { server?: string; uri: string; signal?: AbortSignal }): Promise<ToolResult> {
    const uri = opts.uri.trim();
    if (!uri) throw new Error('Informe o "uri" do recurso.');
    let serverName = opts.server?.trim() || undefined;
    if (serverName) {
      if (!this.servers.has(serverName)) throw new Error(`Servidor MCP "${serverName}" não conectado ou desconhecido.`);
    } else {
      const matches = [...this.servers.values()].filter((s) => s.resources.some((r) => r.uri === uri)).map((s) => s.name);
      if (matches.length === 1) serverName = matches[0];
      else if (matches.length > 1) throw new Error(`O recurso "${uri}" existe em mais de um servidor (${matches.join(", ")}); informe "server".`);
      else if (this.servers.size === 1) serverName = [...this.servers.keys()][0];
      else throw new Error(`Recurso "${uri}" não encontrado nos servidores conectados. Use mcp_list_resources para ver os disponíveis.`);
    }
    const known = this.servers.get(serverName!)!;
    const res = await this.onLiveServer(known, opts.signal, (s) => s.client.readResource({ uri }, { signal: opts.signal }));
    return resourceContentsToResult((res.contents as unknown[]) ?? [], known.name);
  }

  async getPrompt(server: string, name: string, args: Record<string, string> = {}): Promise<McpPromptResult> {
    const s0 = this.servers.get(server);
    if (!s0) throw new Error(`Servidor MCP "${server}" não conectado ou desconhecido.`);
    let prompt = s0.prompts.find((p) => p.name === name);
    if (!prompt) {
      try {
        s0.prompts = await this.listServerPrompts(s0);
      } catch {
        /* the error below tells what is available */
      }
      prompt = s0.prompts.find((p) => p.name === name);
    }
    if (!prompt) {
      const available = s0.prompts.map((p) => p.name);
      throw new Error(`Prompt MCP "${name}" não encontrado em "${server}".${available.length ? ` Disponíveis: ${available.join(", ")}.` : ""}`);
    }
    const missing = (prompt.arguments ?? []).filter((a) => a.required && !args[a.name]?.trim()).map((a) => a.name);
    if (missing.length) {
      const usage = (prompt.arguments ?? []).map((a) => `${a.name}=${a.required ? "<valor>" : "[valor]"}`).join(" ");
      throw new Error(`Faltam argumentos para o prompt "${name}": ${missing.join(", ")}. Uso: /mcp:${server}:${name} ${usage}`.trimEnd());
    }
    const res = await this.onLiveServer(s0, undefined, (s) => s.client.getPrompt({ name, arguments: args }));
    return {
      ...(res.description ? { description: res.description } : {}),
      text: promptMessagesToText((res.messages as unknown[]) ?? []),
    };
  }

  /**
   * Answers `completion/complete` from this manager's caches: prompts of the server (argument
   * names and prompt names) and resource URIs, filtered by the value's prefix (at most 100).
   */
  complete(server: string, params: CompleteRequest["params"]): { completion: { values: string[]; total: number; hasMore: boolean } } {
    const s = this.servers.get(server);
    const prompts = (s?.prompts ?? []).map((p) => ({
      server: p.server,
      name: p.name,
      ...(p.description ? { description: p.description } : {}),
      ...(p.arguments ? { arguments: p.arguments.map((a) => ({ name: a.name, ...(a.description ? { description: a.description } : {}), ...(a.required ? { required: true } : {}) })) } : {}),
    }));
    const resources = (s?.resources ?? []).map((r) => ({
      server: r.server,
      uri: r.uri,
      ...(r.name ? { name: r.name } : {}),
    }));
    return completeFromCache(
      {
        ref: params.ref as { type?: string; name?: string; uri?: string },
        argument: { name: params.argument?.name, value: params.argument?.value },
      },
      prompts,
      resources
    );
  }

  /** Stores and logs a `notifications/message` line (secrets redacted). */
  private async recordServerLog(
    server: string,
    params: { level?: string; logger?: string; data?: unknown }
  ): Promise<void> {
    const raw = typeof params.data === "string" ? params.data : JSON.stringify(params.data ?? "");
    const text = redactSecrets(String(raw ?? "")).slice(0, MAX_SERVER_LOG_CHARS);
    const line = `[${params.level ?? "info"}]${params.logger ? ` ${params.logger}:` : ""} ${text}`;
    const bucket = this.messageLogs.get(server) ?? [];
    bucket.push(line);
    if (bucket.length > MAX_SERVER_LOG_LINES) bucket.shift();
    this.messageLogs.set(server, bucket);
    await log(mcpLogLevel(params.level), `[MCP:${server}] ${line}`);
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signalOrOpts?: AbortSignal | McpCallOptions
  ): Promise<ToolResult> {
    const tool = this.resolveTool(name);
    const known = tool && this.servers.get(tool.server);
    if (!tool || !known) throw new Error(toolNotFoundMessage(name, this.allTools().map((t) => t.name)));
    const opts: McpCallOptions = signalOrOpts instanceof AbortSignal ? { signal: signalOrOpts } : (signalOrOpts ?? {});
    const timeout = mcpCallTimeoutMs(known.config.timeoutMs);

    const res = await this.onLiveServer(known, opts.signal, (s) => s.client.callTool(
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
    ));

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
    this.generation++;
    await this.disposeAll();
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

/** Contents returned by `resources/read`: text blocks stay text, valid images become attachments. */
function resourceContentsToResult(contents: unknown[], serverName: string): ToolResult {
  const parts: string[] = [];
  const media: MediaAttachment[] = [];
  for (const [index, raw] of contents.entries()) {
    if (!raw || typeof raw !== "object") {
      parts.push(String(raw));
      continue;
    }
    const c = raw as { uri?: unknown; text?: unknown; blob?: unknown; mimeType?: unknown };
    const uri = String(c.uri ?? "");
    if (typeof c.text === "string") {
      parts.push(c.text);
      continue;
    }
    if (typeof c.blob === "string") {
      const mime = String(c.mimeType ?? "").toLowerCase();
      const approxBytes = Math.floor((c.blob.length * 3) / 4);
      if (SUPPORTED_IMAGE_MIMES.has(mime) && c.blob.length > 0 && approxBytes <= MAX_MEDIA_BYTES) {
        const ext = mime.split("/")[1] ?? "png";
        media.push({ kind: "image", path: `mcp-resource-${serverName}-${index + 1}.${ext}`, mime, data: c.blob });
        parts.push(`[imagem do recurso ${uri} anexada (${mime})]`);
        continue;
      }
      parts.push(`[recurso ${uri} omitido: conteúdo binário (${mime || "tipo desconhecido"}, ${c.blob.length} caracteres em Base64)]`);
      continue;
    }
    parts.push(JSON.stringify(raw));
  }
  return {
    result: parts.join("\n") || "(recurso vazio)",
    isError: false,
    ...(media.length ? { media } : {}),
  };
}

function promptBlockText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return String(raw);
  const block = raw as {
    type?: unknown;
    text?: unknown;
    data?: unknown;
    mimeType?: unknown;
    uri?: unknown;
    name?: unknown;
    description?: unknown;
    resource?: { uri?: unknown; text?: unknown; blob?: unknown; mimeType?: unknown };
  };
  if (typeof block.text === "string") return block.text;
  if (block.type === "resource" && block.resource) {
    if (typeof block.resource.text === "string") return block.resource.text;
    return `[recurso ${String(block.resource.uri ?? "")} omitido: conteúdo binário (${String(block.resource.mimeType ?? "tipo desconhecido")})]`;
  }
  if (block.type === "resource_link") {
    return `[recurso ${String(block.uri ?? "")}${block.name ? ` (${String(block.name)})` : ""}${block.description ? `: ${String(block.description)}` : ""}]`;
  }
  if (typeof block.data === "string") {
    const kind = MEDIA_NAMES[String(block.type)] ?? String(block.type ?? "conteúdo");
    return `[${kind} omitido(a) (${String(block.mimeType ?? "tipo desconhecido")}, ${block.data.length} caracteres em Base64)]`;
  }
  return JSON.stringify(raw);
}

/** Flattens the messages of a `prompts/get` result into the text handed to the model. */
export function promptMessagesToText(messages: unknown[]): string {
  const out: string[] = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") {
      out.push(String(raw));
      continue;
    }
    const msg = raw as { role?: unknown; content?: unknown };
    const role = String(msg.role ?? "user");
    const text = promptBlockText(msg.content);
    out.push(`[${role}]\n${text}`);
  }
  return out.join("\n\n") || "(prompt vazio)";
}

/** Tool schema size that decides whether deferred loading kicks in (name, description and parameters). */
function mcpToolsSchemaTokens(tools: McpTool[]): number {
  return estimateTokens(JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description ?? "", parameters: t.inputSchema }))));
}

/** True when this set of MCP tools is large enough to be deferred behind a compact index. */
export function shouldDeferMcpTools(tools: McpTool[]): boolean {
  if (tools.length > LAZY_MCP_TOOL_THRESHOLD) return true;
  return mcpToolsSchemaTokens(tools) > LAZY_MCP_SCHEMA_TOKEN_THRESHOLD;
}

/** Compact index of deferred tools: one short line each, grouped by server. */
export function formatMcpToolIndex(tools: McpTool[]): string {
  if (!tools.length) return "";
  const byServer = new Map<string, McpTool[]>();
  for (const t of tools) {
    const list = byServer.get(t.server) ?? [];
    list.push(t);
    byServer.set(t.server, list);
  }
  const lines: string[] = [];
  for (const [server, list] of byServer) {
    lines.push(`- servidor "${server}" (${list.length} ferramenta(s)):`);
    for (const t of list) {
      const desc = (t.description ?? "").replace(/\s+/g, " ").trim();
      const short = desc.length > 100 ? `${desc.slice(0, 99)}…` : desc;
      const ro = t.annotations?.readOnlyHint === true ? " [somente leitura]" : "";
      lines.push(`  - ${t.name}${ro}${short ? ` — ${short}` : ""}`);
    }
  }
  return lines.join("\n");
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

export function editDistance(a: string, b: string): number {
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

/** Shell tool names of other agents, which models call out of habit. */
const SHELL_ALIASES = new Set(["bash", "sh", "shell", "terminal", "exec", "run_shell", "shell_exec"]);

/** Names that share a whole word with the unknown one (`run_command` → `execute_command`). */
function namesSharingWord(name: string, names: string[]): string[] {
  if (SHELL_ALIASES.has(name.toLowerCase()) && names.includes("execute_command")) return ["execute_command"];
  const words = new Set(name.toLowerCase().split(/[_-]/).filter((word) => word.length >= 4));
  const shared = (n: string) => withoutHash(n).toLowerCase().split(/[_-]/).filter((word) => words.has(word)).length;
  return names
    .map((n) => ({ n, count: shared(n) }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => b.count - a.count)
    .map(({ n }) => n);
}

/** The answer to a call of an unknown tool: the right names, so the next call gets it right. */
export function toolNotFoundMessage(name: string, names: string[]): string {
  const ambiguous = names.filter((n) => withoutHash(n) === name);
  if (ambiguous.length > 1) {
    return `Ferramenta não encontrada: ${name}. Mais de uma ferramenta tem esse nome; chame uma destas, com o nome exato: ${ambiguous.join(", ")}.`;
  }
  // The bare name of an MCP tool ("brave_web_search") is the end of its qualified name.
  const distance = (n: string) => (withoutHash(n).endsWith(`_${name}`) ? 0 : editDistance(name, withoutHash(n)));
  const close = names
    .map((n) => ({ n, d: distance(n) }))
    .filter(({ d }) => d <= Math.max(2, Math.floor(name.length / 4)))
    .sort((a, b) => a.d - b.d)
    .map(({ n }) => n);
  const similar = (close.length ? close : namesSharingWord(name, names)).slice(0, MAX_SUGGESTIONS);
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
