/**
 * Error classification shared by the agent loop and the provider helpers.
 * Kept free of SDK types: the SDK throws `{ status, message, headers, error }`, where `error` is
 * the body of the answer. Alibaba puts `code` and `message` at the top of it; the Anthropic
 * format, inside another `error`.
 */

import { INVALID_PROXY } from "../network.js";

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

interface ErrorBody {
  message?: unknown;
  code?: unknown;
  type?: unknown;
}

/** What the provider said went wrong, from either body format. */
function errorBody(err: unknown): ErrorBody | undefined {
  const body = (err as { error?: ErrorBody & { error?: ErrorBody } } | undefined)?.error;
  if (!body || typeof body !== "object") return undefined;
  return body.error && typeof body.error === "object" ? body.error : body;
}

/** The provider's own message; the one of the error itself when the body has none. */
export function apiErrorMessage(err: unknown): string {
  const inner = errorBody(err)?.message;
  if (typeof inner === "string" && inner) return inner;
  const own = (err as { message?: unknown } | undefined)?.message;
  return typeof own === "string" && own ? own : String(err);
}

/** Message text from the several error shapes (Error, SDK error object, `{ error }`). */
function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const body = errorBody(err);
  const own = (err as { message?: unknown } | undefined)?.message;
  return `${body?.message ?? ""} ${body?.code ?? ""} ${typeof own === "string" ? own : ""} ${msg}`;
}

/**
 * A provider failure reported inside an open stream, where there is no HTTP status anymore: like a
 * dropped connection, the same request usually works again.
 */
export function isStreamFailure(err: unknown): boolean {
  if (statusOf(err) !== undefined) return false;
  const body = errorBody(err);
  return /^(?:overloaded_error|api_error|rate_limit_error|timeout_error)$|^(?:Throttling|InternalError|ServiceUnavailable)/i.test(String(body?.type ?? body?.code ?? ""));
}

/** Alibaba answers HTTP 400, not 404, to a model name it does not know. */
export function isUnknownModel(message: string): boolean {
  return /model not exist|model.{0,80}does not exist|model_not_found/i.test(message);
}

/** Alibaba's answer (HTTP 400) when the host of the base URL belongs to no workspace. */
export function isInvalidWorkspace(message: string): boolean {
  return /workspace endpoint is invalid/i.test(message);
}

