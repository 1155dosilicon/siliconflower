import { describe, expect, test } from "bun:test";
import { buildOpenAIMessages } from "../src/providers/openai-chat.js";
import { canDisableThinking, reasoningEffortFor, thinkingFieldsFor } from "../src/reasoning.js";
import { streamChat } from "../src/llm.js";
import type { AppConfig, ChatMessage, McpTool, ReasoningLevel, StreamEvent } from "../src/types.js";

/*
 * Fallbacks de parâmetros recusados pelo gateway, modelos "thinking-only" (GLM-5.4/5.3/5.3-flash,
 * qwen3.8-2.4t, qwen3.7-max-preview, qwen3.7-max-2026-05-17, deepseek-r1), o desligamento do
 * GLM-4.7 (turn-level thinking), o mapeamento de reasoning_effort por endpoint/modelo e o nome do
 * parâmetro de saída (max_tokens vs max_completion_tokens no MiMo), no loop de streaming
 * (streamChat), em thinkingFieldsFor e em buildOpenAIMessages.
 *
 * Os hosts oficiais (api.deepseek.com, api.xiaomimimo.com, open.bigmodel.cn, dashscope.aliyuncs.com,
 * api.siliconflow.cn) são alcançados através de HTTP_PROXY apontando para um Bun.serve local: o
 * loop classifica o endpoint pelo hostname exatamente como em produção, mas o tráfego não sai da
 * máquina e o gateway falso vê o mesmo corpo JSON que o host real veria (incluindo
 * `preserve_thinking`/`clear_thinking`, que só existem nesses endpoints).
 */

const ENDPOINTS = {
  deepseek: "http://api.deepseek.com/v1",
  mimo: "http://api.xiaomimimo.com/v1",
  zhipu: "http://open.bigmodel.cn/api/paas/v4",
  alibaba: "http://dashscope.aliyuncs.com/compatible-mode/v1",
  siliconflow: "http://api.siliconflow.cn/v1",
} as const;
type EndpointName = keyof typeof ENDPOINTS;

type Body = Record<string, any>;

const sseResponse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });

const chunk = (delta: unknown, finish_reason: string | null = null) => ({
  id: "x",
  object: "chat.completion.chunk",
  model: "m",
  choices: [{ index: 0, delta, finish_reason }],
});

const TEXT_OK = () => sseResponse([chunk({ content: "ok" }, "stop")]);

/** Resposta que gasta todo o limite de saída só pensando: dispara o retry com `lowered`. */
const ONLY_THINKING = () => sseResponse([chunk({ reasoning_content: "pensando sem parar..." }), chunk({}, "length")]);

const refusal = (message: string, status = 400) =>
  new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const toolCallSSE = (reasoning?: string) =>
  sseResponse([
    ...(reasoning ? [chunk({ reasoning_content: reasoning })] : []),
    chunk(
      { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
      "tool_calls"
    ),
  ]);

const READ_FILE: McpTool = {
  server: "builtin",
  name: "read_file",
  description: "Read",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
};

/** Campos de raciocínio enviados na primeira requisição (high) de cada família. */
const ENABLED_FIELDS = {
  deepseek: { thinking: { type: "enabled" }, reasoning_effort: "high" },
  deepseekGateway: { enable_thinking: true, reasoning_effort: "high" },
  mimo: { thinking: { type: "enabled" } },
  mimoGateway: { enable_thinking: true },
  qwenAlibaba: { enable_thinking: true, preserve_thinking: true, reasoning_effort: "high" },
  // Qwen no SiliconFlow não recebe reasoning_effort (só enable_thinking).
  qwenSiliconFlow: { enable_thinking: true },
  glmZhipu: { thinking: { type: "enabled", clear_thinking: false }, reasoning_effort: "high" },
  glmAlibaba: { enable_thinking: true, clear_thinking: false, reasoning_effort: "high" },
  // GLM-5.4 não recebe reasoning_effort no SiliconFlow (só o GLM-5.2 recebe).
  glmSiliconFlow: { enable_thinking: true },
} as const;

const hasAssistantReasoning = (body: Body): boolean =>
  body.messages.some((m: { role?: string }) => m.role === "assistant" && "reasoning_content" in m);

type Reply = (body: Body, index: number) => Response | Promise<Response>;

interface TurnOptions {
  endpoint: EndpointName;
  model: string;
  reasoning?: ReasoningLevel;
  messages?: ChatMessage[];
  tools?: McpTool[];
  executeTool?: (name: string, args: Record<string, unknown>) => Promise<{ result: string; isError: boolean }>;
  reply: Reply;
}

interface TurnResult {
  bodies: Body[];
  events: StreamEvent[];
  done: Extract<StreamEvent, { type: "done" }> | undefined;
  error: Extract<StreamEvent, { type: "error" }> | undefined;
  toolCalls: { name: string; args: Record<string, unknown> }[];
}

const PROXY_ENV = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const;

/**
 * Roda um turno de `streamChat` contra um gateway falso local. O endpoint oficial escolhido é
 * roteado para o servidor local por HTTP_PROXY; nada é enviado para a rede.
 */
async function runTurn(opts: TurnOptions): Promise<TurnResult> {
  const bodies: Body[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Body;
      bodies.push(body);
      return opts.reply(body, bodies.length - 1);
    },
  });
  const saved = new Map<string, string | undefined>();
  for (const key of PROXY_ENV) saved.set(key, process.env[key]);
  process.env.HTTP_PROXY = `http://127.0.0.1:${server.port}`;
  process.env.http_proxy = `http://127.0.0.1:${server.port}`;
  // O destino é um host oficial; nenhum NO_PROXY herdado deve desviar do proxy falso.
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;
  const reasoning = opts.reasoning ?? "high";
  const events: StreamEvent[] = [];
  const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
  const config: AppConfig = { baseURL: ENDPOINTS[opts.endpoint], apiKey: "k", model: opts.model, reasoning, mcpServers: {} };
  try {
    for await (const ev of streamChat({
      config,
      messages: opts.messages ?? [{ role: "user", content: "oi" }],
      tools: opts.tools ?? [],
      reasoning,
      executeTool: async (name, args) => {
        toolCalls.push({ name, args });
        return opts.executeTool ? opts.executeTool(name, args) : { result: "conteudo", isError: false };
      },
    })) {
      events.push(ev);
    }
  } finally {
    for (const key of PROXY_ENV) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    server.stop(true);
  }
  return {
    bodies,
    events,
    done: events.find((e): e is Extract<StreamEvent, { type: "done" }> => e.type === "done"),
    error: events.find((e): e is Extract<StreamEvent, { type: "error" }> => e.type === "error"),
    toolCalls,
  };
}

/* -------------------------------------------------------------------------- */

const GLM_THINKING_ONLY = [
  { model: "glm-5.4", gateway: "Pro/zai-org/GLM-5.4" },
  { model: "glm-5.3", gateway: "Pro/zai-org/GLM-5.3" },
  { model: "glm-5.3-flash", gateway: "Pro/zai-org/GLM-5.3-Flash" },
] as const;

const QWEN_THINKING_ONLY = [
  { model: "qwen3.8-2.4t", gateway: "Qwen/Qwen3.8-2.4T" },
  { model: "qwen3.7-max-preview", gateway: "Qwen/Qwen3.7-Max-Preview" },
  { model: "qwen3.7-max-2026-05-17", gateway: "Qwen/Qwen3.7-Max-2026-05-17" },
] as const;

