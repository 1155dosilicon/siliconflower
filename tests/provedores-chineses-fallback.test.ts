import { describe, expect, test } from "vitest";
import { serve } from "./helpers/node.js";
import { flat, refusal, sse, stop, text, think, tool } from "./helpers/wire.js";
import { buildMessages } from "../src/providers/anthropic-messages.js";
import { canDisableThinking, reasoningEffortFor, thinkingFieldsFor } from "../src/reasoning.js";
import { streamChat } from "../src/llm.js";
import { applyNetworkSettings } from "../src/network.js";
import type { AppConfig, ChatMessage, McpTool, ReasoningLevel, StreamEvent } from "../src/types.js";

/*
 * Parâmetros recusados pela Alibaba, modelos que só pensam (GLM-5.4/5.3, qwen3.8-2.4t...), o
 * mapeamento de output_config.effort e o limite de saída, no loop de streaming (streamChat), em
 * thinkingFieldsFor e em buildMessages. As recusas usam o nome que a Alibaba dá aos parâmetros
 * (enable_thinking, reasoning_effort), que não é o do pedido.
 *
 * O host da Alibaba é alcançado por HTTP_PROXY apontando para um servidor local: o gateway falso vê
 * o mesmo corpo JSON que o host real veria, e nada sai da máquina.
 */

const ENDPOINTS = {
  alibaba: "http://dashscope.aliyuncs.com/apps/anthropic",
} as const;
type EndpointName = keyof typeof ENDPOINTS;

type Body = Record<string, any>;

const TEXT_OK = () => sse(text("ok"), stop());

/** Resposta que gasta todo o limite de saída só pensando: dispara o retry com `lowered`. */
const ONLY_THINKING = () => sse(think("pensando sem parar..."), stop("max_tokens"));

const toolCallSSE = (reasoning: string) => sse(think(reasoning), tool("read_file", { path: "a.txt" }, "c1"), stop("tool_use"));

const READ_FILE: McpTool = {
  server: "builtin",
  name: "read_file",
  description: "Read",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
};

const THINKING_ON = { thinking: { type: "enabled" } } as const;
const THINKING_OFF = { thinking: { type: "disabled" } } as const;
const effort = (level: string) => ({ output_config: { effort: level } });

/** Campos de raciocínio enviados na primeira requisição (high), iguais em todas as famílias. */
const ENABLED_FIELDS = { ...THINKING_ON, ...effort("high") };

/**
 * Os parâmetros do pedido além do conteúdo e do limite de saída. Comparado com `toEqual`, também
 * acusa um campo que não deveria ter sido enviado.
 */
function paramsOf(body: Body): Body {
  const { model: _model, messages: _messages, stream: _stream, tools: _tools, max_tokens: _limit, ...params } = body;
  return params;
}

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

