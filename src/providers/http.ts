/** Timeouts and SSE reading shared by every provider adapter (and by the OpenAI-compatible loop). */
import { httpError } from "./errors.js";

export const STREAM_CONNECT_TIMEOUT_MS = 300_000;
/** Time without any data in an open stream: the provider or the network stopped answering. */
export const STREAM_IDLE_TIMEOUT_MS = 300_000;

export const connectTimeoutMessage = () => `Sem resposta da API após ${STREAM_CONNECT_TIMEOUT_MS / 1000}s (timeout de conexão)`;

/** Races a promise against a timeout and the abort signal (the SDK-less pendant of the SDK call). */
export async function withConnectTimeout<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onTimeout?: () => void,
  ms = STREAM_CONNECT_TIMEOUT_MS,
  message: () => string = connectTimeoutMessage
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      onTimeout?.();
      reject(new Error(message()));
    }, ms);

    const onAbort = () => {
      cleanup();
      reject(new DOMException("Abortado", "AbortError"));
    };

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    if (signal?.aborted) {
      cleanup();
      reject(new DOMException("Abortado", "AbortError"));
      return;
    }

    signal?.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (v) => { cleanup(); resolve(v); },
      (e) => { cleanup(); reject(e); }
    );
  });
}

/**
 * The chunks of a stream, failing when none arrives for `idleMs`: without this, a provider
 * that stops in the middle of an answer leaves the turn waiting forever.
 */
export async function* withIdleTimeout<T>(
  source: AsyncIterable<T>,
  signal: AbortSignal | undefined,
  onTimeout: () => void,
  idleMs = STREAM_IDLE_TIMEOUT_MS
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  const message = () => `A API parou de enviar dados por ${Math.round(idleMs / 1000)}s no meio da resposta (stream travado).`;
  try {
    while (true) {
      const next = await withConnectTimeout(iterator.next(), signal, onTimeout, idleMs, message);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    // Not awaited: on a stalled stream the provider's iterator may never answer.
    void iterator.return?.()?.catch?.(() => {});
  }
}

/** Text of every `data:` line of a Server-Sent Events response, in order. */
export async function* readSSE(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  onIdle?: () => void
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = body.getReader();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let finished = false;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { timedOut = true; onIdle?.(); void reader.cancel().catch(() => {}); }, STREAM_IDLE_TIMEOUT_MS);
  };
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    resetIdle();
    for (;;) {
      if (signal?.aborted) throw new DOMException("Abortado", "AbortError");
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      resetIdle();
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.startsWith("data:")) yield line.slice(5).trimStart();
      }
    }
    if (signal?.aborted) throw new DOMException("Abortado", "AbortError");
    if (timedOut) throw new Error(`A API parou de enviar dados por ${Math.round(STREAM_IDLE_TIMEOUT_MS / 1000)}s no meio da resposta (stream travado).`);
    if (buffer.startsWith("data:")) yield buffer.slice(5).trimStart();
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    signal?.removeEventListener("abort", onAbort);
    // Leaving early (consumer break/throw, abort, idle timeout): close the body too, otherwise
    // the HTTP connection stays open until the provider decides to finish the stream.
    if (!finished) {
      try { await reader.cancel(); } catch { /* stream already errored or closed */ }
    }
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

/** POST JSON and check the status, turning a refusal into the shared error shape. */
export async function postStream(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
  httpErrorFactory?: (res: Response) => Promise<Error>
): Promise<Response> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await withConnectTimeout(
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      }),
      signal,
      () => controller.abort()
    );
    if (!res.ok) throw await (httpErrorFactory ? httpErrorFactory(res) : defaultHttpError(res));
    return res;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function defaultHttpError(res: Response): Promise<Error> {
  return httpError(res);
}
