import { afterEach, describe, expect, test, vi } from "vitest";
import { serve } from "./helpers/node.js";
import { events, flat, line, message, refusal, sse, stop, text, think, tool, usage } from "./helpers/wire.js";
import { buildMessages } from "../src/providers/anthropic-messages.js";
import { messagesBaseURL, normalize } from "../src/config.js";
import { addMoneyCost, computeMoneyCost, parsePrices } from "../src/cost.js";
import { compressHistory, estimateMessagesTokens } from "../src/context.js";
import { enrichError, streamChat, summarizeHistory } from "../src/llm.js";
import { isContextOverflow, isStreamFailure, isThinkingParameterRejection } from "../src/providers/errors.js";
import type { AppConfig, ChatMessage, McpTool, StreamEvent } from "../src/types.js";

const config = (extra: Partial<AppConfig> = {}): AppConfig => ({
  baseURL: "http://127.0.0.1:1",
  apiKey: "chave-de-teste",
  model: "qwen4-max",
  reasoning: "high",
  system: "sistema",
  mcpServers: {},
  ...extra,
});

const READ_FILE: McpTool = {
  server: "builtin",
  name: "read_file",
  description: "Lê",
  concurrencySafe: true,
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
};

interface Turn {
  requests: { url: string; headers: Headers; body: any }[];
  events: StreamEvent[];
  done?: Extract<StreamEvent, { type: "done" }>;
}

/** One turn against a local provider that answers each request with the next response. */
async function turn(replies: (() => Response)[], opts: { config?: Partial<AppConfig>; messages?: ChatMessage[] } = {}): Promise<Turn> {
  const out: Turn = { requests: [], events: [] };
  const server = await serve({
    async fetch(req) {
      out.requests.push({ url: new URL(req.url).pathname, headers: req.headers, body: await req.json() });
      return (replies[out.requests.length - 1] ?? replies.at(-1)!)();
    },
  });
  try {
    for await (const ev of streamChat({
      config: config({ baseURL: `http://127.0.0.1:${server.port}`, ...opts.config }),
      messages: opts.messages ?? [{ role: "user", content: "oi" }],
      tools: [READ_FILE],
      reasoning: "high",
      executeTool: async (_name, args) => ({ result: `conteúdo de ${String(args.path)}`, isError: false }),
    })) {
      out.events.push(ev);
      if (ev.type === "done") out.done = ev;
    }
  } finally {
    await server.stop(true);
  }
  return out;
}

const fim = () => sse(text("fim"), stop());

describe("formato do pedido", () => {
  test("system separado, resultados da mesma rodada numa só mensagem e marcas de cache no fim", () => {
    const call = (id: string, path: string) => ({ id, type: "function" as const, function: { name: "read_file", arguments: JSON.stringify({ path }) } });
    const history: ChatMessage[] = [
      { role: "user", content: "leia os dois" },
      { role: "assistant", content: "", reasoning: "vou ler", toolCalls: [call("c1", "a"), call("c2", "b")] },
      { role: "tool", toolCallId: "c1", content: "A" },
      { role: "tool", toolCallId: "c2", content: "B" },
      { role: "user", content: "e resuma", steering: true },
    ];
    const mark = { cache_control: { type: "ephemeral" } };
    expect(buildMessages(config(), history, { cache: true })).toEqual({
      system: [{ type: "text", text: "sistema", ...mark }],
      messages: [
        { role: "user", content: [{ type: "text", text: "leia os dois", ...mark }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "vou ler", signature: "" },
            { type: "tool_use", id: "c1", name: "read_file", input: { path: "a" } },
            { type: "tool_use", id: "c2", name: "read_file", input: { path: "b" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "c1", content: "A" },
            { type: "tool_result", tool_use_id: "c2", content: "B" },
            { type: "text", text: "e resuma", ...mark },
          ],
        },
      ],
    });
    expect(JSON.stringify(buildMessages(config(), history))).not.toContain("cache_control");
  });

  test("nunca passa de quatro marcas de cache, por mais longa que seja a conversa", () => {
    const history = Array.from({ length: 30 }, (_, i): ChatMessage => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }));
    expect(JSON.stringify(buildMessages(config(), history, { cache: true })).match(/cache_control/g)).toHaveLength(3);
  });

  test("resultado sem a chamada que o originou não é enviado", () => {
    const { messages } = buildMessages(config(), [
      { role: "tool", toolCallId: "sumiu", content: "x" },
      { role: "user", content: "oi" },
    ]);
    expect(messages).toEqual([{ role: "user", content: [{ type: "text", text: "oi" }] }]);
  });
});

