import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ConversationStore, VALID_ID } from "./services/conversations.js";
import { getWorkspaceDataDir } from "./fs-util.js";
import { untilAborted } from "./abort.js";
import { terminationSignals } from "./platform.js";
import { killProcessTree, spawnTree } from "./shell.js";
import { log } from "./logger.js";
import { APP_VERSION } from "./version.js";
import { MODES } from "./modes.js";
import { REASONING_LEVELS } from "./types.js";
import type { AppConfig, McpServerConfig, Mode, ReasoningLevel } from "./types.js";
import { readUploads, runTurn, type RunResult, type RunStop } from "./run.js";
import { askAfterMinutes, askAfterSteps, askAfterTokens, isValid, knownSecrets, loadStoredConfig, messagesBaseURL, parseBoolEnv, redactKnownSecrets } from "./config.js";
import { AgentSession, type SessionOverrides, type SessionUpload } from "./session.js";
import { configKey, WorkspaceRuntime } from "./workspace-runtime.js";
import type { streamChat } from "./llm.js";

/**
 * `siliconflower mcp`: the agent as an MCP server (stdio), for Claude Code and other clients.
 * With a warm WorkspaceRuntime, each `ask` creates an AgentSession that attaches to the same
 * MCP manager for that folder — the servers are spawned once, not on every ask — and runs the
 * turn in-process, honouring cancellation through an AbortSignal. A `command` passed in the
 * options keeps the older child-process path (`siliconflower run --json`), kept for tests and
 * embedders that want the run isolated in its own process tree.
 * stdout is the MCP protocol here: nothing else may be written to it (use log()).
 */

export const ASK_TOOL = "ask";
export const LIST_TOOL = "list_conversations";
export const READ_TOOL = "read_conversation";

const MAX_MESSAGE_CHARS = 200_000;
const MAX_ATTACHMENTS = 4;
const STDERR_TAIL_CHARS = 4_000;
const DEFAULT_LIST = 10;
const MAX_LIST = 50;
const DEFAULT_READ = 6;
const MAX_READ = 50;

export const TOOLS = [
  {
    name: ASK_TOOL,
    description:
      "Envia uma tarefa ou pergunta ao siliconflower, um agente de programação com outro modelo (o configurado no siliconflower, como DeepSeek ou Qwen), e espera a resposta final. " +
      "Ele trabalha sozinho na pasta `cwd`: lê e edita arquivos, roda comandos, pesquisa na web e usa as próprias skills e servidores MCP, sem pedir confirmação. " +
      "Use para delegar tarefas, pedir uma segunda opinião ou revisão, ou rodar trabalho em paralelo. Dê contexto completo: ele não vê esta conversa. " +
      "A resposta traz `conversation_id`; passe-o de volta para continuar a mesma conversa (por exemplo, para responder a uma pergunta que ele fez). " +
      "Use `mode: \"plano\"` quando ele só deve analisar, sem alterar nada. " +
      "Se ele atingir um limite (passos, tokens, tempo) ou entrar em loop, para e responde com um resumo do que fez e do que falta; a resposta diz o motivo, e o mesmo `conversation_id` continua de onde parou. " +
      "`max_steps`, `max_tokens` e `max_minutes` ajustam esses limites só para este pedido.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "A tarefa ou pergunta, com todo o contexto necessário." },
        cwd: { type: "string", description: "Pasta do projeto onde ele trabalha (caminho absoluto). Padrão: a pasta em que o servidor MCP foi iniciado." },
        conversation_id: { type: "string", description: "Continua esta conversa salva (veio numa resposta anterior ou em list_conversations)." },
        continue: { type: "boolean", description: "Continua a conversa mais recente do projeto. Ignorado com conversation_id." },
        attachments: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_ATTACHMENTS,
          description: `Imagens ou vídeos para anexar (caminhos; relativos a cwd), no máximo ${MAX_ATTACHMENTS}.`,
        },
        mode: { type: "string", enum: [...MODES], description: "programação (padrão do config), sistema, ou plano (só analisa, não altera nada)." },
        model: { type: "string", description: "Outro modelo só para este pedido (id do provedor configurado)." },
        reasoning: { type: "string", enum: [...REASONING_LEVELS], description: "Nível de raciocínio só para este pedido." },
        max_steps: { type: "integer", minimum: 0, description: "Passos de ferramentas antes de parar com um resumo (padrão: askAfterSteps do config, 150; 0 = sem limite)." },
        max_tokens: { type: "integer", minimum: 0, description: "Tokens do pedido, somando todas as chamadas ao modelo, antes de parar (padrão: askAfterTokens, 8M; 0 = sem limite)." },
        max_minutes: { type: "integer", minimum: 0, description: "Minutos antes de parar, conferidos entre os passos (padrão: askAfterMinutes, 60; 0 = sem limite)." },
      },
      required: ["message"],
    },
    annotations: { title: "Perguntar ao siliconflower", destructiveHint: true, openWorldHint: true },
  },
  {
    name: LIST_TOOL,
    description: "Lista as conversas salvas do siliconflower num projeto (as mesmas da CLI), da mais recente para a mais antiga, com o id para continuar uma delas.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Pasta do projeto (caminho absoluto). Padrão: a pasta do servidor MCP." },
        limit: { type: "number", description: `Quantas conversas (padrão ${DEFAULT_LIST}, máximo ${MAX_LIST}).` },
      },
    },
    annotations: { title: "Listar conversas do siliconflower", readOnlyHint: true },
  },
  {
    name: READ_TOOL,
    description: "Mostra as últimas mensagens de uma conversa salva do siliconflower (pedidos e respostas, sem os detalhes das ferramentas).",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "O id da conversa." },
        cwd: { type: "string", description: "Pasta do projeto (caminho absoluto). Padrão: a pasta do servidor MCP." },
        last: { type: "number", description: `Quantas mensagens do fim (padrão ${DEFAULT_READ}, máximo ${MAX_READ}).` },
      },
      required: ["conversation_id"],
    },
    annotations: { title: "Ler conversa do siliconflower", readOnlyHint: true },
  },
] as const;

