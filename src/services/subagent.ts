import { stat } from "node:fs/promises";
import { streamChat } from "../llm.js";
import { buildSubagentPrompt } from "../modes.js";
import { builtinToolsAsMcp, runBuiltin, isBuiltin, BUILTIN_TOOLS } from "../tools.js";
import { SKILL_TOOL, loadSkills, readSkillContent } from "../skills.js";
import { approvalAdvice, hasReadOnlyUse, isToolAllowedInMode, evaluateToolPermission } from "../tool-policy.js";
import { resolveHooks, runHook, hookBlockReason } from "../core/hooks.js";
import { reasoningOptions } from "../reasoning.js";
import { loadAgents, mergePermissionRules, type AgentDef } from "../agents.js";
import { formatMcpToolIndex, type McpManager, type McpServerInstructions } from "../mcp.js";
import type { AppConfig, ChatMessage, McpTool, ReasoningLevel, StreamEvent } from "../types.js";
import { defaultBackgroundTasks, type BackgroundTasks } from "./background-tasks.js";
import { buildMemorySystemPrompt } from "./memory.js";
import type { DiagnosticsStore } from "./diagnostics.js";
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
  /** Custom agent name (`~/.siliconflower/agents` / `.siliconflower/agents`); exclusive with `role`. */
  agent?: string;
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
  /**
   * File-state store for the stale-file check (the subagent's own when absent). Never the parent's:
   * each agent would take the other's edits as seen, and write_file would erase them.
   */
  fileStates?: FileStateStore;
  /** Post-edit diagnostics already reported, shared with the parent session. */
  diagnostics?: DiagnosticsStore;
}

export interface SubagentSession {
  id: string;
  description: string;
  role: SubagentRole;
  /** Custom agent name, when this session runs as one. */
  agent?: string;
  /** Custom agent definition loaded when the session started (follow-ups reuse it). */
  agentDef?: AgentDef;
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

/** Name of a custom agent (`agent:` in run_task). */
export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** What a subagent may do: read-only roles and agents with `mode: plano`, plus the agent's MCP filter. */
export interface SubagentPolicy {
  readOnly: boolean;
  /** MCP servers the agent may use (absent: all configured servers). */
  mcpServers?: string[];
}

export function subagentPolicy(role: SubagentRole, agentDef?: AgentDef): SubagentPolicy {
  return {
    readOnly: READ_ONLY_ROLES.has(role) || agentDef?.mode === "plano",
    ...(agentDef?.mcp ? { mcpServers: agentDef.mcp } : {}),
  };
}

function policyOf(role: SubagentRole, policy?: SubagentPolicy): SubagentPolicy {
  return policy ?? { readOnly: READ_ONLY_ROLES.has(role) };
}

function filterInstructions(
  list: McpServerInstructions[] | undefined,
  policy: SubagentPolicy
): McpServerInstructions[] | undefined {
  if (!list || !policy.mcpServers) return list;
  const allowed = new Set(policy.mcpServers);
  return list.filter((entry) => allowed.has(entry.server));
}

/** Config for a custom agent: its model and its permission rules (merged in front of the base). */
export function configForAgent(base: AppConfig, agent: AgentDef | undefined): AppConfig {
  if (!agent) return base;
  const permissions = mergePermissionRules(base.permissions, agent.permissions);
  const next: AppConfig = { ...base };
  if (agent.model) next.model = agent.model;
  if (permissions) next.permissions = permissions;
  else delete next.permissions;
  return next;
}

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
  inherited: ReasoningLevel,
  model = ""
): ReasoningLevel {
  const available = reasoningOptions(model);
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
  tool?: Pick<McpTool, "server" | "annotations">,
  policy?: SubagentPolicy
): boolean {
  const effective = policyOf(role, policy);
  if (effective.mcpServers && tool?.server && !effective.mcpServers.includes(tool.server)) return false;
  return !effective.readOnly || isToolAllowedInMode("plano", name, args, tool);
}

/** Tools offered to a subagent: never MAIN_AGENT_ONLY, inherits MCP, and read-only roles lose write tools. */
export function subagentTools(role: SubagentRole, mcp?: McpManager | null, policy?: SubagentPolicy): McpTool[] {
  const effective = policyOf(role, policy);
  const mcpTools = mcp ? mcp.offeredTools().filter((t) => !effective.mcpServers || effective.mcpServers.includes(t.server)) : [];
  const tools: McpTool[] = [
    ...builtinToolsAsMcp().filter((t) => !MAIN_AGENT_ONLY.has(t.name)),
    {
      server: "skill",
      name: SKILL_TOOL.name,
      description: SKILL_TOOL.description,
      inputSchema: SKILL_TOOL.inputSchema,
    },
    ...mcpTools,
  ];
  return effective.readOnly ? tools.filter((t) => hasReadOnlyUse(t.name, t)) : tools;
}

