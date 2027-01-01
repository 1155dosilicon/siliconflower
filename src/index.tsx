import { Command, CommanderError, Option } from "commander";
import { configExists, loadConfig, loadStoredConfig, applyEnvOverrides, isValid, configFile, configDir, askAfterMinutes, askAfterSteps, askAfterTokens, maskConfigForShow, messagesBaseURL } from "./config.js";
import { ensureConfig, requireTerminal, runSetup } from "./wizard.js";
import type { AppConfig, Mode, ReasoningLevel } from "./types.js";
import { REASONING_LEVELS } from "./types.js";
import { MODES } from "./modes.js";
import { skillsDir, loadSkills, syncSkills } from "./skills.js";
import { logFile, tailLogs, clearLogs } from "./logger.js";
import { log } from "./logger.js";
import { terminationSignals } from "./platform.js";
import { settleWithin, untilAborted } from "./abort.js";
import { getWorkspaceDataDir, getWorkspaceId } from "./fs-util.js";
import { findProject, markerIn, resolveWorkspaceRoot, DEFAULT_MARKER, PROJECT_TEMPLATE } from "./project.js";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { APP_VERSION } from "./version.js";
import { applyNetworkSettings } from "./network.js";
import type { SessionQuestion } from "./session.js";
import type { BridgeRestore } from "./bridge.js";
import type { ProjectMcpProposal } from "./mcp-project.js";

applyNetworkSettings();

const program = new Command();
// Thrown instead of exiting (subcommands inherit it), so `run --json` can report a bad option too.
program.exitOverride();

program
  .name("siliconflower")
  .description("AI agent with MCP, reasoning, skills, modes, and Alibaba Cloud models.")
  .version(APP_VERSION)
  .option("-m, --model <id>", "override the model")
  .option("-r, --reasoning <level>", `reasoning level: ${REASONING_LEVELS.join(", ")}`)
  .option("--mode <mode>", `mode: ${MODES.join(", ")}`)
  .option("--base-url <url>", "override the API base URL")
  .option("--api-key <key>", "override the API key")
  .option("--bypass-permissions", "skip all tool permission prompts and rules for this run")
  .option("-c, --continue", "continue the project's most recent conversation")
  .option("--resume <id>", "continue the saved conversation with this id")
  .option("--tela-antiga", "open the previous interface, without full screen (for one more version)")
  .addOption(new Option("--tela-nova").hideHelp()) // how it was opened while in test
  .action(async (_opts, cmd: Command) => {
    const opts = cmd.optsWithGlobals();
    // A bare word that is not a known command must not fall through to the default action
    // (interactive CLI or help, exit 0): reject it with a non-zero exit.
    if (cmd.args.length > 0) {
      throw new Error(`comando desconhecido: "${cmd.args[0]}". Rode \`siliconflower --help\` para ver os comandos.`);
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      program.outputHelp();
      console.log('\nPara usar sem terminal interativo (scripts/pipes), rode `siliconflower run "mensagem"`.');
      return;
    }
    if (opts.continue && opts.resume) throw new Error("use --continue ou --resume, não os dois.");
    const resolved = await resolveRun(opts, { interactive: true });
    const { hasScreen, openScreen } = await import("./screen.js");
    if (!opts.telaAntiga && hasScreen()) {
      const values = { "--model": opts.model, "--reasoning": opts.reasoning, "--mode": opts.mode, "--base-url": opts.baseUrl, "--api-key": opts.apiKey, "--resume": opts.resume };
      await openScreen([
        ...Object.entries(values).flatMap(([name, value]) => (value ? [name, String(value)] : [])),
        ...(opts.continue ? ["--continue"] : []),
        ...(opts.bypassPermissions ? ["--bypass-permissions"] : []),
      ]).catch(async (e) => {
        const reason = e instanceof Error ? e.message : String(e);
        await log("error", `A tela nao abriu: ${reason}`);
        console.error(`Aviso: ${reason}\nAbrindo a tela antiga.\n`);
      });
    }
    await log("info", "=== siliconflower iniciado por CLI ===");
    const { startCli } = await import("./cli/index.js");
    await startCli(resolved.config, resolved.overrides, {
      continueLatest: Boolean(opts.continue),
      resumeId: opts.resume ? String(opts.resume) : undefined,
    });
  });

