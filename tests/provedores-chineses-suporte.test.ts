import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { configFile } from "../src/config.js";
import { formatDoctorReport, runDoctor, type DoctorReport } from "../src/doctor.js";
import { getWorkspaceDataDir } from "../src/fs-util.js";
import { checkProvider } from "../src/provider-check.js";
import { contextWindowFor, maxOutputFor } from "../src/providers/catalog.js";
import {
  canDisableThinking,
  reasoningEffortFor,
  reasoningLabel,
  reasoningOptions,
  thinkingFieldsFor,
  tokenParamFor,
} from "../src/reasoning.js";
import { sampleViaProvider, samplingOutputLimit, type SamplingRequestParams } from "../src/services/sampling.js";
import { startFakeProvider, type FakeProvider } from "./helpers/fake-provider.js";
import type { AppConfig } from "../src/types.js";

const CHECK_PROMPT = "Responda apenas: ok";
const TEST_KEY = "sk-chave-segredo-123456";
const REASONING_KEYS = [
  "thinking",
  "enable_thinking",
  "preserve_thinking",
  "clear_thinking",
  "reasoning_effort",
  "thinking_budget",
] as const;

const DS = "https://api.deepseek.com/v1";
const MIMO = "https://api.xiaomimimo.com/v1";
const ZHIPU = "https://open.bigmodel.cn/api/paas/v4";
const ALI = "https://dashscope.aliyuncs.com/compatible-mode/v1";
const SF = "https://api.siliconflow.cn/v1";
const GENERIC = "https://exemplo.test/v1";

// Os mesmos hosts em http://, roteados para um servidor falso local via HTTP_PROXY nos testes de sampling.
const DS_HTTP = "http://api.deepseek.com/v1";
const MIMO_HTTP = "http://api.xiaomimimo.com/v1";
const ZHIPU_HTTP = "http://open.bigmodel.cn/api/paas/v4";
const ALI_HTTP = "http://dashscope.aliyuncs.com/compatible-mode/v1";
const SF_HTTP = "http://api.siliconflow.cn/v1";

const okResponse = () =>
  new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

const refusalResponse = (message: string, status = 400) =>
  new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** A fetch that answers with `responses` in order (the last one repeats), recording every call. */
function scripted(responses: Response[]): { calls: RecordedCall[]; fetchImpl: typeof fetch } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (url: unknown, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(url), method: String(init?.method ?? "GET"), headers: init?.headers ?? {}, body });
    const source = responses[calls.length - 1] ?? responses[responses.length - 1]!;
    return source.clone();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function expectAbsent(body: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of keys) expect(Object.keys(body)).not.toContain(key);
}

/**
 * As quatro famílias nas APIs oficiais e os gateways citados primeiro na documentação, com o
 * que o check one-shot deve enviar em cada um (high): parâmetro de thinking, `reasoning_effort`
 * mapeado (ou ausente) e nome do limite de saída.
 */
interface CheckCase {
  name: string;
  baseURL: string;
  model: string;
  apiKey: string;
  tokenParam?: "max_tokens" | "max_completion_tokens";
  thinking?: { type: "enabled" | "disabled" };
  enableThinking?: boolean;
  effort?: string;
}

const FAMILY_CASES: CheckCase[] = [
  {
    name: "DeepSeek oficial",
    baseURL: DS,
    model: "deepseek-v4.1-flash",
    apiKey: "sk-deepseek-segredo-123456",
    thinking: { type: "enabled" },
    effort: "high",
  },
  {
    name: "Xiaomi MiMo oficial",
    baseURL: MIMO,
    model: "mimo-v2.6-pro",
    apiKey: "sk-mimo-segredo-123456",
    tokenParam: "max_completion_tokens",
    thinking: { type: "enabled" },
  },
  {
    name: "Qwen no Alibaba Model Studio (compatible-mode)",
    baseURL: ALI,
    model: "qwen4-max",
    apiKey: "sk-qwen-segredo-123456",
    tokenParam: "max_completion_tokens",
    enableThinking: true,
    effort: "high",
  },
  {
    name: "GLM no Zhipu BigModel",
    baseURL: ZHIPU,
    model: "glm-5.4",
    apiKey: "sk-glm-segredo-123456",
    thinking: { type: "enabled" },
    effort: "high",
  },
  {
    name: "GLM-4.7 no Zhipu BigModel (desligável, sem effort)",
    baseURL: ZHIPU,
    model: "glm-4.7",
    apiKey: "sk-glm-segredo-123456",
    thinking: { type: "enabled" },
  },
  {
    name: "GLM-4.7 no Alibaba Model Studio (desligável, sem effort)",
    baseURL: ALI,
    model: "glm-4.7",
    apiKey: "sk-qwen-segredo-123456",
    tokenParam: "max_completion_tokens",
    enableThinking: true,
  },
  {
    name: "gateway SiliconFlow com Qwen (sem effort)",
    baseURL: SF,
    model: "Qwen/Qwen3.8-Max",
    apiKey: "sk-siliconflow-segredo-123456",
    enableThinking: true,
  },
  {
    name: "gateway SiliconFlow com DeepSeek V4 (effort high/max)",
    baseURL: SF,
    model: "deepseek-ai/DeepSeek-V4-Pro",
    apiKey: "sk-siliconflow-segredo-123456",
    enableThinking: true,
    effort: "high",
  },
  {
    name: "gateway SiliconFlow com DeepSeek antigo (sem effort)",
    baseURL: SF,
    model: "deepseek-ai/DeepSeek-V3",
    apiKey: "sk-siliconflow-segredo-123456",
    enableThinking: true,
  },
  {
    name: "gateway SiliconFlow com GLM-5.4 (sem effort)",
    baseURL: SF,
    model: "Pro/zai-org/GLM-5.4",
    apiKey: "sk-siliconflow-segredo-123456",
    enableThinking: true,
  },
  {
    name: "gateway SiliconFlow com GLM-5.2 (effort high/max)",
    baseURL: SF,
    model: "Pro/zai-org/GLM-5.2",
    apiKey: "sk-siliconflow-segredo-123456",
    enableThinking: true,
    effort: "high",
  },
  {
    name: "gateway Alibaba Model Studio com GLM-5.4 (effort high/max)",
    baseURL: ALI,
    model: "glm-5.4",
    apiKey: "sk-qwen-segredo-123456",
    tokenParam: "max_completion_tokens",
    enableThinking: true,
    effort: "high",
  },
  {
    name: "gateway Alibaba Model Studio com GLM-5.1 (effort xhigh)",
    baseURL: ALI,
    model: "glm-5.1",
    apiKey: "sk-qwen-segredo-123456",
    tokenParam: "max_completion_tokens",
    enableThinking: true,
    effort: "high",
  },
  {
    name: "Qwen3.5-Omni no Alibaba Model Studio (sem thinking/effort)",
    baseURL: ALI,
    model: "qwen3.5-omni",
    apiKey: "sk-qwen-segredo-123456",
    tokenParam: "max_completion_tokens",
  },
  {
    name: "gateway Alibaba Model Studio com nome genérico (família pelo modelo)",
    baseURL: ALI,
    model: "auto",
    apiKey: "sk-qwen-segredo-123456",
    tokenParam: "max_completion_tokens",
  },
];