describe("thinking e preservação por endpoint (builders)", () => {
  test("GLM thinking-only (glm-5.4/5.3/5.3-flash): none e lowered não enviam parâmetro de desligar; high liga com clear_thinking quando aplicável", () => {
    for (const { model, gateway } of GLM_THINKING_ONLY) {
      expect(canDisableThinking(model)).toBe(false);
      expect(canDisableThinking(gateway)).toBe(false);

      // Zhipu: objeto `thinking`, com `clear_thinking` dentro dele.
      expect(thinkingFieldsFor(ENDPOINTS.zhipu, model, "none")).toEqual({});
      expect(thinkingFieldsFor(ENDPOINTS.zhipu, model, "high", { lowered: true })).toEqual({});
      expect(thinkingFieldsFor(ENDPOINTS.zhipu, model, "high")).toEqual({
        thinking: { type: "enabled", clear_thinking: false },
      });

      // Alibaba Model Studio: `enable_thinking` + `clear_thinking: false` (só GLM-5.x leva clear).
      expect(thinkingFieldsFor(ENDPOINTS.alibaba, model, "none")).toEqual({});
      expect(thinkingFieldsFor(ENDPOINTS.alibaba, model, "high", { lowered: true })).toEqual({});
      expect(thinkingFieldsFor(ENDPOINTS.alibaba, model, "high")).toEqual(
        { enable_thinking: true, clear_thinking: false }
      );

      // SiliconFlow: `enable_thinking`, sem flag de preservação.
      expect(thinkingFieldsFor(ENDPOINTS.siliconflow, gateway, "none")).toEqual({});
      expect(thinkingFieldsFor(ENDPOINTS.siliconflow, gateway, "high", { lowered: true })).toEqual({});
      expect(thinkingFieldsFor(ENDPOINTS.siliconflow, gateway, "high")).toEqual({ enable_thinking: true });
    }
  });

  test("GLM-4.7 aceita desligar thinking em Zhipu, Alibaba e SiliconFlow", () => {
    expect(canDisableThinking("glm-4.7")).toBe(true);
    expect(canDisableThinking("Pro/zai-org/GLM-4.7")).toBe(true);

    // Zhipu: `thinking: {type:"disabled"}`; clear_thinking só vai junto com o thinking ligado.
    expect(thinkingFieldsFor(ENDPOINTS.zhipu, "glm-4.7", "none")).toEqual({ thinking: { type: "disabled" } });
    expect(thinkingFieldsFor(ENDPOINTS.zhipu, "glm-4.7", "high", { lowered: true })).toEqual({
      thinking: { type: "disabled" },
    });
    expect(thinkingFieldsFor(ENDPOINTS.zhipu, "glm-4.7", "high")).toEqual({
      thinking: { type: "enabled", clear_thinking: false },
    });

    // Alibaba: enable_thinking false/true; glm-4.7 não leva clear_thinking (só GLM-5.x).
    expect(thinkingFieldsFor(ENDPOINTS.alibaba, "glm-4.7", "none")).toEqual({ enable_thinking: false });
    expect(thinkingFieldsFor(ENDPOINTS.alibaba, "glm-4.7", "high", { lowered: true })).toEqual({
      enable_thinking: false,
    });
    expect(thinkingFieldsFor(ENDPOINTS.alibaba, "glm-4.7", "high")).toEqual({ enable_thinking: true });

    // SiliconFlow: enable_thinking false/true, sem preserve/clear.
    expect(thinkingFieldsFor(ENDPOINTS.siliconflow, "Pro/zai-org/GLM-4.7", "none")).toEqual({
      enable_thinking: false,
    });
    expect(thinkingFieldsFor(ENDPOINTS.siliconflow, "Pro/zai-org/GLM-4.7", "high", { lowered: true })).toEqual({
      enable_thinking: false,
    });
    expect(thinkingFieldsFor(ENDPOINTS.siliconflow, "Pro/zai-org/GLM-4.7", "high")).toEqual({
      enable_thinking: true,
    });
  });

  test("deepseek-r1 é thinking-only: none e lowered não enviam parâmetro de desligar", () => {
    expect(canDisableThinking("deepseek-r1")).toBe(false);
    expect(canDisableThinking("deepseek-ai/DeepSeek-R1")).toBe(false);
    // DeepSeek oficial: objeto `thinking`, sem clear_thinking.
    expect(thinkingFieldsFor(ENDPOINTS.deepseek, "deepseek-r1", "none")).toEqual({});
    expect(thinkingFieldsFor(ENDPOINTS.deepseek, "deepseek-r1", "high", { lowered: true })).toEqual({});
    expect(thinkingFieldsFor(ENDPOINTS.deepseek, "deepseek-r1", "high")).toEqual({ thinking: { type: "enabled" } });
    // SiliconFlow: enable_thinking.
    expect(thinkingFieldsFor(ENDPOINTS.siliconflow, "deepseek-ai/DeepSeek-R1", "none")).toEqual({});
    expect(thinkingFieldsFor(ENDPOINTS.siliconflow, "deepseek-ai/DeepSeek-R1", "high")).toEqual({
      enable_thinking: true,
    });
  });

  test("Qwen thinking-only (qwen3.8-2.4t, qwen3.7-max-preview, snapshot 2026-05-17): none e lowered sem desligar; high mantém preserve_thinking onde aplicável", () => {
    for (const { model, gateway } of QWEN_THINKING_ONLY) {
      expect(canDisableThinking(model)).toBe(false);
      expect(canDisableThinking(gateway)).toBe(false);

      // Alibaba: enable_thinking + preserve_thinking.
      expect(thinkingFieldsFor(ENDPOINTS.alibaba, model, "none")).toEqual({});
      expect(thinkingFieldsFor(ENDPOINTS.alibaba, model, "high", { lowered: true })).toEqual({});
      expect(thinkingFieldsFor(ENDPOINTS.alibaba, model, "high")).toEqual({
        enable_thinking: true,
        preserve_thinking: true,
      });

      // SiliconFlow: enable_thinking, sem preserve_thinking.
      expect(thinkingFieldsFor(ENDPOINTS.siliconflow, gateway, "none")).toEqual({});
      expect(thinkingFieldsFor(ENDPOINTS.siliconflow, gateway, "high", { lowered: true })).toEqual({});
      expect(thinkingFieldsFor(ENDPOINTS.siliconflow, gateway, "high")).toEqual({ enable_thinking: true });
    }
  });

  test("MiMo não recebe reasoning_effort em nenhum nível", () => {
    expect(reasoningEffortFor(ENDPOINTS.mimo, "mimo-v2.6-pro", "high")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.mimo, "mimo-v2.6-pro", "ultra")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "mimo-v2.6-pro", "high")).toBeUndefined();
  });

  test("reasoning_effort no DeepSeek: medium→high, ultra→max; SiliconFlow só V4/Flash com high/max", () => {
    // Oficial: todos os níveis, com medium→high e ultra→max.
    expect(reasoningEffortFor(ENDPOINTS.deepseek, "deepseek-v4.1-flash", "low")).toBe("low");
    expect(reasoningEffortFor(ENDPOINTS.deepseek, "deepseek-v4.1-flash", "medium")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.deepseek, "deepseek-v4.1-flash", "high")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.deepseek, "deepseek-v4.1-flash", "max")).toBe("max");
    expect(reasoningEffortFor(ENDPOINTS.deepseek, "deepseek-v4.1-flash", "ultra")).toBe("max");
    // Alibaba (gateway): mesmo mapeamento dos níveis.
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "deepseek-ai/DeepSeek-V4-Pro", "medium")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "deepseek-ai/DeepSeek-V4-Pro", "high")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "deepseek-ai/DeepSeek-V4-Pro", "ultra")).toBe("max");
    // SiliconFlow: só V4/V4-Flash recebem; low/medium/high→high, max/ultra→max.
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "deepseek-ai/DeepSeek-V4-Pro", "low")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "deepseek-ai/DeepSeek-V4-Pro", "medium")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "deepseek-ai/DeepSeek-V4-Pro", "high")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "deepseek-ai/DeepSeek-V4-Pro", "max")).toBe("max");
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "deepseek-ai/DeepSeek-V4-Pro", "ultra")).toBe("max");
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "deepseek-ai/DeepSeek-V4-Flash", "high")).toBe("high");
    // DeepSeek antigo no SiliconFlow não recebe o parâmetro.
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "deepseek-ai/DeepSeek-V3", "high")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "deepseek-chat", "high")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "deepseek-r1", "high")).toBeUndefined();
  });

  test("reasoning_effort no GLM: só 5.2/5.3/5.4 na Zhipu, GLM-5.x no Alibaba (5.1→xhigh), só GLM-5.2 no SiliconFlow", () => {
    // Zhipu: GLM-5.2/5.3/5.4 recebem; 4.6/4.7/5/5.1 não.
    expect(reasoningEffortFor(ENDPOINTS.zhipu, "glm-5.4", "ultra")).toBe("max");
    expect(reasoningEffortFor(ENDPOINTS.zhipu, "glm-5.4", "medium")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.zhipu, "glm-5.4", "high")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.zhipu, "glm-5.3", "ultra")).toBe("max");
    expect(reasoningEffortFor(ENDPOINTS.zhipu, "glm-5.2", "high")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.zhipu, "glm-4.7", "high")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.zhipu, "glm-4.6", "high")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.zhipu, "glm-5.1", "high")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.zhipu, "glm-5", "high")).toBeUndefined();
    // Alibaba: GLM-5.x recebem; glm-5.1 mapeia max/ultra→xhigh e medium→high; GLM-4.7 não.
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "glm-5.4", "ultra")).toBe("max");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "glm-5.4", "medium")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "glm-5.1", "max")).toBe("xhigh");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "glm-5.1", "ultra")).toBe("xhigh");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "glm-5.1", "medium")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "glm-5.1", "high")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "glm-5.1", "low")).toBe("low");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "glm-4.7", "high")).toBeUndefined();
    // SiliconFlow: só Pro/zai-org/GLM-5.2; GLM-5.4/5.3 não recebem.
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "Pro/zai-org/GLM-5.2", "low")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "Pro/zai-org/GLM-5.2", "medium")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "Pro/zai-org/GLM-5.2", "high")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "Pro/zai-org/GLM-5.2", "max")).toBe("max");
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "Pro/zai-org/GLM-5.2", "ultra")).toBe("max");
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "Pro/zai-org/GLM-5.4", "high")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "Pro/zai-org/GLM-5.3", "high")).toBeUndefined();
  });

  test("reasoning_effort no Qwen: Alibaba/outros com ultra→max; SiliconFlow e Omni sem effort", () => {
    // Alibaba: low/medium/high/max passam; ultra→max; none não envia.
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen4-max", "low")).toBe("low");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen4-max", "medium")).toBe("medium");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen4-max", "high")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen4-max", "max")).toBe("max");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen4-max", "ultra")).toBe("max");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen4-max", "none")).toBeUndefined();
    // SiliconFlow: Qwen nunca recebe reasoning_effort.
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "Qwen/Qwen3.8-Max", "high")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.siliconflow, "Qwen/Qwen3.8-Max", "ultra")).toBeUndefined();
    // Qwen3.5-Omni não tem deep thinking: não recebe thinking nem reasoning_effort.
    expect(thinkingFieldsFor(ENDPOINTS.alibaba, "qwen3.5-omni-flash", "high")).toEqual({});
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen3.5-omni-flash", "high")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen3.5-omni-flash", "ultra")).toBeUndefined();
    // Qwen3-Omni-Flash usa só enable_thinking; Qwen3.8-Omni-Flash aceita effort.
    expect(thinkingFieldsFor(ENDPOINTS.alibaba, "qwen3-omni-flash", "high")).toEqual({ enable_thinking: true });
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen3-omni-flash", "high")).toBeUndefined();
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen3-omni-flash", "ultra")).toBeUndefined();
    expect(thinkingFieldsFor(ENDPOINTS.alibaba, "qwen3.8-omni-flash", "high")).toEqual({
      enable_thinking: true,
      preserve_thinking: true,
    });
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen3.8-omni-flash", "high")).toBe("high");
    expect(reasoningEffortFor(ENDPOINTS.alibaba, "qwen3.8-omni-flash", "ultra")).toBe("max");
  });

  test("buildOpenAIMessages: echoReasoning=false tira reasoning_content de todas as famílias (ajuste após recusa do gateway)", () => {
    const history: ChatMessage[] = [
      { role: "user", content: "oi" },
      { role: "assistant", content: "olá", reasoning: "pensei" },
    ];
    const cases = [
      { endpoint: "deepseek", model: "deepseek-v4.1-flash" },
      { endpoint: "mimo", model: "mimo-v2.6-pro" },
      { endpoint: "alibaba", model: "qwen4-max" },
      { endpoint: "zhipu", model: "glm-5.4" },
    ] as const;
    for (const c of cases) {
      const cfg: AppConfig = {
        baseURL: ENDPOINTS[c.endpoint],
        apiKey: "k",
        model: c.model,
        reasoning: "high",
        mcpServers: {},
      };
      const withEcho = buildOpenAIMessages(cfg, history);
      expect(withEcho[1]).toMatchObject({ role: "assistant", reasoning_content: "pensei" });
      const withoutEcho = buildOpenAIMessages(cfg, history, { echoReasoning: false });
      expect("reasoning_content" in (withoutEcho[1] as object)).toBe(false);
    }
  });
});

