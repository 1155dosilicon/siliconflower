import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compressHistory, estimateMessagesTokens } from "../src/context.js";
import { streamChat } from "../src/llm.js";
import { keepsAssistantReasoning, keepsToolCallReasoning } from "../src/reasoning.js";
import { AgentSession } from "../src/session.js";
import { ConversationStore, type ConversationBody } from "../src/services/conversations.js";
import type { AppConfig, ChatMessage, McpTool, StreamEvent } from "../src/types.js";

/*
 * O que estes testes protegem:
 * - o histórico inteiro (system, tools, mensagens, reasoning_content integral) é reenviado a
 *   cada passo do loop, para o cache de prefixo do provedor continuar acertando;
 * - compressão determinística e semântica nunca encurtam o raciocínio preservado: DeepSeek,
 *   Qwen, GLM e MiMo mantêm o reasoning_content de todo assistant;
 * - conversa salva (inclusive já compactada) retomada em outra sessão reenvia o reasoning
 *   integral do histórico retomado e mantém o prefixo estável.
 */

/* ---------------------------------- apoio ---------------------------------- */

const dirs: string[] = [];
function tempDir(prefix = "sf-loop-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface ModelCase {
  family: "deepseek" | "qwen" | "glm" | "mimo";
  model: string;
  /** Contrato de keepsAssistantReasoning: as quatro famílias preservam todo assistant (MiMo incluso). */
  keepsAllReasoning: boolean;
}

const CASES: ModelCase[] = [
  { family: "deepseek", model: "deepseek-v4.1-flash", keepsAllReasoning: true },
  { family: "qwen", model: "qwen4-max", keepsAllReasoning: true },
  { family: "glm", model: "glm-5.4", keepsAllReasoning: true },
  { family: "mimo", model: "mimo-v2.6-pro", keepsAllReasoning: true },
];

function appConfig(baseURL: string, model: string, extra: Partial<AppConfig> = {}): AppConfig {
  return {
    baseURL,
    apiKey: "chave-de-teste",
    model,
    reasoning: "high",
    system: "sistema fixo do teste",
    mcpServers: {},
    ...extra,
  };
}

type WireToolCall = { id: string; type: string; function: { name: string; arguments: string } };
type WireMessage = {
  role: string;
  content?: unknown;
  reasoning_content?: string;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
};
type WireBody = {
  model?: string;
  stream?: boolean;
  messages: WireMessage[];
  tools?: unknown[];
  [key: string]: unknown;
};

/** SSE no formato Chat Completions: chunks de raciocínio, tool call ou texto + finish_reason. */
function sse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

const chunk = (delta: unknown, finish_reason: string | null = null) => ({
  id: "chatcmpl-teste",
  object: "chat.completion.chunk",
  model: "modelo-falso",
  choices: [{ index: 0, delta, finish_reason }],
});

function toolCallResponse(reasoning: string | undefined, id: string, filePath: string): Response {
  return sse([
    ...(reasoning !== undefined ? [chunk({ reasoning_content: reasoning })] : []),
    chunk({
      tool_calls: [
        {
          index: 0,
          id,
          type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path: filePath }) },
        },
      ],
    }),
    chunk({}, "tool_calls"),
  ]);
}

function textResponse(reasoning: string | undefined, text: string): Response {
  return sse([
    ...(reasoning !== undefined ? [chunk({ reasoning_content: reasoning })] : []),
    chunk({ content: text }),
    chunk({}, "stop"),
  ]);
}

interface FakeProvider {
  baseURL: string;
  bodies: WireBody[];
  stop(): void;
}

/** Servidor falso em 127.0.0.1:0: guarda o corpo JSON de toda requisição recebida. */
function startFakeProvider(respond: (body: WireBody, index: number) => Response | Promise<Response>): FakeProvider {
  const bodies: WireBody[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as WireBody;
      bodies.push(body);
      return respond(body, bodies.length - 1);
    },
  });
  return {
    baseURL: `http://127.0.0.1:${server.port}/v1`,
    bodies,
    stop: () => server.stop(true),
  };
}

async function collect(gen: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of gen) events.push(event);
  return events;
}

