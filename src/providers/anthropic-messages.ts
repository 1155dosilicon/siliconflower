import Anthropic from "@anthropic-ai/sdk";
import type { AppConfig, ChatMessage, McpTool, ThinkingBlock } from "../types.js";
import { keepsReasoning } from "../reasoning.js";
import { mediaTransportFor, userContent } from "../services/media.js";

/**
 * Anthropic Messages (`POST {baseURL}/v1/messages`), the only protocol spoken with Alibaba: the
 * client, the conversion of the internal history and the reading of the usage.
 */

/** The SDK refuses a large non-streaming `max_tokens` unless the timeout is explicit. */
export const ONE_SHOT_TIMEOUT_MS = 600_000;

/** Fixed: the SDK's own moves with each release, and this is the format Alibaba answers in. */
export const API_VERSION = "2023-06-01";

const SENT_HEADERS = ["accept", "content-type", "user-agent"];

/**
 * The SDK also reads `ANTHROPIC_CUSTOM_HEADERS` from the environment. It belongs to whoever uses
 * Claude on the same machine and may hold a credential, so only the headers of this API go out.
 */
function fetchWithKey(apiKey: string): typeof fetch {
  return async (input, init) => {
    const given = new Headers(init?.headers);
    const headers = new Headers({ Authorization: `Bearer ${apiKey}`, "anthropic-version": API_VERSION });
    for (const name of SENT_HEADERS) {
      const value = given.get(name);
      if (value !== null) headers.set(name, value);
    }
    try {
      return await fetch(input, { ...init, headers });
    } catch (err) {
      if (init?.signal?.aborted) throw err;
      // When the error or its cause reads "timeout", the SDK replaces it with one that has no
      // cause, and a connection that did not open was neither repeated nor explained. One level
      // deeper, the reason survives.
      throw new Error("fetch failed", { cause: err });
    }
  };
}

export function createClient(config: Pick<AppConfig, "baseURL" | "apiKey">): Anthropic {
  return new Anthropic({
    baseURL: config.baseURL,
    // Explicit, so that the SDK does not look for an Anthropic key in the environment.
    authToken: config.apiKey,
    fetch: fetchWithKey(config.apiKey),
    // Retries are ours (`isTransientFailure`): the SDK's own would multiply them and ignore the
    // `Retry-After` the provider sends. The idle timeout is ours too (`withIdleTimeout`).
    maxRetries: 0,
    streamIdleTimeout: null,
    // The SDK logs to the console, and in `siliconflower mcp` the stdout is the protocol.
    logLevel: "off",
  });
}

export interface BuildMessagesOptions {
  /** Send the thinking of earlier assistant messages back (default: the known families). */
  echoReasoning?: boolean;
  /** Mark the system prompt and the end of the history for the prompt cache (the agent loop). */
  cache?: boolean;
}

export interface BuiltMessages {
  system?: Anthropic.TextBlockParam[];
  messages: Anthropic.MessageParam[];
}

type Block = Anthropic.ContentBlockParam;

const CACHE_MARK = { cache_control: { type: "ephemeral" } } as const;
/**
 * User messages marked at the end of the history: the last one writes the cache, and the one
 * before it is where the previous request wrote. The provider looks back only 20 blocks from a
 * mark, which a step with many parallel calls exceeds. With the system prompt, 3 of the 4 allowed.
 */
const CACHED_USER_MESSAGES = 2;

/**
 * The thinking of an assistant message as it goes back. Blocks received with a signature return
 * untouched; the others (and the conversations saved before this protocol) have only the text,
 * which is what the provider itself sends: a block with an empty signature.
 */
function thinkingOf(message: ChatMessage): Block[] {
  if (message.thinkingBlocks?.length) return message.thinkingBlocks.map((block) => ({ ...block }));
  return message.reasoning ? [{ type: "thinking", thinking: message.reasoning, signature: "" }] : [];
}

/** The fields that keep a response's thinking in the history; blocks only when the text is not enough. */
export function reasoningFields(text: string, blocks: ThinkingBlock[]): Pick<ChatMessage, "reasoning" | "thinkingBlocks"> {
  const plain = blocks.length <= 1 && blocks.every((block) => block.type === "thinking" && !block.signature);
  return { reasoning: text, ...(plain ? {} : { thinkingBlocks: blocks }) };
}

function toolInput(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function assistantBlocks(message: ChatMessage, echoReasoning: boolean): Block[] {
  return [
    ...(echoReasoning ? thinkingOf(message) : []),
    ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
    ...(message.toolCalls ?? []).map((call) => ({
      type: "tool_use" as const,
      id: call.id,
      name: call.function.name,
      input: toolInput(call.function.arguments),
    })),
  ];
}

function markEnd(message: Anthropic.MessageParam): void {
  const blocks = message.content as Block[];
  // Files are not on the list of blocks that take a mark.
  const types = blocks.map((block) => block.type);
  const at = Math.max(types.lastIndexOf("text"), types.lastIndexOf("tool_result"));
  if (at >= 0) blocks[at] = { ...blocks[at], ...CACHE_MARK } as Block;
}

export function buildMessages(config: AppConfig, history: ChatMessage[], opts: BuildMessagesOptions = {}): BuiltMessages {
  const echoReasoning = opts.echoReasoning ?? keepsReasoning(config.model);
  const transport = mediaTransportFor(config);
  const messages: Anthropic.MessageParam[] = [];
  // The results of one step go in a single user message, followed by the files and adjustments
  // that came after them.
  const add = (role: "user" | "assistant", blocks: Block[]) => {
    if (!blocks.length) return;
    const last = messages.at(-1);
    if (last?.role === role) (last.content as Block[]).push(...blocks);
    else messages.push({ role, content: blocks });
  };
  // compressHistory may drop the assistant message that a tool result answers; an orphan result
  // makes the API reject the request, so skip those.
  const knownCallIds = new Set(history.flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []).map((call) => call.id) : [])));
  for (const message of history) {
    if (message.role === "user") {
      add("user", userContent(message, transport) as unknown as Block[]);
    } else if (message.role === "assistant") {
      add("assistant", assistantBlocks(message, echoReasoning));
    } else {
      if (message.toolCallId && !knownCallIds.has(message.toolCallId)) continue;
      add("user", [{ type: "tool_result", tool_use_id: message.toolCallId ?? message.toolName ?? "call", content: message.content }]);
    }
  }
  if (opts.cache) messages.filter((m) => m.role === "user").slice(-CACHED_USER_MESSAGES).forEach(markEnd);
  return {
    ...(config.system ? { system: [{ type: "text", text: config.system, ...(opts.cache ? CACHE_MARK : {}) }] } : {}),
    messages,
  };
}

export function buildTools(tools: McpTool[]): Anthropic.Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description ?? `MCP tool from "${t.server}"`,
    input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
  }));
}

export interface RequestUsage {
  /** The whole input: new, read from the cache and written to it. */
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
}

type WireUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};

/** `input_tokens` leaves out what the cache read or wrote: the size of the request is the sum. */
export function readUsage(usage: WireUsage): RequestUsage {
  const cached = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  return { input: (usage.input_tokens ?? 0) + cached + cacheWrite, output: usage.output_tokens ?? 0, cached, cacheWrite };
}

/** The text of a non-streaming response, without the thinking. */
export function responseText(message: { content?: { type: string }[] | null }): string {
  return (message.content ?? [])
    .map((block) => (block.type === "text" ? ((block as { text?: string }).text ?? "") : ""))
    .join("")
    .trim();
}