program
  .command("run")
  .description("Send one message to the agent and print the answer, without opening a window (accepts the global options above)")
  .argument("[message...]", "the message; without it, it is read from stdin")
  .option("-c, --continue", "continue the project's most recent conversation")
  .option("--resume <id>", "continue the saved conversation with this id (see --json)")
  .option("-a, --attach <files...>", "attach images or video (up to 4)")
  .option("--stdin", "also read stdin and append it to the message (e.g. a log piped in)")
  .option("--json", "print one line of JSON at the end (answer, error, tools used, conversation id)")
  .option("-q, --quiet", "do not list the tools on stderr")
  .option("--max-steps <n>", "tool steps before the turn stops (or asks, at a terminal); 0 = no limit (default: askAfterSteps)")
  .option("--max-tokens <n>", "tokens of the turn, all requests summed, before it stops; 0 = no limit (default: askAfterTokens)")
  .option("--max-minutes <n>", "minutes of the turn before it stops; 0 = no limit (default: askAfterMinutes)")
  .action(async (words: string[], _opts, cmd: Command) => {
    const opts = cmd.optsWithGlobals();
    const { buildPrompt, formatRunErrorJson, readStdin, readUploads, runTurn } = await import("./run.js");
    // Ctrl+C before the turn exists (MCP servers connecting): there is no turn to cancel yet.
    const interrupt = new AbortController();
    // Whoever reads the output may leave: without a listener the error would end the run on the
    // spot, with no JSON and its commands left behind.
    process.stdout.on("error", () => {});
    process.stderr.on("error", () => {});
    try {
      if (opts.continue && opts.resume) throw new Error("use --continue ou --resume, não os dois.");
      const limits = {
        askAfterSteps: limitOption(opts.maxSteps, "--max-steps"),
        askAfterTokens: limitOption(opts.maxTokens, "--max-tokens"),
        askAfterMinutes: limitOption(opts.maxMinutes, "--max-minutes"),
      };
      const stdinIsTTY = Boolean(process.stdin.isTTY);
      let piped: string | undefined;
      if (opts.stdin || !words.length) {
        if (stdinIsTTY) {
          if (!words.length) throw new Error('escreva a mensagem: siliconflower run "o que fazer"');
        } else {
          piped = await readStdin();
        }
      }
      const prompt = buildPrompt(words, piped);
      const uploads = await readUploads(opts.attach ?? []);
      if (!prompt && !uploads.length) throw new Error("a mensagem está vazia.");

      // Someone can answer only when stdin is still a terminal (not used up by a pipe).
      const interactive = stdinIsTTY && piped === undefined && Boolean(process.stderr.isTTY);
      // The setup wizard draws on stdout, which here carries only the answer.
      const resolved = await resolveRun(opts, { interactive: interactive && !opts.json && Boolean(process.stdout.isTTY) });
      if (limits.askAfterSteps !== undefined) resolved.config.askAfterSteps = askAfterSteps(limits.askAfterSteps);
      if (limits.askAfterTokens !== undefined) resolved.config.askAfterTokens = askAfterTokens(limits.askAfterTokens);
      if (limits.askAfterMinutes !== undefined) resolved.config.askAfterMinutes = askAfterMinutes(limits.askAfterMinutes);
      await log("info", "=== siliconflower iniciado por run ===");
      const { AgentSession } = await import("./session.js");
      const { ConversationStore } = await import("./services/conversations.js");
      const store = new ConversationStore(join(getWorkspaceDataDir(process.cwd()), "sessions"));
      const session = new AgentSession(resolved.config, resolved.overrides, {
        store,
        interactive,
        tasksEndWithTurn: true,
        ...(interactive ? { confirmProjectMcp: (proposal: ProjectMcpProposal) => confirmProjectMcpAtTerminal(proposal, () => onSigint()) } : {}),
      });
      const err = (text: string) => void process.stderr.write(text);
      let turnBegan = false;
      session.subscribe((state) => { turnBegan ||= state.streaming; });

      let exitCode = 1;
      let interrupted = false;
      let starting = true;
      const onSigint = () => {
        if (interrupted) process.exit(130);
        interrupted = true;
        if (starting) interrupt.abort(new Error("cancelado"));
        else if (session.cancel()) return;
        else if (!turnBegan) interrupt.abort(new Error("cancelado")); // runTurn sees it before sending
        else process.exit(130);
      };
      // Resolved when the last thing written to stdout left this process.
      let flushed: Promise<void> = Promise.resolve();
      const out = (text: string) => {
        flushed = new Promise<void>((done) => process.stdout.write(text, () => done()));
      };
      process.on("SIGINT", onSigint);
      // Killed from outside (the MCP server cancelling a call, a closed terminal). Background
      // commands run in their own process groups, so a kill of this one does not reach them:
      // end them before going, or they are orphaned.
      const signals = terminationSignals();
      const onTerminate = () => {
        session.cancel();
        void settleWithin(Promise.allSettled([session.killAllBackgroundTasks(), session.close()]), TERMINATE_TIMEOUT_MS)
          .then(() => process.exit(143));
      };
      for (const signal of signals) process.once(signal, onTerminate);
      try {
        const prepare = async () => {
          if (opts.resume) {
            await session.loadConversations();
            if (!(await session.resumeConversation(String(opts.resume)))) {
              throw new Error(`não achei a conversa ${opts.resume} neste projeto.`);
            }
          } else {
            await session.loadConversations({ resumeLatest: Boolean(opts.continue) });
          }
          await session.start();
        };
        await untilAborted(prepare(), interrupt.signal);
        starting = false;
        const startError = session.getState().error;
        if (startError && !opts.quiet) err(`Aviso: ${startError}\n`);
        const result = await runTurn(
          session,
          { prompt, uploads, stream: Boolean(process.stdout.isTTY), json: Boolean(opts.json), quiet: Boolean(opts.quiet), signal: interrupt.signal },
          { out, err, ask: interactive ? askAtTerminal : undefined }
        );
        exitCode = result.ok ? 0 : result.cancelled ? 130 : 1;
      } finally {
        process.off("SIGINT", onSigint);
        for (const signal of signals) process.off(signal, onTerminate);
        await settleWithin(Promise.allSettled([session.close(), session.killAllBackgroundTasks()]), 5_000);
      }
      // Flushed before process.exit, which is needed: an MCP handle could keep the process running.
      // The callback of the write itself: a slow reader must not get the JSON cut.
      await flushed;
      process.exit(exitCode);
    } catch (error) {
      // `run --json` promises one JSON line with `error` for scripts; preflight failures
      // (missing/invalid config, bad --max-steps, missing attachment) happen before the turn.
      if (opts.json) {
        await new Promise<void>((done) => process.stdout.write(formatRunErrorJson(error, { cancelled: interrupt.signal.aborted }), () => done()));
      }
      if (interrupt.signal.aborted) {
        if (!opts.json) process.stderr.write("[cancelado]\n");
        process.exit(130);
      }
      throw error;
    }
  });