const TOOLS: McpTool[] = [
  {
    server: "builtin",
    name: "read_file",
    description: "Lê um arquivo de texto.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
];

/**
 * Valida o protocolo OpenAI no histórico da API: nenhum `tool` sem o assistant(tool_calls)
 * que o originou (nem no começo), e todo assistant com tool_calls seguido dos resultados
 * correspondentes, na ordem. É a garantia que o descarte de turnos precisa manter.
 */
function expectCompleteWire(messages: WireMessage[]): void {
  let pending: string[] = [];
  messages.forEach((message, index) => {
    if (pending.length) {
      expect(message.role).toBe("tool");
      expect(pending).toContain(message.tool_call_id!);
      pending = pending.filter((id) => id !== message.tool_call_id!);
      return;
    }
    if (message.role === "tool") throw new Error(`tool órfão em messages[${index}]`);
    if (message.role === "assistant" && message.tool_calls?.length) {
      pending = message.tool_calls.map((call) => call.id);
    }
  });
  expect(pending).toEqual([]);
}

function expectCompleteChatHistory(messages: ChatMessage[]): void {
  let pending: string[] = [];
  messages.forEach((message, index) => {
    if (pending.length) {
      expect(message.role).toBe("tool");
      expect(pending).toContain(message.toolCallId!);
      pending = pending.filter((id) => id !== message.toolCallId!);
      return;
    }
    if (message.role === "tool") throw new Error(`tool órfão no histórico em [${index}]`);
    if (message.role === "assistant" && message.toolCalls?.length) {
      pending = message.toolCalls.map((call) => call.id);
    }
  });
  expect(pending).toEqual([]);
}

function readSavedConversation(dir: string, id: string): { raw: string; header: Record<string, unknown>; body: ConversationBody } {
  const raw = readFileSync(join(dir, `${id}.jsonl`), "utf8");
  const end = raw.indexOf("\n");
  expect(end).toBeGreaterThan(0);
  return {
    raw,
    header: JSON.parse(raw.slice(0, end)) as Record<string, unknown>,
    body: JSON.parse(raw.slice(end + 1)) as ConversationBody,
  };
}

/* --------------------- 1. loop de ferramentas com 3+ passos --------------------- */

describe("loop de ferramentas com 3+ passos", () => {
  for (const testCase of CASES) {
    test(`${testCase.family}: 3 chamadas + resposta final reenviam o prefixo completo e o reasoning_content integral`, async () => {
      // O contrato é o das funções de reasoning.ts, não uma suposição do teste.
      expect(keepsToolCallReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(true);
      expect(keepsAssistantReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(testCase.keepsAllReasoning);

      const steps = [
        { reasoning: `RACIOCINIO-LOOP-C1-${testCase.family}: ` + "a".repeat(200), id: "call-c1", path: "c1.txt" },
        { reasoning: `RACIOCINIO-LOOP-C2-${testCase.family}: ` + "b".repeat(200), id: "call-c2", path: "c2.txt" },
        { reasoning: `RACIOCINIO-LOOP-C3-${testCase.family}: ` + "c".repeat(200), id: "call-c3", path: "c3.txt" },
      ] as const;
      const finalReasoning = `RACIOCINIO-LOOP-FINAL-${testCase.family}: ` + "d".repeat(200);
      const finalText = "fim do loop";

      const provider = startFakeProvider((_body, index) => {
        const step = steps[index];
        return step
          ? toolCallResponse(step.reasoning, step.id, step.path)
          : textResponse(finalReasoning, finalText);
      });
      try {
        const executed: { name: string; args: Record<string, unknown> }[] = [];
        const events = await collect(
          streamChat({
            config: appConfig(provider.baseURL, testCase.model),
            messages: [{ role: "user", content: "leia c1, c2 e c3" }],
            tools: TOOLS,
            reasoning: "high",
            executeTool: async (name, args) => {
              executed.push({ name, args });
              return { result: `conteudo de ${String(args.path)}`, isError: false };
            },
          })
        );

        expect(provider.bodies.length).toBe(4);
        expect(executed).toEqual(steps.map((step) => ({ name: "read_file", args: { path: step.path } })));

        const bodies = provider.bodies;
        for (const body of bodies) {
          expect(body.model).toBe(testCase.model);
          expect(body.stream).toBe(true);
          // O mesmo system e as mesmas ferramentas em todo passo: o prefixo que o cache vê.
          expect(body.messages[0]).toEqual({ role: "system", content: "sistema fixo do teste" });
          expect(body.tools).toEqual(bodies[0]!.tools);
          expect(JSON.stringify(body.tools)).toContain('"name":"read_file"');
          // Parâmetro de pensamento/effort de cada família, mantido em todos os passos.
          if (testCase.family === "qwen") {
            expect(body.enable_thinking).toBe(true);
            expect(body.thinking).toBeUndefined();
          } else {
            expect(body.thinking).toEqual({ type: "enabled" });
            expect(body.enable_thinking).toBeUndefined();
          }
          if (testCase.family === "mimo") expect(body.reasoning_effort).toBeUndefined();
          else expect(body.reasoning_effort).toBe("high");
          // Nome do parâmetro de limite de saída: MiMo só documenta max_completion_tokens; as
          // demais famílias usam max_tokens. O mesmo nome e valor em todos os passos.
          const tokenParam = testCase.family === "mimo" ? "max_completion_tokens" : "max_tokens";
          const otherTokenParam = testCase.family === "mimo" ? "max_tokens" : "max_completion_tokens";
          expect(body[tokenParam]).toBeGreaterThan(0);
          expect(body[tokenParam]).toBe(bodies[0]![tokenParam]);
          expect(body[otherTokenParam]).toBeUndefined();
        }

        // Prefixo exato: cada requisição é a anterior + assistant(tool_call) + resultado tool.
        for (let n = 1; n < bodies.length; n++) {
          const previous = bodies[n - 1]!;
          const current = bodies[n]!;
          expect(current.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
          expect(current.messages.length).toBe(previous.messages.length + 2);
          expect(current.tools).toEqual(bodies[0]!.tools);
          expect(current.messages[0]).toEqual(bodies[0]!.messages[0]);

          const step = steps[n - 1]!;
          const assistant = current.messages[previous.messages.length]!;
          const result = current.messages[previous.messages.length + 1]!;
          // O raciocínio do passo anterior volta integral, inclusive nas mensagens de tool call.
          expect(assistant).toEqual({
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: step.id,
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: step.path }) },
              },
            ],
            reasoning_content: step.reasoning,
          });
          expect(result).toEqual({
            role: "tool",
            content: `conteudo de ${step.path}`,
            tool_call_id: step.id,
          });
          expectCompleteWire(current.messages);
        }

        // A última requisição antes da resposta final contém os 3 passos, na ordem.
        const lastRequest = bodies[3]!;
        expect(lastRequest.messages.map((m) => m.role)).toEqual([
          "system",
          "user",
          "assistant",
          "tool",
          "assistant",
          "tool",
          "assistant",
          "tool",
        ]);
        expect(lastRequest.messages.filter((m) => m.role === "assistant").map((m) => m.reasoning_content)).toEqual(
          steps.map((step) => step.reasoning)
        );

        // O done e os eventos carregam o raciocínio de cada passo e o texto final.
        const done = events.find((event) => event.type === "done") as Extract<StreamEvent, { type: "done" }>;
        expect(done.content).toBe(finalText);
        expect(done.reasoning).toBe([...steps.map((step) => step.reasoning), finalReasoning].join("\n\n"));
        const thinkingEvents = events.filter((event) => event.type === "thinking") as Extract<StreamEvent, { type: "thinking" }>[];
        expect(thinkingEvents.map((event) => event.text).join("")).toBe(done.reasoning);

        const stepEvents = events.filter((event) => event.type === "step") as Extract<StreamEvent, { type: "step" }>[];
        expect(stepEvents.length).toBe(3);
        expect(
          stepEvents.map((event) => (event.messages.find((m) => m.role === "assistant") as ChatMessage).reasoning)
        ).toEqual(steps.map((step) => step.reasoning));

        const doneAssistants = (done.messages ?? []).filter((m) => m.role === "assistant");
        expect(doneAssistants.length).toBe(4);
        expect(doneAssistants.slice(0, 3).map((m) => m.reasoning)).toEqual(steps.map((step) => step.reasoning));
        // As quatro famílias preservam também o reasoning do assistant final sem tool call.
        expect(doneAssistants[3]!.reasoning).toBe(finalReasoning);
      } finally {
        provider.stop();
      }
    });
  }

  for (const testCase of CASES) {
    test(`${testCase.family}: assistant sem reasoning no histórico ou com tool call sem reasoning não quebra o protocolo`, async () => {
      const provider = startFakeProvider((_body, index) => {
        if (index === 0) return toolCallResponse(undefined, "call-sem-raciocinio", "sem.txt");
        return textResponse("RACIOCINIO-DEPOIS-DA-FERRAMENTA: " + "z".repeat(120), "fim");
      });
      try {
        const events = await collect(
          streamChat({
            config: appConfig(provider.baseURL, testCase.model),
            messages: [
              { role: "user", content: "pedido antigo" },
              // Histórico antigo/sem reasoning: o protocolo não pode quebrar por ausência do campo.
              { role: "assistant", content: "resposta antiga sem raciocinio" },
              { role: "user", content: "agora use a ferramenta" },
            ],
            tools: TOOLS,
            reasoning: "high",
            executeTool: async () => ({ result: "resultado qualquer", isError: false }),
          })
        );

        expect(provider.bodies.length).toBe(2);
        const [first, second] = provider.bodies as [WireBody, WireBody];
        expectCompleteWire(first.messages);
        expectCompleteWire(second.messages);

        // Prefixo estável: a segunda requisição é a primeira + assistant(tool_call) + tool.
        expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
        expect(second.messages.length).toBe(first.messages.length + 2);

        const oldAssistant = first.messages.find((m) => m.role === "assistant")!;
        expect(oldAssistant.content).toBe("resposta antiga sem raciocinio");
        if (testCase.family === "deepseek") {
          // DeepSeek exige o campo em todo assistant, mesmo sem raciocínio: vai vazio, não ausente.
          expect(oldAssistant.reasoning_content).toBe("");
        } else {
          expect("reasoning_content" in oldAssistant).toBe(false);
        }

        // O passo de tool call não trouxe reasoning; a mensagem ainda vai completa com o campo
        // vazio (as quatro famílias exigem reasoning_content no assistant que precede o tool).
        const toolCallAssistant = second.messages[first.messages.length]!;
        expect(toolCallAssistant.role).toBe("assistant");
        expect(toolCallAssistant.tool_calls?.[0]?.id).toBe("call-sem-raciocinio");
        expect(toolCallAssistant.reasoning_content).toBe("");
        expect(second.messages.at(-1)).toEqual({
          role: "tool",
          content: "resultado qualquer",
          tool_call_id: "call-sem-raciocinio",
        });

        const done = events.find((event) => event.type === "done") as Extract<StreamEvent, { type: "done" }>;
        expect(done.content).toBe("fim");
        expect(done.reasoning).toBe("RACIOCINIO-DEPOIS-DA-FERRAMENTA: " + "z".repeat(120));
        expect(events.some((event) => event.type === "error")).toBe(false);
      } finally {
        provider.stop();
      }
    });
  }
});