describe("thinking e effort (builders)", () => {
  test("GLM thinking-only (glm-5.4/5.3/5.3-flash): none e lowered não enviam parâmetro de desligar; high liga", () => {
    for (const { model } of GLM_THINKING_ONLY) {
      expect(canDisableThinking(model)).toBe(false);

      expect(thinkingFieldsFor(model, "none")).toEqual({});
      expect(thinkingFieldsFor(model, "high", { lowered: true })).toEqual({});
      expect(thinkingFieldsFor(model, "high")).toEqual(THINKING_ON);
    }
  });

  test("GLM-4.7 aceita desligar thinking", () => {
    expect(canDisableThinking("glm-4.7")).toBe(true);
    expect(canDisableThinking("Pro/zai-org/GLM-4.7")).toBe(true);

    expect(thinkingFieldsFor("glm-4.7", "none")).toEqual(THINKING_OFF);
    expect(thinkingFieldsFor("glm-4.7", "high", { lowered: true })).toEqual(THINKING_OFF);
    expect(thinkingFieldsFor("glm-4.7", "high")).toEqual(THINKING_ON);
  });

  test("deepseek-r1 é thinking-only: none e lowered não enviam parâmetro de desligar", () => {
    expect(canDisableThinking("deepseek-r1")).toBe(false);
    expect(thinkingFieldsFor("deepseek-r1", "none")).toEqual({});
    expect(thinkingFieldsFor("deepseek-r1", "high")).toEqual(THINKING_ON);
  });

  test("Qwen thinking-only (qwen3.8-2.4t, qwen3.7-max-preview, snapshot 2026-05-17): none e lowered sem desligar; high liga", () => {
    for (const { model } of QWEN_THINKING_ONLY) {
      expect(canDisableThinking(model)).toBe(false);

      expect(thinkingFieldsFor(model, "none")).toEqual({});
      expect(thinkingFieldsFor(model, "high", { lowered: true })).toEqual({});
      expect(thinkingFieldsFor(model, "high")).toEqual(THINKING_ON);
    }
  });

  test("effort no DeepSeek: medium→high, ultra→max", () => {
    // Mesmo mapeamento dos níveis.
    expect(reasoningEffortFor("deepseek-ai/DeepSeek-V4-Pro", "medium")).toBe("high");
    expect(reasoningEffortFor("deepseek-ai/DeepSeek-V4-Pro", "high")).toBe("high");
    expect(reasoningEffortFor("deepseek-ai/DeepSeek-V4-Pro", "ultra")).toBe("max");
  });

  test("effort no GLM: só GLM-5.x (5.1→xhigh)", () => {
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

  test("effort no Qwen: ultra→max; Omni antigo sem effort", () => {
    // Alibaba: low/medium/high/max passam; ultra→max; none não envia.
    expect(reasoningEffortFor("qwen4-max", "low")).toBe("low");
    expect(reasoningEffortFor("qwen4-max", "medium")).toBe("medium");
    expect(reasoningEffortFor("qwen4-max", "high")).toBe("high");
    expect(reasoningEffortFor("qwen4-max", "max")).toBe("max");
    expect(reasoningEffortFor("qwen4-max", "ultra")).toBe("max");
    expect(reasoningEffortFor("qwen4-max", "none")).toBeUndefined();
    // Qwen3.5-Omni não tem deep thinking: não recebe thinking nem effort.
    expect(thinkingFieldsFor("qwen3.5-omni-flash", "high")).toEqual({});
    expect(reasoningEffortFor("qwen3.5-omni-flash", "high")).toBeUndefined();
    expect(reasoningEffortFor("qwen3.5-omni-flash", "ultra")).toBeUndefined();
    // Qwen3-Omni-Flash só liga e desliga o thinking; Qwen3.8-Omni-Flash aceita effort.
    expect(thinkingFieldsFor("qwen3-omni-flash", "high")).toEqual(THINKING_ON);
    expect(reasoningEffortFor("qwen3-omni-flash", "high")).toBeUndefined();
    expect(reasoningEffortFor("qwen3-omni-flash", "ultra")).toBeUndefined();
    expect(thinkingFieldsFor("qwen3.8-omni-flash", "high")).toEqual(THINKING_ON);
    expect(reasoningEffortFor("qwen3.8-omni-flash", "high")).toBe("high");
    expect(reasoningEffortFor("qwen3.8-omni-flash", "ultra")).toBe("max");
  });

  test("buildMessages: echoReasoning=false tira o thinking de todas as famílias (ajuste após recusa do gateway)", () => {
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
      const withEcho = buildMessages(cfg, history);
      expect(withEcho.messages[1]).toEqual({
        role: "assistant",
        content: [
          { type: "thinking", thinking: "pensei", signature: "" },
          { type: "text", text: "olá" },
        ],
      });
      const withoutEcho = buildMessages(cfg, history, { echoReasoning: false });
      expect(withoutEcho.messages[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "olá" }] });
    }
  });
});

/* -------------------------------------------------------------------------- */

interface ThinkingFallbackCase {
  name: string;
  endpoint: EndpointName;
  model: string;
  maxTokens: number;
}