describe("checkProvider nas quatro famílias e gateways", () => {
  for (const c of FAMILY_CASES) {
    test(`${c.name}: envia o thinking da família, o effort mapeado e o limite de saída 16`, async () => {
      const provider = scripted([okResponse()]);
      const check = await checkProvider({ baseURL: c.baseURL, apiKey: c.apiKey, model: c.model }, provider.fetchImpl);
      const tokenParam = c.tokenParam ?? "max_tokens";
      const otherTokenParam = tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens";

      expect(check).toEqual({ ok: true, message: `Conexão ok: o modelo ${c.model} respondeu.` });
      expect(provider.calls).toHaveLength(1);
      const call = provider.calls[0]!;
      expect(call.url).toBe(`${c.baseURL}/chat/completions`);
      expect(call.method).toBe("POST");
      expect(call.headers).toMatchObject({
        Authorization: `Bearer ${c.apiKey}`,
        "Content-Type": "application/json",
      });
      expect(call.body).toMatchObject({
        model: c.model,
        messages: [{ role: "user", content: CHECK_PROMPT }],
      });
      expect(call.body[tokenParam]).toBe(16);
      expectAbsent(call.body, [otherTokenParam, "preserve_thinking", "clear_thinking", "thinking_budget"]);
      expect(call.body.thinking).toEqual(c.thinking);
      expect(call.body.enable_thinking).toBe(c.enableThinking);
      expect(call.body.reasoning_effort).toBe(c.effort);
      // O check é um pedido mínimo: não precisa dos flags que preservam o histórico do turno.
      expectAbsent(call.body, ["preserve_thinking", "clear_thinking"]);
    });
  }

  test("o endereço base com barra final não duplica a barra", async () => {
    const provider = scripted([okResponse()]);
    await checkProvider(
      { baseURL: `${DS}/`, apiKey: "sk-deepseek-segredo-123456", model: "deepseek-v4.1-flash" },
      provider.fetchImpl
    );
    expect(provider.calls[0]!.url).toBe(`${DS}/chat/completions`);
  });

  test("endpoint OpenAI-compatible genérico não recebe parâmetro de raciocínio", async () => {
    const provider = scripted([okResponse()]);
    const check = await checkProvider(
      { baseURL: GENERIC, apiKey: "sk-generico-segredo-123456", model: "modelo-generico" },
      provider.fetchImpl
    );
    expect(check.ok).toBe(true);
    expect(provider.calls[0]!.body).toEqual({
      model: "modelo-generico",
      messages: [{ role: "user", content: CHECK_PROMPT }],
      max_tokens: 16,
    });
  });

  test("modelos thinking-only recebem thinking habilitado no check (não tenta desligar)", async () => {
    const cases: { baseURL: string; model: string; expected: Record<string, unknown> }[] = [
      { baseURL: ZHIPU, model: "glm-5.4", expected: { thinking: { type: "enabled" }, reasoning_effort: "high" } },
      { baseURL: ZHIPU, model: "glm-5.3", expected: { thinking: { type: "enabled" }, reasoning_effort: "high" } },
      { baseURL: ALI, model: "qwen3.8-2.4t", expected: { enable_thinking: true, reasoning_effort: "high" } },
      { baseURL: ALI, model: "qwen3.7-max-preview", expected: { enable_thinking: true, reasoning_effort: "high" } },
      { baseURL: ALI, model: "qwen3.7-max-2026-05-17", expected: { enable_thinking: true, reasoning_effort: "high" } },
      { baseURL: DS, model: "deepseek-r1", expected: { thinking: { type: "enabled" }, reasoning_effort: "high" } },
    ];
    for (const c of cases) {
      const provider = scripted([okResponse()]);
      const check = await checkProvider({ baseURL: c.baseURL, apiKey: TEST_KEY, model: c.model }, provider.fetchImpl);
      expect(check.ok).toBe(true);
      const body = provider.calls[0]!.body;
      expect(body).toMatchObject(c.expected);
      const tokenParam = c.baseURL === ALI ? "max_completion_tokens" : "max_tokens";
      expect(body[tokenParam]).toBe(16);
      expectAbsent(body, [tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens"]);
      expectAbsent(body, ["preserve_thinking", "clear_thinking"]);
    }
  });
});

describe("checkProvider: fallback de parâmetros recusados pelo gateway", () => {
  for (const model of ["Qwen/Qwen3.8-Max", "Pro/zai-org/GLM-5.4", "Pro/zai-org/GLM-4.7"]) {
    test(`SiliconFlow recusa enable_thinking (${model}): primeiro corpo sem effort, repete sem reasoning e ok com nota`, async () => {
      const provider = scripted([refusalResponse("Unsupported parameter: enable_thinking"), okResponse()]);
      const check = await checkProvider({ baseURL: SF, apiKey: TEST_KEY, model }, provider.fetchImpl);

      expect(check.ok).toBe(true);
      expect(check.status).toBeUndefined();
      expect(check.message).toContain(`Conexão ok: o modelo ${model} respondeu.`);
      expect(check.message).toContain("recusa");
      expect(check.message).toContain("sem eles");
      expect(provider.calls).toHaveLength(2);
      // Nenhum desses modelos recebe reasoning_effort no SiliconFlow.
      expect(provider.calls[0]!.body).toMatchObject({ enable_thinking: true, max_tokens: 16 });
      expectAbsent(provider.calls[0]!.body, ["reasoning_effort", "thinking"]);
      expect(provider.calls[1]!.body).toMatchObject({ model, max_tokens: 16 });
      expectAbsent(provider.calls[1]!.body, REASONING_KEYS);
    });
  }

  test("SiliconFlow recusa reasoning_effort no DeepSeek V4: repete sem enable_thinking nem reasoning_effort", async () => {
    const provider = scripted([refusalResponse("Unsupported parameter: reasoning_effort"), okResponse()]);
    const check = await checkProvider(
      { baseURL: SF, apiKey: TEST_KEY, model: "deepseek-ai/DeepSeek-V4-Pro" },
      provider.fetchImpl
    );

    expect(check.ok).toBe(true);
    expect(check.message).toContain("Conexão ok: o modelo deepseek-ai/DeepSeek-V4-Pro respondeu.");
    expect(check.message).toContain("recusa");
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]!.body).toMatchObject({ enable_thinking: true, reasoning_effort: "high" });
    expectAbsent(provider.calls[1]!.body, REASONING_KEYS);
    expect(provider.calls[1]!.body.max_tokens).toBe(16);
  });

  test("recusa de thinking na API oficial do MiMo repete sem thinking e mantém max_completion_tokens", async () => {
    const provider = scripted([refusalResponse("Unsupported parameter: thinking"), okResponse()]);
    const check = await checkProvider({ baseURL: MIMO, apiKey: TEST_KEY, model: "mimo-v2.6-pro" }, provider.fetchImpl);

    expect(check.ok).toBe(true);
    expect(check.message).toContain("Conexão ok: o modelo mimo-v2.6-pro respondeu.");
    expect(check.message).toContain("recusa");
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]!.body).toMatchObject({ max_completion_tokens: 16, thinking: { type: "enabled" } });
    expectAbsent(provider.calls[0]!.body, ["max_tokens", "reasoning_effort"]);
    expect(provider.calls[1]!.body).toMatchObject({ max_completion_tokens: 16 });
    expectAbsent(provider.calls[1]!.body, [...REASONING_KEYS, "max_tokens"]);
  });

  test("modelo genérico que recusa thinking não dispara fallback de raciocínio (nada foi enviado)", async () => {
    const provider = scripted([refusalResponse("Unsupported parameter: thinking"), okResponse()]);
    const check = await checkProvider(
      { baseURL: GENERIC, apiKey: "sk-generico-segredo-123456", model: "modelo-generico" },
      provider.fetchImpl
    );

    expect(provider.calls).toHaveLength(1);
    expect(check).toMatchObject({ ok: false, status: 400 });
    expect(check.message).toContain("Unsupported parameter: thinking");
  });

  test("MiMo que recusa max_completion_tokens repete com max_tokens e mantém o thinking", async () => {
    const provider = scripted([
      refusalResponse("Unsupported parameter: 'max_completion_tokens' is not supported with this model. Use 'max_tokens' instead."),
      okResponse(),
    ]);
    const check = await checkProvider({ baseURL: MIMO, apiKey: TEST_KEY, model: "mimo-v2.6-pro" }, provider.fetchImpl);

    expect(check.ok).toBe(true);
    expect(check.message).toContain("Conexão ok: o modelo mimo-v2.6-pro respondeu.");
    expect(check.message).toContain("não aceita");
    expect(check.message).toContain("max_completion_tokens");
    expect(check.message).toContain("max_tokens");
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]!.body).toMatchObject({ max_completion_tokens: 16, thinking: { type: "enabled" } });
    expectAbsent(provider.calls[0]!.body, ["max_tokens"]);
    const retry = provider.calls[1]!.body;
    expect(retry.max_tokens).toBe(16);
    expect(Object.keys(retry)).not.toContain("max_completion_tokens");
    expect(retry.thinking).toEqual({ type: "enabled" });
  });

  test("Alibaba Model Studio que recusa max_completion_tokens repete com max_tokens e preserva thinking/effort", async () => {
    const provider = scripted([
      refusalResponse("Unsupported parameter: 'max_completion_tokens' is not supported with this model. Use 'max_tokens' instead."),
      okResponse(),
    ]);
    const check = await checkProvider({ baseURL: ALI, apiKey: TEST_KEY, model: "qwen4-max" }, provider.fetchImpl);

    expect(check.ok).toBe(true);
    expect(check.message).toContain("Conexão ok: o modelo qwen4-max respondeu.");
    expect(check.message).toContain("max_completion_tokens");
    expect(check.message).toContain("max_tokens");
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]!.body).toMatchObject({
      max_completion_tokens: 16,
      enable_thinking: true,
      reasoning_effort: "high",
    });
    expectAbsent(provider.calls[0]!.body, ["max_tokens"]);
    const retry = provider.calls[1]!.body;
    expect(retry.max_tokens).toBe(16);
    expectAbsent(retry, ["max_completion_tokens"]);
    expect(retry.enable_thinking).toBe(true);
    expect(retry.reasoning_effort).toBe("high");
  });

  test("endpoint genérico que exige max_completion_tokens também é ajustado", async () => {
    const provider = scripted([refusalResponse("Unsupported parameter: max_tokens; use max_completion_tokens"), okResponse()]);
    const check = await checkProvider(
      { baseURL: GENERIC, apiKey: "sk-generico-segredo-123456", model: "modelo-generico" },
      provider.fetchImpl
    );

    expect(check.ok).toBe(true);
    expect(check.message).toContain("max_completion_tokens");
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]!.body.max_tokens).toBe(16);
    expect(provider.calls[1]!.body.max_completion_tokens).toBe(16);
    expect(Object.keys(provider.calls[1]!.body)).not.toContain("max_tokens");
  });

  test("gateway que recusa thinking e depois max_tokens ajusta os dois e retorna ok com as duas notas", async () => {
    const provider = scripted([
      refusalResponse("Unsupported parameter: enable_thinking"),
      refusalResponse("Unsupported parameter: max_tokens; use max_completion_tokens"),
      okResponse(),
    ]);
    const check = await checkProvider(
      { baseURL: SF, apiKey: TEST_KEY, model: "deepseek-ai/DeepSeek-V4-Pro" },
      provider.fetchImpl
    );

    expect(check.ok).toBe(true);
    expect(check.message).toContain("Conexão ok: o modelo deepseek-ai/DeepSeek-V4-Pro respondeu.");
    expect(check.message).toContain("recusa");
    expect(check.message).toContain("max_completion_tokens");
    expect(provider.calls).toHaveLength(3);
    expectAbsent(provider.calls[1]!.body, REASONING_KEYS);
    expect(provider.calls[1]!.body.max_tokens).toBe(16);
    const last = provider.calls[2]!.body;
    expectAbsent(last, REASONING_KEYS);
    expect(last.max_completion_tokens).toBe(16);
    expect(Object.keys(last)).not.toContain("max_tokens");
  });

  test("MiMo que recusa thinking e depois max_completion_tokens termina com max_tokens e as duas notas", async () => {
    const provider = scripted([
      refusalResponse("Unsupported parameter: thinking"),
      refusalResponse("Unsupported parameter: max_completion_tokens; use max_tokens"),
      okResponse(),
    ]);
    const check = await checkProvider({ baseURL: MIMO, apiKey: TEST_KEY, model: "mimo-v2.6-pro" }, provider.fetchImpl);

    expect(check.ok).toBe(true);
    expect(check.message).toContain("Conexão ok: o modelo mimo-v2.6-pro respondeu.");
    expect(check.message).toContain("recusa");
    expect(check.message).toContain("não aceita");
    expect(check.message).toContain("max_completion_tokens");
    expect(provider.calls).toHaveLength(3);
    expect(provider.calls[0]!.body).toMatchObject({ max_completion_tokens: 16, thinking: { type: "enabled" } });
    expectAbsent(provider.calls[1]!.body, REASONING_KEYS);
    expect(provider.calls[1]!.body.max_completion_tokens).toBe(16);
    const last = provider.calls[2]!.body;
    expectAbsent(last, REASONING_KEYS);
    expect(last.max_tokens).toBe(16);
    expect(Object.keys(last)).not.toContain("max_completion_tokens");
  });

  test("400 de valor grande não é confundido com recusa do nome do parâmetro de tokens", async () => {
    const cases: { baseURL: string; model: string; message: string }[] = [
      { baseURL: MIMO, model: "mimo-v2.6-pro", message: "max_completion_tokens is too large: maximum is 8192" },
      { baseURL: ALI, model: "qwen4-max", message: "max_completion_tokens is too large: maximum is 8192" },
    ];
    for (const c of cases) {
      const provider = scripted([refusalResponse(c.message, 400), okResponse()]);
      const check = await checkProvider({ baseURL: c.baseURL, apiKey: TEST_KEY, model: c.model }, provider.fetchImpl);
      expect(provider.calls).toHaveLength(1);
      expect(check).toMatchObject({ ok: false, status: 400 });
      expect(check.message).toContain("too large");
    }
  });
});

