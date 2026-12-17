import { spawn, type ChildProcess } from "node:child_process";
import { access, constants, readFile, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { log } from "../logger.js";
import { killProcessTree, withoutSecrets } from "../shell.js";
import { APP_VERSION } from "../version.js";

/**
 * Native LSP client: one language server per language, spawned lazily on the first
 * diagnostics request and kept alive for the lifetime of the workspace runtime. Languages
 * already served by a connected MCP server (e.g. anvil-unix for Rust/C/C++) are skipped by
 * the caller so the same server is never started twice.
 */
export type LspLanguage = "typescript" | "rust" | "c" | "python" | "go";
export type LspSeverity = "error" | "warning" | "info" | "hint";

export interface LspDiagnostic {
  /** 1-based start line, like the source file. */
  line: number;
  /** 1-based start column. */
  column: number;
  severity: LspSeverity;
  message: string;
  source?: string;
  code?: string;
}

export interface LspDiagnosticsResult {
  language: LspLanguage;
  diagnostics: LspDiagnostic[];
  /** True when the wait ended before the server published diagnostics (cold start/analysis). */
  incomplete: boolean;
}

export interface LspServerCandidate {
  command: string;
  args: string[];
}

export interface LspFileLanguage {
  language: LspLanguage;
  /** Language id sent in textDocument/didOpen. */
  id: string;
}

export const DEFAULT_LSP_DIAGNOSTICS_TIMEOUT_MS = 4000;

/** Lazy-spawned server per language, in preference order. */
export const LSP_SERVER_CANDIDATES: Record<LspLanguage, LspServerCandidate[]> = {
  typescript: [{ command: "typescript-language-server", args: ["--stdio"] }],
  rust: [{ command: "rust-analyzer", args: [] }],
  c: [{ command: "clangd", args: [] }],
  python: [
    { command: "basedpyright-langserver", args: ["--stdio"] },
    { command: "pyright-langserver", args: ["--stdio"] },
  ],
  go: [{ command: "gopls", args: ["serve"] }],
};

export function languageForFile(filePath: string): LspFileLanguage | null {
  switch (extname(filePath).toLowerCase()) {
    case ".ts":
    case ".mts":
    case ".cts":
      return { language: "typescript", id: "typescript" };
    case ".tsx":
      return { language: "typescript", id: "typescriptreact" };
    case ".js":
    case ".mjs":
    case ".cjs":
      return { language: "typescript", id: "javascript" };
    case ".jsx":
      return { language: "typescript", id: "javascriptreact" };
    case ".rs":
      return { language: "rust", id: "rust" };
    case ".c":
    case ".h":
      return { language: "c", id: "c" };
    case ".cc":
    case ".cpp":
    case ".cxx":
    case ".hpp":
    case ".hh":
    case ".hxx":
      return { language: "c", id: "cpp" };
    case ".py":
    case ".pyi":
      return { language: "python", id: "python" };
    case ".go":
      return { language: "go", id: "go" };
    default:
      return null;
  }
}

const executableCache = new Map<string, string | null>();

/** Test hook: forget which executables were found on PATH. */
export function resetExecutableCache(): void {
  executableCache.clear();
}

async function findExecutable(command: string): Promise<string | null> {
  if (executableCache.has(command)) return executableCache.get(command) ?? null;
  let found: string | null = null;
  if (command.includes("/")) {
    try {
      await access(command, constants.X_OK);
      if ((await stat(command)).isFile()) found = command;
    } catch {
      /* not executable */
    }
  } else {
    for (const dir of (process.env.PATH ?? "").split(":")) {
      if (!dir) continue;
      const candidate = join(dir, command);
      try {
        await access(candidate, constants.X_OK);
        if ((await stat(candidate)).isFile()) {
          found = candidate;
          break;
        }
      } catch {
        /* keep looking */
      }
    }
  }
  executableCache.set(command, found);
  return found;
}

interface RawLspPosition {
  line?: number;
  character?: number;
}

interface RawLspDiagnostic {
  range?: { start?: RawLspPosition; end?: RawLspPosition };
  severity?: number;
  code?: string | number;
  source?: string;
  message?: string;
}

interface ServerCapabilitiesLike {
  textDocumentSync?: number | { save?: boolean | { includeText?: boolean } };
}

type PublishWaiter = (diagnostics: RawLspDiagnostic[] | null) => void;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const MAX_STDERR_TAIL_LINES = 8;

function findHeaderEnd(buffer: Buffer): { index: number; next: number } | null {
  const crlf = buffer.indexOf("\r\n\r\n");
  const lf = buffer.indexOf("\n\n");
  if (crlf === -1 && lf === -1) return null;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, next: crlf + 4 };
  return { index: lf, next: lf + 2 };
}