const THINKING_FALLBACK_CASES: ThinkingFallbackCase[] = [
  { name: "DeepSeek no Alibaba", endpoint: "alibaba", model: "deepseek-ai/DeepSeek-V4-Pro", maxTokens: 393_216 },
  // Sem o campo, o qwen4-max volta ao padrão (thinking ligado): o teto segue 262144.
  { name: "Qwen no Alibaba", endpoint: "alibaba", model: "qwen4-max", maxTokens: 262_144 },
  { name: "GLM no Alibaba", endpoint: "alibaba", model: "glm-5.4", maxTokens: 131_072 },
];

describe("fallback de thinking", () => {
  for (const c of THINKING_FALLBACK_CASES) {
    test(`recusa de thinking: ${c.name} repete sem o campo e o turno termina`, async () => {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reply: (body) => (body.thinking !== undefined ? refusal("Unsupported parameter: enable_thinking") : TEXT_OK()),
      });
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies.map((b) => b.model)).toEqual([c.model, c.model]);
      // O fallback nunca tenta desligar o thinking: só remove o campo recusado.
      expect(r.bodies.map(paramsOf)).toEqual([ENABLED_FIELDS, effort("high")]);
      expect(r.bodies.map((b) => b.max_tokens)).toEqual([c.maxTokens, c.maxTokens]);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });
  }
});

/* -------------------------------------------------------------------------- */

describe("thinking forçado no loop (none, lowered e high)", () => {
  for (const { model } of [...GLM_THINKING_ONLY, ...QWEN_THINKING_ONLY]) {
    test(`${model}: reasoning=none não envia parâmetro de desligar e o turno funciona`, async () => {
      const r = await runTurn({ endpoint: "alibaba", model, reasoning: "none", reply: () => TEXT_OK() });
      expect(r.bodies).toHaveLength(1);
      expect(paramsOf(r.bodies[0])).toEqual({});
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
      expect(r.bodies.map(paramsOf)).toEqual([ENABLED_FIELDS, effort("low")]);
      expect(r.events.some((e) => e.type === "retry" && e.message.includes("gastou o limite de saída pensando"))).toBe(true);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });

    test(`${model}: thinking recusado sai do pedido, sem tentar desligar`, async () => {
      const r = await runTurn({
        endpoint: "alibaba",
        model,
        reasoning: "high",
        reply: (body) => (body.thinking !== undefined ? refusal("Unsupported parameter: enable_thinking") : TEXT_OK()),
      });
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies.map(paramsOf)).toEqual([ENABLED_FIELDS, effort("high")]);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });
  }

  test("GLM-4.7 pode desligar thinking (não é thinking-only)", async () => {
    for (const [endpoint, model] of [["alibaba", "glm-4.7"]] as const) {
      // none desliga de verdade; GLM-4.7 não recebe effort.
      const none = await runTurn({ endpoint, model, reasoning: "none", reply: () => TEXT_OK() });
      expect(none.bodies).toHaveLength(1);
      expect(paramsOf(none.bodies[0])).toEqual(THINKING_OFF);
      expect(none.done?.content).toContain("ok");
      expect(none.error).toBeUndefined();

      const high = await runTurn({ endpoint, model, reasoning: "high", reply: () => TEXT_OK() });
      expect(high.bodies).toHaveLength(1);
      expect(paramsOf(high.bodies[0])).toEqual(THINKING_ON);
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
      expect(lowered.bodies.map(paramsOf)).toEqual([THINKING_ON, THINKING_OFF]);
      expect(lowered.events.some((e) => e.type === "retry" && e.message.includes("gastou o limite de saída pensando"))).toBe(true);
      expect(lowered.done?.content).toContain("ok");
      expect(lowered.error).toBeUndefined();
    }
  });
});

/* -------------------------------------------------------------------------- */

