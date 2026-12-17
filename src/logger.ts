import { join } from "node:path";
import { appendFile, readFile, writeFile, stat } from "node:fs/promises";
import { ensureDir, getGlobalDataDir } from "./fs-util.js";

const LOG_DIR = join(getGlobalDataDir(), "logs");
const LOG_FILE = join(LOG_DIR, "siliconflower.log");
const MAX_BYTES = 200 * 1024; // 200 KB (~1,500 lines max)

export type LogLevel = "info" | "tool" | "warn" | "error" | "ok";

let ensured = false;
/** Serializes rotation and append: a rotation can never overwrite a concurrent log line. */
let queue: Promise<void> = Promise.resolve();

async function ensure() {
  if (ensured) return;
  try {
    await ensureDir(LOG_DIR);
    ensured = true;
  } catch {
    // Transient failure (permissions, AV lock, full disk): don't mark as ensured,
    // so the next log() call retries instead of silently disabling logging forever.
  }
}

async function rotateIfNeeded() {
  try {
    const st = await stat(LOG_FILE).catch(() => null);
    if (st && st.size > MAX_BYTES) {
      const old = await readFile(LOG_FILE, "utf8").catch(() => "");
      const lines = old.split("\n").filter(Boolean);
      // Keep last 500 lines during rotation
      const trimmed = lines.slice(-500).join("\n") + "\n";
      await writeFile(LOG_FILE, trimmed, "utf8");
    }
  } catch {
    /* rotation best-effort */
  }
}

function stamp(): string {
  return new Date().toISOString().replace("T", " ").replace("Z", "");
}

/**
 * Commands and tool arguments are logged, and they may carry credentials (a curl with a
 * token, an export of a key). Hides the values that look like one; the rest stays readable.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, "$1 ***")
    .replace(/\b(sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{12,}/g, "$1-***")
    .replace(/((?:api[_-]?key|apikey|token|secret|senha|password|passwd|authorization)[A-Za-z0-9_]*["']?\s*[=:]\s*["']?)(?!\*\*\*)[^\s"'&,;]{6,}/gi, "$1***")
    .replace(/(:\/\/[^\s\/:@]+:)[^\s\/@]+@/g, "$1***@");
}

export async function log(level: LogLevel, msg: string): Promise<void> {
  const tag = level.toUpperCase().padEnd(5);
  const line = `[${stamp()}] ${tag} ${redactSecrets(msg)}\n`;
  const task = queue.then(async () => {
    await ensure();
    await rotateIfNeeded();
    try {
      await appendFile(LOG_FILE, line, "utf8");
    } catch {
      /* logging must never crash the app */
    }
  });
  // A failed write must not break the queue for the following calls.
  queue = task.catch(() => {});
  await task;
}

export function logFile(): string {
  return LOG_FILE;
}

export interface TailLogsOptions {
  lines?: number;
  level?: LogLevel | string;
  search?: string;
}

export async function tailLogs(opts: number | TailLogsOptions = 50): Promise<string> {
  const options: TailLogsOptions = typeof opts === "number" ? { lines: opts } : opts;
  const maxLines = options.lines ?? 50;

  try {
    const raw = await readFile(LOG_FILE, "utf8");
    let lines = raw.split("\n").filter(Boolean);

    if (options.level) {
      const levelUpper = options.level.toUpperCase();
      lines = lines.filter((line) => line.includes(`] ${levelUpper}`));
    }

    if (options.search) {
      const q = options.search.toLowerCase();
      lines = lines.filter((line) => line.toLowerCase().includes(q));
    }

    if (lines.length === 0) {
      return "(nenhum log encontrado com os filtros fornecidos)";
    }

    return lines.slice(-maxLines).join("\n");
  } catch {
    return "(sem logs)";
  }
}

export async function clearLogs(): Promise<void> {
  try {
    await writeFile(LOG_FILE, "", "utf8");
  } catch {
    /* best effort */
  }
}
