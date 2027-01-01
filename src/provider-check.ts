import { API_VERSION } from "./providers/anthropic-messages.js";
import { connectFailureReason } from "./providers/errors.js";
import { isChatModel, modelNotice } from "./providers/catalog.js";
import { modelFamily } from "./reasoning.js";
import { adjustOneShotParams, initialOneShotParams, oneShotNote, type OneShotParams } from "./providers/one-shot.js";
import type { ProviderId } from "./types.js";

const CHECK_TIMEOUT_MS = 30_000;
const CHECK_PROMPT = "Responda apenas: ok";
const CHECK_MAX_TOKENS = 16;

export interface ProviderTarget {
  baseURL: string;
  apiKey: string;
  model: string;
  /** Kept for compatibility with old callers; there is only one protocol now. */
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
 * Known models get the same reasoning parameters a real turn sends. If the model refuses them, the
 * request is repeated without them so the check still tells credentials from parameters, and the
 * message says what the agent will do.
 */
export async function checkProvider(
  target: ProviderTarget,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = CHECK_TIMEOUT_MS
): Promise<ProviderCheck> {
  const notice = modelNotice(target.model);
  if (!isChatModel(target.model)) return { ok: false, message: notice!, status: 400 };
  const url = `${target.baseURL.replace(/\/+$/, "")}/v1/messages`;
  const headers = { Authorization: `Bearer ${target.apiKey}`, "anthropic-version": API_VERSION };
  const post = (body: unknown) => fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const attempt = async (body: unknown) => {
    const response = await post(body);
    return { ok: response.ok, status: response.status, body: await response.text() };
  };
  try {
    const family = modelFamily(target.model);
    const state = initialOneShotParams({
      model: target.model,
      reasoning: "high",
      maxTokens: CHECK_MAX_TOKENS,
      includeEffort: family !== "generic",
    });
    const send = (p: OneShotParams) =>
      attempt({
        model: target.model,
        messages: [{ role: "user", content: CHECK_PROMPT }],
        ...p,
      });
    let result = await send(state.params);
    if (!result.ok && adjustOneShotParams(state, { status: result.status, message: result.body })) {
      result = await send(state.params);
    }
    const note = oneShotNote(state);
    if (result.ok) return { ok: true, message: `Conexão ok: o modelo ${target.model} respondeu.${note}${notice ? ` ${notice}` : ""}` };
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
    const reason = connectFailureReason(e) ?? (e instanceof Error && e.name === "TimeoutError" ? "o provedor não respondeu a tempo" : e instanceof Error ? e.message : String(e));
    return { ok: false, message: scrub(`Não consegui conectar: ${reason}`, target.apiKey) };
  }
}
