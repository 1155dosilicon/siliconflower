import { resolve } from "node:path";
import { McpManager, type McpConnectFailure } from "./mcp.js";
import { LspManager } from "./services/lsp.js";
import type { McpServerConfig } from "./types.js";

export interface EnsureMcpResult {
  /** True when this call connected the servers; false when warm connections were reused. */
  connected: boolean;
  tools: number;
  failures: McpConnectFailure[];
}

function configKey(servers: Record<string, McpServerConfig>): string {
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
   */
  ensureMcp(servers: Record<string, McpServerConfig>): Promise<EnsureMcpResult> {
    const run = this.queue.then(() => this.ensureMcpNow(servers));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async ensureMcpNow(servers: Record<string, McpServerConfig>): Promise<EnsureMcpResult> {
    const key = configKey(servers);
    if (this.started && this.serversKey === key) {
      return { connected: false, tools: this.mcp.allTools().length, failures: this.mcp.connectFailures() };
    }
    const tools = await this.mcp.connectAll(servers);
    this.serversKey = key;
    this.started = true;
    return { connected: true, tools: tools.length, failures: this.mcp.connectFailures() };
  }

  async close(): Promise<void> {
    this.started = false;
    this.serversKey = undefined;
    await Promise.allSettled([this.mcp.close(), this.lsp.close()]);
  }
}
