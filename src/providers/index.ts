import type { AppConfig, ProviderId } from "../types.js";
import { log } from "../logger.js";
import { anthropicMessagesAdapter } from "./anthropic.js";
import { googleGeminiAdapter } from "./gemini.js";
import { openaiResponsesAdapter } from "./openai-responses.js";
import type { ProviderAdapter, ProviderStepRequest } from "./types.js";

export type { ProviderAdapter, ProviderStepRequest, StepResult } from "./types.js";
export { anthropicMessagesAdapter } from "./anthropic.js";
export { googleGeminiAdapter } from "./gemini.js";
export { openaiResponsesAdapter } from "./openai-responses.js";

/** The fetch-based adapters; the OpenAI chat completions loop lives in llm.ts. */
export const PROVIDER_ADAPTERS: Record<Exclude<ProviderId, "openai-chat">, ProviderAdapter> = {
  "openai-responses": openaiResponsesAdapter,
  "anthropic-messages": anthropicMessagesAdapter,
  "google-gemini": googleGeminiAdapter,
};

function hostnameOf(baseURL: string): string {
  try {
    return new URL(baseURL).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Provider in force: the explicit `provider` of config.json, else the endpoint hostname (the
 * Anthropic and Gemini APIs are recognized); everything else is OpenAI-compatible chat
 * completions, including gateways that host Claude/DeepSeek models.
 */
export function providerForConfig(config: Pick<AppConfig, "baseURL" | "model" | "provider">): ProviderId {
  if (config.provider) return config.provider;
  const host = hostnameOf(config.baseURL);
  if (host === "api.anthropic.com" || host.endsWith(".anthropic.com")) return "anthropic-messages";
  if (host === "generativelanguage.googleapis.com" || (host.endsWith(".googleapis.com") && /gemini/i.test(config.model))) {
    return "google-gemini";
  }
  return "openai-chat";
}

export function adapterForConfig(config: Pick<AppConfig, "baseURL" | "model" | "provider">): ProviderAdapter | undefined {
  const provider = providerForConfig(config);
  return provider === "openai-chat" ? undefined : PROVIDER_ADAPTERS[provider];
}

/**
 * One-shot text completion through any adapter (semantic compaction and the stopped-turn
 * summary). No tools are sent; the stream is consumed and only its text matters.
 */
export async function completeViaAdapter(adapter: ProviderAdapter, req: Omit<ProviderStepRequest, "tools">): Promise<string | undefined> {
  let text = "";
  try {
    // Do not forward onUsage to the adapter: the usage events are counted here, once.
    const { onUsage, ...adapterReq } = req;
    const gen = adapter.streamStep({ ...adapterReq, tools: [] });
    for await (const ev of gen) {
      if (ev.type === "text") text += ev.text;
      else if (ev.type === "usage") onUsage?.(ev.promptTokens ?? 0, ev.completionTokens ?? 0, ev.cachedTokens ?? 0);
      else if (ev.type === "error") return undefined;
    }
    return text.trim() || undefined;
  } catch (err) {
    if (req.signal?.aborted) return undefined;
    await log("warn", `Resumo via ${adapter.id} falhou: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
