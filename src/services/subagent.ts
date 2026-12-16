import { streamChat } from "../llm.js";
import { buildSubagentPrompt } from "../modes.js";
import { builtinToolsAsMcp, runBuiltin, isBuiltin, BUILTIN_TOOLS } from "../tools.js";
import { SKILL_TOOL, loadSkills, readSkillContent } from "../skills.js";
import { hasReadOnlyUse, isToolAllowedInMode, evaluateToolPermission } from "../tool-policy.js";
import { resolveHooks, runHook, hookBlockReason } from "../core/hooks.js";
import { reasoningOptions } from "../reasoning.js";
import { formatMcpToolIndex, type McpManager, type McpServerInstructions } from "../mcp.js";
import type { AppConfig, ChatMessage, McpTool, ReasoningLevel, StreamEvent } from "../types.js";
import { defaultBackgroundTasks, type BackgroundTasks } from "./background-tasks.js";
import { buildMemorySystemPrompt } from "./memory.js";
import type { LspManager } from "./lsp.js";
import { FileStateStore } from "./smart-edit.js";
import { log } from "../logger.js";

export type SubagentRole = "general" | "research" | "verification" | "plan" | "coder" | "custom";

export interface SubagentOptions {
  config: AppConfig;
  description: string;
  prompt: string;
  role?: SubagentRole;
  customPrompt?: string;
  runInBackground?: boolean;
  mcp?: McpManager | null;
  reasoning?: ReasoningLevel;
  signal?: AbortSignal;
  /** Working directory of the subagent (e.g. a Git worktree). Default: process.cwd(). */
  cwd?: string;
  /** Registry of the parent session, so background wakeups and status reach the same front end. */
  backgroundTasks?: BackgroundTasks;
  /** Registry of the parent session, so send_subagent_message finds the subagent. */
  subagents?: SubagentRegistry;
  /** Shared native LSP client of the parent runtime (post-edit diagnostics). */
  lsp?: LspManager;
  /** File-state store for the stale-file check (one per subagent run when absent). */
  fileStates?: FileStateStore;
}

export interface SubagentSession {
  id: string;
  description: string;
  role: SubagentRole;
  history: ChatMessage[];
  createdAt: string;
  customPrompt?: string;
  mcp?: McpManager | null;
  reasoning?: ReasoningLevel;
  /** Working directory the subagent was started in (inherited by follow-up messages). */
  cwd?: string;
  lsp?: LspManager;
  fileStates?: FileStateStore;
  /** A run in progress: a second one at the same time would mix up the history. */
  running?: boolean;
}

/**
 * Never offered to a subagent: run_task and send_subagent_message would let it start more
 * agents (recursion), and the checklist of todowrite is the user's, shown by the interface.
 */
const MAIN_AGENT_ONLY = new Set(["run_task", "send_subagent_message", "todowrite"]);

// Sessions (with their full message history) are never removed otherwise, so a long-lived
// session spawning many subagents would grow this map's memory usage without bound.
const MAX_SUBAGENT_SESSIONS = 200;

/** Subagent sessions of one session (see SessionContext). */
export class SubagentRegistry {
  private readonly sessions = new Map<string, SubagentSession>();

  get(id: string): SubagentSession | undefined {
    return this.sessions.get(id);
  }

  /** Every session kept in this registry, in creation order. */
  list(): SubagentSession[] {
    return [...this.sessions.values()];
  }

  set(session: SubagentSession): void {
    this.sessions.set(session.id, session);
    this.pruneOldSessions();
  }

  private pruneOldSessions(): void {
    const excess = this.sessions.size - MAX_SUBAGENT_SESSIONS;
    if (excess <= 0) return;
    // Map preserves insertion order, so the oldest sessions are evicted first.
    for (const id of [...this.sessions.keys()].slice(0, excess)) {
      this.sessions.delete(id);
    }
  }
}

/** Registry used when no session context is given (tests and legacy call sites). */
export const defaultSubagents = new SubagentRegistry();

/** These roles only investigate: they get the same read-only policy as the "plano" mode. */
const READ_ONLY_ROLES = new Set<SubagentRole>(["research", "plan"]);

