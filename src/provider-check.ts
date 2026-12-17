import { isDeepSeekModel } from "./reasoning.js";
import { anthropicUrl, buildAnthropicRequest } from "./providers/anthropic.js";
import { buildGeminiRequest, geminiUrl } from "./providers/gemini.js";
import { providerForConfig } from "./providers/index.js";
import { buildResponsesRequest, responsesUrl } from "./providers/openai-responses.js";
import type { ProviderStepRequest } from "./providers/types.js";
import type { AppConfig, ProviderId } from "./types.js";

const CHECK_TIMEOUT_MS = 30_000;
const CHECK_PROMPT = "Responda apenas: ok";
const CHECK_MAX_TOKENS = 16;

export interface ProviderTarget {
  baseURL: string;
  apiKey: string;
  model: string;
  /** Wire protocol; inferred from the endpoint/model when absent, as in a real turn. */
  provider?: ProviderId;
}

export interface ProviderCheck {
  ok: boolean;
  /** For the user, in pt-BR, and never with the key in it. */
  message: string;
  /** HTTP status of a refusal. Undefined when the model answered or the provider was not reached. */
  status?: number;
}

/** Provider messages can echo the request: never let the key reach the screen. */
function scrub(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join("***") : text;
}

/**
 * Sends the smallest possible request, to tell a typo (address, key, model) from a real answer.
 * Used by `siliconflower doctor` and by `siliconflower config` to test the connection.
 *
 * A DeepSeek model gets the same parameters a real turn sends (`thinking` and
 * `reasoning_effort`): a gateway can accept the key and the model and still refuse one of them,
 * which would only show up on the user's first message. If it refuses one, the request is
 * repeated without them so the check still tells credentials from parameters, and the message
 * says what the agent will do.
 */
export async function checkProvider(
  target: ProviderTarget,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = CHECK_TIMEOUT_MS
): Promise<ProviderCheck> {
  const provider = providerForConfig({ baseURL: target.baseURL, model: target.model, provider: target.provider });
  const post = (url: string, headers: Record<string, string>, body: unknown) => fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const attempt = async (url: string, headers: Record<string, string>, body: unknown) => {
    const response = await post(url, headers, body);
    return { ok: response.ok, status: response.status, body: await response.text() };
  };
  try {
    let note = "";
    let result: { ok: boolean; status: number; body: string };
    if (provider === "openai-chat") {
      const url = `${target.baseURL.replace(/\/+$/, "")}/chat/completions`;
      const headers = { Authorization: `Bearer ${target.apiKey}` };
      const deepseek = isDeepSeekModel(target.model);
      const params: Record<string, unknown> = {
        max_tokens: CHECK_MAX_TOKENS,
        ...(deepseek ? { thinking: { type: "enabled" }, reasoning_effort: "high" } : {}),
      };
      const send = (p: Record<string, unknown>) =>
        attempt(url, headers, {
          model: target.model,
          messages: [{ role: "user", content: CHECK_PROMPT }],
          ...p,
        });
      result = await send(params);
      if (!result.ok && result.status === 400 && deepseek && /thinking|reasoning_effort/i.test(result.body)) {
        delete params.thinking;
        delete params.reasoning_effort;
        note = " O provedor recusa `thinking` e/ou `reasoning_effort`: o agente repete o pedido sem eles.";
        result = await send(params);
      }
      // Some models accept only the newer name of this parameter.
      if (!result.ok && result.status === 400 && /max_tokens/.test(result.body)) {
        delete params.max_tokens;
        params.max_completion_tokens = CHECK_MAX_TOKENS;
        result = await send(params);
      }
    } else {
      // Native providers have their own endpoint and envelope; reuse the adapters' builders so
      // the check asks exactly what a real turn asks.
      const native = nativeCheckRequest(target, provider);
      result = await attempt(native.url, native.headers, native.body);
    }
    if (result.ok) return { ok: true, message: `Conexão ok: o modelo ${target.model} respondeu.${note}` };
    let detail = result.body;
    try {
      const parsed = JSON.parse(result.body);
      detail = parsed?.error?.message ?? parsed?.message ?? result.body;
    } catch {
      // not JSON: show it as it came
    }
    return {
      ok: false,
      status: result.status,
      message: scrub(`O provedor respondeu ${result.status}: ${String(detail).slice(0, 400)}`, target.apiKey),
    };
  } catch (e) {
    const reason = e instanceof Error && e.name === "TimeoutError" ? "o provedor não respondeu a tempo" : e instanceof Error ? e.message : String(e);
    return { ok: false, message: scrub(`Não consegui conectar: ${reason}`, target.apiKey) };
  }
}

/** URL, headers and body of the minimal request for a native (non-openai-chat) provider. */
function nativeCheckRequest(
  target: ProviderTarget,
  provider: Exclude<ProviderId, "openai-chat">
): { url: string; headers: Record<string, string>; body: unknown } {
  const config = {
    baseURL: target.baseURL,
    apiKey: target.apiKey,
    model: target.model,
    provider,
    reasoning: "none",
  } satisfies AppConfig;
  const req: ProviderStepRequest = {
    config,
    model: target.model,
    messages: [{ role: "user", content: CHECK_PROMPT }],
    tools: [],
    reasoning: "none",
    outputLimit: CHECK_MAX_TOKENS,
  };
  const state = { outputLimit: CHECK_MAX_TOKENS };
  if (provider === "anthropic-messages") {
    return {
      url: anthropicUrl(target.baseURL),
      headers: { "x-api-key": target.apiKey, "anthropic-version": "2023-06-01" },
      body: buildAnthropicRequest(req, state),
    };
  }
  if (provider === "google-gemini") {
    return {
      url: geminiUrl(target.baseURL, target.model),
      headers: { "x-goog-api-key": target.apiKey },
      body: buildGeminiRequest(req, state),
    };
  }
  return {
    url: responsesUrl(target.baseURL),
    headers: { Authorization: `Bearer ${target.apiKey}` },
    body: buildResponsesRequest(req, state),
  };
}