describe("fallback de effort", () => {
  const extendedCases = [
    {
      name: "Qwen no Alibaba (ultra vira max)",
      endpoint: "alibaba" as EndpointName,
      model: "qwen4-max",
      reasoning: "ultra" as ReasoningLevel,
      sent: "max",
      message: "'reasoning_effort' must be one of: low, medium, high",
    },
    {
      name: "Qwen thinking-only no Alibaba (max recusado)",
      endpoint: "alibaba" as EndpointName,
      model: "qwen3.8-2.4t",
      reasoning: "max" as ReasoningLevel,
      sent: "max",
      message: "'reasoning_effort' must be one of: low, medium, high",
    },
    {
      name: "GLM no Alibaba (max recusado)",
      endpoint: "alibaba" as EndpointName,
      model: "glm-5.4",
      reasoning: "max" as ReasoningLevel,
      sent: "max",
      message: "reasoning_effort=max is not supported",
    },
    {
      name: "DeepSeek no Alibaba (ultra vira max e é recusado)",
      endpoint: "alibaba" as EndpointName,
      model: "deepseek-ai/DeepSeek-V4-Pro",
      reasoning: "ultra" as ReasoningLevel,
      sent: "max",
      message: "'reasoning_effort' must be one of: low, medium, high",
    },
  ];

  for (const c of extendedCases) {
    test(`effort estendido recusado cai para high: ${c.name}`, async () => {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reasoning: c.reasoning,
        reply: (body) => {
          if (body.output_config !== undefined && !["low", "medium", "high"].includes(String(body.output_config.effort))) {
            return refusal(c.message);
          }
          return TEXT_OK();
        },
      });
      expect(r.bodies).toHaveLength(2);
      // O thinking continua ligado; só o nível de esforço cai para high.
      expect(r.bodies.map(paramsOf)).toEqual([{ ...THINKING_ON, ...effort(c.sent) }, { ...THINKING_ON, ...effort("high") }]);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    });
  }

  test("effort recusado por completo é removido do pedido", async () => {
    const cases = [
      {
        name: "Qwen no Alibaba (high recusado)",
        endpoint: "alibaba" as EndpointName,
        model: "qwen4-max",
        reasoning: "high" as ReasoningLevel,
      },
      {
        name: "DeepSeek no Alibaba (high recusado)",
        endpoint: "alibaba" as EndpointName,
        model: "deepseek-ai/DeepSeek-V4-Pro",
        reasoning: "high" as ReasoningLevel,
      },
      {
        name: "GLM no Alibaba (high recusado)",
        endpoint: "alibaba" as EndpointName,
        model: "glm-5.4",
        reasoning: "high" as ReasoningLevel,
      },
    ];
    for (const c of cases) {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reasoning: c.reasoning,
        reply: (body) => (body.output_config !== undefined ? refusal("Unsupported parameter: reasoning_effort") : TEXT_OK()),
      });
      // O thinking nunca é desligado por causa do effort.
      expect(r.bodies.map(paramsOf)).toEqual([ENABLED_FIELDS, THINKING_ON]);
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
        body.output_config !== undefined
          ? refusal("'reasoning_effort' must be one of: low, medium, high, max")
          : TEXT_OK(),
    });
    expect(r.bodies).toHaveLength(3);
    // ultra → xhigh (mapeado no glm-5.1/Alibaba); xhigh recusado → high; high recusado → sem effort.
    // O thinking continua ligado nas três tentativas.
    expect(r.bodies.map(paramsOf)).toEqual([
      { ...THINKING_ON, ...effort("xhigh") },
      { ...THINKING_ON, ...effort("high") },
      THINKING_ON,
    ]);
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });

  test("endpoints/modelos sem effort não o enviam nem caem no fallback", async () => {
    const cases = [
      {
        name: "GLM-4.7 no Alibaba",
        endpoint: "alibaba" as EndpointName,
        model: "glm-4.7",
        expected: THINKING_ON,
      },
      {
        name: "Qwen3.5-Omni no Alibaba (sem deep thinking)",
        endpoint: "alibaba" as EndpointName,
        model: "qwen3.5-omni-flash",
        expected: {},
      },
      {
        name: "Qwen3-Omni-Flash no Alibaba (só liga e desliga o thinking)",
        endpoint: "alibaba" as EndpointName,
        model: "qwen3-omni-flash",
        expected: THINKING_ON,
      },
    ];
    for (const c of cases) {
      const r = await runTurn({
        endpoint: c.endpoint,
        model: c.model,
        reasoning: "high",
        reply: (body) =>
          body.output_config !== undefined ? refusal("Unsupported parameter: reasoning_effort") : TEXT_OK(),
      });
      expect(r.bodies).toHaveLength(1);
      expect(paramsOf(r.bodies[0])).toEqual(c.expected);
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
    refused: (body: Body) => boolean;
    refusalMessage: string;
    first: Record<string, unknown>;
    /** Parâmetros da repetição e do passo seguinte. */
    after: Record<string, unknown>;
  }

  const cases: MemoryCase[] = [
    {
      name: "Qwen no Alibaba (thinking recusado no passo 1)",
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "high",
      refused: (body) => body.thinking !== undefined,
      refusalMessage: "Unsupported parameter: enable_thinking",
      first: ENABLED_FIELDS,
      after: effort("high"),
    },
    {
      name: "Qwen no Alibaba (effort recusado por completo no passo 1)",
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "high",
      refused: (body) => body.output_config !== undefined,
      refusalMessage: "Unsupported parameter: reasoning_effort",
      first: ENABLED_FIELDS,
      after: THINKING_ON,
    },
    {
      name: "Qwen no Alibaba (effort max recusado no passo 1)",
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "ultra",
      refused: (body) => body.output_config?.effort === "max" || body.output_config?.effort === "ultra",
      refusalMessage: "'reasoning_effort' must be one of: low, medium, high",
      first: { ...THINKING_ON, ...effort("max") },
      after: ENABLED_FIELDS,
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
          if (c.refused(body)) return refusal(c.refusalMessage);
          accepted++;
          return accepted === 1 ? toolCallSSE("pensei na chamada") : sse(text("fim"), stop());
        },
      });
      // 1 recusada + 1 com tool call + 1 final: o passo 2 não tentou o parâmetro de novo.
      expect(r.bodies).toHaveLength(3);
      expect(r.bodies.map(paramsOf)).toEqual([c.first, c.after, c.after]);
      // O segundo passo reenvia o histórico completo (assistant com thinking + chamada, e o resultado).
      expect(flat(r.bodies[2])).toEqual([
        { role: "user", content: "oi" },
        { role: "assistant", content: "", thinking: "pensei na chamada", calls: [{ id: "c1", name: "read_file", args: { path: "a.txt" } }] },
        { role: "tool", callId: "c1", content: "conteudo" },
      ]);
      expect(r.toolCalls).toHaveLength(1);
      expect(r.toolCalls[0]).toEqual({ name: "read_file", args: { path: "a.txt" } });
      expect(r.done?.content).toContain("fim");
      expect(r.error).toBeUndefined();
    });
  }
});