/** A limit given on the command line: a whole number from 0 up, or absent. */
function limitOption(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) throw new Error(`${name} inválido: "${text}". Use um número inteiro (0 = sem limite).`);
  return Number(text);
}

/** Under the 2 s killProcessTree waits before SIGKILL, so the cleanup gets to run. */
const TERMINATE_TIMEOUT_MS = 1_500;

/** Explicit approval for the project `.mcp.json` before its servers get connected. */
async function confirmProjectMcpAtTerminal(proposal: ProjectMcpProposal, onInterrupt: () => void): Promise<boolean> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const abort = new AbortController();
  // The terminal is in raw mode here: Ctrl+C is a key, not a signal, and it is not a "no".
  rl.on("SIGINT", () => {
    onInterrupt();
    abort.abort();
  });
  try {
    process.stderr.write(`\n? O projeto tem um .mcp.json ainda não aprovado (${proposal.path}):\n`);
    for (const server of proposal.servers) process.stderr.write(`  • ${server.name} — ${server.summary}\n`);
    const answer = (await rl.question("Confiar e conectar? [s/N] ", { signal: abort.signal })).trim();
    return /^s(i[m]?)?$/i.test(answer);
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

/** Asks a question of the agent at the terminal: a number picks an option. Ctrl+C cancels. */
async function askAtTerminal(question: SessionQuestion): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const abort = new AbortController();
  rl.on("SIGINT", () => abort.abort());
  try {
    process.stderr.write(`\n❓ ${question.question}\n`);
    question.options?.forEach((option, i) => {
      const shortcut = question.shortcuts?.find((s) => s.value === option);
      process.stderr.write(shortcut ? `   [${shortcut.key}]${option.slice(1)}\n` : `   ${i + 1}. ${option}\n`);
    });
    for (;;) {
      const raw = (await rl.question("> ", { signal: abort.signal })).trim();
      if (!raw) continue;
      const shortcut = question.shortcuts?.find((s) => s.key.toLowerCase() === raw.toLowerCase());
      return shortcut ? shortcut.value : raw;
    }
  } finally {
    rl.close();
  }
}

