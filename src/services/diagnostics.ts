import { resolve } from "node:path";
import { log } from "../logger.js";
import type { McpManager } from "../mcp.js";
import type { McpTool, ToolResult } from "../types.js";
import { languageForFile, type LspLanguage, type LspManager, type LspSeverity } from "./lsp.js";

/** How long the post-edit diagnostics query may take before the edit answer goes out. */
export const DIAGNOSTICS_TIMEOUT_MS = 4000;
const MAX_FEEDBACK_ITEMS = 20;

export type DiagnosticSeverity = LspSeverity;

export interface Diagnostic {
  line: number;
  column: number;
  severity: DiagnosticSeverity;
  message: string;
  source?: string;
  code?: string;
}

export interface DiagnosticsSnapshot {
  source: "mcp" | "lsp";
  server?: string;
  file: string;
  diagnostics: Diagnostic[];
  incomplete: boolean;
}

export interface DiagnosticsOptions {
  mcp?: McpManager | null;
  lsp?: LspManager | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Session-owned store of already reported diagnostics (see SessionContext). */
  store?: DiagnosticsStore;
}

/**
 * Languages already covered by a connected MCP server that exposes `lsp_diagnostics`.
 * The native LSP client skips those languages so `clangd`/`rust-analyzer` are not duplicated
 * when a server such as anvil-unix is already handling them.
 */
export function languagesCoveredByMcp(mcp?: McpManager | null): Set<LspLanguage> {
  const covered = new Set<LspLanguage>();
  if (!mcp || typeof mcp.allTools !== "function") return covered;
  const tools: McpTool[] = mcp.allTools();
  const lspServers = new Set<string>();
  for (const tool of tools) {
    const base = (tool.originalName ?? tool.name).toLowerCase();
    if (base === "lsp_diagnostics" || base.endsWith("_lsp_diagnostics") || base.includes("lsp_diagnostics")) {
      lspServers.add(tool.server);
    }
  }
  if (lspServers.size === 0) return covered;

  const perServer = new Map<string, string>();
  for (const server of lspServers) perServer.set(server, server);
  for (const tool of tools) {
    if (!lspServers.has(tool.server)) continue;
    const text = `${perServer.get(tool.server) ?? ""} ${tool.name} ${tool.originalName ?? ""} ${tool.description ?? ""}`;
    perServer.set(tool.server, text);
  }
  if (typeof mcp.serverInstructions === "function") {
    for (const entry of mcp.serverInstructions()) {
      if (!lspServers.has(entry.server)) continue;
      perServer.set(entry.server, `${perServer.get(entry.server) ?? ""} ${entry.instructions}`);
    }
  }
  for (const text of perServer.values()) {
    if (/\brust\b|\brust-analyzer\b|\brust_analyzer\b/i.test(text)) covered.add("rust");
    if (/\bc\/c\+\+|\bc\+\+|\bclangd?\b/i.test(text)) covered.add("c");
    if (/\btypescript\b|\bjavascript\b|\btypescript-language-server\b|\bts\/js\b/i.test(text)) covered.add("typescript");
    if (/\bpython\b|\bpyright\b/i.test(text)) covered.add("python");
    if (/\bgolang\b|\bgopls\b/i.test(text)) covered.add("go");
  }
  return covered;
}

function findLspDiagnosticsTool(mcp?: McpManager | null): McpTool | undefined {
  if (!mcp || typeof mcp.allTools !== "function") return undefined;
  const candidates = mcp.allTools().filter((tool) => {
    const base = (tool.originalName ?? tool.name).toLowerCase();
    return base === "lsp_diagnostics" || base.endsWith("_lsp_diagnostics") || base.includes("lsp_diagnostics");
  });
  return candidates.find((tool) => (tool.originalName ?? tool.name).toLowerCase() === "lsp_diagnostics") ?? candidates[0];
}

function clampTimeout(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DIAGNOSTICS_TIMEOUT_MS;
  return Math.min(30_000, Math.max(500, Math.floor(n)));
}

interface McpDiagnosticsPayload {
  diagnostics?: unknown;
  complete?: unknown;
}

