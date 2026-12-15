import { formatDoctorReport, runDoctor } from "../doctor.js";
import { tailLogs } from "../logger.js";
import { MODES, type Mode } from "../modes.js";
import { reasoningLabel, reasoningOptions } from "../reasoning.js";
import type { AgentSession } from "../session.js";
import { loadSkills } from "../skills.js";
import { REASONING_LEVELS, type ReasoningLevel } from "../types.js";
import { createStyler, type Styler } from "./ansi.js";

export interface SlashCommandContext {
  session: AgentSession;
  write: (text: string) => void;
  clearScreen: () => void;
  styler?: Styler;
  doctor?: typeof runDoctor;
}

export type SlashResult = "handled" | "exit" | "not_command";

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

export async function handleSlashCommand(raw: string, ctx: SlashCommandContext): Promise<SlashResult> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return "not_command";

  const s = ctx.styler ?? createStyler();
  const [cmdRaw, ...rest] = trimmed.split(/\s+/);
  const cmd = cmdRaw!.toLowerCase();
  const arg = rest.join(" ").trim();
  const { session, write } = ctx;

  switch (cmd) {
    case "/exit":
    case "/quit":
    case "/q":
      return "exit";

    case "/clear":
      ctx.clearScreen();
      return "handled";

    case "/help":
    case "/h":
      write(
        [
          s.bold(s.blue("Comandos disponíveis:")),
          `  ${s.cyan("/mode")} [prog|sistema|plano]   alterna o modo (atalho: ${s.yellow("Shift+Tab")})`,
          `  ${s.cyan("/reasoning")} [nível]            alterna o raciocínio (atalho: ${s.yellow("Ctrl+T")})`,
          `  ${s.cyan("/new")}                          inicia uma nova conversa`,
          `  ${s.cyan("/conversations")}                lista conversas salvas do projeto`,
          `  ${s.cyan("/resume")} <n|id>                reabre uma conversa salva`,
          `  ${s.cyan("/mcp")}                          mostra status dos servidores MCP`,
          `  ${s.cyan("/skills")}                       lista skills carregadas`,
          `  ${s.cyan("/doctor")} [--fix]               roda o diagnóstico do ambiente`,
          `  ${s.cyan("/logs")} [linhas]                mostra últimas linhas do log`,
          `  ${s.cyan("/clear")}                        limpa a tela (${s.yellow("Ctrl+L")})`,
          `  ${s.cyan("/exit")}                         encerra o siliconflower (${s.yellow("Ctrl+D")})`,
          s.gray("Durante uma resposta: Esc ou Ctrl+C cancela o turno atual."),
          "",
        ].join("\n")
      );
      return "handled";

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
      const available = reasoningOptions(session.config.baseURL);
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
      write(s.gray(`Raciocínio atual: ${reasoningLabel(cur, session.config.baseURL)} (${cur})\n`));
      return "handled";
    }

    case "/new":
      session.newConversation();
      write(s.gray("Nova conversa iniciada.\n"));
      return "handled";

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
        for (const m of msgs.slice(-4)) {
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
      if (arg) {
        const logs = session.mcpLogs(arg);
        if (!logs.length) {
          write(s.gray(`Nenhum log stderr registrado para o servidor MCP "${arg}".\n`));
        } else {
          write(`${s.bold(s.blue(`stderr de ${arg}:`))}\n${logs.map((l) => `  ${s.gray(l)}`).join("\n")}\n`);
        }
        return "handled";
      }
      const statuses = session.mcpStatus();
      if (statuses === null) {
        write(s.gray("MCP ainda conectando...\n"));
        return "handled";
      }
      if (!statuses.length) {
        write(s.gray("Nenhum servidor MCP configurado em ~/.siliconflower/config.json.\n"));
        return "handled";
      }
      for (const st of statuses) {
        if (st.disabled) {
          write(`  ${s.gray("○")} ${st.server}: ${s.gray("desativado (enabled: false)")}\n`);
        } else if (st.error) {
          write(`  ${s.red("✗")} ${st.server}: ${s.red(st.error)}\n`);
        } else {
          write(`  ${s.green("✓")} ${st.server}: ${s.yellow(String(st.tools))} ferramenta(s)\n`);
        }
      }
      write(s.gray("Use /mcp <servidor> para ver o stderr capturado.\n"));
      return "handled";
    }

    case "/skills": {
      const skills = await loadSkills();
      if (!skills.length) {
        write(s.gray("Nenhuma skill carregada.\n"));
        return "handled";
      }
      for (const sk of skills) {
        write(`  ${s.cyan("•")} ${s.bold(sk.name)}${sk.title ? ` ${s.gray(`— ${sk.title}`)}` : ""}\n`);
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

    default:
      write(s.red(`Comando desconhecido: ${cmd}. Use /help para ver os comandos.\n`));
      return "handled";
  }
}
