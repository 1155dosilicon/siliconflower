import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/**
 * Local OpenAI-compatible Chat Completions server for the e2e tests. It listens on
 * 127.0.0.1:0 (no external network) and plays a programmable script per request:
 * plain text (optionally in chunks with a delay), tool calls, or an HTTP error.
 */

export interface FakeToolCall {
  name: string;
  arguments: Record<string, unknown> | string;
}

export type FakeScript =
  | {
      kind: "text";
      text: string;
      /** Split the text into this many streamed chunks (default: 1). */
      chunks?: number;
      /** Exact streamed pieces, in place of `chunks` (useful to control where line breaks fall). */
      pieces?: string[];
      /** Wait this long before each chunk after the first (streamed responses). */
      chunkDelayMs?: number;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    }
  | {
      kind: "tool_calls";
      calls: FakeToolCall[];
      /** Optional assistant text sent with the tool calls. */
      text?: string;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    }
  | {
      /** Raw stream deltas, sent in this order; the response then stays open until the client leaves. */
      kind: "stall";
      deltas: Record<string, unknown>[];
    }
  | { kind: "error"; status: number; message: string };

export interface FakeProviderRequest {
  model: string;
  stream: boolean;
  messages: unknown[];
  json: Record<string, unknown>;
  /** The client hung up before the response ended. */
  disconnected: boolean;
}

export interface FakeProviderOptions {
  /** Picks the script by the request, before the queue: for requests with no fixed order. */
  route?: (request: FakeProviderRequest) => FakeScript | undefined;
}

export interface FakeProvider {
  /** Full base URL to use as `baseURL` (ends in `/v1`). */
  baseURL: string;
  requests: FakeProviderRequest[];
  enqueue(...scripts: FakeScript[]): void;
  close(): Promise<void>;
}

const argsString = (args: FakeToolCall["arguments"]): string => (typeof args === "string" ? args : JSON.stringify(args));

function splitText(text: string, chunks: number): string[] {
  if (chunks <= 1 || text.length < 2) return [text];
  const size = Math.ceil(text.length / chunks);
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function respond(
  req: IncomingMessage,
  res: ServerResponse,
  body: Record<string, unknown>,
  script: FakeScript,
  nextId: () => number
): Promise<void> {
  res.on("error", () => {});
  if (script.kind === "error") {
    jsonResponse(res, script.status, { error: { message: script.message } });
    return;
  }
  const model = String(body.model ?? "fake-model");
  if (script.kind === "stall") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    for (const delta of script.deltas) {
      const payload = { id: `chatcmpl_fake_${nextId()}`, object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: null }] };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
    return;
  }
  const usageIn = script.usage ?? {};
  const promptTokens = usageIn.prompt_tokens ?? 12;
  const completionTokens = usageIn.completion_tokens ?? 8;
  const usage = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
  let id = `chatcmpl_fake_${nextId()}`;
  const created = Math.floor(Date.now() / 1000);
  const toolCalls =
    script.kind === "tool_calls"
      ? script.calls.map((call, index) => ({
          id: `call_fake_${nextId()}_${index}`,
          type: "function" as const,
          function: { name: call.name, arguments: argsString(call.arguments) },
        }))
      : undefined;

  if (!body.stream) {
    const content = script.kind === "tool_calls" ? (script.text ?? null) : script.text;
    jsonResponse(res, 200, {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
          finish_reason: toolCalls ? "tool_calls" : "stop",
        },
      ],
      usage,
    });
    return;
  }

  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const send = (payload: unknown) => {
    if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  const chunk = (choices: unknown[]) => ({ id, object: "chat.completion.chunk", created, model, choices });

  if (script.kind === "tool_calls") {
    send(
      chunk([
        {
          index: 0,
          delta: {
            role: "assistant",
            ...(script.text ? { content: script.text } : {}),
            tool_calls: script.calls.map((call, index) => ({
              index,
              id: toolCalls![index]!.id,
              type: "function",
              function: { name: call.name, arguments: argsString(call.arguments) },
            })),
          },
          finish_reason: null,
        },
      ])
    );
    send(chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]));
  } else {
    const pieces = script.pieces ?? splitText(script.text, script.chunks ?? 1);
    const delayMs = script.chunkDelayMs ?? 0;
    for (let i = 0; i < pieces.length; i++) {
      if (i > 0 && delayMs > 0) {
        await wait(delayMs);
        if (res.destroyed || req.socket.destroyed) return;
      }
      send(
        chunk([
          {
            index: 0,
            delta: { ...(i === 0 ? { role: "assistant" } : {}), content: pieces[i] },
            finish_reason: null,
          },
        ])
      );
    }
    if (res.destroyed || req.socket.destroyed) return;
    send(chunk([{ index: 0, delta: {}, finish_reason: "stop" }]));
  }
  if (res.destroyed || req.socket.destroyed) return;
  send({ id, object: "chat.completion.chunk", created, model, choices: [], usage });
  if (!res.destroyed && !res.writableEnded) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

export async function startFakeProvider(scripts: FakeScript[] = [], options: FakeProviderOptions = {}): Promise<FakeProvider> {
  const queue = [...scripts];
  const requests: FakeProviderRequest[] = [];
  let counter = 0;
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method !== "POST" || !path.endsWith("/chat/completions")) {
      jsonResponse(res, 404, { error: { message: `rota desconhecida: ${req.method} ${path}` } });
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (part) => chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part)));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch {
        /* keep the empty body */
      }
      const request: FakeProviderRequest = {
        model: typeof body.model === "string" ? body.model : "",
        stream: Boolean(body.stream),
        messages: Array.isArray(body.messages) ? body.messages : [],
        json: body,
        disconnected: false,
      };
      requests.push(request);
      res.on("close", () => {
        request.disconnected = !res.writableEnded;
      });
      const script = options.route?.(request) ?? (queue.length ? queue.shift()! : ({ kind: "text", text: "ok" } satisfies FakeScript));
      void respond(req, res, body, script, () => ++counter).catch(() => {
        if (!res.writableEnded) res.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    enqueue: (...next) => queue.push(...next),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