/** Compact index of deferred MCP tools visible to this role (none outside lazy mode). */
export function subagentMcpToolIndex(role: SubagentRole, mcp?: McpManager | null, policy?: SubagentPolicy): string | undefined {
  if (!mcp) return undefined;
  const effective = policyOf(role, policy);
  const allowed = effective.mcpServers;
  const deferred = mcp.deferredTools().filter((t) => !allowed || allowed.includes(t.server));
  const visible = effective.readOnly ? deferred.filter((t) => hasReadOnlyUse(t.name, t)) : deferred;
  const index = formatMcpToolIndex(visible);
  return index || undefined;
}

/** A folder already gone (a removed worktree) would come back, outside Git, with the first write. */
async function requireDirectory(cwd: string): Promise<void> {
  const info = await stat(cwd).catch(() => undefined);
  if (!info?.isDirectory()) throw new Error(`o diretório de trabalho não existe: ${cwd}`);
}

/**
 * Executes or spawns a subagent task.
 */
export async function runSubagentTask(opts: SubagentOptions): Promise<string> {
  const cwd = opts.cwd ?? process.cwd();
  const subagents = opts.subagents ?? defaultSubagents;
  const backgroundTasks = opts.backgroundTasks ?? defaultBackgroundTasks;
  let role: SubagentRole = opts.role || "general";
  let customPrompt = opts.customPrompt;
  let agentDef: AgentDef | undefined;
  if (opts.agent !== undefined) {
    if (opts.role) {
      throw new Error("Informe role ou agent, não os dois: o agente customizado já define o papel.");
    }
    const name = String(opts.agent).trim().toLowerCase();
    if (!AGENT_NAME_RE.test(name)) {
      throw new Error(`Nome de agente inválido: "${opts.agent}". Use apenas [a-z0-9-].`);
    }
    const available = await loadAgents(cwd);
    agentDef = available.find((agent) => agent.name.toLowerCase() === name);
    if (!agentDef) {
      const names = available.map((agent) => agent.name).join(", ");
      throw new Error(
        `Agente "${name}" não encontrado.${names ? ` Disponíveis: ${names}.` : ` Crie um em ~/.siliconflower/agents/${name}.md ou .siliconflower/agents/${name}.md.`}`
      );
    }
    role = "custom";
    customPrompt = agentDef.prompt;
  }
  await requireDirectory(cwd);
  const config = configForAgent(opts.config, agentDef);
  const policy = subagentPolicy(role, agentDef);
  const systemPrompt = await buildSubagentSystemPrompt(
    role,
    opts.description,
    customPrompt,
    config.system,
    filterInstructions(opts.mcp?.serverInstructions(), policy),
    subagentMcpToolIndex(role, opts.mcp, policy),
    cwd
  );
  // Cancelled while preparing: in background nothing would stop it afterwards.
  if (opts.signal?.aborted) throw new Error("cancelado pelo usuário");
  const sessionId = `sub_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const session: SubagentSession = {
    id: sessionId,
    description: opts.description,
    role,
    ...(agentDef ? { agent: agentDef.name, agentDef } : {}),
    history: [{ role: "user", content: opts.prompt }],
    createdAt: new Date().toISOString(),
    customPrompt,
    mcp: opts.mcp,
    reasoning: agentDef?.reasoning ?? opts.reasoning,
    cwd,
    ...(opts.lsp ? { lsp: opts.lsp } : {}),
    fileStates: opts.fileStates ?? new FileStateStore(),
  };

  subagents.set(session);

  if (opts.runInBackground) {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    opts.signal?.addEventListener("abort", onParentAbort, { once: true });

    // Execute asynchronously without blocking caller
    const done = runSubagentExecution(
      { ...opts, config, cwd, backgroundTasks, subagents, signal: controller.signal },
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
    // Before anything above can settle: it only starts after the first await.
    backgroundTasks.register({
      id: sessionId,
      type: "subagent",
      description: opts.description,
      cwd,
      role: agentDef?.name ?? role,
      status: "running",
      startedAt: new Date().toISOString(),
      cancel: () => controller.abort(),
      done,
    });

    return `Subagente iniciado em background! [ID do Subagente: ${sessionId}] — Descrição: ${opts.description}`;
  }

  return runSubagentExecution({ ...opts, config, cwd, backgroundTasks, subagents }, systemPrompt, session);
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
    diagnostics?: DiagnosticsStore;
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
      result: `O subagente '${sessionId}' ainda está trabalhando. Espere ele terminar (manage_background_task com action='wait') antes de mandar outra mensagem.`,
      isError: true,
    };
  }
  // Claim the session synchronously, before the first await below: two concurrent follow-ups
  // must not both pass the check and run over the same history.
  session.running = true;

  const mcp = extra?.mcp ?? session.mcp;
  const agentConfig = configForAgent(config, session.agentDef);
  const reasoning = session.agentDef?.reasoning ?? extra?.reasoning ?? session.reasoning;
  const cwd = extra?.cwd ?? session.cwd ?? process.cwd();
  const policy = subagentPolicy(session.role, session.agentDef);

  try {
    await requireDirectory(cwd);
    const systemPrompt = await buildSubagentSystemPrompt(
      session.role,
      session.description,
      session.customPrompt,
      agentConfig.system,
      filterInstructions(mcp?.serverInstructions(), policy),
      subagentMcpToolIndex(session.role, mcp, policy),
      cwd
    );
    session.history.push({ role: "user", content: message });
    const res = await runSubagentExecution(
      {
        config: agentConfig,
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
        diagnostics: extra?.diagnostics,
      },
      systemPrompt,
      session
    );
    return { result: res, isError: false };
  } catch (err) {
    return { result: `Erro ao executar subagente: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  } finally {
    // runSubagentExecution clears it too, but the prompt build above can fail before it starts.
    session.running = false;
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
  const policy = subagentPolicy(role, session.agentDef);
  const tools = subagentTools(role, mcp, policy);
  // Models sometimes call a tool they were not offered (e.g. one named in a prompt). Re-read:
  // mcp_activate_tool turns a deferred MCP tool into an offered one for the next step.
  const offeredNow = () => new Set(subagentTools(role, mcp, policy).map((t) => t.name));
  const reasoning =
    session.agentDef?.reasoning ?? resolveSubagentReasoning(role, opts.reasoning ?? opts.config.reasoning, opts.config.model);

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
    await log("info", `[Subagente iniciado] [${session.agent ?? (opts.role || "general")}] ${opts.description} (reasoning=${reasoning}, tools=${tools.length})`);

    const gen = streamChat({
      config: { ...opts.config, system: systemPrompt },
      messages: session.history,
      tools,
      getTools: () => subagentTools(role, mcp, policy),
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
          if (!isSubagentToolAllowed(role, name, args, undefined, policy)) {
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
                    : `[PERMISSÃO NECESSÁRIA] ${name} precisa de aprovação; um subagente não tem terminal. ${approvalAdvice({ toolName: name, args })}`,
                isError: true,
              };
            }
          }
          // Propagate cancellation so Ctrl+C / kill also stops the subagent's commands.
          return runBuiltin(name, args, {
            config: opts.config,
            mode: policy.readOnly ? "plano" : "programação",
            reasoning,
            mcp,
            signal: opts.signal,
            cwd,
            backgroundTasks,
            subagents,
            subagentId: session.id,
            lsp,
            fileStates,
            diagnostics: opts.diagnostics,
          });
        }

        const mcpTool = mcp?.resolveTool(name);
        if (mcp && mcpTool) {
          if (policy.mcpServers && !policy.mcpServers.includes(mcpTool.server)) {
            return { result: `A ferramenta MCP "${mcpTool.name}" não está liberada para este subagente (servidor "${mcpTool.server}" fora do filtro de MCP).`, isError: true };
          }
          if (!offeredNow().has(mcpTool.name)) {
            const isDeferred = mcp.deferredTools().some((t) => t.name === mcpTool.name);
            return {
              result: isDeferred
                ? `A ferramenta MCP "${mcpTool.name}" está adiada: chame mcp_activate_tool (name ou server) e repita no próximo passo.`
                : `Subagente "${role}" é somente leitura: ${mcpTool.name} bloqueada.`,
              isError: true,
            };
          }
          if (!isSubagentToolAllowed(role, mcpTool.name, args, mcpTool, policy)) {
            return { result: `Subagente "${role}" é somente leitura: ${mcpTool.name} bloqueada.`, isError: true };
          }
          if (!opts.config.bypassPermissions) {
            const mcpPermission = evaluateToolPermission(opts.config.permissions, { toolName: mcpTool.name, args, cwd, mcpTool });
            if (mcpPermission.decision !== "allow") {
              return {
                result:
                  mcpPermission.decision === "deny"
                    ? `[PERMISSÃO NEGADA] ${mcpTool.name} bloqueada${mcpPermission.rule ? ` pela regra "${mcpPermission.rule}"` : ""}.`
                    : `[PERMISSÃO NECESSÁRIA] ${mcpTool.name} precisa de aprovação; um subagente não tem terminal. ${approvalAdvice({ toolName: mcpTool.name, args, mcpTool })}`,
                isError: true,
              };
            }
          }
          const hooks = !policy.readOnly ? await resolveHooks(opts.config.hooks, cwd) : undefined;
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