function normalizeMcpDiagnostic(raw: unknown): Diagnostic | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as {
    line?: unknown;
    col?: unknown;
    column?: unknown;
    severity?: unknown;
    message?: unknown;
    source?: unknown;
    code?: unknown;
  };
  const lineRaw = Number(item.line ?? 1);
  const colRaw = Number(item.col ?? item.column ?? 1);
  const severityText = String(item.severity ?? "error").toLowerCase();
  const severity: DiagnosticSeverity =
    severityText === "warning" || severityText === "warn"
      ? "warning"
      : severityText === "info" || severityText === "information"
        ? "info"
        : severityText === "hint"
          ? "hint"
          : "error";
  const message = String(item.message ?? "").trim();
  if (!message) return null;
  const code = item.code === undefined || item.code === null ? undefined : String(item.code);
  return {
    line: Number.isFinite(lineRaw) && lineRaw > 0 ? Math.floor(lineRaw) : 1,
    column: Number.isFinite(colRaw) && colRaw > 0 ? Math.floor(colRaw) : 1,
    severity,
    message,
    ...(typeof item.source === "string" && item.source ? { source: item.source } : {}),
    ...(code ? { code } : {}),
  };
}

function parseMcpDiagnostics(result: ToolResult): { diagnostics: Diagnostic[]; incomplete: boolean } | null {
  if (result.isError) return null;
  const text = result.result.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as McpDiagnosticsPayload;
    if (!parsed || typeof parsed !== "object") return null;
    const raw = Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [];
    const diagnostics = raw
      .map(normalizeMcpDiagnostic)
      .filter((item): item is Diagnostic => item !== null)
      .sort((a, b) => a.line - b.line || a.column - b.column);
    return { diagnostics, incomplete: parsed.complete === false };
  } catch {
    return null;
  }
}

