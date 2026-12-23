import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { renderLogo } from "../ascii.js";
import { getWorkspaceDataDir } from "../fs-util.js";
import { log } from "../logger.js";
import { terminationSignals } from "../platform.js";
import { ConversationStore } from "../services/conversations.js";
import { AgentSession, type SessionOverrides, type SessionQuestion } from "../session.js";
import type { AppConfig } from "../types.js";
import {
  clipCells,
  createStyler,
  divider,
  extractDiffFromToolResult,
  formatStatusBar,
  formatUnifiedDiff,
  graphemes,
  stripControls,
  type Styler,
} from "./ansi.js";
import { handleSlashCommand, SLASH_COMMANDS } from "./commands.js";
import { loadCommands } from "../commands.js";
import { StreamingMarkdownRenderer } from "./markdown.js";
import { readPrompt, visualRowCount } from "./prompt.js";
import { getCompletion, getMcpPromptCompletion } from "../services/completion.js";
import { listWorkspaceFiles } from "../services/file-list.js";
import type { ProjectMcpProposal } from "../mcp-project.js";
import { passiveUpdateNotice } from "../update.js";

export interface StartCliOptions {
  continueLatest?: boolean;
  resumeId?: string;
}

const TOOL_ARGS_PREVIEW_CHARS = 120;
const THINKING_PREVIEW_CHARS = 180;

/** Terminal width for the header, with the same fallback as the prompt/resize code (0/NaN/undefined → 80). */
export function headerColumns(columns: number | undefined): number {
  return Math.max(1, columns || 80);
}

/**
 * Banner lines (logo + divider) at a normalized terminal width. A transient `columns=0` or a
 * missing width must not fall back to the compact logo or a 1-column divider while the resize
 * accounting uses the `cols()` fallback.
 */
export function renderBannerLines(columns: number | undefined, styler: Styler): string[] {
  const width = headerColumns(columns);
  const logo = renderLogo(width);
  const artLines = logo.art.split("\n").map((line) => styler.bold(styler.brightMagenta(line)));
  return [...artLines, divider(width, styler)];
}

function oneLine(text: string, max: number): string {
  return clipCells(stripControls(text.replace(/\r/g, "\n")).replace(/\s+/g, " ").trim(), max);
}

async function confirmProjectMcp(proposal: ProjectMcpProposal, styler = createStyler()): Promise<boolean> {
  if (process.stdout.isTTY) process.stdout.write("\x1b[2K\r");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write("\n");
    process.stdout.write(`${styler.bold(styler.yellow("?"))} O projeto tem um ${styler.cyan(".mcp.json")} ainda não aprovado:\n`);
    process.stdout.write(`${styler.gray(proposal.path)}\n`);
    for (const server of proposal.servers) {
      process.stdout.write(`  ${styler.cyan("•")} ${styler.bold(server.name)} — ${server.summary}\n`);
    }
    process.stdout.write(styler.gray("Esses servidores terão acesso ao sistema e à rede como você. O hash do arquivo fica salvo neste workspace; se ele mudar, a pergunta volta.\n"));
    const answer = (await rl.question(`${styler.magenta(">")} Confiar e conectar? [s/N] `)).trim();
    return /^s(i[m]?)?$/i.test(answer);
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

async function askInlineQuestion(question: SessionQuestion, styler = createStyler()): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const abort = new AbortController();
  rl.on("SIGINT", () => abort.abort());
  try {
    process.stdout.write(`\n${styler.bold(styler.yellow("?"))} ${stripControls(question.question)}\n`);
    question.options?.forEach((option, i) => {
      const shortcut = question.shortcuts?.find((s) => s.value === option);
      const label = shortcut ? `[${shortcut.key}]${option.slice(1)}` : `${i + 1}. ${option}`;
      process.stdout.write(`  ${styler.cyan(stripControls(label))}\n`);
    });
    for (;;) {
      const raw = (await rl.question(`${styler.magenta(">")} `, { signal: abort.signal })).trim();
      if (!raw) continue;
      const shortcut = question.shortcuts?.find((s) => s.key.toLowerCase() === raw.toLowerCase());
      return shortcut ? shortcut.value : raw;
    }
  } finally {
    rl.close();
  }
}

/**
 * Starts the interactive terminal CLI (pure ANSI, continuous scrollback).
 */
