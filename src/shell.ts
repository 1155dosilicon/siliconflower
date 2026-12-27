import { readdirSync, readFileSync } from "node:fs";
import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import crossSpawn from "cross-spawn";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getDefaultShell, isWindows, programPath, resolveProgram } from "./platform.js";
import { adoptProcess, jobAlive, terminateJob } from "./windows-job.js";

const KILL_GRACE_MS = 2000;
const KILL_POLL_MS = 50;
/** After the kill, how long to wait for the output pipes to close by themselves. */
const PIPE_GRACE_MS = 300;

/**
 * Starts a program whose whole tree `killProcessTree` can end: the leader of a process group or,
 * on Windows, of a job (see windows-job.ts), without a console window. On Windows an `npx.cmd`
 * only runs through cmd.exe, with its own quoting: cross-spawn does that. A program that is not
 * installed is looked for away from `cwd`, where a repository could have one with that name.
 */
export function spawnTree(command: string, args: string[], options: SpawnOptions): ChildProcess {
  if (!isWindows()) return spawn(command, args, { ...options, detached: true });
  const file = resolveProgram(command, options.env ?? process.env);
  const child = crossSpawn(file ?? command, args, { ...options, ...(file ? {} : { cwd: dirname(programPath(command)) }), windowsHide: true });
  const pid = child.pid;
  if (pid) {
    adoptProcess(pid);
    child.once("exit", () => void jobAlive(pid)); // drops the job when nothing is left in it
  }
  return child;
}

/** Whether any process of the group (on Windows, of the job) led by `pid` still exists. */
export function processGroupAlive(pid: number): boolean {
  if (isWindows()) {
    const alive = jobAlive(pid);
    if (alive !== undefined) return alive;
  }
  try {
    process.kill(isWindows() ? pid : -pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Process groups that must not outlive this process: commands still running, and groups told to
 * leave (SIGTERM) that did not yet. SIGKILL depends on a timer, and `process.exit` drops timers.
 * Windows needs none of this: its job ends at once.
 */
const runningGroups = new Set<number>();
const leavingGroups = new Set<number>();
let exitHookInstalled = false;

function trackGroup(groups: Set<number>, pid: number | undefined): void {
  if (!pid || isWindows()) return;
  groups.add(pid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const group of new Set([...runningGroups, ...leavingGroups])) {
      try { process.kill(-group, "SIGKILL"); } catch { /* already gone */ }
    }
  });
}

/**
 * Kills a process and all of its descendants. The shell is spawned as a process-group leader
 * (`detached: true`), so signalling the negative PID reaches every descendant; SIGKILL follows
 * if the group outlives SIGTERM. Resolves when the group is gone. Windows has no signal to ask a
 * program to leave: the job ends at once.
 */
export function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return Promise.resolve();
  if (isWindows()) return killWindowsTree(child, pid);
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try { child.kill(sig); } catch { /* already gone */ }
    }
  };
  trackGroup(leavingGroups, pid);
  signalGroup("SIGTERM");
  const deadline = Date.now() + KILL_GRACE_MS;
  return new Promise<void>((resolve) => {
    const check = () => {
      if (!processGroupAlive(pid)) return resolve();
      if (Date.now() >= deadline) {
        signalGroup("SIGKILL");
        return resolve();
      }
      setTimeout(check, KILL_POLL_MS);
    };
    check();
  }).finally(() => leavingGroups.delete(pid));
}

async function killWindowsTree(child: ChildProcess, pid: number): Promise<void> {
  if (terminateJob(pid)) {
    const deadline = Date.now() + KILL_GRACE_MS;
    // The job counts a process as gone a little before its files and its folder are free.
    const leaving = () => jobAlive(pid) || (child.exitCode === null && child.signalCode === null);
    while (leaving() && Date.now() < deadline) await new Promise((done) => setTimeout(done, KILL_POLL_MS));
    return;
  }
  // No job. After the exit the number may already belong to another program.
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    execFile(programPath("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
      try { child.kill(); } catch { /* already gone */ }
      done();
    });
  });
}