/* -------------------------------------------------------------------------- */

interface ThinkingFallbackCase {
  name: string;
  endpoint: EndpointName;
  model: string;
  field: "thinking" | "enable_thinking";
  first: Record<string, unknown>;
  after: Record<string, unknown>;
  absent: string[];
  /** Campos que já não podem aparecer nem na primeira requisição (ex.: reasoning_effort no MiMo). */
  firstAbsent?: string[];
}

const THINKING_FALLBACK_CASES: ThinkingFallbackCase[] = [
  {
    name: "DeepSeek oficial (objeto thinking)",
    endpoint: "deepseek",
    model: "deepseek-v4.1-flash",
    field: "thinking",
    first: { ...ENABLED_FIELDS.deepseek, max_tokens: 393_216 },
    after: { reasoning_effort: "high", max_tokens: 393_216 },
    absent: ["thinking", "enable_thinking", "preserve_thinking", "clear_thinking"],
  },
  {
    name: "DeepSeek em gateway SiliconFlow (enable_thinking)",
    endpoint: "siliconflow",
    model: "deepseek-ai/DeepSeek-V4-Pro",
    field: "enable_thinking",
    first: { ...ENABLED_FIELDS.deepseekGateway, max_tokens: 393_216 },
    after: { reasoning_effort: "high", max_tokens: 393_216 },
    absent: ["enable_thinking", "thinking", "preserve_thinking", "clear_thinking"],
  },
  {
    name: "DeepSeek em gateway Alibaba (enable_thinking)",
    endpoint: "alibaba",
    model: "deepseek-ai/DeepSeek-V4-Pro",
    field: "enable_thinking",
    first: { ...ENABLED_FIELDS.deepseekGateway, max_completion_tokens: 393_216 },
    after: { reasoning_effort: "high", max_completion_tokens: 393_216 },
    firstAbsent: ["max_tokens"],
    absent: ["enable_thinking", "thinking", "preserve_thinking", "clear_thinking"],
  },
  {
    name: "MiMo oficial (objeto thinking, sem reasoning_effort)",
    endpoint: "mimo",
    model: "mimo-v2.6-pro",
    field: "thinking",
    first: { ...ENABLED_FIELDS.mimo, max_completion_tokens: 131_072 },
    after: { max_completion_tokens: 131_072 },
    absent: ["thinking", "enable_thinking", "preserve_thinking", "clear_thinking", "reasoning_effort", "max_tokens"],
    firstAbsent: ["reasoning_effort", "max_tokens"],
  },
  {
    name: "MiMo em gateway SiliconFlow (enable_thinking, sem reasoning_effort)",
    endpoint: "siliconflow",
    model: "mimo-v2.6-pro",
    field: "enable_thinking",
    first: { ...ENABLED_FIELDS.mimoGateway, max_completion_tokens: 131_072 },
    after: { max_completion_tokens: 131_072 },
    absent: [
      "enable_thinking",
      "thinking",
      "preserve_thinking",
      "clear_thinking",
      "reasoning_effort",
      "max_tokens",
    ],
    firstAbsent: ["reasoning_effort", "max_tokens"],
  },
  {
    name: "Qwen no Alibaba (enable_thinking + preserve_thinking)",
    endpoint: "alibaba",
    model: "qwen4-max",
    field: "enable_thinking",
    // Sem enable_thinking o qwen4-max volta ao padrão (thinking ligado): o teto segue 262144.
    first: { ...ENABLED_FIELDS.qwenAlibaba, max_completion_tokens: 262_144 },
    after: { reasoning_effort: "high", max_completion_tokens: 262_144 },
    firstAbsent: ["max_tokens"],
    absent: ["enable_thinking", "preserve_thinking", "thinking", "clear_thinking"],
  },
  {
    name: "Qwen no SiliconFlow (enable_thinking)",
    endpoint: "siliconflow",
    model: "Qwen/Qwen3.8-Max",
    field: "enable_thinking",
    first: { ...ENABLED_FIELDS.qwenSiliconFlow, max_tokens: 131_072 },
    after: { max_tokens: 131_072 },
    absent: ["enable_thinking", "preserve_thinking", "thinking", "clear_thinking", "reasoning_effort"],
    firstAbsent: ["reasoning_effort"],
  },
  {
    name: "GLM no Zhipu (thinking + clear_thinking)",
    endpoint: "zhipu",
    model: "glm-5.4",
    field: "thinking",
    first: { ...ENABLED_FIELDS.glmZhipu, max_tokens: 131_072 },
    after: { reasoning_effort: "high", max_tokens: 131_072 },
    absent: ["thinking", "enable_thinking", "preserve_thinking", "clear_thinking"],
  },
  {
    name: "GLM no Alibaba (enable_thinking + clear_thinking)",
    endpoint: "alibaba",
    model: "glm-5.4",
    field: "enable_thinking",
    first: { ...ENABLED_FIELDS.glmAlibaba, max_completion_tokens: 131_072 },
    after: { reasoning_effort: "high", max_completion_tokens: 131_072 },
    firstAbsent: ["max_tokens"],
    absent: ["enable_thinking", "clear_thinking", "thinking", "preserve_thinking"],
  },
  {
    name: "GLM no SiliconFlow (enable_thinking)",
    endpoint: "siliconflow",
    model: "Pro/zai-org/GLM-5.4",
    field: "enable_thinking",
    first: { ...ENABLED_FIELDS.glmSiliconFlow, max_tokens: 131_072 },
    after: { max_tokens: 131_072 },
    absent: ["enable_thinking", "clear_thinking", "thinking", "preserve_thinking", "reasoning_effort"],
    firstAbsent: ["reasoning_effort"],
  },
];

describe("fallback de thinking / enable_thinking", () => {
  for (const c of THINKING_FALLBACK_CASES) {
    test(`recusa de ${c.field}: ${c.name} repete sem o campo e o turno termina`, async () => {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reply: (body) => {
          const present = c.field === "thinking" ? body.thinking !== undefined : body.enable_thinking !== undefined;
          return present ? refusal(`Unsupported parameter: ${c.field}`) : TEXT_OK();
        },
      });
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies[0].model).toBe(c.model);
      expect(r.bodies[0]).toMatchObject(c.first);
      for (const field of c.firstAbsent ?? []) expect(r.bodies[0]).not.toHaveProperty(field);
      expect(r.bodies[1]).toMatchObject(c.after);
      for (const field of c.absent) expect(r.bodies[1]).not.toHaveProperty(field);
      // O fallback nunca tenta desligar o thinking: só remove o campo recusado.
      expect(r.bodies.every((b) => b.thinking?.type !== "disabled" && b.enable_thinking !== false)).toBe(true);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });
  }

  for (const endpoint of ["zhipu", "alibaba", "siliconflow"] as const) {
    for (const { model, gateway } of GLM_THINKING_ONLY) {
      test(`GLM thinking-only no ${endpoint} (${model}): fallback de thinking não tenta desligar`, async () => {
        const usedModel = endpoint === "siliconflow" ? gateway : model;
        const field = endpoint === "zhipu" ? "thinking" : "enable_thinking";
        const r = await runTurn({
          endpoint,
          model: usedModel,
          reply: (body) => {
            const present = field === "thinking" ? body.thinking !== undefined : body.enable_thinking !== undefined;
            return present ? refusal(`Unsupported parameter: ${field}`) : TEXT_OK();
          },
        });
        expect(r.bodies).toHaveLength(2);
        // Todos os GLM thinking-only são GLM-5.x: Alibaba leva clear_thinking; SiliconFlow não.
        const enabled =
          endpoint === "zhipu"
            ? ENABLED_FIELDS.glmZhipu
            : endpoint === "alibaba"
              ? ENABLED_FIELDS.glmAlibaba
              : ENABLED_FIELDS.glmSiliconFlow;
        expect(r.bodies[0]).toMatchObject(enabled);
        // O fallback remove o campo; jamais envia `thinking: {type:"disabled"}` nem `enable_thinking:false`.
        for (const body of r.bodies) {
          expect(body.thinking?.type).not.toBe("disabled");
          expect(body.enable_thinking).not.toBe(false);
        }
        expect(r.bodies[1]).not.toHaveProperty("thinking");
        expect(r.bodies[1]).not.toHaveProperty("enable_thinking");
        expect(r.bodies[1]).not.toHaveProperty("clear_thinking");
        expect(r.bodies[1]).not.toHaveProperty("preserve_thinking");
        // No SiliconFlow o GLM-5.x não recebe reasoning_effort; nos demais o effort continua.
        if (endpoint === "siliconflow") {
          expect(r.bodies[1]).not.toHaveProperty("reasoning_effort");
        } else {
          expect(r.bodies[1].reasoning_effort).toBe("high");
        }
        expect(r.done?.content).toContain("ok");
        expect(r.error).toBeUndefined();
      });
    }
  }
});

/* -------------------------------------------------------------------------- */