export async function startCli(
  config: AppConfig,
  overrides: SessionOverrides = {},
  options: StartCliOptions = {}
): Promise<void> {
  const out = process.stdout;
  const s = createStyler(Boolean(out.isTTY));
  const store = new ConversationStore(join(getWorkspaceDataDir(process.cwd()), "sessions"));
  const session = new AgentSession(config, overrides, {
    store,
    interactive: true,
    confirmProjectMcp: (proposal) => confirmProjectMcp(proposal, s),
  });
  const history: string[] = [];

  // The banner (logo + divider) and startup notices sit above the idle prompt. While no
  // conversation output exists, a resize erases and redraws them at the new width instead of
  // letting the terminal reflow the wide ASCII art into broken, wrapped fragments.
  let headerActive = true;
  let headerExtraLines: string[] = [];
  let renderedHeaderLines: string[] = [];

  const renderBanner = (): string[] => renderBannerLines(out.columns, s);

  const drawHeader = () => {
    const lines = [...renderBanner(), ...headerExtraLines];
    renderedHeaderLines = lines;
    out.write(`${lines.join("\n")}\n`);
  };

  const writeHeaderLine = (text: string) => {
    out.write(`${text}\n`);
    if (headerActive) {
      const lines = text.split("\n");
      headerExtraLines.push(...lines);
      renderedHeaderLines.push(...lines);
    }
  };

  const redrawHeaderOnResize = (columns: number) => {
    if (!headerActive || renderedHeaderLines.length === 0) return;
    const width = headerColumns(columns);
    const rows = renderedHeaderLines.reduce((total, line) => total + visualRowCount(line, width), 0);
    if (rows > 0) out.write(`\x1b[${rows}A`);
    out.write("\r\x1b[J");
    drawHeader();
  };

  const clearScreen = () => {
    out.write("\x1b[2J\x1b[H");
    headerActive = true;
    headerExtraLines = [];
    drawHeader();
  };

  drawHeader();

  // Passive update check: runs while the session starts and never delays the prompt for long.
  const updateAbort = new AbortController();
  const pendingNotice = passiveUpdateNotice({ signal: updateAbort.signal }).catch(() => undefined);

  if (options.resumeId) {
    await session.loadConversations();
    if (!(await session.resumeConversation(options.resumeId))) {
      writeHeaderLine(s.red(`Conversa "${options.resumeId}" não encontrada neste projeto.`));
    } else {
      writeHeaderLine(s.gray(`Conversa ${options.resumeId} retomada.`));
    }
  } else if (options.continueLatest) {
    await session.loadConversations({ resumeLatest: true });
    const id = session.getState().conversationId;
    if (id) writeHeaderLine(s.gray(`Conversa recente retomada (${id}).`));
  } else {
    await session.loadConversations();
  }

  out.write(s.gray("Conectando ferramentas e MCP...\r"));
  await session.start();
  out.write("\x1b[2K\r");

  // Repository file index for `@arquivo` autocomplete (respects .gitignore; refreshed after turns).
  let repoFiles: string[] = [];
  const refreshFiles = () => {
    void listWorkspaceFiles(process.cwd())
      .then((files) => {
        repoFiles = files;
      })
      .catch(() => {});
  };
  refreshFiles();

  // Custom slash commands (`~/.siliconflower/commands` and `.siliconflower/commands`) in the
  // autocomplete alongside the fixed ones.
  let userCommands: { name: string; hint?: string }[] = [];
  const refreshCommands = () => {
    void loadCommands(process.cwd(), { reserved: SLASH_COMMANDS.map((c) => c.name) })
      .then((list) => {
        userCommands = list.map((command) => ({
          name: `/${command.name}`,
          hint: command.description ?? "comando do usuário",
        }));
      })
      .catch(() => {});
  };
  refreshCommands();

  const startError = session.getState().error;
  if (startError) {
    writeHeaderLine(s.yellow(`Aviso: ${startError}`));
  }

  const notice = await promiseWithin(pendingNotice, 250);
  if (notice) writeHeaderLine(s.yellow(notice));

  // Text typed and not submitted: survives wakeups, Ctrl+L and the end of a turn.
  let draft = "";
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    updateAbort.abort();
    await Promise.race([
      Promise.allSettled([session.close(), session.killAllBackgroundTasks()]),
      new Promise((done) => setTimeout(done, 5_000)),
    ]);
  };

  const onTerminate = () => {
    session.cancel();
    void shutdown().finally(() => process.exit(0));
  };
  for (const signal of terminationSignals()) process.once(signal, onTerminate);
  // Outside the prompt (a slow `/` command) the terminal sends the signal, and its default action
  // would leave the background commands running.
  process.on("SIGINT", () => {
    if (session.getState().streaming) session.cancel();
    else onTerminate();
  });

  try {
    for (;;) {
      const ev = await readPrompt({
        history,
        initialText: draft,
        styler: s,
        getStatusBar: () => formatStatusBar(session.getState(), s),
        redrawHeader: redrawHeaderOnResize,
        onCycleMode: () => session.cycleMode(),
        onCycleReasoning: () => session.cycleReasoning(),
        subscribeWakeup: (emit) => session.onWakeup(emit),
        getSuggestions: (text, cursor) => {
          const completion = getCompletion(text, cursor, { commands: [...SLASH_COMMANDS, ...userCommands], files: repoFiles });
          if (completion) return completion;
          return getMcpPromptCompletion(text, cursor, session.mcpPrompts());
        },
      });

      draft = ev.type === "clear" || ev.type === "wakeup" ? (ev.draft ?? "") : "";
      if (ev.type === "eof") break;
      if (ev.type === "clear") {
        clearScreen();
        continue;
      }
      if (ev.type === "wakeup") {
        headerActive = false;
        out.write(`${s.bold(s.magenta("🔔"))} ${s.gray(oneLine(ev.text, 240))}\n`);
        draft = await runInteractiveTurn(session, ev.text, s, draft);
        out.write("\n");
        refreshFiles();
        refreshCommands();
        continue;
      }

      const raw = ev.text.trim();
      if (!raw) continue;
      headerActive = false;
      if (history[history.length - 1] !== raw) history.push(raw);

      const slash = await handleSlashCommand(raw, {
        session,
        write: (t) => void out.write(t),
        clearScreen,
        columns: out.columns,
        styler: s,
      });
      if (slash === "exit") break;
      if (slash === "handled") continue;
      if (typeof slash === "object" && slash.type === "send") {
        const preview = oneLine(slash.text, 400);
        out.write(`${s.bold(s.cyan("voce>"))} ${s.gray(`[${slash.label}]`)} ${s.gray(preview)}\n\n`);
        draft = await runInteractiveTurn(session, slash.text, s);
        out.write("\n");
        refreshFiles();
        refreshCommands();
        continue;
      }

      out.write(`${s.bold(s.cyan("voce>"))}\n${raw}\n\n`);
      draft = await runInteractiveTurn(session, raw, s);
      out.write("\n");
      refreshFiles();
      refreshCommands();
    }
  } finally {
    for (const signal of terminationSignals()) process.off(signal, onTerminate);
    await shutdown();
    await log("info", "=== siliconflower CLI encerrado ===");
  }
}