function normalizeDiagnostics(raw: RawLspDiagnostic[]): LspDiagnostic[] {
  return raw
    .map((d) => {
      const severity: LspSeverity =
        d.severity === 2 ? "warning" : d.severity === 3 ? "info" : d.severity === 4 ? "hint" : "error";
      const start = d.range?.start;
      const code = d.code === undefined || d.code === null ? undefined : String(d.code);
      return {
        line: (start?.line ?? 0) + 1,
        column: (start?.character ?? 0) + 1,
        severity,
        message: String(d.message ?? "").trim(),
        ...(d.source ? { source: String(d.source) } : {}),
        ...(code ? { code } : {}),
      };
    })
    .filter((d) => d.message.length > 0)
    .sort((a, b) => a.line - b.line || a.column - b.column);
}

class LspClient {
  private readonly proc: ChildProcess;
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly waiters = new Map<string, Set<PublishWaiter>>();
  private readonly lastPublished = new Map<string, RawLspDiagnostic[]>();
  private readonly openDocs = new Map<string, string>();
  private readonly versions = new Map<string, number>();
  private initPromise: Promise<void> | undefined;
  private saveIncludeText = false;
  private closed = false;
  private readonly stderrTail: string[] = [];
  private readonly commandLabel: string;

  constructor(
    private readonly opts: {
      command: string;
      args: string[];
      rootDir: string;
      language: LspLanguage;
      initTimeoutMs?: number;
      env?: Record<string, string>;
      onExit?: () => void;
    }
  ) {
    this.commandLabel = `${basename(opts.command)}`;
    this.proc = spawn(opts.command, opts.args, {
      cwd: opts.rootDir,
      env: { ...withoutSecrets(), ...(opts.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    this.proc.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        const clean = line.trim();
        if (!clean) continue;
        this.stderrTail.push(clean.slice(0, 300));
        if (this.stderrTail.length > MAX_STDERR_TAIL_LINES) this.stderrTail.shift();
      }
    });
    this.proc.stdin?.on("error", () => {
      /* the process may have exited already */
    });
    this.proc.on("error", (err) => {
      this.failAll(new Error(`falha ao iniciar ${this.commandLabel}: ${err.message}`));
    });
    this.proc.on("exit", (code, signal) => {
      const tail = this.stderrTail.length ? ` (stderr: ${this.stderrTail.slice(-3).join(" | ")})` : "";
      this.failAll(new Error(`${this.commandLabel} encerrou (${code ?? signal ?? "?"})${tail}`));
      opts.onExit?.();
    });
  }

  ensureInitialized(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.initialize();
    return this.initPromise;
  }

  private async initialize(): Promise<void> {
    const rootUri = pathToFileURL(this.opts.rootDir).href;
    const res = await this.request(
      "initialize",
      {
        processId: process.pid,
        clientInfo: { name: "siliconflower", version: APP_VERSION },
        rootUri,
        rootPath: this.opts.rootDir,
        workspaceFolders: [{ uri: rootUri, name: basename(this.opts.rootDir) || "workspace" }],
        capabilities: {
          workspace: { configuration: true, workspaceFolders: true },
          textDocument: {
            synchronization: { didSave: true, dynamicRegistration: false },
            publishDiagnostics: { relatedInformation: false },
          },
        },
      },
      this.opts.initTimeoutMs ?? 10_000
    );
    const capabilities = ((res as { capabilities?: ServerCapabilitiesLike } | null)?.capabilities ?? {}) as ServerCapabilitiesLike;
    const sync = capabilities.textDocumentSync;
    this.saveIncludeText =
      typeof sync === "object" &&
      sync !== null &&
      typeof sync.save === "object" &&
      sync.save !== null &&
      sync.save.includeText === true;
    this.notify("initialized", {});
  }

  private sendRaw(payload: unknown): void {
    if (this.closed) throw new Error("cliente LSP encerrado");
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
    this.proc.stdin?.write(Buffer.concat([header, body]));
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("cliente LSP encerrado"));
    const id = ++this.nextId;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`timeout em ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
      });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private notify(method: string, params: unknown): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const headerEnd = findHeaderEnd(this.buffer);
      if (!headerEnd) break;
      const headerText = this.buffer.subarray(0, headerEnd.index).toString("ascii");
      const match = /content-length:\s*(\d+)/i.exec(headerText);
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd.next);
        continue;
      }
      const length = Number(match[1]);
      if (!Number.isFinite(length) || length < 0) {
        this.buffer = this.buffer.subarray(headerEnd.next);
        continue;
      }
      if (this.buffer.length < headerEnd.next + length) break;
      const body = this.buffer.subarray(headerEnd.next, headerEnd.next + length).toString("utf8");
      this.buffer = this.buffer.subarray(headerEnd.next + length);
      try {
        this.handleMessage(JSON.parse(body) as Record<string, unknown>);
      } catch (e) {
        void log("warn", `[LSP:${this.opts.language}] mensagem invalida: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (!msg || typeof msg !== "object") return;
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : undefined;

    // Response to one of our requests.
    if (id !== undefined && method === undefined) {
      const pending = typeof id === "number" ? this.pending.get(id) : undefined;
      if (!pending) return;
      this.pending.delete(id as number);
      const error = msg.error as { message?: unknown; code?: unknown } | undefined;
      if (error) pending.reject(new Error(String(error.message ?? error.code ?? "erro LSP")));
      else pending.resolve(msg.result);
      return;
    }

    // Server -> client request: answer so the server never blocks waiting on us.
    if (id !== undefined && method) {
      let result: unknown = null;
      if (method === "workspace/configuration") {
        const params = msg.params as { items?: unknown[] } | undefined;
        const items = Array.isArray(params?.items) ? params.items : [];
        result = items.map(() => null);
      } else if (method === "workspace/workspaceFolders") {
        const rootUri = pathToFileURL(this.opts.rootDir).href;
        result = [{ uri: rootUri, name: basename(this.opts.rootDir) || "workspace" }];
      } else if (method === "workspace/applyEdit") {
        result = { applied: false };
      }
      try {
        this.sendRaw({ jsonrpc: "2.0", id, result });
      } catch {
        /* process gone */
      }
      return;
    }

    if (method === "textDocument/publishDiagnostics") {
      const params = msg.params as { uri?: unknown; diagnostics?: unknown } | undefined;
      const uri = typeof params?.uri === "string" ? params.uri : "";
      if (!uri) return;
      const diagnostics = Array.isArray(params?.diagnostics) ? (params.diagnostics as RawLspDiagnostic[]) : [];
      this.lastPublished.set(uri, diagnostics);
      const set = this.waiters.get(uri);
      if (set) for (const waiter of [...set]) waiter(diagnostics);
    }
  }