describe("thinking forçado no loop (none, lowered e high)", () => {
  const glmEnabledFor = (endpoint: EndpointName) =>
    endpoint === "zhipu"
      ? ENABLED_FIELDS.glmZhipu
      : endpoint === "alibaba"
        ? ENABLED_FIELDS.glmAlibaba
        : ENABLED_FIELDS.glmSiliconFlow;

  for (const { model, gateway } of GLM_THINKING_ONLY) {
    test(`GLM thinking-only ${model}: reasoning=none não envia parâmetro de desligar e o turno funciona`, async () => {
      for (const endpoint of ["zhipu", "alibaba", "siliconflow"] as const) {
        const r = await runTurn({
          endpoint,
          model: endpoint === "siliconflow" ? gateway : model,
          reasoning: "none",
          reply: () => TEXT_OK(),
        });
        expect(r.bodies).toHaveLength(1);
        for (const field of ["thinking", "enable_thinking", "preserve_thinking", "clear_thinking", "reasoning_effort"]) {
          expect(r.bodies[0]).not.toHaveProperty(field);
        }
        expect(r.done?.content).toContain("ok");
        expect(r.error).toBeUndefined();
      }
    });

    test(`GLM thinking-only ${model}: lowered (limite gasto pensando) não envia parâmetro de desligar`, async () => {
      for (const endpoint of ["zhipu", "alibaba", "siliconflow"] as const) {
        const r = await runTurn({
          endpoint,
          model: endpoint === "siliconflow" ? gateway : model,
          reasoning: "high",
          reply: (_body, index) => (index === 0 ? ONLY_THINKING() : TEXT_OK()),
        });
        // Em high, o parâmetro vai ligado (com clear_thinking onde aplicável).
        expect(r.bodies[0]).toMatchObject(glmEnabledFor(endpoint));
        for (const body of r.bodies) {
          expect(body.thinking?.type).not.toBe("disabled");
          expect(body.enable_thinking).not.toBe(false);
        }
        if (endpoint === "siliconflow") {
          // Sem reasoning_effort e sem poder desligar o thinking, o retry não mudaria o pedido:
          // o loop não repete (um único pedido) e termina com o aviso de limite gasto pensando.
          expect(r.bodies).toHaveLength(1);
          expect(r.events.some((e) => e.type === "retry")).toBe(false);
          expect(r.done?.content).toContain("gastou todo o limite");
          expect(r.bodies[0]).not.toHaveProperty("reasoning_effort");
        } else {
          // Zhipu/Alibaba têm reasoning_effort: o retry com lowered manda effort "low" e omite o
          // campo de thinking (não envia disabled/false).
          expect(r.bodies).toHaveLength(2);
          expect(r.bodies[1]).not.toHaveProperty("thinking");
          expect(r.bodies[1]).not.toHaveProperty("enable_thinking");
          expect(r.bodies[1]).not.toHaveProperty("clear_thinking");
          expect(r.bodies[1]).not.toHaveProperty("preserve_thinking");
          expect(r.bodies[1].reasoning_effort).toBe("low");
          expect(r.events.some((e) => e.type === "retry" && e.message.includes("gastou o limite de saída pensando"))).toBe(true);
          expect(r.done?.content).toContain("ok");
        }
        expect(r.error).toBeUndefined();
      }
    });
  }

  for (const { model, gateway } of QWEN_THINKING_ONLY) {
    test(`Qwen thinking-only ${model}: reasoning=none não envia parâmetro de desligar e o turno funciona`, async () => {
      for (const [endpoint, usedModel] of [
        ["alibaba", model],
        ["siliconflow", gateway],
      ] as const) {
        const r = await runTurn({ endpoint, model: usedModel, reasoning: "none", reply: () => TEXT_OK() });
        expect(r.bodies).toHaveLength(1);
        for (const field of ["thinking", "enable_thinking", "preserve_thinking", "clear_thinking", "reasoning_effort"]) {
          expect(r.bodies[0]).not.toHaveProperty(field);
        }
        expect(r.done?.content).toContain("ok");
        expect(r.error).toBeUndefined();
      }
    });

    test(`Qwen thinking-only ${model}: reasoning=high envia o parâmetro ligado e preserve_thinking no Alibaba`, async () => {
      const alibaba = await runTurn({ endpoint: "alibaba", model, reasoning: "high", reply: () => TEXT_OK() });
      expect(alibaba.bodies).toHaveLength(1);
      expect(alibaba.bodies[0]).toMatchObject({
        enable_thinking: true,
        preserve_thinking: true,
        reasoning_effort: "high",
      });
      expect(alibaba.done?.content).toContain("ok");
      expect(alibaba.error).toBeUndefined();

      const siliconflow = await runTurn({ endpoint: "siliconflow", model: gateway, reasoning: "high", reply: () => TEXT_OK() });
      expect(siliconflow.bodies).toHaveLength(1);
      expect(siliconflow.bodies[0]).toMatchObject({ enable_thinking: true });
      expect(siliconflow.bodies[0]).not.toHaveProperty("preserve_thinking");
      expect(siliconflow.bodies[0]).not.toHaveProperty("reasoning_effort");
      expect(siliconflow.done?.content).toContain("ok");
      expect(siliconflow.error).toBeUndefined();
    });

    test(`Qwen thinking-only ${model}: lowered (limite gasto pensando) não envia parâmetro de desligar`, async () => {
      for (const [endpoint, usedModel, enabled] of [
        ["alibaba", model, ENABLED_FIELDS.qwenAlibaba],
        ["siliconflow", gateway, ENABLED_FIELDS.qwenSiliconFlow],
      ] as const) {
        const r = await runTurn({
          endpoint,
          model: usedModel,
          reasoning: "high",
          reply: (_body, index) => (index === 0 ? ONLY_THINKING() : TEXT_OK()),
        });
        expect(r.bodies[0]).toMatchObject(enabled);
        for (const body of r.bodies) {
          expect(body.thinking?.type).not.toBe("disabled");
          expect(body.enable_thinking).not.toBe(false);
        }
        if (endpoint === "siliconflow") {
          // No SiliconFlow o Qwen não recebe reasoning_effort e o modelo não pode ser desligado:
          // o retry não mudaria o pedido e o loop termina com o aviso de limite gasto pensando.
          expect(r.bodies).toHaveLength(1);
          expect(r.events.some((e) => e.type === "retry")).toBe(false);
          expect(r.done?.content).toContain("gastou todo o limite");
          expect(r.bodies[0]).not.toHaveProperty("reasoning_effort");
        } else {
          // Alibaba tem reasoning_effort: lowered repete com effort "low" e sem enable/preserve.
          expect(r.bodies).toHaveLength(2);
          expect(r.bodies[1]).not.toHaveProperty("enable_thinking");
          expect(r.bodies[1]).not.toHaveProperty("preserve_thinking");
          expect(r.bodies[1]).not.toHaveProperty("thinking");
          expect(r.bodies[1].reasoning_effort).toBe("low");
          expect(r.events.some((e) => e.type === "retry" && e.message.includes("gastou o limite de saída pensando"))).toBe(true);
          expect(r.done?.content).toContain("ok");
        }
        expect(r.error).toBeUndefined();
      }
    });

    test(`Qwen thinking-only ${model}: fallback de enable_thinking não tenta desligar`, async () => {
      for (const [endpoint, usedModel, enabled] of [
        ["alibaba", model, ENABLED_FIELDS.qwenAlibaba],
        ["siliconflow", gateway, ENABLED_FIELDS.qwenSiliconFlow],
      ] as const) {
        const r = await runTurn({
          endpoint,
          model: usedModel,
          reasoning: "high",
          reply: (body) =>
            body.enable_thinking !== undefined ? refusal("Unsupported parameter: enable_thinking") : TEXT_OK(),
        });
        expect(r.bodies).toHaveLength(2);
        expect(r.bodies[0]).toMatchObject(enabled);
        // O fallback remove o campo; jamais envia `enable_thinking:false` nem `thinking: {type:"disabled"}`.
        for (const body of r.bodies) {
          expect(body.thinking?.type).not.toBe("disabled");
          expect(body.enable_thinking).not.toBe(false);
        }
        expect(r.bodies[1]).not.toHaveProperty("enable_thinking");
        expect(r.bodies[1]).not.toHaveProperty("preserve_thinking");
        expect(r.bodies[1]).not.toHaveProperty("thinking");
        if (endpoint === "alibaba") {
          expect(r.bodies[1].reasoning_effort).toBe("high");
        } else {
          expect(r.bodies[1]).not.toHaveProperty("reasoning_effort");
        }
        expect(r.done?.content).toContain("ok");
        expect(r.error).toBeUndefined();
      }
    });
  }

  test("GLM-4.7 pode desligar thinking em Zhipu, Alibaba e SiliconFlow (não é thinking-only)", async () => {
    for (const [endpoint, model] of [
      ["zhipu", "glm-4.7"],
      ["alibaba", "glm-4.7"],
      ["siliconflow", "Pro/zai-org/GLM-4.7"],
    ] as const) {
      const disabled = endpoint === "zhipu" ? { thinking: { type: "disabled" } } : { enable_thinking: false };
      const enabled =
        endpoint === "zhipu"
          ? { thinking: { type: "enabled", clear_thinking: false } }
          : { enable_thinking: true };

      // none desliga de verdade; GLM-4.7 não recebe reasoning_effort em nenhum endpoint.
      const none = await runTurn({ endpoint, model, reasoning: "none", reply: () => TEXT_OK() });
      expect(none.bodies).toHaveLength(1);
      expect(none.bodies[0]).toMatchObject(disabled);
      expect(none.bodies[0]).not.toHaveProperty("reasoning_effort");
      expect(none.done?.content).toContain("ok");
      expect(none.error).toBeUndefined();

      // high liga; clear_thinking só vai em Zhipu (Alibaba/SF não levam clear).
      const high = await runTurn({ endpoint, model, reasoning: "high", reply: () => TEXT_OK() });
      expect(high.bodies).toHaveLength(1);
      expect(high.bodies[0]).toMatchObject(enabled);
      expect(high.bodies[0]).not.toHaveProperty("reasoning_effort");
      if (endpoint !== "zhipu") {
        expect(high.bodies[0]).not.toHaveProperty("clear_thinking");
        expect(high.bodies[0]).not.toHaveProperty("preserve_thinking");
      }
      expect(high.done?.content).toContain("ok");
      expect(high.error).toBeUndefined();

      // lowered desliga (diferente dos forçados, que omitem o campo de thinking).
      const lowered = await runTurn({
        endpoint,
        model,
        reasoning: "high",
        reply: (_body, index) => (index === 0 ? ONLY_THINKING() : TEXT_OK()),
      });
      expect(lowered.bodies).toHaveLength(2);
      expect(lowered.bodies[0]).toMatchObject(enabled);
      expect(lowered.bodies[1]).toMatchObject(disabled);
      expect(lowered.bodies[1]).not.toHaveProperty("clear_thinking");
      expect(lowered.bodies[1]).not.toHaveProperty("reasoning_effort");
      expect(lowered.events.some((e) => e.type === "retry" && e.message.includes("gastou o limite de saída pensando"))).toBe(true);
      expect(lowered.done?.content).toContain("ok");
      expect(lowered.error).toBeUndefined();
    }
  });

  test("deepseek-r1 (thinking-only): none não desliga; high liga o thinking", async () => {
    // DeepSeek oficial: objeto thinking + reasoning_effort.
    const officialNone = await runTurn({
      endpoint: "deepseek",
      model: "deepseek-r1",
      reasoning: "none",
      reply: () => TEXT_OK(),
    });
    expect(officialNone.bodies).toHaveLength(1);
    expect(officialNone.bodies[0]).not.toHaveProperty("thinking");
    expect(officialNone.bodies[0]).not.toHaveProperty("reasoning_effort");
    expect(officialNone.done?.content).toContain("ok");
    expect(officialNone.error).toBeUndefined();

    const officialHigh = await runTurn({
      endpoint: "deepseek",
      model: "deepseek-r1",
      reasoning: "high",
      reply: () => TEXT_OK(),
    });
    expect(officialHigh.bodies).toHaveLength(1);
    expect(officialHigh.bodies[0]).toMatchObject({ thinking: { type: "enabled" } });
    expect(officialHigh.bodies[0].thinking?.type).not.toBe("disabled");
    expect(officialHigh.done?.content).toContain("ok");
    expect(officialHigh.error).toBeUndefined();

    // DeepSeek antigo no SiliconFlow: thinking-only e sem reasoning_effort.
    const sfNone = await runTurn({
      endpoint: "siliconflow",
      model: "deepseek-ai/DeepSeek-R1",
      reasoning: "none",
      reply: () => TEXT_OK(),
    });
    expect(sfNone.bodies).toHaveLength(1);
    expect(sfNone.bodies[0]).not.toHaveProperty("enable_thinking");
    expect(sfNone.bodies[0]).not.toHaveProperty("reasoning_effort");
    expect(sfNone.done?.content).toContain("ok");
    expect(sfNone.error).toBeUndefined();

    const sfHigh = await runTurn({
      endpoint: "siliconflow",
      model: "deepseek-ai/DeepSeek-R1",
      reasoning: "high",
      reply: () => TEXT_OK(),
    });
    expect(sfHigh.bodies).toHaveLength(1);
    expect(sfHigh.bodies[0]).toMatchObject({ enable_thinking: true });
    expect(sfHigh.bodies[0]).not.toHaveProperty("reasoning_effort");
    expect(sfHigh.done?.content).toContain("ok");
    expect(sfHigh.error).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */

describe("fallback de preserve_thinking / clear_thinking", () => {
  const cases = [
    {
      name: "Qwen no Alibaba (preserve_thinking)",
      endpoint: "alibaba" as EndpointName,
      model: "qwen4-max",
      field: "preserve_thinking",
      first: ENABLED_FIELDS.qwenAlibaba,
      after: { enable_thinking: true, reasoning_effort: "high" },
      message: "Unsupported parameter: preserve_thinking",
    },
    {
      name: "Qwen thinking-only no Alibaba (preserve_thinking)",
      endpoint: "alibaba" as EndpointName,
      model: "qwen3.8-2.4t",
      field: "preserve_thinking",
      first: ENABLED_FIELDS.qwenAlibaba,
      after: { enable_thinking: true, reasoning_effort: "high" },
      message: "Unsupported parameter: preserve_thinking",
    },
    {
      name: "GLM no Zhipu (clear_thinking dentro de thinking)",
      endpoint: "zhipu" as EndpointName,
      model: "glm-5.4",
      field: "clear_thinking",
      first: ENABLED_FIELDS.glmZhipu,
      after: { thinking: { type: "enabled" }, reasoning_effort: "high" },
      message: "Unknown parameter: clear_thinking",
    },
    {
      name: "GLM no Alibaba (clear_thinking)",
      endpoint: "alibaba" as EndpointName,
      model: "glm-5.4",
      field: "clear_thinking",
      first: ENABLED_FIELDS.glmAlibaba,
      after: { enable_thinking: true, reasoning_effort: "high" },
      message: "Unsupported parameter: clear_thinking",
    },
  ];

  for (const c of cases) {
    test(`${c.name}: recusa de ${c.field} repete sem o flag de preservação`, async () => {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reply: (body) => {
          const hasPreserve =
            body.preserve_thinking !== undefined ||
            body.clear_thinking !== undefined ||
            body.thinking?.clear_thinking !== undefined;
          return hasPreserve ? refusal(c.message) : TEXT_OK();
        },
      });
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies[0]).toMatchObject(c.first);
      expect(r.bodies[1]).toMatchObject(c.after);
      expect(r.bodies[1]).not.toHaveProperty("preserve_thinking");
      expect(r.bodies[1]).not.toHaveProperty("clear_thinking");
      if (c.endpoint === "zhipu") expect(r.bodies[1].thinking).toEqual({ type: "enabled" });
      if (c.endpoint === "alibaba") expect(r.bodies[1].enable_thinking).toBe(true);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });
  }
});

/* -------------------------------------------------------------------------- */

describe("fallback de reasoning_effort", () => {
  const extendedCases = [
    {
      name: "Qwen no Alibaba (ultra vira max)",
      endpoint: "alibaba" as EndpointName,
      model: "qwen4-max",
      reasoning: "ultra" as ReasoningLevel,
      sent: "max",
      thinking: ENABLED_FIELDS.qwenAlibaba,
      message: "'reasoning_effort' must be one of: low, medium, high",
    },
    {
      name: "Qwen thinking-only no Alibaba (max recusado)",
      endpoint: "alibaba" as EndpointName,
      model: "qwen3.8-2.4t",
      reasoning: "max" as ReasoningLevel,
      sent: "max",
      thinking: ENABLED_FIELDS.qwenAlibaba,
      message: "'reasoning_effort' must be one of: low, medium, high",
    },
    {
      name: "GLM no Zhipu (ultra vira max)",
      endpoint: "zhipu" as EndpointName,
      model: "glm-5.4",
      reasoning: "ultra" as ReasoningLevel,
      sent: "max",
      thinking: ENABLED_FIELDS.glmZhipu,
      message: "Invalid reasoning_effort: max",
    },
    {
      name: "GLM no Alibaba (max recusado)",
      endpoint: "alibaba" as EndpointName,
      model: "glm-5.4",
      reasoning: "max" as ReasoningLevel,
      sent: "max",
      thinking: ENABLED_FIELDS.glmAlibaba,
      message: "reasoning_effort=max is not supported",
    },
    {
      name: "DeepSeek oficial (ultra vira max e é recusado)",
      endpoint: "deepseek" as EndpointName,
      model: "deepseek-v4.1-flash",
      reasoning: "ultra" as ReasoningLevel,
      sent: "max",
      thinking: ENABLED_FIELDS.deepseek,
      message: "Unsupported value for reasoning_effort: max",
    },
    {
      name: "DeepSeek no Alibaba (ultra vira max e é recusado)",
      endpoint: "alibaba" as EndpointName,
      model: "deepseek-ai/DeepSeek-V4-Pro",
      reasoning: "ultra" as ReasoningLevel,
      sent: "max",
      thinking: ENABLED_FIELDS.deepseekGateway,
      message: "'reasoning_effort' must be one of: low, medium, high",
    },
  ];

  for (const c of extendedCases) {
    test(`reasoning_effort estendido recusado cai para high: ${c.name}`, async () => {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reasoning: c.reasoning,
        reply: (body) => {
          if (body.reasoning_effort !== undefined && !["low", "medium", "high"].includes(String(body.reasoning_effort))) {
            return refusal(c.message);
          }
          return TEXT_OK();
        },
      });
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies[0]).toMatchObject({ ...c.thinking, reasoning_effort: c.sent });
      // O thinking continua ligado; só o nível de esforço cai para high.
      expect(r.bodies[1]).toMatchObject({ ...c.thinking, reasoning_effort: "high" });
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });
  }

  test("reasoning_effort recusado por completo é removido do pedido", async () => {
    const cases = [
      {
        name: "Qwen no Alibaba (high recusado)",
        endpoint: "alibaba" as EndpointName,
        model: "qwen4-max",
        reasoning: "high" as ReasoningLevel,
        efforts: ["high", undefined],
        thinking: { enable_thinking: true, preserve_thinking: true },
      },
      {
        name: "DeepSeek oficial (high recusado)",
        endpoint: "deepseek" as EndpointName,
        model: "deepseek-v4.1-flash",
        reasoning: "high" as ReasoningLevel,
        efforts: ["high", undefined],
        thinking: { thinking: { type: "enabled" } },
      },
      {
        name: "DeepSeek no Alibaba (high recusado)",
        endpoint: "alibaba" as EndpointName,
        model: "deepseek-ai/DeepSeek-V4-Pro",
        reasoning: "high" as ReasoningLevel,
        efforts: ["high", undefined],
        thinking: { enable_thinking: true },
      },
      {
        name: "GLM no Zhipu (ultra: max vira high e depois removido)",
        endpoint: "zhipu" as EndpointName,
        model: "glm-5.4",
        reasoning: "ultra" as ReasoningLevel,
        efforts: ["max", "high", undefined],
        thinking: { thinking: { type: "enabled", clear_thinking: false } },
      },
      {
        name: "GLM no Alibaba (high recusado)",
        endpoint: "alibaba" as EndpointName,
        model: "glm-5.4",
        reasoning: "high" as ReasoningLevel,
        efforts: ["high", undefined],
        thinking: { enable_thinking: true, clear_thinking: false },
      },
    ];
    for (const c of cases) {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reasoning: c.reasoning,
        reply: (body) => (body.reasoning_effort !== undefined ? refusal("Unsupported parameter: reasoning_effort") : TEXT_OK()),
      });
      expect(r.bodies.map((b) => b.reasoning_effort)).toEqual(c.efforts);
      // O thinking nunca é desligado por causa do reasoning_effort.
      for (const body of r.bodies) {
        expect(body).toMatchObject(c.thinking);
        expect(body.thinking?.type).not.toBe("disabled");
        expect(body.enable_thinking).not.toBe(false);
      }
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    }
  });

  test("GLM-5.1 no Alibaba: xhigh recusado cai para high e, se high também for recusado, remove o effort", async () => {
    const r = await runTurn({
      endpoint: "alibaba",
      model: "glm-5.1",
      reasoning: "ultra",
      reply: (body) =>
        body.reasoning_effort !== undefined
          ? refusal("'reasoning_effort' must be one of: low, medium, high, max")
          : TEXT_OK(),
    });
    expect(r.bodies).toHaveLength(3);
    // ultra → xhigh (mapeado no glm-5.1/Alibaba); xhigh recusado → high; high recusado → sem effort.
    expect(r.bodies.map((b) => b.reasoning_effort)).toEqual(["xhigh", "high", undefined]);
    expect(r.bodies[2]).not.toHaveProperty("reasoning_effort");
    // O thinking (enable_thinking + clear_thinking do GLM-5.x) continua ligado nas três tentativas.
    for (const body of r.bodies) {
      expect(body).toMatchObject({ enable_thinking: true, clear_thinking: false });
      expect(body.enable_thinking).not.toBe(false);
    }
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });

  test("MiMo nunca envia reasoning_effort, mesmo com fallback de thinking e níveis altos", async () => {
    const cases = [
      { name: "oficial high com thinking recusado", endpoint: "mimo" as EndpointName, model: "mimo-v2.6-pro", reasoning: "high" as ReasoningLevel, field: "thinking" as const },
      { name: "oficial ultra sem fallback", endpoint: "mimo" as EndpointName, model: "mimo-v2.6-pro", reasoning: "ultra" as ReasoningLevel, field: undefined },
      { name: "gateway SiliconFlow high com enable_thinking recusado", endpoint: "siliconflow" as EndpointName, model: "mimo-v2.6-pro", reasoning: "high" as ReasoningLevel, field: "enable_thinking" as const },
      { name: "oficial none", endpoint: "mimo" as EndpointName, model: "mimo-v2.6-pro", reasoning: "none" as ReasoningLevel, field: undefined },
    ];
    for (const c of cases) {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reasoning: c.reasoning,
        reply: (body) => {
          if (c.field === "thinking" && body.thinking !== undefined) return refusal("Unsupported parameter: thinking");
          if (c.field === "enable_thinking" && body.enable_thinking !== undefined) {
            return refusal("Unsupported parameter: enable_thinking");
          }
          return TEXT_OK();
        },
      });
      expect(r.bodies).toHaveLength(c.field ? 2 : 1);
      expect(r.bodies.every((b) => !("reasoning_effort" in b))).toBe(true);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    }
  });

  test("endpoints/modelos sem reasoning_effort não o enviam nem caem no fallback", async () => {
    const cases = [
      {
        name: "Qwen no SiliconFlow",
        endpoint: "siliconflow" as EndpointName,
        model: "Qwen/Qwen3.8-Max",
        expected: { enable_thinking: true },
        absent: ["reasoning_effort", "preserve_thinking"],
      },
      {
        name: "GLM-5.4 no SiliconFlow",
        endpoint: "siliconflow" as EndpointName,
        model: "Pro/zai-org/GLM-5.4",
        expected: { enable_thinking: true },
        absent: ["reasoning_effort", "clear_thinking", "preserve_thinking"],
      },
      {
        name: "GLM-4.7 no Zhipu",
        endpoint: "zhipu" as EndpointName,
        model: "glm-4.7",
        expected: { thinking: { type: "enabled", clear_thinking: false } },
        absent: ["reasoning_effort"],
      },
      {
        name: "GLM-4.7 no Alibaba",
        endpoint: "alibaba" as EndpointName,
        model: "glm-4.7",
        expected: { enable_thinking: true },
        absent: ["reasoning_effort", "clear_thinking", "preserve_thinking"],
      },
      {
        name: "DeepSeek antigo no SiliconFlow",
        endpoint: "siliconflow" as EndpointName,
        model: "deepseek-ai/DeepSeek-R1",
        expected: { enable_thinking: true },
        absent: ["reasoning_effort"],
      },
      {
        name: "Qwen3.5-Omni no Alibaba (sem deep thinking)",
        endpoint: "alibaba" as EndpointName,
        model: "qwen3.5-omni-flash",
        expected: {},
        absent: ["reasoning_effort", "thinking", "enable_thinking", "preserve_thinking", "clear_thinking"],
      },
      {
        name: "Qwen3-Omni-Flash no Alibaba (só enable_thinking)",
        endpoint: "alibaba" as EndpointName,
        model: "qwen3-omni-flash",
        expected: { enable_thinking: true },
        absent: ["reasoning_effort", "preserve_thinking"],
      },
    ];
    for (const c of cases) {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reasoning: "high",
        reply: (body) =>
          body.reasoning_effort !== undefined ? refusal("Unsupported parameter: reasoning_effort") : TEXT_OK(),
      });
      expect(r.bodies).toHaveLength(1);
      expect(r.bodies[0]).not.toHaveProperty("reasoning_effort");
      expect(r.bodies[0]).toMatchObject(c.expected);
      for (const field of c.absent) expect(r.bodies[0]).not.toHaveProperty(field);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    }
  });
});

