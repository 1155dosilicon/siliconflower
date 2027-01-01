export type ReasoningLevel = "none" | "low" | "medium" | "high" | "max" | "ultra";
export type Mode = "programação" | "sistema" | "plano";
import type { TokenWeights } from "./turn-limits.js";

/** Wire protocol used to talk to the provider: only Anthropic Messages, on Alibaba Model Studio. */
export type ProviderId = "anthropic-messages";
export const PROVIDER_IDS: ProviderId[] = ["anthropic-messages"];

/** Model used by each role: the main loop, subagents and semantic compaction. */
export interface ModelProfiles {
  main?: string;
  subagent?: string;
  compaction?: string;
}

/** Permission rules (allow/ask/deny) matched by tool, shell command, path or MCP server. */
export interface PermissionRules {
  allow?: string[];
  ask?: string[];
  deny?: string[];
}

export type McpTransport = "stdio" | "http" | "sse";

/** Basic OAuth for remote MCP servers: a static token or the client-credentials grant. */
export interface McpOAuthConfig {
  /** Static bearer token; when set, no token request is made. */
  accessToken?: string;
  /** Token endpoint for `grant_type=client_credentials`. */
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
}

/** A server started here and reached by stdio (`command`), or a remote one by HTTP (`url`). */
export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Working directory for stdio servers (default: current process cwd). */
  cwd?: string;
  /** Streamable HTTP endpoint, e.g. https://exemplo.com/mcp. */
  url?: string;
  headers?: Record<string, string>;
  /** Per-call timeout in ms (default: 300_000; bounded to 5_000..1_800_000). */
  timeoutMs?: number;
  /** Disable a configured server without removing it from config.json. Default: true. */
  enabled?: boolean;
  /** Transport kind; inferred from `url`/`command` when absent. `sse` uses the legacy SSE client. */
  transport?: McpTransport;
  /** Alias of `transport` accepted from `.mcp.json` files. */
  type?: McpTransport;
  /** Basic OAuth settings for HTTP/SSE servers (static token or client credentials). */
  oauth?: McpOAuthConfig;
  /** File-system roots advertised to this server; default: the workspace root. */
  roots?: string[];
  /** Always send this server's tool schemas, even when deferred loading is active. */
  eager?: boolean;
  /** Only these tools (original or qualified names) are exposed by the server. */
  allowedTools?: string[];
  /** These tools (original or qualified names) are hidden by the server. */
  disabledTools?: string[];
  /** Allow this server to ask the client for sampling (`sampling/createMessage`). Default: true. */
  sampling?: boolean;
}

/** Price of one model in currency per 1 million tokens (config.json `prices`). */
export interface ModelPrice {
  input?: number;
  output?: number;
  cacheHit?: number;
  /** Input written to the prompt cache; the `input` price when absent. */
  cacheWrite?: number;
  currency?: string;
}

/** Model or prefix -> price. The longest matching key wins. */
export type PriceTable = Record<string, ModelPrice>;

export interface AppConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  /** Kept only for compatibility with old config.json files; the only protocol is Anthropic Messages. */
  provider?: ProviderId;
  /** Per-role model overrides (`main`, `subagent`, `compaction`). */
  modelProfiles?: ModelProfiles;
  /** Granular tool permissions (`allow`/`ask`/`deny`). */
  permissions?: PermissionRules;
  /** Skip all tool permission prompts and rules (use with caution). */
  bypassPermissions?: boolean;
  reasoning: ReasoningLevel;
  mode?: Mode;
  system?: string;
  /** Tokens one request may use (system prompt, tool schemas and history). Default: 90000. */
  contextTokens?: number;
  /** Tool steps of one turn before asking the user whether to go on; 0 never asks. Default: 150. */
  askAfterSteps?: number;
  /** Cost the turn may reach before asking; 0 never asks. Default: 8M. Input is weighted. */
  askAfterTokens?: number;
  /**
   * How input and cached input weigh against `askAfterTokens`. `{ prefill: 1, cacheHit: 1 }`
   * counts the raw sum the provider reports; the defaults make it a cost (see `turn-limits.ts`).
   */
  tokenWeights?: TokenWeights;
  /** Minutes of one turn before asking; 0 never asks. Default: 60. */
  askAfterMinutes?: number;
  mcpServers?: Record<string, McpServerConfig>;
  hooks?: {
    preTool?: string;
    postTool?: string;
    onEdit?: string;
    onCommand?: string;
    onSessionStart?: string;
    onSessionEnd?: string;
    onPromptSubmit?: string;
    onCompact?: string;
    onTurnEnd?: string;
  };
  /** Optional per-model prices for `/cost` and `run --json` (no network lookup). */
  prices?: PriceTable;
}