describe("checkProvider: falha não é mascarada como fallback", () => {
  const targets = [
    { label: "SiliconFlow/Qwen", baseURL: SF, model: "Qwen/Qwen3.8-Max" },
    { label: "MiMo oficial", baseURL: MIMO, model: "mimo-v2.6-pro" },
  ];
  for (const target of targets) {
    for (const status of [401, 403, 404, 500] as const) {
      test(`${target.label}: HTTP ${status} citando thinking/effort/max_tokens não repete e não vaza a chave`, async () => {
        const key = "sk-erro-segredo-123456";
        const trap = `Invalid API key ${key}: Unsupported parameter thinking, reasoning_effort, max_tokens, max_completion_tokens`;
        const provider = scripted([refusalResponse(trap, status), okResponse()]);
        const check = await checkProvider({ baseURL: target.baseURL, apiKey: key, model: target.model }, provider.fetchImpl);

        expect(provider.calls).toHaveLength(1);
        expect(check.ok).toBe(false);
        expect(check.status).toBe(status);
        expect(check.message).toContain(`O provedor respondeu ${status}:`);
        expect(check.message).toContain("***");
        expect(check.message).not.toContain(key);
      });
    }
  }

  test("erro de rede devolve ok:false, não tenta fallback e não vaza a chave", async () => {
    const key = "sk-rede-segredo-123456";
    let calls = 0;
    const failing = (async () => {
      calls++;
      throw new Error(`falha de rede com ${key}`);
    }) as unknown as typeof fetch;

    const check = await checkProvider({ baseURL: SF, apiKey: key, model: "Qwen/Qwen3.8-Max" }, failing);

    expect(calls).toBe(1);
    expect(check.ok).toBe(false);
    expect(check.status).toBeUndefined();
    expect(check.message).toContain("Não consegui conectar:");
    expect(check.message).toContain("***");
    expect(check.message).not.toContain(key);
  });

  test("timeout devolve mensagem clara em pt-BR e não vaza a chave", async () => {
    const key = "sk-timeout-segredo-123456";
    let calls = 0;
    const timeout = (async () => {
      calls++;
      throw Object.assign(new Error(`demorou demais: ${key}`), { name: "TimeoutError" });
    }) as unknown as typeof fetch;

    const check = await checkProvider({ baseURL: DS, apiKey: key, model: "deepseek-v4.1-flash" }, timeout);

    expect(calls).toBe(1);
    expect(check).toEqual({ ok: false, message: "Não consegui conectar: o provedor não respondeu a tempo" });
    expect(check.message).not.toContain(key);
  });

  test("400 sem relação com parâmetros conhecidos retorna falha com o motivo do provedor", async () => {
    const provider = scripted([refusalResponse("modelo não encontrado", 400), okResponse()]);
    const check = await checkProvider({ baseURL: ZHIPU, apiKey: TEST_KEY, model: "glm-5.4" }, provider.fetchImpl);

    expect(provider.calls).toHaveLength(1);
    expect(check).toMatchObject({ ok: false, status: 400 });
    expect(check.message).toContain("modelo não encontrado");
  });
});