export interface AskRequest {
  message: string;
  cwd: string;
  conversationId?: string;
  continueLatest?: boolean;
  attachments?: string[];
  mode?: string;
  model?: string;
  reasoning?: string;
  maxSteps?: number;
  maxTokens?: number;
  maxMinutes?: number;
}

/** Arguments of `siliconflower run` for a request; the message goes through stdin. */
export function buildRunArgs(req: AskRequest): string[] {
  const args = ["run", "--json"];
  if (req.conversationId) args.push("--resume", req.conversationId);
  else if (req.continueLatest) args.push("--continue");
  if (req.mode) args.push("--mode", req.mode);
  if (req.model) args.push("--model", req.model);
  if (req.reasoning) args.push("--reasoning", req.reasoning);
  if (req.maxSteps !== undefined) args.push("--max-steps", String(req.maxSteps));
  if (req.maxTokens !== undefined) args.push("--max-tokens", String(req.maxTokens));
  if (req.maxMinutes !== undefined) args.push("--max-minutes", String(req.maxMinutes));
  // Last: the option takes every value after it.
  if (req.attachments?.length) args.push("--attach", ...req.attachments);
  return args;
}

/** How to start this same program again: the binary, or Node with its options (the TypeScript loader) and the script. */
export function selfCommand(execPath = process.execPath, script = process.argv[1], execArgv = process.execArgv): string[] {
  // In the binary, what comes in place of the script is the binary itself.
  if (script && /\.(ts|tsx|js|mjs)$/.test(script) && existsSync(script)) return [execPath, ...execArgv, script];
  return [execPath];
}

export class ToolInputError extends Error {}

/** A limit of `ask`: a whole number from 0 up, or absent. */
function limit(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) throw new ToolInputError(`${name} deve ser um número inteiro a partir de 0.`);
  return Math.floor(n);
}

function str(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ToolInputError(`${name} deve ser texto.`);
  return value;
}

function count(value: unknown, fallback: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), max) : fallback;
}

/** An existing folder, absolute or relative to the server's own folder. */
export function resolveCwd(value: unknown, base: string): string {
  const raw = str(value, "cwd");
  const dir = raw ? resolve(base, raw) : base;
  let ok = false;
  try {
    ok = statSync(dir).isDirectory();
  } catch { /* missing */ }
  if (!ok) throw new ToolInputError(`a pasta não existe: ${dir}`);
  return dir;
}