  private waitForPublish(
    uri: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<RawLspDiagnostic[] | null> {
    return new Promise((resolvePromise) => {
      let settled = false;
      let emptyTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (diagnostics: RawLspDiagnostic[] | null) => {
        if (settled) return;
        settled = true;
        if (emptyTimer) clearTimeout(emptyTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        signal?.removeEventListener("abort", onAbort);
        const set = this.waiters.get(uri);
        set?.delete(waiter);
        if (set && set.size === 0) this.waiters.delete(uri);
        resolvePromise(diagnostics);
      };
      const waiter: PublishWaiter = (diagnostics) => {
        if (settled) return;
        if (diagnostics === null) return finish(null);
        if (diagnostics.length > 0) return finish(diagnostics);
        // An empty publish can be a placeholder before the server finishes analysing; give it
        // a short settle window for a real publish before returning "no problems".
        if (!emptyTimer) {
          emptyTimer = setTimeout(() => finish([]), Math.min(300, Math.max(0, timeoutMs)));
        }
      };
      const onAbort = () => finish(null);
      if (signal?.aborted) return finish(null);
      signal?.addEventListener("abort", onAbort, { once: true });
      let set = this.waiters.get(uri);
      if (!set) {
        set = new Set();
        this.waiters.set(uri, set);
      }
      set.add(waiter);
      timeoutTimer = setTimeout(() => finish(null), timeoutMs);
    });
  }

  async diagnostics(
    filePath: string,
    content: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<{ diagnostics: LspDiagnostic[]; incomplete: boolean }> {
    await this.ensureInitialized();
    const info = languageForFile(filePath);
    if (!info) return { diagnostics: [], incomplete: false };
    const uri = pathToFileURL(resolve(filePath)).href;

    const waiting = this.waitForPublish(uri, timeoutMs, signal);
    const previous = this.openDocs.get(uri);
    if (previous === undefined) {
      const version = (this.versions.get(uri) ?? 0) + 1;
      this.versions.set(uri, version);
      this.openDocs.set(uri, content);
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: info.id, version, text: content },
      });
    } else if (previous !== content) {
      const version = (this.versions.get(uri) ?? 0) + 1;
      this.versions.set(uri, version);
      this.openDocs.set(uri, content);
      this.notify("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text: content }],
      });
    }
    const saveParams: { textDocument: { uri: string }; text?: string } = { textDocument: { uri } };
    if (this.saveIncludeText) saveParams.text = content;
    this.notify("textDocument/didSave", saveParams);