/* ------------------ 2. compactação preservando raciocínio ------------------ */

const directCallReasoning = (i: number) => `RACIOCINIO-CHAMADA-${i}: ` + "r".repeat(500);
const directFinalReasoning = (i: number) => `RACIOCINIO-FINAL-${i}: ` + "f".repeat(400);

function directHistory(turns = 8): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (let i = 1; i <= turns; i++) {
    messages.push({ role: "user", content: `pedido ${i}: ` + "u".repeat(400) });
    messages.push({
      role: "assistant",
      content: "",
      reasoning: directCallReasoning(i),
      toolCalls: [
        {
          id: `call-${i}`,
          type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path: `arquivo-${i}.txt` }) },
        },
      ],
    });
    messages.push({
      role: "tool",
      toolCallId: `call-${i}`,
      toolName: "read_file",
      content: `resultado ${i}: ` + "t".repeat(400),
    });
    messages.push({ role: "assistant", content: `resposta ${i}`, reasoning: directFinalReasoning(i) });
  }
  return messages;
}

function expectedDirectReasoning(message: ChatMessage): string | undefined {
  const callId = message.toolCalls?.[0]?.id;
  if (callId) {
    const number = Number(/^call-(\d+)$/.exec(callId)?.[1]);
    return Number.isFinite(number) && number > 0 ? directCallReasoning(number) : undefined;
  }
  const match = /^resposta (\d+)$/.exec(message.content);
  return match ? directFinalReasoning(Number(match[1])) : undefined;
}

function assertKeptReasoningIntact(messages: ChatMessage[]): void {
  const assistants = messages.filter((message) => message.role === "assistant");
  expect(assistants.length).toBeGreaterThan(0);
  let toolCallAssistants = 0;
  for (const assistant of assistants) {
    const expected = expectedDirectReasoning(assistant);
    expect(expected).toBeDefined();
    if (assistant.toolCalls?.length) toolCallAssistants++;
    // DeepSeek/Qwen/GLM/MiMo: todo assistant mantido conserva o reasoning integral, com ou sem
    // tool call (keepAssistantReasoning nas quatro famílias).
    expect(assistant.reasoning).toBe(expected!);
  }
  expect(toolCallAssistants).toBeGreaterThan(0);
}

