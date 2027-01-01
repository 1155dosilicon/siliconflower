import { NOT_RUN_AFTER_CANCEL, buildTools, streamChat, summarizeHistory } from "./llm.js";
import {
  McpManager,
  formatMcpToolIndex,
  toolNotFoundMessage,
  type McpPromptResult,
  type McpResource,
  type McpPrompt,
  type McpServerDetails,
  type McpServerStatus,
} from "./mcp.js";
import { resolveProjectMcpServers, type ProjectMcpProposal } from "./mcp-project.js";
import { BUILTIN_TOOLS, builtinToolsAsMcp, isBuiltin, runBuiltin } from "./tools.js";
import { loadSkills, readSkillContent, SKILL_TOOL, type Skill } from "./skills.js";
import { buildSystemPrompt, nextMode, type Mode } from "./modes.js";
import { buildMemorySystemPrompt } from "./services/memory.js";
import { SessionContext } from "./session-context.js";
import { WorkspaceRuntime } from "./workspace-runtime.js";
import type { BackgroundTaskView } from "./services/background-tasks.js";
import { basename, join } from "node:path";
import { writeFile } from "node:fs/promises";
import {
  cleanTitle,
  conversationTitle,
  newConversationId,
  newRevision,
  type ConversationStore,
  type ConversationSummary,
  type ToolActivity,
} from "./services/conversations.js";
import { isToolMediaMessage, loadMedia, MAX_MEDIA_BYTES, mediaKindsFor, pruneMedia, stripMediaData } from "./services/media.js";
import { ensureDir, getWorkspaceDataDir } from "./fs-util.js";
import {
  buildSummaryMessage,
  compressHistory,
  estimateMessagesTokens,
  estimateTokens,
  formatTokenCount,
  historyBudgetTokens,
  isCompactionMessage,
  manualKeepRecentTokens,
  needsSemanticCompaction,
  splitHistoryForCompaction,
} from "./context.js";
import { knownSecrets, loadStoredConfig, redactKnownSecrets, saveConfig } from "./config.js";
import type { LimitHit } from "./turn-limits.js";
import { log } from "./logger.js";
import type { AppConfig, ChatMessage, McpServerConfig, McpTool, MediaAttachment, ModelPrice, PermissionRules, ReasoningLevel, StreamEvent, TodoItem, ToolResult } from "./types.js";
import { addMoneyCost, computeMoneyCost, resolveModelPrice, type MoneyCost, type TokenTotals } from "./cost.js";
import { approvalAdvice, hasReadOnlyUse, isToolAllowedInMode, evaluateToolPermission, permissionRequestKey, rememberedPermissionRule, validatePermissionRule, type PermissionDecision, type PermissionEvaluation, type PermissionRequest } from "./tool-policy.js";
import { resolveHooks, runHook, hookBlockReason, type CompactMode, type TurnEndStatus } from "./core/hooks.js";
import { keepsReasoning, reasoningLabel, reasoningOptions } from "./reasoning.js";
import { findProject, type ProjectInfo } from "./project.js";
import { resolveProfileModel, type ModelRole } from "./providers/profiles.js";
import { SnapshotManager, type SnapshotInfo } from "./services/snapshot.js";
import { handleElicitation } from "./services/elicitation.js";
import { sampleViaProvider } from "./services/sampling.js";
import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { loadAgents, mergePermissionRules, type AgentDef } from "./agents.js";

export interface SessionOverrides {
  model?: string;
  reasoning?: ReasoningLevel;
  mode?: Mode;
  bypassPermissions?: boolean;
}

export interface PermissionRuleView {
  rule: string;
  decision: PermissionDecision;
  origin: "config" | "agent";
  agentName?: string;
}

export interface PermissionsOverview {
  rules: PermissionRuleView[];
  /** Request keys approved for the whole session ("Esta sessão"). */
  sessionAllowed: string[];
  agentName: string | null;
  /** True when permission checks/prompts are bypassed for this session. */
  bypassPermissions: boolean;
}

export interface UIMessage {
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  /** Steering injected during a turn: not the start of a turn. */
  steering?: boolean;
}

/** A file the user attached in the interface: its name and its content in Base64. */
export interface SessionUpload {
  name: string;
  data: string;
}

/** A command or subagent still running in the background, for the interface to show and stop. */
export interface SessionBackgroundTask {
  id: string;
  type: "command" | "subagent";
  description: string;
  startedAt: string;
}

export const MAX_UPLOADS = 4;
/** Start of the notice of a background task that ended: it enters the conversation as a user message. */
export const WAKEUP_PREFIX = "[Mensagem automática do siliconflower";
const CRASHED_TURN_NOTE =
  "[turno interrompido: o programa foi encerrado antes do fim. As últimas ferramentas podem ter rodado sem registro aqui: confira os arquivos antes de continuar.]";
const EMPTY_RESPONSE_NOTE = "[O modelo encerrou a resposta sem escrever nada. Envie a mensagem de novo ou reformule o pedido.]";

export interface SessionQuestion {
  question: string;
  options?: string[];
  /** One-key answers for the terminal: `[S]im / [N]ão / [E]sta sessão / [P]rojeto`. */
  shortcuts?: { key: string; value: string }[];
}

/** Everything a front end needs to draw the session. Replaced (never mutated) on each change. */
export interface SessionState {
  model: string;
  reasoning: ReasoningLevel;
  mode: Mode;
  /** Custom agent active (`/agent <nome>`), or null for the default persona. */
  agent?: string | null;
  /** True when permission checks and prompts are bypassed for this session. */
  bypassPermissions?: boolean;
  messages: UIMessage[];
  streaming: boolean;
  liveText: string;
  status: string;
  error: string | null;
  question: SessionQuestion | null;
  todos: TodoItem[];
  project: ProjectInfo | null;
  skillCount: number;
  toolCount: number;
  /** Number of active (connected and enabled) MCP servers. */
  mcpActive?: number;
  /** Total configured MCP servers in this session. */
  mcpTotal?: number;
  /** `total_tokens` of the last request: how full the context is. */
  apiTokens: number;
  /** Every request of the running turn summed: what it cost so far (`usage`, not `apiTokens`). */
  turnTokens: number;
  /** Share of the input of the turn the provider served from its prompt cache. */
  cachedTokens: number;
  /** Tool steps of the running turn. */
  turnSteps: number;
  /** System prompt + API history + live text. Front ends may add what is being typed. */
  estimatedTokens: number;
  /** The open conversation; null until its first turn ends. Only with a store. */
  conversationId: string | null;
  conversations: ConversationSummary[];
  /** Only what is still running: "Parar" ends the turn, not these. */
  backgroundTasks: SessionBackgroundTask[];
}

export interface SessionDeps {
  /** Replaceable in tests, so turns can run without a provider. */
  stream?: typeof streamChat;
  /** Where conversations are kept. Without it, they end with the session (e.g. tests). */
  store?: ConversationStore;
  /**
   * False when nobody can answer (`siliconflower run` in a script): ask_question tells the model
   * to put the question in its final answer, and the turn stops at `askAfterSteps`, as in subagents.
   */
  interactive?: boolean;
  /** The process closes after the answer (`run`, `ask`): background tasks die with it, and the model is told so. */
  tasksEndWithTurn?: boolean;
  /** Explicit approval of the project `.mcp.json`; without it an untrusted file is skipped. */
  confirmProjectMcp?: (proposal: ProjectMcpProposal) => Promise<boolean> | boolean;
  /** Working directory of the session (default: process.cwd()). */
  cwd?: string;
  /** Session-scoped state; created around `cwd` when absent. */
  context?: SessionContext;
  /** Shared runtime with warm MCP connections (see WorkspaceRuntime). */
  runtime?: WorkspaceRuntime;
  /** Replaceable in tests, so semantic compaction and `/compact` run without a provider. */
  summarize?: typeof summarizeHistory;
}

/** The question at a turn limit: what ran out, in the user's terms. */
export function continueQuestion(hit: LimitHit): string {
  switch (hit.reason) {
    case "steps":
      return `O agente já deu ${hit.steps} passos nesta resposta sem terminar. Continuar?`;
    case "tokens":
      return `O agente já consumiu ${formatTokenCount(hit.tokens)} tokens de custo nesta resposta sem terminar (${hit.steps} passos; a cada passo o contexto inteiro é reenviado). Continuar?`;
    case "time":
      return `O agente já trabalha há ${Math.round(hit.elapsedMs / 60_000)} min nesta resposta sem terminar (${hit.steps} passos). Continuar?`;
    case "loop":
      return `O agente parece preso num loop (${hit.detail ?? "a mesma ação repetida"}). Continuar?`;
  }
}

export interface SessionCompactResult {
  compacted: boolean;
  method: "semantic" | "deterministic" | "none";
  messagesBefore: number;
  messagesAfter: number;
  tokensBefore: number;
  tokensAfter: number;
  /** Why nothing was compacted (or that the deterministic fallback was used). */
  detail?: string;
}

/** Tokens and money cost of a turn or of the whole session (`/cost`, `run --json`). */
export interface CostLine extends TokenTotals {
  /** input + output tokens. */
  tokens: number;
  /** Present when the model has a price in config.json `prices`. */
  money?: MoneyCost;
}

export interface CostSummary {
  model: string;
  /** Price in force for the current model, as matched in config.json `prices`. */
  price?: { key: string; price: ModelPrice };
  turn: CostLine;
  session: CostLine;
}