export type MediaKind = "image" | "audio" | "video" | "document";

export interface MediaAttachment {
  kind: MediaKind;
  path: string;
  mime: string;
  /** Base64, kept only in memory and only while it may still be sent. */
  data?: string;
  /** Video only. */
  fps?: number;
  /** The provider refused this file: tells the model it never received the content. */
  rejected?: boolean;
}

/** A thinking block exactly as the provider sent it. */
export type ThinkingBlock = { type: "thinking"; thinking: string; signature: string } | { type: "redacted_thinking"; data: string };

export interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  /** Text of the thinking: for the screen, and to rebuild the block when `thinkingBlocks` is absent. */
  reasoning?: string;
  /** Only when the text is not enough (signature, hidden thinking, several blocks): sent back untouched. */
  thinkingBlocks?: ThinkingBlock[];
  toolName?: string;
  toolCallId?: string;
  toolCalls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  /** Files sent with a user message: `tool` messages only carry text in these APIs. */
  media?: MediaAttachment[];
  /** Injected while the turn was running (steering): never a turn boundary. */
  steering?: boolean;
}

export interface ToolResult {
  result: string;
  isError: boolean;
  media?: MediaAttachment[];
}

export interface TodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
  priority: "high" | "medium" | "low";
}

/** Why a turn stopped before its final answer. ASCII: it goes into `run --json`. */
export type LimitReason = "steps" | "tokens" | "time" | "loop";

export type StreamEvent =
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; args: string }
  | { type: "tool_result"; id: string; name: string; result: string; isError: boolean }
  /** Live output of a running tool (e.g. `execute_command` stdout/stderr tail). */
  | { type: "tool_output"; name: string; text: string }
  /** The history was compacted (semantic summary or deterministic compression). */
  | { type: "compact"; mode: "semantic" | "deterministic"; dropped: number }
  /** Progress notification of a running tool (e.g. MCP `notifications/progress`). */
  | { type: "tool_progress"; name: string; progress: number; total?: number; message?: string }
  | { type: "usage"; totalTokens?: number; promptTokens?: number; completionTokens?: number; cachedTokens?: number; cacheWriteTokens?: number }
  | { type: "error"; message: string }
  /**
   * The step is being requested again (the connection dropped, or the response was only thinking):
   * drop the text and thinking received since the last `step`. `message` says why, for the status.
   */
  | { type: "retry"; message: string }
  /**
   * A finished tool step: the assistant message with its calls, a result for each call and the
   * media attachment, if any. Always complete, so it can be kept even if the turn fails later.
   */
  | { type: "step"; messages: ChatMessage[] }
  /**
   * The turn stopped at a limit (`askAfter*` or a loop) before a final answer. Comes right
   * before `done`; `done.content` then holds the summary written without tools.
   */
  | { type: "limit"; reason: LimitReason; steps: number; tokens: number; elapsedMs: number; detail?: string }
  /** `messages` holds the messages produced in this turn (tool calls, tool results, final answer).
   * `history`, when present, is the full API history after the turn (used when semantic compaction
   * replaced the older turns during the turn). `incomplete` says why the final answer was cut off
   * (connection closed, output limit): the text is kept, but the turn did not really finish. */
  | { type: "done"; content: string; reasoning: string; messages?: ChatMessage[]; history?: ChatMessage[]; incomplete?: string };

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpTool {
  server: string;
  name: string;
  originalName?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  /** Safe to run at the same time as other read-only calls (native tools or MCP `readOnlyHint`). */
  concurrencySafe?: boolean;
}

export const REASONING_LEVELS: ReasoningLevel[] = ["none", "low", "medium", "high", "max", "ultra"];
