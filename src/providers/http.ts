/** Timeouts shared by the OpenAI-compatible loop (connect timeout and stalled-stream timeout). */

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
