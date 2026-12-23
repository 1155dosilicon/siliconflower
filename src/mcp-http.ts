/**
 * `fetch` for the Streamable HTTP transport. The SDK does not tell a request whose response stream
 * ended without its answer (the server died): the call waited for its whole timeout, minutes. Here
 * the stream ends with a JSON-RPC error for that request instead. A stream with event ids is left
 * alone, since the SDK resumes it by itself.
 */
export async function fetchWithStreamEnd(url: string | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, init);
  const id = requestId(init);
  if (id === undefined || !response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let line = "";
  let data = "";
  let settled = false; // answered, or resumable
  const read = (chunk: Uint8Array) => {
    const lines = (line + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
    line = lines.pop()!;
    for (const text of lines) {
      if (/^id:\s*\S/.test(text)) settled = true;
      else if (text.startsWith("data:")) data += `${text.slice(5)}\n`;
      else if (!text) {
        if (data && isAnswer(data, id)) settled = true;
        data = "";
      }
    }
  };
  const lost = () => {
    const error = { jsonrpc: "2.0", id, error: { code: -32000, message: "a conexão com o servidor MCP caiu antes da resposta; o pedido pode ter sido executado" } };
    return new TextEncoder().encode(`\n\nevent: message\ndata: ${JSON.stringify(error)}\n\n`);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) {
          if (!settled) read(value);
          controller.enqueue(value);
          return;
        }
      } catch (error) {
        if (settled || init?.signal?.aborted) return controller.error(error);
      }
      if (!settled) controller.enqueue(lost());
      controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** Id of the single JSON-RPC request in this POST, if it is one. */
function requestId(init: RequestInit | undefined): string | number | undefined {
  if (init?.method !== "POST" || typeof init.body !== "string") return undefined;
  try {
    const message = JSON.parse(init.body) as { id?: string | number; method?: string };
    return message.method ? message.id : undefined;
  } catch {
    return undefined;
  }
}

function isAnswer(data: string, id: string | number): boolean {
  try {
    const message = JSON.parse(data) as { id?: unknown; result?: unknown; error?: unknown };
    return message.id === id && (message.result !== undefined || message.error !== undefined);
  } catch {
    return false;
  }
}
