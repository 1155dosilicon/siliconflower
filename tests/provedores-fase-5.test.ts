import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { streamChat } from "../src/llm.js";
import { contextBudget } from "../src/context.js";
import { normalize } from "../src/config.js";
import { outputBudget } from "../src/llm.js";
import { modelSpec, contextWindowFor, maxOutputFor } from "../src/providers/catalog.js";
import { providerForConfig, anthropicMessagesAdapter, googleGeminiAdapter, openaiResponsesAdapter } from "../src/providers/index.js";
import { resolveProfileModel, configForRole } from "../src/providers/profiles.js";
import { AgentSession } from "../src/session.js";
import { handleSlashCommand } from "../src/cli/commands.js";
import type { AppConfig, ChatMessage, StreamEvent } from "../src/types.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-provedores-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const sse = (lines: string[]) => new Response(lines.join(""), { headers: { "Content-Type": "text/event-stream" } });
const sseData = (events: unknown[]) => sse(events.map((e) => `data: ${JSON.stringify(e)}\n\n`));

async function runChat(
  config: AppConfig,
  executeTool: (name: string, args: Record<string, unknown>) => Promise<{ result: string; isError: boolean }> = async () => ({ result: "ok", isError: false })
): Promise<{ events: StreamEvent[]; tools: string[] }> {
  const events: StreamEvent[] = [];
  const tools: string[] = [];
  const offered = [{
    server: "builtin",
    name: "read_file",
    description: "Read a file",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  }];
  for await (const ev of streamChat({
    config,
    messages: [{ role: "user", content: "oi" }],
    tools: offered,
    reasoning: config.reasoning,
    executeTool: async (name, args) => {
      tools.push(name);
      return executeTool(name, args);
    },
  })) {
    events.push(ev);
  }
  return { events, tools };
}