describe("compressHistory preserva o raciocínio integral", () => {
  for (const testCase of CASES) {
    test(`${testCase.family}: turnos antigos são descartados sem tool órfão e o reasoning mantido fica byte a byte idêntico`, () => {
      expect(keepsAssistantReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(testCase.keepsAllReasoning);
      const history = directHistory(8);
      // As quatro famílias (MiMo incluso) usam keepAssistantReasoning; o keepToolCallReasoning
      // continua true (e cobre a mensagem de tool call mesmo que o flag de todo assistant mude).
      const out = compressHistory(history, 1800, { keepAssistantReasoning: true });

      // O orçamento foi estourado e o começo foi descartado com a nota que avisa o modelo.
      expect(out.length).toBeLessThan(history.length);
      expect(estimateMessagesTokens(out)).toBeLessThanOrEqual(1800);
      expect(out[0]!.role).toBe("user");
      expect(out[0]!.content).toContain("[compactação]");
      const dropped = Number(/\((\d+) mensagens\)/.exec(out[0]!.content)?.[1]);
      expect(dropped).toBeGreaterThan(0);
      // O primeiro turno foi realmente descartado.
      expect(out.some((message) => message.toolCalls?.some((call) => call.id === "call-1"))).toBe(false);
      expect(JSON.stringify(out)).not.toContain("pedido 1:");
      expect(JSON.stringify(out)).not.toContain(directCallReasoning(1));
      expect(JSON.stringify(out)).not.toContain(directFinalReasoning(1));

      // Protocolo íntegro: sem tool órfão (nem no começo), e todo assistant com tool_calls
      // seguido dos resultados correspondentes, na ordem.
      expect(out[0]!.role).not.toBe("tool");
      expectCompleteChatHistory(out);
      expect(out.some((message) => message.role === "tool" && message.toolCallId === "call-1")).toBe(false);

      // O último turno sobreviveu inteiro, com conteúdo e reasoning integral.
      const lastTurn = out.slice(-4);
      expect(lastTurn.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"]);
      expect(lastTurn[3]!.content).toBe("resposta 8");
      expect(lastTurn[1]!.reasoning).toBe(directCallReasoning(8));
      expect(lastTurn[3]!.reasoning).toBe(directFinalReasoning(8));

      // Nenhum reasoning mantido foi encurtado: igual ao original, byte a byte.
      assertKeptReasoningIntact(out);
      // Sem as flags de preservação, o reasoning é descartado (comportamento das demais famílias).
      const withoutFlags = compressHistory(directHistory(8), 1800, {});
      expect(withoutFlags.filter((message) => message.role === "assistant").every((message) => message.reasoning === undefined)).toBe(true);
    });
  }

  test("resposta antiga longa tem o conteúdo encurtado sem tocar no reasoning (quatro famílias)", () => {
    const OLD_CALL_REASONING = "RACIOCINIO-ANTIGO-CHAMADA: " + "r".repeat(400);
    const OLD_FINAL_REASONING = "RACIOCINIO-ANTIGO-FINAL: " + "f".repeat(100);
    const history: ChatMessage[] = [
      { role: "user", content: "pedido antigo" },
      {
        role: "assistant",
        content: "x".repeat(2000),
        reasoning: OLD_CALL_REASONING,
        toolCalls: [
          {
            id: "call-antigo",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "antigo.txt" }) },
          },
        ],
      },
      { role: "tool", toolCallId: "call-antigo", toolName: "read_file", content: "resultado antigo" },
      { role: "assistant", content: "y".repeat(2000), reasoning: OLD_FINAL_REASONING },
    ];
    const expectedReasoning = new Map<string, string>([
      ["call-antigo", OLD_CALL_REASONING],
      ["y", OLD_FINAL_REASONING],
    ]);
    for (let i = 2; i <= 6; i++) {
      const callReasoning = `RACIOCINIO-${i}: ` + "q".repeat(300);
      const finalReasoning = `RACIOCINIO-FINAL-${i}: ` + "p".repeat(200);
      expectedReasoning.set(`call-${i}`, callReasoning);
      expectedReasoning.set(`resposta ${i}`, finalReasoning);
      history.push({ role: "user", content: `pedido ${i}` });
      history.push({
        role: "assistant",
        content: "",
        reasoning: callReasoning,
        toolCalls: [
          {
            id: `call-${i}`,
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: `a${i}.txt` }) },
          },
        ],
      });
      history.push({ role: "tool", toolCallId: `call-${i}`, toolName: "read_file", content: `ok ${i}` });
      history.push({ role: "assistant", content: `resposta ${i}`, reasoning: finalReasoning });
    }

    for (const testCase of CASES) {
      const out = compressHistory(history, 1600, { keepAssistantReasoning: true });
      expect(estimateMessagesTokens(out)).toBeLessThanOrEqual(1600);
      expectCompleteChatHistory(out);
      // O turno antigo continuou no histórico (não foi descartado), mas com o conteúdo reduzido.
      const oldCall = out[1]!;
      const oldFinal = out[3]!;
      expect(oldCall.role).toBe("assistant");
      expect(oldCall.toolCalls?.[0]?.id).toBe("call-antigo");
      expect(oldCall.content.length).toBeLessThan(2000);
      expect(oldFinal.role).toBe("assistant");
      expect(oldFinal.content.length).toBeLessThan(2000);
      expect(oldFinal.content).toContain("Resposta antiga reduzida");
      // O reasoning fica integral em todas as famílias, no tool call e no assistant final (MiMo incluso).
      expect(oldCall.reasoning).toBe(OLD_CALL_REASONING);
      expect(oldFinal.reasoning).toBe(OLD_FINAL_REASONING);

      for (const assistant of out.filter((message) => message.role === "assistant")) {
        const key = assistant.toolCalls?.[0]?.id ?? (assistant.content.startsWith("y") ? "y" : assistant.content);
        const expected = expectedReasoning.get(key);
        expect(expected).toBeDefined();
        expect(assistant.reasoning).toBe(expected!);
      }
    }
  });

  const loopCallReasoning = (i: number) => `RACIOCINIO-LOOP-CHAMADA-${i}: ` + "r".repeat(4500);
  const loopFinalReasoning = (i: number) => `RACIOCINIO-LOOP-FINAL-${i}: ` + "f".repeat(3500);
  const LOOPS = 16;

  function loopHistory(): ChatMessage[] {
    const messages: ChatMessage[] = [];
    for (let i = 1; i <= LOOPS; i++) {
      messages.push({ role: "user", content: `pedido ${i}: ` + "u".repeat(3000) });
      messages.push({
        role: "assistant",
        content: "",
        reasoning: loopCallReasoning(i),
        toolCalls: [
          {
            id: `call-${i}`,
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: `arquivo-${i}.txt` }) },
          },
        ],
      });
      messages.push({
        role: "tool",
        toolCallId: `call-${i}`,
        toolName: "read_file",
        content: `resultado ${i}: ` + "t".repeat(5000),
      });
      messages.push({ role: "assistant", content: `resposta ${i}`, reasoning: loopFinalReasoning(i) });
    }
    return messages;
  }

  const NEW_TOOL = {
    id: "novo-1",
    path: "novo.txt",
    reasoning: "RACIOCINIO-LOOP-NOVO-PASSO-1: " + "n".repeat(80),
    result: "conteudo novo do arquivo",
  };
  const NEW_FINAL = {
    reasoning: "RACIOCINIO-LOOP-NOVO-PASSO-2: " + "m".repeat(80),
    text: "concluido",
  };

  function expectedLoopWireReasoning(message: WireMessage): string | undefined {
    const callId = message.tool_calls?.[0]?.id;
    if (callId) {
      if (callId === NEW_TOOL.id) return NEW_TOOL.reasoning;
      const number = Number(/^call-(\d+)$/.exec(callId)?.[1]);
      return Number.isFinite(number) && number > 0 ? loopCallReasoning(number) : undefined;
    }
    if (message.role === "assistant") {
      const match = /^resposta (\d+)$/.exec(String(message.content));
      if (match) return loopFinalReasoning(Number(match[1]));
    }
    return undefined;
  }

  for (const testCase of CASES) {
    test(`${testCase.family}: compactação determinística dentro do streamChat não encurta reasoning nem gera tool órfão`, async () => {
      expect(keepsAssistantReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(testCase.keepsAllReasoning);
      const streamBodies: WireBody[] = [];
      const summaryBodies: WireBody[] = [];
      const provider = startFakeProvider((body) => {
        if (body.stream !== true) {
          // A compactação semântica é tentada antes do primeiro passo; falha e cai no fallback.
          summaryBodies.push(body);
          return Response.json({ error: { message: "resumo indisponível neste teste" } }, { status: 400 });
        }
        streamBodies.push(body);
        if (streamBodies.length === 1) return toolCallResponse(NEW_TOOL.reasoning, NEW_TOOL.id, NEW_TOOL.path);
        return textResponse(NEW_FINAL.reasoning, NEW_FINAL.text);
      });
      try {
        const executed: { name: string; args: Record<string, unknown> }[] = [];
        const events = await collect(
          streamChat({
            config: appConfig(provider.baseURL, testCase.model, { contextTokens: 8000 }),
            messages: [...loopHistory(), { role: "user", content: "continue e responda" }],
            tools: TOOLS,
            reasoning: "high",
            executeTool: async (name, args) => {
              executed.push({ name, args });
              return { result: NEW_TOOL.result, isError: false };
            },
          })
        );

        expect(executed).toEqual([{ name: "read_file", args: { path: NEW_TOOL.path } }]);
        // O resumo semântico falhou uma vez e o fallback determinístico compactou o histórico.
        expect(summaryBodies.length).toBe(1);
        expect(streamBodies.length).toBe(2);
        const [first, second] = streamBodies as [WireBody, WireBody];

        for (const request of [first, second]) {
          expect(request.model).toBe(testCase.model);
          expect(request.messages[0]).toEqual({ role: "system", content: "sistema fixo do teste" });
          expect(request.messages[1]!.role).toBe("user"); // a nota de compactação (ou o pedido)
          expectCompleteWire(request.messages);
        }

        // O histórico antigo foi mesmo compactado: o primeiro turno saiu e a nota está lá.
        expect(String(first.messages[1]!.content)).toContain("[compactação]");
        expect(JSON.stringify(first)).not.toContain(loopCallReasoning(1));
        expect(JSON.stringify(first)).not.toContain(loopFinalReasoning(1));
        // O último turno antigo chegou inteiro, com o reasoning do tool call preservado.
        expect(JSON.stringify(first)).toContain(loopCallReasoning(LOOPS));
        expect(JSON.stringify(first)).toContain(loopFinalReasoning(LOOPS));

        // Em toda requisição, nenhum reasoning encurtado: o texto é o original completo,
        // inclusive no assistant final sem tool call (MiMo preserva todo assistant).
        for (const request of [first, second]) {
          for (const message of request.messages) {
            if (message.role !== "assistant") continue;
            const expected = expectedLoopWireReasoning(message);
            expect(expected).toBeDefined();
            expect(message.reasoning_content).toBe(expected!);
          }
        }

        // O passo novo, no segundo pedido: o reasoning do tool call vai integral e o resultado
        // pequeno que o modelo ainda não viu tem de chegar inteiro (não "mostrados 0 de N").
        const newAssistant = second.messages.at(-2)!;
        const newToolResult = second.messages.at(-1)!;
        expect(newAssistant).toEqual({
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: NEW_TOOL.id,
              type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ path: NEW_TOOL.path }) },
            },
          ],
          reasoning_content: NEW_TOOL.reasoning,
        });
        expect(newToolResult.role).toBe("tool");
        expect(newToolResult.tool_call_id).toBe(NEW_TOOL.id);
        expect(String(newToolResult.content)).toContain(NEW_TOOL.result);
        expect(String(newToolResult.content)).not.toContain("resultado cortado");

        const done = events.find((event) => event.type === "done") as Extract<StreamEvent, { type: "done" }>;
        expect(done.content).toBe(NEW_FINAL.text);
        expect(done.reasoning).toBe(`${NEW_TOOL.reasoning}\n\n${NEW_FINAL.reasoning}`);
        const thinkingEvents = events.filter((event) => event.type === "thinking") as Extract<StreamEvent, { type: "thinking" }>[];
        expect(thinkingEvents.map((event) => event.text).join("")).toBe(done.reasoning);
        const doneAssistants = (done.messages ?? []).filter((message) => message.role === "assistant");
        expect(doneAssistants.map((message) => message.reasoning).slice(0, 1)).toEqual([NEW_TOOL.reasoning]);
        expect(doneAssistants[1]!.reasoning).toBe(NEW_FINAL.reasoning);
      } finally {
        provider.stop();
      }
    });
  }

  for (const testCase of CASES) {
    test(`${testCase.family}: fallback determinístico do /compact preserva o reasoning e mantém o histórico válido`, async () => {
      expect(keepsAssistantReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(testCase.keepsAllReasoning);
      expect(keepsToolCallReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(true);
      const convDir = tempDir("sf-loop-conv-");
      const cwd = tempDir("sf-loop-cwd-");
      // Resultados de ferramenta grandes (~2,4K tokens cada) para o histórico passar do alvo
      // determinístico (metade do orçamento efetivo de 20K tokens) sem chegar ao limiar semântico.
      const longFile = Array.from({ length: 150 }, (_, i) => `linha ${i + 1}: ` + "x".repeat(46)).join("\n") + "\n";
      writeFileSync(join(cwd, "c1.txt"), longFile);
      writeFileSync(join(cwd, "c2.txt"), longFile);
      const r1 = "raciocinio-compact-call-1: " + "a".repeat(7000);
      const r2 = "raciocinio-compact-final-1: " + "b".repeat(4000);
      const r3 = "raciocinio-compact-call-2: " + "c".repeat(7000);
      const r4 = "raciocinio-compact-final-2: " + "d".repeat(4000);
      const steps: LoopStep[] = [
        { reasoning: r1, tool: { id: "call-c1", path: "c1.txt" } },
        { reasoning: r2, text: "feito 1" },
        { reasoning: r3, tool: { id: "call-c2", path: "c2.txt" } },
        { reasoning: r4, text: "feito 2" },
      ];
      const streamBodies: WireBody[] = [];
      const summaryBodies: WireBody[] = [];
      const provider = startFakeProvider((body) => {
        if (body.stream !== true) {
          summaryBodies.push(body);
          return Response.json({ error: { message: "resumo não esperado neste cenário" } }, { status: 400 });
        }
        streamBodies.push(body);
        const step = steps[streamBodies.length - 1];
        return step ? stepResponse(step) : textResponse(undefined, "inesperado");
      });
      const config = appConfig(provider.baseURL, testCase.model, { contextTokens: 8000 });
      let session: AgentSession | undefined;
      try {
        session = new AgentSession(
          config,
          {},
          {
            store: new ConversationStore(convDir),
            cwd,
            interactive: false,
            // O resumo semântico indisponível força o `/compact` a cair no compressHistory.
            summarize: async () => undefined,
          }
        );
        await session.send("primeira tarefa");
        await session.send("segunda tarefa");
        const id = session.getState().conversationId!;
        expect(streamBodies.length).toBe(4);
        expect(summaryBodies.length).toBe(0);
        const beforeCompact = readSavedConversation(convDir, id);
        expect(beforeCompact.body.history.filter((message) => message.role === "assistant").map((message) => message.reasoning)).toEqual([
          r1,
          r2,
          r3,
          r4,
        ]);
        expect(estimateMessagesTokens(beforeCompact.body.history)).toBeGreaterThan(10_000);

        const compacted = await session.compact();
        expect(compacted).toMatchObject({
          compacted: true,
          method: "deterministic",
          messagesBefore: 8,
          messagesAfter: 8,
        });
        expect(compacted.tokensAfter).toBeLessThan(compacted.tokensBefore);
        expect(compacted.detail).toContain("determinística");
        expect(summaryBodies.length).toBe(0);
        expect(provider.bodies.every((body) => body.stream === true)).toBe(true);

        // O fallback determinístico respeita as flags de preservação do modelo: o reasoning de
        // todo assistant fica integral nas quatro famílias (MiMo incluso, com
        // keepAssistantReasoning = true).
        const afterCompact = readSavedConversation(convDir, id);
        const history = afterCompact.body.history;
        expect(history.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "tool",
          "assistant",
          "user",
          "assistant",
          "tool",
          "assistant",
        ]);
        expectCompleteChatHistory(history);
        const expectedByKey = new Map<string, string>([
          ["call-c1", r1],
          ["call-c2", r3],
          ["feito 1", r2],
          ["feito 2", r4],
        ]);
        for (const assistant of history.filter((message) => message.role === "assistant")) {
          const key = assistant.toolCalls?.[0]?.id ?? assistant.content;
          const expected = expectedByKey.get(key);
          expect(expected).toBeDefined();
          expect(assistant.reasoning).toBe(expected!);
        }
        // O conteúdo foi de fato comprimido (resultados grandes encurtados), mas o histórico
        // continua dentro do alvo de 10K tokens.
        expect(estimateMessagesTokens(history)).toBeLessThanOrEqual(10_000);
        expect(estimateMessagesTokens(history)).toBeLessThan(compacted.tokensBefore);
        // O arquivo salvo continua com o histórico da API válido para retomar depois.
        expect(history.filter((message) => message.role === "tool").length).toBe(2);
      } finally {
        if (session) await session.close();
        provider.stop();
      }
    });
  }
});