describe("parâmetros de preservação, effort e tokens que o turno real envia", () => {
  test("preserve_thinking/clear_thinking só vão com o thinking ligado e o histórico preservado", () => {
    // Qwen no Alibaba Model Studio: preserve_thinking para as gerações atuais.
    expect(thinkingFieldsFor(ALI, "qwen4-max", "high")).toEqual({ enable_thinking: true, preserve_thinking: true });
    expect(thinkingFieldsFor(ALI, "qwen3.8-max", "high")).toEqual({ enable_thinking: true, preserve_thinking: true });
    expect(thinkingFieldsFor(ALI, "qwen3.7-max-preview", "high")).toEqual({
      enable_thinking: true,
      preserve_thinking: true,
    });
    expect(thinkingFieldsFor(ALI, "qwen3-max", "high")).toEqual({ enable_thinking: true });
    expect(thinkingFieldsFor(ALI, "qwen4-max", "none")).toEqual({ enable_thinking: false });
    expect(thinkingFieldsFor(ALI, "qwen3.8-2.4t", "high")).toEqual({ enable_thinking: true, preserve_thinking: true });

    // GLM no Zhipu: clear_thinking: false dentro do objeto thinking; desligar quando o modelo aceita.
    expect(thinkingFieldsFor(ZHIPU, "glm-5.4", "high")).toEqual({ thinking: { type: "enabled", clear_thinking: false } });
    expect(thinkingFieldsFor(ZHIPU, "glm-5.3", "high")).toEqual({ thinking: { type: "enabled", clear_thinking: false } });
    expect(thinkingFieldsFor(ZHIPU, "glm-5.4", "none")).toEqual({});
    expect(thinkingFieldsFor(ZHIPU, "glm-4.6", "none")).toEqual({ thinking: { type: "disabled" } });

    // GLM no Alibaba Model Studio: enable_thinking + clear_thinking; GLM-5.4 não desliga.
    expect(thinkingFieldsFor(ALI, "glm-5.4", "high")).toEqual({ enable_thinking: true, clear_thinking: false });
    expect(thinkingFieldsFor(ALI, "glm-5.3", "high")).toEqual({ enable_thinking: true, clear_thinking: false });
    expect(thinkingFieldsFor(ALI, "glm-5.4", "none")).toEqual({});

    // Gateways: SiliconFlow controla o thinking com enable_thinking, sem flags de preservação.
    expect(thinkingFieldsFor(SF, "Qwen/Qwen3.8-Max", "high")).toEqual({ enable_thinking: true });
    expect(thinkingFieldsFor(SF, "deepseek-ai/DeepSeek-V4-Pro", "high")).toEqual({ enable_thinking: true });
    expect(thinkingFieldsFor(SF, "Pro/zai-org/GLM-5.4", "high")).toEqual({ enable_thinking: true });
    expect(thinkingFieldsFor(SF, "Qwen/Qwen3.8-Max", "none")).toEqual({ enable_thinking: false });
    expect(thinkingFieldsFor(SF, "deepseek-ai/DeepSeek-V4-Pro", "none")).toEqual({ enable_thinking: false });

    // DeepSeek e MiMo oficiais: objeto thinking.
    expect(thinkingFieldsFor(DS, "deepseek-v4.1-flash", "high")).toEqual({ thinking: { type: "enabled" } });
    expect(thinkingFieldsFor(DS, "deepseek-v4.1-flash", "none")).toEqual({ thinking: { type: "disabled" } });
    expect(thinkingFieldsFor(MIMO, "mimo-v2.6-pro", "high")).toEqual({ thinking: { type: "enabled" } });
    expect(thinkingFieldsFor(MIMO, "mimo-v2.6-pro", "none")).toEqual({ thinking: { type: "disabled" } });

    // O check e o sampling pedem includePreserve: false; preserveThinking: false também omite os flags.
    expect(thinkingFieldsFor(ALI, "qwen4-max", "high", { includePreserve: false })).toEqual({ enable_thinking: true });
    expect(thinkingFieldsFor(ZHIPU, "glm-5.4", "high", { includePreserve: false })).toEqual({
      thinking: { type: "enabled" },
    });
    expect(thinkingFieldsFor(ALI, "qwen4-max", "high", { preserveThinking: false })).toEqual({ enable_thinking: true });
    expect(thinkingFieldsFor(ZHIPU, "glm-5.4", "high", { preserveThinking: false })).toEqual({
      thinking: { type: "enabled" },
    });
  });

  test("GLM-4.7 não é thinking-only: desliga e liga em cada endpoint, sem reasoning_effort", () => {
    expect(canDisableThinking("glm-4.7")).toBe(true);
    expect(canDisableThinking("Pro/zai-org/GLM-4.7")).toBe(true);

    expect(thinkingFieldsFor(ZHIPU, "glm-4.7", "none")).toEqual({ thinking: { type: "disabled" } });
    expect(thinkingFieldsFor(ALI, "glm-4.7", "none")).toEqual({ enable_thinking: false });
    expect(thinkingFieldsFor(SF, "Pro/zai-org/GLM-4.7", "none")).toEqual({ enable_thinking: false });

    // Zhipu liga com clear_thinking dentro do objeto; Alibaba/SF ligam sem clear_thinking (só GLM-5.x).
    expect(thinkingFieldsFor(ZHIPU, "glm-4.7", "high")).toEqual({ thinking: { type: "enabled", clear_thinking: false } });
    expect(thinkingFieldsFor(ALI, "glm-4.7", "high")).toEqual({ enable_thinking: true });
    expect(thinkingFieldsFor(SF, "Pro/zai-org/GLM-4.7", "high")).toEqual({ enable_thinking: true });

    expect(reasoningEffortFor(ZHIPU, "glm-4.7", "high")).toBeUndefined();
    expect(reasoningEffortFor(ALI, "glm-4.7", "high")).toBeUndefined();
    expect(reasoningEffortFor(SF, "Pro/zai-org/GLM-4.7", "high")).toBeUndefined();
    // Opções: só on/off (sem effort) e com "none" disponível.
    expect(reasoningOptions(ZHIPU, "glm-4.7")).toEqual(["none", "high"]);
    expect(reasoningOptions(ALI, "glm-4.7")).toEqual(["none", "high"]);
    expect(reasoningOptions(SF, "Pro/zai-org/GLM-4.7")).toEqual(["none", "high"]);
    expect(reasoningLabel("none", ZHIPU, "glm-4.7")).toBe("off");
    expect(reasoningLabel("high", ZHIPU, "glm-4.7")).toBe("high");
  });

  test("modelos thinking-only nunca recebem parâmetro de desligar (e não oferecem none)", () => {
    const forced: { baseURL: string; model: string; high: Record<string, unknown> }[] = [
      { baseURL: ZHIPU, model: "glm-5.4", high: { thinking: { type: "enabled", clear_thinking: false } } },
      { baseURL: ZHIPU, model: "glm-5.3", high: { thinking: { type: "enabled", clear_thinking: false } } },
      { baseURL: ZHIPU, model: "glm-5.3-flash", high: { thinking: { type: "enabled", clear_thinking: false } } },
      { baseURL: ALI, model: "qwen3.8-2.4t", high: { enable_thinking: true, preserve_thinking: true } },
      { baseURL: ALI, model: "qwen3.7-max-preview", high: { enable_thinking: true, preserve_thinking: true } },
      { baseURL: ALI, model: "qwen3.7-max-2026-05-17", high: { enable_thinking: true, preserve_thinking: true } },
      { baseURL: DS, model: "deepseek-r1", high: { thinking: { type: "enabled" } } },
    ];
    for (const f of forced) {
      expect(canDisableThinking(f.model)).toBe(false);
      expect(thinkingFieldsFor(f.baseURL, f.model, "none")).toEqual({});
      expect(thinkingFieldsFor(f.baseURL, f.model, "high", { lowered: true })).toEqual({});
      expect(thinkingFieldsFor(f.baseURL, f.model, "high")).toEqual(f.high);
      expect(reasoningOptions(f.baseURL, f.model)).not.toContain("none");
      expect(reasoningLabel("none", f.baseURL, f.model)).toBe("on (forçado)");
      expect(reasoningLabel("high", f.baseURL, f.model)).toBe("high");
    }
    // Nomes de gateway também são reconhecidos como forçados.
    expect(canDisableThinking("Pro/zai-org/GLM-5.4")).toBe(false);
    expect(canDisableThinking("Pro/zai-org/GLM-5.3")).toBe(false);
    expect(canDisableThinking("Qwen/Qwen3.8-2.4T")).toBe(false);
    expect(canDisableThinking("Qwen/Qwen3.7-Max-Preview")).toBe(false);
    expect(canDisableThinking("deepseek-ai/DeepSeek-R1")).toBe(false);

    // No SiliconFlow (sem effort documentado) o modelo forçado só oferece "high".
    expect(reasoningOptions(SF, "Pro/zai-org/GLM-5.4")).toEqual(["high"]);
    expect(reasoningOptions(SF, "Qwen/Qwen3.8-2.4T")).toEqual(["high"]);
  });

  test("qwen3.5-omni não recebe thinking nem effort", () => {
    for (const baseURL of [ALI, SF]) {
      expect(thinkingFieldsFor(baseURL, "qwen3.5-omni", "high")).toEqual({});
      expect(thinkingFieldsFor(baseURL, "qwen3.5-omni", "none")).toEqual({});
      expect(reasoningEffortFor(baseURL, "qwen3.5-omni", "high")).toBeUndefined();
      expect(reasoningEffortFor(baseURL, "qwen3.5-omni", "ultra")).toBeUndefined();
      expect(reasoningOptions(baseURL, "qwen3.5-omni")).toEqual(["none"]);
      expect(reasoningLabel("none", baseURL, "qwen3.5-omni")).toBe("off");
      expect(reasoningLabel("high", baseURL, "qwen3.5-omni")).toBe("off");
    }
    // Também pelo nome com prefixo de gateway no SiliconFlow.
    expect(thinkingFieldsFor(SF, "Qwen/Qwen3.5-Omni", "high")).toEqual({});
    expect(reasoningEffortFor(SF, "Qwen/Qwen3.5-Omni", "high")).toBeUndefined();
    expect(reasoningOptions(SF, "Qwen/Qwen3.5-Omni")).toEqual(["none"]);
  });

  test("reasoning_effort é mapeado por endpoint e modelo", () => {
    // DeepSeek oficial: medium→high, ultra→max.
    expect(reasoningEffortFor(DS, "deepseek-v4.1-flash", "low")).toBe("low");
    expect(reasoningEffortFor(DS, "deepseek-v4.1-flash", "medium")).toBe("high");
    expect(reasoningEffortFor(DS, "deepseek-v4.1-flash", "high")).toBe("high");
    expect(reasoningEffortFor(DS, "deepseek-v4.1-flash", "max")).toBe("max");
    expect(reasoningEffortFor(DS, "deepseek-v4.1-flash", "ultra")).toBe("max");
    expect(reasoningEffortFor(DS, "deepseek-v4.1-flash", "none")).toBeUndefined();

    // MiMo: on/off apenas, nunca effort.
    for (const level of ["low", "medium", "high", "max", "ultra", "none"] as const) {
      expect(reasoningEffortFor(MIMO, "mimo-v2.6-pro", level)).toBeUndefined();
    }

    // Zhipu: GLM-5.4/5.3/5.2 recebem; GLM-4.6/4.7/5/5.1 não.
    expect(reasoningEffortFor(ZHIPU, "glm-5.4", "low")).toBe("low");
    expect(reasoningEffortFor(ZHIPU, "glm-5.4", "medium")).toBe("high");
    expect(reasoningEffortFor(ZHIPU, "glm-5.4", "high")).toBe("high");
    expect(reasoningEffortFor(ZHIPU, "glm-5.4", "max")).toBe("max");
    expect(reasoningEffortFor(ZHIPU, "glm-5.4", "ultra")).toBe("max");
    expect(reasoningEffortFor(ZHIPU, "glm-5.4", "none")).toBeUndefined();
    expect(reasoningEffortFor(ZHIPU, "glm-5.3", "high")).toBe("high");
    expect(reasoningEffortFor(ZHIPU, "glm-5.2", "high")).toBe("high");
    for (const model of ["glm-4.6", "glm-4.7", "glm-5", "glm-5.1"]) {
      expect(reasoningEffortFor(ZHIPU, model, "high")).toBeUndefined();
    }

    // Alibaba: Qwen/DeepSeek/GLM-5.x recebem; GLM-5.1 usa xhigh no topo.
    expect(reasoningEffortFor(ALI, "qwen4-max", "high")).toBe("high");
    expect(reasoningEffortFor(ALI, "qwen4-max", "max")).toBe("max");
    expect(reasoningEffortFor(ALI, "qwen4-max", "ultra")).toBe("max");
    expect(reasoningEffortFor(ALI, "qwen4-max", "none")).toBeUndefined();
    expect(reasoningEffortFor(ALI, "qwen3.8-2.4t", "high")).toBe("high");
    expect(reasoningEffortFor(ALI, "qwen3.8-max", "max")).toBe("max");
    expect(reasoningEffortFor(ALI, "qwen3.8-max", "ultra")).toBe("max");
    // qwen3.7/3.6/3.5 aceitam até xhigh; `max` cru é 400 nesses modelos (probe real).
    expect(reasoningEffortFor(ALI, "qwen3.7-max", "max")).toBe("xhigh");
    expect(reasoningEffortFor(ALI, "qwen3.7-max", "ultra")).toBe("xhigh");
    expect(reasoningEffortFor(ALI, "qwen3.7-plus", "max")).toBe("xhigh");
    expect(reasoningEffortFor(ALI, "qwen3.6-flash", "max")).toBe("xhigh");
    expect(reasoningEffortFor(ALI, "qwen3.6-flash", "ultra")).toBe("xhigh");
    expect(reasoningEffortFor(ALI, "qwen3.7-max-preview", "ultra")).toBe("xhigh");
    expect(reasoningEffortFor(ALI, "qwen3.7-max", "high")).toBe("high");
    expect(reasoningEffortFor(ALI, "qwen3.7-max", "medium")).toBe("medium");
    expect(reasoningEffortFor(ALI, "deepseek-v4.1-flash", "medium")).toBe("high");
    expect(reasoningEffortFor(ALI, "deepseek-v4.1-flash", "ultra")).toBe("max");
    expect(reasoningEffortFor(ALI, "glm-5.4", "medium")).toBe("high");
    expect(reasoningEffortFor(ALI, "glm-5.4", "max")).toBe("max");
    expect(reasoningEffortFor(ALI, "glm-5.4", "ultra")).toBe("max");
    expect(reasoningEffortFor(ALI, "glm-5.3", "high")).toBe("high");
    expect(reasoningEffortFor(ALI, "glm-5.2", "high")).toBe("high");
    expect(reasoningEffortFor(ALI, "glm-5.1", "max")).toBe("xhigh");
    expect(reasoningEffortFor(ALI, "glm-5.1", "ultra")).toBe("xhigh");
    expect(reasoningEffortFor(ALI, "glm-5.1", "medium")).toBe("high");
    expect(reasoningEffortFor(ALI, "glm-5.1", "high")).toBe("high");
    expect(reasoningEffortFor(ALI, "glm-4.6", "high")).toBeUndefined();
    expect(reasoningEffortFor(ALI, "glm-4.7", "high")).toBeUndefined();

    // SiliconFlow: Qwen não recebe; GLM só GLM-5.2; DeepSeek só V4/V4-Flash.
    for (const model of ["Qwen/Qwen3.8-Max", "Qwen/Qwen3.8-2.4T", "qwen4-max"]) {
      for (const level of ["low", "medium", "high", "max", "ultra"] as const) {
        expect(reasoningEffortFor(SF, model, level)).toBeUndefined();
      }
    }
    expect(reasoningEffortFor(SF, "Pro/zai-org/GLM-5.2", "low")).toBe("high");
    expect(reasoningEffortFor(SF, "Pro/zai-org/GLM-5.2", "medium")).toBe("high");
    expect(reasoningEffortFor(SF, "Pro/zai-org/GLM-5.2", "high")).toBe("high");
    expect(reasoningEffortFor(SF, "Pro/zai-org/GLM-5.2", "max")).toBe("max");
    expect(reasoningEffortFor(SF, "Pro/zai-org/GLM-5.2", "ultra")).toBe("max");
    expect(reasoningEffortFor(SF, "Pro/zai-org/GLM-5.4", "high")).toBeUndefined();
    expect(reasoningEffortFor(SF, "Pro/zai-org/GLM-5.3", "high")).toBeUndefined();
    expect(reasoningEffortFor(SF, "Pro/zai-org/GLM-4.7", "high")).toBeUndefined();
    expect(reasoningEffortFor(SF, "deepseek-ai/DeepSeek-V4-Pro", "low")).toBe("high");
    expect(reasoningEffortFor(SF, "deepseek-ai/DeepSeek-V4-Pro", "medium")).toBe("high");
    expect(reasoningEffortFor(SF, "deepseek-ai/DeepSeek-V4-Pro", "high")).toBe("high");
    expect(reasoningEffortFor(SF, "deepseek-ai/DeepSeek-V4-Pro", "max")).toBe("max");
    expect(reasoningEffortFor(SF, "deepseek-ai/DeepSeek-V4-Pro", "ultra")).toBe("max");
    expect(reasoningEffortFor(SF, "deepseek-ai/DeepSeek-V4-Flash", "high")).toBe("high");
    expect(reasoningEffortFor(SF, "deepseek-ai/DeepSeek-V3", "high")).toBeUndefined();
    expect(reasoningEffortFor(SF, "deepseek-chat", "high")).toBeUndefined();
    expect(reasoningEffortFor(SF, "deepseek-r1", "high")).toBeUndefined();
  });

  test("tokenParamFor: MiMo e Alibaba começam com max_completion_tokens; as demais famílias e gateways com max_tokens", () => {
    expect(tokenParamFor(MIMO, "mimo-v2.6-pro")).toBe("max_completion_tokens");
    expect(tokenParamFor("https://mimo.mi.com/v1", "mimo-v2.6-flash")).toBe("max_completion_tokens");
    // A família vem do nome do modelo (gateway) ou do endpoint MiMo com nome genérico.
    expect(tokenParamFor(SF, "mimo-v2.6-pro")).toBe("max_completion_tokens");
    expect(tokenParamFor(MIMO, "modelo")).toBe("max_completion_tokens");

    // Alibaba Model Studio deprecia max_tokens e recomenda max_completion_tokens (que conta
    // raciocínio + resposta); vale para Qwen, DeepSeek, GLM e MiMo hospedados lá.
    expect(tokenParamFor(ALI, "qwen4-max")).toBe("max_completion_tokens");
    expect(tokenParamFor(ALI, "qwen3.7-max")).toBe("max_completion_tokens");
    expect(tokenParamFor(ALI, "deepseek-v4.1-flash")).toBe("max_completion_tokens");
    expect(tokenParamFor(ALI, "glm-5.4")).toBe("max_completion_tokens");
    expect(tokenParamFor(ALI, "qwen3.5-omni")).toBe("max_completion_tokens");
    expect(tokenParamFor(ALI, "modelo")).toBe("max_completion_tokens");
    expect(tokenParamFor("https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", "qwen4-max")).toBe(
      "max_completion_tokens"
    );

    expect(tokenParamFor(DS, "deepseek-v4.1-flash")).toBe("max_tokens");
    expect(tokenParamFor(DS, "modelo")).toBe("max_tokens");
    expect(tokenParamFor(ZHIPU, "glm-5.4")).toBe("max_tokens");
    expect(tokenParamFor(SF, "Qwen/Qwen3.8-Max")).toBe("max_tokens");
    expect(tokenParamFor(SF, "deepseek-ai/DeepSeek-V4-Pro")).toBe("max_tokens");
    expect(tokenParamFor(GENERIC, "modelo-generico")).toBe("max_tokens");
  });

  test("reasoningOptions/reasoningLabel refletem forçados, GLM-4.7, Qwen no SF, MiMo e Omni", () => {
    const ALL = ["none", "low", "medium", "high", "max", "ultra"];
    expect(reasoningOptions(DS, "deepseek-v4.1-flash")).toEqual(ALL);
    expect(reasoningOptions(GENERIC, "modelo")).toEqual(ALL);
    expect(reasoningOptions(ALI, "qwen4-max")).toEqual(ALL);
    expect(reasoningOptions(ALI, "glm-5.2")).toEqual(ALL);
    expect(reasoningOptions(SF, "Pro/zai-org/GLM-5.2")).toEqual(ALL);
    expect(reasoningOptions(MIMO, "mimo-v2.6-pro")).toEqual(["none", "high"]);
    expect(reasoningOptions(SF, "Qwen/Qwen3.8-Max")).toEqual(["none", "high"]);
    expect(reasoningOptions(ALI, "glm-4.7")).toEqual(["none", "high"]);
    expect(reasoningOptions(ALI, "qwen3.8-2.4t")).toEqual(["low", "medium", "high", "max", "ultra"]);
    expect(reasoningOptions(ALI, "qwen3.7-max-preview")).toEqual(["low", "medium", "high", "max", "ultra"]);
    expect(reasoningOptions(ZHIPU, "glm-5.4")).toEqual(["low", "medium", "high", "max", "ultra"]);
    expect(reasoningOptions(DS, "deepseek-r1")).toEqual(["low", "medium", "high", "max", "ultra"]);
    expect(reasoningOptions(ALI, "qwen3.5-omni")).toEqual(["none"]);

    expect(reasoningLabel("none", DS, "deepseek-v4.1-flash")).toBe("off");
    expect(reasoningLabel("medium", DS, "deepseek-v4.1-flash")).toBe("med");
    expect(reasoningLabel("ultra", DS, "deepseek-v4.1-flash")).toBe("ultra");
    expect(reasoningLabel("none", MIMO, "mimo-v2.6-pro")).toBe("off");
    expect(reasoningLabel("high", MIMO, "mimo-v2.6-pro")).toBe("on");
    expect(reasoningLabel("none", SF, "Qwen/Qwen3.8-Max")).toBe("off");
    expect(reasoningLabel("high", SF, "Qwen/Qwen3.8-Max")).toBe("high");
    expect(reasoningLabel("none", ZHIPU, "glm-5.4")).toBe("on (forçado)");
    expect(reasoningLabel("none", ALI, "qwen3.8-2.4t")).toBe("on (forçado)");
    expect(reasoningLabel("none", ALI, "qwen3.5-omni")).toBe("off");
    expect(reasoningLabel("high", ALI, "qwen3.5-omni")).toBe("off");
  });

  test("catálogo cobre as janelas e os limites de saída atuais dos modelos chineses", () => {
    const table: [string, number, number][] = [
      ["deepseek-v4.1-flash", 1_000_000, 393_216],
      ["deepseek-ai/DeepSeek-V4-Pro", 1_000_000, 393_216],
      ["mimo-v2.6-pro", 1_000_000, 131_072],
      ["qwen4-max", 1_000_000, 262_144],
      ["qwen3.8-max", 1_000_000, 131_072],
      ["Qwen/Qwen3.8-Max", 1_000_000, 131_072],
      ["qwen3.7-max-preview", 1_000_000, 131_072],
      ["qwen3.6-max", 1_000_000, 65_536],
      ["qwen3.5-max", 1_000_000, 65_536],
      ["qwen3.5-omni", 262_144, 65_536],
      ["qwen3-omni", 65_536, 16_384],
      ["qwen3-max", 131_072, 32_768],
      ["glm-5.4", 1_000_000, 131_072],
      ["glm-5.3", 1_000_000, 131_072],
      ["glm-5.2", 1_000_000, 131_072],
      ["Pro/zai-org/GLM-5.4", 1_000_000, 131_072],
      ["glm-4.7", 200_000, 131_072],
      ["GLM-4.6", 200_000, 131_072],
    ];
    for (const [model, window, output] of table) {
      expect(contextWindowFor(model)).toBe(window);
      expect(maxOutputFor(model)).toBe(output);
    }
    expect(contextWindowFor("modelo-desconhecido")).toBeUndefined();
    expect(maxOutputFor("modelo-desconhecido")).toBeUndefined();
    // qwen4-max: 262144 com thinking ligado e 131072 quando o thinking é desligado.
    expect(maxOutputFor("qwen4-max")).toBe(262_144);
    expect(maxOutputFor("qwen4-max", { thinking: true })).toBe(262_144);
    expect(maxOutputFor("qwen4-max", { thinking: false })).toBe(131_072);
    expect(maxOutputFor("qwen3.8-max", { thinking: false })).toBe(131_072);
  });
});