    const published = await waiting;
    if (published === null) {
      return {
        diagnostics: normalizeDiagnostics(this.lastPublished.get(uri) ?? []),
        incomplete: true,
      };
    }
    return { diagnostics: normalizeDiagnostics(published), incomplete: false };
  }

  private failAll(error: Error): void {
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const set of this.waiters.values()) {
      for (const waiter of [...set]) waiter(null);
    }
    this.waiters.clear();
  }

  async close(): Promise<void> {
    if (!this.closed) {
      try {
        await this.request("shutdown", null, 500);
      } catch {
        /* server may be busy or already gone */
      }
      try {
        this.notify("exit", undefined);
      } catch {
        /* ignore */
      }
    }
    this.failAll(new Error("cliente LSP fechado"));
    const pid = this.proc.pid;
    if (pid && this.proc.exitCode === null && this.proc.signalCode === null) {
      await killProcessTree(this.proc).catch(() => {});
    }
    try {
      this.proc.stdin?.end();
    } catch {
      /* ignore */
    }
  }
}

export interface LspManagerOptions {
  /** Languages disabled up front (e.g. covered by a connected MCP LSP server). */
  disabledLanguages?: Iterable<LspLanguage>;
  /** Override server commands per language (non-standard installs or tests). */
  servers?: Partial<Record<LspLanguage, LspServerCandidate[]>>;
  /** Extra environment for spawned servers. */
  env?: Record<string, string>;
  initTimeoutMs?: number;
}

export interface LspDiagnosticsOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Content to synchronize instead of reading the file from disk. */
  content?: string;
  /** Languages to skip on this call (typically those covered by MCP). */
  disabledLanguages?: Iterable<LspLanguage>;
}

/**
 * Lazily starts one language server per language and asks it for diagnostics after edits.
 * Missing servers are remembered as unavailable so the edit path never pays the lookup again.
 */
export class LspManager {
  readonly rootDir: string;
  private readonly options: LspManagerOptions;
  private readonly disabled = new Set<LspLanguage>();
  private readonly clients = new Map<LspLanguage, Promise<LspClient | null>>();
  private readonly failed = new Set<LspLanguage>();
  private closed = false;

  constructor(rootDir: string = process.cwd(), options: LspManagerOptions = {}) {
    this.rootDir = resolve(rootDir);
    this.options = options;
    for (const language of options.disabledLanguages ?? []) this.disabled.add(language);
  }

  setDisabledLanguages(languages: Iterable<LspLanguage>): void {
    this.disabled.clear();
    for (const language of languages) this.disabled.add(language);
  }

