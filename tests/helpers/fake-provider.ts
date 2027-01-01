import { events, line, message, text, tool, stop, usage, type Part, type WireUsage } from "./wire.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/**
 * Local Anthropic Messages server for the e2e tests. It listens on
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
      usage?: WireUsage;
    }
  | {
      kind: "tool_calls";
      calls: FakeToolCall[];
      /** Optional assistant text sent with the tool calls. */
      text?: string;
      usage?: WireUsage;
    }
  | {
      /** The start of a response, which then stays open until the client leaves. */
      kind: "stall";
      parts: Part[];
    }
  | { kind: "error"; status: number; message: string; code?: string };

export interface FakeProviderRequest {
  model: string;
  stream: boolean;
  /** Messages as sent; `flat(request.json)` shows them one by one, with the system prompt. */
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
  /** To use as `baseURL`. */
  baseURL: string;
  requests: FakeProviderRequest[];
  enqueue(...scripts: FakeScript[]): void;
  close(): Promise<void>;
}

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
    jsonResponse(res, script.status, { request_id: `req_fake_${nextId()}`, code: script.code ?? "InvalidParameter", message: script.message });
    return;
  }
  const model = String(body.model ?? "fake-model");
  const openStream = () => res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  if (script.kind === "stall") {
    openStream();
    for (const event of events(script.parts, model)) res.write(line(event));
    return;
  }
  const used = usage({ input: 12, output: 8, ...script.usage });
  const parts: Part[] =
    script.kind === "tool_calls"
      ? [
          ...(script.text ? [text(script.text)] : []),
          ...script.calls.map((call, index) => tool(call.name, call.arguments, `call_fake_${nextId()}_${index}`)),
          stop("tool_use"),
          used,
        ]
      : [...(script.pieces ?? splitText(script.text, script.chunks ?? 1)).map(text), stop(), used];
  if (!body.stream) {
    jsonResponse(res, 200, message(parts, model));
    return;
  }
  openStream();
  const delayMs = script.kind === "text" ? (script.chunkDelayMs ?? 0) : 0;
  let pieces = 0;
  for (const event of events(parts, model)) {
    if (delayMs > 0 && event.type === "content_block_delta" && pieces++ > 0) await wait(delayMs);
    if (res.destroyed || req.socket.destroyed) return;
    res.write(line(event));
  }
  res.end();
}

export async function startFakeProvider(scripts: FakeScript[] = [], options: FakeProviderOptions = {}): Promise<FakeProvider> {
  const queue = [...scripts];
  const requests: FakeProviderRequest[] = [];
  let counter = 0;
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method !== "POST" || !path.endsWith("/v1/messages")) {
      jsonResponse(res, 404, { code: "NotFound", message: `rota desconhecida: ${req.method} ${path}` });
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
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    enqueue: (...next) => queue.push(...next),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
