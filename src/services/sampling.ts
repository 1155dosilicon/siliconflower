import OpenAI from "openai";
import { log } from "../logger.js";
import { knownSecrets, redactKnownSecrets } from "../config.js";
import { adapterForConfig, completeViaAdapter, providerForConfig } from "../providers/index.js";
import { modelSpec } from "../providers/catalog.js";
import { hasNativeThinking, isXiaomiMimoEndpoint } from "../reasoning.js";
import { buildOpenAIMessages, isOfficialOpenAIEndpoint } from "../providers/openai-chat.js";
import { outputBudget } from "../llm.js";
import type { AppConfig, ChatMessage, MediaAttachment } from "../types.js";

/**
 * MCP `sampling/createMessage`: the server asks the client's model for a completion. It runs
 * through the provider configured by the user (never a key of the server), with `maxTokens`
 * bounded by the model's output budget and secrets redacted from the text sent back.
 */

export interface SamplingContentPart {
  type?: unknown;
  text?: unknown;
  data?: unknown;
  mimeType?: unknown;
}

export interface SamplingMessage {
  role: "user" | "assistant";
  content: SamplingContentPart | SamplingContentPart[];
}

export interface SamplingRequestParams {
  messages?: SamplingMessage[];
  systemPrompt?: string;
  maxTokens?: number;
  modelPreferences?: { hints?: { name?: string }[] };
  temperature?: number;
  stopSequences?: string[];
  includeContext?: string;
}

export interface SamplingResult {
  model: string;
  role: "assistant";
  content: { type: "text"; text: string };
  stopReason: "endTurn";
}

const DEFAULT_SAMPLING_MAX_TOKENS = 1024;

/** Converts the sampling messages into the internal history: text stays text, images become media. */
export function samplingMessagesToChat(messages: SamplingMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const [index, message] of (messages ?? []).entries()) {
    const raw = Array.isArray(message.content) ? message.content : [message.content];
    const texts: string[] = [];
    const media: MediaAttachment[] = [];
    for (const part of raw) {
      if (!part || typeof part !== "object") continue;
      const type = String(part.type ?? "");
      if (type === "text" && typeof part.text === "string") {
        texts.push(part.text);
      } else if (type === "image" && typeof part.data === "string") {
        const mime = typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "image/png";
        const ext = mime.split("/")[1] ?? "png";
        media.push({ kind: "image", path: `mcp-sampling-${index + 1}.${ext}`, mime, data: part.data });
      } else if (type === "audio" && typeof part.data === "string") {
        texts.push(`[áudio do pedido de sampling omitido (${String(part.mimeType ?? "audio/x")}): não é suportado]`);
      } else {
        texts.push(JSON.stringify(part));
      }
    }
    out.push({
      role: message.role === "assistant" ? "assistant" : "user",
      content: texts.join("\n"),
      ...(media.length ? { media } : {}),
    });
  }
  return out;
}

/**
 * Model to use: only hints the catalog knows (`modelSpec`) and that speak the same wire protocol
 * as the configured provider are honored; everything else falls back to the configured model.
 */
export function resolveSamplingModel(config: AppConfig, preferences?: SamplingRequestParams["modelPreferences"]): string {
  const provider = providerForConfig(config);
  for (const hint of preferences?.hints ?? []) {
    const name = (hint?.name ?? "").trim();
    if (!name) continue;
    const spec = modelSpec(name);
    if (!spec) continue;
    if (spec.provider !== provider) continue;
    return name;
  }
  return config.model;
}

/** `maxTokens` asked by the server, bounded by the model's output budget. */
export function samplingOutputLimit(config: AppConfig, maxTokens: unknown, model: string = config.model): number {
  const budget = outputBudget(config.baseURL, model);
  const asked = Number(maxTokens);
  const wanted = Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : DEFAULT_SAMPLING_MAX_TOKENS;
  return Math.max(1, Math.min(wanted, budget));
}

/**
 * Answers `sampling/createMessage` through the configured provider. Returns undefined when the
 * provider fails or writes nothing (the caller turns that into a JSON-RPC error).
 */
export async function sampleViaProvider(
  config: AppConfig,
  params: SamplingRequestParams,
  signal?: AbortSignal
): Promise<SamplingResult | undefined> {
  const model = resolveSamplingModel(config, params.modelPreferences);
  const outputLimit = samplingOutputLimit(config, params.maxTokens, model);
  const messages = samplingMessagesToChat(params.messages ?? []);
  if (!messages.length) messages.push({ role: "user", content: "" });
  const system = typeof params.systemPrompt === "string" && params.systemPrompt.trim() ? params.systemPrompt.trim() : undefined;
  const callConfig: AppConfig = { ...config, model, ...(system ? { system } : {}) };

  try {
    let text: string | undefined;
    const adapter = adapterForConfig(callConfig);
    if (adapter) {
      text = await completeViaAdapter(adapter, {
        config: callConfig,
        model,
        messages,
        reasoning: "none",
        outputLimit,
        signal,
      });
    } else {
      const client = new OpenAI({ baseURL: callConfig.baseURL, apiKey: callConfig.apiKey, maxRetries: 0 });
      const tokenParam: "max_tokens" | "max_completion_tokens" = isOfficialOpenAIEndpoint(callConfig.baseURL)
        ? "max_completion_tokens"
        : "max_tokens";
      const res = await client.chat.completions.create(
        {
          model,
          messages: buildOpenAIMessages(callConfig, messages, { echoReasoning: false }),
          stream: false,
          [tokenParam]: outputLimit,
          // DeepSeek and MiMo think by default; a sampling request does not need it.
          ...(hasNativeThinking(callConfig.baseURL, model) || isXiaomiMimoEndpoint(callConfig.baseURL)
            ? { thinking: { type: "disabled" } }
            : {}),
        } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
        { signal }
      );
      text = res.choices?.[0]?.message?.content?.trim() ?? undefined;
    }
    if (!text) {
      await log("warn", `Sampling MCP: o provedor não respondeu (model=${model}, outputLimit=${outputLimit})`);
      return undefined;
    }
    const redacted = redactKnownSecrets(text, await knownSecrets(config)).trim();
    if (!redacted) return undefined;
    return { model, role: "assistant", content: { type: "text", text: redacted }, stopReason: "endTurn" };
  } catch (err) {
    if (signal?.aborted) return undefined;
    await log("warn", `Sampling MCP falhou: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
