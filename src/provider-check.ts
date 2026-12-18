import { connectFailureReason } from "./providers/errors.js";
import { familyOf } from "./reasoning.js";
import { adjustOneShotParams, initialOneShotParams, oneShotNote } from "./providers/one-shot.js";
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
 * The Chinese families get the same thinking parameters a real turn sends (`thinking` or
 * `enable_thinking`, plus `reasoning_effort`): a gateway can accept the key and the model and
 * still refuse one of them, which would only show up on the user's first message. If it refuses
 * them, the request is repeated without them so the check still tells credentials from
 * parameters, and the message says what the agent will do.
 */
export async function checkProvider(
  target: ProviderTarget,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = CHECK_TIMEOUT_MS
): Promise<ProviderCheck> {
  const url = `${target.baseURL.replace(/\/+$/, "")}/chat/completions`;
  const headers = { Authorization: `Bearer ${target.apiKey}` };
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
    const family = familyOf(target.baseURL, target.model);
    const state = initialOneShotParams({
      baseURL: target.baseURL,
      model: target.model,
      reasoning: "high",
      maxTokens: CHECK_MAX_TOKENS,
      includePreserve: false,
      includeEffort: family !== "generic",
    });
    const send = (p: Record<string, unknown>) =>
      attempt({
        model: target.model,
        messages: [{ role: "user", content: CHECK_PROMPT }],
        ...p,
      });
    let result = await send(state.params);
    for (let attempt = 0; !result.ok && attempt < 7; attempt++) {
      // Drop only the optional parameters a gateway refuses: the key and the model are still checked.
      if (!adjustOneShotParams(state, { status: result.status, message: result.body })) break;
      result = await send(state.params);
    }
    const note = oneShotNote(state);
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
    const reason = connectFailureReason(e) ?? (e instanceof Error && e.name === "TimeoutError" ? "o provedor não respondeu a tempo" : e instanceof Error ? e.message : String(e));
    return { ok: false, message: scrub(`Não consegui conectar: ${reason}`, target.apiKey) };
  }
}
