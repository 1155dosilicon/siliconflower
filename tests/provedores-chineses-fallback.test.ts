import { describe, expect, test } from "vitest";
import { serve } from "./helpers/node.js";
import { buildOpenAIMessages } from "../src/providers/openai-chat.js";
import { canDisableThinking, reasoningEffortFor, thinkingFieldsFor } from "../src/reasoning.js";
import { streamChat } from "../src/llm.js";
import { applyNetworkSettings } from "../src/network.js";
import type { AppConfig, ChatMessage, McpTool, ReasoningLevel, StreamEvent } from "../src/types.js";

/*
 * Parâmetros recusados pela Alibaba, modelos que só pensam (GLM-5.4/5.3, qwen3.8-2.4t...), o
 * mapeamento de reasoning_effort e o limite de saída, no loop de streaming (streamChat), em
 * thinkingFieldsFor e em buildOpenAIMessages.
 *
 * O host da Alibaba é alcançado por HTTP_PROXY apontando para um servidor local: o gateway falso vê
 * o mesmo corpo JSON que o host real veria, e nada sai da máquina.
 */

const ENDPOINTS = {
  alibaba: "http://dashscope.aliyuncs.com/compatible-mode/v1",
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
  deepseekGateway: { enable_thinking: true, reasoning_effort: "high" },
  qwenAlibaba: { enable_thinking: true, preserve_thinking: true, reasoning_effort: "high" },
  glmAlibaba: { enable_thinking: true, clear_thinking: false, reasoning_effort: "high" },
} as const;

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
  const server = await serve({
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
  applyNetworkSettings();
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
    applyNetworkSettings();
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
  { model: "glm-5.4" },
  { model: "glm-5.3" },
  { model: "glm-5.3-flash" },
] as const;

const QWEN_THINKING_ONLY = [
  { model: "qwen3.8-2.4t" },
  { model: "qwen3.7-max-preview" },
  { model: "qwen3.7-max-2026-05-17" },
] as const;

describe("thinking e preservação (builders)", () => {
  test("GLM thinking-only (glm-5.4/5.3/5.3-flash): none e lowered não enviam parâmetro de desligar; high liga com clear_thinking quando aplicável", () => {
    for (const { model } of GLM_THINKING_ONLY) {
      expect(canDisableThinking(model)).toBe(false);

      // Alibaba Model Studio: `enable_thinking` + `clear_thinking: false` (só GLM-5.x leva clear).
      expect(thinkingFieldsFor(model, "none")).toEqual({});
      expect(thinkingFieldsFor(model, "high", { lowered: true })).toEqual({});
      expect(thinkingFieldsFor(model, "high")).toEqual(
        { enable_thinking: true, clear_thinking: false }
      );
    }
  });

  test("GLM-4.7 aceita desligar thinking", () => {
    expect(canDisableThinking("glm-4.7")).toBe(true);
    expect(canDisableThinking("Pro/zai-org/GLM-4.7")).toBe(true);

    // Alibaba: enable_thinking false/true; glm-4.7 não leva clear_thinking (só GLM-5.x).
    expect(thinkingFieldsFor("glm-4.7", "none")).toEqual({ enable_thinking: false });
    expect(thinkingFieldsFor("glm-4.7", "high", { lowered: true })).toEqual({
      enable_thinking: false,
    });
    expect(thinkingFieldsFor("glm-4.7", "high")).toEqual({ enable_thinking: true });
  });

  test("deepseek-r1 é thinking-only: none e lowered não enviam parâmetro de desligar", () => {
    expect(canDisableThinking("deepseek-r1")).toBe(false);
    expect(thinkingFieldsFor("deepseek-r1", "none")).toEqual({});
    expect(thinkingFieldsFor("deepseek-r1", "high")).toEqual({ enable_thinking: true });
  });

  test("Qwen thinking-only (qwen3.8-2.4t, qwen3.7-max-preview, snapshot 2026-05-17): none e lowered sem desligar; high mantém preserve_thinking onde aplicável", () => {
    for (const { model } of QWEN_THINKING_ONLY) {
      expect(canDisableThinking(model)).toBe(false);

      // Alibaba: enable_thinking + preserve_thinking.
      expect(thinkingFieldsFor(model, "none")).toEqual({});
      expect(thinkingFieldsFor(model, "high", { lowered: true })).toEqual({});
      expect(thinkingFieldsFor(model, "high")).toEqual({
        enable_thinking: true,
        preserve_thinking: true,
      });
    }
  });

  test("reasoning_effort no DeepSeek: medium→high, ultra→max", () => {
    // Mesmo mapeamento dos níveis.
    expect(reasoningEffortFor("deepseek-ai/DeepSeek-V4-Pro", "medium")).toBe("high");
    expect(reasoningEffortFor("deepseek-ai/DeepSeek-V4-Pro", "high")).toBe("high");
    expect(reasoningEffortFor("deepseek-ai/DeepSeek-V4-Pro", "ultra")).toBe("max");
  });

  test("reasoning_effort no GLM: só GLM-5.x (5.1→xhigh)", () => {
    // Alibaba: GLM-5.x recebem; glm-5.1 mapeia max/ultra→xhigh e medium→high; GLM-4.7 não.
    expect(reasoningEffortFor("glm-5.4", "ultra")).toBe("max");
    expect(reasoningEffortFor("glm-5.4", "medium")).toBe("high");
    expect(reasoningEffortFor("glm-5.1", "max")).toBe("xhigh");
    expect(reasoningEffortFor("glm-5.1", "ultra")).toBe("xhigh");
    expect(reasoningEffortFor("glm-5.1", "medium")).toBe("high");
    expect(reasoningEffortFor("glm-5.1", "high")).toBe("high");
    expect(reasoningEffortFor("glm-5.1", "low")).toBe("low");
    expect(reasoningEffortFor("glm-4.7", "high")).toBeUndefined();
  });

  test("reasoning_effort no Qwen: ultra→max; Omni antigo sem effort", () => {
    // Alibaba: low/medium/high/max passam; ultra→max; none não envia.
    expect(reasoningEffortFor("qwen4-max", "low")).toBe("low");
    expect(reasoningEffortFor("qwen4-max", "medium")).toBe("medium");
    expect(reasoningEffortFor("qwen4-max", "high")).toBe("high");
    expect(reasoningEffortFor("qwen4-max", "max")).toBe("max");
    expect(reasoningEffortFor("qwen4-max", "ultra")).toBe("max");
    expect(reasoningEffortFor("qwen4-max", "none")).toBeUndefined();
    // Qwen3.5-Omni não tem deep thinking: não recebe thinking nem reasoning_effort.
    expect(thinkingFieldsFor("qwen3.5-omni-flash", "high")).toEqual({});
    expect(reasoningEffortFor("qwen3.5-omni-flash", "high")).toBeUndefined();
    expect(reasoningEffortFor("qwen3.5-omni-flash", "ultra")).toBeUndefined();
    // Qwen3-Omni-Flash usa só enable_thinking; Qwen3.8-Omni-Flash aceita effort.
    expect(thinkingFieldsFor("qwen3-omni-flash", "high")).toEqual({ enable_thinking: true });
    expect(reasoningEffortFor("qwen3-omni-flash", "high")).toBeUndefined();
    expect(reasoningEffortFor("qwen3-omni-flash", "ultra")).toBeUndefined();
    expect(thinkingFieldsFor("qwen3.8-omni-flash", "high")).toEqual({
      enable_thinking: true,
      preserve_thinking: true,
    });
    expect(reasoningEffortFor("qwen3.8-omni-flash", "high")).toBe("high");
    expect(reasoningEffortFor("qwen3.8-omni-flash", "ultra")).toBe("max");
  });

  test("buildOpenAIMessages: echoReasoning=false tira reasoning_content de todas as famílias (ajuste após recusa do gateway)", () => {
    const history: ChatMessage[] = [
      { role: "user", content: "oi" },
      { role: "assistant", content: "olá", reasoning: "pensei" },
    ];
    const cases = [
      { endpoint: "alibaba", model: "qwen4-max" },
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
  /** Campos que já não podem aparecer nem na primeira requisição (ex.: reasoning_effort no Omni). */
  firstAbsent?: string[];
}

const THINKING_FALLBACK_CASES: ThinkingFallbackCase[] = [
  {
    name: "DeepSeek no Alibaba (enable_thinking)",
    endpoint: "alibaba",
    model: "deepseek-ai/DeepSeek-V4-Pro",
    field: "enable_thinking",
    first: { ...ENABLED_FIELDS.deepseekGateway, max_completion_tokens: 393_216 },
    after: { reasoning_effort: "high", max_completion_tokens: 393_216 },
    firstAbsent: ["max_tokens"],
    absent: ["enable_thinking", "thinking", "preserve_thinking", "clear_thinking"],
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
    name: "GLM no Alibaba (enable_thinking + clear_thinking)",
    endpoint: "alibaba",
    model: "glm-5.4",
    field: "enable_thinking",
    first: { ...ENABLED_FIELDS.glmAlibaba, max_completion_tokens: 131_072 },
    after: { reasoning_effort: "high", max_completion_tokens: 131_072 },
    firstAbsent: ["max_tokens"],
    absent: ["enable_thinking", "clear_thinking", "thinking", "preserve_thinking"],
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
      expect(r.bodies.every((b) => b.enable_thinking !== false)).toBe(true);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });
  }
});

/* -------------------------------------------------------------------------- */

describe("thinking forçado no loop (none, lowered e high)", () => {
  const FORCED = [
    ...GLM_THINKING_ONLY.map(({ model }) => ({ model, enabled: ENABLED_FIELDS.glmAlibaba })),
    ...QWEN_THINKING_ONLY.map(({ model }) => ({ model, enabled: ENABLED_FIELDS.qwenAlibaba })),
  ];
  const THINKING_FIELDS = ["enable_thinking", "preserve_thinking", "clear_thinking"];

  for (const { model, enabled } of FORCED) {
    test(`${model}: reasoning=none não envia parâmetro de desligar e o turno funciona`, async () => {
      const r = await runTurn({ endpoint: "alibaba", model, reasoning: "none", reply: () => TEXT_OK() });
      expect(r.bodies).toHaveLength(1);
      for (const field of [...THINKING_FIELDS, "reasoning_effort"]) expect(r.bodies[0]).not.toHaveProperty(field);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });

    test(`${model}: limite gasto pensando repete com effort low, sem tentar desligar`, async () => {
      const r = await runTurn({
        endpoint: "alibaba",
        model,
        reasoning: "high",
        reply: (_body, index) => (index === 0 ? ONLY_THINKING() : TEXT_OK()),
      });
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies[0]).toMatchObject(enabled);
      for (const field of THINKING_FIELDS) expect(r.bodies[1]).not.toHaveProperty(field);
      expect(r.bodies[1].reasoning_effort).toBe("low");
      expect(r.events.some((e) => e.type === "retry" && e.message.includes("gastou o limite de saída pensando"))).toBe(true);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });

    test(`${model}: enable_thinking recusado sai do pedido, sem tentar desligar`, async () => {
      const r = await runTurn({
        endpoint: "alibaba",
        model,
        reasoning: "high",
        reply: (body) => (body.enable_thinking !== undefined ? refusal("Unsupported parameter: enable_thinking") : TEXT_OK()),
      });
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies[0]).toMatchObject(enabled);
      for (const field of THINKING_FIELDS) expect(r.bodies[1]).not.toHaveProperty(field);
      expect(r.bodies[1].reasoning_effort).toBe("high");
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });
  }

  test("GLM-4.7 pode desligar thinking (não é thinking-only)", async () => {
    for (const [endpoint, model] of [["alibaba", "glm-4.7"]] as const) {
      const disabled = { enable_thinking: false };
      const enabled = { enable_thinking: true };

      // none desliga de verdade; GLM-4.7 não recebe reasoning_effort.
      const none = await runTurn({ endpoint, model, reasoning: "none", reply: () => TEXT_OK() });
      expect(none.bodies).toHaveLength(1);
      expect(none.bodies[0]).toMatchObject(disabled);
      expect(none.bodies[0]).not.toHaveProperty("reasoning_effort");
      expect(none.done?.content).toContain("ok");
      expect(none.error).toBeUndefined();

      const high = await runTurn({ endpoint, model, reasoning: "high", reply: () => TEXT_OK() });
      expect(high.bodies).toHaveLength(1);
      expect(high.bodies[0]).toMatchObject(enabled);
      expect(high.bodies[0]).not.toHaveProperty("reasoning_effort");
      expect(high.bodies[0]).not.toHaveProperty("clear_thinking");
      expect(high.bodies[0]).not.toHaveProperty("preserve_thinking");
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
      expect(r.bodies[1].enable_thinking).toBe(true);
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
      name: "GLM no Alibaba (max recusado)",
      endpoint: "alibaba" as EndpointName,
      model: "glm-5.4",
      reasoning: "max" as ReasoningLevel,
      sent: "max",
      thinking: ENABLED_FIELDS.glmAlibaba,
      message: "reasoning_effort=max is not supported",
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
        name: "DeepSeek no Alibaba (high recusado)",
        endpoint: "alibaba" as EndpointName,
        model: "deepseek-ai/DeepSeek-V4-Pro",
        reasoning: "high" as ReasoningLevel,
        efforts: ["high", undefined],
        thinking: { enable_thinking: true },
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

  test("endpoints/modelos sem reasoning_effort não o enviam nem caem no fallback", async () => {
    const cases = [
      {
        name: "GLM-4.7 no Alibaba",
        endpoint: "alibaba" as EndpointName,
        model: "glm-4.7",
        expected: { enable_thinking: true },
        absent: ["reasoning_effort", "clear_thinking", "preserve_thinking"],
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

  test("preserve_thinking, enable_thinking e reasoning_effort max: repete e termina com sucesso", async () => {
    const r = await runTurn({
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "ultra",
      reply: (body) => {
        if (body.preserve_thinking !== undefined) return refusal("Unsupported parameter: preserve_thinking");
        if (body.enable_thinking !== undefined) return refusal("Unsupported parameter: enable_thinking");
        if (body.reasoning_effort === "max") return refusal("'reasoning_effort' must be one of: low, medium, high");
        return TEXT_OK();
      },
    });
    expect(r.bodies).toHaveLength(4);
    expect(r.bodies.map((b) => b.preserve_thinking)).toEqual([true, undefined, undefined, undefined]);
    expect(r.bodies.map((b) => b.enable_thinking)).toEqual([true, true, undefined, undefined]);
    expect(r.bodies.map((b) => b.reasoning_effort)).toEqual(["max", "max", "max", "high"]);
    expect(r.bodies.every((b) => b.max_completion_tokens === 262_144 && !("max_tokens" in b))).toBe(true);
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