program
  .command("mcp")
  .description("Serve the agent over MCP (stdio) to Claude Code and other clients: tools ask, list_conversations and read_conversation (accepts the global options above)")
  .action(async (_opts, cmd: Command) => {
    const opts = cmd.optsWithGlobals();
    // Each `ask` runs `siliconflower run`, which reads the config itself and, with nobody to
    // answer the wizard, needs config.json to exist; checked here so a missing one shows up
    // when the client starts the server, not on every call.
    const config = (await configExists()) ? await loadConfig() : null;
    if (!config) throw new ConfigRequiredError();
    if (
      !isValid({
        ...config,
        ...(opts.baseUrl ? { baseURL: messagesBaseURL(opts.baseUrl) } : {}),
        ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
        ...(opts.model ? { model: opts.model } : {}),
      })
    ) {
      throw new ConfigRequiredError();
    }
    // The global options reach each run as the variables loadConfig already reads (the key
    // stays out of the process list).
    const env = { ...process.env };
    if (opts.baseUrl) env.SILICONFLOWER_BASE_URL = opts.baseUrl;
    if (opts.apiKey) env.SILICONFLOWER_API_KEY = opts.apiKey;
    if (opts.model) env.SILICONFLOWER_MODEL = opts.model;
    if (opts.bypassPermissions) env.SILICONFLOWER_BYPASS_PERMISSIONS = "1";
    const reasoning = opts.reasoning ? normalizeReasoning(opts.reasoning) : undefined;
    if (opts.reasoning && !reasoning) throw new Error(`--reasoning inválido: "${opts.reasoning}". Use: ${REASONING_LEVELS.join(", ")}`);
    const mode = opts.mode ? normalizeMode(opts.mode) : undefined;
    if (opts.mode && !mode) throw new Error(`--mode inválido: "${opts.mode}". Use: ${MODES.join(", ")}`);
    const { startMcpServer } = await import("./mcp-server.js");
    // Defaults for every ask; a call can still choose its own.
    await startMcpServer({ env, defaults: { mode, reasoning } });
    process.exit(0);
  });

program
  .command("bridge", { hidden: true })
  .description("Serve one interactive session to the Rust interface (JSON lines on stdin/stdout)")
  .option("--restore <json>", "what was chosen in the engine this one replaces")
  .action(async (_opts, cmd: Command) => {
    const opts = cmd.optsWithGlobals();
    // stdin is the protocol: nobody could answer the setup wizard here.
    const resolved = await resolveRun(opts, { interactive: false });
    await log("info", "=== siliconflower iniciado pela tela ===");
    const { runBridge } = await import("./bridge.js");
    const restore = opts.restore ? (JSON.parse(String(opts.restore)) as BridgeRestore) : undefined;
    if (typeof restore?.bypass === "boolean") resolved.overrides.bypassPermissions = restore.bypass;
    await runBridge(resolved.config, resolved.overrides, {
      restore,
      continueLatest: Boolean(opts.continue) && !opts.resume,
      resumeId: opts.resume ? String(opts.resume) : undefined,
    });
    await log("info", "=== siliconflower encerrado pela tela ===");
    process.exit(0);
  });

program
  .command("config")
  .description("Re-run the setup wizard")
  .action(async () => {
    requireTerminal();
    const existing = await loadStoredConfig();
    await runSetup(existing);
    console.log("Done. Run `siliconflower` to start.");
  });

program
  .command("show")
  .description("Show the path and contents of the current config")
  .action(async () => {
    console.log("Config path:", configFile());
    console.log("Config dir:", configDir());
    const project = findProject();
    console.log("Project:", project ? `${project.root} (${project.markerPath})` : "none — project memory is off in this folder");
    console.log("Workspace ID:", getWorkspaceId(resolveWorkspaceRoot()));
    console.log("Workspace data dir:", getWorkspaceDataDir());
    const cfg = await loadConfig();
    if (!cfg) {
      console.log("No config found. Run `siliconflower config` to set one up.");
      return;
    }
    const envOverrides = ["SILICONFLOWER_API_KEY", "SILICONFLOWER_BASE_URL", "SILICONFLOWER_MODEL"].filter(
      (name) => process.env[name]?.trim()
    );
    if (envOverrides.length) console.log("Environment overrides active (not saved):", envOverrides.join(", "));
    const masked = maskConfigForShow(cfg);
    console.log(JSON.stringify(masked, null, 2));
  });