describe("raciocínio devolvido", () => {
  const calls = () => sse(think("pensei ", "ass"), tool("read_file", { path: "a" }, "c1"), stop("tool_use"));

  test("bloco assinado volta intacto no passo seguinte e fica na conversa salva", async () => {
    const r = await turn([calls, fim]);
    const block = { type: "thinking", thinking: "pensei ", signature: "ass" };
    expect(r.requests[1]!.body.messages[1].content[0]).toEqual(block);
    const saved = JSON.parse(JSON.stringify(r.done!.messages)) as ChatMessage[];
    expect(saved[0]).toMatchObject({ reasoning: "pensei ", thinkingBlocks: [block] });
    expect(buildMessages(config(), saved).messages[0]!.content).toContainEqual(block);
  });

  test("assinatura em pedaços é juntada, e raciocínio oculto também volta", async () => {
    const r = await turn([
      () =>
        new Response(
          events([think("a"), { redacted: "cifrado" }, tool("read_file", { path: "a" }, "c1"), stop("tool_use")])
            .flatMap((ev) =>
              (ev.delta as { type?: string } | undefined)?.type === "thinking_delta"
                ? [ev, ...["x", "y"].map((signature) => ({ ...ev, delta: { type: "signature_delta", signature } }))]
                : [ev]
            )
            .map(line)
            .join(""),
          { headers: { "Content-Type": "text/event-stream" } }
        ),
      fim,
    ]);
    expect(r.requests[1]!.body.messages[1].content.slice(0, 2)).toEqual([
      { type: "thinking", thinking: "a", signature: "xy" },
      { type: "redacted_thinking", data: "cifrado" },
    ]);
  });

  test("sem assinatura, só o texto é guardado: o bloco é refeito igual", async () => {
    const r = await turn([() => sse(think("pensei"), tool("read_file", { path: "a" }, "c1"), stop("tool_use")), fim]);
    expect(r.done!.messages![0]).not.toHaveProperty("thinkingBlocks");
    expect(r.requests[1]!.body.messages[1].content[0]).toEqual({ type: "thinking", thinking: "pensei", signature: "" });
  });

  test("conversa salva por uma versão anterior continua, com o raciocínio e as chamadas", async () => {
    const old: ChatMessage[] = [
      { role: "user", content: "leia" },
      { role: "assistant", content: "", reasoning: "antigo", toolCalls: [{ id: "call_abc", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] },
      { role: "tool", toolCallId: "call_abc", toolName: "read_file", content: "A" },
      { role: "assistant", content: "pronto", reasoning: "fim antigo" },
      { role: "user", content: "e agora?" },
    ];
    const r = await turn([fim], { messages: old });
    expect(flat(r.requests[0]!.body).slice(1)).toEqual([
      { role: "user", content: "leia" },
      { role: "assistant", content: "", thinking: "antigo", calls: [{ id: "call_abc", name: "read_file", args: { path: "a" } }] },
      { role: "tool", callId: "call_abc", content: "A" },
      { role: "assistant", content: "pronto", thinking: "fim antigo" },
      { role: "user", content: "e agora?" },
    ]);
    expect(r.done?.content).toBe("fim");
  });

  test("a compactação tira o texto e o bloco juntos, e conta a assinatura", () => {
    const signed: ChatMessage = { role: "assistant", content: "ok", reasoning: "r", thinkingBlocks: [{ type: "thinking", thinking: "r", signature: "s".repeat(4000) }] };
    expect(estimateMessagesTokens([signed])).toBeGreaterThan(900);
    const out = compressHistory([{ role: "user", content: "x".repeat(8000) }, signed], 1500);
    expect(JSON.stringify(out)).not.toContain("ssss");
  });
});

describe("leitura do stream", () => {
  test("ferramentas paralelas: cada uma com os seus argumentos, e os resultados na ordem", async () => {
    const r = await turn([() => sse(text("lendo"), tool("read_file", { path: "a" }, "c1"), tool("read_file", { path: "b" }, "c2"), stop("tool_use")), fim]);
    expect(flat(r.requests[1]!.body).slice(2)).toEqual([
      { role: "assistant", content: "lendo", calls: [{ id: "c1", name: "read_file", args: { path: "a" } }, { id: "c2", name: "read_file", args: { path: "b" } }] },
      { role: "tool", callId: "c1", content: "conteúdo de a" },
      { role: "tool", callId: "c2", content: "conteúdo de b" },
    ]);
    expect(r.requests[1]!.body.messages).toHaveLength(3);
  });

  test("stream cortado no meio dos argumentos não executa nada", async () => {
    const r = await turn([() => sse(tool("read_file", '{"path":"a', "c1")), fim]);
    const result = r.events.find((e) => e.type === "tool_result");
    expect(result).toMatchObject({ isError: true });
    expect((result as { result: string }).result).toContain("interrompida antes do fim");
  });

  test("stream cortado no texto: o que veio fica, com aviso", async () => {
    const r = await turn([() => sse(text("metade"))]);
    expect(r.done!.content).toContain("metade");
    expect(r.done!.incomplete).toContain("interrompida");
  });

  test("falha do provedor dentro do stream repete o passo sem duplicar o texto", async () => {
    const failure = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
    const broken = () => new Response(events([text("meta")]).map(line).join("") + line(failure), { headers: { "Content-Type": "text/event-stream" } });
    const r = await turn([broken, fim]);
    expect(r.requests).toHaveLength(2);
    expect(r.events.some((e) => e.type === "retry" && e.message.includes("falhou no meio"))).toBe(true);
    expect(r.done!.content).toBe("fim");
    expect(isStreamFailure({ error: { type: "error", error: { type: "invalid_request_error" } } })).toBe(false);
    expect(isStreamFailure({ status: 400, error: failure })).toBe(false);
  });

  test("entrada total = nova + lida do cache + gravada no cache", async () => {
    const r = await turn([() => sse(text("ok"), stop(), usage({ input: 10, cached: 200, cacheWrite: 30, output: 5 }))]);
    expect(r.events.filter((e) => e.type === "usage")).toEqual([
      { type: "usage", promptTokens: 240, completionTokens: 5, totalTokens: 245, cachedTokens: 200, cacheWriteTokens: 30 },
    ]);
  });
});

describe("erros da Alibaba", () => {
  test("contexto cheio na frase real da API compacta e repete, em vez de falhar", async () => {
    const real = "Range of input length should be [1, 1048576]";
    expect(isContextOverflow({ status: 400, error: { code: "InvalidParameter", message: real } })).toBe(true);
    const r = await turn([() => refusal(real), fim], { config: { contextTokens: 60_000 } });
    expect(r.requests).toHaveLength(2);
    expect(r.done?.content).toBe("fim");
  });

  test("modelo que só pensa recusa o desligamento: o campo sai e o pedido segue", async () => {
    const real = "The value of the enable_thinking parameter is restricted to True.";
    expect(isThinkingParameterRejection({ status: 400, error: { message: real } })).toBe(true);
    const r = await turn([() => refusal(real), fim]);
    expect(r.requests.map((q) => q.body.thinking)).toEqual([{ type: "enabled" }, undefined]);
  });

  test("a mensagem mostrada é a do provedor, nos dois formatos, e modelo desconhecido tem dica", () => {
    const alibaba = { status: 400, message: "Model not exist. (request_id: r1)", error: { request_id: "r1", code: "InvalidParameter", message: "Model not exist." } };
    expect(enrichError(alibaba, config())).toBe("[qwen4-max] Model not exist. (HTTP 400) - a Alibaba não conhece este modelo: confira o nome ou troque com /model.");
    expect(enrichError({ status: 401, error: { type: "error", error: { type: "authentication_error", message: "bad key" } } }, config())).toContain("bad key (HTTP 401)");
  });
});

describe("falha de conexão", () => {
  afterEach(() => vi.restoreAllMocks());

  test("o motivo atravessa o SDK, e o passo é repetido", async () => {
    const causes = [
      Object.assign(new Error("connect ETIMEDOUT 1.2.3.4:443"), { code: "ETIMEDOUT", syscall: "connect" }),
      Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    ];
    for (const cause of causes) {
      const spy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause }));
      const r = await turn([fim]);
      expect(r.events.find((e) => e.type === "retry"), cause.code).toMatchObject({ message: expect.stringContaining("sem conexão com o provedor") });
      expect(r.done?.content).toBe("fim");
      spy.mockRestore();
    }
  }, 30_000);
});