/** Waits at most `ms` for `promise`; what arrives later is dropped (it still settles on its own). */
function promiseWithin<T>(promise: Promise<T | undefined>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), ms);
    promise.then(finish, () => finish(undefined));
  });
}

/**
 * Rewritable area at the bottom of a running turn: the paragraph still being streamed, the live
 * command tail/progress and the text the user is typing. Everything else goes through `print`,
 * which erases the area, writes above it and draws it again, so nothing gets mixed up.
 */
export class LiveRegion {
  /** Styled text of the line that is still being streamed. */
  partial = "";
  /** Live command tail or tool progress. */
  tail: string[] = [];
  /** Text typed by the user and not submitted yet. */
  typed = "";
  private drawn: string[] = [];
  private suspended = false;
  private readonly enabled: boolean;

  constructor(
    private readonly out: NodeJS.WriteStream,
    private readonly styler: Styler
  ) {
    this.enabled = Boolean(out.isTTY);
  }

  /** Writes permanent output (complete lines) above the area. */
  print(text: string): void {
    this.out.write(this.erase() + text + this.draw());
  }

  /** Redraws the area after its contents change. */
  update(): void {
    const sequence = this.erase() + this.draw();
    if (sequence) this.out.write(sequence);
  }

  /** Hides the area while something else (an inline question) owns the terminal. */
  suspend(): void {
    this.suspended = true;
    this.update();
  }

  resume(): void {
    this.suspended = false;
    this.update();
  }

  private columns(): number {
    return Math.max(1, this.out.columns || 80);
  }