function getRolePrompt(role: SubagentRole, description: string, customPrompt?: string): string {
  if (role === "custom" && customPrompt) {
    return `${customPrompt}\n\nTarefa: ${description}`;
  }

  switch (role) {
    case "research":
      return `Você é um subagente de pesquisa, com ferramentas somente de leitura. Investigue código, arquivos e arquitetura para responder ao pedido.
Tarefa: ${description}
Resposta final: relatório conciso e fundamentado, com nomes de arquivos e números de linha exatos.`;

    case "verification":
      return `Você é um subagente de verificação. Teste, compile, rode linters e confira se as alterações cumprem os requisitos sem causar regressões. Não corrija o código: apenas relate.
Tarefa: ${description}
Resposta final: veredito PASS, FAIL ou PARTIAL, com as evidências e as saídas dos testes.`;

    case "plan":
      return `Você é um subagente arquiteto de software, com ferramentas somente de leitura. Analise os requisitos e elabore um plano de implementação.
Tarefa: ${description}
Resposta final: plano passo a passo, com os arquivos críticos e os riscos.`;

    case "coder":
      return `Você é um subagente de implementação. Implemente funcionalidades e correções seguindo o padrão do repositório e rode os testes relevantes.
Tarefa: ${description}
Resposta final: arquivos alterados, o que foi verificado e o que ficou pendente.`;

    case "general":
    default:
      return `Você é um subagente autônomo do siliconflower. Execute a tarefa de forma independente e segura.
Tarefa: ${description}
Resposta final: resumo completo dos resultados obtidos.`;
  }
}

/** Picks a sensible reasoning level for a subagent instead of forcing "none". */
export function resolveSubagentReasoning(
  role: SubagentRole,
  baseURL: string,
  inherited: ReasoningLevel
): ReasoningLevel {
  const available = reasoningOptions(baseURL);
  if (inherited === "none") return "none";
  if (role === "research" && available.includes("low")) return "low";
  return available.includes(inherited) ? inherited : available[available.length - 1] ?? "none";
}

/** Rebuilt on every run, so a follow-up message sees the current instructions and memories. */
export async function buildSubagentSystemPrompt(
  role: SubagentRole,
  description: string,
  customPrompt: string | undefined,
  userSystem: string | undefined,
  mcpInstructions?: McpServerInstructions[],
  mcpToolIndex?: string,
  cwd: string = process.cwd()
): Promise<string> {
  const [skills, memoryPrompt] = await Promise.all([
    loadSkills(cwd).catch(() => []),
    buildMemorySystemPrompt(cwd).catch(() => ""),
  ]);
  return buildSubagentPrompt(
    getRolePrompt(role, description, customPrompt),
    userSystem,
    skills,
    memoryPrompt,
    mcpInstructions,
    mcpToolIndex,
    cwd
  );
}

export function isSubagentToolAllowed(
  role: SubagentRole,
  name: string,
  args: Record<string, unknown> = {},
  tool?: Pick<McpTool, "server" | "annotations">
): boolean {
  return !READ_ONLY_ROLES.has(role) || isToolAllowedInMode("plano", name, args, tool);
}

/** Tools offered to a subagent: never MAIN_AGENT_ONLY, inherits MCP, and read-only roles lose write tools. */
export function subagentTools(role: SubagentRole, mcp?: McpManager | null): McpTool[] {
  const tools: McpTool[] = [
    ...builtinToolsAsMcp().filter((t) => !MAIN_AGENT_ONLY.has(t.name)),
    {
      server: "skill",
      name: SKILL_TOOL.name,
      description: SKILL_TOOL.description,
      inputSchema: SKILL_TOOL.inputSchema,
    },
    ...(mcp ? mcp.offeredTools() : []),
  ];
  return READ_ONLY_ROLES.has(role) ? tools.filter((t) => hasReadOnlyUse(t.name, t)) : tools;
}

/** Compact index of deferred MCP tools visible to this role (none outside lazy mode). */
export function subagentMcpToolIndex(role: SubagentRole, mcp?: McpManager | null): string | undefined {
  if (!mcp) return undefined;
  const deferred = mcp.deferredTools();
  const visible = READ_ONLY_ROLES.has(role) ? deferred.filter((t) => hasReadOnlyUse(t.name, t)) : deferred;
  const index = formatMcpToolIndex(visible);
  return index || undefined;
}

/**
 * Executes or spawns a subagent task.
 */
