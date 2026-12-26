import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServerConfig } from "../../src/types.js";
import { isWin } from "./processes.js";
import { TS, TS_LINE, sleep } from "./node.js";

/** How the fake server misbehaves; read again on every request, so a test can change it. */
export interface FakeMcpControl {
  hang?: string[];
  fail?: string[];
  slowMs?: Record<string, number>;
}

export interface FakeMcpServer {
  config: McpServerConfig;
  control(value: FakeMcpControl): void;
  /** Processes started so far, and the ones still running. */
  spawned(): number[];
  alive(): number[];
  kill(): void;
  cleanup(): void;
}

/**
 * A stdio MCP server (this same file, run as a program) with `tools` tools named t0, t1...
 * `die` exits in the middle of the call, leaving a process that holds its stdout. With `shell`,
 * the server is the child of a shell that waits for it (on Windows a .cmd, as `npx` is).
 */
export function fakeMcp(opts: { tools?: number; ignoreEof?: boolean; shell?: boolean } = {}): FakeMcpServer {
  const dir = mkdtempSync(join(tmpdir(), "sf-fake-mcp-"));
  const control = join(dir, "control.json");
  const pids = join(dir, "pids");
  writeFileSync(control, "{}");
  writeFileSync(pids, "");
  const script = join(dir, "server.cmd");
  if (opts.shell && isWin) writeFileSync(script, `@"${process.execPath}" ${TS_LINE} "${import.meta.filename}"\r\n`);
  const spawned = () => readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number);
  const alive = () => spawned().filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  const kill = () => { for (const pid of alive()) process.kill(pid, "SIGKILL"); };
  const env = { FAKE_MCP_DIR: dir, FAKE_MCP_TOOLS: String(opts.tools ?? 2), ...(opts.ignoreEof ? { FAKE_MCP_IGNORE_EOF: "1" } : {}) };
  return {
    config: opts.shell
      ? { ...(isWin ? { command: script, args: [] } : { command: "sh", args: ["-c", `"${process.execPath}" ${TS_LINE} "${import.meta.filename}"; true`] }), env }
      : { command: process.execPath, args: [...TS, import.meta.filename], env },
    control: (value) => writeFileSync(control, JSON.stringify(value)),
    spawned,
    alive,
    kill,
    cleanup: () => { kill(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function serve(dir: string): void {
  appendFileSync(join(dir, "pids"), `${process.pid}\n`);
  if (process.env.FAKE_MCP_IGNORE_EOF) setInterval(() => {}, 1_000);
  else process.stdin.on("end", () => process.exit(0));
  const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const names = [...Array.from({ length: Number(process.env.FAKE_MCP_TOOLS) }, (_, i) => `t${i}`), "die"];
  const handle = async (m: { id?: number; method: string; params: { name?: string; protocolVersion?: string } }) => {
    if (m.id === undefined) return;
    const { id } = m;
    const control = JSON.parse(readFileSync(join(dir, "control.json"), "utf8")) as FakeMcpControl;
    if (control.slowMs?.[m.method]) await sleep(control.slowMs[m.method]!);
    if (control.hang?.includes(m.method)) return;
    if (control.fail?.includes(m.method)) return send({ id, error: { code: -32603, message: `falha em ${m.method}` } });
    if (m.method === "initialize") {
      return send({ id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
    }
    if (m.method === "tools/list") return send({ id, result: { tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) } });
    if (m.method === "tools/call" && m.params.name === "die") {
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], { stdio: ["ignore", "inherit", "inherit"] });
      setTimeout(() => process.exit(3), 50);
      return;
    }
    send({ id, result: { content: [{ type: "text", text: String(process.pid) }] } });
  };
  let pending = "";
  process.stdin.on("data", (chunk) => {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const line of lines) if (line.trim()) void handle(JSON.parse(line));
  });
}

if (import.meta.main) serve(process.env.FAKE_MCP_DIR!);