/* -------------------------------------------------------------------------- */

describe("fallback de reasoning_content", () => {
  const gatewayCases = [
    { name: "DeepSeek", model: "deepseek-ai/DeepSeek-V4-Pro" },
    { name: "MiMo", model: "mimo-v2.6-pro" },
    { name: "Qwen", model: "Qwen/Qwen3.8-Max" },
    { name: "GLM", model: "Pro/zai-org/GLM-5.4" },
  ];

  for (const c of gatewayCases) {
    test(`gateway recusa reasoning_content: ${c.name} no SiliconFlow repete sem o campo`, async () => {
      const r = await runTurn({
        endpoint: "siliconflow",
        model: c.model,
        reasoning: "high",
        messages: [
          { role: "user", content: "oi" },
          { role: "assistant", content: "olá", reasoning: "pensei" },
        ],
        reply: (body) => (hasAssistantReasoning(body) ? refusal("Unsupported parameter: reasoning_content") : TEXT_OK()),
      });
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies[0].messages[1]).toMatchObject({ role: "assistant", content: "olá", reasoning_content: "pensei" });
      expect("reasoning_content" in r.bodies[1].messages[1]).toBe(false);
      // O ajuste remove só o reasoning_content; o thinking continua ligado.
      expect(r.bodies.every((b) => b.enable_thinking === true)).toBe(true);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });
  }

  test("gateway recusa reasoning_content: Qwen no Alibaba repete sem o campo e mantém enable_thinking", async () => {
    const r = await runTurn({
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "high",
      messages: [
        { role: "user", content: "oi" },
        { role: "assistant", content: "olá", reasoning: "pensei" },
      ],
      reply: (body) => (hasAssistantReasoning(body) ? refusal("Unsupported parameter: reasoning_content") : TEXT_OK()),
    });
    expect(r.bodies).toHaveLength(2);
    expect(r.bodies[0]).toMatchObject({ enable_thinking: true, preserve_thinking: true });
    expect(hasAssistantReasoning(r.bodies[0])).toBe(true);
    expect(hasAssistantReasoning(r.bodies[1])).toBe(false);
    expect(r.bodies[1].enable_thinking).toBe(true);
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });

  const officialCases = [
    { name: "DeepSeek oficial", endpoint: "deepseek" as EndpointName, model: "deepseek-v4.1-flash" },
    { name: "MiMo oficial", endpoint: "mimo" as EndpointName, model: "mimo-v2.6-pro" },
  ];

  for (const c of officialCases) {
    test(`API oficial (${c.name}) não cai no fallback de reasoning_content: o campo continua no pedido e o erro aparece`, async () => {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reasoning: "high",
        messages: [
          { role: "user", content: "oi" },
          { role: "assistant", content: "olá", reasoning: "pensei" },
        ],
        reply: (body) => (hasAssistantReasoning(body) ? refusal("Unsupported parameter: reasoning_content") : TEXT_OK()),
      });
      // Nenhuma segunda tentativa sem o campo: a API oficial exige reasoning_content de volta.
      expect(r.bodies).toHaveLength(1);
      expect(r.bodies[0].messages[1]).toMatchObject({ role: "assistant", reasoning_content: "pensei" });
      expect(r.error?.message).toContain("reasoning_content");
      expect(r.done).toBeUndefined();
    });
  }
});

