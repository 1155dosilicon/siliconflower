import { readdirSync, readFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { getDefaultShell } from "./platform.js";

const KILL_GRACE_MS = 2000;
const KILL_POLL_MS = 50;
/** After the kill, how long to wait for the output pipes to close by themselves. */
const PIPE_GRACE_MS = 300;

/** Whether any process of the group led by `pid` still exists. */
export function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Kills a process and all of its descendants. The shell is spawned as a process-group leader
 * (`detached: true`), so signalling the negative PID reaches every descendant; SIGKILL follows
 * if the group outlives SIGTERM. Resolves when the group is gone.
 */
export function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return Promise.resolve();
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try { child.kill(sig); } catch { /* already gone */ }
    }
  };
  signalGroup("SIGTERM");
  const deadline = Date.now() + KILL_GRACE_MS;
  return new Promise((resolve) => {
    const check = () => {
      if (!processGroupAlive(pid)) return resolve();
      if (Date.now() >= deadline) {
        signalGroup("SIGKILL");
        return resolve();
      }
      setTimeout(check, KILL_POLL_MS);
    };
    check();
  });
}

/** Environment variables that hold secrets of siliconflower itself: never passed to child processes. */
export const SECRET_ENV_NAMES = ["SILICONFLOWER_API_KEY"] as const;

/**
 * Copy of `env` without siliconflower's own secrets, so a command run by the model (or a hook,
 * or an MCP server) cannot print the API key with `echo $SILICONFLOWER_API_KEY`.
 */
export function withoutSecrets(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const secret = new Set<string>(SECRET_ENV_NAMES);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (!secret.has(k)) out[k] = v;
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

/**
 * Whether a process of the group really runs as root. A `pkexec` still asking for the password
 * does not count: it is setuid, but its real user is the one who called it.
 */
export function hasRootProcess(pgid: number): boolean {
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
  if (!pid) return false;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Runs a command in `$SHELL -c` and kills the whole process tree on timeout/abort.
 * Returns the child handle for external control.
 */
export function startShell(
  command: string,
  opts: ShellOptions = {}
): { child: ChildProcess; done: Promise<ShellResult> } {
  const maxBuffer = opts.maxBuffer ?? 10 * 1024 * 1024;
  const child = spawn(getDefaultShell(), unixShellArgs(command), {
    cwd: opts.cwd,
    env: withoutSecrets(opts.env ?? process.env),
    // New process group so killProcessTree can signal every descendant.
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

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

    const collect = (bucket: Buffer[], stream: "stdout" | "stderr") => (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBuffer) {
        if (!error) error = `Saída excedeu o limite de ${maxBuffer} bytes`;
        kill();
        return;
      }
      bucket.push(chunk);
      if (opts.onOutput) {
        try {
          opts.onOutput(stream, chunk.toString("utf8"));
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
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        stdout: Buffer.concat(out).toString("utf8").replace(/^\uFEFF/, ""),
        stderr: Buffer.concat(err).toString("utf8").replace(/^\uFEFF/, ""),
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

/** Human-readable failure description, or undefined when the command succeeded. */
export function describeFailure(res: ShellResult, timeoutMs?: number): string | undefined {
  if (res.aborted) return "cancelado";
  if (res.timedOut) return `tempo limite de ${timeoutMs ?? "?"}ms excedido`;
  if (res.error) return res.error;
  if (res.exitCode !== 0) return `código de saída ${res.exitCode}`;
  return undefined;
}