/** Checks and normalizes the arguments of `ask`. Model arguments are not trusted. */
export function parseAsk(args: Record<string, unknown>, base: string): AskRequest {
  const message = str(args.message, "message")?.trim();
  if (!message) throw new ToolInputError("message é obrigatório.");
  if (message.length > MAX_MESSAGE_CHARS) throw new ToolInputError(`message tem ${message.length} caracteres; o limite é ${MAX_MESSAGE_CHARS}.`);
  const cwd = resolveCwd(args.cwd, base);
  const conversationId = str(args.conversation_id, "conversation_id");
  if (conversationId && !VALID_ID.test(conversationId)) throw new ToolInputError("conversation_id inválido.");
  const mode = str(args.mode, "mode");
  if (mode && !(MODES as readonly string[]).includes(mode)) throw new ToolInputError(`mode deve ser um de: ${MODES.join(", ")}.`);
  const reasoning = str(args.reasoning, "reasoning");
  if (reasoning && !(REASONING_LEVELS as readonly string[]).includes(reasoning)) {
    throw new ToolInputError(`reasoning deve ser um de: ${REASONING_LEVELS.join(", ")}.`);
  }
  const model = str(args.model, "model");
  if (model && (model.startsWith("-") || /\s/.test(model))) throw new ToolInputError("model inválido.");
  let attachments: string[] | undefined;
  if (args.attachments !== undefined && args.attachments !== null) {
    if (!Array.isArray(args.attachments) || args.attachments.some((a) => typeof a !== "string" || !a)) {
      throw new ToolInputError("attachments deve ser uma lista de caminhos.");
    }
    if (args.attachments.length > MAX_ATTACHMENTS) throw new ToolInputError(`no máximo ${MAX_ATTACHMENTS} anexos.`);
    // Absolute, so a name starting with "-" is never read as an option.
    attachments = (args.attachments as string[]).map((a) => resolve(cwd, a));
  }
  return {
    message,
    cwd,
    conversationId,
    continueLatest: args.continue === true,
    attachments,
    mode,
    model,
    reasoning,
    maxSteps: limit(args.max_steps, "max_steps"),
    maxTokens: limit(args.max_tokens, "max_tokens"),
    maxMinutes: limit(args.max_minutes, "max_minutes"),
  };
}

export interface AskOutcome {
  result: RunResult | null;
  /** What went wrong when there is no result (the process failed before answering). */
  failure?: string;
  cancelled?: boolean;
}

export interface AskDeps {
  command: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Each tool the agent runs, as `run` writes it on stderr. */
  onProgress?: (line: string) => void;
}

/**
 * Runs one `ask` in a child `siliconflower run --json` and reads its JSON line. It has its own
 * process group, so a cancel also reaches the commands the agent started.
 */
export function runAsk(req: AskRequest, deps: AskDeps): Promise<AskOutcome> {
  return new Promise((done) => {
    if (deps.signal?.aborted) return done({ result: null, cancelled: true });
    const [file, ...prefix] = deps.command;
    const child = spawnTree(file!, [...prefix, ...buildRunArgs(req)], {
      cwd: req.cwd,
      env: deps.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let pendingLine = "";
    let cancelled = false;
    // Resolves when the whole tree is gone, not only the direct child: the caller may exit next.
    let killed: Promise<void> = Promise.resolve();
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr!.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
      pendingLine += chunk;
      const lines = pendingLine.split("\n");
      pendingLine = lines.pop() ?? "";
      for (const line of lines) if (line.startsWith("🔨 ")) deps.onProgress?.(line.slice(3).trim());
    });
    const onAbort = () => {
      cancelled = true;
      killed = killProcessTree(child);
    };
    deps.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdin!.on("error", () => { /* the child may exit before reading everything */ });
    child.stdin!.end(req.message);

    child.on("error", (e) => {
      deps.signal?.removeEventListener("abort", onAbort);
      done({ result: null, failure: `não consegui iniciar o siliconflower: ${e.message}` });
    });
    child.on("close", (code) => {
      deps.signal?.removeEventListener("abort", onAbort);
      if (cancelled) return void killed.then(() => done({ result: null, cancelled: true }));
      const line = stdout.trim().split("\n").pop() ?? "";
      try {
        const parsed = JSON.parse(line) as RunResult;
        if (parsed && typeof parsed === "object" && "ok" in parsed) return done({ result: parsed });
      } catch { /* no JSON: failed before the turn (bad config, missing attachment...) */ }
      const reason = stderr.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("🔨") && !l.startsWith("✗")).pop();
      done({ result: null, failure: reason?.replace(/^Erro:\s*/, "") || `o siliconflower saiu com código ${code} sem responder` });
    });
  });
}

