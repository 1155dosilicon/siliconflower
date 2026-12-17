import { basename } from "node:path";
import type { ChatMessage, McpTool } from "../types.js";
import { ProviderHttpError } from "./errors.js";
import { httpError } from "./errors.js";
import { postStream, readSSE } from "./http.js";
import { runProviderStep, type AttemptGenerator, type RetryState } from "./retry.js";
import type { ProviderAdapter, ProviderStepRequest, StepResult } from "./types.js";

/** Endpoint of the Responses API: baseURL already carries the version segment (`/v1`). */
export function responsesUrl(baseURL: string): string {
  const base = baseURL.replace(/\/+$/, "");
  return /\/v1$/.test(base) ? `${base}/responses` : `${base}/v1/responses`;
}

/** Input items of the Responses API: messages plus function_call / function_call_output items. */
export function toResponsesInput(messages: ChatMessage[]): Record<string, unknown>[] {
  const knownCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.toolCalls) for (const c of m.toolCalls) knownCallIds.add(c.id);
  }
  const out: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      const parts: Record<string, unknown>[] = [];
      if (m.content) parts.push({ type: "input_text", text: m.content });
      for (const media of m.media ?? []) {
        if (media.data && media.kind === "image") {
          parts.push({ type: "input_image", image_url: `data:${media.mime};base64,${media.data}` });
        } else if (media.data && media.kind === "document") {
          parts.push({
            type: "input_file",
            filename: basename(media.path) || "documento.pdf",
            file_data: `data:${media.mime};base64,${media.data}`,
          });
        } else if (media.data) {
          // Audio and video have no part in the Responses API: tell the model it was not sent.
          parts.push({ type: "input_text", text: `[mídia não suportada pela API Responses (${media.kind}): ${media.path}]` });
        }
      }
      if (parts.length) out.push({ role: "user", content: parts });
    } else if (m.role === "assistant") {
      if (m.content) out.push({ role: "assistant", content: m.content });
      for (const call of m.toolCalls ?? []) {
        out.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
    } else {
      if (m.toolCallId && !knownCallIds.has(m.toolCallId)) continue;
      out.push({ type: "function_call_output", call_id: m.toolCallId ?? m.toolName ?? "call", output: m.content || "(sem saída)" });
    }
  }
  return out;
}

function responsesTools(tools: McpTool[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description ?? `MCP tool from "${tool.server}"`,
    parameters: tool.inputSchema,
  }));
}

export function buildResponsesRequest(req: ProviderStepRequest, state: RetryState): Record<string, unknown> {
  const system = req.system ?? req.config.system;
  const effort = req.reasoning === "none" ? undefined : req.reasoning === "max" || req.reasoning === "ultra" ? "high" : req.reasoning;
  return {
    model: req.model,
    stream: true,
    max_output_tokens: state.outputLimit,
    ...(system ? { instructions: system } : {}),
    input: toResponsesInput(req.messages),
    ...(req.tools.length ? { tools: responsesTools(req.tools) } : {}),
    ...(effort ? { reasoning: { effort } } : {}),
  };
}

