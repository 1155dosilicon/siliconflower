import type Anthropic from "@anthropic-ai/sdk";
import { log } from "../logger.js";
import { knownSecrets, redactKnownSecrets } from "../config.js";
import { modelSpec } from "../providers/catalog.js";
import { buildMessages, createClient, ONE_SHOT_TIMEOUT_MS, responseText } from "../providers/anthropic-messages.js";
import { initialOneShotParams, withOneShotFallback } from "../providers/one-shot.js";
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

/**
 * Converts the sampling messages into the internal history: text stays text, images become
 * media, and the model gets a note in place of an audio, which is not supported.
 */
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
 * Model to use: only hints the catalog knows (`modelSpec`) are honored; everything else falls
 * back to the configured model. Every catalog model speaks the same protocol.
 */
export function resolveSamplingModel(config: AppConfig, preferences?: SamplingRequestParams["modelPreferences"]): string {
  for (const hint of preferences?.hints ?? []) {
    const name = (hint?.name ?? "").trim();
    if (!name) continue;
    if (!modelSpec(name)) continue;
    return name;
  }
  return config.model;
}

/** `maxTokens` asked by the server, bounded by the model's output budget. */
export function samplingOutputLimit(config: AppConfig, maxTokens: unknown, model: string = config.model): number {
  // Sampling turns thinking off, so the lower no-thinking ceiling applies to models such as
  // qwen4-max; the requested maxTokens is small in practice, this only keeps it honest.
  const budget = outputBudget(model, false);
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
  const system = typeof params.systemPrompt === "string" && params.systemPrompt.trim() ? params.systemPrompt.trim() : undefined;
  const callConfig: AppConfig = { ...config, model, ...(system ? { system } : {}) };
  const messages = samplingMessagesToChat(params.messages ?? []);
  if (!messages.length) messages.push({ role: "user", content: "" });

  try {
    const client = createClient(callConfig);
    // A sampling request does not need reasoning (a model that only thinks is left as it is).
    const state = initialOneShotParams({
      model,
      reasoning: "none",
      maxTokens: outputLimit,
    });
    const res = await withOneShotFallback(state, (params) =>
      client.messages.create(
        {
          model,
          ...buildMessages(callConfig, messages, { echoReasoning: false }),
          stream: false,
          ...params,
        } as Anthropic.MessageCreateParamsNonStreaming,
        { signal, timeout: ONE_SHOT_TIMEOUT_MS }
      )
    );
    if (state.reasoningDropped) {
      await log("warn", "Sampling MCP: o modelo recusou os parâmetros de raciocínio; repetido sem eles");
    }
    const text = responseText(res);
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