  private erase(): string {
    if (!this.drawn.length) return "";
    // Count the physical rows at the current width: the terminal reflowed the drawn lines if
    // the window was resized since the last render.
    const width = this.columns();
    const rows = this.drawn.reduce((sum, line) => sum + visualRowCount(line, width), 0);
    this.drawn = [];
    return `\r${rows > 1 ? `\x1b[${rows - 1}A` : ""}\x1b[J`;
  }

  private draw(): string {
    if (!this.enabled || this.suspended) return "";
    const width = this.columns();
    const lines: string[] = [];
    if (this.partial) {
      // What scrolls off the screen cannot be erased: a huge paragraph shows only its end.
      const maxRows = Math.max(2, (this.out.rows || 24) - 8);
      const partial = this.partial.replace(/\t/g, "    ");
      lines.push(visualRowCount(partial, width) <= maxRows ? partial : clipCells(stripControls(partial), (maxRows - 1) * width, "end"));
    }
    lines.push(...this.tail);
    if (this.typed) {
      const typed = clipCells(this.typed.replace(/\n/g, " ↵ "), Math.max(1, width - 3), "end");
      lines.push(`${this.styler.bold(this.styler.magenta(">"))} ${typed}`);
    }
    this.drawn = lines;
    return lines.join("\n");
  }
}

const LIVE_TAIL_LINES = 3;

/** Last few non-empty lines of a command's live output, without control sequences and clipped to the terminal width. */
export function tailLines(text: string, maxLines: number, maxWidth: number): string[] {
  const lines = text.split(/\r*\n/).map((line) => {
    // A lone CR rewrites the line (progress bars): only the last version counts.
    const current = line.replace(/\r+$/, "").split("\r").pop()!;
    return clipCells(stripControls(current).replace(/\t/g, "  "), maxWidth);
  });
  while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines.slice(-maxLines);
}

/** Runs one turn and returns what the user typed during it without submitting. */
async function runInteractiveTurn(session: AgentSession, prompt: string, s = createStyler(), draft = ""): Promise<string> {
  const out = process.stdout;
  const input = process.stdin;
  const md = new StreamingMarkdownRenderer(s);
  const live = new LiveRegion(out, s);
  let outputTail = "";
  let printedHeader = false;
  let thinkingBuf = "";
  let thinkingShown = false;
  let answeringQuestion = false;

  const ensureHeader = () => {
    if (!printedHeader) {
      printedHeader = true;
      live.print(`${s.bold(s.green("ia>"))}\n`);
    }
  };

  /** Shows the reasoning preview once, before the answer or tool call it led to. */
  const flushThinking = () => {
    if (!thinkingBuf.trim() || thinkingShown) return;
    thinkingShown = true;
    live.print(`${s.italic(s.gray(`  thinking: ${oneLine(thinkingBuf, THINKING_PREVIEW_CHARS)}`))}\n`);
  };

  /** Makes the streamed text permanent and drops the live command output. */
  const settle = () => {
    live.partial = "";
    live.tail = [];
    outputTail = "";
    live.print(md.flush());
  };

  // Allow Esc or Ctrl+C to cancel the running turn cleanly without killing the process.
  // Typing while the turn runs queues a steering message for the next step.
  const cancelKey = attachCancelListener(input, {
    draft,
    isPaused: () => answeringQuestion,
    onCancel: () => {
      if (!session.cancel()) return;
      settle();
      live.print(`\n${s.yellow("[cancelando...]")}\n`);
    },
    onChange: (text) => {
      live.typed = text;
      live.update();
    },
    onSubmit: (text) => {
      if (!session.steer(text)) return false;
      live.typed = "";
      live.print(`${s.bold(s.cyan("voce>"))} ${s.gray("[ajuste]")} ${text}\n`);
      return true;
    },
  });
  live.typed = draft;
  live.update();

  const stopStream = session.onStreamEvent((ev) => {
    switch (ev.type) {
      case "thinking":
        thinkingBuf += ev.text;
        break;
      case "text": {
        ensureHeader();
        flushThinking();
        const complete = md.push(ev.text);
        live.partial = md.preview();
        live.print(complete);
        break;
      }
      case "tool_call":
        settle();
        flushThinking();
        live.print(`${s.gray(`  🔨 ${stripControls(ev.name)} ${oneLine(ev.args, TOOL_ARGS_PREVIEW_CHARS)}`)}\n`);
        break;
      case "tool_output": {
        if (!out.isTTY) break;
        outputTail = (outputTail + ev.text).slice(-4000);
        const width = Math.max(24, (out.columns || 80) - 12);
        live.tail = tailLines(outputTail, LIVE_TAIL_LINES, width).map((line) => s.gray(`     │ ${line}`));
        live.update();
        break;
      }
      case "tool_progress": {
        if (!out.isTTY) break;
        const detail = ev.message
          ? ev.message
          : ev.total !== undefined
            ? `${ev.progress}/${ev.total}`
            : `${ev.progress}`;
        live.tail = [s.gray(`     ⋯ ${stripControls(ev.name)}: ${oneLine(detail, 100)}`)];
        live.update();
        break;
      }
      case "tool_result": {
        settle();
        if (ev.isError) {
          live.print(`${s.red(`     ✗ ${oneLine(ev.result, TOOL_ARGS_PREVIEW_CHARS)}`)}\n`);
        } else if (ev.name === "edit_file" || ev.name === "apply_patch" || ev.name === "write_file") {
          const diff = extractDiffFromToolResult(ev.result);
          if (diff) live.print(`${formatUnifiedDiff(diff, s)}\n`);
        }
        break;
      }
      case "retry":
        settle();
        live.print(`${s.yellow(`  [${stripControls(ev.message)}]`)}\n`);
        break;
      case "error":
        settle();
        live.print(`${s.red(`\n[Erro: ${stripControls(ev.message)}]`)}\n`);
        break;
      case "done":
        settle();
        flushThinking();
        break;
    }
  });

  let asked: SessionQuestion | null = null;
  const stopState = session.subscribe((state) => {
    if (!state.question || state.question === asked) return;
    asked = state.question;
    const question = state.question;
    answeringQuestion = true;
    cancelKey.pause();
    live.suspend();
    void askInlineQuestion(question, s)
      .then(
        (answer) => {
          if (!session.answer(answer)) session.answer(question.options?.[0] ?? "ok");
        },
        () => session.cancel()
      )
      .finally(() => {
        answeringQuestion = false;
        cancelKey.resume();
        live.resume();
      });
  });

  let unsent = "";
  try {
    await session.send(prompt);
  } finally {
    stopStream();
    stopState();
    unsent = cancelKey.stop();
    live.typed = "";
    settle();
  }
  return unsent;
}

interface CancelListenerOptions {
  /** Text already typed when the turn starts. */
  draft: string;
  isPaused: () => boolean;
  onCancel: () => void;
  onChange: (text: string) => void;
  /** Returns false when the text was not accepted (it stays as a draft). */
  onSubmit: (text: string) => boolean;
}

function attachCancelListener(
  input: NodeJS.ReadStream,
  opts: CancelListenerOptions
): { pause: () => void; resume: () => void; stop: () => string } {
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    const onSigint = () => opts.onCancel();
    process.on("SIGINT", onSigint);
    return {
      pause: () => {},
      resume: () => {},
      stop: () => {
        process.off("SIGINT", onSigint);
        return opts.draft;
      },
    };
  }