async function* responsesAttempt(req: ProviderStepRequest, state: RetryState): AttemptGenerator {
  const res = await postStream(
    responsesUrl(req.config.baseURL),
    { authorization: `Bearer ${req.config.apiKey}` },
    buildResponsesRequest(req, state),
    req.signal,
    httpError
  );

  let content = "";
  let thinking = "";
  let finishReason: string | null = null;
  let usage: { prompt: number; completion: number; total?: number; cached: number } | undefined;
  const calls = new Map<string, { id: string; name: string; args: string; done?: boolean }>();
  const order: string[] = [];

  for await (const data of readSSE(res.body!, req.signal)) {
    if (!data || data === "[DONE]") continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(event.type ?? "");
    if (type === "response.output_text.delta" && typeof event.delta === "string") {
      content += event.delta;
      yield { type: "text", text: event.delta };
      continue;
    }
    if ((type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") && typeof event.delta === "string") {
      thinking += event.delta;
      yield { type: "thinking", text: event.delta };
      continue;
    }
    if (type === "response.output_item.added") {
      const item = (event.item ?? {}) as Record<string, unknown>;
      if (item.type === "function_call" && typeof item.id === "string") {
        const callId = String(item.call_id ?? item.id);
        calls.set(item.id, { id: callId, name: String(item.name ?? ""), args: String(item.arguments ?? "") });
        order.push(item.id);
      }
      continue;
    }
    if (type === "response.function_call_arguments.delta") {
      const itemId = String(event.item_id ?? "");
      const call = calls.get(itemId);
      if (call && typeof event.delta === "string") call.args += event.delta;
      continue;
    }
    if (type === "response.function_call_arguments.done") {
      const itemId = String(event.item_id ?? "");
      const call = calls.get(itemId);
      if (call && typeof event.arguments === "string") call.args = event.arguments;
      continue;
    }
    if (type === "response.output_item.done") {
      const item = (event.item ?? {}) as Record<string, unknown>;
      if (item.type === "function_call" && typeof item.id === "string") {
        const existing = calls.get(item.id);
        const callId = String(item.call_id ?? existing?.id ?? item.id);
        calls.set(item.id, {
          id: callId,
          name: String(item.name ?? existing?.name ?? ""),
          args: typeof item.arguments === "string" ? item.arguments : existing?.args ?? "",
          done: true,
        });
        if (!order.includes(item.id)) order.push(item.id);
      }
      continue;
    }
    if (type === "response.completed" || type === "response.incomplete") {
      const response = (event.response ?? {}) as Record<string, unknown>;
      const u = (response.usage ?? {}) as Record<string, unknown>;
      const details = (u.input_tokens_details ?? {}) as Record<string, number>;
      if (typeof u.input_tokens === "number" || typeof u.output_tokens === "number") {
        usage = {
          prompt: Number(u.input_tokens ?? 0),
          completion: Number(u.output_tokens ?? 0),
          total: typeof u.total_tokens === "number" ? u.total_tokens : undefined,
          cached: Number(details.cached_tokens ?? 0),
        };
      }
      if (type === "response.incomplete") {
        const detailsObj = (response.incomplete_details ?? {}) as Record<string, unknown>;
        const reason = detailsObj.reason;
        // Only the output ceiling is a "length" stop; content_filter and other reasons are not.
        finishReason = reason === "max_output_tokens" ? "length" : typeof reason === "string" ? reason : null;
      }
      continue;
    }
    if (type === "response.failed") {
      const response = (event.response ?? {}) as Record<string, unknown>;
      const err = (response.error ?? {}) as { message?: string; code?: string };
      throw new ProviderHttpError(500, err.message ?? "Responses API failed", { error: { message: err.message, code: err.code, type: "api_error" } });
    }
    if (type === "error") {
      const err = (event.error ?? event) as { message?: string; code?: string };
      throw new ProviderHttpError(500, err.message ?? "Responses API error", { error: { message: err.message, code: err.code, type: "api_error" } });
    }
  }

  const toolCalls = order
    .map((id) => calls.get(id))
    .filter((c): c is { id: string; name: string; args: string; done?: boolean } => Boolean(c && c.name))
    .map((c) => ({ id: c.id, name: c.name, args: c.args || "{}" }));
  if (usage) {
    const prompt = usage.prompt;
    yield {
      type: "usage",
      promptTokens: prompt,
      completionTokens: usage.completion,
      totalTokens: usage.total ?? prompt + usage.completion,
      cachedTokens: usage.cached,
    };
  }
  const result: StepResult = {
    content,
    thinking,
    toolCalls,
    finishReason: toolCalls.length ? "tool_calls" : finishReason ?? "stop",
  };
  return result;
}

export const openaiResponsesAdapter: ProviderAdapter = {
  id: "openai-responses",
  streamStep(req) {
    return runProviderStep(req, (state) => responsesAttempt(req, state));
  },
};