describe("credenciais", () => {
  afterEach(() => vi.unstubAllEnvs());

  test("o que o ambiente tem para a Anthropic nunca vai para a Alibaba", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "segredo-anthropic-1");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "segredo-anthropic-2");
    vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
    vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "X-Proxy-Key: segredo-anthropic-3\nAuthorization: Bearer segredo-anthropic-4");
    const r = await turn([fim]);
    expect(r.requests[0]!.url).toBe("/v1/messages");
    expect(r.requests[0]!.headers.get("authorization")).toBe("Bearer chave-de-teste");
    expect(r.requests[0]!.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(JSON.stringify([...r.requests[0]!.headers])).not.toContain("segredo-anthropic");
  });

  test("o SDK não escreve no stdout, que no modo MCP é o protocolo", async () => {
    vi.stubEnv("ANTHROPIC_LOG", "debug");
    const spies = (["log", "debug", "info"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    await turn([fim]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe("endereço das versões anteriores", () => {
  test("é convertido sozinho, sem tocar no que não é da Alibaba além do sufixo do SDK", () => {
    const cases: Record<string, string> = {
      "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1": "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
      " https://dashscope-intl.aliyuncs.com/compatible-mode/v1/ ": "https://dashscope-intl.aliyuncs.com/apps/anthropic",
      "https://coding-intl.dashscope.aliyuncs.com/v1": "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic",
      "https://dashscope.aliyuncs.com/apps/anthropic": "https://dashscope.aliyuncs.com/apps/anthropic",
      "https://dashscope.aliyuncs.com/apps/anthropic/v1/messages": "https://dashscope.aliyuncs.com/apps/anthropic",
      "http://127.0.0.1:8080/v1": "http://127.0.0.1:8080",
      "": "",
    };
    for (const [before, after] of Object.entries(cases)) expect(messagesBaseURL(before)).toBe(after);
  });

  test("chave, modelo, hooks e MCP continuam como estavam", () => {
    const stored = {
      baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      apiKey: "minha-chave",
      model: "glm-5.4",
      provider: "openai-chat",
      hooks: { onEdit: "echo oi" },
      mcpServers: { fs: { command: "npx", args: ["x"] } },
    };
    const loaded = normalize(stored as never);
    expect(loaded).toMatchObject({ baseURL: "https://dashscope-intl.aliyuncs.com/apps/anthropic", apiKey: "minha-chave", model: "glm-5.4", hooks: stored.hooks, mcpServers: stored.mcpServers });
    expect(loaded.provider).toBeUndefined();
  });
});

describe("custo e resumo", () => {
  test("gravar no cache usa cacheWrite, ou o preço da entrada sem ele", () => {
    const totals = { input: 1_000_000, cached: 200_000, cacheWrite: 300_000, output: 0 };
    const prices = parsePrices({ m: { input: 1, cacheHit: 0.1, cacheWrite: 1.25, output: 2 } })!;
    expect(computeMoneyCost(prices.m!, totals).total).toBeCloseTo(0.5 + 0.375 + 0.02);
    const same = computeMoneyCost({ input: 1, cacheHit: 0.1 }, totals);
    expect(addMoneyCost(undefined, same).total).toBeCloseTo(0.8 + 0.02);
  });

  test("o resumo do histórico lê só o texto e informa o uso completo", async () => {
    const server = await serve({ fetch: async () => Response.json(message([think("hm"), text("## Objetivo\nx"), usage({ input: 1, cached: 2, cacheWrite: 3, output: 4 })])) });
    const seen: number[][] = [];
    try {
      const summary = await summarizeHistory({ config: config({ baseURL: `http://127.0.0.1:${server.port}` }), messages: [{ role: "user", content: "oi" }], onUsage: (...n) => seen.push(n as number[]) });
      expect(summary).toBe("## Objetivo\nx");
      expect(seen).toEqual([[6, 4, 2, 3]]);
    } finally {
      await server.stop(true);
    }
  });
});