describe("doctor com as quatro famílias", () => {
  const ENV_NAMES = [
    "SILICONFLOWER_API_KEY",
    "SILICONFLOWER_BASE_URL",
    "SILICONFLOWER_MODEL",
    "SILICONFLOWER_NO_UPDATE_CHECK",
  ];
  let cwd: string;
  let savedConfig: string | undefined;
  const savedEnv = new Map<string, string | undefined>();
  const find = (report: DoctorReport, id: string) => report.checks.find((check) => check.id === id)!;

  beforeAll(() => {
    // O config.json fica na pasta de dados temporária de tests/setup.ts: deixe-o como estava.
    savedConfig = existsSync(configFile()) ? readFileSync(configFile(), "utf8") : undefined;
    for (const name of ENV_NAMES) savedEnv.set(name, process.env[name]);
  });

  afterAll(() => {
    if (savedConfig === undefined) rmSync(configFile(), { force: true });
    else writeFileSync(configFile(), savedConfig);
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "sf-chineses-doctor-"));
    for (const name of ENV_NAMES) delete process.env[name];
    // A checagem de atualização tem testes próprios: não deixe os outros casos irem à rede.
    process.env.SILICONFLOWER_NO_UPDATE_CHECK = "1";
    rmSync(configFile(), { force: true });
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(getWorkspaceDataDir(cwd), { recursive: true, force: true });
  });

  function writeConfig(config: unknown): void {
    mkdirSync(dirname(configFile()), { recursive: true });
    writeFileSync(configFile(), JSON.stringify(config));
  }

  for (const c of FAMILY_CASES) {
    test(`${c.name}: check do provedor chega ao checkProvider e reporta ok`, async () => {
      writeConfig({ baseURL: c.baseURL, apiKey: c.apiKey, model: c.model, reasoning: "high", mcpServers: {} });
      const provider = scripted([okResponse()]);
      const report = await runDoctor({ cwd, fetchImpl: provider.fetchImpl });
      const tokenParam = c.tokenParam ?? "max_tokens";

      expect(report.ok).toBe(true);
      const check = find(report, "provider");
      expect(check.status).toBe("ok");
      expect(check.detail).toBe(`Conexão ok: o modelo ${c.model} respondeu.`);
      expect(provider.calls).toHaveLength(1);
      expect(provider.calls[0]!.url).toBe(`${c.baseURL}/chat/completions`);
      const body = provider.calls[0]!.body;
      expect(body.model).toBe(c.model);
      expect(body[tokenParam]).toBe(16);
      expectAbsent(body, [tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens"]);
      expect(body.thinking).toEqual(c.thinking);
      expect(body.enable_thinking).toBe(c.enableThinking);
      expect(body.reasoning_effort).toBe(c.effort);
      expect(formatDoctorReport(report)).toContain(`[ok]    Provedor de IA: Conexão ok: o modelo ${c.model} respondeu.`);
    }, 60_000);
  }

  test("reporta ok com nota quando o gateway recusa enable_thinking (sem effort no primeiro corpo)", async () => {
    const key = "sk-doctor-siliconflow-segredo-123456";
    writeConfig({ baseURL: SF, apiKey: key, model: "Qwen/Qwen3.8-Max", reasoning: "high" });
    const provider = scripted([refusalResponse("Unsupported parameter: enable_thinking"), okResponse()]);
    const report = await runDoctor({ cwd, fetchImpl: provider.fetchImpl });

    expect(report.ok).toBe(true);
    const check = find(report, "provider");
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("Conexão ok: o modelo Qwen/Qwen3.8-Max respondeu.");
    expect(check.detail).toContain("recusa");
    expect(check.detail).toContain("sem eles");
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]!.body).toMatchObject({ enable_thinking: true, max_tokens: 16 });
    expectAbsent(provider.calls[0]!.body, ["reasoning_effort", "thinking"]);
    expectAbsent(provider.calls[1]!.body, REASONING_KEYS);
    const text = formatDoctorReport(report);
    expect(text).toContain("Provedor de IA: Conexão ok");
    expect(text).toContain("recusa");
    expect(text).not.toContain(key);
  }, 60_000);

  test("reporta ok com nota quando o provedor recusa max_completion_tokens e o agente usa max_tokens (Alibaba/Qwen)", async () => {
    const key = "sk-doctor-alibaba-segredo-123456";
    writeConfig({ baseURL: ALI, apiKey: key, model: "qwen4-max", reasoning: "high" });
    const provider = scripted([
      refusalResponse("Unsupported parameter: 'max_completion_tokens' is not supported with this model. Use 'max_tokens' instead."),
      okResponse(),
    ]);
    const report = await runDoctor({ cwd, fetchImpl: provider.fetchImpl });

    expect(report.ok).toBe(true);
    const check = find(report, "provider");
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("Conexão ok: o modelo qwen4-max respondeu.");
    expect(check.detail).toContain("max_completion_tokens");
    expect(check.detail).toContain("max_tokens");
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]!.body).toMatchObject({
      max_completion_tokens: 16,
      enable_thinking: true,
      reasoning_effort: "high",
    });
    expectAbsent(provider.calls[0]!.body, ["max_tokens"]);
    const retry = provider.calls[1]!.body;
    expect(retry.max_tokens).toBe(16);
    expectAbsent(retry, ["max_completion_tokens"]);
    expect(retry.enable_thinking).toBe(true);
    expect(retry.reasoning_effort).toBe("high");
    expect(formatDoctorReport(report)).toContain("max_completion_tokens");
  }, 60_000);

  test("reporta ok com nota quando o MiMo recusa max_completion_tokens e o agente usa max_tokens", async () => {
    const key = "sk-doctor-mimo-segredo-123456";
    writeConfig({ baseURL: MIMO, apiKey: key, model: "mimo-v2.6-pro", reasoning: "high" });
    const provider = scripted([
      refusalResponse("Unsupported parameter: 'max_completion_tokens' is not supported with this model. Use 'max_tokens' instead."),
      okResponse(),
    ]);
    const report = await runDoctor({ cwd, fetchImpl: provider.fetchImpl });

    expect(report.ok).toBe(true);
    const check = find(report, "provider");
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("Conexão ok: o modelo mimo-v2.6-pro respondeu.");
    expect(check.detail).toContain("não aceita");
    expect(check.detail).toContain("max_tokens");
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]!.body).toMatchObject({ max_completion_tokens: 16, thinking: { type: "enabled" } });
    const retry = provider.calls[1]!.body;
    expect(retry.max_tokens).toBe(16);
    expectAbsent(retry, ["max_completion_tokens"]);
    expect(retry.thinking).toEqual({ type: "enabled" });
    expect(formatDoctorReport(report)).toContain("não aceita");
  }, 60_000);

  for (const [status, hint] of [
    [401, "chave de API"],
    [500, "O problema está no provedor"],
  ] as const) {
    test(`HTTP ${status} vira falha com dica e a chave não chega ao relatório`, async () => {
      const key = "sk-doctor-erro-segredo-123456";
      writeConfig({ baseURL: ZHIPU, apiKey: key, model: "glm-5.4", reasoning: "high" });
      const trap = `erro ${key}: Unsupported parameter thinking, reasoning_effort, max_tokens, max_completion_tokens`;
      const provider = scripted([refusalResponse(trap, status)]);
      const report = await runDoctor({ cwd, fetchImpl: provider.fetchImpl });

      expect(report.ok).toBe(false);
      expect(provider.calls).toHaveLength(1);
      const check = find(report, "provider");
      expect(check.status).toBe("fail");
      expect(check.detail).toContain(`O provedor respondeu ${status}:`);
      expect(check.hint).toContain(hint);
      const text = formatDoctorReport(report);
      expect(text).toContain("***");
      expect(text).not.toContain(key);
    }, 60_000);
  }

  test("--offline não chama rede: nem o provedor nem a atualização", async () => {
    writeConfig({ baseURL: DS, apiKey: "sk-doctor-offline-segredo-123456", model: "deepseek-v4.1-flash", reasoning: "high" });
    // Sem o interruptor de atualização: quem precisa segurar a rede é o --offline.
    delete process.env.SILICONFLOWER_NO_UPDATE_CHECK;
    let calls = 0;
    const spy = (async () => {
      calls++;
      return okResponse();
    }) as unknown as typeof fetch;

    const report = await runDoctor({ cwd, offline: true, fetchImpl: spy, updateFetchImpl: spy });

    expect(calls).toBe(0);
    expect(find(report, "config").status).toBe("ok");
    expect(find(report, "provider")).toMatchObject({ status: "skip", detail: "não testado (--offline)" });
    expect(find(report, "update")).toMatchObject({ status: "skip", detail: "não testado (--offline)" });
  }, 60_000);

  test("usa o modelo do perfil main (resolveProfileModel) no check do provedor", async () => {
    writeConfig({
      baseURL: ZHIPU,
      apiKey: "sk-doctor-perfil-segredo-123456",
      model: "modelo-generico",
      modelProfiles: { main: "glm-5.4" },
      reasoning: "high",
    });
    const provider = scripted([okResponse()]);
    const report = await runDoctor({ cwd, fetchImpl: provider.fetchImpl });

    expect(find(report, "provider").status).toBe("ok");
    expect(find(report, "config").detail).toContain("modelo glm-5.4");
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]!.body.model).toBe("glm-5.4");
    expect(provider.calls[0]!.body.thinking).toEqual({ type: "enabled" });
    expect(provider.calls[0]!.body.reasoning_effort).toBe("high");
    expect(provider.calls[0]!.body.max_tokens).toBe(16);
  }, 60_000);
});