/** The provider's limit on the request size, not a media or parameter rejection. */
export function isContextOverflow(err: unknown): boolean {
  const text = errorText(err);
  if (/context_length|context length|maximum context|context window|prompt is too long|too many tokens|reduce the length|input is too long|exceeds the (model'?s )?(maximum )?context|range of input length/i.test(text)) return true;
  // Some models report a context overflow as "The input token count (X) exceeds the maximum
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
 * A parameter the provider does not accept (or a value it refuses). Some models report it as
 * a 422; anything else (a 401, a 5xx) is never treated as a parameter problem.
 */
const UNSUPPORTED_PARAMETER =
  /unsupported|unknown|unrecognized|unexpected|not supported|does not support|only (?:supported|allowed|available)|invalid|not valid|extra|not allowed|not permitted|illegal|forbidden|no such|must be|should be|expected|one of|restricted to/i;

export function isParameterRejection(err: unknown, parameter: RegExp): boolean {
  if (isTransientFailure(err)) return false;
  const status = statusOf(err);
  if (status !== undefined && status !== 400 && status !== 422) return false;
  const text = errorText(err);
  return parameter.test(text) && UNSUPPORTED_PARAMETER.test(text);
}

/** `thinking` refused by the endpoint, whose messages call it `enable_thinking`. */
export function isThinkingParameterRejection(err: unknown): boolean {
  return isParameterRejection(err, /thinking/i);
}

/** `output_config.effort` refused by the endpoint, whose messages call it `reasoning_effort`. */
export function isReasoningEffortRejection(err: unknown): boolean {
  return isParameterRejection(err, /reasoning[._ -]?effort|\breasoning\b|output_config|\beffort\b/i);
}

interface ErrorLink {
  code?: unknown;
  syscall?: unknown;
  errors?: unknown;
  message?: unknown;
  status?: unknown;
  cause?: unknown;
}

/** An error and what caused it: the SDK, `createClient` and the `fetch` of Node each wrap the one below. */
export function* causeChain(err: unknown): Generator<ErrorLink> {
  let e = err;
  for (let depth = 0; e && typeof e === "object" && depth < 6; depth++) {
    yield e as ErrorLink;
    e = (e as ErrorLink).cause;
  }
}

/** A connection lost while the response was coming; HTTP errors come with a status and are not this. */
const CONNECTION_DROP_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET", "ERR_STREAM_PREMATURE_CLOSE"]);

export function isConnectionDrop(err: unknown): boolean {
  for (const e of causeChain(err)) {
    if (e.status !== undefined) return false;
    if (typeof e.code === "string" && CONNECTION_DROP_CODES.has(e.code)) return true;
    const msg = typeof e.message === "string" ? e.message : "";
    if (/ECONNRESET|ETIMEDOUT|EPIPE|socket connection was closed|socket hang up|other side closed|^terminated$/i.test(msg)) return true;
  }
  return false;
}

const CONNECT_TIMED_OUT = "a conexão demorou demais para abrir: a internet pode estar lenta ou instável";

const CONNECT_FAILURE_CODES: Record<string, string> = {
  ECONNREFUSED: "o servidor recusou a conexão ou está fora do ar",
  ConnectionRefused: "o servidor recusou a conexão ou está fora do ar",
  ENOTFOUND: "o endereço não foi encontrado: confira a internet e o baseURL",
  EAI_AGAIN: "o endereço não foi encontrado: confira a internet e o baseURL",
  ENETUNREACH: "a rede não está acessível: confira a internet",
  ENETDOWN: "a rede não está acessível: confira a internet",
  EHOSTUNREACH: "o servidor não está acessível: confira a internet",
  UND_ERR_CONNECT_TIMEOUT: CONNECT_TIMED_OUT,
  FailedToOpenSocket: "não foi possível abrir a conexão: confira a internet e o baseURL",
};

const UNTRUSTED_CERTIFICATE =
  "o certificado do servidor não é confiável: se a sua rede inspeciona HTTPS, aponte NODE_EXTRA_CA_CERTS para o certificado dela (.pem)";

/** Failures that only end when someone changes the setup: repeating the request does not help. */
const SETUP_FAILURE_CODES: Record<string, string> = {
  SELF_SIGNED_CERT_IN_CHAIN: UNTRUSTED_CERTIFICATE,
  DEPTH_ZERO_SELF_SIGNED_CERT: UNTRUSTED_CERTIFICATE,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: UNTRUSTED_CERTIFICATE,
  UNABLE_TO_GET_ISSUER_CERT: UNTRUSTED_CERTIFICATE,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: UNTRUSTED_CERTIFICATE,
  CERT_HAS_EXPIRED: "o certificado do servidor venceu: confira a data e a hora do computador",
  CERT_NOT_YET_VALID: "o certificado do servidor ainda não vale: confira a data e a hora do computador",
  ERR_TLS_CERT_ALTNAME_INVALID: "o certificado do servidor é de outro endereço: confira o endereço e o proxy",
  [INVALID_PROXY]: "o endereço em HTTP_PROXY ou HTTPS_PROXY é inválido: use o formato http://servidor:porta",
};

/** What to change in the setup (certificate, proxy) for the request to work; undefined for other errors. */
export function setupFailureReason(err: unknown): string | undefined {
  for (const e of causeChain(err)) {
    if (e.status !== undefined) return undefined;
    if (typeof e.code === "string" && Object.hasOwn(SETUP_FAILURE_CODES, e.code)) return SETUP_FAILURE_CODES[e.code];
  }
  return undefined;
}

/** Why the request never reached the provider (the SDK only says "Connection error."); undefined for other errors. */
export function connectFailureReason(err: unknown): string | undefined {
  const setup = setupFailureReason(err);
  if (setup) return setup;
  for (const e of causeChain(err)) {
    if (e.status !== undefined) return undefined;
    if (typeof e.code === "string" && Object.hasOwn(CONNECT_FAILURE_CODES, e.code)) return CONNECT_FAILURE_CODES[e.code];
    // Windows gives up on its own after about 21 s. Without `connect` (or the list of addresses
    // tried), ETIMEDOUT is an open connection that died: `isConnectionDrop`.
    if (e.code === "ETIMEDOUT" && (e.syscall === "connect" || Array.isArray(e.errors))) return CONNECT_TIMED_OUT;
  }
  return undefined;
}

/** A proxy's error page as one line of text; undefined when the message is not HTML. */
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