  let active = true;
  let buffer = opts.draft;
  const onData = (buf: Buffer) => {
    if (!active || opts.isPaused()) return;
    const str = buf.toString("utf8");
    if (str === "\x03" || str === "\x1b") {
      opts.onCancel();
      return;
    }
    // Ignore arrow keys and other escape sequences while capturing the steering text.
    const data = str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1bO./g, "");
    const before = buffer;
    for (const ch of data) {
      if (ch === "\r" || ch === "\n") {
        const text = buffer.trim();
        if (!text || opts.onSubmit(text)) buffer = "";
      } else if (ch === "\x7f" || ch === "\x08") {
        buffer = graphemes(buffer).slice(0, -1).join("");
      } else if (ch >= " " && !(ch >= "\u007f" && ch <= "\u009f")) {
        buffer += ch;
      }
    }
    if (buffer !== before) opts.onChange(buffer);
  };

  const enable = () => {
    try {
      input.setRawMode(true);
      input.resume();
    } catch {
      /* ignore */
    }
  };

  const disable = () => {
    try {
      input.setRawMode(false);
    } catch {
      /* ignore */
    }
    input.pause();
  };

  input.on("data", onData);
  enable();

  return {
    pause: () => {
      active = false;
      disable();
    },
    resume: () => {
      active = true;
      enable();
    },
    stop: () => {
      active = false;
      input.off("data", onData);
      disable();
      return buffer;
    },
  };
}
