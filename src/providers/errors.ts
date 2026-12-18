/**
 * Error classification shared by the OpenAI-compatible loop and the provider helpers.
 * Kept free of SDK types: providers throw plain objects shaped like the OpenAI SDK error
 * (`{ status, message, headers, error }`), which is what the retry rules read.
 */

/** Rate limit or a provider-side failure: the same request usually works again a moment later. */
export function isTransientFailure(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === 408 || status === 429 || (typeof status === "number" && status >= 500);
}

/**
 * The account has no balance: repeating only delays the answer. Wordings that some providers also
 * use for a per-minute limit ("exceeded your current quota") do not count.
 */
export function isOutOfBalance(err: unknown): boolean {
  const status = statusOf(err);
  if (status === 402) return true;
  if (status !== 400 && status !== 403 && status !== 429) return false;
  return /insufficient (?:account )?balance|balance (?:is )?(?:not enough|insufficient)|arrearage|overdue[- ]payment|free ?tier.{0,40}exhausted|余额不足|欠费/i.test(errorText(err));
}

/** Message text from the several error shapes providers use (Error, SDK error object, `{ error }`). */
function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const e = err as { message?: unknown; error?: { message?: string; code?: string } };
  const own = typeof e?.message === "string" ? e.message : "";
  return `${e?.error?.message ?? ""} ${e?.error?.code ?? ""} ${own} ${msg}`;
}