program
  .command("init")
  .description(`Turn the current folder into a project: creates ${DEFAULT_MARKER} (activates project memory)`)
  .option("--agents", "create AGENTS.md instead of SILICONFLOWER.md")
  .action(async (opts) => {
    const cwd = process.cwd();
    const existing = markerIn(cwd);
    if (existing) {
      console.log(`Already a project: ${existing}`);
      return;
    }
    const parent = findProject(cwd);
    if (parent) {
      console.log(`Note: this folder is inside the project ${parent.root}; a marker here makes it a separate project.`);
    }
    const target = join(cwd, opts.agents ? "AGENTS.md" : DEFAULT_MARKER);
    await writeFile(target, PROJECT_TEMPLATE, { encoding: "utf8", flag: "wx" });
    console.log(`Created ${target}`);
    console.log("Project memory is now active here. Edit the file with instructions for the agent (keep it short).");
  });

program
  .command("ensure")
  .description("Create config if missing and exit")
  .action(async () => {
    await ensureConfig();
  });

const skillsCmd = program
  .command("skills")
  .description("Manage skills (.md and <nome>/SKILL.md)")
  .action(async () => {
    console.log("Skills directory:", skillsDir());
    const skills = await loadSkills();
    if (!skills.length) {
      console.log("No skills found. Drop .md files into:", skillsDir());
      return;
    }
    for (const s of skills) {
      const label = s.description ?? s.title;
      console.log(`- ${s.name}${label ? `  -- ${label}` : ""}`);
    }
  });

skillsCmd
  .command("list")
  .description("List available skills")
  .action(async () => {
    console.log("Skills directory:", skillsDir());
    const skills = await loadSkills();
    if (!skills.length) {
      console.log("No skills found. Drop .md files into:", skillsDir());
      return;
    }
    for (const s of skills) {
      const label = s.description ?? s.title;
      console.log(`- ${s.name}${label ? `  -- ${label}` : ""}`);
    }
  });

skillsCmd
  .command("sync")
  .description("Copy bundled example skills to ~/.siliconflower/skills")
  .action(async () => {
    const res = await syncSkills();
    if (res.copied.length) console.log("Copied:", res.copied.join(", "));
    if (res.skipped.length) console.log("Skipped (already exist):", res.skipped.join(", "));
    if (res.errors.length) console.error("Errors:", res.errors.join(", "));
  });

program
  .command("sync")
  .description("Copy bundled example skills to ~/.siliconflower/skills (alias for `skills sync`)")
  .action(async () => {
    const res = await syncSkills();
    if (res.copied.length) console.log("Copied:", res.copied.join(", "));
    if (res.skipped.length) console.log("Skipped (already exist):", res.skipped.join(", "));
    if (res.errors.length) console.error("Errors:", res.errors.join(", "));
  });

program
  .command("logs")
  .description("Show the last lines of the log")
  .option("-n, --lines <n>", "number of lines", "50")
  .option("-l, --level <level>", "filter by log level: error | warn | info | tool")
  .option("-s, --search <text>", "filter lines containing text")
  .option("--clear", "clear the log file")
  .action(async (opts) => {
    if (opts.clear) {
      await clearLogs();
      console.log("Log file cleared:", logFile());
      return;
    }
    console.log("Log file:", logFile());
    const n = parseInt(opts.lines, 10) || 50;
    const tail = await tailLogs({ lines: n, level: opts.level, search: opts.search });
    console.log(tail);
  });

program
  .command("upgrade")
  .description("Download the latest release, verify its SHA-256 and replace this binary (accepts --check and --yes)")
  .option("--check", "only report whether a newer version exists")
  .option("--yes", "update without asking for confirmation")
  .action(async (opts) => {
    const { runUpgrade } = await import("./update.js");
    const result = await runUpgrade({
      check: Boolean(opts.check),
      yes: Boolean(opts.yes),
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    });
    await new Promise<void>((done) => process.stdout.write(`${result.messages.join("\n")}\n`, () => done()));
    process.exit(result.exitCode);
  });

