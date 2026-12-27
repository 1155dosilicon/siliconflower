import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { settleWithin } from "./abort.js";
import { programExists } from "./platform.js";
import { killProcessTree, killTreeNow, processGroupAlive, spawnTree } from "./shell.js";

/** After stdin closes, how long a server has to leave by itself before being killed. */
const EXIT_GRACE_MS = 2_000;
/** After the server exits, how long its last output may take to arrive. */
const DRAIN_GRACE_MS = 300;

/** Process groups of running servers: whatever way this process exits, they are ended too. */
const liveGroups = new Set<number>();
let exitHookInstalled = false;

function killLiveGroups(): void {
  for (const pid of liveGroups) killTreeNow(pid);
}

export interface StdioServerParams {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

/**
 * MCP over the stdin/stdout of a child process. Differs from the SDK's StdioClientTransport in
 * two ways: the server runs in its own process group, so a wrapper (`sh -c`, `npx`) does not
 * leave the real server behind, and the connection ends when the server exits, even if a process
 * it started still holds the pipe (a pending call would wait for that process).
 */
export class StdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  /** Readable before start(), so no early line is lost. */
  readonly stderr = new PassThrough();
  private child: ChildProcess | undefined;
  private readonly buffer = new ReadBuffer();
  private exited: Promise<void> = Promise.resolve();
  private ended = false;
  private closing: Promise<void> | undefined;

  constructor(private readonly params: StdioServerParams) {}

  start(): Promise<void> {
    if (this.child) throw new Error("StdioTransport já iniciado");
    const missing = () => new Error(`programa não encontrado: ${this.params.command}`);
    if (!programExists(this.params.command, this.params.env, this.params.cwd)) {
      this.end();
      return Promise.reject(missing());
    }
    return new Promise<void>((resolve, reject) => {
      const child = spawnTree(this.params.command, this.params.args, {
        cwd: this.params.cwd,
        env: this.params.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.child = child;
      const pid = child.pid;
      if (pid) {
        if (!exitHookInstalled) {
          exitHookInstalled = true;
          process.on("exit", killLiveGroups);
        }
        liveGroups.add(pid);
      }
      this.exited = new Promise<void>((done) => {
        child.once("exit", () => {
          // Something it started may remain: the group is then kept until close().
          if (pid && !processGroupAlive(pid)) liveGroups.delete(pid);
          done();
          setTimeout(() => this.end(), DRAIN_GRACE_MS).unref();
        });
        child.once("error", () => done());
      });
      child.once("spawn", () => resolve());
      child.once("error", (cause: NodeJS.ErrnoException) => {
        // A folder that does not exist gives the same code.
        const error = cause.code === "ENOENT" && existsSync(this.params.cwd) ? missing() : cause;
        reject(error);
        this.onerror?.(error);
        this.end();
      });
      child.once("close", () => this.end());
      child.stdin!.on("error", (error) => this.onerror?.(error));
      child.stdout!.on("error", (error) => this.onerror?.(error));
      child.stdout!.on("data", (chunk: Buffer) => this.read(chunk));
      child.stderr!.pipe(this.stderr);
    });
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const stdin = this.child?.stdin;
      if (!stdin || this.ended || this.closing) return reject(new Error("Not connected"));
      stdin.write(serializeMessage(message), (error) => (error ? reject(error) : resolve()));
    });
  }

  /** Closes stdin, waits for the server to leave and ends whatever is left of its group. */
  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    const child = this.child;
    if (child?.pid) {
      try { child.stdin?.end(); } catch { /* already closed */ }
      await settleWithin(this.exited, EXIT_GRACE_MS);
      if (processGroupAlive(child.pid)) await killProcessTree(child);
      liveGroups.delete(child.pid);
    }
    this.end();
  }

  private read(chunk: Buffer): void {
    if (this.ended) return;
    try {
      this.buffer.append(chunk);
    } catch (error) {
      this.onerror?.(error as Error);
      void this.close();
      return;
    }
    for (;;) {
      try {
        const message = this.buffer.readMessage();
        if (message === null) return;
        this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error as Error); // a line that is not JSON-RPC: skipped
      }
    }
  }

  /** The connection is over: told once, whichever of exit, close or close() comes first. */
  private end(): void {
    if (this.ended) return;
    this.ended = true;
    this.buffer.clear();
    this.child?.stdout?.destroy();
    this.child?.stderr?.destroy();
    this.stderr.end();
    this.onclose?.();
  }
}
