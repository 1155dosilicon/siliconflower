import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkProvider } from "../src/provider-check.js";
import { resolveModelPrice } from "../src/cost.js";
import { contextWindowFor, modelSpec } from "../src/providers/catalog.js";
import { ContextOverflowError, ProviderHttpError, isContextOverflow, isOutputLimitRejection } from "../src/providers/errors.js";
import { readSSE } from "../src/providers/http.js";
import { anthropicMessagesAdapter, googleGeminiAdapter, openaiResponsesAdapter } from "../src/providers/index.js";
import { runProviderStep, type AttemptGenerator } from "../src/providers/retry.js";
import type { AppConfig, ChatMessage, StreamEvent } from "../src/types.js";

const root = join(import.meta.dir, "..");

const config = (overrides: Partial<AppConfig> = {}): AppConfig => ({
  baseURL: "https://exemplo.test/v1",
  apiKey: "k-123456789",
  model: "modelo",
  reasoning: "none",
  ...overrides,
});

function mediaMessages(): ChatMessage[] {
  return [
    {
      role: "user",
      content: "veja o anexo",
      media: [{ kind: "image", path: "/tmp/a.png", mime: "image/png", data: "QUJD" }],
    },
  ];
}

async function drain<T>(gen: AsyncGenerator<StreamEvent, T>): Promise<{ events: StreamEvent[]; result: T }> {
  const events: StreamEvent[] = [];
  for (;;) {
    const next = await gen.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value);
  }
}

function sseServer(events: unknown[]): { url: string; stop: () => void } {
  const encoder = new TextEncoder();
  const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch() {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(payload));
            controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } }
      );
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

describe("M09 — retry não descarta mídia por causa do limite de saída", () => {
  test("400 de max_tokens baixa o limite e mantém o anexo no histórico", async () => {
    const messages = mediaMessages();
    const limits: number[] = [];
    let attempt = 0;
    const gen = runProviderStep(
      {
        config: config(),
        model: "claude-sonnet-4-5",
        messages,
        tools: [],
        reasoning: "none",
        outputLimit: 100_000,
      },
      (state): AttemptGenerator => {
        limits.push(state.outputLimit);
        attempt++;
        return (async function* () {
          if (attempt === 1) throw new ProviderHttpError(400, "max_tokens: 100000 is too large; this model supports at most 16384 tokens");
          yield { type: "text" as const, text: "ok" };
          return { content: "ok", thinking: "", toolCalls: [], finishReason: "stop" };
        })();
      }
    );
    const { events, result } = await drain(gen);

    expect(limits).toEqual([100_000, 16_384]);
    expect(result.content).toBe("ok");
    expect(messages[0]?.media?.[0]?.data).toBe("QUJD");
    expect(messages[0]?.media?.[0]?.rejected).toBeUndefined();
    expect(events.some((e) => e.type === "retry" && /anexo/.test(e.message))).toBe(false);
  });

  test("400 genérico com mídia continua descartando o anexo e repetindo", async () => {
    const messages = mediaMessages();
    let attempt = 0;
    const gen = runProviderStep(
      {
        config: config(),
        model: "claude-sonnet-4-5",
        messages,
        tools: [],
        reasoning: "none",
        outputLimit: 100_000,
      },
      (): AttemptGenerator => {
        attempt++;
        return (async function* () {
          if (attempt === 1) throw new ProviderHttpError(400, "invalid image payload");
          yield { type: "text" as const, text: "ok" };
          return { content: "ok", thinking: "", toolCalls: [], finishReason: "stop" };
        })();
      }
    );
    const { events, result } = await drain(gen);

    expect(result.content).toBe("ok");
    expect(messages[0]?.media?.[0]?.data).toBeUndefined();
    expect(messages[0]?.media?.[0]?.rejected).toBe(true);
    expect(events.some((e) => e.type === "retry" && /anexo/.test(e.message))).toBe(true);
  });

  test("mesmo esgotado o retry do limite, a mídia não é culpada", async () => {
    const messages = mediaMessages();
    let attempts = 0;
    const gen = runProviderStep(
      {
        config: config(),
        model: "claude-sonnet-4-5",
        messages,
        tools: [],
        reasoning: "none",
        outputLimit: 100_000,
      },
      (state): AttemptGenerator => {
        attempts++;
        return (async function* () {
          throw new ProviderHttpError(400, `max_tokens: ${state.outputLimit} is too large`);
        })();
      }
    );
    await expect(drain(gen)).rejects.toThrow(/max_tokens/);
    expect(attempts).toBe(2);
    expect(messages[0]?.media?.[0]?.data).toBe("QUJD");
    expect(messages[0]?.media?.[0]?.rejected).toBeUndefined();
  });
});