  /** Whether a server binary for the language exists on PATH (without spawning it). */
  async hasServer(language: LspLanguage): Promise<boolean> {
    const candidates = this.options.servers?.[language] ?? LSP_SERVER_CANDIDATES[language];
    for (const candidate of candidates) {
      if (await findExecutable(candidate.command)) return true;
    }
    return false;
  }

  private async getClient(language: LspLanguage): Promise<LspClient | null> {
    if (this.closed || this.disabled.has(language) || this.failed.has(language)) return null;
    const existing = this.clients.get(language);
    if (existing) {
      try {
        return await existing;
      } catch {
        return null;
      }
    }
    // Store the promise synchronously, before any await inside createClient: concurrent callers
    // for the same language share it instead of each spawning their own server.
    const promise = this.createClient(language);
    this.clients.set(language, promise);
    try {
      return await promise;
    } catch {
      return null;
    }
  }

  private async createClient(language: LspLanguage): Promise<LspClient | null> {
    const candidates = this.options.servers?.[language] ?? LSP_SERVER_CANDIDATES[language];
    let chosen: LspServerCandidate | undefined;
    let executable: string | null = null;
    for (const candidate of candidates) {
      const found = await findExecutable(candidate.command);
      if (found) {
        chosen = candidate;
        executable = found;
        break;
      }
    }
    // The manager may have been closed while the executable lookup was in flight.
    if (this.closed) return null;
    if (!chosen || !executable) {
      this.failed.add(language);
      this.clients.delete(language);
      void log(
        "info",
        `[LSP] nenhum servidor instalado para ${language} (${candidates.map((c) => c.command).join(", ")}); diagnósticos nativos desativados`
      );
      return null;
    }
    let clientRef: LspClient | undefined;
    let initialized = false;
    let client: LspClient;
    try {
      client = new LspClient({
        command: executable,
        args: chosen.args,
        rootDir: this.rootDir,
        language,
        ...(this.options.initTimeoutMs ? { initTimeoutMs: this.options.initTimeoutMs } : {}),
        ...(this.options.env ? { env: this.options.env } : {}),
        onExit: () => {
          // A server that dies before finishing initialize stays marked as unavailable; once
          // ready, an exit only drops the cached client so the next request can start a fresh one.
          if (clientRef && !initialized) this.failed.add(language);
          if (clientRef) this.clients.delete(language);
        },
      });
      clientRef = client;
      await client.ensureInitialized();
      initialized = true;
    } catch (e) {
      this.failed.add(language);
      if (clientRef) await clientRef.close().catch(() => {});
      this.clients.delete(language);
      void log("warn", `[LSP] falha ao iniciar ${chosen.command}: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    }
    void log("info", `[LSP] ${language}: ${chosen.command} iniciado (${this.rootDir})`);
    return client;
  }

  async getDiagnostics(filePath: string, opts: LspDiagnosticsOptions = {}): Promise<LspDiagnosticsResult | null> {
    if (opts.signal?.aborted) return null;
    const info = languageForFile(filePath);
    if (!info) return null;
    if (this.disabled.has(info.language)) return null;
    if (opts.disabledLanguages && new Set(opts.disabledLanguages).has(info.language)) return null;
    const client = await this.getClient(info.language);
    if (!client) return null;
    let content = opts.content;
    if (content === undefined) {
      try {
        content = await readFile(filePath, "utf8");
      } catch {
        return null;
      }
    }
    const timeoutMs = Math.max(
      100,
      Math.min(opts.timeoutMs ?? DEFAULT_LSP_DIAGNOSTICS_TIMEOUT_MS, 60_000)
    );
    try {
      const res = await client.diagnostics(filePath, content, timeoutMs, opts.signal);
      return { language: info.language, diagnostics: res.diagnostics, incomplete: res.incomplete };
    } catch (e) {
      void log("warn", `[LSP] erro ao consultar diagnósticos de ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(
      pending.map(async (promise) => {
        try {
          const client = await promise;
          if (client) await client.close();
        } catch {
          /* already gone */
        }
      })
    );
  }
}