/* ------- 2b. reasoning gigante do passo atual (> orçamento) ------- */

describe("reasoning gigante do passo atual acima do orçamento", () => {
  for (const testCase of CASES) {
    test(`${testCase.family}: descarta o reasoning que sozinho estoura, mas preserva o pedido atual e o resultado pequeno`, async () => {
      expect(keepsAssistantReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(testCase.keepsAllReasoning);
      expect(keepsToolCallReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(true);
      const HUGE_REASONING = `RACIOCINIO-GIGANTE-${testCase.family}: ` + "g".repeat(80_000);
      const SMALL_RESULT = "conteudo pequeno do arquivo";

      // 1) compressHistory direto: com turnos antigos, o pedido atual e o resultado pequeno
      // sobrevivem; o reasoning gigante do passo corrente (que sozinho excede o orçamento) é o
      // descartado — o último recurso documentado — e o protocolo tool_call -> tool continua íntegro.
      const history: ChatMessage[] = [
        { role: "user", content: "pedido antigo 1" },
        { role: "assistant", content: "resposta antiga 1", reasoning: "raciocinio antigo 1" },
        { role: "user", content: "pedido antigo 2" },
        { role: "assistant", content: "resposta antiga 2", reasoning: "raciocinio antigo 2" },
        { role: "user", content: "pedido atual" },
        {
          role: "assistant",
          content: "",
          reasoning: HUGE_REASONING,
          toolCalls: [
            {
              id: "call-gigante",
              type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ path: "pequeno.txt" }) },
            },
          ],
        },
        { role: "tool", toolCallId: "call-gigante", toolName: "read_file", content: SMALL_RESULT },
      ];
      // Mesmo com todo assistant preservado (keepAssistantReasoning nas quatro famílias), o
      // último recurso descarta o reasoning quando uma única mensagem sozinha estoura o orçamento.
      const out = compressHistory(history, 20_000, { keepAssistantReasoning: true });
      expect(estimateMessagesTokens(out)).toBeLessThanOrEqual(20_000);
      expectCompleteChatHistory(out);
      expect(out.map((message) => message.role)).toEqual(["user", "user", "assistant", "tool"]);
      expect(out[0]!.content).toContain("[compactação]");
      expect(Number(/\((\d+) mensagens\)/.exec(out[0]!.content)?.[1])).toBeGreaterThan(0);
      expect(out[1]!.content).toBe("pedido atual");
      expect(out[2]!.toolCalls?.[0]?.id).toBe("call-gigante");
      // O reasoning que não cabe é descartado; o pedido e o resultado pequeno ficam inteiros.
      expect(out[2]!.reasoning).toBeUndefined();
      expect(out[3]!.content).toBe(SMALL_RESULT);
      expect(JSON.stringify(out)).not.toContain("RACIOCINIO-GIGANTE-");
      expect(JSON.stringify(out)).not.toContain("resultado cortado");

      // 2) streamChat: o modelo gasta um reasoning gigante + tool call num passo; a requisição
      // seguinte leva o pedido e o resultado pequeno íntegros, sem o reasoning que não cabe.
      const streamBodies: WireBody[] = [];
      const summaryBodies: WireBody[] = [];
      const provider = startFakeProvider((body) => {
        if (body.stream !== true) {
          summaryBodies.push(body);
          return Response.json({ error: { message: "resumo não esperado neste cenário" } }, { status: 400 });
        }
        streamBodies.push(body);
        if (streamBodies.length === 1) return toolCallResponse(HUGE_REASONING, "call-gigante", "pequeno.txt");
        return textResponse("RACIOCINIO-FINAL-CURTO", "fim");
      });
      try {
        const events = await collect(
          streamChat({
            config: appConfig(provider.baseURL, testCase.model, { contextTokens: 8000 }),
            messages: [{ role: "user", content: "pedido atual" }],
            tools: TOOLS,
            reasoning: "high",
            executeTool: async () => ({ result: SMALL_RESULT, isError: false }),
          })
        );
        // Só um pedido no histórico inicial: não há turnos antigos para o resumo semântico.
        expect(summaryBodies.length).toBe(0);
        expect(streamBodies.length).toBe(2);
        const second = streamBodies[1]!;
        expect(second.messages[0]).toEqual({ role: "system", content: "sistema fixo do teste" });
        expect(second.messages[1]).toEqual({ role: "user", content: "pedido atual" });
        expect(second.messages.length).toBe(4);
        const assistant = second.messages[2]!;
        expect(assistant.role).toBe("assistant");
        expect(assistant.tool_calls?.[0]?.id).toBe("call-gigante");
        // O reasoning gigante saiu do contexto. DeepSeek reenvia o campo vazio (exige presença);
        // as demais famílias simplesmente omitem o campo.
        if (testCase.family === "deepseek") expect(assistant.reasoning_content).toBe("");
        else expect("reasoning_content" in assistant).toBe(false);
        expect(second.messages[3]).toEqual({ role: "tool", content: SMALL_RESULT, tool_call_id: "call-gigante" });
        expect(JSON.stringify(second)).not.toContain("RACIOCINIO-GIGANTE-");
        expect(String(second.messages[3]!.content)).not.toContain("resultado cortado");
        expectCompleteWire(second.messages);

        const done = events.find((event) => event.type === "done") as Extract<StreamEvent, { type: "done" }>;
        expect(done.content).toBe("fim");
        // O raciocínio continua disponível nos eventos do streaming, mesmo tendo saído do contexto.
        expect(done.reasoning).toContain("RACIOCINIO-GIGANTE-");
        expect(events.some((event) => event.type === "error")).toBe(false);
      } finally {
        provider.stop();
      }
    });
  }
});

