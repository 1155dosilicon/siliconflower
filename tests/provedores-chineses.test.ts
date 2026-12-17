import { describe, expect, test } from "bun:test";
import { buildOpenAIMessages } from "../src/providers/openai-chat.js";
import {
  familyOf,
  reasoningEffortFor,
  thinkingFieldsFor,
  thinkingStyle,
} from "../src/reasoning.js";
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

describe("primeira linha aos modelos chineses", () => {
  test("famílias são reconhecidas pelo nome do modelo em qualquer gateway", () => {
    expect(familyOf("https://api.deepseek.com/v1", "deepseek-v4.1-flash")).toBe("deepseek");
    expect(familyOf("https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V4-Pro")).toBe("deepseek");
    expect(familyOf("https://api.xiaomimimo.com/v1", "mimo-v2.6-pro")).toBe("mimo");
    expect(familyOf("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen4-max")).toBe("qwen");
    expect(familyOf("https://api.siliconflow.cn/v1", "Qwen/Qwen3.8-Max")).toBe("qwen");
    expect(familyOf("https://open.bigmodel.cn/api/paas/v4", "glm-5.4")).toBe("glm");
    expect(familyOf("https://api.siliconflow.cn/v1", "Pro/zai-org/GLM-5.4")).toBe("glm");
    expect(familyOf("https://exemplo.test/v1", "modelo-generico")).toBe("generic");
    // An endpoint identifies the family too when the model name is generic.
    expect(familyOf("https://api.deepseek.com/v1", "modelo")).toBe("deepseek");
    expect(familyOf("https://api.xiaomimimo.com/v1", "modelo")).toBe("mimo");
    expect(familyOf("https://api.z.ai/api/paas/v4", "modelo")).toBe("glm");
    // Alibaba Model Studio hosts several families (and generic aliases like `auto`): the name
    // decides, so an unknown name stays generic and gets no family-specific parameter.
    expect(familyOf("https://dashscope.aliyuncs.com/compatible-mode/v1", "modelo")).toBe("generic");
    expect(familyOf("https://api.siliconflow.cn/v1", "modelo")).toBe("generic");
  });

  test("cada endpoint recebe o parâmetro de thinking que aceita", () => {
    expect(thinkingStyle("https://api.deepseek.com/v1", "deepseek-v4.1-flash")).toBe("object");
    expect(thinkingStyle("https://api.xiaomimimo.com/v1", "mimo-v2.6-pro")).toBe("object");
    expect(thinkingStyle("https://open.bigmodel.cn/api/paas/v4", "glm-5.4")).toBe("object");
    expect(thinkingStyle("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen4-max")).toBe("boolean");
    expect(thinkingStyle("https://api.siliconflow.cn/v1", "Qwen/Qwen3.8-Max")).toBe("boolean");

    // Official DeepSeek / MiMo / Zhipu APIs use the object form.
    expect(thinkingFieldsFor("https://api.deepseek.com/v1", "deepseek-v4.1-flash", "high")).toEqual({ thinking: { type: "enabled" } });
    expect(thinkingFieldsFor("https://api.deepseek.com/v1", "deepseek-v4.1-flash", "none")).toEqual({ thinking: { type: "disabled" } });
    expect(thinkingFieldsFor("https://api.xiaomimimo.com/v1", "mimo-v2.6-pro", "high")).toEqual({ thinking: { type: "enabled" } });
    expect(thinkingFieldsFor("https://api.xiaomimimo.com/v1", "mimo-v2.6-pro", "none")).toEqual({ thinking: { type: "disabled" } });
    expect(thinkingFieldsFor("https://open.bigmodel.cn/api/paas/v4", "glm-5.4", "high")).toEqual({
      thinking: { type: "enabled", clear_thinking: false },
    });
    // GLM-5.4 only thinks: a disable is a 400, so the field is simply left out.
    expect(thinkingFieldsFor("https://open.bigmodel.cn/api/paas/v4", "glm-5.4", "none")).toEqual({});

    // Alibaba Model Studio and SiliconFlow use enable_thinking.
    expect(thinkingFieldsFor("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen4-max", "high")).toEqual({
      enable_thinking: true,
      preserve_thinking: true,
    });
    expect(thinkingFieldsFor("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen4-max", "none")).toEqual({
      enable_thinking: false,
    });
    expect(thinkingFieldsFor("https://dashscope.aliyuncs.com/compatible-mode/v1", "glm-5.4", "high")).toEqual({
      enable_thinking: true,
      clear_thinking: false,
    });
    expect(thinkingFieldsFor("https://api.siliconflow.cn/v1", "Qwen/Qwen3.8-Max", "high")).toEqual({
      enable_thinking: true,
    });
    expect(thinkingFieldsFor("https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V4-Pro", "high")).toEqual({
      enable_thinking: true,
    });
  });

  test("reasoning_effort é mapeado para os níveis que cada família aceita", () => {
    expect(reasoningEffortFor("https://api.deepseek.com/v1", "deepseek-v4.1-flash", "ultra")).toBe("max");
    expect(reasoningEffortFor("https://api.deepseek.com/v1", "deepseek-v4.1-flash", "medium")).toBe("high");
    expect(reasoningEffortFor("https://api.deepseek.com/v1", "deepseek-v4.1-flash", "high")).toBe("high");
    expect(reasoningEffortFor("https://api.xiaomimimo.com/v1", "mimo-v2.6-pro", "high")).toBeUndefined();
    expect(reasoningEffortFor("https://open.bigmodel.cn/api/paas/v4", "glm-5.4", "ultra")).toBe("max");
    expect(reasoningEffortFor("https://open.bigmodel.cn/api/paas/v4", "glm-5.4", "medium")).toBe("high");
    // GLM-4.6/4.7 (and 5.0/5.1 on Zhipu) do not take reasoning_effort; SiliconFlow has no
    // reasoning_effort at all for Qwen and only high/max for DeepSeek-V4 and GLM-5.2.
    expect(reasoningEffortFor("https://open.bigmodel.cn/api/paas/v4", "glm-4.7", "high")).toBeUndefined();
    expect(reasoningEffortFor("https://open.bigmodel.cn/api/paas/v4", "glm-5.1", "high")).toBeUndefined();
    expect(reasoningEffortFor("https://api.siliconflow.cn/v1", "Qwen/Qwen3.8-Max", "high")).toBeUndefined();
    expect(reasoningEffortFor("https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V4-Pro", "low")).toBe("high");
    expect(reasoningEffortFor("https://api.siliconflow.cn/v1", "Pro/zai-org/GLM-5.2", "ultra")).toBe("max");
    expect(reasoningEffortFor("https://api.siliconflow.cn/v1", "Pro/zai-org/GLM-5.4", "high")).toBeUndefined();
    expect(reasoningEffortFor("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen4-max", "ultra")).toBe("max");
    expect(reasoningEffortFor("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen4-max", "none")).toBeUndefined();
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
    for (const [baseURL, model] of [
      ["https://api.siliconflow.cn/v1", "Qwen/Qwen3.8-Max"],
      ["https://api.siliconflow.cn/v1", "Pro/zai-org/GLM-5.4"],
      ["https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V4-Pro"],
      ["https://api.xiaomimimo.com/v1", "mimo-v2.6-pro"],
    ] as const) {
      const out = buildOpenAIMessages(config(baseURL, model, { system: "sistema" }), messages);
      expect(out.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
      const assistants = out.filter((m) => m.role === "assistant") as { reasoning_content?: string }[];
      expect(assistants.map((m) => m.reasoning_content)).toEqual(["pensei antes da ferramenta", "pensei no fim"]);
    }
    // A generic endpoint never gets the field (some reject unknown ones).
    const generic = buildOpenAIMessages(config("https://exemplo.test/v1", "modelo-generico"), messages);
    expect(generic.some((m) => "reasoning_content" in (m as object))).toBe(false);
    // A gateway that refused the field gets the request without it.
    const refused = buildOpenAIMessages(config("https://api.siliconflow.cn/v1", "Qwen/Qwen3.8-Max"), messages, { echoReasoning: false });
    expect(refused.some((m) => "reasoning_content" in (m as object))).toBe(false);
  });

  test("a compactação não encurta o reasoning preservado (DeepSeek/Qwen/GLM)", () => {
    const reasoning = "r".repeat(1000);
    const messages: ChatMessage[] = [
      { role: "user", content: "x".repeat(10_000) },
      { role: "assistant", content: "ok", reasoning },
    ];
    for (const model of ["deepseek-v4.1-flash", "qwen4-max", "glm-5.4"]) {
      const out = compressHistory(messages, 2000, { keepAssistantReasoning: true });
      const assistant = out.find((m) => m.role === "assistant");
      expect(assistant?.reasoning).toBe(reasoning);
    }
    // MiMo keeps it on the tool-call message too, without shortening.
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
    const mimo = compressHistory(toolCall, 2000, { keepToolCallReasoning: true });
    expect(mimo.find((m) => m.role === "assistant")?.reasoning).toBe(reasoning);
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

  test("um gateway que recusa reasoning_content continua funcionando sem o campo", async () => {
    const bodies: any[] = [];
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.json();
        bodies.push(body);
        const hasReasoning = (body.messages ?? []).some(
          (m: { role?: string }) => m.role === "assistant" && "reasoning_content" in m
        );
        if (hasReasoning) {
          return new Response(JSON.stringify({ error: { message: "Unsupported parameter: reasoning_content" } }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        requests++;
        if (requests === 1) {
          return sse([
            chunk({ reasoning_content: "pensei" }),
            chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }, "tool_calls"),
          ]);
        }
        return sse([chunk({ content: "fim" }, "stop")]);
      },
    });
    try {
      const events: StreamEvent[] = [];
      for await (const ev of streamChat({
        config: config(`http://127.0.0.1:${server.port}/v1`, "glm-5.4", { system: "sistema" }),
        messages: [{ role: "user", content: "oi" }],
        tools: [{ server: "builtin", name: "read_file", description: "Read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
        reasoning: "high",
        executeTool: async () => ({ result: "conteudo", isError: false }),
      })) {
        events.push(ev);
      }
      // Request 1 (tool call), request 2 refused for carrying the assistant's reasoning_content,
      // request 3 without it.
      expect(bodies.length).toBe(3);
      expect(bodies[1].messages[2].reasoning_content).toBe("pensei");
      expect("reasoning_content" in bodies[2].messages[2]).toBe(false);
      expect((events.find((e) => e.type === "done") as { content: string }).content).toContain("fim");
    } finally {
      server.stop(true);
    }
  });
});