const STOP_REASONS: Record<RunStop["reason"], string> = {
  steps: "limite de passos",
  tokens: "limite de tokens",
  time: "limite de tempo",
  loop: "loop sem progresso",
};

/** A turn that ended at a limit: the answer is a partial summary, and how to go on. */
export function describeStop(stop: RunStop, conversationId: string | null): string {
  const used = `${stop.steps} passos, ${stop.tokens} tokens, ${Math.round(stop.elapsedSeconds / 60)} min`;
  const detail = stop.detail ? `: ${stop.detail}` : "";
  const next = conversationId
    ? `para continuar, chame ask de novo com conversation_id ${conversationId} (e max_steps/max_tokens/max_minutes maiores, se o limite foi curto)`
    : "a conversa não foi salva";
  return `[siliconflower] parou antes de terminar (stopped=${stop.reason}, ${STOP_REASONS[stop.reason]}${detail}; ${used}). A resposta acima é um resumo parcial; ${next}.`;
}

/** What the client sees: the answer first, then how to continue. */
export function formatAsk(outcome: AskOutcome): CallToolResult {
  if (outcome.cancelled) return { content: [{ type: "text", text: "Cancelado: o siliconflower foi interrompido." }], isError: true };
  const r = outcome.result;
  if (!r) return { content: [{ type: "text", text: `Erro: ${outcome.failure ?? "falha desconhecida"}` }], isError: true };
  const answer = r.ok ? r.text || "(resposta vazia)" : `Erro: ${r.error ?? "falha desconhecida"}${r.text ? `\n\nResposta parcial:\n${r.text}` : ""}`;
  const meta: string[] = [];
  if (r.conversationId) meta.push(`conversation_id: ${r.conversationId}`);
  if (r.tools.length) {
    const names = [...new Set(r.tools.map((t) => t.name))];
    const failed = r.tools.filter((t) => t.isError).length;
    meta.push(`ferramentas: ${r.tools.length} chamada(s) (${names.join(", ")})${failed ? `, ${failed} com erro` : ""}`);
  }
  const tokens = r.turnTokens || r.tokens;
  if (tokens) meta.push(`tokens: ${tokens}`);
  const content: CallToolResult["content"] = [{ type: "text", text: answer }];
  if (r.stopped) content.push({ type: "text", text: describeStop(r.stopped, r.conversationId) });
  if (meta.length) content.push({ type: "text", text: `[siliconflower] ${meta.join(" · ")}` });
  return { content, isError: !r.ok };
}

