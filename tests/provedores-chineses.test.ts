import { describe, expect, test } from "bun:test";
import { buildOpenAIMessages } from "../src/providers/openai-chat.js";
import { CHAT_MODELS, isChatModel, modelNotice, modelSpec } from "../src/providers/catalog.js";
import { modelFamily, reasoningEffortFor, thinkingFieldsFor } from "../src/reasoning.js";
import { compressHistory } from "../src/context.js";
import { streamChat } from "../src/llm.js";
import type { AppConfig, ChatMessage, StreamEvent } from "../src/types.js";

const config = (baseURL: string, model: string, extra: Partial<AppConfig> = {}): AppConfig => ({
  baseURL,
  apiKey: "k",
  model,
  reasoning: "high",
  mcpServers: {},
  ...extra,
});

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
const chunk = (delta: unknown, finish_reason: string | null = null) => ({
  id: "x",
  object: "chat.completion.chunk",
  model: "m",
  choices: [{ index: 0, delta, finish_reason }],
});

describe("famílias de modelos da Alibaba", () => {
  test("a família vem do nome do modelo; um nome desconhecido fica genérico", () => {
    const families = { qwen: ["qwen4-max", "qwen3.6-flash", "auto"], deepseek: ["deepseek-v4.1-flash", "deepseek-v4-pro"], glm: ["glm-5.4"], generic: ["modelo", "autor"] };
    for (const [family, models] of Object.entries(families)) for (const model of models) expect(modelFamily(model)).toBe(family as never);
  });

  test("todo modelo testado conversa e tem limites no catálogo; os de mídia não conversam", () => {
    for (const model of CHAT_MODELS) {
      expect(isChatModel(model)).toBe(true);
      expect(modelNotice(model)).toBeUndefined();
      expect(modelSpec(model)).toBeDefined();
    }
    for (const model of ["qwen-audio-3.0-asr-flash", "qwen-audio-3.0-realtime-plus", "qwen-audio-3.0-tts-plus", "qwen-image-3.0-pro", "happywan", "wan2.7-image", "wan2.7-image-pro", "wan3.0-video", "happyhorse-1.1-r2v", "happyhorse-1.1-t2v", "happyhorse-1.1-i2v", "decision-model"]) {
      expect(isChatModel(model)).toBe(false);
    }
    expect(isChatModel("qwen5-max")).toBe(true);
    expect(modelNotice("qwen5-max")).toContain("não está na lista");
  });

  test("cada família recebe os campos de raciocínio dela", () => {
    expect(thinkingFieldsFor("modelo", "high")).toEqual({});
    expect(thinkingFieldsFor("auto", "high")).toEqual({ enable_thinking: true, preserve_thinking: true });
    expect(thinkingFieldsFor("deepseek-v4.1-flash", "high")).toEqual({ enable_thinking: true });
    expect(thinkingFieldsFor("qwen4-max", "high")).toEqual({ enable_thinking: true, preserve_thinking: true });
    expect(thinkingFieldsFor("qwen4-max", "none")).toEqual({
      enable_thinking: false,
    });
    expect(thinkingFieldsFor("glm-5.4", "high")).toEqual({
      enable_thinking: true,
      clear_thinking: false,
    });
  });

  test("reasoning_effort é mapeado para os níveis que cada família aceita", () => {
    expect(reasoningEffortFor("qwen4-max", "ultra")).toBe("max");
    expect(reasoningEffortFor("qwen4-max", "none")).toBeUndefined();
  });

  test("o histórico completo volta com o reasoning_content integral das mensagens", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "leia o arquivo" },
      {
        role: "assistant",
        content: "",
        reasoning: "pensei antes da ferramenta",
        toolCalls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }],
      },
      { role: "tool", toolCallId: "c1", toolName: "read_file", content: "conteúdo" },
      { role: "assistant", content: "pronto", reasoning: "pensei no fim" },
      { role: "user", content: "obrigado" },
    ];
    for (const model of ["qwen4-max", "glm-5.4", "deepseek-v4-pro", "auto"]) {
      const out = buildOpenAIMessages(config("https://exemplo.test/v1", model, { system: "sistema" }), messages);
      expect(out.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
      const assistants = out.filter((m) => m.role === "assistant") as { reasoning_content?: string }[];
      expect(assistants.map((m) => m.reasoning_content)).toEqual(["pensei antes da ferramenta", "pensei no fim"]);
    }
    // An unknown model never gets the field (some reject unknown ones).
    const generic = buildOpenAIMessages(config("https://exemplo.test/v1", "modelo-generico"), messages);
    expect(generic.some((m) => "reasoning_content" in (m as object))).toBe(false);
  });

  test("a compactação não encurta o reasoning preservado (DeepSeek/Qwen/GLM)", () => {
    const reasoning = "r".repeat(1000);
    const messages: ChatMessage[] = [
      { role: "user", content: "x".repeat(10_000) },
      { role: "assistant", content: "ok", reasoning },
    ];
    for (const model of ["deepseek-v4.1-flash", "qwen4-max", "glm-5.4"]) {
      const out = compressHistory(messages, 2000, { keepReasoning: true });
      const assistant = out.find((m) => m.role === "assistant");
      expect(assistant?.reasoning).toBe(reasoning);
    }
    // The tool-call message keeps it too, without shortening.
    const toolCall: ChatMessage[] = [
      { role: "user", content: "x".repeat(10_000) },
      {
        role: "assistant",
        content: "",
        reasoning,
        toolCalls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }],
      },
      { role: "tool", toolCallId: "c1", content: "ok" },
    ];
    const kept = compressHistory(toolCall, 2000, { keepReasoning: true });
    expect(kept.find((m) => m.role === "assistant")?.reasoning).toBe(reasoning);
  });

  test("o pedido com ferramentas não leva tool_choice, que o modelo auto recusa", async () => {
    const bodies: any[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push(await req.json());
        if ("tool_choice" in bodies.at(-1)) {
          return Response.json({ error: { message: "[auto] auto does not support parameter(s): tool_choice" } }, { status: 400 });
        }
        return sse([chunk({ content: "ok" }, "stop")]);
      },
    });
    try {
      const events: StreamEvent[] = [];
      for await (const ev of streamChat({
        config: config(`http://127.0.0.1:${server.port}/v1`, "auto"),
        messages: [{ role: "user", content: "oi" }],
        tools: [{ name: "read_file", description: "lê", inputSchema: { type: "object", properties: {} } }] as never,
        reasoning: "high",
        executeTool: async () => ({ result: "", isError: false }),
      })) events.push(ev);
      expect(bodies).toHaveLength(1);
      expect(bodies[0].tools).toHaveLength(1);
      expect(events.find((e) => e.type === "done")?.content).toBe("ok");
    } finally {
      server.stop(true);
    }
  });

  test("o loop de ferramentas reenvia o histórico completo com o reasoning do passo anterior", async () => {
    const bodies: any[] = [];
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push(await req.json());
        requests++;
        if (requests === 1) {
          return sse([
            chunk({ reasoning_content: "pensei na chamada" }),
            chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }, "tool_calls"),
          ]);
        }
        return sse([chunk({ content: "fim" }, "stop")]);
      },
    });
    try {
      const events: StreamEvent[] = [];
      for await (const ev of streamChat({
        config: config(`http://127.0.0.1:${server.port}/v1`, "qwen4-max", { system: "sistema" }),
        messages: [{ role: "user", content: "oi" }],
        tools: [{ server: "builtin", name: "read_file", description: "Read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
        reasoning: "high",
        executeTool: async () => ({ result: "conteudo", isError: false }),
      })) {
        events.push(ev);
      }
      expect(requests).toBe(2);
      expect(bodies[0].enable_thinking).toBe(true);
      expect(bodies[0].reasoning_effort).toBe("high");
      expect(bodies[0].messages[0]).toEqual({ role: "system", content: "sistema" });
      // Second request carries the whole prefix: system, user, assistant(tool_calls + reasoning), tool.
      const second = bodies[1];
      expect(second.messages[0]).toEqual({ role: "system", content: "sistema" });
      expect(second.messages[1]).toEqual({ role: "user", content: "oi" });
      expect(second.messages[2]).toMatchObject({
        role: "assistant",
        reasoning_content: "pensei na chamada",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }],
      });
      expect(second.messages[3]).toMatchObject({ role: "tool", tool_call_id: "c1", content: "conteudo" });
      // The same tools and system prompt are re-sent, so the provider cache sees the same prefix.
      expect(second.tools).toEqual(bodies[0].tools);
      expect(second.enable_thinking).toBe(true);
      expect((events.find((e) => e.type === "done") as { content: string }).content).toContain("fim");
    } finally {
      server.stop(true);
    }
  });
});
