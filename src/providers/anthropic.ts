import type { ChatMessage, McpTool } from "../types.js";
import { httpError, ProviderHttpError, type ProviderHttpError as HttpError } from "./errors.js";
import { postStream, readSSE } from "./http.js";
import { parseToolArguments, runProviderStep, type AttemptGenerator, type RetryState } from "./retry.js";
import type { ProviderAdapter, ProviderStepRequest, StepResult } from "./types.js";

/** Endpoint of the Messages API: baseURL may or may not carry the `/v1` suffix. */
export function anthropicUrl(baseURL: string): string {
  const base = baseURL.replace(/\/+$/, "");
  return /\/v1$/.test(base) ? `${base}/messages` : `${base}/v1/messages`;
}

const CACHE_CONTROL = { type: "ephemeral" } as const;
const MAX_TOKENS = 65_536;

interface AnthropicBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  [key: string]: unknown;
}

function parseArgs(raw: string): Record<string, unknown> {
  return parseToolArguments(raw);
}

/**
 * Converts the internal history to Anthropic messages: tool results travel as user messages with
 * `tool_result` blocks right after the assistant `tool_use`, and consecutive same-role messages
 * are merged. Orphan tool results (whose call was compacted away) are skipped.
 */
export function toAnthropicMessages(messages: ChatMessage[]): { role: "user" | "assistant"; content: AnthropicBlock[] }[] {
  const knownCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.toolCalls) for (const c of m.toolCalls) knownCallIds.add(c.id);
  }
  const out: { role: "user" | "assistant"; content: AnthropicBlock[] }[] = [];
  const push = (role: "user" | "assistant", blocks: AnthropicBlock[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === "user") {
      const blocks: AnthropicBlock[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const media of m.media ?? []) {
        if (media.data && media.kind === "image") {
          blocks.push({ type: "image", source: { type: "base64", media_type: media.mime, data: media.data } });
        } else if (media.data && media.kind === "document") {
          blocks.push({ type: "document", source: { type: "base64", media_type: media.mime, data: media.data } });
        } else if (media.rejected) {
          blocks.push({ type: "text", text: `[anexo recusado: ${media.path}]` });
        } else if (media.data) {
          blocks.push({ type: "text", text: `[mídia não suportada pela API Anthropic (${media.kind}): ${media.path}]` });
        }
      }
      push("user", blocks);
    } else if (m.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      if (m.reasoning && m.thinkingSignature) {
        blocks.push({ type: "thinking", thinking: m.reasoning, signature: m.thinkingSignature });
      }
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const call of m.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input: parseArgs(call.function.arguments) });
      }
      push("assistant", blocks);
    } else {
      if (m.toolCallId && !knownCallIds.has(m.toolCallId)) continue;
      push("user", [{ type: "tool_result", tool_use_id: m.toolCallId ?? m.toolName ?? "call", content: m.content || "(sem saída)" }]);
    }
  }
  return out;
}

function anthropicTools(tools: McpTool[]): Record<string, unknown>[] {
  return tools.map((tool, index) => ({
    name: tool.name,
    description: tool.description ?? `MCP tool from "${tool.server}"`,
    input_schema: tool.inputSchema,
    // Explicit prompt-cache breakpoint on the last tool definition.
    ...(index === tools.length - 1 ? { cache_control: CACHE_CONTROL } : {}),
  }));
}

function thinkingBudget(reasoning: ProviderStepRequest["reasoning"], maxTokens: number): number | undefined {
  if (reasoning === "none") return undefined;
  const wanted = ({ low: 1024, medium: 2048, high: 4096, max: 8192, ultra: 12_288 } as const)[reasoning];
  if (maxTokens <= 2048) return undefined;
  return Math.max(1024, Math.min(wanted, maxTokens - 1024));
}

export function buildAnthropicRequest(req: ProviderStepRequest, state: RetryState): Record<string, unknown> {
  const system = req.system ?? req.config.system;
  const messages = toAnthropicMessages(req.messages);
  // Explicit cache breakpoint on the last content block of the conversation (prefix cache).
  const last = messages[messages.length - 1];
  if (last?.content.length) last.content[last.content.length - 1]!.cache_control = CACHE_CONTROL;
  const maxTokens = Math.min(state.outputLimit, MAX_TOKENS);
  const budget = thinkingBudget(req.reasoning, maxTokens);
  return {
    model: req.model,
    max_tokens: maxTokens,
    ...(system ? { system: [{ type: "text", text: system, cache_control: CACHE_CONTROL }] } : {}),
    messages,
    ...(req.tools.length ? { tools: anthropicTools(req.tools) } : {}),
    stream: true,
    ...(budget !== undefined ? { thinking: { type: "enabled", budget_tokens: budget } } : {}),
  };
}