program
  .command("doctor")
  .description("Check the setup (config, provider, MCP, shell, data folder) and say how to fix what is wrong (accepts the global options above)")
  .option("--fix", "apply the fixes that are safe to make without asking (nothing is deleted)")
  .option("--offline", "skip the checks that contact the provider and the MCP servers")
  .option("--json", "print the report as one line of JSON")
  .option("--projects [dirs...]", "check these folders in place of the current one")
  .action(async (_opts, cmd: Command) => {
    const opts = cmd.optsWithGlobals();
    const { runDoctor, formatDoctorReport, summarizeDoctorReport } = await import("./doctor.js");
    const report = await runDoctor({
      fix: Boolean(opts.fix),
      offline: Boolean(opts.offline),
      overrides: { baseURL: opts.baseUrl, apiKey: opts.apiKey, model: opts.model },
      // `--projects` alone is a list with no folder: the start screen before any project was opened.
      ...(opts.projects ? { projects: Array.isArray(opts.projects) ? opts.projects.map((dir: string) => resolve(dir)) : [] } : {}),
    });
    const output = opts.json ? JSON.stringify({ report, summary: summarizeDoctorReport(report) }) : formatDoctorReport(report);
    // Flushed before process.exit, which is needed: an MCP handle could keep the process running.
    await new Promise<void>((done) => process.stdout.write(`${output}\n`, () => done()));
    process.exit(report.ok ? 0 : 1);
  });

class ConfigRequiredError extends Error {
  constructor() {
    super("Falta configurar o provedor de IA. Rode `siliconflower config` num terminal.");
  }
}

/** Applies the run options on top of the effective config, opening the wizard if needed and possible. */
async function resolveRun(
  opts: {
    model?: string;
    reasoning?: string;
    mode?: string;
    baseUrl?: string;
    apiKey?: string;
    bypassPermissions?: boolean;
  },
  { interactive = true }: { interactive?: boolean } = {}
): Promise<{ config: AppConfig; overrides: { model?: string; reasoning?: ReasoningLevel; mode?: Mode; bypassPermissions?: boolean } }> {
  const overrides: { model?: string; reasoning?: ReasoningLevel; mode?: Mode; bypassPermissions?: boolean } = {};
  if (opts.model) overrides.model = opts.model;
  if (opts.reasoning) {
    overrides.reasoning = normalizeReasoning(opts.reasoning);
    if (!overrides.reasoning) throw new Error(`--reasoning inválido: "${opts.reasoning}". Use: ${REASONING_LEVELS.join(", ")}`);
  }
  if (opts.mode) {
    overrides.mode = normalizeMode(opts.mode);
    if (!overrides.mode) throw new Error(`--mode inválido: "${opts.mode}". Use: ${MODES.join(", ")}`);
  }
  if (opts.bypassPermissions) overrides.bypassPermissions = true;

  // The wizard always works on (and saves) the stored file; environment overrides are
  // applied on top only for this run and never written back to config.json.
  let config: AppConfig | null = (await configExists()) ? await loadConfig() : null;
  if (!config) {
    if (!interactive) throw new ConfigRequiredError();
    config = applyEnvOverrides(await runSetup(null));
  } else if (!isValid(config) && !(opts.baseUrl || opts.apiKey)) {
    if (!interactive) throw new ConfigRequiredError();
    config = applyEnvOverrides(await runSetup(await loadStoredConfig()));
  }
  if (opts.baseUrl) config.baseURL = messagesBaseURL(opts.baseUrl);
  if (opts.apiKey) config.apiKey = opts.apiKey;
  return { config, overrides };
}

function normalizeReasoning(v: string | undefined): ReasoningLevel | undefined {
  if (!v) return undefined;
  const lower = v.toLowerCase() as ReasoningLevel;
  return REASONING_LEVELS.includes(lower) ? lower : undefined;
}

function normalizeMode(v: string | undefined): Mode | undefined {
  if (!v) return undefined;
  const lower = v.toLowerCase().trim();
  if (lower === "programacao" || lower === "programação" || lower === "prog") return "programação";
  if (lower === "sistema" || lower === "sys") return "sistema";
  if (lower === "plano" || lower === "plan") return "plano";
  return (MODES as readonly string[]).includes(lower) ? (lower as Mode) : undefined;
}

program.parseAsync(process.argv).catch(async (err) => {
  if (err instanceof CommanderError) {
    // commander already printed the help, the version or the error.
    const args = process.argv.slice(2);
    const run = args.indexOf("run");
    if (err.exitCode !== 0 && run !== -1 && args.indexOf("--json") > run) {
      const { formatRunErrorJson } = await import("./run.js");
      const line = formatRunErrorJson(new Error(err.message.replace(/^error: /, "")));
      await new Promise<void>((done) => process.stdout.write(line, () => done()));
    }
    process.exitCode = err.exitCode;
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  await log("error", `Erro fatal na CLI: ${msg}`);
  // Not left to the event loop: an MCP handle could keep a failed command running.
  await new Promise<void>((done) => process.stderr.write(`Erro: ${msg}\n`, () => done()));
  process.exit(1);
});
