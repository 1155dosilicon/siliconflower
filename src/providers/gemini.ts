import type { ChatMessage, McpTool } from "../types.js";
import { ProviderHttpError } from "./errors.js";
import { postStream, readSSE } from "./http.js";
import { parseToolArguments, runProviderStep, type AttemptGenerator, type RetryState } from "./retry.js";
import type { ProviderAdapter, ProviderStepRequest, StepResult } from "./types.js";

/** Endpoint of `streamGenerateContent`: baseURL defaults to Google's `/v1beta`. */
export function geminiUrl(baseURL: string, model: string): string {
  const base = baseURL.replace(/\/+$/, "");
  const versioned = /\/v1(beta)?$/.test(base) ? base : `${base}/v1beta`;
  const name = model.replace(/^models\//, "");
  return `${versioned}/models/${encodeURIComponent(name)}:streamGenerateContent?alt=sse`;
}

type GeminiPart = Record<string, unknown>;

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

function parseArgs(raw: string): Record<string, unknown> {
  return parseToolArguments(raw);
}

function mediaPart(media: NonNullable<ChatMessage["media"]>[number]): GeminiPart | undefined {
  // Gemini accepts images, audio, video and PDFs inline; the real MIME type goes to the API.
  if (media.data) return { inlineData: { mimeType: media.mime, data: media.data } };
  return undefined;
}

/**
 * Converts the internal history to Gemini `contents`: tool calls become `functionCall` parts
 * and tool results become `functionResponse` parts in a user turn; consecutive turns of the
 * same role are merged into one content.
 */
export function toGeminiContents(messages: ChatMessage[]): GeminiContent[] {
  const knownCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.toolCalls) for (const c of m.toolCalls) knownCallIds.add(c.id);
  }
  const out: GeminiContent[] = [];
  const push = (role: "user" | "model", parts: GeminiPart[]) => {
    if (!parts.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else out.push({ role, parts });
  };
  for (const m of messages) {
    if (m.role === "user") {
      const parts: GeminiPart[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const media of m.media ?? []) {
        const part = mediaPart(media);
        if (part) parts.push(part);
      }
      push("user", parts);
    } else if (m.role === "assistant") {
      const parts: GeminiPart[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const call of m.toolCalls ?? []) {
        parts.push({ functionCall: { name: call.function.name, args: parseArgs(call.function.arguments) } });
      }
      push("model", parts);
    } else {
      if (m.toolCallId && !knownCallIds.has(m.toolCallId)) continue;
      push("user", [
        {
          functionResponse: {
            name: m.toolName ?? "tool",
            response: { result: m.content || "(sem saída)" },
          },
        },
      ]);
    }
  }
  return out;
}

function geminiTools(tools: McpTool[]): { functionDeclarations: Record<string, unknown>[] }[] {
  return [
    {
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? `MCP tool from "${tool.server}"`,
        parametersJsonSchema: tool.inputSchema,
      })),
    },
  ];
}

export function buildGeminiRequest(req: ProviderStepRequest, state: RetryState): Record<string, unknown> {
  const system = req.system ?? req.config.system;
  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents: toGeminiContents(req.messages),
    ...(req.tools.length ? { tools: geminiTools(req.tools) } : {}),
    generationConfig: { maxOutputTokens: state.outputLimit },
  };
}

function finishReasonOf(raw: string | undefined, hasTools: boolean): string | null {
  if (hasTools) return "tool_calls";
  if (!raw) return null;
  if (raw === "MAX_TOKENS") return "length";
  if (raw === "STOP") return "stop";
  return raw.toLowerCase();
}

async function* geminiAttempt(req: ProviderStepRequest, state: RetryState): AttemptGenerator {
  const res = await postStream(
    geminiUrl(req.config.baseURL, req.model),
    { "x-goog-api-key": req.config.apiKey },
    buildGeminiRequest(req, state),
    req.signal,
    async (response) => {
      // Google returns `{ error: { code, message, status } }`; the code is the HTTP status.
      const text = await response.text().catch(() => "");
      let message = text.trim() || `HTTP ${response.status}`;
      let error: { message?: string; type?: string; code?: string } | undefined;
      try {
        const body = JSON.parse(text) as { error?: { message?: string; status?: string; code?: number } };
        if (body.error) {
          message = body.error.message ?? message;
          error = { message, type: body.error.status, code: String(body.error.code ?? response.status) };
        }
      } catch {
        /* raw text is fine */
      }
      return new ProviderHttpError(response.status, message, { error, headers: response.headers });
    }
  );

  let content = "";
  let thinking = "";
  let rawFinish: string | undefined;
  let usage: { prompt: number; completion: number; total?: number; cached?: number } | undefined;
  const toolCalls: { id: string; name: string; args: string }[] = [];
  let callIndex = 0;

  for await (const data of readSSE(res.body!, req.signal)) {
    if (!data || data === "[DONE]") continue;
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (chunk.error) {
      const err = chunk.error as { message?: string; status?: string; code?: number };
      throw new ProviderHttpError(err.code ?? 500, err.message ?? "Gemini stream error", { error: { message: err.message, type: err.status } });
    }
    const candidates = (chunk.candidates as Record<string, unknown>[] | undefined) ?? [];
    const candidate = candidates[0];
    const contentObj = (candidate?.content ?? {}) as { parts?: Record<string, unknown>[] };
    for (const part of contentObj.parts ?? []) {
      if (typeof part.text === "string") {
        if (part.thought === true) {
          thinking += part.text;
          yield { type: "thinking", text: part.text };
        } else {
          content += part.text;
          yield { type: "text", text: part.text };
        }
      }
      const fn = (part.functionCall ?? (part as { function_call?: unknown }).function_call) as { name?: string; args?: Record<string, unknown> } | undefined;
      if (fn?.name) {
        toolCalls.push({ id: `gemini_call_${callIndex++}`, name: fn.name, args: JSON.stringify(fn.args ?? {}) });
      }
    }
    if (typeof candidate?.finishReason === "string") rawFinish = candidate.finishReason as string;
    const meta = chunk.usageMetadata as Record<string, number> | undefined;
    if (meta) {
      const prompt = meta.promptTokenCount ?? 0;
      // Gemini reports thinking tokens separately from the visible answer; they still spend the
      // reasoning budget of the turn and must count as completion tokens.
      const completion = (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0);
      usage = {
        prompt,
        completion,
        total: Math.max(meta.totalTokenCount ?? 0, prompt + completion),
        cached: meta.cachedContentTokenCount ?? 0,
      };
    }
  }

  if (usage) {
    yield {
      type: "usage",
      promptTokens: usage.prompt,
      completionTokens: usage.completion,
      totalTokens: usage.total ?? usage.prompt + usage.completion,
      cachedTokens: usage.cached ?? 0,
    };
  }
  const result: StepResult = {
    content,
    thinking,
    toolCalls,
    finishReason: finishReasonOf(rawFinish, toolCalls.length > 0),
  };
  return result;
}

export const googleGeminiAdapter: ProviderAdapter = {
  id: "google-gemini",
  streamStep(req) {
    return runProviderStep(req, (state) => geminiAttempt(req, state));
  },
};