export async function runSubagentTask(opts: SubagentOptions): Promise<string> {
  const role = opts.role || "general";
  const cwd = opts.cwd ?? process.cwd();
  const subagents = opts.subagents ?? defaultSubagents;
  const backgroundTasks = opts.backgroundTasks ?? defaultBackgroundTasks;
  const systemPrompt = await buildSubagentSystemPrompt(
    role,
    opts.description,
    opts.customPrompt,
    opts.config.system,
    opts.mcp?.serverInstructions(),
    subagentMcpToolIndex(role, opts.mcp),
    cwd
  );
  const sessionId = `sub_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const session: SubagentSession = {
    id: sessionId,
    description: opts.description,
    role,
    history: [{ role: "user", content: opts.prompt }],
    createdAt: new Date().toISOString(),
    customPrompt: opts.customPrompt,
    mcp: opts.mcp,
    reasoning: opts.reasoning,
    cwd,
    ...(opts.lsp ? { lsp: opts.lsp } : {}),
    ...(opts.fileStates ? { fileStates: opts.fileStates } : {}),
  };

  subagents.set(session);

  if (opts.runInBackground) {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    opts.signal?.addEventListener("abort", onParentAbort, { once: true });
    backgroundTasks.register({
      id: sessionId,
      type: "subagent",
      description: opts.description,
      cwd,
      role,
      status: "running",
      startedAt: new Date().toISOString(),
      cancel: () => controller.abort(),
    });

    // Execute asynchronously without blocking caller
    runSubagentExecution(
      { ...opts, cwd, backgroundTasks, subagents, signal: controller.signal },
      systemPrompt,
      session,
      (partial) => backgroundTasks.updatePartial(sessionId, partial)
    )
      .then((res) => {
        backgroundTasks.settle(sessionId, "completed", res);
      })
      .catch((err) => {
        backgroundTasks.settle(sessionId, "failed", `Erro: ${err.message || String(err)}`);
      })
      .finally(() => opts.signal?.removeEventListener("abort", onParentAbort));

    return `Subagente iniciado em background! [ID do Subagente: ${sessionId}] — Descrição: ${opts.description}`;
  }

  return runSubagentExecution({ ...opts, cwd, backgroundTasks, subagents }, systemPrompt, session);
}

/**
 * Sends a follow-up message to an existing subagent session.
 */
export async function sendSubagentMessage(
  sessionId: string,
  message: string,
  config: AppConfig,
  signal?: AbortSignal,
  extra?: {
    mcp?: McpManager | null;
    reasoning?: ReasoningLevel;
    cwd?: string;
    backgroundTasks?: BackgroundTasks;
    subagents?: SubagentRegistry;
    lsp?: LspManager;
    fileStates?: FileStateStore;
  }
): Promise<{ result: string; isError: boolean }> {
  const subagents = extra?.subagents ?? defaultSubagents;
  const backgroundTasks = extra?.backgroundTasks ?? defaultBackgroundTasks;
  const session = subagents.get(sessionId);
  if (!session) {
    return { result: `Sessão de subagente '${sessionId}' não encontrada.`, isError: true };
  }
  if (session.running) {
    return {
      result: `O subagente '${sessionId}' ainda está trabalhando. Espere ele terminar (manage_background_task com action='status') antes de mandar outra mensagem.`,
      isError: true,
    };
  }

  session.history.push({ role: "user", content: message });
  const mcp = extra?.mcp ?? session.mcp;
  const reasoning = extra?.reasoning ?? session.reasoning;
  const cwd = extra?.cwd ?? session.cwd ?? process.cwd();

  try {
    const systemPrompt = await buildSubagentSystemPrompt(
      session.role,
      session.description,
      session.customPrompt,
      config.system,
      mcp?.serverInstructions(),
      subagentMcpToolIndex(session.role, mcp),
      cwd
    );
    const res = await runSubagentExecution(
      {
        config,
        description: session.description,
        prompt: message,
        role: session.role,
        customPrompt: session.customPrompt,
        mcp,
        reasoning,
        signal,
        cwd,
        backgroundTasks,
        subagents,
        lsp: extra?.lsp ?? session.lsp,
        fileStates: extra?.fileStates ?? session.fileStates,
      },
      systemPrompt,
      session
    );
    return { result: res, isError: false };
  } catch (err) {
    return { result: `Erro ao executar subagente: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
}