async function callMcpDiagnostics(
  mcp: McpManager,
  tool: McpTool,
  filePath: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ diagnostics: Diagnostic[]; incomplete: boolean } | null> {
  if (signal?.aborted) return null;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolveTimeout) => {
      timer = setTimeout(() => {
        controller.abort();
        resolveTimeout(null);
      }, timeoutMs);
    });
    const properties = (tool.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
    const args: Record<string, unknown> = { file: filePath };
    if (properties && "wait_ms" in properties) args.wait_ms = Math.max(500, timeoutMs - 500);
    const call = mcp.callTool(tool.name, args, { signal: controller.signal });
    const result = await Promise.race([call, timeout]);
    if (!result) return null;
    return parseMcpDiagnostics(result);
  } catch (e) {
    void log("warn", `[Diagnósticos] falha no MCP ${tool.server}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Queries diagnostics after an edit: the connected MCP `lsp_diagnostics` tool when it covers
 * the file's language (or when the extension has no native language mapping), otherwise the
 * native LSP client (never both). Returns null when there is no server to ask or the query failed.
 */
export async function collectDiagnostics(
  filePath: string,
  opts: DiagnosticsOptions = {}
): Promise<DiagnosticsSnapshot | null> {
  if (opts.signal?.aborted) return null;
  const timeoutMs = clampTimeout(opts.timeoutMs);
  const info = languageForFile(filePath);
  const covered = languagesCoveredByMcp(opts.mcp);
  const mcpTool = findLspDiagnosticsTool(opts.mcp);
  const mcpCoversFile = Boolean(
    mcpTool &&
      // Unmapped extensions (e.g. .vue/.zig) have no native client to fall back to: ask MCP.
      (!info || covered.size === 0 || covered.has(info.language))
  );

  if (mcpTool && mcpCoversFile && opts.mcp) {
    const result = await callMcpDiagnostics(opts.mcp, mcpTool, filePath, timeoutMs, opts.signal);
    if (result) {
      return {
        source: "mcp",
        server: mcpTool.server,
        file: filePath,
        diagnostics: result.diagnostics,
        incomplete: result.incomplete,
      };
    }
    // The language is covered by MCP: do not start a duplicate native server (clangd/rust-analyzer).
    if (info && covered.has(info.language)) return null;
  }

  if (info && opts.lsp && !covered.has(info.language)) {
    const result = await opts.lsp.getDiagnostics(filePath, {
      timeoutMs,
      signal: opts.signal,
      disabledLanguages: covered,
    });
    if (result) {
      return {
        source: "lsp",
        file: filePath,
        diagnostics: result.diagnostics,
        incomplete: result.incomplete,
      };
    }
  }
  return null;
}

/** Weak references to every store, so the test hook can clear them all without keeping them alive. */
const liveDiagnosticsStores = new Set<WeakRef<DiagnosticsStore>>();

/**
 * Per-file diagnostics already reported to the model. Each session owns one (through
 * SessionContext), so another session or workspace starts clean, and old files are evicted
 * (LRU) so long sessions do not grow without bound.
 */
export class DiagnosticsStore {
  private readonly seen = new Map<string, Set<string>>();
  private readonly maxFiles: number;

  constructor(maxFiles = 500) {
    this.maxFiles = Math.max(1, Math.floor(maxFiles));
    if (liveDiagnosticsStores.size > 256) {
      for (const ref of liveDiagnosticsStores) if (!ref.deref()) liveDiagnosticsStores.delete(ref);
    }
    liveDiagnosticsStores.add(new WeakRef(this));
  }

  get size(): number {
    return this.seen.size;
  }

  get(filePath: string): Set<string> | undefined {
    return this.seen.get(filePath);
  }

  set(filePath: string, signatures: Iterable<string>): void {
    // Re-insert so a file touched again becomes the most recent one.
    this.seen.delete(filePath);
    this.seen.set(filePath, new Set(signatures));
    while (this.seen.size > this.maxFiles) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  clear(): void {
    this.seen.clear();
  }
}

/** Process-wide fallback for direct calls without a session context (tests, internal calls). */
export const defaultDiagnosticsStore = new DiagnosticsStore();
/** Diagnostics state keyed by an owner already shared with the call (e.g. a session's FileStateStore). */
const diagnosticsStoresByOwner = new WeakMap<object, DiagnosticsStore>();

/** Diagnostics store owned by `owner`, created on first use. */
export function diagnosticsStoreFor(owner: object): DiagnosticsStore {
  let store = diagnosticsStoresByOwner.get(owner);
  if (!store) {
    store = new DiagnosticsStore();
    diagnosticsStoresByOwner.set(owner, store);
  }
  return store;
}

/** Test hook: forget which diagnostics were already reported per file. */
export function resetDiagnosticsState(): void {
  for (const ref of liveDiagnosticsStores) {
    const store = ref.deref();
    if (store) store.clear();
    else liveDiagnosticsStores.delete(ref);
  }
}

function signature(d: Diagnostic): string {
  return `${d.severity}|${d.line}|${d.column}|${d.message}`;
}

/**
 * Post-edit feedback: compares the diagnostics with the previous snapshot of the file and
 * returns only new errors, ready to be appended to the edit tool result. Returns "" when
 * there is nothing new (or no server).
 */
export async function diagnosticsFeedback(
  filePath: string,
  opts: DiagnosticsOptions = {}
): Promise<string> {
  try {
    const snapshot = await collectDiagnostics(filePath, opts);
    if (!snapshot) return "";
    const key = resolve(filePath);
    const store = opts.store ?? defaultDiagnosticsStore;
    const previous = store.get(key) ?? new Set<string>();
    const current = snapshot.diagnostics.map(signature);
    store.set(key, current);
    const fresh = snapshot.diagnostics.filter((d) => d.severity === "error" && !previous.has(signature(d)));
    if (fresh.length === 0) return "";
    const label = snapshot.source === "mcp" && snapshot.server ? `lsp_diagnostics (${snapshot.server})` : "LSP nativo";
    const shown = fresh.slice(0, MAX_FEEDBACK_ITEMS);
    const lines = shown.map((d) => {
      const tag = [d.source, d.code].filter(Boolean).join(" ");
      return `${snapshot.file}:${d.line}:${d.column}: erro: ${d.message}${tag ? ` [${tag}]` : ""}`;
    });
    let out = `--- Diagnósticos pós-edição (${label}) ---\nNovos erros (${fresh.length}):\n${lines.join("\n")}`;
    if (fresh.length > shown.length) out += `\n... e mais ${fresh.length - shown.length} erro(s).`;
    if (snapshot.incomplete) out += `\n(aviso: o servidor LSP ainda estava analisando; a lista pode estar incompleta)`;
    return out;
  } catch (e) {
    void log("warn", `[Diagnósticos] falha em ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
    return "";
  }
}
