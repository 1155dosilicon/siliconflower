import { hooksOverview, type HookEvent } from "../core/hooks.js";
import { expandCommand, loadCommands } from "../commands.js";
import { formatMoney } from "../cost.js";
import { formatDoctorReport, runDoctor } from "../doctor.js";
import { formatTokenCount } from "../context.js";
import { tailLogs } from "../logger.js";
import { MODES, type Mode } from "../modes.js";
import { reasoningLabel, reasoningOptions } from "../reasoning.js";
import { CHAT_MODELS, isChatModel, modelNotice } from "../providers/catalog.js";
import type { AgentSession } from "../session.js";
import { loadSkills } from "../skills.js";
import { REASONING_LEVELS, type ReasoningLevel } from "../types.js";
import { createStyler, formatUnifiedDiff, visibleLength, wrapItems, type Styler } from "./ansi.js";

export interface SlashCommandContext {
  session: AgentSession;
  write: (text: string) => void;
  clearScreen: () => void;
  styler?: Styler;
  /** Terminal width used to wrap `/help`; without it, lines are not wrapped. */
  columns?: number;
  doctor?: typeof runDoctor;
  /** An interface that draws diffs by itself gets the raw one; without it, it is written colored. */
  showDiff?: (diff: string) => void;
  /** The interface shows the whole reopened conversation: no preview of the last messages. */
  showsConversation?: boolean;
}

/** Slash commands offered by the prompt autocomplete (`@arquivo` and `/comando`). */
export const SLASH_COMMANDS: { name: string; hint: string }[] = [
  { name: "/help", hint: "lista os comandos" },
  { name: "/mode", hint: "alterna o modo (prog|sistema|plano)" },
  { name: "/model", hint: "mostra ou troca o modelo" },
  { name: "/reasoning", hint: "alterna o nível de raciocínio" },
  { name: "/agent", hint: "lista ou troca o agente customizado" },
  { name: "/permissions", hint: "regras efetivas (allow|ask|deny|remove|reset|bypass)" },
  { name: "/hooks", hint: "hooks efetivos por evento e origem" },
  { name: "/tasks", hint: "tarefas em background e subagentes (detalhe, stop)" },
  { name: "/new", hint: "nova conversa" },
  { name: "/compact", hint: "compacta o histórico" },
  { name: "/commands", hint: "comandos / customizados carregados" },
  { name: "/cost", hint: "tokens e custo em dinheiro do turno e da sessão" },
  { name: "/undo", hint: "desfaz o último turno" },
  { name: "/diff", hint: "diff acumulado da sessão" },
  { name: "/conversations", hint: "conversas salvas do projeto" },
  { name: "/resume", hint: "reabre uma conversa salva" },
  { name: "/mcp", hint: "servidores MCP e ferramentas" },
  { name: "/skills", hint: "skills carregadas" },
  { name: "/doctor", hint: "diagnóstico do ambiente" },
  { name: "/logs", hint: "últimas linhas do log" },
  { name: "/clear", hint: "limpa a tela" },
  { name: "/exit", hint: "encerra o siliconflower" },
];

export type SlashResult = "handled" | "exit" | "not_command" | { type: "send"; text: string; label: string };

/** Parses `chave=valor` prompt arguments, accepting quoted values with spaces. */
export function parsePromptArgs(input: string): { args: Record<string, string>; error?: string } {
  const args: Record<string, string> = {};
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i]!)) i++;
    if (i >= input.length) break;
    const eq = input.indexOf("=", i);
    if (eq === -1) return { args, error: `Argumento inválido: "${input.slice(i)}". Use nome=valor.` };
    const key = input.slice(i, eq).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) return { args, error: `Nome de argumento inválido: "${key}".` };
    i = eq + 1;
    let value = "";
    if (input[i] === '"' || input[i] === "'") {
      const quote = input[i]!;
      i++;
      const end = input.indexOf(quote, i);
      if (end === -1) return { args, error: `Aspas não fechadas no argumento "${key}".` };
      value = input.slice(i, end);
      i = end + 1;
      if (i < input.length && !/\s/.test(input[i]!)) return { args, error: `Argumento inválido depois de "${key}".` };
    } else {
      let end = i;
      while (end < input.length && !/\s/.test(input[end]!)) end++;
      value = input.slice(i, end);
      i = end;
    }
    args[key] = value;
  }
  return { args };
}

function parseMode(raw: string): Mode | undefined {
  const lower = raw.toLowerCase().trim();
  if (lower === "programacao" || lower === "programação" || lower === "prog") return "programação";
  if (lower === "sistema" || lower === "sys") return "sistema";
  if (lower === "plano" || lower === "plan") return "plano";
  return (MODES as readonly string[]).includes(lower) ? (lower as Mode) : undefined;
}

function parseReasoning(raw: string): ReasoningLevel | undefined {
  const lower = raw.toLowerCase().trim();
  if (lower === "off") return "none";
  if (lower === "on") return "high";
  if (lower === "med") return "medium";
  return (REASONING_LEVELS as readonly string[]).includes(lower) ? (lower as ReasoningLevel) : undefined;
}