/** The provider's limit on the request size, not a media or parameter rejection. */
export function isContextOverflow(err: unknown): boolean {
  const text = errorText(err);
  if (/context_length|context length|maximum context|context window|prompt is too long|too many tokens|reduce the length|input is too long|exceeds the (model'?s )?(maximum )?context/i.test(text)) return true;
  // Some gateways report a context overflow as "The input token count (X) exceeds the maximum
  // number of tokens allowed (Y)." That wording can also show up in a refused output ceiling,
  // so it only counts as a context overflow when it is not an output-limit rejection.
  if (!/input token count|exceeds the maximum number of tokens/i.test(text)) return false;
  return !isOutputLimitRejection(err);
}

export function statusOf(err: unknown): number | undefined {
  return (err as { status?: number })?.status;
}

/** Statuses a provider uses for a payload it cannot take: unsupported file, too large, invalid. */
export function isPayloadRejection(err: unknown): boolean {
  const status = statusOf(err);
  return status === 400 || status === 413 || status === 415 || status === 422;
}

/** The output token parameter was understood but its value is above what the model accepts. */
export function isOutputLimitRejection(err: unknown): boolean {
  const text = errorText(err);
  return (
    isPayloadRejection(err) &&
    /max_(completion_)?tokens|max_?output_?tokens|maxoutputtokens/i.test(text) &&
    /too large|exceed|maximum|less than|at most|range|between|<=|>=/i.test(text)
  );
}

/**
 * A parameter the provider does not accept (or a value it refuses). Some gateways report it as
 * a 422; anything else (a 401, a 5xx) is never treated as a parameter problem.
 */
const UNSUPPORTED_PARAMETER =
  /unsupported|unknown|unrecognized|unexpected|not supported|does not support|only (?:supported|allowed|available)|invalid|not valid|extra|not allowed|not permitted|illegal|forbidden|no such|must be|should be|expected|one of/i;

export function isParameterRejection(err: unknown, parameter: RegExp): boolean {
  if (isTransientFailure(err)) return false;
  const status = statusOf(err);
  if (status !== undefined && status !== 400 && status !== 422) return false;
  const text = errorText(err);
  return parameter.test(text) && UNSUPPORTED_PARAMETER.test(text);
}

/** `thinking` / `enable_thinking` refused by the endpoint. */
export function isThinkingParameterRejection(err: unknown): boolean {
  return isParameterRejection(err, /thinking/i);
}

/** `preserve_thinking` / `clear_thinking` refused by the endpoint. */
export function isPreserveThinkingRejection(err: unknown): boolean {
  return isParameterRejection(err, /preserve_thinking|clear_thinking/i);
}

/** `reasoning_effort` (or a generic `reasoning` parameter) refused by the endpoint. */
export function isReasoningEffortRejection(err: unknown): boolean {
  return isParameterRejection(err, /reasoning[._ -]?effort|\breasoning\b/i);
}

/** `reasoning_content` refused by a gateway. */
export function isReasoningContentRejection(err: unknown): boolean {
  return isParameterRejection(err, /reasoning_content/i);
}

/** `max_tokens` refused as a parameter name (the gateway wants `max_completion_tokens`). */
export function isMaxTokensParameterRejection(err: unknown): boolean {
  if (isOutputLimitRejection(err) || isTransientFailure(err)) return false;
  const status = statusOf(err);
  if (status !== undefined && status !== 400 && status !== 422) return false;
  const text = errorText(err);
  if (!/max_tokens/i.test(text)) return false;
  // Some gateways only say "use max_completion_tokens instead of max_tokens", without an
  // "unsupported/invalid" keyword: the replacement name itself is the signal.
  return isParameterRejection(err, /max_tokens/i) || /max_completion_tokens/i.test(text);
}

/** `max_completion_tokens` refused as a parameter name (the gateway wants `max_tokens`). */
export function isMaxCompletionTokensParameterRejection(err: unknown): boolean {
  if (isOutputLimitRejection(err) || isTransientFailure(err)) return false;
  return isParameterRejection(err, /max_completion_tokens/i);
}

/** A connection lost while the response was coming; HTTP errors come with a status and are not this. */
const CONNECTION_DROP_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET", "ERR_STREAM_PREMATURE_CLOSE"]);

export function isConnectionDrop(err: unknown): boolean {
  let e = err as { code?: unknown; message?: unknown; status?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    if (e.status !== undefined) return false;
    if (typeof e.code === "string" && CONNECTION_DROP_CODES.has(e.code)) return true;
    const msg = typeof e.message === "string" ? e.message : "";
    if (/ECONNRESET|ETIMEDOUT|EPIPE|socket connection was closed|socket hang up|other side closed|^terminated$/i.test(msg)) return true;
    e = e.cause as typeof e;
  }
  return false;
}

const CONNECT_FAILURE_CODES: Record<string, string> = {
  ECONNREFUSED: "o servidor recusou a conexão ou está fora do ar",
  ConnectionRefused: "o servidor recusou a conexão ou está fora do ar",
  ENOTFOUND: "o endereço não foi encontrado: confira a internet e o baseURL",
  EAI_AGAIN: "o endereço não foi encontrado: confira a internet e o baseURL",
  ENETUNREACH: "a rede não está acessível: confira a internet",
  ENETDOWN: "a rede não está acessível: confira a internet",
  EHOSTUNREACH: "o servidor não está acessível: confira a internet",
  FailedToOpenSocket: "não foi possível abrir a conexão: confira a internet e o baseURL",
};

/** Why the request never reached the provider (the SDK only says "Connection error."); undefined for other errors. */
export function connectFailureReason(err: unknown): string | undefined {
  let e = err as { code?: unknown; status?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    if (e.status !== undefined) return undefined;
    if (typeof e.code === "string" && Object.hasOwn(CONNECT_FAILURE_CODES, e.code)) return CONNECT_FAILURE_CODES[e.code];
    e = e.cause as typeof e;
  }
  return undefined;
}

/** A gateway's error page as one line of text; undefined when the message is not HTML. */
export function htmlErrorSummary(message: string): string | undefined {
  if (!/<(?:!doctype|html|head|body)\b/i.test(message)) return undefined;
  const heading = /<(title|h1)[^>]*>([\s\S]*?)<\/\1>/i.exec(message)?.[2]?.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return `o provedor devolveu uma página HTML${heading ? `: ${heading.slice(0, 200)}` : ""}`;
}

/** How long the provider asked us to wait, bounded to what a turn can afford. */
export const TRANSIENT_RETRY_MAX_DELAY_MS = 30_000;

export function retryAfterMs(err: unknown): number | undefined {
  const headers = (err as { headers?: { get?: (name: string) => string | null } | Record<string, string> })?.headers;
  const raw =
    typeof (headers as { get?: unknown })?.get === "function"
      ? (headers as { get: (name: string) => string | null }).get("retry-after")
      : (headers as Record<string, string> | undefined)?.["retry-after"] ?? (headers as Record<string, string> | undefined)?.["Retry-After"];
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, TRANSIENT_RETRY_MAX_DELAY_MS);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), TRANSIENT_RETRY_MAX_DELAY_MS);
  return undefined;
}

export function describeApiError(err: unknown): string {
  const e = err as { status?: number; error?: unknown; message?: string };
  return `HTTP ${e?.status}: ${JSON.stringify(e?.error ?? e?.message ?? String(err)).slice(0, 500)}`;
}
