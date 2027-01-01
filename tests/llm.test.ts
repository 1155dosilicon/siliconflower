import { describe, expect, test } from "vitest";
import { buildMessages, buildTools, enrichError } from "../src/llm.js";
import type { AppConfig, ChatMessage, McpTool } from "../src/types.js";

const testConfig: AppConfig = {
  baseURL: "https://dashscope-intl.aliyuncs.com/apps/anthropic",
  apiKey: "test-key",
  // A generic model name: this file checks the message structure. The thinking
  // blocks that the Chinese families add have their own tests.
  model: "modelo-generico",
  system: "You are a helpful coding assistant.",
  reasoning: "high",
  mode: "programação",
};

describe("Anthropic Messages LLM adapter", () => {
  test("builds the message structure, with the system prompt apart", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Hello!" },
      { role: "assistant", content: "Hi! How can I help?" },
    ];

    expect(buildMessages(testConfig, messages)).toEqual({
      system: [{ type: "text", text: "You are a helpful coding assistant." }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Hello!" }] },
        { role: "assistant", content: [{ type: "text", text: "Hi! How can I help?" }] },
      ],
    });
  });

  test("properly formats tool calls and tool responses", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call_123",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"src/index.ts"}' },
          },
        ],
      },
      {
        role: "tool",
        content: "file content here",
        toolCallId: "call_123",
      },
    ];

    expect(buildMessages({ ...testConfig, system: undefined }, messages)).toEqual({
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_123", name: "read_file", input: { path: "src/index.ts" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_123", content: "file content here" }],
        },
      ],
    });
  });

  test("builds the tool definitions", () => {
    const tools: McpTool[] = [
      {
        server: "builtin",
        name: "test_tool",
        description: "A test tool",
        inputSchema: { type: "object", properties: { query: { type: "string" } } },
      },
    ];

    expect(buildTools(tools)).toEqual([
      {
        name: "test_tool",
        description: "A test tool",
        input_schema: { type: "object", properties: { query: { type: "string" } } },
      },
    ]);
  });

  test("enriches errors with HTTP status and helpful hints", () => {
    const err404 = { status: 404, message: "Not Found" };
    expect(enrichError(err404, testConfig)).toContain("confira o nome do modelo e o baseURL");

    const err401 = { status: 401, message: "Unauthorized" };
    expect(enrichError(err401, testConfig)).toContain("a chave de API é inválida");

    const workspace = { status: 400, message: "Workspace endpoint is invalid." };
    expect(enrichError(workspace, testConfig)).toContain("este endereço não existe na Alibaba");

    const notChat = { status: 400, message: "url error, please check url" };
    expect(enrichError(notChat, { ...testConfig, model: "wan2.7-image" })).toContain("não conversa");
  });
});