interface TaskRow {
  id: string;
  type: "command" | "subagent";
  status: "running" | "completed" | "failed" | "killed" | "idle";
  description: string;
  command?: string;
  cwd?: string;
  role?: string;
  startedAt: string;
  completedAt?: string;
  result?: string;
}

const TASK_STATUS_LABEL: Record<TaskRow["status"], string> = {
  running: "rodando",
  completed: "concluída",
  failed: "falhou",
  killed: "encerrada",
  idle: "ociosa",
};

/** Background tasks of the session plus subagent sessions that are not in that registry. */
function taskRows(session: AgentSession): TaskRow[] {
  const background = session.context.backgroundTasks.list();
  const rows: TaskRow[] = background.map((task) => ({
    id: task.id,
    type: task.type,
    status: task.status,
    description: task.description,
    ...(task.command ? { command: task.command } : {}),
    ...(task.cwd ? { cwd: task.cwd } : {}),
    ...(task.role ? { role: task.role } : {}),
    startedAt: task.startedAt,
    ...(task.completedAt ? { completedAt: task.completedAt } : {}),
    ...(task.result ? { result: task.result } : {}),
  }));
  const known = new Set(rows.map((row) => row.id));
  for (const sub of session.context.subagents.list()) {
    if (known.has(sub.id)) continue;
    const last = [...sub.history].reverse().find((message) => message.role === "assistant" && message.content.trim());
    rows.push({
      id: sub.id,
      type: "subagent",
      status: sub.running ? "running" : "idle",
      description: sub.description,
      ...(sub.cwd ? { cwd: sub.cwd } : {}),
      role: sub.agent ?? sub.role,
      startedAt: sub.createdAt,
      ...(last?.content ? { result: last.content } : {}),
    });
  }
  return rows;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function taskElapsed(row: TaskRow, now: number): string {
  const start = Date.parse(row.startedAt);
  if (!Number.isFinite(start)) return "—";
  const end = row.completedAt ? Date.parse(row.completedAt) : row.status === "running" ? now : NaN;
  return Number.isFinite(end) ? formatElapsed(end - start) : "—";
}

function taskStatusLabel(status: TaskRow["status"]): string {
  return TASK_STATUS_LABEL[status] ?? status;
}

/** Last lines of a task's output, with control sequences removed and lines clipped. */
function taskOutputTail(text: string, maxLines = 8, maxWidth = 200): string[] {
  const clean = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
  const lines = clean.split("\n").map((line) => (line.length > maxWidth ? `${line.slice(0, maxWidth - 1)}…` : line));
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  return lines.slice(-maxLines);
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const HELP_COLUMN = 30;

/** One `/help` entry: command, then the description aligned in a column and wrapped between words. */
function helpRow(command: string, description: string, columns = Infinity): string[] {
  // Too narrow for two columns: the description goes below, with a small indent.
  const column = columns >= HELP_COLUMN + 30 ? HELP_COLUMN : 6;
  const indent = " ".repeat(column);
  const lines = wrapItems(description.split(" "), " ", Math.max(10, columns - column)).map((line) => `${indent}${line}`);
  const head = `  ${command}`;
  const width = visibleLength(head);
  if (!command) return lines;
  if (width + 1 > column) return [head, ...lines];
  return [`${head}${" ".repeat(column - width)}${lines[0]!.slice(column)}`, ...lines.slice(1)];
}

export async function handleSlashCommand(raw: string, ctx: SlashCommandContext): Promise<SlashResult> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return "not_command";

  const s = ctx.styler ?? createStyler();
  // Keeps the spaces inside the argument (permission rules like `command:git status*` use them).
  const parts = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const cmdRaw = parts?.[1] ?? trimmed;
  const cmd = cmdRaw.toLowerCase();
  const arg = (parts?.[2] ?? "").trim();
  const rest = arg ? arg.split(/\s+/) : [];
  const { session, write } = ctx;

  // MCP prompts: /mcp:<servidor>:<prompt> [arg=valor ...]
  if (cmd.startsWith("/mcp:")) {
    const match = /^\/mcp:([^:\s]+):([^\s]+)$/.exec(cmdRaw!);
    if (!match) {
      write(s.red("Uso: /mcp:<servidor>:<prompt> [arg=valor ...]\n"));
      return "handled";
    }
    const [, server, promptName] = match;
    const parsed = parsePromptArgs(arg);
    if (parsed.error) {
      write(s.red(`${parsed.error}\n`));
      return "handled";
    }
    try {
      const res = await session.mcpPrompt(server!, promptName!, parsed.args);
      write(s.gray(`Prompt MCP ${server}/${promptName}${res.description ? ` — ${res.description}` : ""}\n`));
      return { type: "send", text: res.text, label: `mcp:${server}:${promptName}` };
    } catch (e) {
      write(s.red(`${e instanceof Error ? e.message : String(e)}\n`));
      return "handled";
    }
  }


  switch (cmd) {
    case "/exit":
    case "/quit":
    case "/q":
      return "exit";

    case "/clear":
      ctx.clearScreen();
      return "handled";

    case "/help":
    case "/h": {
      const customCommands = await loadCommands(session.cwd, { reserved: SLASH_COMMANDS.map((c) => c.name) });
      const lines = [
        s.bold(s.blue("Comandos disponíveis:")),
        ...helpRow(`${s.cyan("/mode")} [prog|sistema|plano]`, `alterna o modo (atalho: ${s.yellow("Shift+Tab")})`, ctx.columns),
        ...helpRow(`${s.cyan("/model")} [id]`, `mostra ou troca o modelo em tempo real`, ctx.columns),
        ...helpRow(`${s.cyan("/reasoning")} [nível]`, `alterna o raciocínio (atalho: ${s.yellow("Ctrl+T")})`, ctx.columns),
        ...helpRow(`${s.cyan("/agent")} [nome|off]`, `ativa um agente de ~/.siliconflower/agents ou .siliconflower/agents`, ctx.columns),
        ...helpRow(`${s.cyan("/commands")}`, `lista comandos / customizados (~/.siliconflower/commands e .siliconflower/commands)`, ctx.columns),
        ...helpRow(`${s.cyan("/cost")}`, `tokens e custo em dinheiro do turno e da sessão (preços no config.json)`, ctx.columns),
        ...helpRow(`${s.cyan("/permissions")} [allow|ask|deny|remove <regra>]`, `regras de permissão (também: reset, bypass [on|off|save])`, ctx.columns),
        ...helpRow(`${s.cyan("/hooks")}`, `hooks efetivos por evento e origem`, ctx.columns),
        ...helpRow(`${s.cyan("/tasks")} [id | stop <id|all>]`, `tarefas em background e subagentes da sessão`, ctx.columns),
        ...helpRow(`${s.cyan("/new")}`, `inicia uma nova conversa`, ctx.columns),
        ...helpRow(`${s.cyan("/compact")}`, `resume o histórico antigo por LLM (ou compactação determinística)`, ctx.columns),
        ...helpRow(`${s.cyan("/undo")}`, `desfaz os arquivos e o histórico do último turno`, ctx.columns),
        ...helpRow(`${s.cyan("/diff")}`, `mostra o diff acumulado desta sessão`, ctx.columns),
        ...helpRow(`${s.cyan("/conversations")}`, `lista conversas salvas do projeto`, ctx.columns),
        ...helpRow(`${s.cyan("/resume")} <n|id>`, `reabre uma conversa salva`, ctx.columns),
        ...helpRow(`${s.cyan("/mcp")}`, `status dos servidores MCP e ferramentas`, ctx.columns),
        ...helpRow("", s.gray("também: /mcp <servidor>, /mcp reconnect|on|off <servidor>, /mcp resources|prompts [servidor]"), ctx.columns),
        ...helpRow(`${s.cyan("/skills")}`, `lista skills carregadas`, ctx.columns),
        ...helpRow(`${s.cyan("/doctor")} [--fix]`, `roda o diagnóstico do ambiente`, ctx.columns),
        ...helpRow(`${s.cyan("/logs")} [linhas]`, `mostra últimas linhas do log`, ctx.columns),
        ...helpRow(`${s.cyan("/mcp:<servidor>:<prompt>")} [args]`, `executa um prompt MCP (arg=valor)`, ctx.columns),
        ...helpRow(`${s.cyan("/clear")}`, `limpa a tela (${s.yellow("Ctrl+L")})`, ctx.columns),
        ...helpRow(`${s.cyan("/exit")}`, `encerra o siliconflower (${s.yellow("Ctrl+D")})`, ctx.columns),
      ];
      if (customCommands.length) {
        lines.push("", s.bold(s.blue("Comandos do usuário:")));
        for (const command of customCommands) {
          lines.push(`  ${s.cyan(`/${command.name}`)}${command.description ? ` — ${command.description}` : ""}`);
        }
      }
      lines.push(
        s.gray("Durante uma resposta: Esc ou Ctrl+C cancela o turno atual."),
        s.gray("No prompt: Tab/Enter aceita /comando; Tab aceita @arquivo; ↑/↓ escolhem na lista."),
        ""
      );
      write(lines.join("\n"));
      return "handled";
    }

    case "/model": {
      if (!arg) {
        const current = session.getState().model;
        const profiles = session.config.modelProfiles ?? {};
        write(`${s.gray("Modelo atual:")} ${s.bold(current)}\n`);
        if (profiles.main || profiles.subagent || profiles.compaction) {
          write(`${s.blue("Perfis:")}\n`);
          for (const role of ["main", "subagent", "compaction"] as const) {
            const model = session.modelFor(role);
            write(`  ${s.cyan(role.padEnd(11))} ${model}${profiles[role] ? s.gray(" (perfil)") : s.gray(" (herda o principal)")}\n`);
          }
        }
        write(`${s.gray("Modelos testados: ")}${CHAT_MODELS.join(", ")}\n`);
        write(s.gray("Use /model <id> para trocar o modelo principal."));
        write("\n");
        return "handled";
      }
      const notice = modelNotice(arg);
      if (!isChatModel(arg)) {
        write(s.red(`${notice}\n`));
        return "handled";
      }
      if (session.setModel(arg)) {
        write(s.green(`Modelo atual: ${session.getState().model}\n`));
        if (notice) write(s.yellow(`${notice}\n`));
      } else {
        write(s.red("Não foi possível trocar o modelo agora (turno em andamento ou id vazio).\n"));
      }
      return "handled";
    }

    case "/agent": {
      if (!arg) {
        const agents = await session.listAgents();
        const active = session.activeAgent();
        if (!agents.length) {
          write(s.gray("Nenhum agente customizado encontrado.\n"));
        } else {
          for (const agent of agents) {
            const mark = active?.name === agent.name ? s.green("*") : " ";
            const scope = agent.scope === "project" ? s.gray(" (projeto)") : s.gray(" (usuário)");
            write(`  ${mark} ${s.cyan(agent.name)}${scope}${agent.description ? ` — ${agent.description}` : ""}\n`);
          }
        }
        if (active) write(`${s.gray("Agente ativo:")} ${s.bold(active.name)} ${s.gray(`(${active.path})`)}\n`);
        else write(s.gray("Nenhum agente ativo (persona padrão).\n"));
        write(s.gray("Use /agent <nome> para ativar ou /agent off para voltar ao padrão. Arquivos: ~/.siliconflower/agents/<nome>.md ou .siliconflower/agents/<nome>.md.\n"));
        return "handled";
      }
      const res = await session.setAgent(arg);
      write(`${res.ok ? s.green(res.detail) : s.red(res.detail)}\n`);
      return "handled";
    }

    case "/permissions": {
      const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(arg);
      const sub = match ? match[1]!.toLowerCase() : "";
      const ruleRaw = (match?.[2] ?? "").trim();
      if (!sub) {
        const overview = session.permissionsOverview();
        write(`${s.bold(s.blue("Regras de permissão efetivas"))} ${s.gray("(precedência deny > allow > ask)")}\n`);
        if (overview.bypassPermissions) {
          write(
            `  ${s.bold(s.yellow("Modo bypass: ATIVO"))} ${s.gray("(permissões ignoradas; use /permissions bypass off para voltar ao normal)")}\n`
          );
        }
        if (!overview.rules.length) write(s.gray("  Nenhuma regra em permissions (config.json).\n"));
        for (const [decision, label] of [
          ["deny", "nunca rodam"],
          ["allow", "permitem"],
          ["ask", "perguntam"],
        ] as const) {
          const list = overview.rules.filter((r) => r.decision === decision);
          if (!list.length) continue;
          write(`  ${s.bold(decision)} ${s.gray(`(${label})`)}\n`);
          for (const r of list) {
            const origin = r.origin === "agent" ? `agente ${r.agentName ?? "ativo"}` : "config";
            write(`    ${s.cyan("•")} ${r.rule} ${s.gray(`— ${origin}`)}\n`);
          }
        }
        if (overview.agentName) write(`${s.gray("Agente ativo:")} ${s.bold(overview.agentName)}\n`);
        write(`${s.blue('Aprovações "Esta sessão":')} ${overview.sessionAllowed.length ? "" : s.gray("nenhuma")}\n`);
        for (const key of overview.sessionAllowed) write(`    ${s.cyan("•")} ${key}\n`);
        write(
          s.gray(
            "Sem regra que case: padrão inteligente — ferramentas destrutivas perguntam (delete_path, MCP com destructiveHint); as demais (inclusive MCP readOnlyHint) rodam.\n"
          )
        );
        write(
          s.gray(
            "Use /permissions allow|ask|deny <regra>, /permissions remove <regra>, /permissions reset ou /permissions bypass [on|off|save].\n"
          )
        );
        return "handled";
      }
      if (sub === "bypass") {
        const tokens = ruleRaw ? ruleRaw.toLowerCase().split(/\s+/) : [];
        const first = tokens[0] ?? "";
        const second = tokens[1] ?? "";
        if (!first) {
          const next = !session.getState().bypassPermissions;
          const res = await session.setBypassPermissions(next);
          write(`${res.ok ? (res.enabled ? s.yellow(res.detail) : s.green(res.detail)) : s.red(res.detail)}\n`);
          return "handled";
        }
        if (first === "on" || first === "true" || first === "1") {
          const res = await session.setBypassPermissions(true);
          write(`${res.ok ? s.yellow(res.detail) : s.red(res.detail)}\n`);
          return "handled";
        }
        if (first === "off" || first === "false" || first === "0") {
          const res = await session.setBypassPermissions(false);
          write(`${res.ok ? s.green(res.detail) : s.red(res.detail)}\n`);
          return "handled";
        }
        if (first === "save" || first === "always" || first === "persist") {
          const enabled = !(second === "off" || second === "false" || second === "0");
          if (second && !["on", "off", "true", "false", "1", "0"].includes(second)) {
            write(s.red("Uso: /permissions bypass [on|off|save [on|off]]\n"));
            return "handled";
          }
          const res = await session.setBypassPermissions(enabled, { persist: true });
          write(`${res.ok ? (res.enabled ? s.yellow(res.detail) : s.green(res.detail)) : s.red(res.detail)}\n`);
          return "handled";
        }
        write(s.red("Uso: /permissions bypass [on|off|save [on|off]]\n"));
        return "handled";
      }
      if (sub === "allow" || sub === "ask" || sub === "deny") {
        if (!ruleRaw) {
          write(s.red(`Informe a regra: /permissions ${sub} <regra>.\n`));
          return "handled";
        }
        const res = await session.setPermissionRule(sub, ruleRaw);
        write(`${res.ok ? s.green(res.detail) : s.red(res.detail)}\n`);
        return "handled";
      }
      if (sub === "remove" || sub === "rm" || sub === "del") {
        if (!ruleRaw) {
          write(s.red("Informe a regra: /permissions remove <regra>.\n"));
          return "handled";
        }
        const res = await session.removePermissionRule(ruleRaw);
        write(`${res.ok ? s.green(res.detail) : s.red(res.detail)}\n`);
        return "handled";
      }
      if (sub === "reset") {
        const removed = session.resetSessionPermissions();
        write(
          s.green(
            removed
              ? `${removed} aprovação(ões) "Esta sessão" removida(s).`
              : 'Nenhuma aprovação "Esta sessão" para limpar.'
          ) + "\n"
        );
        return "handled";
      }
      write(s.red("Uso: /permissions [allow|ask|deny <regra> | remove <regra> | reset | bypass [on|off|save]]\n"));
      return "handled";
    }

    case "/hooks": {
      const overview = await hooksOverview(session.config.hooks, session.cwd);
      const events: HookEvent[] = [
        "preTool",
        "postTool",
        "onEdit",
        "onCommand",
        "onSessionStart",
        "onSessionEnd",
        "onPromptSubmit",
        "onCompact",
        "onTurnEnd",
      ];
      const byEvent = new Map(overview.entries.map((entry) => [entry.event, entry]));
      write(`${s.bold(s.blue("Hooks efetivos:"))}\n`);
      for (const event of events) {
        const entry = byEvent.get(event);
        if (!entry) {
          write(`  ${s.gray("○")} ${event.padEnd(14)} ${s.gray("nenhum")}\n`);
          continue;
        }
        const origin = entry.origin === "config" ? "config.json" : entry.originPath ?? "hooks.json";
        const canBlock = entry.blocking ? s.yellow(" [pode bloquear]") : "";
        write(`  ${s.green("✓")} ${event.padEnd(14)} ${s.gray(entry.command)} ${s.gray(`— ${origin}`)}${canBlock}\n`);
      }
      if (overview.ignoredRepoFile) {
        write(
          s.yellow(
            `Aviso: ${overview.ignoredRepoFile} fica dentro do repositório e nunca roda; para manter, mova para ${overview.workspaceFile}.\n`
          )
        );
      }
      write(s.gray("Origens: config.json (prioridade) > hooks.json do workspace/global. preTool, onCommand e onPromptSubmit podem bloquear.\n"));
      return "handled";
    }

    case "/tasks": {
      const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(arg);
      const first = match ? match[1]! : "";
      const second = (match?.[2] ?? "").trim();
      const rows = taskRows(session);

      if (!first) {
        if (!rows.length) {
          write(s.gray("Nenhuma tarefa em background nem sessão de subagente nesta sessão.\n"));
          return "handled";
        }
        const now = Date.now();
        write(`${s.bold(s.blue("Tarefas e subagentes da sessão:"))}\n`);
        for (const row of rows) {
          const mark =
            row.status === "running"
              ? s.yellow("▶")
              : row.status === "failed"
                ? s.red("✗")
                : row.status === "completed"
                  ? s.green("✓")
                  : s.gray("○");
          write(
            `  ${mark} ${s.cyan(row.id)} ${s.gray(`${row.type} · ${taskStatusLabel(row.status)} · ${taskElapsed(row, now)}`)} — ${oneLine(row.description, 100)}\n`
          );
        }
        write(s.gray("Use /tasks <id> para detalhes ou /tasks stop <id|all> para encerrar.\n"));
        return "handled";
      }

      if (first.toLowerCase() === "stop") {
        if (!second) {
          write(s.red("Informe o que parar: /tasks stop <id|all>.\n"));
          return "handled";
        }
        if (second.toLowerCase() === "all") {
          const running = rows.filter((row) => row.status === "running").length;
          await session.context.backgroundTasks.killAll();
          write(s.green(running ? `${running} tarefa(s) em background encerrada(s).` : "Nenhuma tarefa em background rodando.") + "\n");
          return "handled";
        }
        const target = rows.find((row) => row.id === second);
        if (!target) {
          write(s.red(`Tarefa "${second}" não encontrada. Use /tasks para listar.\n`));
          return "handled";
        }
        if (!session.context.backgroundTasks.get(second)) {
          write(s.yellow(`A sessão de subagente "${second}" não é uma tarefa em background; não há processo para encerrar.\n`));
          return "handled";
        }
        const res = session.context.backgroundTasks.kill(second);
        write(`${res.success ? s.green(res.message) : s.yellow(res.message)}\n`);
        return "handled";
      }

      const row = rows.find((item) => item.id === first);
      if (!row) {
        write(s.red(`Tarefa "${first}" não encontrada. Use /tasks para listar.\n`));
        return "handled";
      }
      write(`${s.bold(row.id)} ${s.gray(`(${row.type} · ${taskStatusLabel(row.status)} · ${taskElapsed(row, Date.now())})`)}\n`);
      if (row.role) write(`  ${s.blue("papel:")} ${row.role}\n`);
      write(`  ${s.blue("descrição:")} ${row.description}\n`);
      if (row.command) write(`  ${s.blue("comando:")} ${row.command}\n`);
      if (row.cwd) write(`  ${s.blue("cwd:")} ${row.cwd}\n`);
      if (row.completedAt) write(`  ${s.blue("terminou:")} ${row.completedAt}\n`);
      if (row.result) {
        const lines = taskOutputTail(row.result);
        write(`  ${s.blue("últimas linhas de saída disponíveis:")}\n`);
        for (const line of lines) write(`    ${s.gray(line)}\n`);
      } else {
        write(`  ${s.gray("sem saída disponível ainda")}\n`);
      }
      return "handled";
    }

    case "/cost": {
      const report = session.costSummary();
      const line = (label: string, entry: ReturnType<AgentSession["costSummary"]>["turn"]): string[] => {
        const out = [
          `  ${s.blue(label.padEnd(8))} ${formatTokenCount(entry.tokens)} tokens ${s.gray(`(entrada ${formatTokenCount(entry.input)}, cache ${formatTokenCount(entry.cached)}, saída ${formatTokenCount(entry.output)})`)}`,
        ];
        if (entry.money) {
          out.push(
            `  ${s.gray("        ")} ${formatMoney(entry.money.total, entry.money.currency)} ${s.gray(
              `(entrada ${formatMoney(entry.money.input + entry.money.cacheHit, entry.money.currency)}, cache ${formatMoney(entry.money.cacheHit, entry.money.currency)}, saída ${formatMoney(entry.money.output, entry.money.currency)})`
            )}`
          );
        }
        return out;
      };
      write(`${s.gray("Modelo:")} ${s.bold(report.model)}${report.price ? s.gray(` (preço: ${report.price.key})`) : ""}\n`);
      write(s.bold(s.blue("Custo do turno:")) + "\n");
      for (const row of line("total", report.turn)) write(`${row}\n`);
      write(s.bold(s.blue("Custo da sessão:")) + "\n");
      for (const row of line("total", report.session)) write(`${row}\n`);
      if (!report.price) {
        write(
          s.gray(
            `Sem preço configurado para "${report.model}". Adicione "prices" no config.json (preço em moeda por 1 milhão de tokens), ex.: "${report.model}": { "input": 0.27, "output": 1.1, "cacheHit": 0.07, "currency": "USD" }.\n`
          )
        );
      } else if (!report.turn.money && !report.session.money) {
        write(s.gray("Nenhum uso registrado ainda nesta sessão.\n"));
      }
      return "handled";
    }

    case "/commands": {
      const custom = await loadCommands(session.cwd, { reserved: SLASH_COMMANDS.map((c) => c.name) });
      if (!custom.length) {
        write(s.gray("Nenhum comando / customizado carregado (~/.siliconflower/commands/*.md ou .siliconflower/commands/*.md).\n"));
        return "handled";
      }
      write(`${s.bold(s.blue("Comandos / customizados:"))}\n`);
      for (const command of custom) {
        const scope = command.scope === "project" ? s.gray(" (projeto)") : s.gray(" (usuário)");
        write(`  ${s.cyan(`/${command.name}`)}${scope}${command.description ? ` — ${command.description}` : ""}\n`);
      }
      write(s.gray("Use /<nome> [argumentos]; $ARGUMENTS no corpo do arquivo recebe o texto digitado.\n"));
      return "handled";
    }

    case "/mode": {
      if (!arg) {
        session.cycleMode();
      } else {
        const mode = parseMode(arg);
        if (!mode) {
          write(s.red(`Modo inválido: "${arg}". Use: ${MODES.join(", ")}.\n`));
          return "handled";
        }
        session.setMode(mode);
      }
      write(s.gray(`Modo atual: ${session.getState().mode}\n`));
      return "handled";
    }

    case "/reasoning": {
      const activeModel = session.getState().model;
      const available = reasoningOptions(activeModel);
      if (!arg) {
        session.cycleReasoning();
      } else {
        const level = parseReasoning(arg);
        if (!level || !available.includes(level)) {
          write(s.red(`Nível inválido: "${arg}". Disponíveis: ${available.join(", ")}.\n`));
          return "handled";
        }
        session.setReasoning(level);
      }
      const cur = session.getState().reasoning;
      write(s.gray(`Raciocínio atual: ${reasoningLabel(cur, activeModel)} (${cur})\n`));
      return "handled";
    }

    case "/new":
      session.newConversation();
      write(s.gray("Nova conversa iniciada.\n"));
      return "handled";

    case "/compact": {
      const res = await session.compact();
      if (!res.compacted) {
        write(s.gray(`${res.detail ?? "Nada para compactar."}\n`));
        return "handled";
      }
      const method = res.method === "semantic" ? "resumo semântico por LLM" : "compactação determinística";
      write(
        s.green(
          `Histórico compactado (${method}): ${res.messagesBefore} → ${res.messagesAfter} mensagens, ` +
            `${formatTokenCount(res.tokensBefore)} → ${formatTokenCount(res.tokensAfter)} tokens.\n`
        )
      );
      if (res.detail) write(s.gray(`${res.detail}\n`));
      return "handled";
    }

    case "/undo": {
      const res = await session.undoLastTurn();
      if (!res.ok) write(s.yellow(`${res.detail}\n`));
      else write(s.green(`Último turno desfeito. ${res.detail}\n`));
      return "handled";
    }

    case "/diff": {
      const res = await session.diffSession();
      if (!res.ok) {
        write(s.yellow(`${res.detail ?? "Não foi possível calcular o diff."}\n`));
      } else if (!res.diff?.trim()) {
        write(s.gray("Sem alterações acumuladas nesta sessão.\n"));
      } else if (ctx.showDiff) {
        ctx.showDiff(res.diff);
      } else {
        write(`${formatUnifiedDiff(res.diff, s, "")}\n`);
      }
      return "handled";
    }

    case "/conversations":
    case "/list": {
      await session.loadConversations();
      const list = session.getState().conversations;
      if (!list.length) {
        write(s.gray("Nenhuma conversa salva neste projeto.\n"));
        return "handled";
      }
      const current = session.getState().conversationId;
      const lines = list.slice(0, 15).map((c, idx) => {
        const mark = c.id === current ? s.green("*") : " ";
        return `${mark} ${s.yellow(String(idx + 1).padStart(2))}. ${c.title} ${s.gray(`(${c.id} · ${c.messageCount} msgs)`)}`;
      });
      write(`${lines.join("\n")}\n${s.gray("Use /resume <número ou id> para reabrir.")}\n`);
      return "handled";
    }

    case "/resume": {
      if (!arg) {
        write(s.red("Informe o número ou id da conversa. Veja a lista com /conversations.\n"));
        return "handled";
      }
      await session.loadConversations();
      const list = session.getState().conversations;
      const num = Number(arg);
      const target =
        Number.isInteger(num) && num >= 1 && num <= list.length
          ? list[num - 1]!.id
          : arg;
      const ok = await session.resumeConversation(target);
      if (ok) {
        const msgs = session.getState().messages;
        write(s.green(`Conversa reaberta (${target}, ${msgs.length} mensagens).\n`));
        for (const m of ctx.showsConversation ? [] : msgs.slice(-4)) {
          const who = m.role === "user" ? s.bold(s.cyan("voce>")) : s.bold(s.green("ia>"));
          const preview = m.content.length > 240 ? `${m.content.slice(0, 240)}…` : m.content;
          write(`${who} ${s.gray(preview.replace(/\n+/g, " "))}\n`);
        }
      } else {
        write(s.red(`Não consegui abrir a conversa "${arg}".\n`));
      }
      return "handled";
    }

    case "/mcp": {
      const parts = arg ? arg.split(/\s+/) : [];
      const subRaw = parts[0] ?? "";
      const sub = subRaw.toLowerCase();
      const target = parts.slice(1).join(" ").trim();

      if (!sub) {
        const statuses = session.mcpStatus();
        if (statuses === null) {
          write(s.gray("MCP ainda conectando...\n"));
          return "handled";
        }
        if (!statuses.length) {
          write(s.gray("Nenhum servidor MCP configurado (config.json ou .mcp.json do projeto).\n"));
          return "handled";
        }
        for (const st of statuses) {
          const extra = `${st.resources ? ` · ${st.resources} recurso(s)` : ""}${st.prompts ? ` · ${st.prompts} prompt(s)` : ""}`;
          if (st.disabled) {
            write(`  ${s.gray("○")} ${st.server}: ${s.gray("desativado (enabled: false)")}\n`);
          } else if (st.error) {
            write(`  ${s.red("✗")} ${st.server}: ${s.red(st.error)}\n`);
          } else {
            write(`  ${s.green("✓")} ${st.server}: ${s.yellow(String(st.tools))} ferramenta(s)${extra}\n`);
          }
        }
        write(s.gray("Use /mcp <servidor> (detalhes e stderr), /mcp reconnect|off|on <servidor>, /mcp resources|prompts [servidor].\n"));
        write(s.gray("Prompts MCP: /mcp:<servidor>:<prompt> [arg=valor ...]\n"));
        return "handled";
      }

      if (sub === "reconnect" || sub === "restart") {
        if (!target) {
          write(s.red("Informe o servidor: /mcp reconnect <servidor>.\n"));
          return "handled";
        }
        try {
          await session.mcpReconnect(target);
          write(s.green(`Servidor MCP "${target}" reconectado.\n`));
        } catch (e) {
          write(s.red(`Falha ao reconectar "${target}": ${e instanceof Error ? e.message : String(e)}\n`));
        }
        return "handled";
      }

      if (sub === "on" || sub === "off" || sub === "enable" || sub === "disable") {
        if (!target) {
          write(s.red(`Informe o servidor: /mcp ${sub} <servidor>.\n`));
          return "handled";
        }
        const enable = sub === "on" || sub === "enable";
        try {
          await session.mcpSetEnabled(target, enable);
          write(s.green(`Servidor MCP "${target}" ${enable ? "ativado" : "desativado"}.\n`));
        } catch (e) {
          write(s.red(`Falha ao ${enable ? "ativar" : "desativar"} "${target}": ${e instanceof Error ? e.message : String(e)}\n`));
        }
        return "handled";
      }

      if (sub === "resources") {
        const resources = session.mcpResources(target || undefined);
        if (!resources.length) {
          write(s.gray(target ? `Nenhum recurso MCP disponível em "${target}".\n` : "Nenhum recurso MCP disponível.\n"));
          return "handled";
        }
        for (const r of resources) {
          write(`  ${s.cyan("•")} ${r.uri} ${s.gray(`[${r.server}]`)}${r.name ? ` — ${r.name}` : ""}${r.mimeType ? s.gray(` (${r.mimeType})`) : ""}\n`);
        }
        return "handled";
      }

      if (sub === "prompts") {
        const prompts = session.mcpPrompts(target || undefined);
        if (!prompts.length) {
          write(s.gray(target ? `Nenhum prompt MCP disponível em "${target}".\n` : "Nenhum prompt MCP disponível.\n"));
          return "handled";
        }
        for (const p of prompts) {
          const args = p.arguments?.map((a) => `${a.name}${a.required ? "" : "?"}`).join(", ") ?? "";
          write(`  ${s.cyan("•")} ${s.cyan(`/mcp:${p.server}:${p.name}`)}${args ? s.yellow(` ${args}`) : ""}${p.description ? s.gray(` — ${p.description}`) : ""}\n`);
        }
        return "handled";
      }

      // Anything else is a server name: details, tools and stderr tail.
      const server = arg.trim();
      const details = session.mcpServerDetails(server);
      if (!details) {
        write(s.gray(`Servidor MCP "${server}" não encontrado. Use /mcp para listar os servidores.\n`));
        return "handled";
      }
      const mark = details.disabled ? s.gray("○") : details.error ? s.red("✗") : s.green("✓");
      write(`${mark} ${s.bold(details.server)}${details.disabled ? s.gray(" — desativado") : ""}${details.error ? ` — ${s.red(details.error)}` : ""}\n`);
      if (details.tools.length) {
        write(`${s.blue("Ferramentas:")}\n`);
        for (const t of details.tools) {
          const desc = (t.description ?? "").replace(/\s+/g, " ").trim();
          const short = desc.length > 110 ? `${desc.slice(0, 109)}…` : desc;
          write(`  ${s.cyan("•")} ${t.originalName ?? t.name}${t.annotations?.readOnlyHint ? s.gray(" [leitura]") : ""}${short ? s.gray(` — ${short}`) : ""}\n`);
        }
      } else {
        write(s.gray("Ferramentas: nenhuma\n"));
      }
      if (details.resources.length) {
        write(`${s.blue("Recursos:")} ${details.resources.map((r) => r.uri).join(", ")}\n`);
      }
      if (details.prompts.length) {
        write(`${s.blue("Prompts:")} ${details.prompts.map((p) => `/mcp:${details.server}:${p.name}`).join(", ")}\n`);
      }
      if (details.stderr.length) {
        write(`${s.blue(`stderr de ${server}:`)}\n${details.stderr.map((l) => `  ${s.gray(l)}`).join("\n")}\n`);
      } else {
        write(s.gray(`Nenhum log stderr registrado para o servidor MCP "${server}".\n`));
      }
      if (details.logs.length) {
        write(`${s.blue(`logs de ${server} (notifications/message):`)}\n${details.logs.map((l) => `  ${s.gray(l)}`).join("\n")}\n`);
      }
      return "handled";
    }

    case "/skills": {
      const skills = await loadSkills();
      if (!skills.length) {
        write(s.gray("Nenhuma skill carregada.\n"));
        return "handled";
      }
      for (const sk of skills) {
        const label = sk.description ?? sk.title;
        write(`  ${s.cyan("•")} ${s.bold(sk.name)}${label ? ` ${s.gray(`— ${label}`)}` : ""}\n`);
      }
      return "handled";
    }

    case "/doctor": {
      const fix = rest.includes("--fix");
      const doctor = ctx.doctor ?? runDoctor;
      const report = await doctor({
        fix,
        cwd: process.cwd(),
        overrides: {
          baseURL: session.config.baseURL,
          apiKey: session.config.apiKey,
          model: session.getState().model,
        },
        mcp: session.mcpStatus() ?? "connecting",
      });
      write(`${formatDoctorReport(report)}\n`);
      return "handled";
    }

    case "/logs": {
      const n = arg && /^\d+$/.test(arg) ? Math.min(200, Math.max(1, Number(arg))) : 30;
      const logs = await tailLogs({ lines: n });
      write(`${logs}\n`);
      return "handled";
    }

    default: {
      // Custom commands (~/.siliconflower/commands and .siliconflower/commands): a prompt shortcut.
      const custom = await loadCommands(session.cwd, { reserved: SLASH_COMMANDS.map((c) => c.name) });
      const found = custom.find((command) => `/${command.name}` === cmd);
      if (found) return { type: "send", text: expandCommand(found, arg), label: `/${found.name}` };
      write(s.red(`Comando desconhecido: ${cmd}. Use /help para ver os comandos.\n`));
      return "handled";
    }
  }
}
