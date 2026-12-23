import { resolve } from "node:path";
import { settleWithin } from "./abort.js";
import { McpManager, type McpConnectFailure } from "./mcp.js";
import { LspManager } from "./services/lsp.js";
import type { McpServerConfig } from "./types.js";

/** How long a session waits for a server that had failed; past it, the attempt goes on behind. */
const RETRY_WAIT_MS = 3_000;

export interface EnsureMcpResult {
  /** True when this call connected the servers; false when warm connections were reused. */
  connected: boolean;
  tools: number;
  failures: McpConnectFailure[];
}

export function configKey(servers: Record<string, McpServerConfig>): string {
  const sorted = Object.keys(servers)
    .sort()
    .map((name) => [name, servers[name]] as const);
  return JSON.stringify(sorted);
}

/**
 * Reusable runtime of one workspace (one cwd): today it owns the warm MCP manager, so a front
 * end that handles several turns in the same process — `siliconflower mcp`, or a host that
 * creates one AgentSession per request — pays the MCP cold start only once. Sessions attach
 * to it, subscribe to its McpManager and share the connections; the runtime itself is closed
 * by whoever created it.
 */
export class WorkspaceRuntime {
  readonly cwd: string;
  readonly mcp: McpManager;
  /** Native LSP servers, spawned lazily on the first post-edit diagnostics query. */
  readonly lsp: LspManager;
  private serversKey: string | undefined;
  private started = false;
  private closed = false;
  /** Serializes ensureMcp calls: two sessions starting together must not connect twice. */
  private queue: Promise<void> = Promise.resolve();

  constructor(cwd: string) {
    this.cwd = resolve(cwd);
    this.mcp = new McpManager(this.cwd);
    this.lsp = new LspManager(this.cwd);
  }

  /**
   * Connects the MCP servers once. Later calls with the same servers (even from another
   * session on the same workspace) reuse the warm connections instead of spawning them again;
   * a different server set reconnects (McpManager.connectAll closes the old servers first).
   * Servers that had failed are tried again: the process may live for days after the failure.
   * `chosen`: servers the session turned on or off, applied over the config when connecting.
   */
  ensureMcp(servers: Record<string, McpServerConfig>, chosen?: ReadonlyMap<string, boolean>): Promise<EnsureMcpResult> {
    const run = this.queue.then(() => this.ensureMcpNow(servers, chosen));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async ensureMcpNow(servers: Record<string, McpServerConfig>, chosen?: ReadonlyMap<string, boolean>): Promise<EnsureMcpResult> {
    if (this.closed) return { connected: false, tools: 0, failures: [] };
    const key = configKey(servers);
    if (this.started && this.serversKey === key) {
      if (this.mcp.connectFailures().length) await settleWithin(this.mcp.retryFailed(), RETRY_WAIT_MS);
      return { connected: false, tools: this.mcp.allTools().length, failures: this.mcp.connectFailures() };
    }
    const wanted = Object.fromEntries(
      Object.entries(servers).map(([name, cfg]) => [name, chosen?.has(name) ? { ...cfg, enabled: chosen.get(name)! } : cfg])
    );
    const tools = await this.mcp.connectAll(wanted);
    this.serversKey = key;
    this.started = true;
    return { connected: true, tools: tools.length, failures: this.mcp.connectFailures() };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.started = false;
    this.serversKey = undefined;
    await Promise.allSettled([this.mcp.close(), this.lsp.close()]);
  }
}