/* --------------------- 3. retomada de conversa salva --------------------- */

interface LoopStep {
  reasoning: string;
  tool?: { id: string; path: string };
  text?: string;
}

function stepResponse(step: LoopStep): Response {
  return step.tool
    ? toolCallResponse(step.reasoning, step.tool.id, step.tool.path)
    : textResponse(step.reasoning, step.text ?? "");
}

function prepareProject(): string {
  const cwd = tempDir("sf-loop-cwd-");
  writeFileSync(join(cwd, "c1.txt"), "alpha\n");
  writeFileSync(join(cwd, "c2.txt"), "beta\n");
  writeFileSync(join(cwd, "c3.txt"), "gamma\n");
  return cwd;
}

describe("retomada de conversa salva", () => {
  for (const testCase of CASES) {
    test(`${testCase.family}: retomar a conversa reenvia o reasoning_content integral e mantém o prefixo`, async () => {
      expect(keepsToolCallReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(true);
      expect(keepsAssistantReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(testCase.keepsAllReasoning);
      const convDir = tempDir("sf-loop-conv-");
      const cwd = prepareProject();
      const r1 = "raciocinio-retomada-call-1: " + "a".repeat(300);
      const r2 = "raciocinio-retomada-call-2: " + "b".repeat(300);
      const r3 = "raciocinio-retomada-final-1: " + "c".repeat(250);
      const r4 = "raciocinio-retomada-call-3: " + "d".repeat(300);
      const r5 = "raciocinio-retomada-final-2: " + "e".repeat(250);
      const steps: LoopStep[] = [
        { reasoning: r1, tool: { id: "call-c1", path: "c1.txt" } },
        { reasoning: r2, tool: { id: "call-c2", path: "c2.txt" } },
        { reasoning: r3, text: "li c1 e c2" },
        { reasoning: r4, tool: { id: "call-c3", path: "c3.txt" } },
        { reasoning: r5, text: "leitura confirmada" },
      ];
      const streamBodies: WireBody[] = [];
      const summaryBodies: WireBody[] = [];
      const provider = startFakeProvider((body) => {
        if (body.stream !== true) {
          summaryBodies.push(body);
          return Response.json({ error: { message: "resumo não esperado neste cenário" } }, { status: 400 });
        }
        streamBodies.push(body);
        const step = steps[streamBodies.length - 1];
        return step ? stepResponse(step) : textResponse(undefined, "inesperado");
      });
      const config = appConfig(provider.baseURL, testCase.model);
      let session1: AgentSession | undefined;
      let session2: AgentSession | undefined;
      try {
        session1 = new AgentSession(config, {}, { store: new ConversationStore(convDir), cwd, interactive: false });
        await session1.send("leia c1 e c2");
        const id = session1.getState().conversationId!;
        expect(id).toBeTruthy();
        expect(session1.getState().messages.map((message) => message.content)).toEqual(["leia c1 e c2", "li c1 e c2"]);

        // O arquivo em disco guarda o histórico da API com o reasoning integral, inclusive tool calls.
        const saved = readSavedConversation(convDir, id);
        expect(saved.header.title).toBe("leia c1 e c2");
        expect(saved.body.history.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "tool",
          "assistant",
          "tool",
          "assistant",
        ]);
        expect(saved.body.history.filter((message) => message.role === "assistant").map((message) => message.reasoning)).toEqual([
          r1,
          r2,
          r3,
        ]);
        expect(saved.raw).toContain(r1);
        expect(saved.raw).toContain(r2);
        expect(saved.raw).toContain(r3);
        expect(JSON.stringify(saved.body.history)).not.toContain("[reduzido]");
        const savedTools = saved.body.history.filter((message) => message.role === "tool");
        expect(savedTools.map((message) => String(message.content))).toEqual([
          expect.stringContaining("alpha"),
          expect.stringContaining("beta"),
        ]);
        expect(savedTools.map((message) => message.toolCallId)).toEqual(["call-c1", "call-c2"]);

        await session1.close();
        session1 = undefined;

        // Outra sessão carrega a conversa salva e continua com um novo turno (com ferramenta).
        session2 = new AgentSession(config, {}, { store: new ConversationStore(convDir), cwd, interactive: false });
        await session2.loadConversations({ resumeLatest: true });
        expect(session2.getState().conversationId).toBe(id);
        expect(session2.getState().messages.map((message) => message.content)).toEqual(["leia c1 e c2", "li c1 e c2"]);
        await session2.send("agora leia c3");

        expect(streamBodies.length).toBe(5);
        expect(summaryBodies.length).toBe(0);
        const [firstEver, , lastOfFirstTurn, resumed, afterTool] = streamBodies as [
          WireBody,
          WireBody,
          WireBody,
          WireBody,
          WireBody,
        ];

        // Prefixo/cache íntegro na retomada: a última requisição do 1º turno é prefixo exato da
        // primeira requisição da nova sessão, com o mesmo system e as mesmas ferramentas.
        expect(resumed.messages.slice(0, lastOfFirstTurn.messages.length)).toEqual(lastOfFirstTurn.messages);
        expect(resumed.messages[0]).toEqual(firstEver.messages[0]);
        expect(resumed.tools).toEqual(firstEver.tools);
        expect(resumed.messages.length).toBe(lastOfFirstTurn.messages.length + 2);
        // O assistant final do 1º turno entra com o reasoning integral (MiMo incluso), seguido do
        // novo pedido do usuário.
        const replayedFinal = resumed.messages[lastOfFirstTurn.messages.length]!;
        expect(replayedFinal.role).toBe("assistant");
        expect(replayedFinal.content).toBe("li c1 e c2");
        expect(replayedFinal.reasoning_content).toBe(r3);
        expect(resumed.messages[lastOfFirstTurn.messages.length + 1]).toEqual({ role: "user", content: "agora leia c3" });

        // Todo o histórico retomado com reasoning_content integral é reenviado ao provedor.
        const replayedAssistants = resumed.messages.filter((message) => message.role === "assistant");
        expect(replayedAssistants.length).toBe(3);
        expect(replayedAssistants[0]!.reasoning_content).toBe(r1);
        expect(replayedAssistants[1]!.reasoning_content).toBe(r2);
        expect(replayedAssistants[2]!.reasoning_content).toBe(r3);
        expectCompleteWire(resumed.messages);

        // A continuação do turno retomado mantém o mesmo prefixo e o raciocínio do novo tool call.
        expect(afterTool.messages.slice(0, resumed.messages.length)).toEqual(resumed.messages);
        expect(afterTool.messages.length).toBe(resumed.messages.length + 2);
        const newCall = afterTool.messages.at(-2)!;
        const newTool = afterTool.messages.at(-1)!;
        expect(newCall).toEqual({
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call-c3",
              type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ path: "c3.txt" }) },
            },
          ],
          reasoning_content: r4,
        });
        expect(newTool.role).toBe("tool");
        expect(newTool.tool_call_id).toBe("call-c3");
        expect(String(newTool.content)).toContain("gamma");
        expectCompleteWire(afterTool.messages);

        // Ao fim, o disco guarda os dois turnos com todo o reasoning no histórico da API.
        const finalSaved = readSavedConversation(convDir, id);
        expect(finalSaved.body.history.filter((message) => message.role === "assistant").map((message) => message.reasoning)).toEqual([
          r1,
          r2,
          r3,
          r4,
          r5,
        ]);
        const finalTools = finalSaved.body.history.filter((message) => message.role === "tool");
        expect(finalTools.map((message) => message.toolCallId)).toEqual(["call-c1", "call-c2", "call-c3"]);
        expect(String(finalTools[2]!.content)).toContain("gamma");
        expect(finalSaved.raw).toContain(r4);
        expect(finalSaved.raw).toContain(r5);
        expect(session2.getState().messages.map((message) => message.content)).toEqual([
          "leia c1 e c2",
          "li c1 e c2",
          "agora leia c3",
          "leitura confirmada",
        ]);
      } finally {
        if (session1) await session1.close();
        if (session2) await session2.close();
        provider.stop();
      }
    });
  }

  for (const testCase of CASES) {
    test(`${testCase.family}: conversa compactada semanticamente antes de salvar/retomar preserva o reasoning recente e o prefixo`, async () => {
      expect(keepsAssistantReasoning("http://127.0.0.1:1/v1", testCase.model)).toBe(testCase.keepsAllReasoning);
      const convDir = tempDir("sf-loop-conv-");
      const cwd = prepareProject();
      // Reasoning antigo, grande e com marcadores próprios: não pode aparecer nem truncado no
      // pedido de resumo nem no histórico compactado.
      const oldCallReasoning = "raciocinio-semantico-call-1: " + "a".repeat(5000);
      const oldFinalReasoning = "raciocinio-semantico-final-1: " + "b".repeat(4000);
      const r3 = "raciocinio-semantico-call-2: " + "c".repeat(400);
      const r4 = "raciocinio-semantico-final-2: " + "d".repeat(300);
      const r5 = "raciocinio-semantico-call-3: " + "e".repeat(300);
      const r6 = "raciocinio-semantico-final-3: " + "f".repeat(300);
      const SUMMARY = "RESUMO-SEMANTICO-OK: primeira tarefa concluída, c1.txt lido.";
      const steps: LoopStep[] = [
        { reasoning: oldCallReasoning, tool: { id: "call-c1", path: "c1.txt" } },
        { reasoning: oldFinalReasoning, text: "feito 1" },
        { reasoning: r3, tool: { id: "call-c2", path: "c2.txt" } },
        { reasoning: r4, text: "feito 2" },
        { reasoning: r5, tool: { id: "call-c3", path: "c3.txt" } },
        { reasoning: r6, text: "feito 3" },
      ];
      const streamBodies: WireBody[] = [];
      const summaryBodies: WireBody[] = [];
      const provider = startFakeProvider((body) => {
        if (body.stream !== true) {
          summaryBodies.push(body);
          return Response.json({
            id: "chatcmpl-resumo",
            object: "chat.completion",
            created: 1,
            model: testCase.model,
            choices: [{ index: 0, message: { role: "assistant", content: `## Objetivo\n${SUMMARY}` }, finish_reason: "stop" }],
            usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
          });
        }
        streamBodies.push(body);
        const step = steps[streamBodies.length - 1];
        return step ? stepResponse(step) : textResponse(undefined, "inesperado");
      });
      const config = appConfig(provider.baseURL, testCase.model);
      let session1: AgentSession | undefined;
      let session2: AgentSession | undefined;
      try {
        session1 = new AgentSession(config, {}, { store: new ConversationStore(convDir), cwd, interactive: false });
        await session1.send("primeira tarefa");
        await session1.send("segunda tarefa");
        const id = session1.getState().conversationId!;
        expect(streamBodies.length).toBe(4);
        expect(summaryBodies.length).toBe(0);
        const beforeCompact = readSavedConversation(convDir, id);
        expect(beforeCompact.body.history.filter((message) => message.role === "assistant").map((message) => message.reasoning)).toEqual([
          oldCallReasoning,
          oldFinalReasoning,
          r3,
          r4,
        ]);

        // /compact: resumo semântico dos turnos antigos; o turno recente fica intacto.
        const compacted = await session1.compact();
        expect(compacted).toMatchObject({ compacted: true, method: "semantic", messagesBefore: 8, messagesAfter: 5 });
        expect(compacted.tokensAfter).toBeLessThan(compacted.tokensBefore);
        expect(summaryBodies.length).toBe(1);
        const summaryRequest = summaryBodies[0]!;
        expect(summaryRequest.messages.map((message) => message.role)).toEqual(["system", "user"]);
        expect(summaryRequest.messages.every((message) => !("reasoning_content" in message))).toBe(true);
        const summaryPayload = JSON.stringify(summaryRequest);
        // O resumo recebe o conteúdo antigo (transcript), mas nunca o reasoning, nem truncado.
        expect(summaryPayload).toContain("primeira tarefa");
        expect(summaryPayload).toContain("feito 1");
        expect(summaryPayload).not.toContain("raciocinio-semantico-call-1");
        expect(summaryPayload).not.toContain("raciocinio-semantico-final-1");

        const afterCompact = readSavedConversation(convDir, id);
        expect(afterCompact.body.history.map((message) => message.role)).toEqual([
          "user",
          "user",
          "assistant",
          "tool",
          "assistant",
        ]);
        expect(afterCompact.body.history[0]!.content).toContain("[compactação semântica]");
        expect(afterCompact.body.history[0]!.content).toContain(SUMMARY);
        expect(afterCompact.body.history[1]!.content).toBe("segunda tarefa");
        const recentAssistants = afterCompact.body.history.filter((message) => message.role === "assistant");
        expect(recentAssistants.map((message) => message.reasoning)).toEqual([r3, r4]);
        expectCompleteChatHistory(afterCompact.body.history);
        // O transcript da interface (`messages`) guarda o texto antigo para exibição; o histórico
        // da API (`history`) é o que volta ao provedor e não pode carregar o reasoning descartado,
        // nem truncado (os marcadores são únicos e ficam no começo do texto).
        const historyJson = JSON.stringify(afterCompact.body.history);
        expect(historyJson).not.toContain("raciocinio-semantico-call-1");
        expect(historyJson).not.toContain("raciocinio-semantico-final-1");
        expect(historyJson).toContain(r3);
        expect(historyJson).toContain(r4);

        await session1.close();
        session1 = undefined;

        // Retoma a conversa já compactada e continua com um novo turno (com ferramenta).
        session2 = new AgentSession(config, {}, { store: new ConversationStore(convDir), cwd, interactive: false });
        await session2.loadConversations({ resumeLatest: true });
        expect(session2.getState().conversationId).toBe(id);
        expect(session2.getState().messages.map((message) => message.content)).toEqual([
          "primeira tarefa",
          "feito 1",
          "segunda tarefa",
          "feito 2",
        ]);
        await session2.send("terceira tarefa");

        expect(streamBodies.length).toBe(6);
        expect(summaryBodies.length).toBe(1); // nenhuma nova compactação semântica no turno retomado
        const [firstEver, , , , resumed, afterTool] = streamBodies as [
          WireBody,
          WireBody,
          WireBody,
          WireBody,
          WireBody,
          WireBody,
        ];

        // O prefixo do prompt (system + tools) continua igual entre as duas sessões.
        expect(resumed.messages[0]).toEqual(firstEver.messages[0]);
        expect(resumed.tools).toEqual(firstEver.tools);
        expect(resumed.messages.map((message) => message.role)).toEqual([
          "system",
          "user",
          "user",
          "assistant",
          "tool",
          "assistant",
          "user",
        ]);
        // O resumo substitui o 1º turno; o 2º turno recente volta com o reasoning integral.
        expect(String(resumed.messages[1]!.content)).toContain("[compactação semântica]");
        expect(String(resumed.messages[1]!.content)).toContain(SUMMARY);
        expect(resumed.messages[2]).toEqual({ role: "user", content: "segunda tarefa" });
        expect(resumed.messages[3]!.tool_calls?.[0]?.id).toBe("call-c2");
        expect(resumed.messages[3]!.reasoning_content).toBe(r3);
        expect(resumed.messages[4]!.role).toBe("tool");
        expect(String(resumed.messages[4]!.content)).toContain("beta");
        expect(resumed.messages[5]!.role).toBe("assistant");
        expect(resumed.messages[5]!.content).toBe("feito 2");
        expect(resumed.messages[5]!.reasoning_content).toBe(r4);
        expect(resumed.messages[6]).toEqual({ role: "user", content: "terceira tarefa" });
        expect(JSON.stringify(resumed)).not.toContain("raciocinio-semantico-call-1");
        expect(JSON.stringify(resumed)).not.toContain("raciocinio-semantico-final-1");
        expectCompleteWire(resumed.messages);

        expect(afterTool.messages.slice(0, resumed.messages.length)).toEqual(resumed.messages);
        expect(afterTool.messages.length).toBe(resumed.messages.length + 2);
        const newCall = afterTool.messages.at(-2)!;
        const newTool = afterTool.messages.at(-1)!;
        expect(newCall).toEqual({
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call-c3",
              type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ path: "c3.txt" }) },
            },
          ],
          reasoning_content: r5,
        });
        expect(newTool.role).toBe("tool");
        expect(newTool.tool_call_id).toBe("call-c3");
        expect(String(newTool.content)).toContain("gamma");
        expectCompleteWire(afterTool.messages);

        const finalSaved = readSavedConversation(convDir, id);
        expect(finalSaved.body.history.map((message) => message.role)).toEqual([
          "user",
          "user",
          "assistant",
          "tool",
          "assistant",
          "user",
          "assistant",
          "tool",
          "assistant",
        ]);
        expect(finalSaved.body.history.filter((message) => message.role === "assistant").map((message) => message.reasoning)).toEqual([
          r3,
          r4,
          r5,
          r6,
        ]);
        const finalHistoryJson = JSON.stringify(finalSaved.body.history);
        expect(finalHistoryJson).not.toContain("raciocinio-semantico-call-1");
        expect(finalHistoryJson).not.toContain("raciocinio-semantico-final-1");
        expect(finalHistoryJson).toContain(r3);
        expect(finalHistoryJson).toContain(r4);
        expect(finalHistoryJson).toContain(r5);
        expect(finalHistoryJson).toContain(r6);
        expect(finalSaved.raw).toContain(r5);
        expect(finalSaved.raw).toContain(r6);
        expectCompleteChatHistory(finalSaved.body.history);
        expect(session2.getState().messages.map((message) => message.content)).toEqual([
          "primeira tarefa",
          "feito 1",
          "segunda tarefa",
          "feito 2",
          "terceira tarefa",
          "feito 3",
        ]);
      } finally {
        if (session1) await session1.close();
        if (session2) await session2.close();
        provider.stop();
      }
    });
  }
});