describe("M10 — estouro de contexto do Gemini", () => {
  test("isContextOverflow reconhece a mensagem do Gemini", () => {
    const message = "The input token count (1048576) exceeds the maximum number of tokens allowed (1048575).";
    expect(isContextOverflow(new ProviderHttpError(400, message))).toBe(true);
    expect(isContextOverflow({ status: 400, error: { message } })).toBe(true);
  });

  test("erro do limite de saída não é confundido com estouro de contexto", () => {
    const message = "max_tokens: 100000 exceeds the maximum number of tokens allowed (16384)";
    expect(isOutputLimitRejection(new ProviderHttpError(400, message))).toBe(true);
    expect(isContextOverflow(new ProviderHttpError(400, message))).toBe(false);
    // A real context overflow that mentions max_tokens incidentally is still a context overflow.
    expect(
      isContextOverflow({ status: 400, error: { message: "This model's maximum context length is 8192 tokens; max_tokens was 100" } })
    ).toBe(true);
  });

  test("o retry transforma o 400 do Gemini em ContextOverflowError", async () => {
    const gen = runProviderStep(
      {
        config: config({ model: "gemini-2.5-pro", provider: "google-gemini" }),
        model: "gemini-2.5-pro",
        messages: [{ role: "user", content: "oi" }],
        tools: [],
        reasoning: "none",
        outputLimit: 1000,
      },
      (): AttemptGenerator =>
        (async function* () {
          throw new ProviderHttpError(400, "The input token count (1048576) exceeds the maximum number of tokens allowed (1048575).");
        })()
    );
    let err: unknown;
    try {
      for await (const _ of gen) {
        /* nothing */
      }
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContextOverflowError);
  });
});

