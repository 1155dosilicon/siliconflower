/**
 * Anthropic Messages on the wire, for the fake providers of the tests: a response is described by
 * its parts, and `flat` shows a request as a plain list of messages, for the tests that care about
 * what was sent and not about how the blocks are grouped (`tests/anthropic-messages.test.ts` does).
 */

export interface WireUsage {
  /** New input: neither read from the cache nor written to it. */
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
}

export type Part =
  | { text: string }
  | { think: string; signature?: string }
  | { redacted: string }
  /** `args` goes as it is when it is text: broken JSON is a case to test. */
  | { tool: string; id?: string; args?: Record<string, unknown> | string }
  | { stop: string }
  | { usage: WireUsage };

export const text = (value: string): Part => ({ text: value });
export const think = (value: string, signature?: string): Part => ({ think: value, ...(signature === undefined ? {} : { signature }) });
export const tool = (name: string, args: Record<string, unknown> | string = {}, id?: string): Part => ({ tool: name, args, ...(id ? { id } : {}) });
export const stop = (reason = "end_turn"): Part => ({ stop: reason });
export const usage = (value: WireUsage): Part => ({ usage: value });

let ids = 0;
const toolId = (part: { id?: string }) => part.id ?? `toolu_fake_${++ids}`;
const argsText = (args: Record<string, unknown> | string | undefined) => (typeof args === "string" ? args : JSON.stringify(args ?? {}));

export const wireUsage = (value: WireUsage = {}) => ({
  input_tokens: value.input ?? 0,
  output_tokens: value.output ?? 0,
  cache_read_input_tokens: value.cached ?? 0,
  cache_creation_input_tokens: value.cacheWrite ?? 0,
});

type WireEvent = { type: string; [key: string]: unknown };

/**
 * The events of a streamed response. Parts of the same kind in a row are pieces of one block. Without
 * a `stop` part, the stream ends with no `stop_reason`, like a connection closed halfway; without a
 * `usage` part, no usage is reported.
 */
export function events(parts: Part[], model = "fake-model"): WireEvent[] {
  const out: WireEvent[] = [
    { type: "ping" },
    { type: "message_start", message: { id: "msg_fake", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: wireUsage() } },
  ];
  let index = -1;
  let open: "text" | "thinking" | undefined;
  const close = () => {
    if (open) out.push({ type: "content_block_stop", index });
    open = undefined;
  };
  const begin = (block: Record<string, unknown>) => {
    close();
    out.push({ type: "content_block_start", index: ++index, content_block: block });
  };
  const delta = (value: Record<string, unknown>) => out.push({ type: "content_block_delta", index, delta: value });
  for (const part of parts) {
    if ("text" in part) {
      if (open !== "text") begin({ type: "text", text: "" });
      open = "text";
      delta({ type: "text_delta", text: part.text });
    } else if ("think" in part) {
      if (open !== "thinking") begin({ type: "thinking", thinking: "", signature: "" });
      open = "thinking";
      delta({ type: "thinking_delta", thinking: part.think });
      if (part.signature !== undefined) {
        delta({ type: "signature_delta", signature: part.signature });
        close();
      }
    } else if ("redacted" in part) {
      begin({ type: "redacted_thinking", data: part.redacted });
      out.push({ type: "content_block_stop", index });
    } else if ("tool" in part) {
      begin({ type: "tool_use", id: toolId(part), name: part.tool, input: {} });
      delta({ type: "input_json_delta", partial_json: argsText(part.args) });
      out.push({ type: "content_block_stop", index });
    }
  }
  const reason = parts.find((part) => "stop" in part)?.stop;
  const used = parts.find((part) => "usage" in part)?.usage;
  if (reason !== undefined || used) {
    close();
    out.push({ type: "message_delta", delta: { stop_reason: reason ?? null, stop_sequence: null }, ...(used ? { usage: wireUsage(used) } : {}) });
    out.push({ type: "message_stop" });
  }
  return out;
}

/** One event as the provider writes it. */
export const line = (event: WireEvent): string => `event:${event.type}\ndata:${JSON.stringify(event)}\n\n`;

export const sseBody = (parts: Part[]): string => events(parts).map(line).join("");

/** A streamed response with these parts. */
export const sse = (...parts: Part[]): Response => new Response(sseBody(parts), { headers: { "Content-Type": "text/event-stream" } });

/** The body of a non-streaming response with these parts. */
export function message(parts: Part[], model = "fake-model"): Record<string, unknown> {
  const content = parts.flatMap((part): Record<string, unknown>[] => {
    if ("text" in part) return [{ type: "text", text: part.text }];
    if ("think" in part) return [{ type: "thinking", thinking: part.think, signature: part.signature ?? "" }];
    if ("tool" in part) return [{ type: "tool_use", id: toolId(part), name: part.tool, input: typeof part.args === "string" ? JSON.parse(part.args) : (part.args ?? {}) }];
    return [];
  });
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: parts.find((part) => "stop" in part)?.stop ?? (parts.some((part) => "tool" in part) ? "tool_use" : "end_turn"),
    stop_sequence: null,
    usage: wireUsage(parts.find((part) => "usage" in part)?.usage),
  };
}

/** A refusal in the format of Alibaba: `code` and `message` at the top of the body. */
export const refusal = (message: string, status = 400, code = "InvalidParameter"): Response =>
  Response.json({ request_id: "req-fake", code, message }, { status });

export interface FlatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Thinking sent back with an assistant message. */
  thinking?: string;
  calls?: { id: string; name: string; args: Record<string, unknown> }[];
  /** Which call a `tool` message answers. */
  callId?: string;
  /** Image and video blocks sent with a user message. */
  media?: Record<string, any>[];
}

/**
 * The request as one entry per message, in the order sent: the system prompt first, each tool result
 * apart, and each text of a user message (the request, an adjustment, the note of a file) apart too.
 */
export function flat(body: { system?: unknown; messages?: unknown }): FlatMessage[] {
  const blocksOf = (content: unknown): Record<string, any>[] =>
    typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  const textOf = (content: unknown) => blocksOf(content).filter((b) => b.type === "text").map((b) => b.text).join("");
  const out: FlatMessage[] = body.system === undefined ? [] : [{ role: "system", content: textOf(body.system) }];
  for (const message of (body.messages ?? []) as { role: "user" | "assistant"; content: unknown }[]) {
    const blocks = blocksOf(message.content);
    if (message.role === "assistant") {
      const thinking = blocks.filter((b) => b.type === "thinking").map((b) => b.thinking).join("");
      const calls = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, args: b.input }));
      out.push({ role: "assistant", content: textOf(blocks), ...(thinking ? { thinking } : {}), ...(calls.length ? { calls } : {}) });
      continue;
    }
    for (const block of blocks) {
      if (block.type === "tool_result") out.push({ role: "tool", callId: block.tool_use_id, content: textOf(block.content) });
      else if (block.type === "text") out.push({ role: "user", content: block.text });
      else {
        const last = out.at(-1);
        if (last?.role === "user") (last.media ??= []).push(block);
        else out.push({ role: "user", content: "", media: [block] });
      }
    }
  }
  return out;
}