const samplingConfig = (baseURL: string, model: string, apiKey: string, extra: Partial<AppConfig> = {}): AppConfig => ({
  baseURL,
  apiKey,
  model,
  reasoning: "high",
  mcpServers: {},
  ...extra,
});

const ask = (params: Partial<SamplingRequestParams> = {}): SamplingRequestParams => ({
  messages: [{ role: "user", content: { type: "text", text: "diga oi" } }],
  ...params,
});

const audioAsk = (params: Partial<SamplingRequestParams> = {}): SamplingRequestParams => ({
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "ouça" },
        { type: "audio", data: "TVAz", mimeType: "audio/mpeg" },
      ],
    },
  ],
  ...params,
});

const imageAsk = (params: Partial<SamplingRequestParams> = {}): SamplingRequestParams => ({
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "olhe" },
        { type: "image", data: "UE5H", mimeType: "image/png" },
      ],
    },
  ],
  ...params,
});

async function withProvider(run: (provider: FakeProvider) => Promise<void>): Promise<void> {
  const provider = await startFakeProvider();
  try {
    await run(provider);
  } finally {
    await provider.close();
  }
}

const PROXY_ENV = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const;

/**
 * Rota hosts oficiais (em http://) para o servidor falso local via HTTP_PROXY: o sampling
 * classifica o endpoint pelo hostname como em produção, sem tráfego externo.
 */
async function withOfficialProvider(run: (provider: FakeProvider) => Promise<void>): Promise<void> {
  const provider = await startFakeProvider();
  const port = new URL(provider.baseURL).port;
  const saved = new Map<string, string | undefined>();
  for (const key of PROXY_ENV) saved.set(key, process.env[key]);
  process.env.HTTP_PROXY = `http://127.0.0.1:${port}`;
  process.env.http_proxy = `http://127.0.0.1:${port}`;
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;
  try {
    await run(provider);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await provider.close();
  }
}

