import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextBudget } from "../src/context.js";
import { outputBudget } from "../src/llm.js";
import { normalize } from "../src/config.js";
import { modelSpec, contextWindowFor, maxOutputFor } from "../src/providers/catalog.js";
import { resolveProfileModel, configForRole } from "../src/providers/profiles.js";
import { AgentSession } from "../src/session.js";
import { handleSlashCommand } from "../src/cli/commands.js";
import type { AppConfig } from "../src/types.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-provedores-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("catálogo de modelos chineses e perfis", () => {
  test("context window and output limit follow the Chinese model families", () => {
    expect(modelSpec("deepseek-ai/DeepSeek-V4-Pro")?.id).toBe("deepseek-v4");
    expect(contextWindowFor("deepseek-v4.1-flash")).toBe(1_000_000);
    expect(maxOutputFor("deepseek-v4.1-flash")).toBe(393_216);
    expect(maxOutputFor("qwen3.6-flash")).toBe(131_072);
    expect(contextWindowFor("qwen4-max")).toBe(1_000_000);
    expect(maxOutputFor("Qwen/Qwen3.8-Max")).toBe(131_072);
    expect(contextWindowFor("glm-5.4")).toBe(1_000_000);
    expect(contextWindowFor("GLM-4.6")).toBe(200_000);
    expect(maxOutputFor("glm-4.6")).toBe(131_072);
    expect(modelSpec("modelo-que-nao-existe")).toBeUndefined();
    expect(contextBudget(undefined, "qwen4-max")).toBe(800_000);
    expect(contextBudget(undefined, "glm-5.4")).toBe(800_000);
    expect(contextBudget(undefined, "modelo-que-nao-existe")).toBe(90_000);
    expect(outputBudget()).toBe(32_768);
    expect(outputBudget("Qwen/Qwen3-Max")).toBe(32_768);
    expect(outputBudget("deepseek-ai/DeepSeek-V4-Pro")).toBe(393_216);
    // An explicit value in config.json always wins.
    expect(contextBudget(50_000, "qwen4-max")).toBe(50_000);
  });

  test("normalize keeps modelProfiles and permissions; drops removed provider protocols", () => {
    const norm = normalize({
      baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      apiKey: "k",
      model: "Qwen/Qwen3-Max",
      provider: "openai-chat",
      modelProfiles: { main: "qwen4-max", subagent: "glm-5.4", compaction: " ", other: "x" },
      permissions: { allow: ["read_file", "read_file", " "], ask: ["command:git push *"], deny: "nope" },
    } as never);
    expect(norm.provider).toBe("openai-chat");
    expect(norm.modelProfiles).toEqual({ main: "qwen4-max", subagent: "glm-5.4" });
    expect(norm.permissions).toEqual({ allow: ["read_file"], ask: ["command:git push *"] });
    for (const removed of ["anthropic-messages", "google-gemini", "openai-responses", "provider-que-nao-existe"]) {
      expect(normalize({ provider: removed } as never).provider).toBeUndefined();
    }
  });

  test("model profiles resolve main/subagent/compaction", () => {
    const config = { baseURL: "x", apiKey: "k", model: "base-model", reasoning: "high", modelProfiles: { main: "main-model", subagent: "sub-model" } } as AppConfig;
    expect(resolveProfileModel(config, "main")).toBe("main-model");
    expect(resolveProfileModel(config, "subagent")).toBe("sub-model");
    expect(resolveProfileModel(config, "compaction")).toBe("main-model");
    expect(configForRole(config, "subagent").model).toBe("sub-model");
    expect(configForRole(config, "main").model).toBe("main-model");
  });

  test("/model switches the main model in real time and shows the profiles", async () => {
    const config: AppConfig = {
      baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      apiKey: "k",
      model: "m-base",
      reasoning: "high",
      modelProfiles: { main: "qwen4-max", subagent: "glm-5.4" },
      mcpServers: {},
    };
    const session = new AgentSession(config, {}, { cwd: tempDir(), stream: async function* () { yield { type: "done", content: "", reasoning: "", messages: [] }; } });
    expect(session.getState().model).toBe("qwen4-max");
    expect(session.modelFor("subagent")).toBe("glm-5.4");
    expect(session.modelFor("compaction")).toBe("qwen4-max");
    const output: string[] = [];
    const ctx = { session, write: (t: string) => output.push(t), clearScreen: () => {} };
    expect(await handleSlashCommand("/model", ctx)).toBe("handled");
    expect(output.join("")).toContain("qwen4-max");
    expect(output.join("")).toContain("glm-5.4");
    expect(await handleSlashCommand("/model outro-modelo", ctx)).toBe("handled");
    expect(session.getState().model).toBe("outro-modelo");
    expect(output.join("")).toContain("não está na lista de modelos testados");
    // A model that does not chat is refused, and the current one stays.
    expect(await handleSlashCommand("/model wan3.0-video", ctx)).toBe("handled");
    expect(output.join("")).toContain("não conversa");
    expect(session.getState().model).toBe("outro-modelo");
    // A model switched by /model also feeds the roles without an explicit profile.
    expect(session.modelFor("compaction")).toBe("outro-modelo");
    expect(session.modelFor("subagent")).toBe("glm-5.4");
    // Even inside llm.ts (which resolves the role from the config), the switched main wins.
    const runtimeMain = (session as unknown as { runtimeConfig: (s?: string, r?: string) => AppConfig }).runtimeConfig(undefined, "main");
    expect(resolveProfileModel(runtimeMain, "compaction")).toBe("outro-modelo");
    expect(resolveProfileModel(runtimeMain, "subagent")).toBe("glm-5.4");
  });
});