/** Ends a tree right now, without waiting: for the `exit` event, when nothing asynchronous runs. */
export function killTreeNow(pid: number): void {
  if (isWindows() && terminateJob(pid)) return;
  try { process.kill(isWindows() ? pid : -pid, "SIGTERM"); } catch { /* already gone */ }
}

/** Environment variables that hold secrets of siliconflower itself: never passed to child processes. */
export const SECRET_ENV_NAMES = ["SILICONFLOWER_API_KEY"] as const;

/**
 * Copy of `env` without siliconflower's own secrets, so a command run by the model (or a hook,
 * or an MCP server) cannot print the API key with `echo $SILICONFLOWER_API_KEY`. Windows does not
 * tell upper from lower case in these names.
 */
export function withoutSecrets(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const secret = new Set<string>(SECRET_ENV_NAMES);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (!secret.has(isWindows() ? k.toUpperCase() : k)) out[k] = v;
  }
  return out;
}

export interface ShellOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  /** At `timeout`, the command goes on up to this total when `when` (given its process group) says so. */
  extend?: { timeout: number; when: (pgid: number) => boolean };
  signal?: AbortSignal;
  maxBuffer?: number;
  /** Called with each chunk of stdout/stderr as it arrives (live output). */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

export interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** Stopped, but a process of the command runs as another user (root, through pkexec) and stays. */
  rootLeft: boolean;
  /** The limit that was in force at the end, in ms. */
  timeoutMs?: number;
  error?: string;
}

/**
 * Arguments for the Linux shell. `-c` runs non-interactively and without a login, so
 * rc/profile files (`.bashrc`, `.zshrc`, `.profile`) are not loaded.
 */
export function unixShellArgs(command: string): string[] {
  return ["-c", command];
}

/** UTF-8 in and out (the default is the OEM code page), and no progress bars in the output. */
const POWERSHELL_PREFIX =
  "[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false;$OutputEncoding=[Console]::OutputEncoding;$ProgressPreference='SilentlyContinue'";

/** Last line of the command's block, since `$?` does not come out of it. Hidden from error messages. */
const POWERSHELL_STATUS = "\n$SfOk=$?";

/**
 * Leaves with the code of the last command, as `sh -c` does: PowerShell alone turns any failure
 * into 1. With `2>&1`, 5.1 takes a program that wrote to stderr as failed even if it left with 0.
 */
const POWERSHELL_SUFFIX =
  "if ($SfOk -eq $false) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; if ($Error.Count -and $Error[0].FullyQualifiedErrorId -like 'NativeCommandError*') { exit 0 }; exit 1 }";

/**
 * Arguments for PowerShell: no profile (the counterpart of not loading `.bashrc`) and nobody to
 * answer a question. The policy is only for this process: without it `npm` and others, which are
 * `.ps1` files, do not run on a Windows as it comes. The command goes in a block of its own: an
 * error message quotes the script it is in, and a syntax error comes out already in UTF-8.
 */
export function powershellArgs(command: string): string[] {
  // To PowerShell the typographic quotes also end a string.
  const quoted = command.replace(/['\u2018-\u201b]/g, "$&$&");
  const script = `${POWERSHELL_PREFIX}\n. ([ScriptBlock]::Create('${quoted}${POWERSHELL_STATUS}'))\n${POWERSHELL_SUFFIX}`;
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script];
}

/**
 * Whether a process of the group really runs as root. A `pkexec` still asking for the password
 * does not count: it is setuid, but its real user is the one who called it.
 */
export function hasRootProcess(pgid: number): boolean {
  if (isWindows()) return false; // no pkexec there
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      // The name (2nd field) may hold spaces and parentheses: the group is the 3rd after it.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) !== pgid) continue;
      if (/^Uid:\s+0\s/m.test(readFileSync(`/proc/${pid}/status`, "utf8"))) return true;
    } catch {
      /* the process ended meanwhile */
    }
  }
  return false;
}