async function listConversations(args: Record<string, unknown>, base: string, redact: (text: string) => string): Promise<CallToolResult> {
  const cwd = resolveCwd(args.cwd, base);
  const limit = count(args.limit, DEFAULT_LIST, MAX_LIST);
  const store = new ConversationStore(join(getWorkspaceDataDir(cwd), "sessions"));
  const { items, damaged } = await store.list();
  if (!items.length) return { content: [{ type: "text", text: `Nenhuma conversa salva em ${cwd}.` }] };
  const lines = items.slice(0, limit).map((c) => `- ${c.id} · ${c.updatedAt} · ${c.messageCount} mensagens · ${redact(c.title)}`);
  if (items.length > limit) lines.push(`(mais ${items.length - limit})`);
  if (damaged) lines.push(`(${damaged} conversa(s) danificada(s) ignorada(s))`);
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

async function readConversation(args: Record<string, unknown>, base: string, redact: (text: string) => string): Promise<CallToolResult> {
  const id = str(args.conversation_id, "conversation_id");
  if (!id || !VALID_ID.test(id)) throw new ToolInputError("conversation_id inválido.");
  const cwd = resolveCwd(args.cwd, base);
  const last = count(args.last, DEFAULT_READ, MAX_READ);
  const store = new ConversationStore(join(getWorkspaceDataDir(cwd), "sessions"));
  let messages: { role: string; content: string }[];
  try {
    messages = (await store.load(id)).messages;
  } catch {
    throw new ToolInputError(`não achei a conversa ${id} em ${cwd}.`);
  }
  const shown = messages.slice(-last);
  const text = shown.map((m) => `### ${m.role === "user" ? "Pedido" : "Resposta"}\n${redact(m.content)}`).join("\n\n");
  const skipped = messages.length - shown.length;
  return { content: [{ type: "text", text: `${skipped ? `(${skipped} mensagem(ns) anteriores omitidas)\n\n` : ""}${text || "(conversa vazia)"}` }] };
}

export interface McpServerOptions {
  /** Folder used when a call has no `cwd`. */
  cwd?: string;
  /**
   * How to start `siliconflower run` for `ask`. When absent, `ask` runs in-process on a warm
   * WorkspaceRuntime (MCP connections reused across asks).
   */
  command?: string[];
  /** Environment of each run (the CLI overrides travel as SILICONFLOWER_* variables). */
  env?: NodeJS.ProcessEnv;
  /** From the command line of `siliconflower mcp`: used when a call does not choose. */
  defaults?: { mode?: string; reasoning?: string };
  /** Fixed config for the in-process ask (tests); when absent, config.json + env are read. */
  config?: AppConfig;
  /** Replaceable model stream for the in-process ask (tests). */
  stream?: typeof streamChat;
}

/** Maximum warm WorkspaceRuntimes kept by the server (least recently used are closed). */
const MAX_WORKSPACES = 8;

/** Reads config.json with the SILICONFLOWER_* variables of `env` applied on top. */
async function configFromEnv(env: NodeJS.ProcessEnv | undefined): Promise<AppConfig | null> {
  let stored: AppConfig | null;
  try {
    stored = await loadStoredConfig();
  } catch {
    return null;
  }
  if (!stored) return null;
  const value = (name: string) => env?.[name]?.trim() || process.env[name]?.trim() || "";
  const config: AppConfig = {
    ...stored,
    apiKey: value("SILICONFLOWER_API_KEY") || stored.apiKey,
    baseURL: messagesBaseURL(value("SILICONFLOWER_BASE_URL") || stored.baseURL),
    model: value("SILICONFLOWER_MODEL") || stored.model,
    bypassPermissions: parseBoolEnv(value("SILICONFLOWER_BYPASS_PERMISSIONS")) ?? stored.bypassPermissions,
  };
  return isValid(config) ? config : null;
}

const CONFIG_REQUIRED = "Falta configurar o provedor de IA. Rode `siliconflower config` num terminal.";

interface InProcessDeps {
  env?: NodeJS.ProcessEnv;
  config?: AppConfig;
  stream?: typeof streamChat;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
  /**
   * Reserves the warm runtime of the folder for one ask. The caller must invoke `release`
   * when the ask ends, so the LRU never closes a runtime still in use.
   */
  runtimeFor: (cwd: string, servers: Record<string, McpServerConfig> | undefined) => { runtime: WorkspaceRuntime; release: () => void };
}

/**
 * One `ask` in the server process, sharing the warm WorkspaceRuntime (MCP servers connected
 * once per folder) with the other asks of the same project.
 */
async function runAskInProcess(req: AskRequest, deps: InProcessDeps): Promise<AskOutcome> {
  if (deps.signal?.aborted) return { result: null, cancelled: true };
  let config = deps.config ? { ...deps.config } : await configFromEnv(deps.env);
  if (!config) return { result: null, failure: CONFIG_REQUIRED };
  if (req.maxSteps !== undefined) config = { ...config, askAfterSteps: askAfterSteps(req.maxSteps) };
  if (req.maxTokens !== undefined) config = { ...config, askAfterTokens: askAfterTokens(req.maxTokens) };
  if (req.maxMinutes !== undefined) config = { ...config, askAfterMinutes: askAfterMinutes(req.maxMinutes) };
  const overrides: SessionOverrides = {};
  if (req.mode) overrides.mode = req.mode as Mode;
  if (req.model) overrides.model = req.model;
  if (req.reasoning) overrides.reasoning = req.reasoning as ReasoningLevel;

  let uploads: SessionUpload[] = [];
  try {
    uploads = req.attachments?.length ? await readUploads(req.attachments) : [];
  } catch (e) {
    return { result: null, failure: e instanceof Error ? e.message : String(e) };
  }

  const hold = deps.runtimeFor(req.cwd, config.mcpServers);
  let result: RunResult | null = null;
  let failure: string | undefined;
  try {
    const store = new ConversationStore(join(getWorkspaceDataDir(req.cwd), "sessions"));
    const session = new AgentSession(config, overrides, {
      store,
      interactive: false,
      tasksEndWithTurn: true,
      cwd: req.cwd,
      runtime: hold.runtime,
      ...(deps.stream ? { stream: deps.stream } : {}),
    });
    const secrets = await knownSecrets(config);
    const stopProgress = session.onStreamEvent((ev) => {
      if (ev.type !== "tool_call") return;
      // Before the cut, or a piece of the key would pass.
      const full = redactKnownSecrets(ev.args, secrets);
      const args = full.length > 200 ? `${full.slice(0, 199)}…` : full;
      deps.onProgress?.(`${ev.name} ${args}`);
    });
    // Cancelling the MCP call (or closing the server) aborts the running turn in-process.
    const onAbort = () => session.cancel();
    deps.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await session.loadConversations({ resumeLatest: Boolean(req.continueLatest) && !req.conversationId });
      if (req.conversationId) {
        if (!(await session.resumeConversation(req.conversationId))) {
          failure = `não achei a conversa ${req.conversationId} neste projeto.`;
        }
      }
      if (!failure && !deps.signal?.aborted) {
        // An MCP server still connecting must not hold a cancelled ask (or the shutdown).
        await untilAborted(session.start(), deps.signal);
        if (deps.signal?.aborted) {
          return { result: null, cancelled: true };
        }
        result = await runTurn(
          session,
          { prompt: req.message, uploads, quiet: true, signal: deps.signal },
          { out: () => {}, err: () => {} }
        );
      }
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    } finally {
      deps.signal?.removeEventListener("abort", onAbort);
      stopProgress();
      await Promise.allSettled([session.close(), session.killAllBackgroundTasks()]);
    }
  } finally {
    hold.release();
  }
  if (deps.signal?.aborted || result?.cancelled) return { result: null, cancelled: true };
  return { result, failure };
}