function stopReasonToFinish(reason: string | null | undefined, hasTools: boolean): string | null {
  // Truncated output can cut a tool_use JSON in half: the step hit the output limit, not a
  // completed tool call.
  if (reason === "max_tokens") return "length";
  if (hasTools) return "tool_calls";
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
      return "stop";
    case "tool_use":
      return "tool_calls";
    default:
      return reason ?? null;
  }
}

async function* anthropicAttempt(req: ProviderStepRequest, state: RetryState): AttemptGenerator {
  const res = await postStream(
    anthropicUrl(req.config.baseURL),
    {
      "x-api-key": req.config.apiKey,
      "anthropic-version": "2023-06-01",
    },
    buildAnthropicRequest(req, state),
    req.signal,
    async (response) => {
      const err = await httpError(response);
      // Anthropic reports overload/rate limit in the body error.type with status codes too.
      return err;
    }
  );

  const blocks = new Map<number, { type: string; id?: string; name?: string; args: string; thinking?: string; signature?: string }>();
  const toolCalls: { id: string; name: string; args: string }[] = [];
  let content = "";
  let thinking = "";
  let signature = "";
  let stopReason: string | null = null;
  let usage: { input: number; cacheRead: number; cacheCreate: number; output: number } | undefined;

  for await (const data of readSSE(res.body!, req.signal)) {
    if (!data || data === "[DONE]") continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(event.type ?? "");
    if (type === "error") {
      const err = (event.error ?? {}) as { type?: string; message?: string };
      const status = err.type === "rate_limit_error" ? 429 : err.type === "overloaded_error" ? 529 : err.type === "invalid_request_error" ? 400 : 500;
      throw new ProviderHttpError(status, err.message ?? "Anthropic stream error", { error: err as HttpError["error"] });
    }
    if (type === "message_start") {
      const u = ((event.message as Record<string, unknown> | undefined)?.usage ?? {}) as Record<string, number>;
      usage = {
        input: u.input_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0,
        cacheCreate: u.cache_creation_input_tokens ?? 0,
        output: u.output_tokens ?? 0,
      };
      continue;
    }
    if (type === "content_block_start") {
      const index = Number(event.index ?? 0);
      const block = (event.content_block ?? {}) as AnthropicBlock;
      if (block.type === "tool_use") {
        blocks.set(index, { type: "tool_use", id: block.id, name: block.name, args: "" });
      } else if (block.type === "thinking") {
        blocks.set(index, { type: "thinking", args: "", thinking: block.thinking ?? "", signature: block.signature });
        if (block.thinking) {
          thinking += block.thinking;
          yield { type: "thinking", text: block.thinking };
        }
      } else {
        blocks.set(index, { type: "text", args: "" });
      }
      continue;
    }
    if (type === "content_block_delta") {
      const index = Number(event.index ?? 0);
      const delta = (event.delta ?? {}) as Record<string, string>;
      const block = blocks.get(index);
      const deltaType = delta.type;
      if (deltaType === "text_delta" && delta.text) {
        content += delta.text;
        yield { type: "text", text: delta.text };
      } else if (deltaType === "thinking_delta" && delta.thinking) {
        thinking += delta.thinking;
        if (block) block.thinking = (block.thinking ?? "") + delta.thinking;
        yield { type: "thinking", text: delta.thinking };
      } else if (deltaType === "signature_delta" && delta.signature) {
        signature += delta.signature;
        if (block) block.signature = (block.signature ?? "") + delta.signature;
      } else if (deltaType === "input_json_delta" && block) {
        block.args += delta.partial_json ?? "";
      }
      continue;
    }
    if (type === "message_delta") {
      const delta = (event.delta ?? {}) as Record<string, unknown>;
      if (typeof delta.stop_reason === "string") stopReason = delta.stop_reason;
      const u = (event.usage ?? {}) as Record<string, number>;
      if (usage && typeof u.output_tokens === "number") usage.output = u.output_tokens;
    }
  }

  for (const block of [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b)) {
    if (block.type === "tool_use" && block.id && block.name) toolCalls.push({ id: block.id, name: block.name, args: block.args || "{}" });
  }
  if (usage) {
    const prompt = usage.input + usage.cacheRead + usage.cacheCreate;
    yield { type: "usage", promptTokens: prompt, completionTokens: usage.output, totalTokens: prompt + usage.output, cachedTokens: usage.cacheRead };
  }
  const result: StepResult = {
    content,
    thinking,
    toolCalls,
    finishReason: stopReasonToFinish(stopReason, toolCalls.length > 0),
    ...(signature ? { thinkingSignature: signature } : {}),
  };
  return result;
}

export const anthropicMessagesAdapter: ProviderAdapter = {
  id: "anthropic-messages",
  streamStep(req) {
    return runProviderStep(req, (state) => anthropicAttempt(req, state));
  },
};