describe("catálogo de modelos e perfis", () => {
  test("context window and output limit follow the model, unknown keeps 90K/32K", () => {
    expect(modelSpec("anthropic/claude-sonnet-4-5")?.contextWindow).toBe(200_000);
    expect(contextWindowFor("gemini-2.5-pro")).toBe(1_048_576);
    expect(maxOutputFor("claude-sonnet-4-5")).toBe(64_000);
    expect(contextBudget(undefined, "claude-sonnet-4-5")).toBe(160_000);
    expect(contextBudget(undefined, "gemini-2.5-pro")).toBe(838_860);
    expect(contextBudget(undefined, "gpt-5")).toBe(320_000);
    expect(contextBudget(undefined, "modelo-que-nao-existe")).toBe(90_000);
    expect(outputBudget("https://api.anthropic.com", "claude-sonnet-4-5")).toBe(64_000);
    expect(outputBudget("https://api.siliconflow.com/v1", "qwen3-max")).toBe(32_768);
    // An explicit value in config.json always wins.
    expect(contextBudget(50_000, "claude-sonnet-4-5")).toBe(50_000);
  });

  test("provider is inferred from the endpoint host or set explicitly", () => {
    expect(providerForConfig({ baseURL: "https://api.anthropic.com", model: "claude-sonnet-4-5" })).toBe("anthropic-messages");
    expect(providerForConfig({ baseURL: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.5-pro" })).toBe("google-gemini");
    expect(providerForConfig({ baseURL: "https://api.siliconflow.com/v1", model: "anthropic/claude-sonnet-4" })).toBe("openai-chat");
    expect(providerForConfig({ baseURL: "https://api.siliconflow.com/v1", model: "x", provider: "openai-responses" })).toBe("openai-responses");
  });

  test("normalize keeps valid provider, modelProfiles and permissions; drops unknown values", () => {
    const norm = normalize({
      baseURL: "https://api.anthropic.com",
      apiKey: "k",
      model: "claude-sonnet-4-5",
      provider: "anthropic-messages",
      modelProfiles: { main: "claude-sonnet-4-5", subagent: "claude-haiku-4-5", compaction: " ", other: "x" },
      permissions: { allow: ["read_file", "read_file", " "], ask: ["command:git push *"], deny: "nope" },
    } as never);
    expect(norm.provider).toBe("anthropic-messages");
    expect(norm.modelProfiles).toEqual({ main: "claude-sonnet-4-5", subagent: "claude-haiku-4-5" });
    expect(norm.permissions).toEqual({ allow: ["read_file"], ask: ["command:git push *"] });
    const invalid = normalize({ provider: "provider-que-nao-existe" } as never);
    expect(invalid.provider).toBeUndefined();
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
      baseURL: "https://api.siliconflow.com/v1",
      apiKey: "k",
      model: "m-base",
      reasoning: "high",
      modelProfiles: { main: "claude-sonnet-4-5", subagent: "gpt-5" },
      mcpServers: {},
    };
    const session = new AgentSession(config, {}, { cwd: tempDir(), stream: async function* () { yield { type: "done", content: "", reasoning: "", messages: [] }; } });
    expect(session.getState().model).toBe("claude-sonnet-4-5");
    expect(session.modelFor("subagent")).toBe("gpt-5");
    expect(session.modelFor("compaction")).toBe("claude-sonnet-4-5");
    const output: string[] = [];
    const ctx = { session, write: (t: string) => output.push(t), clearScreen: () => {} };
    expect(await handleSlashCommand("/model", ctx)).toBe("handled");
    expect(output.join("")).toContain("claude-sonnet-4-5");
    expect(output.join("")).toContain("gpt-5");
    expect(await handleSlashCommand("/model outro-modelo", ctx)).toBe("handled");
    expect(session.getState().model).toBe("outro-modelo");
    // A model switched by /model also feeds the roles without an explicit profile.
    expect(session.modelFor("compaction")).toBe("outro-modelo");
    expect(session.modelFor("subagent")).toBe("gpt-5");
    // Even inside llm.ts (which resolves the role from the config), the switched main wins.
    const runtimeMain = (session as unknown as { runtimeConfig: (s?: string, r?: string) => AppConfig }).runtimeConfig(undefined, "main");
    expect(resolveProfileModel(runtimeMain, "compaction")).toBe("outro-modelo");
    expect(resolveProfileModel(runtimeMain, "subagent")).toBe("gpt-5");
  });
});

describe("adapter anthropic-messages", () => {
  test("streams text, tool_use blocks, usage with cache read and sends cache_control breakpoints", async () => {
    const bodies: any[] = [];
    const lines = (events: unknown[]) => events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push(await req.json());
        if (bodies.length === 1) {
          return sse(lines([
            { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 0, output_tokens: 0 } } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Lendo." } },
            { type: "content_block_stop", index: 0 },
            { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } },
            { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"a.txt"}' } },
            { type: "content_block_stop", index: 1 },
            { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 42 } },
            { type: "message_stop" },
          ]));
        }
        return sse(lines([
          { type: "message_start", message: { usage: { input_tokens: 120, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Feito." } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } },
          { type: "message_stop" },
        ]));
      },
    });
    try {
      const config: AppConfig = {
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "k",
        model: "claude-sonnet-4-5",
        system: "Você é o siliconflower.",
        reasoning: "none",
        mcpServers: {},
        provider: "anthropic-messages",
      };
      const { events, tools } = await runChat(config);
      expect(tools).toEqual(["read_file"]);
      const toolCall = events.find((e) => e.type === "tool_call") as Extract<StreamEvent, { type: "tool_call" }>;
      expect(toolCall.name).toBe("read_file");
      expect(JSON.parse(toolCall.args)).toEqual({ path: "a.txt" });
      const done = events.find((e) => e.type === "done") as Extract<StreamEvent, { type: "done" }>;
      expect(done.content).toContain("Feito.");
      const usage = events.find((e) => e.type === "usage") as Extract<StreamEvent, { type: "usage" }>;
      expect(usage.promptTokens).toBe(120);
      expect(usage.cachedTokens).toBe(20);
      // Request shape: cache_control on the system block, last tool and last message block.
      const first = bodies[0];
      expect(first.model).toBe("claude-sonnet-4-5");
      expect(first.system[0].cache_control).toEqual({ type: "ephemeral" });
      expect(first.tools[0].cache_control).toEqual({ type: "ephemeral" });
      expect(first.messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
      expect(first.messages[0].role).toBe("user");
      // Second request carries the assistant tool_use and the tool_result as a user block.
      const second = bodies[1];
      const assistant = second.messages.find((m: any) => m.role === "assistant");
      expect(assistant.content.find((b: any) => b.type === "tool_use")).toMatchObject({ type: "tool_use", id: "toolu_1", name: "read_file" });
      const toolResult = second.messages.find((m: any) => m.role === "user" && m.content.some((b: any) => b.type === "tool_result"));
      expect(toolResult.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
    } finally {
      server.stop(true);
    }
  });

  test("rate limit 429 is retried once and the answer arrives", async () => {
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        requests++;
        if (requests === 1) {
          return new Response(JSON.stringify({ error: { type: "rate_limit_error", message: "slow down" } }), { status: 429 });
        }
        return sse([
          `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ]);
      },
    });
    try {
      const config: AppConfig = {
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "k",
        model: "claude-sonnet-4-5",
        reasoning: "none",
        mcpServers: {},
        provider: "anthropic-messages",
      };
      const { events } = await runChat(config);
      expect(requests).toBe(2);
      expect(events.some((e) => e.type === "retry")).toBe(true);
      expect((events.find((e) => e.type === "done") as Extract<StreamEvent, { type: "done" }>).content).toBe("ok");
    } finally {
      server.stop(true);
    }
  }, 20_000);
});

describe("adapter google-gemini", () => {
  test("streams text and functionCall, sends functionResponse and tools", async () => {
    const bodies: any[] = [];
    let paths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        paths.push(new URL(req.url).pathname + new URL(req.url).search);
        bodies.push(await req.json());
        if (bodies.length === 1) {
          return sseData([
            { candidates: [{ content: { role: "model", parts: [{ text: "Olá " }] } }] },
            {
              candidates: [{
                content: { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "a.txt" } } }] },
                finishReason: "STOP",
              }],
              usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 },
            },
          ]);
        }
        return sseData([{ candidates: [{ content: { role: "model", parts: [{ text: "fim" }] }, finishReason: "STOP" }] }]);
      },
    });
    try {
      const config: AppConfig = {
        baseURL: `http://127.0.0.1:${server.port}/v1beta`,
        apiKey: "k",
        model: "gemini-2.5-pro",
        system: "Você é o siliconflower.",
        reasoning: "none",
        mcpServers: {},
        provider: "google-gemini",
      };
      const { events, tools } = await runChat(config);
      expect(tools).toEqual(["read_file"]);
      expect(paths[0]).toBe("/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse");
      expect(bodies[0].systemInstruction.parts[0].text).toContain("siliconflower");
      expect(bodies[0].contents[0]).toMatchObject({ role: "user", parts: [{ text: "oi" }] });
      const toolCall = events.find((e) => e.type === "tool_call") as Extract<StreamEvent, { type: "tool_call" }>;
      expect(JSON.parse(toolCall.args)).toEqual({ path: "a.txt" });
      const second = bodies[1];
      const toolPart = second.contents.flatMap((c: any) => c.parts).find((p: any) => p.functionResponse);
      expect(toolPart.functionResponse.name).toBe("read_file");
      expect(toolPart.functionResponse.response.result).toBe("ok");
      const done = events.find((e) => e.type === "done") as Extract<StreamEvent, { type: "done" }>;
      expect(done.content).toContain("fim");
    } finally {
      server.stop(true);
    }
  });
});

describe("adapter openai-responses", () => {
  test("streams output_text and function_call, sends input items and function tools", async () => {
    const bodies: any[] = [];
    let paths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        paths.push(new URL(req.url).pathname);
        bodies.push(await req.json());
        if (bodies.length === 1) {
          return sseData([
            { type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "" } },
            { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"path":"a.txt"}' },
            { type: "response.output_item.done", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}' } },
            { type: "response.completed", response: { usage: { input_tokens: 30, output_tokens: 5, total_tokens: 35, input_tokens_details: { cached_tokens: 10 } } } },
          ]);
        }
        return sseData([
          { type: "response.output_text.delta", delta: "ok!" },
          { type: "response.completed", response: { usage: { input_tokens: 40, output_tokens: 4, total_tokens: 44 } } },
        ]);
      },
    });
    try {
      const config: AppConfig = {
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "k",
        model: "gpt-5",
        system: "Você é o siliconflower.",
        reasoning: "high",
        mcpServers: {},
        provider: "openai-responses",
      };
      const { events, tools } = await runChat(config);
      expect(tools).toEqual(["read_file"]);
      expect(paths[0]).toBe("/v1/responses");
      expect(bodies[0].model).toBe("gpt-5");
      expect(bodies[0].instructions).toContain("siliconflower");
      expect(bodies[0].max_output_tokens).toBe(128_000);
      expect(bodies[0].input[0]).toMatchObject({ role: "user", content: [{ type: "input_text", text: "oi" }] });
      expect(bodies[0].reasoning).toEqual({ effort: "high" });
      const second = bodies[1];
      const call = second.input.find((i: any) => i.type === "function_call");
      expect(call).toMatchObject({ call_id: "call_1", name: "read_file" });
      const output = second.input.find((i: any) => i.type === "function_call_output");
      expect(output).toMatchObject({ call_id: "call_1", output: "ok" });
      const done = events.find((e) => e.type === "done") as Extract<StreamEvent, { type: "done" }>;
      expect(done.content).toBe("ok!");
      const usage = events.find((e) => e.type === "usage") as Extract<StreamEvent, { type: "usage" }>;
      expect(usage.cachedTokens).toBe(10);
    } finally {
      server.stop(true);
    }
  });
});