async function runSubagentExecution(
  opts: SubagentOptions,
  systemPrompt: string,
  session: SubagentSession,
  onProgress?: (partial: string) => void
): Promise<string> {
  const role = session.role;
  const mcp = opts.mcp ?? session.mcp;
  const cwd = opts.cwd ?? session.cwd ?? process.cwd();
  const backgroundTasks = opts.backgroundTasks ?? defaultBackgroundTasks;
  const subagents = opts.subagents ?? defaultSubagents;
  const lsp = opts.lsp ?? session.lsp;
  const fileStates = opts.fileStates ?? session.fileStates ?? new FileStateStore();
  const tools = subagentTools(role, mcp);
  // Models sometimes call a tool they were not offered (e.g. one named in a prompt). Re-read:
  // mcp_activate_tool turns a deferred MCP tool into an offered one for the next step.
  const offeredNow = () => new Set(subagentTools(role, mcp).map((t) => t.name));
  const reasoning = resolveSubagentReasoning(role, opts.config.baseURL, opts.reasoning ?? opts.config.reasoning);

  let accumulatedContent = "";
  // Text of the step being received: dropped if the step is requested again ("retry").
  let stepTextLength = 0;
  // Tool calls observed so far, shown in partialOutput when the subagent runs in background.
  const toolLog: string[] = [];
  const emitProgress = () => {
    if (!onProgress) return;
    const parts: string[] = [];
    if (toolLog.length > 0) parts.push(toolLog.join("\n"));
    if (accumulatedContent.trim()) parts.push(accumulatedContent.trim());
    if (parts.length > 0) onProgress(parts.join("\n\n"));
  };
  let turnMessages: ChatMessage[] = [];
  // Full history handed back by llm.ts when semantic compaction rewrote it during this run.
  let doneHistory: ChatMessage[] | undefined;
  // Finished tool steps: kept if the run fails, so a follow-up knows what already happened.
  const steps: ChatMessage[] = [];
  session.running = true;

  try {
    await log("info", `[Subagente iniciado] [${opts.role || "general"}] ${opts.description} (reasoning=${reasoning}, tools=${tools.length})`);

    const gen = streamChat({
      config: { ...opts.config, system: systemPrompt },
      messages: session.history,
      tools,
      getTools: () => subagentTools(role, mcp),
      reasoning,
      signal: opts.signal,
      executeTool: async (name, args) => {
        if (name === SKILL_TOOL.name && offeredNow().has(name)) {
          try {
            const content = await readSkillContent(String(args.name ?? ""), cwd);
            return { result: content, isError: false };
          } catch (e) {
            return { result: String(e), isError: true };
          }
        }
        if (isBuiltin(name)) {
          if (!offeredNow().has(name)) {
            return { result: `Ferramenta ${name} não disponível no subagente`, isError: true };
          }
          // Actions such as memory "save" stay in the schema list, so the check is needed here too.
          if (!isSubagentToolAllowed(role, name, args)) {
            return { result: `Subagente "${role}" é somente leitura: ${name} bloqueada com esses argumentos.`, isError: true };
          }
          // The session's allow/ask/deny rules apply here too (a denied command cannot be
          // run through a subagent). A subagent has no terminal: ask counts as denied.
          if (!opts.config.bypassPermissions) {
            const permission = evaluateToolPermission(opts.config.permissions, {
              toolName: name,
              args,
              cwd,
              ...(BUILTIN_TOOLS.find((t) => t.name === name)?.destructive ? { destructive: true } : {}),
            });
            if (permission.decision !== "allow") {
              return {
                result:
                  permission.decision === "deny"
                    ? `[PERMISSÃO NEGADA] ${name} bloqueada${permission.rule ? ` pela regra "${permission.rule}"` : ""}.`
                    : `[PERMISSÃO NECESSÁRIA] ${name} precisa de aprovação; um subagente não tem terminal. Adicione uma regra de allow em permissions no config.json.`,
                isError: true,
              };
            }
          }
          // Propagate cancellation so Ctrl+C / kill also stops the subagent's commands.
          return runBuiltin(name, args, {
            config: opts.config,
            mode: READ_ONLY_ROLES.has(role) ? "plano" : "programação",
            reasoning,
            mcp,
            signal: opts.signal,
            cwd,
            backgroundTasks,
            subagents,
            lsp,
            fileStates,
          });
        }

        const mcpTool = mcp?.resolveTool(name);
        if (mcp && mcpTool) {
          if (!offeredNow().has(mcpTool.name)) {
            const isDeferred = mcp.deferredTools().some((t) => t.name === mcpTool.name);
            return {
              result: isDeferred
                ? `A ferramenta MCP "${mcpTool.name}" está adiada: chame mcp_activate_tool (name ou server) e repita no próximo passo.`
                : `Subagente "${role}" é somente leitura: ${mcpTool.name} bloqueada.`,
              isError: true,
            };
          }
          if (!isSubagentToolAllowed(role, mcpTool.name, args, mcpTool)) {
            return { result: `Subagente "${role}" é somente leitura: ${mcpTool.name} bloqueada.`, isError: true };
          }
          if (!opts.config.bypassPermissions) {
            const mcpPermission = evaluateToolPermission(opts.config.permissions, { toolName: mcpTool.name, args, cwd, mcpTool });
            if (mcpPermission.decision !== "allow") {
              return {
                result:
                  mcpPermission.decision === "deny"
                    ? `[PERMISSÃO NEGADA] ${mcpTool.name} bloqueada${mcpPermission.rule ? ` pela regra "${mcpPermission.rule}"` : ""}.`
                    : `[PERMISSÃO NECESSÁRIA] ${mcpTool.name} precisa de aprovação; um subagente não tem terminal. Adicione uma regra de allow em permissions no config.json.`,
                isError: true,
              };
            }
          }
          const hooks = !READ_ONLY_ROLES.has(role) ? await resolveHooks(opts.config.hooks, cwd) : undefined;
          const hookCtx = { toolName: mcpTool.name, toolArgs: args, cwd };
          if (hooks) {
            const preHook = await runHook("preTool", hooks, hookCtx, opts.signal);
            const blocked = hookBlockReason(preHook);
            if (blocked) return { result: `[BLOQUEADO PELO HOOK preTool] ${blocked}`, isError: true };
            if (opts.signal?.aborted) return { result: `Execução de ${mcpTool.name} cancelada pelo usuário.`, isError: true };
          }
          try {
            return await mcp.callTool(mcpTool.name, args, { signal: opts.signal });
          } catch (e) {
            return { result: String(e), isError: true };
          } finally {
            if (hooks) await runHook("postTool", hooks, hookCtx, opts.signal);
          }
        }

        return { result: `Ferramenta ${name} não disponível no subagente`, isError: true };
      },
    });

    for await (const ev of gen as AsyncIterable<StreamEvent>) {
      if (ev.type === "text") {
        accumulatedContent += ev.text;
        stepTextLength += ev.text.length;
        emitProgress();
      } else if (ev.type === "tool_call") {
        toolLog.push(`[ferramenta] ${ev.name}`);
        emitProgress();
      } else if (ev.type === "retry") {
        accumulatedContent = accumulatedContent.slice(0, accumulatedContent.length - stepTextLength);
        stepTextLength = 0;
        emitProgress();
      } else if (ev.type === "step") {
        stepTextLength = 0;
        steps.push(...ev.messages);
      } else if (ev.type === "done") {
        if (ev.content) accumulatedContent = ev.content;
        turnMessages = ev.messages ?? [];
        doneHistory = ev.history;
      } else if (ev.type === "error") {
        throw new Error(ev.message);
      }
    }

    // Keep the tool calls/results so follow-ups via send_subagent_message have full context,
    // and always close the turn with an assistant message (no two consecutive user messages).
    if (doneHistory) {
      session.history = doneHistory;
    } else {
      session.history.push(...turnMessages);
    }
    const last = session.history[session.history.length - 1];
    if (!last || last.role !== "assistant" || last.toolCalls?.length) {
      session.history.push({ role: "assistant", content: accumulatedContent || "(sem saída de texto)" });
    }

    await log("ok", `[Subagente concluído] ${opts.description}`);
    return accumulatedContent || "(Subagente concluiu a tarefa sem retornar saída de texto)";
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await log("error", `[Subagente erro] ${msg}`);
    session.history.push(...steps, { role: "assistant", content: `[Erro: ${msg}]` });
    throw err;
  } finally {
    session.running = false;
  }
}

export function getSubagentSession(id: string, registry: SubagentRegistry = defaultSubagents): SubagentSession | undefined {
  return registry.get(id);
}
