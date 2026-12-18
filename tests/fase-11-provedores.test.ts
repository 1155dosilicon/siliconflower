import { describe, expect, test } from "bun:test";
import { checkProvider } from "../src/provider-check.js";
import { resolveModelPrice } from "../src/cost.js";
import { contextWindowFor, modelSpec } from "../src/providers/catalog.js";
import { isContextOverflow, isOutputLimitRejection } from "../src/providers/errors.js";

const refusal = (status: number, message: string) => ({ status, message, error: { message } });

describe("M10 — estouro de contexto reconhecido no caminho OpenAI-compatible", () => {
  test("isContextOverflow reconhece as mensagens dos provedores/ gateways", () => {
    const message = "The input token count (1048576) exceeds the maximum number of tokens allowed (1048575).";
    expect(isContextOverflow(refusal(400, message))).toBe(true);
    expect(isContextOverflow({ status: 400, error: { message } })).toBe(true);
    expect(isContextOverflow({ status: 400, error: { message: "maximum context length exceeded" } })).toBe(true);
  });

  test("erro do limite de saída não é confundido com estouro de contexto", () => {
    const message = "max_tokens: 100000 exceeds the maximum number of tokens allowed (16384)";
    expect(isOutputLimitRejection(refusal(400, message))).toBe(true);
    expect(isContextOverflow(refusal(400, message))).toBe(false);
    // A real context overflow that mentions max_tokens incidentally is still a context overflow.
    expect(
      isContextOverflow({ status: 400, error: { message: "This model's maximum context length is 8192 tokens; max_tokens was 100" } })
    ).toBe(true);
  });
});

describe("M11 — preço por modelo separado no catálogo", () => {
  test("os modelos chineses têm entradas próprias", () => {
    expect(modelSpec("qwen4-max")?.id).toBe("qwen4");
    expect(modelSpec("qwen3.8-max")?.id).toBe("qwen3.8");
    expect(modelSpec("Qwen/Qwen3.7-Plus")?.id).toBe("qwen3.7");
    expect(modelSpec("glm-5.4")?.id).toBe("glm-5.4");
    expect(modelSpec("GLM-4.6")?.id).toBe("glm");
    expect(modelSpec("mimo-v2.6-pro")).toBeUndefined();
    expect(contextWindowFor("glm-5.4")).toBe(1_000_000);
    expect(contextWindowFor("glm-4.6")).toBe(200_000);
    // Removed vendors are no longer in the catalog.
    expect(modelSpec("claude-sonnet-4-5")).toBeUndefined();
    expect(modelSpec("gpt-4o")).toBeUndefined();
    expect(modelSpec("gemini-2.5-pro")).toBeUndefined();
  });

  test("resolveModelPrice prioriza o prefixo do nome sobre o specId", () => {
    const qwen = {
      "qwen3.8-max": { input: 1.5, output: 4.5 },
      "qwen3.7": { input: 0.8, output: 2.4 },
    };
    expect(resolveModelPrice(qwen, "qwen3.8-max-0902")?.key).toBe("qwen3.8-max");
    expect(resolveModelPrice(qwen, "qwen3.7-plus")?.key).toBe("qwen3.7");

    const glm = {
      "glm-5.4": { input: 1, output: 4 },
      "glm-4.6": { input: 0.6, output: 2.2 },
    };
    expect(resolveModelPrice(glm, "glm-5.4")?.key).toBe("glm-5.4");
    expect(resolveModelPrice(glm, "Pro/zai-org/GLM-5.4")?.key).toBe("glm-5.4");
    expect(resolveModelPrice({ "glm-5.4": { input: 1, output: 4 } }, "glm-4.6")).toBeUndefined();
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

describe("M14 — provider-check usa sempre Chat Completions OpenAI-compatible", () => {
  test("host antigo e provider explícito removido continuam caindo em /chat/completions", async () => {
    const { calls, fetchImpl } = captureFetch([okJson()]);
    const check = await checkProvider(
      { baseURL: "https://api.anthropic.com/v1", apiKey: "k-123456789", model: "claude-sonnet-4-5" },
      fetchImpl
    );
    expect(check.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/chat/completions");
    expect(calls[0]?.headers.Authorization).toBe("Bearer k-123456789");
    expect(calls[0]?.body.max_completion_tokens).toBe(16);
    expect(Array.isArray(calls[0]?.body.messages)).toBe(true);
  });

  test("um provedor chinês recebe os parâmetros do protocolo e a chave no Bearer", async () => {
    const { calls, fetchImpl } = captureFetch([okJson()]);
    const check = await checkProvider(
      { baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: "k-123456789", model: "qwen4-max" },
      fetchImpl
    );
    expect(check.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
    expect(calls[0]?.headers.Authorization).toBe("Bearer k-123456789");
    expect(calls[0]?.body.enable_thinking).toBe(true);
    expect(calls[0]?.body.reasoning_effort).toBe("high");
  });

  test("erro preserva o status e esconde a chave", async () => {
    const { fetchImpl } = captureFetch([
      new Response(
        JSON.stringify({ type: "error", error: { message: "invalid key: k-123456789" } }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      ),
    ]);
    const check = await checkProvider(
      { baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", apiKey: "k-123456789", model: "deepseek-ai/DeepSeek-V4-Pro" },
      fetchImpl
    );
    expect(check.ok).toBe(false);
    expect(check.status).toBe(401);
    expect(check.message).toContain("invalid key");
    expect(check.message).toContain("***");
    expect(check.message).not.toContain("k-123456789");
  });
});