/* -------------------------------------------------------------------------- */

describe("fallback de max_tokens ↔ max_completion_tokens", () => {
  const tokenCases = [
    {
      name: "DeepSeek oficial",
      endpoint: "deepseek" as EndpointName,
      model: "deepseek-v4.1-flash",
      limit: 393_216,
      fields: ENABLED_FIELDS.deepseek,
    },
    {
      name: "GLM no Zhipu",
      endpoint: "zhipu" as EndpointName,
      model: "glm-5.4",
      limit: 131_072,
      fields: ENABLED_FIELDS.glmZhipu,
    },
  ];

  for (const c of tokenCases) {
    test(`gateway exige max_completion_tokens: ${c.name} repete com o nome novo`, async () => {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reply: (body) =>
          "max_tokens" in body
            ? refusal("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.")
            : TEXT_OK(),
      });
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies[0]).toMatchObject({ ...c.fields, max_tokens: c.limit });
      expect(r.bodies[0]).not.toHaveProperty("max_completion_tokens");
      expect(r.bodies[1]).toMatchObject({ ...c.fields, max_completion_tokens: c.limit });
      expect(r.bodies[1]).not.toHaveProperty("max_tokens");
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });
  }

  test("MiMo já começa com max_completion_tokens e não envia max_tokens", async () => {
    for (const [endpoint, model] of [
      ["mimo", "mimo-v2.6-pro"],
      ["siliconflow", "mimo-v2.6-pro"],
    ] as const) {
      const r = await runTurn({ endpoint, model, reasoning: "high", reply: () => TEXT_OK() });
      expect(r.bodies).toHaveLength(1);
      expect(r.bodies[0]).toMatchObject({ max_completion_tokens: 131_072 });
      expect(r.bodies[0]).not.toHaveProperty("max_tokens");
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    }
  });

  test("Alibaba já começa com max_completion_tokens (total com raciocínio) e só cai para max_tokens se recusado", async () => {
    for (const [model, limit, fields] of [
      ["qwen4-max", 262_144, ENABLED_FIELDS.qwenAlibaba],
      ["glm-5.4", 131_072, ENABLED_FIELDS.glmAlibaba],
      ["deepseek-v4.1-flash", 393_216, ENABLED_FIELDS.deepseekGateway],
    ] as const) {
      const r = await runTurn({
        endpoint: "alibaba",
        model,
        reply: (body) =>
          "max_completion_tokens" in body
            ? refusal("Unsupported parameter: 'max_completion_tokens' is not supported; use 'max_tokens' instead.")
            : TEXT_OK(),
      });
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies[0]).toMatchObject({ ...fields, max_completion_tokens: limit });
      expect(r.bodies[0]).not.toHaveProperty("max_tokens");
      expect(r.bodies[1]).toMatchObject({ ...fields, max_tokens: limit });
      expect(r.bodies[1]).not.toHaveProperty("max_completion_tokens");
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    }
  });

  test("MiMo: gateway que recusa max_completion_tokens faz o fallback para max_tokens", async () => {
    const r = await runTurn({
      endpoint: "mimo",
      model: "mimo-v2.6-pro",
      reasoning: "high",
      reply: (body) =>
        "max_completion_tokens" in body
          ? refusal("Unsupported parameter: max_completion_tokens")
          : TEXT_OK(),
    });
    expect(r.bodies).toHaveLength(2);
    expect(r.bodies[0]).toMatchObject({ ...ENABLED_FIELDS.mimo, max_completion_tokens: 131_072 });
    expect(r.bodies[0]).not.toHaveProperty("max_tokens");
    expect(r.bodies[1]).toMatchObject({ ...ENABLED_FIELDS.mimo, max_tokens: 131_072 });
    expect(r.bodies[1]).not.toHaveProperty("max_completion_tokens");
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });

  test("MiMo: recusa de thinking e depois de max_completion_tokens no mesmo pedido", async () => {
    const r = await runTurn({
      endpoint: "mimo",
      model: "mimo-v2.6-pro",
      reasoning: "high",
      reply: (body) => {
        if (body.thinking !== undefined) return refusal("Unsupported parameter: thinking");
        if ("max_completion_tokens" in body) return refusal("Unsupported parameter: max_completion_tokens");
        return TEXT_OK();
      },
    });
    expect(r.bodies).toHaveLength(3);
    expect(r.bodies[0]).toMatchObject({ thinking: { type: "enabled" }, max_completion_tokens: 131_072 });
    expect(r.bodies[0]).not.toHaveProperty("max_tokens");
    expect(r.bodies[1]).toMatchObject({ max_completion_tokens: 131_072 });
    expect(r.bodies[1]).not.toHaveProperty("thinking");
    expect(r.bodies[2]).toMatchObject({ max_tokens: 131_072 });
    expect(r.bodies[2]).not.toHaveProperty("thinking");
    expect(r.bodies[2]).not.toHaveProperty("max_completion_tokens");
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */

describe("ajuste lembrado entre passos do turno", () => {
  interface MemoryCase {
    name: string;
    endpoint: EndpointName;
    model: string;
    reasoning: ReasoningLevel;
    field: string;
    refused: (body: Body) => boolean;
    first: Record<string, unknown>;
    retryAbsent: string[];
    retryPresent: Record<string, unknown>;
    refusalMessage?: string;
  }

  const cases: MemoryCase[] = [
    {
      name: "Qwen no Alibaba (enable_thinking recusado no passo 1)",
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "high",
      field: "enable_thinking",
      refused: (body) => body.enable_thinking !== undefined,
      first: ENABLED_FIELDS.qwenAlibaba,
      retryAbsent: ["enable_thinking", "preserve_thinking"],
      retryPresent: { reasoning_effort: "high" },
    },
    {
      name: "Qwen no Alibaba (preserve_thinking recusado no passo 1)",
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "high",
      field: "preserve_thinking",
      refused: (body) => body.preserve_thinking !== undefined,
      first: ENABLED_FIELDS.qwenAlibaba,
      retryAbsent: ["preserve_thinking"],
      retryPresent: { enable_thinking: true, reasoning_effort: "high" },
    },
    {
      name: "Qwen no Alibaba (reasoning_effort max recusado no passo 1)",
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "ultra",
      field: "reasoning_effort",
      refused: (body) => body.reasoning_effort === "max" || body.reasoning_effort === "ultra",
      first: { ...ENABLED_FIELDS.qwenAlibaba, reasoning_effort: "max" },
      retryAbsent: [],
      retryPresent: { enable_thinking: true, preserve_thinking: true, reasoning_effort: "high" },
      refusalMessage: "'reasoning_effort' must be one of: low, medium, high",
    },
    {
      name: "Qwen no Alibaba (max_completion_tokens recusado no passo 1)",
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "high",
      field: "max_completion_tokens",
      refused: (body) => "max_completion_tokens" in body,
      first: { ...ENABLED_FIELDS.qwenAlibaba, max_completion_tokens: 262_144 },
      retryAbsent: ["max_completion_tokens"],
      retryPresent: {
        enable_thinking: true,
        preserve_thinking: true,
        max_tokens: 262_144,
        reasoning_effort: "high",
      },
      refusalMessage: "Unsupported parameter: 'max_completion_tokens' is not supported; use 'max_tokens' instead.",
    },
    {
      name: "GLM no Zhipu (thinking recusado no passo 1)",
      endpoint: "zhipu",
      model: "glm-5.4",
      reasoning: "high",
      field: "thinking",
      refused: (body) => body.thinking !== undefined,
      first: ENABLED_FIELDS.glmZhipu,
      retryAbsent: ["thinking", "enable_thinking", "clear_thinking", "preserve_thinking"],
      retryPresent: { reasoning_effort: "high" },
    },
  ];

  for (const c of cases) {
    test(`passo 1 com tool call + passo 2: ${c.name}`, async () => {
      let accepted = 0;
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reasoning: c.reasoning,
        tools: [READ_FILE],
        reply: (body) => {
          if (c.refused(body)) return refusal(c.refusalMessage ?? `Unsupported parameter: ${c.field}`);
          accepted++;
          return accepted === 1 ? toolCallSSE("pensei na chamada") : sseResponse([chunk({ content: "fim" }, "stop")]);
        },
      });
      // 1 recusada + 1 com tool call + 1 final: o passo 2 não tentou o parâmetro de novo.
      expect(r.bodies).toHaveLength(3);
      expect(r.bodies[0]).toMatchObject(c.first);
      for (const body of [r.bodies[1], r.bodies[2]]) {
        expect(body).toMatchObject(c.retryPresent);
        for (const field of c.retryAbsent) expect(body).not.toHaveProperty(field);
        expect(body.thinking?.type).not.toBe("disabled");
        expect(body.enable_thinking).not.toBe(false);
      }
      // O segundo passo reenvia o histórico completo (assistant com tool_calls + reasoning + tool).
      expect(r.bodies[2].messages.map((m: { role?: string }) => m.role)).toEqual(["user", "assistant", "tool"]);
      expect(r.bodies[2].messages[1]).toMatchObject({ role: "assistant", reasoning_content: "pensei na chamada" });
      expect(r.bodies[2].messages[2]).toMatchObject({ role: "tool", tool_call_id: "c1", content: "conteudo" });
      expect(r.toolCalls).toHaveLength(1);
      expect(r.toolCalls[0]).toEqual({ name: "read_file", args: { path: "a.txt" } });
      expect(r.done?.content).toContain("fim");
      expect(r.error).toBeUndefined();
    });
  }
});