describe("sampleViaProvider nas quatro famílias", () => {
  for (const f of [
    { name: "DeepSeek", model: "deepseek-v4.1-flash", thinking: { type: "disabled" }, enableThinking: undefined, tokenParam: "max_tokens" },
    { name: "Xiaomi MiMo", model: "mimo-v2.6-pro", thinking: { type: "disabled" }, enableThinking: undefined, tokenParam: "max_completion_tokens" },
    { name: "Qwen", model: "qwen4-max", thinking: undefined, enableThinking: false, tokenParam: "max_tokens" },
    { name: "Qwen em gateway (SiliconFlow)", model: "Qwen/Qwen3.8-Max", thinking: undefined, enableThinking: false, tokenParam: "max_tokens" },
    { name: "GLM", model: "glm-4.6", thinking: { type: "disabled" }, enableThinking: undefined, tokenParam: "max_tokens" },
    { name: "Qwen3.5-Omni", model: "qwen3.5-omni", thinking: undefined, enableThinking: undefined, tokenParam: "max_tokens" },
  ]) {
    test(`${f.name}: envia o desligar thinking/no-op correto e ${f.tokenParam} 1024 por padrão`, async () => {
      await withProvider(async (provider) => {
        provider.enqueue({ kind: "text", text: "resposta do sampling" });
        const config = samplingConfig(provider.baseURL, f.model, "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(config, ask());

        expect(result).toEqual({
          model: f.model,
          role: "assistant",
          content: { type: "text", text: "resposta do sampling" },
          stopReason: "endTurn",
        });
        expect(provider.requests).toHaveLength(1);
        expect(provider.requests[0]!.stream).toBe(false);
        const body = provider.requests[0]!.json;
        expect(body.model).toBe(f.model);
        expect(body[f.tokenParam]).toBe(1024);
        expectAbsent(body, [f.tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens"]);
        expect(body.thinking).toEqual(f.thinking);
        expect(body.enable_thinking).toBe(f.enableThinking);
        expectAbsent(body, ["preserve_thinking", "clear_thinking", "reasoning_effort"]);
      });
    });
  }

  test("endpoints oficiais: MiMo começa com max_completion_tokens e thinking desligado", async () => {
    await withOfficialProvider(async (provider) => {
      provider.enqueue({ kind: "text", text: "ok" });
      const config = samplingConfig(MIMO_HTTP, "mimo-v2.6-pro", "sk-sampling-segredo-123456");
      const result = await sampleViaProvider(config, ask());

      expect(result?.content.text).toBe("ok");
      const body = provider.requests[0]!.json;
      expect(body).toMatchObject({ max_completion_tokens: 1024, thinking: { type: "disabled" } });
      expectAbsent(body, ["max_tokens", "enable_thinking", "reasoning_effort"]);
    });
  });

  test("endpoints oficiais: GLM-4.7 é desligável no Zhipu, no Alibaba e no SiliconFlow", async () => {
    await withOfficialProvider(async (provider) => {
      const cases: { baseURL: string; model: string; expected: Record<string, unknown>; other: string }[] = [
        { baseURL: ZHIPU_HTTP, model: "glm-4.7", expected: { thinking: { type: "disabled" }, max_tokens: 1024 }, other: "max_completion_tokens" },
        { baseURL: ALI_HTTP, model: "glm-4.7", expected: { enable_thinking: false, max_completion_tokens: 1024 }, other: "max_tokens" },
        { baseURL: SF_HTTP, model: "Pro/zai-org/GLM-4.7", expected: { enable_thinking: false, max_tokens: 1024 }, other: "max_completion_tokens" },
      ];
      for (const c of cases) {
        provider.requests.length = 0;
        provider.enqueue({ kind: "text", text: "ok" });
        const result = await sampleViaProvider(samplingConfig(c.baseURL, c.model, "sk-sampling-segredo-123456"), ask());
        expect(result?.content.text).toBe("ok");
        expect(provider.requests).toHaveLength(1);
        const body = provider.requests[0]!.json;
        expect(body).toMatchObject(c.expected);
        expectAbsent(body, ["preserve_thinking", "clear_thinking", "reasoning_effort", c.other]);
        if (c.model === "glm-4.7" && c.baseURL === ZHIPU_HTTP) {
          expect(Object.keys(body)).not.toContain("enable_thinking");
        } else {
          expect(Object.keys(body)).not.toContain("thinking");
        }
      }
    });
  });

  test("endpoints oficiais: Qwen3.5-Omni não recebe thinking/effort no Alibaba nem no SiliconFlow", async () => {
    await withOfficialProvider(async (provider) => {
      for (const [baseURL, model] of [
        [ALI_HTTP, "qwen3.5-omni"],
        [SF_HTTP, "Qwen/Qwen3.5-Omni"],
      ] as const) {
        provider.requests.length = 0;
        provider.enqueue({ kind: "text", text: "ok" });
        const result = await sampleViaProvider(samplingConfig(baseURL, model, "sk-sampling-segredo-123456"), ask());
        expect(result?.content.text).toBe("ok");
        const body = provider.requests[0]!.json;
        const tokenParam = baseURL === ALI_HTTP ? "max_completion_tokens" : "max_tokens";
        expect(body[tokenParam]).toBe(1024);
        expectAbsent(body, [
          "thinking",
          "enable_thinking",
          "preserve_thinking",
          "clear_thinking",
          "reasoning_effort",
          tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens",
        ]);
      }
    });
  });

  for (const f of [
    { model: "glm-5.4", limit: 131_072 },
    { model: "glm-5.3", limit: 131_072 },
    { model: "glm-5.3-flash", limit: 131_072 },
    { model: "qwen3.8-2.4t", limit: 131_072 },
    { model: "qwen3.7-max-preview", limit: 131_072 },
    { model: "qwen3.7-max-2026-05-17", limit: 131_072 },
    { model: "deepseek-r1", limit: 393_216 },
  ]) {
    test(`modelo thinking-only não recebe parâmetro de desligar: ${f.model}`, async () => {
      await withProvider(async (provider) => {
        provider.enqueue({ kind: "text", text: "pensou e respondeu" });
        const config = samplingConfig(provider.baseURL, f.model, "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(config, ask({ maxTokens: 999_999 }));

        expect(result?.content.text).toBe("pensou e respondeu");
        expect(provider.requests).toHaveLength(1);
        const body = provider.requests[0]!.json;
        expect(body.model).toBe(f.model);
        expect(body.max_tokens).toBe(f.limit);
        expectAbsent(body, ["thinking", "enable_thinking", "preserve_thinking", "clear_thinking", "reasoning_effort", "max_completion_tokens"]);
      });
    });
  }

  test("modelos forçados não recebem parâmetro de desligar nos endpoints oficiais", async () => {
    await withOfficialProvider(async (provider) => {
      const models: [string, string][] = [
        [ZHIPU_HTTP, "glm-5.4"],
        [ZHIPU_HTTP, "glm-5.3"],
        [ZHIPU_HTTP, "glm-5.3-flash"],
        [ALI_HTTP, "qwen3.8-2.4t"],
        [ALI_HTTP, "qwen3.7-max-preview"],
        [ALI_HTTP, "qwen3.7-max-2026-05-17"],
        [SF_HTTP, "Qwen/Qwen3.8-2.4T"],
      ];
      for (const [baseURL, model] of models) {
        provider.requests.length = 0;
        provider.enqueue({ kind: "text", text: "ok" });
        const result = await sampleViaProvider(samplingConfig(baseURL, model, "sk-sampling-segredo-123456"), ask({ maxTokens: 999_999 }));
        expect(result?.content.text).toBe("ok");
        const body = provider.requests[0]!.json;
        const tokenParam = baseURL === ALI_HTTP ? "max_completion_tokens" : "max_tokens";
        expect(body[tokenParam]).toBe(131_072);
        expectAbsent(body, [
          "thinking",
          "enable_thinking",
          "preserve_thinking",
          "clear_thinking",
          "reasoning_effort",
          tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens",
        ]);
      }
    });
  });

  test("modelPreferences escolhe modelos do catálogo (inclusive thinking-only e Omni) sem parâmetro de desligar", async () => {
    await withProvider(async (provider) => {
      const config = samplingConfig(provider.baseURL, "qwen4-max", "sk-sampling-segredo-123456");

      provider.enqueue({ kind: "text", text: "glm" });
      const first = await sampleViaProvider(
        config,
        ask({ maxTokens: 999_999, modelPreferences: { hints: [{ name: "glm-5.4" }] } })
      );
      expect(first?.model).toBe("glm-5.4");
      expect(provider.requests[0]!.json.model).toBe("glm-5.4");
      expect(provider.requests[0]!.json.max_tokens).toBe(131_072);
      expectAbsent(provider.requests[0]!.json, ["thinking", "enable_thinking"]);

      provider.enqueue({ kind: "text", text: "qwen" });
      const second = await sampleViaProvider(
        config,
        ask({ maxTokens: 999_999, modelPreferences: { hints: [{ name: "qwen3.7-max-preview" }] } })
      );
      expect(second?.model).toBe("qwen3.7-max-preview");
      expect(provider.requests[1]!.json.model).toBe("qwen3.7-max-preview");
      expect(provider.requests[1]!.json.max_tokens).toBe(131_072);
      expectAbsent(provider.requests[1]!.json, ["thinking", "enable_thinking"]);

      provider.enqueue({ kind: "text", text: "omni" });
      const third = await sampleViaProvider(
        config,
        ask({ maxTokens: 999_999, modelPreferences: { hints: [{ name: "qwen3.5-omni" }] } })
      );
      expect(third?.model).toBe("qwen3.5-omni");
      expect(provider.requests[2]!.json.model).toBe("qwen3.5-omni");
      expect(provider.requests[2]!.json.max_tokens).toBe(65_536);
      expectAbsent(provider.requests[2]!.json, ["thinking", "enable_thinking", "preserve_thinking"]);
    });
  });

  test("outputLimit vem do catálogo (e limita maxTokens pedido pelo servidor)", async () => {
    const limits: [string, number][] = [
      ["deepseek-v4.1-flash", 393_216],
      ["deepseek-ai/DeepSeek-V4-Pro", 393_216],
      ["deepseek-r1", 393_216],
      ["mimo-v2.6-pro", 131_072],
      ["qwen4-max", 131_072],
      ["qwen3.8-max", 131_072],
      ["qwen3.7-max-preview", 131_072],
      ["qwen3.6-max", 65_536],
      ["qwen3.5-max", 65_536],
      ["qwen3.5-omni", 65_536],
      ["qwen3-omni", 16_384],
      ["qwen3-max", 32_768],
      ["glm-5.4", 131_072],
      ["glm-5.3", 131_072],
      ["glm-5.2", 131_072],
      ["glm-4.7", 131_072],
      ["glm-4.6", 131_072],
      ["modelo-simples", 32_768],
    ];
    await withProvider(async (provider) => {
      for (const [model, limit] of limits) {
        provider.requests.length = 0;
        provider.enqueue({ kind: "text", text: "ok" });
        const config = samplingConfig(provider.baseURL, model, "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(config, ask({ maxTokens: 999_999 }));
        expect(result?.content.text).toBe("ok");
        const body = provider.requests[0]!.json;
        const tokenParam = tokenParamFor(provider.baseURL, model);
        expect(body.model).toBe(model);
        expect(body[tokenParam]).toBe(limit);
        expect(body[tokenParam]).toBe(samplingOutputLimit(config, 999_999));
        expectAbsent(body, [tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens"]);
      }

      // Valores pequenos ou inválidos são limitados/arredondados pelo helper.
      const config = samplingConfig(provider.baseURL, "qwen4-max", "sk-sampling-segredo-123456");
      expect(samplingOutputLimit(config, 100)).toBe(100);
      expect(samplingOutputLimit(config, undefined)).toBe(1024);
      expect(samplingOutputLimit(config, -5)).toBe(1024);
      expect(samplingOutputLimit(config, 0)).toBe(1024);
      expect(samplingOutputLimit(config, 1.9)).toBe(1);
    });
  });

  test("redige a chave da API e os segredos dos servidores MCP na resposta", async () => {
    await withProvider(async (provider) => {
      const apiKey = "sk-sampling-segredo-123456";
      const envToken = "tok-mcp-segredo-987654";
      provider.enqueue({ kind: "text", text: `a chave ${apiKey} e o token ${envToken} vazaram; resto ok` });
      const config = samplingConfig(provider.baseURL, "mimo-v2.6-pro", apiKey, {
        mcpServers: { arquivos: { command: "mcp-arquivos", env: { API_TOKEN: envToken } } },
      });

      const result = await sampleViaProvider(config, ask({ maxTokens: 100 }));

      expect(result?.content.text).toBe("a chave *** e o token *** vazaram; resto ok");
      expect(result?.content.text).not.toContain(apiKey);
      expect(result?.content.text).not.toContain(envToken);
      expect(provider.requests[0]!.json.max_completion_tokens).toBe(100);
      expect(Object.keys(provider.requests[0]!.json)).not.toContain("max_tokens");
    });
  });

  test("resposta vazia ou só com espaços retorna undefined", async () => {
    await withProvider(async (provider) => {
      provider.enqueue({ kind: "text", text: "   " });
      const config = samplingConfig(provider.baseURL, "deepseek-v4.1-flash", "sk-sampling-segredo-123456");
      const result = await sampleViaProvider(config, ask());
      expect(result).toBeUndefined();
      expect(provider.requests).toHaveLength(1);
    });
  });

  test("systemPrompt vira mensagem system no pedido de sampling", async () => {
    await withProvider(async (provider) => {
      provider.enqueue({ kind: "text", text: "ok" });
      const config = samplingConfig(provider.baseURL, "glm-5.4", "sk-sampling-segredo-123456");
      await sampleViaProvider(config, ask({ systemPrompt: "seja breve" }));
      expect(provider.requests[0]!.messages[0]).toEqual({ role: "system", content: "seja breve" });
      expect(provider.requests[0]!.messages[1]).toMatchObject({ role: "user", content: "diga oi" });
    });
  });

  describe("imagem e áudio no sampling", () => {
    test("imagem vira image_url com data URL no pedido", async () => {
      await withProvider(async (provider) => {
        provider.enqueue({ kind: "text", text: "vi" });
        const config = samplingConfig(provider.baseURL, "deepseek-v4.1-flash", "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(config, imageAsk());
        expect(result?.content.text).toBe("vi");
        const body = provider.requests[0]!.json;
        expect((body.messages as any[])[0].content).toEqual([
          { type: "text", text: "olhe" },
          { type: "image_url", image_url: { url: "data:image/png;base64,UE5H" } },
        ]);
        expect(body.thinking).toEqual({ type: "disabled" });
      });
    });

    test("áudio no Qwen-Omni (Alibaba e SiliconFlow), no MiMo e no Qwen de texto (aviso)", async () => {
      await withOfficialProvider(async (provider) => {
        const run = async (baseURL: string, model: string) => {
          provider.requests.length = 0;
          provider.enqueue({ kind: "text", text: "ok" });
          const result = await sampleViaProvider(samplingConfig(baseURL, model, "sk-sampling-segredo-123456"), audioAsk());
          expect(result?.content.text).toBe("ok");
          return provider.requests[0]!.json;
        };

        // Alibaba Model Studio: input_audio com data:;base64 e format.
        const ali = await run(ALI_HTTP, "qwen3.5-omni");
        expect(ali.max_completion_tokens).toBe(1024);
        expectAbsent(ali, ["max_tokens", "thinking", "enable_thinking", "reasoning_effort"]);
        expect((ali.messages as any[])[0].content).toEqual([
          { type: "text", text: "ouça" },
          { type: "input_audio", input_audio: { data: "data:;base64,TVAz", format: "mp3" } },
        ]);

        // SiliconFlow: audio_url com data URL e MIME.
        const sf = await run(SF_HTTP, "Qwen/Qwen3.5-Omni");
        expect(sf.max_tokens).toBe(1024);
        expectAbsent(sf, ["thinking", "enable_thinking", "reasoning_effort"]);
        expect((sf.messages as any[])[0].content).toEqual([
          { type: "text", text: "ouça" },
          { type: "audio_url", audio_url: { url: "data:audio/mpeg;base64,TVAz" } },
        ]);

        // MiMo: input_audio com data URL e sem format; max_completion_tokens.
        const mimo = await run(MIMO_HTTP, "mimo-v2.6-pro");
        expect(mimo.max_completion_tokens).toBe(1024);
        expectAbsent(mimo, ["max_tokens"]);
        expect((mimo.messages as any[])[0].content).toEqual([
          { type: "text", text: "ouça" },
          { type: "input_audio", input_audio: { data: "data:audio/mpeg;base64,TVAz" } },
        ]);

        // Qwen de texto no Alibaba: áudio vira aviso de texto.
        const aliText = await run(ALI_HTTP, "qwen4-max");
        expect(aliText.enable_thinking).toBe(false);
        expect(typeof (aliText.messages as any[])[0].content).toBe("string");
        expect((aliText.messages as any[])[0].content).toContain(
          "ouça\n[áudio do pedido de sampling omitido (audio/mpeg): não é suportado]"
        );
        expect(JSON.stringify(aliText.messages)).not.toContain("input_audio");
      });
    });

    test("o hint de Qwen-Omni decide o transporte e o orçamento do áudio no sampling", async () => {
      await withProvider(async (provider) => {
        provider.enqueue({ kind: "text", text: "ouvi" });
        const config = samplingConfig(provider.baseURL, "qwen4-max", "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(
          config,
          audioAsk({ maxTokens: 999_999, modelPreferences: { hints: [{ name: "qwen3.5-omni" }] } })
        );
        expect(result?.model).toBe("qwen3.5-omni");
        const body = provider.requests[0]!.json;
        expect(body.model).toBe("qwen3.5-omni");
        expect(body.max_tokens).toBe(65_536);
        expectAbsent(body, ["enable_thinking", "thinking", "reasoning_effort"]);
        expect((body.messages as any[])[0].content).toEqual([
          { type: "text", text: "ouça" },
          { type: "input_audio", input_audio: { data: "data:;base64,TVAz", format: "mp3" } },
        ]);
      });
    });
  });

  describe("fallback one-shot para gateway que recusa parâmetros", () => {
    test("recusa de enable_thinking repete sem o campo e devolve o resultado", async () => {
      await withProvider(async (provider) => {
        provider.enqueue(
          { kind: "error", status: 400, message: "Unsupported parameter: enable_thinking" },
          { kind: "text", text: "resposta após fallback" }
        );
        const config = samplingConfig(provider.baseURL, "qwen4-max", "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(config, ask());

        expect(result).toEqual({
          model: "qwen4-max",
          role: "assistant",
          content: { type: "text", text: "resposta após fallback" },
          stopReason: "endTurn",
        });
        expect(provider.requests).toHaveLength(2);
        expect(provider.requests[0]!.json.enable_thinking).toBe(false);
        expect(provider.requests[0]!.json.max_tokens).toBe(1024);
        const retry = provider.requests[1]!.json;
        expect(retry.model).toBe("qwen4-max");
        expect(retry.max_tokens).toBe(1024);
        expectAbsent(retry, REASONING_KEYS);
      });
    });

    test("recusa de thinking (objeto) repete sem o campo e devolve o resultado", async () => {
      await withProvider(async (provider) => {
        provider.enqueue(
          { kind: "error", status: 400, message: "Unsupported parameter: thinking" },
          { kind: "text", text: "resposta sem thinking" }
        );
        const config = samplingConfig(provider.baseURL, "deepseek-v4.1-flash", "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(config, ask());

        expect(result?.content.text).toBe("resposta sem thinking");
        expect(provider.requests).toHaveLength(2);
        expect(provider.requests[0]!.json.thinking).toEqual({ type: "disabled" });
        expectAbsent(provider.requests[1]!.json, REASONING_KEYS);
        expect(provider.requests[1]!.json.max_tokens).toBe(1024);
      });
    });

    test("MiMo que recusa max_completion_tokens repete com max_tokens", async () => {
      await withProvider(async (provider) => {
        provider.enqueue(
          { kind: "error", status: 400, message: "Unsupported parameter: 'max_completion_tokens' is not supported. Use 'max_tokens' instead." },
          { kind: "text", text: "resposta com max_tokens" }
        );
        const config = samplingConfig(provider.baseURL, "mimo-v2.6-pro", "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(config, ask());

        expect(result?.content.text).toBe("resposta com max_tokens");
        expect(provider.requests).toHaveLength(2);
        const [first, second] = provider.requests.map((r) => r.json);
        expect(first).toMatchObject({ max_completion_tokens: 1024, thinking: { type: "disabled" } });
        expect(Object.keys(first!)).not.toContain("max_tokens");
        expect(second).toMatchObject({ max_tokens: 1024, thinking: { type: "disabled" } });
        expect(Object.keys(second!)).not.toContain("max_completion_tokens");
      });
    });

    test("gateway que exige max_completion_tokens repete com esse nome", async () => {
      await withProvider(async (provider) => {
        provider.enqueue(
          {
            kind: "error",
            status: 400,
            message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
          },
          { kind: "text", text: "resposta com max_completion_tokens" }
        );
        const config = samplingConfig(provider.baseURL, "qwen4-max", "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(config, ask());

        expect(result?.content.text).toBe("resposta com max_completion_tokens");
        expect(provider.requests).toHaveLength(2);
        expect(provider.requests[0]!.json.max_tokens).toBe(1024);
        expect(provider.requests[0]!.json.enable_thinking).toBe(false);
        const retry = provider.requests[1]!.json;
        expect(retry.max_completion_tokens).toBe(1024);
        expect(Object.keys(retry)).not.toContain("max_tokens");
        // O thinking não foi recusado: continua desligado.
        expect(retry.enable_thinking).toBe(false);
      });
    });

    test("recusa de thinking e depois de max_tokens ajusta os dois e devolve o resultado", async () => {
      await withProvider(async (provider) => {
        provider.enqueue(
          { kind: "error", status: 400, message: "Unsupported parameter: enable_thinking" },
          { kind: "error", status: 400, message: "Unsupported parameter: max_tokens; use max_completion_tokens" },
          { kind: "text", text: "resposta após dois ajustes" }
        );
        const config = samplingConfig(provider.baseURL, "qwen4-max", "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(config, ask());

        expect(result?.content.text).toBe("resposta após dois ajustes");
        expect(provider.requests).toHaveLength(3);
        const last = provider.requests[2]!.json;
        expect(last.max_completion_tokens).toBe(1024);
        expectAbsent(last, [...REASONING_KEYS, "max_tokens"]);
      });
    });

    test("MiMo: recusa de thinking e depois de max_completion_tokens termina com max_tokens", async () => {
      await withProvider(async (provider) => {
        provider.enqueue(
          { kind: "error", status: 400, message: "Unsupported parameter: thinking" },
          { kind: "error", status: 400, message: "Unsupported parameter: max_completion_tokens; use max_tokens" },
          { kind: "text", text: "resposta após dois ajustes" }
        );
        const config = samplingConfig(provider.baseURL, "mimo-v2.6-pro", "sk-sampling-segredo-123456");
        const result = await sampleViaProvider(config, ask());

        expect(result?.content.text).toBe("resposta após dois ajustes");
        expect(provider.requests).toHaveLength(3);
        const [first, second, third] = provider.requests.map((r) => r.json);
        expect(first).toMatchObject({ max_completion_tokens: 1024, thinking: { type: "disabled" } });
        expect(Object.keys(first!)).not.toContain("max_tokens");
        expect(second).toMatchObject({ max_completion_tokens: 1024 });
        expectAbsent(second!, REASONING_KEYS);
        expect(third).toMatchObject({ max_tokens: 1024 });
        expectAbsent(third!, [...REASONING_KEYS, "max_completion_tokens"]);
      });
    });

    test("401 e 500 com texto que cita os parâmetros não são mascarados como fallback", async () => {
      for (const status of [401, 500] as const) {
        for (const model of ["qwen4-max", "mimo-v2.6-pro"]) {
          await withProvider(async (provider) => {
            const key = "sk-sampling-erro-segredo-123456";
            provider.enqueue(
              {
                kind: "error",
                status,
                message: `Invalid API key ${key}: Unsupported parameter thinking, reasoning_effort, max_tokens, max_completion_tokens`,
              },
              { kind: "text", text: "não deveria ser usado" }
            );
            const config = samplingConfig(provider.baseURL, model, key);
            const result = await sampleViaProvider(config, ask());

            expect(result).toBeUndefined();
            expect(provider.requests).toHaveLength(1);
          });
        }
      }
    });
  });
});
