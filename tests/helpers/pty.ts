import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { stripAnsi } from "../../src/cli/ansi.js";

/**
 * Minimal PTY driver without new dependencies: runs the command under `script -qefc`
 * (util-linux), so the child sees a real terminal (isTTY, raw mode, window size).
 */

function detectScript(): { available: boolean; reason: string } {
  if (process.platform !== "linux") return { available: false, reason: "script (util-linux) só existe no Linux" };
  try {
    const probe = spawnSync("script", ["--version"], { encoding: "utf8", timeout: 5000 });
    if (probe.status === 0 && /util-linux/i.test(`${probe.stdout ?? ""}${probe.stderr ?? ""}`)) return { available: true, reason: "" };
    return { available: false, reason: "script do util-linux não encontrado" };
  } catch {
    return { available: false, reason: "script do util-linux não encontrado" };
  }
}

const detection = detectScript();
export const PTY_AVAILABLE = detection.available;
export const PTY_SKIP_REASON = detection.reason;

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

export interface PtyOptions {
  /** Command and arguments to run under the pseudo-terminal. */
  command: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
}

export interface PtyProcess {
  /** Everything printed so far, with ANSI sequences removed. */
  text: () => string;
  /** Waits until `pattern` appears in the cleaned output. */
  waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<string>;
  /** Sends raw bytes (keys) to the terminal. */
  send: (data: string) => void;
  exitCode: () => number | null;
  waitExit: (timeoutMs?: number) => Promise<number | null>;
  /** Ends the process if it is still running. */
  close: () => Promise<void>;
}

export function startPty(opts: PtyOptions): PtyProcess {
  const commandLine = opts.command.map(shellQuote).join(" ");
  const child: ChildProcess = spawn("script", ["-qefc", commandLine, "/dev/null"], {
    cwd: opts.cwd,
    env: { ...process.env, TERM: "xterm-256color", ...opts.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let raw = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    raw += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdin?.on("error", () => {});

  let code: number | null = null;
  let resolveExit: ((value: number | null) => void) | undefined;
  const exitOnce = new Promise<number | null>((resolve) => {
    resolveExit = resolve;
  });
  child.on("exit", (exitCode) => {
    code = exitCode;
    resolveExit?.(exitCode);
  });
  child.on("error", () => {
    code = code ?? 1;
    resolveExit?.(code);
  });

  const text = (): string => stripAnsi(raw).replace(/\r/g, "");

  const waitFor = (pattern: RegExp, timeoutMs = 15_000): Promise<string> =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        const clean = text();
        if (pattern.test(clean)) return resolve(clean);
        if (code !== null) {
          return reject(
            new Error(
              `o processo saiu (código ${code}) antes de ${pattern}\n--- saída ---\n${clean.slice(-3000)}\n--- stderr ---\n${stripAnsi(stderr).slice(-1000)}`
            )
          );
        }
        if (Date.now() - started > timeoutMs) {
          return reject(new Error(`timeout esperando ${pattern}\n--- saída ---\n${clean.slice(-3000)}\n--- stderr ---\n${stripAnsi(stderr).slice(-1000)}`));
        }
        setTimeout(tick, 25);
      };
      tick();
    });

  const waitExit = (timeoutMs = 10_000): Promise<number | null> =>
    new Promise((resolve) => {
      if (code !== null) return resolve(code);
      const timer = setTimeout(() => resolve(null), timeoutMs);
      void exitOnce.then((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });

  return {
    text,
    waitFor,
    send: (data: string) => {
      if (code === null) child.stdin?.write(data);
    },
    exitCode: () => code,
    waitExit,
    close: async () => {
      if (code !== null) return;
      child.stdin?.end();
      child.kill("SIGTERM");
      const exited = await waitExit(2000);
      if (exited === null && code === null) {
        child.kill("SIGKILL");
        await waitExit(1000);
      }
    },
  };
}

/** Appends the skip reason to a test name when the environment has no `script`. */
export function ptyTestName(name: string): string {
  return PTY_AVAILABLE ? name : `${name} [pulado: ${PTY_SKIP_REASON}]`;
}