/* -------------------------------------------------------------------------- */

describe("combinação de recusas no mesmo pedido", () => {
  test("preserve_thinking e depois reasoning_effort max: repete e termina com sucesso", async () => {
    const r = await runTurn({
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "ultra",
      reply: (body) => {
        if (body.preserve_thinking !== undefined) return refusal("Unsupported parameter: preserve_thinking");
        if (body.reasoning_effort === "max" || body.reasoning_effort === "ultra") {
          return refusal("'reasoning_effort' must be one of: low, medium, high");
        }
        return TEXT_OK();
      },
    });
    expect(r.bodies).toHaveLength(3);
    expect(r.bodies[0]).toMatchObject({ enable_thinking: true, preserve_thinking: true, reasoning_effort: "max" });
    expect(r.bodies[1]).toMatchObject({ enable_thinking: true, reasoning_effort: "max" });
    expect(r.bodies[1]).not.toHaveProperty("preserve_thinking");
    expect(r.bodies[2]).toMatchObject({ enable_thinking: true, reasoning_effort: "high" });
    expect(r.bodies[2]).not.toHaveProperty("preserve_thinking");
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });

  test("preserve_thinking, enable_thinking e max_completion_tokens: repete e termina com sucesso", async () => {
    const r = await runTurn({
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "high",
      reply: (body) => {
        if (body.preserve_thinking !== undefined) return refusal("Unsupported parameter: preserve_thinking");
        if (body.enable_thinking !== undefined) return refusal("Unsupported parameter: enable_thinking");
        if ("max_completion_tokens" in body) {
          return refusal("Unsupported parameter: 'max_completion_tokens' is not supported; use 'max_tokens' instead.");
        }
        return TEXT_OK();
      },
    });
    expect(r.bodies).toHaveLength(4);
    expect(r.bodies[0]).toMatchObject({ ...ENABLED_FIELDS.qwenAlibaba, max_completion_tokens: 262_144 });
    expect(r.bodies[0]).not.toHaveProperty("max_tokens");
    expect(r.bodies[1]).toMatchObject({ enable_thinking: true, reasoning_effort: "high", max_completion_tokens: 262_144 });
    expect(r.bodies[1]).not.toHaveProperty("preserve_thinking");
    expect(r.bodies[2]).toMatchObject({ max_completion_tokens: 262_144, reasoning_effort: "high" });
    expect(r.bodies[2]).not.toHaveProperty("enable_thinking");
    expect(r.bodies[3]).toMatchObject({ max_tokens: 262_144, reasoning_effort: "high" });
    expect(r.bodies[3]).not.toHaveProperty("max_completion_tokens");
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });

  test("quatro recusas (preserve_thinking, enable_thinking, reasoning_effort max, max_completion_tokens): repete e termina com sucesso", async () => {
    // Regressão: com o antigo limite `attempt < 3` em llm.ts, a quarta recusa chegava no
    // attempt 3 e o turno terminava em erro em vez de trocar o nome do limite de saída.
    const r = await runTurn({
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "ultra",
      reply: (body) => {
        if (body.preserve_thinking !== undefined) return refusal("Unsupported parameter: preserve_thinking");
        if (body.enable_thinking !== undefined) return refusal("Unsupported parameter: enable_thinking");
        if (body.reasoning_effort === "max" || body.reasoning_effort === "ultra") {
          return refusal("'reasoning_effort' must be one of: low, medium, high");
        }
        if ("max_completion_tokens" in body) {
          return refusal("Unsupported parameter: 'max_completion_tokens' is not supported; use 'max_tokens' instead.");
        }
        return TEXT_OK();
      },
    });
    expect(r.bodies).toHaveLength(5);
    expect(r.bodies[0]).toMatchObject({
      enable_thinking: true,
      preserve_thinking: true,
      reasoning_effort: "max",
      max_completion_tokens: 262_144,
    });
    expect(r.bodies[0]).not.toHaveProperty("max_tokens");
    expect(r.bodies[1]).toMatchObject({ enable_thinking: true, reasoning_effort: "max", max_completion_tokens: 262_144 });
    expect(r.bodies[1]).not.toHaveProperty("preserve_thinking");
    expect(r.bodies[2]).toMatchObject({ reasoning_effort: "max", max_completion_tokens: 262_144 });
    expect(r.bodies[2]).not.toHaveProperty("enable_thinking");
    expect(r.bodies[3]).toMatchObject({ reasoning_effort: "high", max_completion_tokens: 262_144 });
    expect(r.bodies[4]).toMatchObject({ reasoning_effort: "high", max_tokens: 262_144 });
    expect(r.bodies[4]).not.toHaveProperty("max_completion_tokens");
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });

  test("cinco recusas (preserve_thinking, reasoning_content, enable_thinking, reasoning_effort max, max_completion_tokens): repete e termina com sucesso", async () => {
    const r = await runTurn({
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "ultra",
      messages: [
        { role: "user", content: "oi" },
        { role: "assistant", content: "olá", reasoning: "pensei" },
      ],
      reply: (body) => {
        if (body.preserve_thinking !== undefined) return refusal("Unsupported parameter: preserve_thinking");
        if (hasAssistantReasoning(body)) return refusal("Unsupported parameter: reasoning_content");
        if (body.enable_thinking !== undefined) return refusal("Unsupported parameter: enable_thinking");
        if (body.reasoning_effort === "max" || body.reasoning_effort === "ultra") {
          return refusal("'reasoning_effort' must be one of: low, medium, high");
        }
        if ("max_completion_tokens" in body) {
          return refusal("Unsupported parameter: 'max_completion_tokens' is not supported; use 'max_tokens' instead.");
        }
        return TEXT_OK();
      },
    });
    expect(r.bodies).toHaveLength(6);
    expect(r.bodies.map((b) => b.preserve_thinking)).toEqual([true, undefined, undefined, undefined, undefined, undefined]);
    expect(r.bodies.map((b) => b.enable_thinking)).toEqual([true, true, true, undefined, undefined, undefined]);
    expect(r.bodies.map((b) => b.reasoning_effort)).toEqual(["max", "max", "max", "max", "high", "high"]);
    expect(r.bodies.map((b) => "max_completion_tokens" in b)).toEqual([true, true, true, true, true, false]);
    expect(r.bodies.map((b) => "max_tokens" in b)).toEqual([false, false, false, false, false, true]);
    expect(r.bodies.map((b) => b.messages[1].reasoning_content)).toEqual([
      "pensei",
      "pensei",
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(r.bodies[5]).toMatchObject({ max_tokens: 262_144, reasoning_effort: "high" });
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */

describe("achados da API real do Alibaba Model Studio (2026-12)", () => {
  test("qwen3.7/qwen3.6: reasoning_effort max/ultra vira xhigh (o endpoint recusa max/ultra)", async () => {
    for (const model of ["qwen3.7-max", "qwen3.7-plus", "qwen3.6-flash"]) {
      for (const reasoning of ["max", "ultra"] as const) {
        const r = await runTurn({
          endpoint: "alibaba",
          model,
          reasoning,
          reply: (body) => {
            // Enum real desses modelos: termina em xhigh; max/ultra retornam 400.
            const ok = ["none", "minimal", "low", "medium", "high", "xhigh"].includes(String(body.reasoning_effort));
            return ok ? TEXT_OK() : refusal("'reasoning_effort' must be one of: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'");
          },
        });
        expect(r.bodies).toHaveLength(1);
        expect(r.bodies[0].reasoning_effort).toBe("xhigh");
        expect(r.done?.content).toContain("ok");
        expect(r.error).toBeUndefined();
      }
    }
    // qwen3.8-max e qwen4-max aceitam max literalmente.
    for (const model of ["qwen3.8-max", "qwen4-max"]) {
      const r = await runTurn({ endpoint: "alibaba", model, reasoning: "max", reply: () => TEXT_OK() });
      expect(r.bodies).toHaveLength(1);
      expect(r.bodies[0].reasoning_effort).toBe("max");
      expect(r.error).toBeUndefined();
    }
  });

  test("qwen4-max: teto 262144 com thinking ligado e 131072 quando o thinking é desligado (inclusive no retry lowered)", async () => {
    const on = await runTurn({ endpoint: "alibaba", model: "qwen4-max", reasoning: "high", reply: () => TEXT_OK() });
    expect(on.bodies).toHaveLength(1);
    expect(on.bodies[0]).toMatchObject({
      enable_thinking: true,
      preserve_thinking: true,
      max_completion_tokens: 262_144,
      reasoning_effort: "high",
    });
    expect(on.bodies[0]).not.toHaveProperty("max_tokens");

    const off = await runTurn({ endpoint: "alibaba", model: "qwen4-max", reasoning: "none", reply: () => TEXT_OK() });
    expect(off.bodies).toHaveLength(1);
    expect(off.bodies[0]).toMatchObject({ enable_thinking: false, max_completion_tokens: 131_072 });
    expect(off.bodies[0]).not.toHaveProperty("preserve_thinking");
    expect(off.bodies[0]).not.toHaveProperty("reasoning_effort");

    // Limite gasto só pensando: o retry com menos raciocínio desliga o thinking; o teto do
    // pedido precisa cair para o limite sem thinking (131072), e não 262144.
    const lowered = await runTurn({
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "high",
      reply: (_body, index) => (index === 0 ? ONLY_THINKING() : TEXT_OK()),
    });
    expect(lowered.bodies).toHaveLength(2);
    expect(lowered.bodies[0]).toMatchObject({ enable_thinking: true, max_completion_tokens: 262_144 });
    expect(lowered.bodies[1]).toMatchObject({ enable_thinking: false, max_completion_tokens: 131_072 });
    expect(lowered.bodies[1]).not.toHaveProperty("preserve_thinking");
    expect(lowered.done?.content).toContain("ok");
    expect(lowered.error).toBeUndefined();
  });

  test("GLM-5.4/5.3 no Alibaba: desligar é 400, mas clear_thinking e effort low/high/max são aceitos", async () => {
    for (const model of ["glm-5.4", "glm-5.3"]) {
      const r = await runTurn({
        endpoint: "alibaba",
        model,
        reasoning: "high",
        reply: (body) => {
          if (body.enable_thinking === false) {
            return refusal("The value of the enable_thinking parameter is restricted to True.");
          }
          const effort = body.reasoning_effort;
          if (effort !== undefined && !["low", "high", "max"].includes(String(effort))) {
            return refusal("'reasoning_effort' must be one of: 'low', 'high', 'max'");
          }
          return TEXT_OK();
        },
      });
      expect(r.bodies).toHaveLength(1);
      expect(r.bodies[0]).toMatchObject({
        enable_thinking: true,
        clear_thinking: false,
        reasoning_effort: "high",
        max_completion_tokens: 131_072,
      });
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    }
  });
});
