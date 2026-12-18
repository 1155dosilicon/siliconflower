import { describe, expect, test } from "bun:test";
import { ALIBABA_ENDPOINTS, isValid, normalize } from "../src/config.js";
import type { AppConfig } from "../src/types.js";
import { validateBaseURL, validateModel } from "../src/wizard.js";

describe("config", () => {
  test("o assistente só oferece e só aceita endereços https da Alibaba Cloud", () => {
    for (const { url } of ALIBABA_ENDPOINTS) expect(validateBaseURL(url)).toBe(true);
    expect(validateBaseURL("https://meu-workspace.us-east-1.maas.aliyuncs.com/compatible-mode/v1")).toBe(true);
    for (const url of ["https://api.siliconflow.cn/v1", "https://api.deepseek.com/v1", "https://aliyuncs.com.evil.test/v1", "https://fakealiyuncs.com/v1", "http://dashscope.aliyuncs.com/compatible-mode/v1", "texto"]) {
      expect(validateBaseURL(url)).toContain("aliyuncs.com");
    }
  });

  test("o assistente aceita modelo novo e recusa o que não conversa", () => {
    expect(validateModel("qwen5-max")).toBe(true);
    expect(validateModel(" ")).toBe("Informe o modelo.");
    expect(validateModel("wan3.0-video")).toContain("não conversa");
  });

  test("isValid validates configuration completeness", () => {
    const valid: AppConfig = {
      baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      apiKey: "sk-123",
      model: "Qwen/Qwen3-Max",
      reasoning: "high",
    };
    expect(isValid(valid)).toBe(true);

    const invalid: AppConfig = {
      baseURL: "",
      apiKey: "sk-123",
      model: "Qwen/Qwen3-Max",
      reasoning: "high",
    };
    expect(isValid(invalid)).toBe(false);
  });

  test("tokenWeights are read from config.json, bounded, and 1/1 means the raw sum", () => {
    const base = { apiKey: "k", baseURL: "https://api.test.com", model: "m", reasoning: "low" as const };
    expect(normalize(base).tokenWeights).toBeUndefined();
    // What the user wrote is what is used: the default is not a decision forced on them.
    expect(normalize({ ...base, tokenWeights: { prefill: 1, cacheHit: 1 } }).tokenWeights).toEqual({ prefill: 1, cacheHit: 1 });
    expect(normalize({ ...base, tokenWeights: { prefill: 0 } }).tokenWeights).toEqual({ prefill: 0, cacheHit: 0.025 });
    // Nonsense falls back to the default instead of turning the budget off.
    expect(normalize({ ...base, tokenWeights: { prefill: -5, cacheHit: "x" } }).tokenWeights).toEqual({ prefill: 0, cacheHit: 0.025 });
    expect(normalize({ ...base, tokenWeights: { prefill: 1e9 } }).tokenWeights!.prefill).toBe(10);
  });

  test("normalize preserves hooks and handles mode aliases", () => {
    const norm1 = normalize({
      apiKey: "test-key",
      baseURL: "https://api.test.com",
      model: "test-model",
      mode: "programacao" as any,
      hooks: {
        preTool: "echo pre",
        onEdit: "bun x tsc",
      },
    });

    expect(norm1.mode).toBe("programação");
    expect(norm1.hooks).toBeDefined();
    expect(norm1.hooks?.preTool).toBe("echo pre");
    expect(norm1.hooks?.onEdit).toBe("bun x tsc");

    const norm2 = normalize({
      mode: "sys" as any,
    });
    expect(norm2.mode).toBe("sistema");

    const norm3 = normalize({
      mode: "plan" as any,
    });
    expect(norm3.mode).toBe("plano");
  });

  test("normalize drops the legacy provider key from config data", () => {
    const norm = normalize({ provider: "anthropic-messages", model: "Qwen/Qwen3-Max" } as any);
    expect("provider" in norm).toBe(false);
  });
});