/** Whether the process group still exists but belongs to another user, who alone can end it. */
function groupIsOutOfReach(pid: number | undefined): boolean {
  if (!pid || isWindows()) return false;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Runs a command in `$SHELL -c` (PowerShell on Windows) and kills the whole process tree on timeout/abort.
 * Returns the child handle for external control.
 */
export function startShell(command: string, opts: ShellOptions = {}): { child: ChildProcess; done: Promise<ShellResult> } {
  return startProgram(getDefaultShell(), isWindows() ? powershellArgs(command) : unixShellArgs(command), opts);
}

function startProgram(file: string, args: string[], opts: ShellOptions): { child: ChildProcess; done: Promise<ShellResult> } {
  const maxBuffer = opts.maxBuffer ?? 10 * 1024 * 1024;
  const child = spawnTree(file, args, {
    cwd: opts.cwd,
    env: withoutSecrets(opts.env ?? process.env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  trackGroup(runningGroups, child.pid);

  const done = new Promise<ShellResult>((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    let aborted = false;
    let error: string | undefined;
    let settled = false;

    // A descendant that could not be killed (running as root through pkexec, or in another
    // process group) keeps the pipes open, and "close" would only come when it ends.
    const kill = () => {
      void killProcessTree(child).then(() => {
        setTimeout(() => {
          if (settled) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          finish(child.exitCode);
        }, PIPE_GRACE_MS);
      });
    };

    const collect = (bucket: Buffer[], stream: "stdout" | "stderr", decoder = new StringDecoder("utf8")) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBuffer) {
        if (!error) error = `Saída excedeu o limite de ${maxBuffer} bytes`;
        kill();
        return;
      }
      bucket.push(chunk);
      if (opts.onOutput) {
        try {
          const text = decoder.write(chunk); // a letter may arrive in two chunks
          if (text) opts.onOutput(stream, text);
        } catch {
          /* a live-output listener must never break the command */
        }
      }
    };
    child.stdout?.on("data", collect(out, "stdout"));
    child.stderr?.on("data", collect(err, "stderr"));

    let limit = opts.timeout && opts.timeout > 0 ? opts.timeout : undefined;
    const expire = () => { timedOut = true; kill(); };
    let timer = limit === undefined ? undefined : setTimeout(() => {
      const extra = opts.extend ? opts.extend.timeout - limit! : 0;
      if (extra > 0 && child.pid && opts.extend!.when(child.pid)) {
        limit = opts.extend!.timeout;
        timer = setTimeout(expire, extra);
      } else expire();
    }, limit);
    const onAbort = () => { aborted = true; kill(); };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      // What a command that ended leaves behind on purpose (a daemon) goes on.
      if (child.pid) runningGroups.delete(child.pid);
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        stdout: Buffer.concat(out).toString("utf8").replace(/^\uFEFF/, ""),
        stderr: Buffer.concat(err).toString("utf8").replace(/^\uFEFF/, "").replace(/\r?\n\$SfOk=\$\?/g, ""),
        exitCode,
        timedOut,
        aborted,
        rootLeft: (timedOut || aborted) && groupIsOutOfReach(child.pid),
        ...(limit === undefined ? {} : { timeoutMs: limit }),
        error,
      });
    };
    child.on("error", (e) => { error = e.message; finish(null); });
    child.on("close", (code) => finish(code));
  });

  return { child, done };
}

export function runShell(command: string, opts: ShellOptions = {}): Promise<ShellResult> {
  return startShell(command, opts).done;
}

/** Like `runShell` for one program, without a shell: Windows PowerShell alone takes a second to open. */
export function runProgram(file: string, args: string[], opts: ShellOptions = {}): Promise<ShellResult> {
  return startProgram(file, args, opts).done;
}

/** Human-readable failure description, or undefined when the command succeeded. */
export function describeFailure(res: ShellResult, timeoutMs?: number): string | undefined {
  if (res.aborted) return "cancelado";
  if (res.timedOut) return `tempo limite de ${timeoutMs ?? "?"}ms excedido`;
  if (res.error) return res.error;
  if (res.exitCode !== 0) return `código de saída ${res.exitCode}`;
  return undefined;
}