export function createMcpServer(options: McpServerOptions = {}): Server & { stopRuns?: () => Promise<void> } {
  const base = options.cwd ?? process.cwd();
  const command = options.command ?? selfCommand();
  const inProcess = !options.command;
  // Warm runtimes: one per workspace folder, so MCP servers are spawned once across asks.
  // Each ask reserves its runtime while it runs; the LRU only closes idle runtimes, so a 9th
  // concurrent workspace never tears down the MCP servers of an ask still in progress. For the
  // same reason, an ask that finds other `mcpServers` in the config gets another runtime, and
  // the old one closes when its last ask ends.
  const runtimes = new Map<string, { cwd: string; runtime: WorkspaceRuntime; active: number; replaced: boolean }>();
  const evictIdleRuntimes = (): void => {
    for (const [key, entry] of runtimes) {
      if (entry.active > 0 || (!entry.replaced && runtimes.size <= MAX_WORKSPACES)) continue;
      runtimes.delete(key);
      void entry.runtime.close().catch(() => {});
    }
  };
  const runtimeFor: InProcessDeps["runtimeFor"] = (cwd, servers) => {
    const folder = resolve(cwd);
    const key = `${folder}\0${configKey(servers ?? {})}`;
    for (const other of runtimes.values()) if (other.cwd === folder) other.replaced = true;
    let entry = runtimes.get(key);
    if (entry) {
      // Refresh LRU order.
      runtimes.delete(key);
    } else {
      entry = { cwd: folder, runtime: new WorkspaceRuntime(folder), active: 0, replaced: false };
    }
    entry.replaced = false;
    runtimes.set(key, entry);
    entry.active++;
    evictIdleRuntimes();
    let released = false;
    return {
      runtime: entry.runtime,
      release: () => {
        if (released) return;
        released = true;
        entry.active = Math.max(0, entry.active - 1);
        evictIdleRuntimes();
      },
    };
  };
  /** What leaves to the client goes without the known keys, as tool results do. */
  const redactor = async () => {
    const config = options.config ?? (await configFromEnv(options.env));
    const secrets = config ? await knownSecrets(config) : [];
    return (text: string) => redactKnownSecrets(text, secrets);
  };
  // Aborted when the client goes away: runs still going must not outlive the server.
  const shutdown = new AbortController();
  const running = new Set<Promise<AskOutcome>>();
  const server: Server & { stopRuns?: () => Promise<void> } = new Server({ name: "siliconflower", version: APP_VERSION }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS.map((t) => ({ ...t })) as never }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    try {
      switch (request.params.name) {
        case ASK_TOOL: {
          const req = parseAsk(args, base);
          req.mode ??= options.defaults?.mode;
          req.reasoning ??= options.defaults?.reasoning;
          const progressToken = request.params._meta?.progressToken;
          let step = 0;
          await log("info", `MCP server: ask (cwd=${req.cwd}, ${req.message.length} chars, ${inProcess ? "in-process" : "child"})`);
          const onProgress = progressToken === undefined
            ? undefined
            : (line: string) => {
                step++;
                void extra.sendNotification({
                  method: "notifications/progress",
                  params: { progressToken, progress: step, message: line.slice(0, 200) },
                }).catch(() => {});
              };
          const run = inProcess
            ? runAskInProcess(req, {
                env: options.env,
                config: options.config,
                stream: options.stream,
                signal: AbortSignal.any([extra.signal, shutdown.signal]),
                onProgress,
                runtimeFor,
              })
            : runAsk(req, {
                command,
                env: options.env,
                signal: AbortSignal.any([extra.signal, shutdown.signal]),
                onProgress,
              });
          running.add(run);
          const outcome = await run.finally(() => running.delete(run));
          if (outcome.failure) await log("warn", `MCP server: ask falhou: ${outcome.failure}`);
          return formatAsk(outcome);
        }
        case LIST_TOOL:
          return await listConversations(args, base, await redactor());
        case READ_TOOL:
          return await readConversation(args, base, await redactor());
        default:
          return { content: [{ type: "text", text: `Ferramenta desconhecida: ${request.params.name}` }], isError: true };
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!(e instanceof ToolInputError)) await log("error", `MCP server: ${request.params.name}: ${msg}`);
      return { content: [{ type: "text", text: `Erro: ${msg}` }], isError: true };
    }
  });
  server.stopRuns = async () => {
    shutdown.abort();
    await Promise.allSettled([...running]);
    const all = [...runtimes.values()].map((entry) => entry.runtime);
    runtimes.clear();
    await Promise.allSettled(all.map((runtime) => runtime.close()));
  };
  return server;
}

/** Serves on stdin/stdout until the client closes the connection. */
export async function startMcpServer(options: McpServerOptions = {}): Promise<void> {
  const server = createMcpServer(options);
  const closed = new Promise<void>((done) => { server.onclose = () => done(); });
  // Every listener before connect, which starts reading: an `end` that comes with nobody
  // listening is lost, and the asks would go on without a client.
  process.stdin.once("end", () => void server.close());
  // The client closed the pipe: without a listener the error would end this process on the
  // spot, leaving the MCP servers and commands of the running asks behind.
  process.stdout.on("error", (e) => {
    void log("warn", `MCP server: stdout fechado pelo cliente: ${e.message}`);
    void server.close();
  });
  // Each run is in its own process group: a signal to the server does not reach it.
  for (const signal of ["SIGINT", ...terminationSignals()] as const) process.once(signal, () => void server.close());
  await server.connect(new StdioServerTransport());
  await log("info", `=== siliconflower iniciado como servidor MCP (cwd=${options.cwd ?? process.cwd()}) ===`);
  await closed;
  await server.stopRuns?.();
}