const STATUS_FLASH_MS = 1200;
const MAX_TOOL_ACTIVITIES = 300;
const MAX_TOOL_TEXT_CHARS = 50_000;
/** Owner id of each session's MCP client hooks, unique within the process. */
let nextClientHookOwner = 0;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n\n[... ${text.length - max} caracteres omitidos na interface]` : text;
}

/**
 * One agent conversation, independent of any UI: API history, tool dispatch, cancellation
 * and ask_question. Front ends (interactive CLI, `run`, MCP) render `getState()` and call the action methods.
 */
export class AgentSession {
  readonly config: AppConfig;
  /** Working directory of this session and of all its tools. */
  readonly cwd: string;
  /** Session-scoped state (todos, background tasks, subagent sessions). */
  readonly context: SessionContext;
  private readonly stream: typeof streamChat;
  private readonly summarize: typeof summarizeHistory;
  private readonly runtime: WorkspaceRuntime;
  private readonly ownsRuntime: boolean;
  /** Identity of this session's hooks on the shared McpManager (see registerClientHooks). */
  private readonly clientHookOwner = `session-${++nextClientHookOwner}`;
  private state: SessionState;
  private readonly stateListeners = new Set<(state: SessionState) => void>();
  private readonly streamListeners = new Set<(event: StreamEvent) => void>();
  private readonly activityListeners = new Set<(activity: ToolActivity) => void>();
  private readonly store: ConversationStore | undefined;
  private readonly interactive: boolean;
  private readonly tasksEndWithTurn: boolean;
  private readonly confirmProjectMcp: ((proposal: ProjectMcpProposal) => Promise<boolean> | boolean) | undefined;
  private activities: ToolActivity[] = [];
  private nextActivityKey = 1;
  /** The running turn, so close() can wait for it to be saved. */
  private turn: Promise<void> | undefined;

  // Full API conversation (including tool calls and tool results), separate from the
  // rendered UI messages, so the model keeps the context of what its tools did.
  private history: ChatMessage[] = [];
  private mcp: McpManager | null = null;
  private mcpReady = false;
  private effectiveMcpServers: Record<string, McpServerConfig> | undefined;
  private unsubscribeMcp: (() => void) | undefined;
  /** Bumped when MCP tools change (list_changed, lazy activation, reconnect, on/off). */
  private toolsRevision = 0;
  private skills: Skill[] = [];
  private agents: AgentDef[] = [];
  /** Active custom agent and the values its switch replaced (restored by `/agent off`). */
  private agent: AgentDef | null = null;
  private agentBase: { model: string; reasoning: ReasoningLevel; mode: Mode } | null = null;
  private memoryPrompt = "";
  private schemaTokens?: { toolCount: number; revision: number; tokens: number };
  private toolIndexCache?: { revision: number; mode: Mode; agent: string | null; text: string | undefined };
  private abort: AbortController | null = null;
  private pendingQueue: {
    question: string;
    resolve: (answer: string) => void;
    reject: (err: Error) => void;
    options?: string[];
    shortcuts?: { key: string; value: string }[];
    detach?: () => void;
  }[] = [];
  /** Calls approved for the whole session ("Esta sessão" in the permission prompt). */
  private sessionAllowed = new Set<string>();
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribeTodos: (() => void) | undefined;
  private unsubscribeTasks: (() => void) | undefined;
  private unsubscribeSettled: (() => void) | undefined;
  /** Per-turn file snapshots (Git tree objects) for /undo and /diff. */
  private readonly snapshots: SnapshotManager;
  /**
   * `after`: the files as the turn left them; what differs from it later is not the turn's.
   * `recovered`: from a turn cut by a crash, so files may have changed outside the session since.
   * `shared`: a background subagent was writing when the turn began, so `before` has half its work.
   * `confirmed`: the files the user was already told that also go back, or true for any.
   */
  private turnSnapshots: { before?: SnapshotInfo; after?: Promise<SnapshotInfo | undefined>; recovered?: boolean; shared?: boolean; confirmed?: string[] | true }[] = [];
  /** The capture of the last turn's end, which goes on after the turn: git must not hold the next command. */
  private endCapture: Promise<unknown> | undefined;
  /** What `/mcp on|off` chose for each server: it also holds when `/agent` reconnects them. */
  private readonly mcpChoice = new Map<string, boolean>();
  /** Messages sent while a turn is running, injected at the next step (steering). */
  private steering: string[] = [];
  /** Tools that end a wait when a message is queued (see ToolContext.onSteering). */
  private readonly steeringListeners = new Set<() => void>();
  /** Token and money totals for /cost and `run --json`. */
  private sessionCost = { totals: { input: 0, output: 0, cached: 0 } as TokenTotals, money: undefined as MoneyCost | undefined };
  private turnCost = { totals: { input: 0, output: 0, cached: 0 } as TokenTotals, money: undefined as MoneyCost | undefined };
  private readonly wakeupListeners = new Set<(text: string) => void>();
  private pendingWakeups: string[] = [];
  /** Stamp (`rev`) this session last saw in each conversation file: see ConversationStore.save. */
  private readonly stamps = new Map<string, Set<string>>();
  private started = false;
  private sending = false;
  private closed = false;

  constructor(config: AppConfig, overrides: SessionOverrides = {}, deps: SessionDeps = {}) {
    this.config = config;
    this.stream = deps.stream ?? streamChat;
    this.summarize = deps.summarize ?? summarizeHistory;
    this.context = deps.context ?? new SessionContext(deps.cwd ?? process.cwd());
    this.cwd = this.context.cwd;
    this.ownsRuntime = !deps.runtime;
    this.runtime = deps.runtime ?? new WorkspaceRuntime(this.cwd);
    this.store = deps.store;
    this.interactive = deps.interactive ?? true;
    this.tasksEndWithTurn = deps.tasksEndWithTurn ?? false;
    this.confirmProjectMcp = deps.confirmProjectMcp;
    this.snapshots = new SnapshotManager(this.cwd);
    const mode = overrides.mode ?? config.mode ?? "programação";
    const bypassPermissions = Boolean(overrides.bypassPermissions ?? config.bypassPermissions);
    this.state = {
      model: overrides.model ?? resolveProfileModel(config, "main"),
      reasoning: overrides.reasoning ?? config.reasoning,
      mode,
      agent: null,
      bypassPermissions,
      messages: [],
      streaming: false,
      liveText: "",
      status: "pronto",
      error: null,
      question: null,
      todos: [],
      project: findProject(this.cwd),
      skillCount: 0,
      toolCount: builtinToolsAsMcp().length + 1,
      mcpActive: 0,
      mcpTotal: 0,
      apiTokens: 0,
      turnTokens: 0,
      cachedTokens: 0,
      turnSteps: 0,
      estimatedTokens: 0,
      conversationId: null,
      conversations: [],
      backgroundTasks: [],
    };
    this.state.estimatedTokens = this.estimateTokens(this.state);
  }

  getState(): SessionState {
    return this.state;
  }

  /** Called after every state change. Returns the unsubscribe function. */
  subscribe(listener: (state: SessionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** Raw stream events of the current turn (thinking, tool calls and results, usage...). */
  onStreamEvent(listener: (event: StreamEvent) => void): () => void {
    this.streamListeners.add(listener);
    return () => this.streamListeners.delete(listener);
  }

  /** Delivers an event to the stream listeners outside the main generator loop (tool output/progress). */
  private emitStream(event: StreamEvent): void {
    for (const listener of this.streamListeners) listener(event);
  }

  /** Tool cards of this conversation, in the order they ran. */
  getActivities(): ToolActivity[] {
    return this.activities;
  }

  /** Called when a tool card appears or gets its result. Returns the unsubscribe function. */
  onActivity(listener: (activity: ToolActivity) => void): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  /** Lists the saved conversations and, on request, reopens the most recent one. */
  async loadConversations({ resumeLatest = false }: { resumeLatest?: boolean } = {}): Promise<void> {
    const damaged = await this.refreshConversations();
    if (damaged) this.patch({ error: `${damaged} conversa(s) danificada(s) foram ignoradas.` });
    const latest = this.state.conversations[0];
    if (resumeLatest && latest) await this.resumeConversation(latest.id);
  }

  private async refreshConversations(): Promise<number> {
    if (!this.store) return 0;
    const { items, damaged } = await this.store.list();
    this.patch({ conversations: items });
    return damaged;
  }

  /** Starts an empty conversation. The current one is already saved. */
  newConversation(): void {
    if (this.state.streaming || this.closed) return;
    this.showConversation(null, { history: [], messages: [], activities: [], todos: [] });
  }

  /** Reopens a saved conversation. A damaged one becomes a message: the app goes on. */
  async resumeConversation(id: string): Promise<boolean> {
    if (!this.store || this.state.streaming || this.closed) return false;
    try {
      const body = await this.store.load(id);
      const stamp = await this.store.stamp(id);
      if (this.state.streaming || this.closed) return false; // a turn started meanwhile
      if (stamp) this.stamps.set(id, new Set([stamp]));
      this.showConversation(id, body);
      if (body.undo) this.turnSnapshots = [{ before: body.undo, recovered: true }];
      return true;
    } catch (e) {
      await log("error", `Conversa ${id} não abriu: ${String(e)}`);
      this.patch({ error: "Não consegui abrir essa conversa: o arquivo está danificado ou foi apagado." });
      return false;
    }
  }

  /** Deletes a saved conversation; deleting the open one starts an empty one. */
  async deleteConversation(id: string): Promise<void> {
    if (!this.store || this.state.streaming || this.closed) return;
    try {
      await this.store.remove(id);
    } catch (e) {
      await log("error", `Conversa ${id} não foi apagada: ${String(e)}`);
      this.patch({ error: "Não consegui apagar essa conversa." });
      return;
    }
    this.stamps.delete(id);
    if (id === this.state.conversationId) this.newConversation();
    await this.refreshConversations();
  }

  /** Gives a saved conversation another title. Returns false when nothing changed. */
  async renameConversation(id: string, rawTitle: string): Promise<boolean> {
    const title = cleanTitle(rawTitle);
    if (!this.store || !title || this.closed) return false;
    try {
      await this.store.rename(id, title);
    } catch (e) {
      await log("error", `Conversa ${id} não foi renomeada: ${String(e)}`);
      this.patch({ error: "Não consegui renomear essa conversa." });
      return false;
    }
    await this.refreshConversations();
    return true;
  }

  /** Ends a background command or subagent from the interface. */
  killBackgroundTask(id: string): boolean {
    return this.context.backgroundTasks.kill(id).success;
  }

  /** Ends every running background task of this session (used when the process exits). */
  async killAllBackgroundTasks(): Promise<void> {
    await this.context.backgroundTasks.killAll();
  }

  private runningTasks(): SessionBackgroundTask[] {
    return this.context.backgroundTasks
      .list()
      .filter((task) => task.status === "running")
      .map(({ id, type, description, startedAt }) => ({ id, type, description, startedAt }));
  }

  private showConversation(id: string | null, body: { history: ChatMessage[]; messages: UIMessage[]; activities: ToolActivity[]; todos: TodoItem[] }): void {
    this.clearStatusTimer();
    this.turnSnapshots = [];
    this.dropAdjustments();
    this.resetTurnCost();
    this.history = body.history;
    this.activities = body.activities;
    this.nextActivityKey = Math.max(0, ...body.activities.map((a) => a.key)) + 1;
    this.context.todos.set(body.todos); // another conversation's tasks must not stay on screen
    this.patch({
      conversationId: id,
      messages: body.messages,
      todos: body.todos,
      apiTokens: 0,
      turnTokens: 0,
      cachedTokens: 0,
      turnSteps: 0,
      error: null,
      liveText: "",
      status: "pronto",
    });
  }

  /** Only complete turns reach this point: see commitTurn. A failure must not end the turn. */
  private async saveConversation(running?: { turn: ChatMessage[]; text: string; undo?: SnapshotInfo }): Promise<void> {
    // A turn still running is saved as if it had been cut right there: if the program dies, that
    // is what reopening finds. The save at the end of the turn replaces it.
    const history = running ? [...this.history, ...running.turn, { role: "assistant" as const, content: CRASHED_TURN_NOTE }] : this.history;
    const messages = running
      ? [...this.state.messages, { role: "assistant" as const, content: [running.text.trim(), CRASHED_TURN_NOTE].filter(Boolean).join("\n\n") }]
      : this.state.messages;
    // An open conversation emptied by /undo is saved too: otherwise the undone turn comes back.
    if (!this.store || (!history.length && !this.state.conversationId)) return;
    // Before writing: the page may open another conversation meanwhile, and an id set after
    // the write would make that conversation save its next turn over this one.
    let id = this.state.conversationId;
    if (!id) {
      id = newConversationId();
      this.patch({ conversationId: id });
    }
    const first = this.state.messages.find((m) => m.role === "user")?.content ?? "";
    // A title the user gave (renameConversation) stays.
    const title = this.state.conversations.find((c) => c.id === id)?.title ?? conversationTitle(first);
    const updatedAt = new Date().toISOString();
    const rev = newRevision();
    // Filled before writing: the next save may be queued before this one ends.
    const known = this.stamps.get(id);
    const expected = known ?? new Set<string>();
    expected.add(rev);
    this.stamps.set(id, expected);
    try {
      const savedAs = await this.store.save(
        { id, title, updatedAt, messageCount: messages.length, rev },
        { history: stripMediaData(history), messages, activities: this.activities, todos: this.state.todos, ...(running?.undo ? { undo: running.undo } : {}) },
        known
      );
      if (savedAs !== id) {
        this.stamps.set(savedAs, expected);
        // Another window wrote this conversation meanwhile: ours went on as a copy.
        this.stamps.delete(id);
        if (this.state.conversationId === id) {
          this.patch({ conversationId: savedAs, error: "Outra janela alterou esta conversa. Para não apagar o que ela gravou, esta janela continua numa cópia." });
        }
      }
      if (!running) await this.refreshConversations();
    } catch (e) {
      await log("error", `Conversa não foi salva: ${String(e)}`);
      this.patch({ error: "Não consegui salvar esta conversa no disco." });
    }
  }

  /** Keeps the cards of the timeline up to date. Returns the card that changed. */
  private trackActivity(event: StreamEvent): ToolActivity | undefined {
    if (event.type === "tool_call") {
      const activity: ToolActivity = {
        key: this.nextActivityKey++,
        id: event.id,
        name: event.name,
        args: clip(event.args, MAX_TOOL_TEXT_CHARS),
        afterMessage: this.state.messages.length,
      };
      this.activities = [...this.activities, activity].slice(-MAX_TOOL_ACTIVITIES);
      return activity;
    }
    if (event.type === "tool_result") {
      // Some providers reuse call ids across steps: the latest unanswered call is the one.
      const activity = [...this.activities].reverse().find((a) => a.id === event.id && a.result === undefined);
      if (activity) {
        activity.result = clip(event.result, MAX_TOOL_TEXT_CHARS);
        activity.isError = event.isError;
      }
      return activity;
    }
    return undefined;
  }

  /** Loads skills and memory, runs the session hook and connects the MCP servers. */
  async start(): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    this.unsubscribeTodos = this.context.todos.onChange((updated) => this.patch({ todos: [...updated] }));
    this.unsubscribeTasks = this.context.backgroundTasks.onChange(() => { if (!this.closed) this.patch({ backgroundTasks: this.runningTasks() }); });
    this.unsubscribeSettled = this.context.backgroundTasks.onSettled((task) => { void this.handleBackgroundSettled(task); });
    const mcp = this.runtime.mcp;
    this.mcp = mcp;
    // MCP capabilities handled by this session: elicitation asks the user in the terminal and
    // sampling completes through the configured provider. Registered under this session's
    // owner id, so sessions sharing the runtime do not overwrite or clear each other's hooks.
    this.runtime.mcp.registerClientHooks(this.clientHookOwner, {
      elicit: (server, params, signal) =>
        this.elicitForMcp(server, params as { message?: string; requestedSchema?: unknown }, signal),
      sample: (_server, params, signal) => sampleViaProvider(this.runtimeConfig(undefined, "main"), params, signal),
    });
    this.unsubscribeMcp = mcp.onChange(() => {
      if (this.closed) return;
      this.toolsRevision++;
      this.patch({ toolCount: this.allTools().length, ...this.mcpCounts() });
    });

    const loaded = await loadSkills(this.cwd);
    if (this.closed) return;
    this.skills = loaded;
    this.agents = await loadAgents(this.cwd);
    this.patch({ skillCount: loaded.length });
    this.memoryPrompt = await buildMemorySystemPrompt(this.cwd).catch(() => "");
    this.patch({});
    await log("info", `siliconflower iniciado - model=${this.state.model} cwd=${this.cwd}`);
    // config.json first, then hooks.json of the workspace or the global one.
    const hooks = await resolveHooks(this.config.hooks, this.cwd);
    if (hooks) await runHook("onSessionStart", hooks, { cwd: this.cwd });
    this.patch({ status: "conectando MCP..." });
    // Project `.mcp.json`: merged only when its content hash was already trusted or the user
    // approves it now (explicit hash saved in the workspace data dir; editing it asks again).
    let servers: Record<string, McpServerConfig> = { ...(this.config.mcpServers ?? {}) };
    try {
      const project = await resolveProjectMcpServers(
        this.cwd,
        this.confirmProjectMcp ? { confirm: this.confirmProjectMcp } : {}
      );
      for (const warning of project.warnings) await log("warn", `[MCP projeto] ${warning}`);
      if (project.status === "invalid") {
        await log("error", `MCP do projeto invalido: ${project.error}`);
        this.patch({ error: `MCP do projeto (.mcp.json): ${project.error}` });
      } else if (project.status === "unapproved") {
        const names = project.proposal?.servers.map((s) => s.name).join(", ") ?? "";
        await log("warn", `[MCP projeto] ${project.proposal?.path ?? ".mcp.json"} nao aprovado${names ? ` (${names})` : ""}`);
        this.patch({ error: `MCP do projeto (.mcp.json) não aprovado${names ? ` (${names})` : ""}: abra a CLI interativa para revisar e confiar.` });
      } else if (project.status === "denied") {
        await log("info", `[MCP projeto] ${project.proposal?.path ?? ".mcp.json"} recusado nesta sessao`);
      } else if (project.status === "approved") {
        await log("ok", `[MCP projeto] ${project.proposal?.path ?? ".mcp.json"} aprovado e confiado`);
      }
      if (this.closed) return;
      for (const [name, cfg] of Object.entries(project.servers)) {
        if (name in servers) await log("info", `[MCP projeto] "${name}" do .mcp.json substitui o da configuracao`);
        servers[name] = cfg;
      }
    } catch (e) {
      await log("error", `MCP do projeto indisponivel: ${String(e)}`);
    }
    this.effectiveMcpServers = servers;
    if (this.closed) return;
    try {
      const res = await this.runtime.ensureMcp(servers);
      this.mcpReady = true;
      if (this.closed) return;
      this.patch({ toolCount: this.allTools().length, ...this.mcpCounts() });
      await log("ok", `MCP conectado: ${mcp.serverCount()} servidores, ${res.tools} ferramentas${res.connected ? "" : " (runtime quente reutilizado)"}`);
      const failures = res.failures;
      if (failures.length) {
        this.patch({
          error: `MCP: falha ao conectar ${failures.map((f) => f.server).join(", ")} (detalhes em siliconflower logs)`,
          status: `pronto (${failures.length} servidor(es) MCP com falha)`,
        });
      } else {
        this.patch({ status: "pronto" });
      }
    } catch (e) {
      await log("error", `MCP indisponivel: ${String(e)}`);
      this.patch({ status: "MCP indisponivel" });
    }
  }

  /** The MCP servers of this session as they stand; null while they are still connecting. */
  mcpStatus(): McpServerStatus[] | null {
    return this.mcp && this.mcpReady ? this.mcp.status() : null;
  }

  private mcpCounts(): { mcpActive: number; mcpTotal: number } {
    const list = this.mcpStatus();
    if (!list) return { mcpActive: 0, mcpTotal: 0 };
    const mcpActive = list.filter((s) => !s.disabled && !s.error).length;
    return { mcpActive, mcpTotal: list.length };
  }

  /** Recent stderr lines from a stdio MCP server. */
  mcpLogs(server: string): string[] {
    return this.mcp ? this.mcp.serverLogs(server) : [];
  }

  /** Tools, resources, prompts and stderr of one server (for `/mcp <servidor>`). */
  mcpServerDetails(server: string): McpServerDetails | undefined {
    return this.mcp ? this.mcp.serverDetails(server) : undefined;
  }

  /** `/mcp reconnect <servidor>`: closes and connects again, refreshing tools. */
  async mcpReconnect(server: string): Promise<void> {
    if (!this.mcp) throw new Error("MCP ainda não foi iniciado.");
    this.mcpChoice.set(server, true);
    await this.mcp.reconnectServer(server);
    this.toolsRevision++;
    this.patch({ toolCount: this.allTools().length, ...this.mcpCounts() });
  }

  /** `/mcp on|off <servidor>` without closing the session. */
  async mcpSetEnabled(server: string, enabled: boolean): Promise<void> {
    if (!this.mcp) throw new Error("MCP ainda não foi iniciado.");
    this.mcpChoice.set(server, enabled);
    await this.mcp.setServerEnabled(server, enabled);
    this.toolsRevision++;
    this.patch({ toolCount: this.allTools().length, ...this.mcpCounts() });
  }

  /**
   * Answers `elicitation/create` on the terminal (fields from `requestedSchema`). Without an
   * interactive terminal, or after close(), the answer is `decline` with the reason in the log.
   */
  private async elicitForMcp(
    server: string,
    params: { message?: string; requestedSchema?: unknown },
    signal?: AbortSignal
  ): Promise<ElicitResult> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    const turnSignal = this.abort?.signal;
    if (turnSignal?.aborted || signal?.aborted) return { action: "cancel" };
    turnSignal?.addEventListener("abort", onAbort, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const interactive = this.interactive && !this.closed;
      return await handleElicitation({
        server,
        message: String(params.message ?? ""),
        requestedSchema: params.requestedSchema,
        ...(interactive ? { ask: (question, options, s, shortcuts) => this.askUser(question, options, s, shortcuts) } : {}),
        signal: controller.signal,
      });
    } finally {
      turnSignal?.removeEventListener("abort", onAbort);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Runs `prompts/get` on a server (`/mcp:<servidor>:<prompt>`). */
  async mcpPrompt(server: string, name: string, args: Record<string, string> = {}): Promise<McpPromptResult> {
    if (!this.mcp) throw new Error("MCP ainda não foi iniciado.");
    return this.mcp.getPrompt(server, name, args);
  }

  mcpResources(server?: string): McpResource[] {
    return this.mcp ? this.mcp.allResources(server) : [];
  }

  mcpPrompts(server?: string): McpPrompt[] {
    return this.mcp ? this.mcp.allPrompts(server) : [];
  }

  /** Aborts the running turn, runs the session hook and disconnects the MCP servers. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearStatusTimer();
    this.unsubscribeTodos?.();
    this.unsubscribeTasks?.();
    this.unsubscribeSettled?.();
    this.unsubscribeMcp?.();
    this.abort?.abort();
    this.steering = [];
    const pendingWork: Promise<unknown>[] = [];
    if (this.turn) pendingWork.push(this.turn); // what the aborted turn did must still be saved
    if (this.endCapture) pendingWork.push(this.endCapture);
    pendingWork.push(resolveHooks(this.config.hooks, this.cwd).then((hooks) => (hooks ? runHook("onSessionEnd", hooks, { cwd: this.cwd }) : undefined)));
    // Hooks belong to the session that registered them: remove only ours, so a shared runtime
    // keeps serving the other open sessions.
    this.runtime.mcp.unregisterClientHooks(this.clientHookOwner);
    // A shared runtime belongs to whoever created it (e.g. `siliconflower mcp`): only a
    // session that created its own runtime closes the MCP connections.
    if (this.ownsRuntime) {
      pendingWork.push(this.runtime.close());
    }
    await Promise.allSettled(pendingWork);
  }

  /** Cancels the running turn. Returns false when there was nothing to cancel. */
  cancel(): boolean {
    if (!this.abort) return false;
    this.abort.abort();
    this.patch({ status: "cancelado" });
    return true;
  }

  /**
   * While a turn is running: queues an adjustment that enters the model history at the next
   * step (steering). Returns false when no turn is running (use send()).
   */
  steer(text: string): boolean {
    if (!(this.state.streaming || this.sending) || this.closed) return false;
    const cleanText = text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "").trim();
    if (!cleanText) return false;
    this.queueSteering(cleanText);
    this.patch({ messages: [...this.state.messages, { role: "user", content: cleanText, steering: true }] });
    return true;
  }

  private queueSteering(text: string): void {
    this.steering.push(text);
    for (const listener of [...this.steeringListeners]) listener();
  }

  /** Forgets the adjustments not delivered yet, but not the end of a background task. */
  private dropAdjustments(): void {
    this.steering = this.steering.filter((text) => text.startsWith(WAKEUP_PREFIX));
  }

  /** Queued steering messages, drained by llm.ts at the next step. */
  private takeSteering(): string[] {
    return this.steering.splice(0);
  }

  /**
   * Background task wakeups: the listener receives a notification when a command or subagent
   * finishes on its own while the session is idle. The CLI turns the text into a new turn; with
   * no listener the notification waits for the next turn or listener.
   */
  onWakeup(listener: (text: string) => void): () => void {
    this.wakeupListeners.add(listener);
    if (this.pendingWakeups.length) {
      const queued = this.pendingWakeups.splice(0);
      queueMicrotask(() => {
        for (const text of queued) {
          if (this.closed) return;
          if (this.wakeupListeners.has(listener)) listener(text);
          else this.pendingWakeups.push(text);
        }
      });
    }
    return () => this.wakeupListeners.delete(listener);
  }

  private async handleBackgroundSettled(task: BackgroundTaskView): Promise<void> {
    if (this.closed) return;
    const label = task.status === "failed" ? "falhou" : "concluída";
    let output = task.result ?? "(sem saída)";
    try {
      output = redactKnownSecrets(output, await knownSecrets(this.config));
    } catch {
      /* redaction is best effort */
    }
    if (this.closed) return;
    const text =
      `${WAKEUP_PREFIX}, não do usuário — tarefa em background ${label}] ${task.id} — ${task.description}\n` +
      `status: ${task.status}\n` +
      `resultado:\n${clip(output, 8000)}`;
    await log("info", `Wakeup de tarefa em background: ${task.id} (${task.status})`);
    if (this.state.streaming || this.sending) {
      this.queueSteering(text);
      return;
    }
    this.deliverWakeup(text);
  }

  /** Tasks that ended after the model's last step: no step is left to take them from the queue. */
  private releaseWakeups(): void {
    if (this.closed) return;
    const late = this.steering.filter((text) => text.startsWith(WAKEUP_PREFIX));
    this.steering = this.steering.filter((text) => !text.startsWith(WAKEUP_PREFIX));
    for (const text of late) this.deliverWakeup(text);
  }

  /** A notice the interface received but will not turn into a turn: it goes with the next message. */
  holdWakeup(text: string): void {
    this.pendingWakeups.push(text);
  }

  private deliverWakeup(text: string): void {
    if (this.wakeupListeners.size) {
      for (const listener of [...this.wakeupListeners]) listener(text);
      return;
    }
    this.pendingWakeups.push(text);
  }

  /** Agent persona injected into the system prompt, if one is active. */
  private agentPersona() {
    return this.agent
      ? { name: this.agent.name, ...(this.agent.description ? { description: this.agent.description } : {}), prompt: this.agent.prompt }
      : undefined;
  }

  /** MCP server instructions, filtered to the active agent's servers. */
  private agentMcpInstructions() {
    const list = this.mcp?.serverInstructions();
    if (!list || !this.agent?.mcp) return list;
    const allowed = new Set(this.agent.mcp);
    return list.filter((entry) => allowed.has(entry.server));
  }

  private buildPrompt(mode: Mode = this.state.mode): string {
    return buildSystemPrompt(
      mode,
      this.config.system,
      this.skills,
      this.memoryPrompt,
      this.agentMcpInstructions(),
      this.mcpToolIndex(mode),
      this.cwd,
      this.agentPersona(),
      this.agents.map((agent) => ({ name: agent.name, ...(agent.description ? { description: agent.description } : {}) }))
    );
  }

  /** Budget of history tokens for the current system prompt and tool schemas. */
  private effectiveHistoryBudget(systemPrompt?: string): number {
    const prompt = systemPrompt ?? this.buildPrompt();
    return historyBudgetTokens(this.config.contextTokens, this.state.model, estimateTokens(prompt), this.toolSchemaTokens());
  }

  /** Failed summaries in a row, and how many turns go by before the next automatic one. */
  private summaryFailures = 0;
  private summaryWaitTurns = 0;

  /** Each try can cost a full request: wait 1, 2, 4 and then 8 turns. `/compact` never waits. */
  private noteSummaryFailure(): void {
    this.summaryWaitTurns = Math.min(8, 2 ** this.summaryFailures);
    this.summaryFailures++;
  }

  /**
   * Summarizes the older turns with the LLM and keeps the recent ones. Returns the summary and
   * how many messages were replaced, or undefined when there is nothing to summarize or the
   * provider failed (the caller falls back to the deterministic compaction).
   */
  private async semanticCompact(
    budget: number,
    keepRecentTokens?: number,
    signal?: AbortSignal
  ): Promise<{ summary: string; dropped: number } | undefined> {
    const split = splitHistoryForCompaction(this.history, budget, keepRecentTokens);
    if (!split) return undefined;
    const summary = await this.summarize({
      config: this.runtimeConfig(undefined, "compaction"),
      messages: split.oldMessages,
      plan: this.context.todos.get(),
      inputBudget: Math.min(budget, 60_000),
      ...(signal ? { signal } : {}),
      onUsage: (promptTokens, completionTokens, cachedTokens = 0, cacheWriteTokens = 0) => {
        this.addUsageCost(promptTokens, completionTokens, cachedTokens, cacheWriteTokens);
        this.patch({
          ...(promptTokens + completionTokens > 0 ? { apiTokens: promptTokens + completionTokens } : {}),
          turnTokens: this.state.turnTokens + promptTokens + completionTokens,
          cachedTokens: this.state.cachedTokens + cachedTokens,
        });
        this.emitStream({
          type: "usage",
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          cachedTokens,
          cacheWriteTokens,
        });
      },
    });
    if (!summary) {
      if (!signal?.aborted) this.noteSummaryFailure();
      return undefined;
    }
    this.summaryFailures = 0;
    this.summaryWaitTurns = 0;
    const replacement = buildSummaryMessage(summary, split.oldMessages.length, this.context.todos.get());
    this.history = pruneMedia([replacement, ...split.keptRequests, ...split.recentMessages]);
    await log("info", `Compactação semântica: ${split.oldMessages.length} mensagens resumidas; histórico agora com ${this.history.length}`);
    return { summary, dropped: split.oldMessages.length };
  }

  /**
   * `/compact`: compacts the history now. Tries the LLM structured summary first and falls back
   * to the deterministic compressHistory when the provider is unavailable or fails.
   */
  async compact(): Promise<SessionCompactResult> {
    const messagesBefore = this.history.length;
    const tokensBefore = estimateMessagesTokens(this.history);
    if (this.state.streaming || this.sending || this.closed) {
      return {
        compacted: false,
        method: "none",
        messagesBefore,
        messagesAfter: messagesBefore,
        tokensBefore,
        tokensAfter: tokensBefore,
        detail: "Há um turno em andamento; espere terminar ou cancele.",
      };
    }
    if (!this.history.length) {
      return {
        compacted: false,
        method: "none",
        messagesBefore,
        messagesAfter: messagesBefore,
        tokensBefore,
        tokensAfter: tokensBefore,
        detail: "Nada para compactar.",
      };
    }
    const budget = this.effectiveHistoryBudget();
    const keepRecent = manualKeepRecentTokens(this.history, budget);
    const semantic = await this.semanticCompact(budget, keepRecent);
    if (semantic) {
      const tokensAfter = estimateMessagesTokens(this.history);
      this.patch({});
      await this.fireOnCompact("semantic", semantic.dropped);
      await this.saveConversation();
      return {
        compacted: true,
        method: "semantic",
        messagesBefore,
        messagesAfter: this.history.length,
        tokensBefore,
        tokensAfter,
        detail: `Resumo por LLM de ${semantic.dropped} mensagens.`,
      };
    }
    const split = splitHistoryForCompaction(this.history, budget, keepRecent);
    if (!split) {
      return {
        compacted: false,
        method: "none",
        messagesBefore,
        messagesAfter: messagesBefore,
        tokensBefore,
        tokensAfter: tokensBefore,
        detail: "Não há turnos antigos suficientes para resumir (o turno atual é preservado).",
      };
    }
    // Without a summary, what is cut is lost: cut to half the budget, and to half the conversation
    // only when it is already below that (half of a 1M window would cut nothing).
    const halfBudget = Math.floor(budget * 0.5);
    const target = Math.max(500, tokensBefore > halfBudget ? halfBudget : Math.floor(tokensBefore * 0.5));
    // The preserved reasoning is never shortened: whole turns are dropped instead, exactly like
    // the compaction inside the turn.
    const compressed = compressHistory(this.history, target, {
      plan: this.context.todos.get(),
      keepReasoning: keepsReasoning(this.state.model),
    });
    const tokensAfter = estimateMessagesTokens(compressed);
    if (tokensAfter >= tokensBefore) {
      return {
        compacted: false,
        method: "none",
        messagesBefore,
        messagesAfter: messagesBefore,
        tokensBefore,
        tokensAfter: tokensBefore,
        detail: "Não foi possível compactar: resumo por LLM indisponível e a compactação determinística não reduziu o histórico.",
      };
    }
    this.history = compressed;
    await log("info", `Compactação determinística: ${tokensBefore} -> ${tokensAfter} tokens`);
    this.patch({});
    await this.fireOnCompact("deterministic", Math.max(0, messagesBefore - this.history.length));
    await this.saveConversation();
    return {
      compacted: true,
      method: "deterministic",
      messagesBefore,
      messagesAfter: this.history.length,
      tokensBefore,
      tokensAfter,
      detail: "Resumo por LLM indisponível; compactação determinística aplicada.",
    };
  }

  /** `/model <id>`: switches the main model in real time for the next request. */
  setModel(model: string): boolean {
    const next = model.trim();
    if (!next || this.state.streaming || this.sending || this.closed) return false;
    if (next === this.state.model) return true;
    this.patch({ model: next });
    this.flashStatus(`modelo: ${next}`);
    return true;
  }

  /** Model used by a role: `main` is the live model; the others follow their profile or it. */
  modelFor(role: ModelRole): string {
    if (role === "main") return this.state.model;
    return this.config.modelProfiles?.[role] || this.state.model;
  }

  setMode(mode: Mode): void {
    if (this.state.streaming || this.sending || mode === this.state.mode) return;
    this.patch({ mode });
    this.patch({ toolCount: this.allTools().length });
    this.flashStatus(`mode: ${mode}`);
  }

  cycleMode(): void {
    this.setMode(nextMode(this.state.mode));
  }

  /** Custom agents found in `~/.siliconflower/agents` and `<projeto>/.siliconflower/agents`. */
  async listAgents(): Promise<AgentDef[]> {
    this.agents = await loadAgents(this.cwd);
    return this.agents;
  }

  activeAgent(): AgentDef | null {
    return this.agent;
  }

  /** Effective permission rules with their origin (agent rules first, then config) and session approvals. */
  permissionsOverview(): PermissionsOverview {
    const rules: PermissionRuleView[] = [];
    const agentRules = this.agent?.permissions;
    const configRules = this.config.permissions;
    for (const decision of ["deny", "allow", "ask"] as const) {
      const seen = new Set<string>();
      for (const rule of agentRules?.[decision] ?? []) {
        if (seen.has(rule)) continue;
        seen.add(rule);
        rules.push({ rule, decision, origin: "agent", ...(this.agent ? { agentName: this.agent.name } : {}) });
      }
      for (const rule of configRules?.[decision] ?? []) {
        if (seen.has(rule)) continue;
        seen.add(rule);
        rules.push({ rule, decision, origin: "config" });
      }
    }
    return {
      rules,
      sessionAllowed: [...this.sessionAllowed].sort(),
      agentName: this.agent?.name ?? null,
      bypassPermissions: Boolean(this.state.bypassPermissions),
    };
  }

  /** `/permissions bypass [on|off|save]`: toggles permission bypass for the session or persists it in config.json. */
  async setBypassPermissions(
    enabled: boolean,
    opts: { persist?: boolean } = {}
  ): Promise<{ ok: boolean; detail: string; enabled: boolean }> {
    if (opts.persist) {
      const stored = await loadStoredConfig();
      if (!stored) {
        return {
          ok: false,
          detail: "Sem config.json salvo: rode `siliconflower config` para criar um.",
          enabled: Boolean(this.state.bypassPermissions),
        };
      }
      const next: AppConfig = { ...stored };
      if (enabled) next.bypassPermissions = true;
      else delete next.bypassPermissions;
      try {
        await saveConfig(next);
      } catch (e) {
        return {
          ok: false,
          detail: `Não consegui salvar o config.json: ${e instanceof Error ? e.message : String(e)}`,
          enabled: Boolean(this.state.bypassPermissions),
        };
      }
      if (enabled) this.config.bypassPermissions = true;
      else delete this.config.bypassPermissions;
    }
    this.patch({ bypassPermissions: enabled });
    await log("info", `Bypass de permissoes ${enabled ? "ativado" : "desativado"}${opts.persist ? " (salvo em config.json)" : " (sessao)"}`);
    if (opts.persist) {
      return {
        ok: true,
        enabled,
        detail: enabled
          ? "Bypass de permissões ATIVADO e salvo em config.json (todas as ferramentas rodam sem pedir aprovação)."
          : "Bypass de permissões DESATIVADO e removido do config.json.",
      };
    }
    return {
      ok: true,
      enabled,
      detail: enabled
        ? "Bypass de permissões ATIVADO nesta sessão (use /permissions bypass save para salvar no config.json)."
        : "Bypass de permissões DESATIVADO nesta sessão" +
          (this.config.bypassPermissions ? " (use /permissions bypass save off para remover do config.json)." : "."),
    };
  }

  private applyLocalPermissionChange(decision: PermissionDecision, rule: string): void {
    const current: PermissionRules = { ...(this.config.permissions ?? {}) };
    for (const d of ["allow", "ask", "deny"] as const) {
      const list = (current[d] ?? []).filter((item) => item !== rule);
      if (list.length) current[d] = list;
      else delete current[d];
    }
    current[decision] = [...(current[decision] ?? []), rule];
    this.config.permissions = current;
  }

  /**
   * `/permissions allow|ask|deny <regra>`: validates the rule, saves it in config.json (same
   * path as the "Projeto" answer) and applies it to the running session right away.
   */
  async setPermissionRule(decision: PermissionDecision, rawRule: string): Promise<{ ok: boolean; detail: string }> {
    const rule = rawRule.trim();
    const invalid = validatePermissionRule(rule);
    if (invalid) return { ok: false, detail: invalid };
    const stored = await loadStoredConfig();
    if (!stored) return { ok: false, detail: "Sem config.json salvo: rode `siliconflower config` para criar um." };
    const permissions: PermissionRules = { ...(stored.permissions ?? {}) };
    for (const d of ["allow", "ask", "deny"] as const) {
      const list = (permissions[d] ?? []).filter((item) => item !== rule);
      if (list.length) permissions[d] = list;
      else delete permissions[d];
    }
    permissions[decision] = [...(permissions[decision] ?? []), rule];
    try {
      await saveConfig({ ...stored, permissions });
    } catch (e) {
      return { ok: false, detail: `Não consegui salvar o config.json: ${e instanceof Error ? e.message : String(e)}` };
    }
    this.applyLocalPermissionChange(decision, rule);
    await log("info", `Permissão ${decision} adicionada: ${rule}`);
    return { ok: true, detail: `Regra ${decision} salva em config.json: ${rule}. Vale já para as próximas ferramentas.` };
  }

  /** `/permissions remove <regra>`: removes the rule from config.json and from the running session. */
  async removePermissionRule(rawRule: string): Promise<{ ok: boolean; detail: string }> {
    const rule = rawRule.trim();
    if (!rule) return { ok: false, detail: "Informe a regra: /permissions remove <regra>." };
    const stored = await loadStoredConfig();
    if (!stored) return { ok: false, detail: "Sem config.json salvo: rode `siliconflower config` para criar um." };
    const permissions: PermissionRules = { ...(stored.permissions ?? {}) };
    let found = false;
    for (const d of ["allow", "ask", "deny"] as const) {
      const before = permissions[d] ?? [];
      const after = before.filter((item) => item !== rule);
      if (after.length !== before.length) found = true;
      if (after.length) permissions[d] = after;
      else delete permissions[d];
    }
    if (!found) return { ok: false, detail: `Regra "${rule}" não encontrada em permissions (config.json).` };
    try {
      await saveConfig({ ...stored, permissions });
    } catch (e) {
      return { ok: false, detail: `Não consegui salvar o config.json: ${e instanceof Error ? e.message : String(e)}` };
    }
    const current: PermissionRules = { ...(this.config.permissions ?? {}) };
    for (const d of ["allow", "ask", "deny"] as const) {
      const list = (current[d] ?? []).filter((item) => item !== rule);
      if (list.length) current[d] = list;
      else delete current[d];
    }
    if (Object.keys(current).length) this.config.permissions = current;
    else delete this.config.permissions;
    const stillInAgent = this.agent?.permissions && (["allow", "ask", "deny"] as const).some((d) => this.agent!.permissions![d]?.includes(rule));
    await log("info", `Permissão removida: ${rule}`);
    return {
      ok: true,
      detail:
        `Regra "${rule}" removida de config.json.` +
        (stillInAgent ? ` O agente ativo "${this.agent!.name}" ainda define essa regra.` : ""),
    };
  }

  /** `/permissions reset`: clears only the "Esta sessão" approvals. */
  resetSessionPermissions(): number {
    const removed = this.sessionAllowed.size;
    this.sessionAllowed.clear();
    return removed;
  }

  /** Applies the agent's MCP server filter (null: all servers again). Returns an extra note. */
  private async applyAgentMcp(): Promise<string> {
    if (!this.effectiveMcpServers) return "";
    const all = this.effectiveMcpServers;
    let selected = all;
    let missing: string[] = [];
    if (this.agent?.mcp) {
      const wanted = new Set(this.agent.mcp);
      missing = [...wanted].filter((name) => !(name in all));
      selected = Object.fromEntries(Object.entries(all).filter(([name]) => wanted.has(name)));
    }
    try {
      await this.runtime.ensureMcp(selected, this.mcpChoice);
      this.toolsRevision++;
      this.patch({ toolCount: this.allTools().length, ...this.mcpCounts() });
    } catch (e) {
      await log("error", `MCP do agente não ajustado: ${String(e)}`);
      return ` Falha ao ajustar os servidores MCP: ${e instanceof Error ? e.message : String(e)}.`;
    }
    return missing.length ? ` MCP não configurado(s): ${missing.join(", ")}.` : "";
  }

  /**
   * `/agent <nome>`: switches the custom agent (prompt, model, reasoning, mode, permissions and
   * MCP servers). Without a name, or with `off`/`default`, restores the default persona.
   */
  async setAgent(name: string | null | undefined): Promise<{ ok: boolean; detail: string }> {
    if (this.state.streaming || this.sending || this.closed) {
      return { ok: false, detail: "Há um turno em andamento; espere terminar ou cancele." };
    }
    const wanted = (name ?? "").trim();
    if (!wanted || ["off", "default", "padrão", "padrao", "none"].includes(wanted.toLowerCase())) {
      if (!this.agent) return { ok: true, detail: "Nenhum agente ativo; usando o padrão." };
      const previous = this.agent.name;
      this.agent = null;
      const base = this.agentBase;
      this.agentBase = null;
      this.patch({
        agent: null,
        ...(base ? { model: base.model, reasoning: base.reasoning, mode: base.mode } : {}),
      });
      const note = await this.applyAgentMcp();
      this.flashStatus("agente: padrão");
      return { ok: true, detail: `Agente "${previous}" desativado; persona padrão restaurada.${note}` };
    }
    const available = await loadAgents(this.cwd);
    this.agents = available;
    const found =
      available.find((a) => a.name === wanted) ??
      available.find((a) => a.name.toLowerCase() === wanted.toLowerCase());
    if (!found) {
      const names = available.map((a) => a.name).join(", ");
      return {
        ok: false,
        detail: names
          ? `Agente "${wanted}" não encontrado. Disponíveis: ${names}.`
          : `Agente "${wanted}" não encontrado. Crie um em ~/.siliconflower/agents/${wanted}.md ou .siliconflower/agents/${wanted}.md.`,
      };
    }
    if (!this.agentBase) {
      this.agentBase = { model: this.state.model, reasoning: this.state.reasoning, mode: this.state.mode };
    }
    this.agent = found;
    const model = found.model ?? this.agentBase.model;
    const reasoning = found.reasoning ?? this.agentBase.reasoning;
    const mode = found.mode ?? this.agentBase.mode;
    this.patch({ agent: found.name, model, reasoning, mode });
    const note = await this.applyAgentMcp();
    this.patch({ toolCount: this.allTools().length });
    this.flashStatus(`agente: ${found.name}`);
    return { ok: true, detail: `Agente "${found.name}" ativado${found.description ? ` — ${found.description}` : ""}.${note}` };
  }

  /** Levels not offered by the current provider are ignored. */
  setReasoning(level: ReasoningLevel): void {
    if (this.state.streaming || this.sending || level === this.state.reasoning) return;
    if (!reasoningOptions(this.state.model).includes(level)) return;
    this.patch({ reasoning: level });
    this.flashStatus(`pensamento: ${reasoningLabel(level, this.state.model)}`);
  }

  cycleReasoning(): void {
    const levels = reasoningOptions(this.state.model);
    const idx = levels.indexOf(this.state.reasoning);
    this.setReasoning(levels[(idx + 1) % levels.length]);
  }

  /** Answers the pending ask_question. Returns false when the answer was not accepted. */
  answer(raw: string): boolean {
    const pending = this.pendingQueue[0];
    if (!pending) return false;
    const text = raw.replace(/[\x00-\x1F\x7F]/g, "").trim();
    if (!text) return false;
    // A bare number selects the corresponding option; a shortcut letter (S/N/E/P) its value.
    const n = Number(text);
    const shortcut = pending.shortcuts?.find((s) => s.key.toLowerCase() === text.toLowerCase());
    const answer = shortcut
      ? shortcut.value
      : pending.options && Number.isInteger(n) && n >= 1 && n <= pending.options.length
        ? pending.options[n - 1]
        : text;
    pending.resolve(answer);
    return true;
  }

  /**
   * Runs one full turn, with the files the user attached, if any. Ignored while another turn
   * is running or after close().
   */
  async send(text: string, uploads: SessionUpload[] = []): Promise<void> {
    // Line breaks and tabs are content (the CLI prompt has a multi-line input).
    const cleanText = text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "").trim();
    if ((!cleanText && !uploads.length) || this.state.streaming || this.sending || this.closed) return;
    await this.startTurn(cleanText, uploads);
  }

  private startTurn(text: string, uploads: SessionUpload[], media?: MediaAttachment[]): Promise<void> {
    this.sending = true; // the turn only counts as streaming after the attachments are stored
    const running = this.runTurn(text, uploads, media);
    const signal = this.abort?.signal; // runTurn sets it before its first await
    const turn = running.finally(() => {
      this.sending = false;
      // After a cancel they wait for the next message: the user asked it to stop.
      if (!signal?.aborted) this.releaseWakeups();
    });
    this.turn = turn;
    return turn;
  }

  /**
   * Replaces the last message the user sent and runs the turn again with the new text. The old
   * answer, its tool cards and its place in the API history are dropped before anything is
   * awaited, so the caller can redraw right after calling. What the tools of the old turn
   * already did (files written, commands run) is not undone. Files attached to the old
   * message go along again. Returns false when there is nothing to edit.
   */
  editLastMessage(text: string): Promise<void> | false {
    const cleanText = text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "").trim();
    if (!cleanText || this.state.streaming || this.sending || this.closed) return false;
    const lastIndex = <T>(list: T[], match: (item: T) => boolean) => {
      for (let i = list.length - 1; i >= 0; i--) if (match(list[i]!)) return i;
      return -1;
    };
    const shownIndex = lastIndex(this.state.messages, (m) => m.role === "user" && !m.steering);
    const historyIndex = lastIndex(this.history, (m) => m.role === "user" && !isToolMediaMessage(m) && !m.steering && !isCompactionMessage(m));
    if (shownIndex === -1 || historyIndex === -1) return false;

    const media = this.history[historyIndex]!.media ?? [];
    this.history = this.history.slice(0, historyIndex);
    // Cards of the dropped turn were placed after its user message.
    this.activities = this.activities.filter((a) => a.afterMessage <= shownIndex);
    this.patch({ messages: this.state.messages.slice(0, shownIndex), error: null });

    return this.startTurn(cleanText, [], media);
  }

  /**
   * `/undo`: restores the files to the snapshot captured before the last turn and drops that
   * turn from the API history, the shown messages and its tool cards. The edits of a turn that
   * ran in a Git repo are reverted with Git plumbing (no stash, no index changes).
   */
  async undoLastTurn(): Promise<{ ok: boolean; detail: string; restored?: string[]; deleted?: string[] }> {
    if (this.state.streaming || this.sending || this.closed) {
      return { ok: false, detail: "Há um turno em andamento; espere terminar ou cancele." };
    }
    // It would lose what it is writing, and go on over files that went back in time.
    const busy = this.runningTasks().filter((task) => task.type === "subagent");
    if (busy.length) {
      return { ok: false, detail: `Há subagente em background trabalhando: ${busy.map((task) => task.id).join(", ")}. Espere terminar ou encerre com /tasks stop <id>; nada foi alterado.` };
    }
    // A task just killed may still be writing.
    await this.context.backgroundTasks.settled();
    await this.endCapture;
    if (this.state.streaming || this.sending || this.closed) {
      return { ok: false, detail: "Há um turno em andamento; espere terminar ou cancele." };
    }
    const entry = this.turnSnapshots.pop();
    if (!entry) return { ok: false, detail: "Nenhum turno para desfazer nesta sessão." };
    const before = entry.before;
    if (!before) {
      this.turnSnapshots.push(entry);
      return { ok: false, detail: "O último turno ficou sem ponto de restauração (o git falhou ao capturar; veja siliconflower logs). Nada foi alterado." };
    }
    const { confirmed } = entry;
    if (confirmed !== true) {
      // Whatever changed after the turn would go away too: say what, and wait for a second /undo.
      const after = await entry.after;
      const since = entry.recovered || entry.shared || !after ? before : after;
      this.turnSnapshots.push(entry);
      const files = await this.snapshots.changedPaths(since).catch(() => undefined);
      if (!files && entry.recovered) {
        this.turnSnapshots.pop();
        return { ok: false, detail: "O turno foi interrompido por uma queda e o ponto de restauração dele não está mais disponível." };
      }
      if (!files) return { ok: false, detail: "Não consegui comparar os arquivos com os do fim do turno (o git falhou; veja siliconflower logs). Nada foi alterado." };
      if (confirmed ? files.some((file) => !confirmed.includes(file)) : files.length || entry.recovered) {
        entry.confirmed = files;
        const list = files.length ? `${files.slice(0, 20).join(", ")}${files.length > 20 ? ` e mais ${files.length - 20}` : ""}` : "nenhum arquivo";
        const when = new Date(before.capturedAt).toLocaleString("pt-BR");
        const reason = entry.recovered
          ? "Este turno foi interrompido por uma queda."
          : entry.shared
            ? "Havia um subagente em background trabalhando quando este turno começou."
            : since === before
              ? "Não sei separar o que este turno mudou do que mudou depois dele."
              : "Há arquivos que mudaram depois deste turno.";
        const what = since === before ? "inclusive o que mudou depois" : "e estas mudanças também se perdem";
        return { ok: false, detail: `${reason} Desfazer volta os arquivos ao estado de ${when}, ${what}: ${list}. Repita /undo para confirmar.` };
      }
      this.turnSnapshots.pop();
    }
    let restored: string[];
    let deleted: string[];
    let skipped: string[];
    try {
      const result = await this.snapshots.restore(before);
      restored = result.restored;
      deleted = result.deleted;
      skipped = result.skipped;
    } catch (e) {
      // What already went back must not be taken for a change of the user in the next try.
      this.turnSnapshots.push({ ...entry, confirmed: true });
      return { ok: false, detail: `Não consegui restaurar os arquivos: ${e instanceof Error ? e.message : String(e)}` };
    }
    const lastIndex = <T>(list: T[], match: (item: T) => boolean) => {
      for (let i = list.length - 1; i >= 0; i--) if (match(list[i]!)) return i;
      return -1;
    };
    const shownIndex = lastIndex(this.state.messages, (m) => m.role === "user" && !m.steering);
    const historyIndex = lastIndex(this.history, (m) => m.role === "user" && !isToolMediaMessage(m) && !m.steering && !isCompactionMessage(m));
    if (historyIndex !== -1) this.history = this.history.slice(0, historyIndex);
    const last = this.history.at(-1);
    if (last && (historyIndex === -1 || isCompactionMessage(last))) {
      // The summary may tell steps of this turn: it stays, and the model is told what went back.
      const undone = this.state.messages[shownIndex]?.content.slice(0, 500) ?? "";
      this.history = [...this.history, { role: "user", content: `[compactação] O usuário desfez com /undo o turno deste pedido, e os arquivos voltaram ao estado anterior a ele: ${undone}` }];
    }
    if (shownIndex !== -1) {
      this.activities = this.activities.filter((a) => a.afterMessage <= shownIndex);
      this.patch({ messages: this.state.messages.slice(0, shownIndex), error: null });
    }
    await this.saveConversation();
    const files = [...restored, ...deleted];
    const detail =
      (files.length
        ? `Arquivos restaurados: ${restored.join(", ") || "nenhum"}${deleted.length ? `; removidos: ${deleted.join(", ")}` : ""}.`
        : "Nenhum arquivo tinha mudado neste turno, sem contar o que o /undo não cobre: arquivos ignorados pelo Git, submódulos e worktrees.") +
      (skipped.length ? ` Não voltaram, por serem outros repositórios Git: ${skipped.join(", ")}.` : "");
    await log("info", `Turno desfeito: ${detail}`);
    return { ok: true, detail, restored, deleted };
  }

  /**
   * `/diff`: unified diff of the changes accumulated in this session (from the state before the
   * first turn, or from HEAD when there is no turn yet) against the current working tree.
   */
  async diffSession(): Promise<{ ok: boolean; detail?: string; diff?: string }> {
    if (this.state.streaming || this.sending || this.closed) {
      return { ok: false, detail: "Há um turno em andamento; espere terminar ou cancele." };
    }
    const current = await this.snapshots.capture();
    if (!current) return { ok: false, detail: "Não é um repositório Git (ou o git não está disponível)." };
    const baseline = this.turnSnapshots.find((t) => t.before)?.before?.tree ?? (await this.snapshots.headTree());
    if (!baseline) return { ok: false, detail: "O repositório ainda não tem commit nem turnos nesta sessão." };
    const diff = await this.snapshots.diffTrees(baseline, current.tree);
    return { ok: true, diff };
  }

  /**
   * Saves the attached files in the project's data folder and loads them for the model.
   * Saved conversations keep only the path, which read_media can open again later.
   */
  private async storeUploads(uploads: SessionUpload[]): Promise<MediaAttachment[]> {
    if (uploads.length > MAX_UPLOADS) throw new Error(`no máximo ${MAX_UPLOADS} arquivos por mensagem`);
    const dir = join(getWorkspaceDataDir(this.cwd), "uploads");
    await ensureDir(dir);
    const media: MediaAttachment[] = [];
    // Use the live model (`/model` may have switched it): it decides which media it takes.
    const mediaConfig = this.runtimeConfig();
    for (const [index, upload] of uploads.entries()) {
      const name = upload.name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "").slice(-80) || "arquivo";
      const bytes = Buffer.from(upload.data, "base64");
      if (bytes.length > MAX_MEDIA_BYTES) throw new Error(`${upload.name} tem ${bytes.length} bytes; o limite é ${MAX_MEDIA_BYTES}`);
      const path = join(dir, `${Date.now().toString(36)}-${index}-${name}`);
      await writeFile(path, bytes);
      try {
        media.push(await loadMedia(path, mediaKindsFor(mediaConfig)));
      } catch (e) {
        throw new Error(`${upload.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return media;
  }

  private async runTurn(text: string, uploads: SessionUpload[], reusedMedia: MediaAttachment[] = []): Promise<void> {
    this.clearStatusTimer();
    // Before any await: a cancel during the attachments or the prompt hook must count.
    const controller = new AbortController();
    this.abort = controller;
    let media: MediaAttachment[] = reusedMedia;
    if (uploads.length) {
      try {
        media = await this.storeUploads(uploads);
      } catch (e) {
        // Nothing was sent to the model. The page checks the file type before sending, so
        // this is rare (a video on a model without it, a file too large).
        this.abort = null;
        this.patch({ error: `Anexo não enviado: ${e instanceof Error ? e.message : String(e)}` });
        return;
      }
      if (this.state.streaming || this.closed) return;
    }
    const cleanText = text || "Veja o anexo.";
    const names = uploads.length ? uploads.map((u) => u.name) : media.map((m) => basename(m.path).replace(/^[a-z0-9]+-\d+-/, "")); // without storeUploads' prefix
    const shown = media.length ? `${cleanText}\n\n${names.map((name) => `[anexo: ${name}]`).join("\n")}` : cleanText;
    this.resetTurnCost();
    const shownBefore = this.state.messages;
    this.patch({
      error: null,
      messages: [...shownBefore, { role: "user", content: shown }],
      streaming: true,
      liveText: "",
      status: "pensando...",
      turnTokens: 0,
      cachedTokens: 0,
      turnSteps: 0,
    });

    // onPromptSubmit runs before anything goes to the model: a blocking hook costs no turn (the
    // message just shown is taken back and the reason is reported).
    const promptHooks = await resolveHooks(this.config.hooks, this.cwd);
    if (promptHooks?.onPromptSubmit) {
      const result = await runHook("onPromptSubmit", promptHooks, { cwd: this.cwd, prompt: text }, undefined);
      const blocked = hookBlockReason(result);
      if (blocked) {
        const message = `Mensagem bloqueada pelo hook onPromptSubmit: ${blocked}`;
        await log("warn", message);
        this.abort = null;
        this.dropAdjustments(); // they were about the message that did not go
        this.patch({
          messages: shownBefore,
          streaming: false,
          liveText: "",
          status: "pronto",
          error: message,
        });
        this.emitStream({ type: "error", message: `[BLOQUEADO PELO HOOK onPromptSubmit] ${blocked}` });
        return;
      }
    }

    // Wakeup notifications that arrived while nobody was listening are shown to the model
    // at the start of this turn.
    if (this.pendingWakeups.length) this.steering.push(...this.pendingWakeups.splice(0));

    // Pass the full API history (including tool calls/results from earlier turns) so the
    // model keeps that context; compressHistory in llm.ts applies the token budget.
    const userMsg: ChatMessage = { role: "user", content: cleanText, ...(media.length ? { media } : {}) };

    let accText = "";
    let accThinking = "";
    // Captured in parallel with the model stream; awaited before the first tool runs (and at the
    // end of the turn) so the snapshot always reflects the state before any tool edit while the
    // network wait is not delayed by git.
    const snapshotPromise = Promise.resolve(this.endCapture)
      .then(() => this.snapshots.capture())
      .catch((e) => {
        void log("warn", `Snapshot do turno não capturado: ${String(e)}`);
        return undefined;
      });
    const shared = this.runningTasks().some((task) => task.type === "subagent");
    let undo: SnapshotInfo | undefined;
    let undoPoint: AgentSession["turnSnapshots"][number] | undefined;
    let snapshotRecorded = false;
    // This conversation's undo points: opening another one replaces the list, and a snapshot that
    // arrives after that must not become an undo point of the other conversation.
    const undoPoints = this.turnSnapshots;
    const recordSnapshot = async (): Promise<void> => {
      if (snapshotRecorded) return;
      snapshotRecorded = true;
      const beforeSnapshot = await snapshotPromise;
      // A failed capture keeps its place: /undo must not spend the point of an earlier turn.
      if (!this.closed && (beforeSnapshot || (await this.snapshots.repoRoot()))) {
        undoPoint = { ...(beforeSnapshot ? { before: beforeSnapshot } : {}), ...(shared ? { shared } : {}) };
        undoPoints.push(undoPoint);
      }
      undo = beforeSnapshot;
    };
    // Text since the last finished step: what came before is already in `steps`.
    let stepText = "";
    let stepThinking = "";
    let hadError = false;
    let saving: Promise<void> | undefined;
    let assistantMsgAdded = false;
    // The final answer was cut off: reported to onTurnEnd as "error".
    let cutOff = false;
    // Set when llm.ts stopped the turn at a limit: reported to onTurnEnd as "limit".
    let limitReached = false;
    // Finished tool steps, kept even if the turn fails or is cancelled later: otherwise the
    // model would not know what its tools already did (files written, commands run).
    const steps: ChatMessage[] = [];
    // Commits this turn to the API history exactly once.
    const commitTurn = (turnMessages: ChatMessage[]) => {
      // Files that will not be sent again must not stay in memory for the whole conversation.
      this.history = pruneMedia([...this.history, userMsg, ...turnMessages]);
    };
    /** An interrupted turn: its finished steps, then what was being written and why it stopped. */
    const commitInterrupted = (note: string) => {
      const partial = stepText.trim();
      commitTurn([...steps, { role: "assistant", content: partial ? `${partial}\n\n${note}` : note }]);
    };

    const saveProgress = () => this.saveConversation({ turn: [userMsg, ...steps], text: accText, ...(undo ? { undo } : {}) });
    // Every tool of the first step waits for the same save, so the undo point is on disk first.
    let toolsReady: Promise<void> | undefined;

    try {
      void saveProgress();
      this.memoryPrompt = await buildMemorySystemPrompt(this.cwd);
      this.agents = await loadAgents(this.cwd);
      // The marker file may have been created mid-session (e.g. by the agent itself).
      this.patch({ project: findProject(this.cwd) });
      const systemPrompt = this.buildPrompt();
      const historyBudget = this.effectiveHistoryBudget(systemPrompt);
      // Around 80% of the effective budget: summarize the older turns with the LLM before
      // calling the provider; compressHistory stays as the deterministic fallback in llm.ts.
      const waiting = this.summaryWaitTurns > 0;
      if (waiting) this.summaryWaitTurns--;
      const failuresBefore = this.summaryFailures;
      if (!waiting && needsSemanticCompaction(this.history, historyBudget)) {
        const compacted = await this.semanticCompact(historyBudget, undefined, controller.signal);
        if (compacted) await this.fireOnCompact("semantic", compacted.dropped);
        this.patch({});
      }
      const messages: ChatMessage[] = [...this.history, userMsg];
      const gen = this.stream({
        config: this.runtimeConfig(systemPrompt),
        messages,
        tools: this.allTools(),
        getTools: () => this.allTools(),
        reasoning: this.state.reasoning,
        signal: controller.signal,
        // Read at turn start: the plan is what survives a compaction, so it must be current.
        plan: this.context.todos.get(),
        semanticCompaction: !waiting && this.summaryFailures <= failuresBefore,
        onSummaryFailed: () => this.noteSummaryFailure(),
        executeTool: async (name, args) => {
          await (toolsReady ??= recordSnapshot().then(saveProgress));
          // Cancelled while waiting for git: the tool must not run after it.
          if (controller.signal.aborted) return { result: NOT_RUN_AFTER_CANCEL, isError: true };
          return this.executeTool(name, args);
        },
        takeSteering: () => this.takeSteering(),
        confirmContinue: !this.interactive ? undefined : async (hit) => {
          const answer = await this.askUser(
            continueQuestion(hit),
            ["Continuar", "Parar"],
            controller.signal
          );
          return !/^(parar?|pare|n[aã]o|stop)\b/i.test(answer.trim());
        },
      });

      for await (const ev of gen as AsyncIterable<StreamEvent>) {
        const activity = this.trackActivity(ev);
        for (const listener of this.streamListeners) listener(ev);
        if (activity) for (const listener of this.activityListeners) listener(activity);
        switch (ev.type) {
          case "thinking":
            accThinking += ev.text;
            stepThinking += ev.text;
            this.patch({ status: "🧠 pensando..." });
            break;
          case "text":
            accText += ev.text;
            stepText += ev.text;
            this.patch({ liveText: accText });
            break;
          case "retry":
            // The step is requested again: what it wrote so far goes away.
            accText = accText.slice(0, accText.length - stepText.length);
            accThinking = accThinking.slice(0, accThinking.length - stepThinking.length);
            stepText = "";
            stepThinking = "";
            this.patch({ liveText: accText, status: ev.message });
            break;
          case "step":
            steps.push(...ev.messages);
            void saveProgress();
            stepText = "";
            stepThinking = "";
            this.patch({ turnSteps: steps.filter((m) => m.toolCalls?.length).length });
            break;
          case "tool_call":
            this.patch({ status: `🔨 ${ev.name}...` });
            break;
          case "tool_result":
            this.patch({ status: "processando..." });
            break;
          case "usage":
            // `apiTokens` is the last request (the context size); `turnTokens` sums the turn.
            this.addUsageCost(
              ev.promptTokens ?? 0,
              ev.completionTokens ?? Math.max(0, (ev.totalTokens ?? 0) - (ev.promptTokens ?? 0)),
              ev.cachedTokens ?? 0,
              ev.cacheWriteTokens ?? 0
            );
            this.patch({
              ...(ev.totalTokens ? { apiTokens: ev.totalTokens } : {}),
              turnTokens: this.state.turnTokens + (ev.totalTokens ?? (ev.promptTokens ?? 0) + (ev.completionTokens ?? 0)),
              cachedTokens: this.state.cachedTokens + (ev.cachedTokens ?? 0),
            });
            break;
          case "error":
            hadError = true;
            this.patch({ error: ev.message });
            await log("error", `Stream error: ${ev.message}`);
            if (!assistantMsgAdded) {
              assistantMsgAdded = true;
              const partial = accText.trim();
              const shown = partial ? `${partial}\n\n[Erro: ${ev.message}]` : `[Erro: ${ev.message}]`;
              this.patch({ messages: [...this.state.messages, { role: "assistant", content: shown }] });
              commitInterrupted(`[Erro: ${ev.message}]`);
            }
            break;
          case "limit":
            limitReached = true;
            break;
          case "compact":
            await this.fireOnCompact(ev.mode, ev.dropped);
            break;
          case "done": {
            if (ev.incomplete) cutOff = true;
            const final = ev.content?.trim() || accText.trim();
            const finalThinking = ev.reasoning?.trim() || accThinking.trim();
            // Nothing at all (no text, no tool step): without a note the turn would end in
            // silence, as if the message had never been sent.
            const silent = !final && steps.length === 0;
            const shownFinal = silent ? EMPTY_RESPONSE_NOTE : final;
            if (shownFinal) {
              this.patch({
                messages: [...this.state.messages, { role: "assistant", content: shownFinal, reasoning: finalThinking || undefined }],
              });
            }
            assistantMsgAdded = true;
            const turnMessages = ev.messages ?? (final ? [{ role: "assistant" as const, content: final }] : []);
            // The history keeps user and assistant alternating. When llm.ts compacted the
            // history semantically during the turn, it hands back the full new history.
            if (ev.history) {
              this.history = pruneMedia(silent ? [...ev.history, { role: "assistant", content: EMPTY_RESPONSE_NOTE }] : [...ev.history]);
            } else {
              commitTurn(silent ? [{ role: "assistant", content: EMPTY_RESPONSE_NOTE }] : turnMessages);
            }
            break;
          }
        }
      }
      this.patch({ status: hadError ? "erro" : "pronto" });
    } catch (e) {
      hadError = true;
      // Only the turn's own signal means a cancel: see isCancellation in llm.ts.
      const isAbort = controller.signal.aborted;
      const errMsg = isAbort ? "Operação cancelada pelo usuário" : (e instanceof Error ? e.message : String(e));
      if (!isAbort) {
        await log("error", `Stream failed: ${errMsg}`);
        this.patch({ error: errMsg, status: "erro" });
      } else {
        this.patch({ status: "cancelado" });
      }
      if (!assistantMsgAdded) {
        assistantMsgAdded = true;
        const shown = accText || `[${errMsg}]`;
        this.patch({
          messages: [...this.state.messages, { role: "assistant", content: shown, reasoning: accThinking || undefined }],
        });
        // Finished steps are kept (llm.ts closes a step cut by a cancel); tool calls of a
        // response still being received are not, since they never ran.
        commitInterrupted(isAbort ? "[interrompido pelo usuário]" : `[${errMsg}]`);
      }
    } finally {
      const pending = this.pendingQueue.splice(0);
      for (const entry of pending) {
        entry.detach?.();
        entry.reject(new Error("operação encerrada"));
      }
      this.abort = null;
      // A cancel drops the adjustments still waiting, but not the end of a background task: nobody
      // would tell the model again. It goes with the next turn.
      if (!controller.signal.aborted && hadError) {
        // After an error they are on the screen and stay in this conversation, for its next turn.
        const late = this.steering.filter((text) => !text.startsWith(WAKEUP_PREFIX));
        this.history = [...this.history, ...late.map((content): ChatMessage => ({ role: "user", content, steering: true }))];
      }
      if (controller.signal.aborted || hadError) this.dropAdjustments();
      // Starts before the turn is shown as over: from then on another conversation may be opened,
      // and saving only after the hooks and the snapshot would lose this turn.
      saving = this.saveConversation();
      this.patch({ question: null, streaming: false, liveText: "" });
    }
    const turnStatus: TurnEndStatus = controller.signal.aborted ? "cancelled" : hadError || cutOff ? "error" : limitReached ? "limit" : "completed";
    const endHooks = await resolveHooks(this.config.hooks, this.cwd);
    if (endHooks?.onTurnEnd) await runHook("onTurnEnd", endHooks, { cwd: this.cwd, turnStatus }, undefined);
    await recordSnapshot();
    // Without tools nor hook the turn changed nothing, and git need not run again.
    if (undoPoint?.before && !this.closed) {
      undoPoint.after = toolsReady || endHooks?.onTurnEnd ? this.snapshots.capture().catch(() => undefined) : Promise.resolve(undoPoint.before);
      this.endCapture = undoPoint.after;
    }
    await saving;
  }

  /** `onCompact`: after a compaction (semantic summary or deterministic compression). Never blocks. */
  private async fireOnCompact(mode: CompactMode, dropped: number): Promise<void> {
    const hooks = await resolveHooks(this.config.hooks, this.cwd);
    if (!hooks?.onCompact) return;
    await runHook("onCompact", hooks, { cwd: this.cwd, compactMode: mode, droppedMessages: dropped }, undefined);
  }

  private resetTurnCost(): void {
    this.turnCost = { totals: { input: 0, output: 0, cached: 0 }, money: undefined };
  }

  /** Adds one request's usage to the turn and session totals and prices it when configured. */
  private addUsageCost(input: number, output: number, cached: number, cacheWrite: number): void {
    const price = resolveModelPrice(this.config.prices, this.state.model);
    for (const acc of [this.turnCost, this.sessionCost]) {
      acc.totals.input += Math.max(0, input);
      acc.totals.output += Math.max(0, output);
      acc.totals.cached += Math.max(0, Math.min(cached, Math.max(0, input)));
      if (price) acc.money = addMoneyCost(acc.money, computeMoneyCost(price.price, { input, output, cached, cacheWrite }));
    }
  }

  /** Tokens and money cost of the current (or last) turn and of the session (`/cost`, `run --json`). */
  costSummary(): CostSummary {
    const price = resolveModelPrice(this.config.prices, this.state.model);
    const line = (acc: { totals: TokenTotals; money?: MoneyCost }): CostLine => ({
      ...acc.totals,
      tokens: acc.totals.input + acc.totals.output,
      ...(acc.money ? { money: acc.money } : {}),
    });
    return {
      model: this.state.model,
      ...(price ? { price } : {}),
      turn: line(this.turnCost),
      session: line(this.sessionCost),
    };
  }

  private runtimeConfig(system?: string, role: ModelRole = "main"): AppConfig {
    return {
      ...this.config,
      ...(system !== undefined ? { system } : {}),
      model: this.modelFor(role),
      // The live main model (switched by /model) becomes the `main` profile, so a compaction
      // call inside llm.ts that resolves the role from this config follows the switch too.
      modelProfiles: { ...(this.config.modelProfiles ?? {}), main: this.state.model },
      ...(this.effectiveMcpServers ? { mcpServers: this.effectiveMcpServers } : {}),
      ...(this.state.bypassPermissions ? { bypassPermissions: true } : { bypassPermissions: false }),
    };
  }

  /** Compact index of deferred MCP tools visible in this mode (empty outside lazy mode). */
  private mcpToolIndex(mode: Mode = this.state.mode): string | undefined {
    if (!this.mcp) return undefined;
    if (this.toolIndexCache?.revision === this.toolsRevision && this.toolIndexCache.mode === mode && this.toolIndexCache.agent === (this.agent?.name ?? null)) {
      return this.toolIndexCache.text;
    }
    const deferred = this.mcp.deferredTools();
    const byAgent = this.agent?.mcp ? deferred.filter((t) => this.agent!.mcp!.includes(t.server)) : deferred;
    const visible = mode === "plano" ? byAgent.filter((t) => hasReadOnlyUse(t.name, t)) : byAgent;
    const text = formatMcpToolIndex(visible) || undefined;
    this.toolIndexCache = { revision: this.toolsRevision, mode, agent: this.agent?.name ?? null, text };
    return text;
  }

  private allTools(): McpTool[] {
    const list: McpTool[] = [...builtinToolsAsMcp()];
    if (this.agents.length) {
      // The model discovers the custom agents right in the tool description, as with skills.
      const index = list.findIndex((tool) => tool.name === "run_task");
      if (index !== -1) {
        const available = this.agents
          .map((agent) => `${agent.name}${agent.description ? `: ${agent.description}` : ""}`)
          .join("; ");
        list[index] = {
          ...list[index]!,
          description: `${list[index]!.description ?? ""}\nAgentes customizados disponíveis (agent): ${available}.`,
        };
      }
    }
    list.push({ server: "skill", name: SKILL_TOOL.name, description: SKILL_TOOL.description, inputSchema: SKILL_TOOL.inputSchema });
    if (this.mcp) {
      const allowed = this.agent?.mcp ? new Set(this.agent.mcp) : null;
      for (const tool of this.mcp.offeredTools()) if (!allowed || allowed.has(tool.server)) list.push(tool);
    }
    return this.state.mode === "plano" ? list.filter((t) => hasReadOnlyUse(t.name, t)) : list;
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const { mode, reasoning } = this.state;
    const mcpTool = !isBuiltin(name) && name !== SKILL_TOOL.name ? this.mcp?.resolveTool(name) : undefined;
    if (mcpTool && this.agent?.mcp && !this.agent.mcp.includes(mcpTool.server)) {
      return { result: toolNotFoundMessage(name, this.allTools().map((t) => t.name)), isError: true };
    }
    if (!isToolAllowedInMode(mode, name, args, mcpTool)) {
      return {
        result: `[MODO PLANO ATIVO] Execução de ${name} bloqueada. Apresente o plano ao usuário e peça para alternar para o modo 'programação' (Shift+Tab ou /mode programação) para aplicar as alterações.`,
        isError: true,
      };
    }
    const permissionDenied = await this.checkToolPermission(name, args, mcpTool);
    if (permissionDenied) return permissionDenied;

    if (name === SKILL_TOOL.name) {
      try {
        const content = await readSkillContent(String(args.name ?? ""), this.cwd);
        return { result: content, isError: false };
      } catch (e) {
        return { result: String(e), isError: true };
      }
    }
    if (isBuiltin(name)) {
      const configRole: ModelRole = name === "run_task" || name === "send_subagent_message" ? "subagent" : "main";
      return runBuiltin(name, args, {
        // Carry CLI overrides (e.g. --model) so subagents use the same model, reasoning and MCP.
        config: this.runtimeConfig(undefined, configRole),
        mode,
        reasoning,
        mcp: this.mcp,
        signal: this.abort?.signal,
        cwd: this.cwd,
        onToolOutput: (text: string) => this.emitStream({ type: "tool_output", name, text }),
        todos: this.context.todos,
        backgroundTasks: this.context.backgroundTasks,
        subagents: this.context.subagents,
        fileStates: this.context.fileStates,
        diagnostics: this.context.diagnostics,
        lsp: this.runtime.lsp,
        onSteering: (listener) => {
          if (this.steering.length) listener();
          this.steeringListeners.add(listener);
          return () => this.steeringListeners.delete(listener);
        },
        tasksEndWithTurn: this.tasksEndWithTurn,
        ...(this.interactive ? { askUser: (q: string, options: string[] | undefined, signal?: AbortSignal) => this.askUser(q, options, signal) } : {}),
      });
    }
    if (this.mcp && mcpTool) {
      // Deferred tools only run after mcp_activate_tool puts their schema in front of the model.
      if (!this.mcp.offeredTools().some((t) => t.name === mcpTool.name)) {
        return {
          result: `A ferramenta MCP "${mcpTool.name}" está adiada (carregamento sob demanda). Chame mcp_activate_tool (name ou server) e repita no próximo passo; use mcp_describe_tool para ver o schema.`,
          isError: true,
        };
      }
      // The same preTool/postTool hooks as the native tools (runBuiltin runs those).
      const signal = this.abort?.signal;
      const hooks = mode !== "plano" ? await resolveHooks(this.config.hooks, this.cwd) : undefined;
      const hookCtx = { toolName: mcpTool.name, toolArgs: args, cwd: this.cwd };
      if (hooks) {
        const preHook = await runHook("preTool", hooks, hookCtx, signal);
        const blocked = hookBlockReason(preHook);
        if (blocked) return { result: `[BLOQUEADO PELO HOOK preTool] ${blocked}`, isError: true };
        if (signal?.aborted) return { result: `Execução de ${mcpTool.name} cancelada pelo usuário.`, isError: true };
      }
      try {
        return await this.mcp.callTool(mcpTool.name, args, {
          signal,
          onProgress: (p) => {
            const detail = p.message ? `: ${p.message}` : p.total ? ` (${p.progress}/${p.total})` : ` (${p.progress})`;
            this.patch({ status: `🔨 ${mcpTool.originalName ?? mcpTool.name}${detail}` });
            this.emitStream({
              type: "tool_progress",
              name: mcpTool.originalName ?? mcpTool.name,
              progress: p.progress,
              ...(p.total !== undefined ? { total: p.total } : {}),
              ...(p.message ? { message: p.message } : {}),
            });
          },
        });
      } catch (e) {
        return { result: String(e), isError: true };
      } finally {
        if (hooks) await runHook("postTool", hooks, hookCtx, signal);
      }
    }
    return { result: toolNotFoundMessage(name, this.allTools().map((t) => t.name)), isError: true };
  }

  /**
   * Permission engine: allow/ask/deny rules by tool, command, path and MCP server. Denied calls
   * never run (reason goes back to the model as a tool error); `ask` shows the inline prompt in
   * interactive sessions and "Esta sessão" caches the approval; "Projeto" saves a rule in
   * config.json. Without a terminal, ask becomes a denial explaining how to allow it.
   */
  private async checkToolPermission(
    name: string,
    args: Record<string, unknown>,
    mcpTool?: Pick<McpTool, "server" | "name" | "originalName" | "annotations">
  ): Promise<ToolResult | undefined> {
    if (this.state.bypassPermissions) return undefined;
    const builtin = isBuiltin(name) ? BUILTIN_TOOLS.find((t) => t.name === name) : undefined;
    const request: PermissionRequest = {
      toolName: name,
      args,
      cwd: this.cwd,
      ...(mcpTool ? { mcpTool } : {}),
      ...(builtin?.destructive ? { destructive: true } : {}),
    };
    const evaluation = evaluateToolPermission(mergePermissionRules(this.config.permissions, this.agent?.permissions), request);
    if (evaluation.decision === "allow") return undefined;
    const key = permissionRequestKey(request);
    if (evaluation.decision === "ask" && this.sessionAllowed.has(key)) return undefined;
    if (evaluation.decision === "deny") {
      return {
        result: `[PERMISSÃO NEGADA] Execução de ${name} bloqueada${evaluation.rule ? ` pela regra "${evaluation.rule}"` : ""}.`,
        isError: true,
      };
    }
    if (!this.interactive) {
      return {
        result: `[PERMISSÃO NECESSÁRIA] Execução de ${name} precisa de aprovação, mas não há terminal interativo. ${approvalAdvice(request)}`,
        isError: true,
      };
    }
    let answer: "yes" | "no" | "session" | "project";
    try {
      answer = await this.askPermission(request, evaluation);
    } catch {
      return { result: `Execução de ${name} cancelada pelo usuário.`, isError: true };
    }
    if (answer === "yes") return undefined;
    if (answer === "session") {
      this.sessionAllowed.add(key);
      return undefined;
    }
    if (answer === "project") {
      await this.rememberProjectPermission(request, key);
      return undefined;
    }
    return { result: `[PERMISSÃO NEGADA] O usuário negou a execução de ${name}.`, isError: true };
  }

  private async askPermission(request: PermissionRequest, evaluation: PermissionEvaluation): Promise<"yes" | "no" | "session" | "project"> {
    const lines = [`Permitir a execução de ${request.toolName}?`];
    if (request.toolName === "execute_command") lines.push(`comando: ${String(request.args.command ?? "")}`);
    else {
      const target = request.args.path ?? request.args.destination ?? request.args.source;
      if (typeof target === "string") lines.push(`caminho: ${target}`);
    }
    if (request.mcpTool) lines.push(`MCP: ${request.mcpTool.server}/${request.mcpTool.originalName ?? request.mcpTool.name}`);
    if (evaluation.reason) lines.push(`motivo: ${evaluation.reason}`);
    if (evaluation.rule) lines.push(`regra: ${evaluation.rule} (${evaluation.decision})`);
    const raw = await this.askUser(
      lines.join("\n"),
      ["Sim", "Não", "Esta sessão", "Projeto"],
      this.abort?.signal,
      [
        { key: "S", value: "Sim" },
        { key: "N", value: "Não" },
        { key: "E", value: "Esta sessão" },
        { key: "P", value: "Projeto" },
      ]
    );
    const answer = raw.trim().toLowerCase();
    if (answer === "esta sessão" || answer === "esta sessao") return "session";
    if (answer === "projeto") return "project";
    if (answer === "sim" || answer === "s") return "yes";
    return "no";
  }

  /** Saves an allow rule in config.json ("Projeto") and applies it to the running session. */
  private async rememberProjectPermission(request: PermissionRequest, key: string): Promise<void> {
    const rule = rememberedPermissionRule(request);
    this.sessionAllowed.add(key);
    try {
      const stored = await loadStoredConfig();
      if (!stored) {
        await log("warn", "Sem config.json salvo: permissão de projeto vale só nesta sessão.");
        return;
      }
      const permissions = stored.permissions ?? {};
      const allow = [...(permissions.allow ?? [])];
      if (!allow.includes(rule)) allow.push(rule);
      await saveConfig({ ...stored, permissions: { ...permissions, allow } });
      const current = this.config.permissions ?? {};
      if (!(current.allow ?? []).includes(rule)) {
        this.config.permissions = { ...current, allow: [...(current.allow ?? []), rule] };
      }
      await log("info", `Permissão de projeto salva: ${rule}`);
    } catch (e) {
      await log("error", `Não consegui salvar a permissão de projeto: ${String(e)}`);
    }
  }

  private askUser(
    question: string,
    options: string[] | undefined,
    signal?: AbortSignal,
    shortcuts?: { key: string; value: string }[]
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("operação cancelada"));
      const entry: (typeof this.pendingQueue)[number] = {
        question,
        options,
        shortcuts,
        resolve: () => {},
        reject,
      };
      const remove = () => {
        const idx = this.pendingQueue.indexOf(entry);
        if (idx === -1) return false;
        this.pendingQueue.splice(idx, 1);
        return true;
      };
      const onAbort = () => {
        const wasHead = this.pendingQueue[0] === entry;
        if (!remove()) return;
        signal?.removeEventListener("abort", onAbort);
        if (wasHead) this.showNextQuestion(false);
        reject(new Error("operação cancelada"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.detach = () => signal?.removeEventListener("abort", onAbort);
      entry.resolve = (answer) => {
        const wasHead = this.pendingQueue[0] === entry;
        remove();
        signal?.removeEventListener("abort", onAbort);
        if (wasHead) this.showNextQuestion(true);
        resolve(answer);
      };
      this.pendingQueue.push(entry);
      if (this.pendingQueue.length === 1) this.showNextQuestion(false);
    });
  }

  /** Shows the question at the head of the queue, or clears it when none is left. */
  private showNextQuestion(processingWhenEmpty: boolean): void {
    const next = this.pendingQueue[0];
    if (next) {
      this.patch({
        question: { question: next.question, options: next.options, ...(next.shortcuts ? { shortcuts: next.shortcuts } : {}) },
        status: "aguardando sua resposta...",
      });
    } else {
      this.patch(processingWhenEmpty ? { question: null, status: "processando..." } : { question: null });
    }
  }

  private flashStatus(status: string): void {
    this.clearStatusTimer();
    this.patch({ status });
    this.statusTimer = setTimeout(() => this.patch({ status: "pronto" }), STATUS_FLASH_MS);
  }

  private clearStatusTimer(): void {
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = undefined;
  }

  /** Runs on every state change (each stream chunk), so the serialized schemas are cached. */
  private toolSchemaTokens(): number {
    const tools = this.allTools();
    if (this.schemaTokens?.toolCount !== tools.length || this.schemaTokens?.revision !== this.toolsRevision) {
      this.schemaTokens = {
        toolCount: tools.length,
        revision: this.toolsRevision,
        tokens: estimateTokens(JSON.stringify(buildTools(tools))),
      };
    }
    return this.schemaTokens.tokens;
  }

  private estimateTokens(state: SessionState): number {
    return (
      estimateTokens(this.buildPrompt(state.mode)) +
      this.toolSchemaTokens() +
      estimateMessagesTokens(this.history) +
      estimateTokens(state.liveText)
    );
  }

  private patch(changes: Partial<SessionState>): void {
    const next = { ...this.state, ...changes };
    next.estimatedTokens = this.estimateTokens(next);
    this.state = next;
    for (const listener of this.stateListeners) listener(next);
  }
}