describe("M11 — preço por modelo separado no catálogo", () => {
  test("opus/sonnet e gpt-4.1/gpt-4o têm entradas próprias", () => {
    expect(modelSpec("claude-sonnet-4-5")?.id).toBe("claude-sonnet-4");
    expect(modelSpec("anthropic/claude-opus-4-5")?.id).toBe("claude-opus-4");
    expect(modelSpec("gpt-4o-mini")?.id).toBe("gpt-4o");
    expect(modelSpec("gpt-4.1-mini")?.id).toBe("gpt-4.1");
    expect(contextWindowFor("gpt-4o")).toBe(128_000);
    expect(contextWindowFor("gpt-4.1")).toBe(1_047_576);
  });

  test("resolveModelPrice prioriza o prefixo do nome sobre o specId", () => {
    const claude = {
      "claude-opus-4": { input: 15, output: 75 },
      "claude-sonnet-4": { input: 3, output: 15 },
    };
    expect(resolveModelPrice(claude, "claude-sonnet-4-5")?.key).toBe("claude-sonnet-4");
    expect(resolveModelPrice(claude, "claude-opus-4-5")?.key).toBe("claude-opus-4");

    const gpt = {
      "gpt-4.1": { input: 2, output: 8 },
      "gpt-4o": { input: 2.5, output: 10 },
      "gpt-4o-mini": { input: 0.15, output: 0.6 },
    };
    expect(resolveModelPrice(gpt, "gpt-4o-mini-2024-07-18")?.key).toBe("gpt-4o-mini");
    expect(resolveModelPrice(gpt, "gpt-4.1-mini")?.key).toBe("gpt-4.1");

    // Um gpt-4o-mini não pode herdar o preço de gpt-4.1 só porque o catálogo antigo os agrupava.
    expect(resolveModelPrice({ "gpt-4.1": { input: 2, output: 8 } }, "gpt-4o-mini")).toBeUndefined();
  });
});

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function captureFetch(responses: Response[]): { calls: CapturedRequest[]; fetchImpl: typeof fetch } {
  const calls: CapturedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({
      url,
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return responses[Math.min(calls.length - 1, responses.length - 1)]!;
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const okJson = () => new Response("{}", { status: 200 });

describe("M14 — provider-check usa a URL e o envelope do provedor nativo", () => {
  test("Anthropic (host inferido) usa /v1/messages e x-api-key", async () => {
    const { calls, fetchImpl } = captureFetch([okJson()]);
    const check = await checkProvider(
      { baseURL: "https://api.anthropic.com/v1", apiKey: "k-123456789", model: "claude-sonnet-4-5" },
      fetchImpl
    );
    expect(check.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]?.headers["x-api-key"]).toBe("k-123456789");
    expect(calls[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(calls[0]?.headers.Authorization).toBeUndefined();
    expect(calls[0]?.body.max_tokens).toBe(16);
    expect(calls[0]?.body.stream).toBe(true);
    expect(Array.isArray(calls[0]?.body.messages)).toBe(true);
  });

  test("Gemini (host inferido) usa streamGenerateContent e x-goog-api-key", async () => {
    const { calls, fetchImpl } = captureFetch([okJson()]);
    const check = await checkProvider(
      { baseURL: "https://generativelanguage.googleapis.com/v1beta", apiKey: "k-123456789", model: "gemini-2.5-pro" },
      fetchImpl
    );
    expect(check.ok).toBe(true);
    expect(calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
    );
    expect(calls[0]?.headers["x-goog-api-key"]).toBe("k-123456789");
    expect(calls[0]?.headers.Authorization).toBeUndefined();
    expect((calls[0]?.body.generationConfig as Record<string, unknown> | undefined)?.maxOutputTokens).toBe(16);
    expect(Array.isArray(calls[0]?.body.contents)).toBe(true);
  });

  test("Responses usa /v1/responses e o envelope de input", async () => {
    const { calls, fetchImpl } = captureFetch([okJson()]);
    const check = await checkProvider(
      { baseURL: "https://api.openai.com/v1", apiKey: "k-123456789", model: "gpt-5", provider: "openai-responses" },
      fetchImpl
    );
    expect(check.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(calls[0]?.headers.Authorization).toBe("Bearer k-123456789");
    expect(calls[0]?.body.max_output_tokens).toBe(16);
    expect(calls[0]?.body.stream).toBe(true);
    expect(Array.isArray(calls[0]?.body.input)).toBe(true);
  });

  test("provider nativo explícito em host arbitrário não usa /chat/completions", async () => {
    const { calls, fetchImpl } = captureFetch([okJson()]);
    const check = await checkProvider(
      { baseURL: "https://gateway.exemplo.test", apiKey: "k-123456789", model: "claude-sonnet-4-5", provider: "anthropic-messages" },
      fetchImpl
    );
    expect(check.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://gateway.exemplo.test/v1/messages");
  });

  test("erro nativo preserva o status e esconde a chave", async () => {
    const { fetchImpl } = captureFetch([
      new Response(
        JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key: k-123456789" } }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      ),
    ]);
    const check = await checkProvider(
      { baseURL: "https://api.anthropic.com/v1", apiKey: "k-123456789", model: "claude-sonnet-4-5" },
      fetchImpl
    );
    expect(check.ok).toBe(false);
    expect(check.status).toBe(401);
    expect(check.message).toContain("invalid x-api-key");
    expect(check.message).toContain("***");
    expect(check.message).not.toContain("k-123456789");
  });
});

describe("B01 — readSSE cancela o reader ao sair cedo/erro", () => {
  test("saída antecipada do consumidor cancela o reader", async () => {
    const encoder = new TextEncoder();
    let cancelCalled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: um\n\ndata: dois\n\n"));
      },
      cancel() {
        cancelCalled = true;
      },
    });
    const seen: string[] = [];
    for await (const data of readSSE(body)) {
      seen.push(data);
      break;
    }
    expect(seen).toEqual(["um"]);
    expect(cancelCalled).toBe(true);
  });

  test("erro de leitura cancela o reader e propaga o erro", async () => {
    let cancelCalled = false;
    const body = {
      getReader() {
        return {
          read: async () => {
            throw new Error("falha na leitura");
          },
          cancel: async () => {
            cancelCalled = true;
          },
          releaseLock() {},
        };
      },
    } as unknown as ReadableStream<Uint8Array>;
    await expect(readSSE(body).next()).rejects.toThrow("falha na leitura");
    expect(cancelCalled).toBe(true);
  });

  test("stream consumido até o fim não cancela o reader", async () => {
    const encoder = new TextEncoder();
    let cancelCalled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: um\n\n"));
        controller.close();
      },
      cancel() {
        cancelCalled = true;
      },
    });
    const seen: string[] = [];
    for await (const data of readSSE(body)) seen.push(data);
    expect(seen).toEqual(["um"]);
    expect(cancelCalled).toBe(false);
  });
});

describe("B02 — Anthropic max_tokens com tool_use truncado", () => {
  test("stop_reason max_tokens vira length, não tool_calls", async () => {
    const sse = sseServer([
      { type: "message_start", message: { usage: { input_tokens: 10 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read_file" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a.txt"' } },
      { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 5 } },
    ]);
    try {
      const { result } = await drain(
        anthropicMessagesAdapter.streamStep({
          config: config({ baseURL: sse.url, model: "claude-x", provider: "anthropic-messages" }),
          model: "claude-x",
          messages: [{ role: "user", content: "leia" }],
          tools: [],
          reasoning: "none",
          outputLimit: 100_000,
        })
      );
      expect(result.finishReason).toBe("length");
    } finally {
      sse.stop();
    }
  });

  test("tool_use completo com stop_reason tool_use continua tool_calls", async () => {
    const sse = sseServer([
      { type: "message_start", message: { usage: { input_tokens: 10 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read_file" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a.txt"}' } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
    ]);
    try {
      const { result } = await drain(
        anthropicMessagesAdapter.streamStep({
          config: config({ baseURL: sse.url, model: "claude-x", provider: "anthropic-messages" }),
          model: "claude-x",
          messages: [{ role: "user", content: "leia" }],
          tools: [],
          reasoning: "none",
          outputLimit: 100_000,
        })
      );
      expect(result.finishReason).toBe("tool_calls");
    } finally {
      sse.stop();
    }
  });
});

describe("B03 — openai-responses content_filter", () => {
  const runIncomplete = async (reason: string) => {
    const sse = sseServer([
      { type: "response.output_text.delta", delta: "oi" },
      {
        type: "response.incomplete",
        response: {
          incomplete_details: { reason },
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        },
      },
    ]);
    try {
      const { result } = await drain(
        openaiResponsesAdapter.streamStep({
          config: config({ baseURL: sse.url, model: "gpt-5", provider: "openai-responses" }),
          model: "gpt-5",
          messages: [{ role: "user", content: "oi" }],
          tools: [],
          reasoning: "none",
          outputLimit: 1000,
        })
      );
      return result.finishReason;
    } finally {
      sse.stop();
    }
  };

  test("content_filter não é mapeado como length", async () => {
    expect(await runIncomplete("content_filter")).toBe("content_filter");
  });

  test("max_output_tokens continua length", async () => {
    expect(await runIncomplete("max_output_tokens")).toBe("length");
  });
});

describe("B04 — adapters podem ser importados como primeiro módulo", () => {
  for (const rel of ["src/providers/anthropic.ts", "src/providers/gemini.ts", "src/providers/openai-responses.ts"]) {
    test(`importar ${rel} sozinho não lança ReferenceError`, () => {
      const file = pathToFileURL(join(root, rel)).href;
      const res = Bun.spawnSync(
        [process.execPath, "-e", `import * as m from ${JSON.stringify(file)}; console.log("LOADED", Object.keys(m).length);`],
        { cwd: root, stdout: "pipe", stderr: "pipe", timeout: 30_000 }
      );
      const stderr = res.stderr.toString();
      expect(stderr).not.toContain("ReferenceError");
      expect(res.exitCode).toBe(0);
      expect(res.stdout.toString()).toContain("LOADED");
    });
  }
});

describe("B05 — Gemini soma thoughtsTokenCount em completionTokens", () => {
  test("tokens de pensamento entram no completionTokens do evento usage", async () => {
    const sse = sseServer([
      { candidates: [{ content: { parts: [{ text: "pensando", thought: true }] } }] },
      {
        candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 6,
          totalTokenCount: 20,
          cachedContentTokenCount: 2,
        },
      },
    ]);
    try {
      const { events, result } = await drain(
        googleGeminiAdapter.streamStep({
          config: config({ baseURL: sse.url, model: "gemini-2.5-pro", provider: "google-gemini" }),
          model: "gemini-2.5-pro",
          messages: [{ role: "user", content: "oi" }],
          tools: [],
          reasoning: "high",
          outputLimit: 1000,
        })
      );
      const usage = events.find((e) => e.type === "usage");
      expect(usage).toEqual({ type: "usage", promptTokens: 10, completionTokens: 10, totalTokens: 20, cachedTokens: 2 });
      expect(result.finishReason).toBe("stop");
    } finally {
      sse.stop();
    }
  });
});
