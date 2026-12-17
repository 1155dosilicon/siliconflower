/**
 * Error classification shared by the provider adapters and the OpenAI-compatible loop.
 * Kept free of SDK types: the adapters throw plain objects shaped like the OpenAI SDK error
 * (`{ status, message, headers, error }`), which is what the retry rules read.
 */

export class ContextOverflowError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "ContextOverflowError";
  }
}

/** Rate limit or a provider-side failure: the same request usually works again a moment later. */
export function isTransientFailure(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === 408 || status === 429 || (typeof status === "number" && status >= 500);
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
  if (err instanceof ContextOverflowError) return true;
  const text = errorText(err);
  if (/context_length|context length|maximum context|context window|prompt is too long|too many tokens|reduce the length|input is too long|exceeds the (model'?s )?(maximum )?context/i.test(text)) return true;
  // Gemini reports a context overflow as "The input token count (X) exceeds the maximum number
  // of tokens allowed (Y)." That wording can also show up in a refused output ceiling, so it
  // only counts as a context overflow when it is not an output-limit rejection.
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
    /too large|exceed|maximum|less than|at most|range|between/i.test(text)
  );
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

/** Error thrown by the fetch-based adapters for a non-2xx answer. */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly error?: { message?: string; type?: string; code?: string };
  readonly headers?: Headers;

  constructor(status: number, message: string, opts: { error?: ProviderHttpError["error"]; headers?: Headers } = {}) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = status;
    this.error = opts.error;
    this.headers = opts.headers;
  }
}

/** Turns a non-2xx HTTP response into a ProviderHttpError with the provider's own message. */
export async function httpError(res: Response): Promise<ProviderHttpError> {
  const headers = res.headers;
  const raw = await res.text().catch(() => "");
  let message = raw.trim().slice(0, 1000) || `HTTP ${res.status}`;
  let error: ProviderHttpError["error"];
  try {
    const body = JSON.parse(raw) as { error?: { message?: string; type?: string; code?: string } | string; message?: string };
    if (body && typeof body === "object") {
      if (typeof body.error === "string") message = body.error;
      else if (body.error && typeof body.error === "object") {
        error = body.error;
        message = body.error.message ?? message;
      } else if (typeof body.message === "string") message = body.message;
    }
  } catch {
    // Not JSON: the raw text already is the best message there is.
  }
  return new ProviderHttpError(res.status, message, { error, headers });
}