/* -------------------------------------------------------------------------- */

describe("combinação de recusas no mesmo pedido", () => {
  const MAX_REFUSED = "'reasoning_effort' must be one of: low, medium, high";

  test("thinking e depois effort max: repete e termina com sucesso", async () => {
    const r = await runTurn({
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "ultra",
      reply: (body) => {
        if (body.thinking !== undefined) return refusal("Unsupported parameter: enable_thinking");
        if (body.output_config?.effort === "max") return refusal(MAX_REFUSED);
        return TEXT_OK();
      },
    });
    expect(r.bodies.map(paramsOf)).toEqual([{ ...THINKING_ON, ...effort("max") }, effort("max"), effort("high")]);
    expect(r.bodies.map((b) => b.max_tokens)).toEqual([262_144, 262_144, 262_144]);
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });

  test("effort max, thinking e depois effort high: repete e termina com sucesso", async () => {
    const r = await runTurn({
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "ultra",
      reply: (body) => {
        if (body.output_config?.effort === "max") return refusal(MAX_REFUSED);
        if (body.thinking !== undefined) return refusal("Unsupported parameter: enable_thinking");
        if (body.output_config !== undefined) return refusal("Unsupported parameter: reasoning_effort");
        return TEXT_OK();
      },
    });
    expect(r.bodies.map(paramsOf)).toEqual([{ ...THINKING_ON, ...effort("max") }, ENABLED_FIELDS, effort("high"), {}]);
    expect(r.bodies.map((b) => b.max_tokens)).toEqual([262_144, 262_144, 262_144, 262_144]);
    expect(r.done?.content).toContain("ok");
    expect(r.error).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */

describe("achados da API real do Alibaba Model Studio (2026-12)", () => {
  test("qwen3.7/qwen3.6: effort max/ultra vira xhigh (o endpoint recusa max/ultra)", async () => {
    for (const model of ["qwen3.7-max", "qwen3.7-plus", "qwen3.6-flash"]) {
      for (const reasoning of ["max", "ultra"] as const) {
        const r = await runTurn({
          endpoint: "alibaba",
          model,
          reasoning,
          reply: (body) => {
            // Enum real desses modelos: termina em xhigh; max/ultra retornam 400.
            const ok = ["none", "minimal", "low", "medium", "high", "xhigh"].includes(String(body.output_config?.effort));
            return ok ? TEXT_OK() : refusal("'reasoning_effort' must be one of: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'");
          },
        });
        expect(r.bodies).toHaveLength(1);
        expect(r.bodies[0].output_config).toEqual({ effort: "xhigh" });
        expect(r.done?.content).toContain("ok");
        expect(r.error).toBeUndefined();
      }
    }
    // qwen3.8-max e qwen4-max aceitam max literalmente.
    for (const model of ["qwen3.8-max", "qwen4-max"]) {
      const r = await runTurn({ endpoint: "alibaba", model, reasoning: "max", reply: () => TEXT_OK() });
      expect(r.bodies).toHaveLength(1);
      expect(r.bodies[0].output_config).toEqual({ effort: "max" });
      expect(r.error).toBeUndefined();
    }
  });

  test("qwen4-max: teto 262144 com thinking ligado e 131072 quando o thinking é desligado (inclusive no retry lowered)", async () => {
    const on = await runTurn({ endpoint: "alibaba", model: "qwen4-max", reasoning: "high", reply: () => TEXT_OK() });
    expect(on.bodies).toHaveLength(1);
    expect(paramsOf(on.bodies[0])).toEqual(ENABLED_FIELDS);
    expect(on.bodies[0].max_tokens).toBe(262_144);

    const off = await runTurn({ endpoint: "alibaba", model: "qwen4-max", reasoning: "none", reply: () => TEXT_OK() });
    expect(off.bodies).toHaveLength(1);
    expect(paramsOf(off.bodies[0])).toEqual(THINKING_OFF);
    expect(off.bodies[0].max_tokens).toBe(131_072);

    // Limite gasto só pensando: o retry com menos raciocínio desliga o thinking; o teto do
    // pedido precisa cair para o limite sem thinking (131072), e não 262144.
    const lowered = await runTurn({
      endpoint: "alibaba",
      model: "qwen4-max",
      reasoning: "high",
      reply: (_body, index) => (index === 0 ? ONLY_THINKING() : TEXT_OK()),
    });
    expect(lowered.bodies).toHaveLength(2);
    expect(lowered.bodies.map(paramsOf)).toEqual([ENABLED_FIELDS, THINKING_OFF]);
    expect(lowered.bodies.map((b) => b.max_tokens)).toEqual([262_144, 131_072]);
    expect(lowered.done?.content).toContain("ok");
    expect(lowered.error).toBeUndefined();
  });

  test("GLM-5.4/5.3 no Alibaba: desligar é 400, mas effort low/high/max é aceito", async () => {
    for (const model of ["glm-5.4", "glm-5.3"]) {
      const r = await runTurn({
        endpoint: "alibaba",
        model,
        reasoning: "high",
        reply: (body) => {
          if (body.thinking?.type === "disabled") {
            return refusal("The value of the enable_thinking parameter is restricted to True.");
          }
          const level = body.output_config?.effort;
          if (level !== undefined && !["low", "high", "max"].includes(String(level))) {
            return refusal("'reasoning_effort' must be one of: 'low', 'high', 'max'");
          }
          return TEXT_OK();
        },
      });
      expect(r.bodies).toHaveLength(1);
      expect(paramsOf(r.bodies[0])).toEqual(ENABLED_FIELDS);
      expect(r.bodies[0].max_tokens).toBe(131_072);
      expect(r.done?.content).toContain("ok");
      expect(r.error).toBeUndefined();
    }
  });
});
