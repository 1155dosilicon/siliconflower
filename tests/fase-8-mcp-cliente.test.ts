import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { TS, importPath } from "./helpers/node.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager, qualifyMcpToolName } from "../src/mcp.js";
import { handleElicitation, parseElicitSchema, ELICITATION_TIMEOUT_MS } from "../src/services/elicitation.js";
import { resolveSamplingModel, samplingMessagesToChat, samplingOutputLimit, sampleViaProvider } from "../src/services/sampling.js";
import { completeFromCache, getMcpPromptCompletion, MAX_COMPLETION_VALUES } from "../src/services/completion.js";
import { AgentSession } from "../src/session.js";
import { startFakeProvider, type FakeProvider } from "./helpers/fake-provider.js";
import type { AppConfig, StreamEvent } from "../src/types.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-fase8-mcp-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sdk = join(import.meta.dirname, "..", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");
let mockServerFile = "";
let mockDir = "";

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "sf-fase8-mcp-mock-"));
  mockDir = dir;
  mockServerFile = join(dir, "mock-fase8.mts");
  writeFileSync(
    mockServerFile,
    `
import { Server } from ${JSON.stringify(importPath(sdk, "server", "index.js"))};
import { StdioServerTransport } from ${JSON.stringify(importPath(sdk, "server", "stdio.js"))};
import {
  CallToolRequestSchema,
  CompleteResultSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
} from ${JSON.stringify(importPath(sdk, "types.js"))};

const server = new Server(
  { name: "mock-fase8", version: "1.0.0" },
  { capabilities: { tools: {}, prompts: {}, resources: {}, logging: {}, completions: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: ["elicit", "sample", "complete", "log"].map((name) => ({
    name,
    description: "Sonda " + name,
    inputSchema: { type: "object", properties: {} },
  })),
}));

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [
    {
      name: "revisar",
      description: "Revisa um arquivo",
      arguments: [
        { name: "alvo", description: "arquivo alvo", required: true },
        { name: "modo" },
      ],
    },
    { name: "explicar", description: "Explica um tema" },
  ],
}));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    { uri: "anvil://skills/cpp", name: "cpp" },
    { uri: "anvil://skills/rust", name: "rust" },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const text = (value) => ({ content: [{ type: "text", text: value }] });
  if (name === "elicit") {
    const res = await server.elicitInput({
      message: "Informe os dados do formulário",
      requestedSchema: {
        type: "object",
        properties: {
          nome: { type: "string", title: "Nome" },
          confirmar: { type: "boolean", title: "Confirmar?" },
          cor: { type: "string", title: "Cor", enum: ["azul", "verde"] },
        },
      },
    });
    return text(JSON.stringify(res));
  }
  if (name === "sample") {
    try {
      const res = await server.createMessage({
        messages: [{ role: "user", content: { type: "text", text: "diga oi" } }],
        maxTokens: 999999,
        systemPrompt: "seja breve",
      });
      return text(JSON.stringify(res));
    } catch (e) {
      return text("ERRO: " + (e && e.message ? e.message : String(e)));
    }
  }
  if (name === "complete") {
    const res = await server.request(
      {
        method: "completion/complete",
        params: {
          ref: { type: "ref/prompt", name: "revisar" },
          argument: { name: "alvo", value: "a" },
        },
      },
      CompleteResultSchema
    );
    return text(JSON.stringify(res));
  }
  if (name === "log") {
    await server.sendLoggingMessage({
      level: "warning",
      logger: "teste",
      data: "token=segredo123456 chave sk-segredo-1234567890",
    });
    return text("enviado");
  }
  return text("?");
});

await server.connect(new StdioServerTransport());
`,
    "utf8"
  );
});

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (mockDir) rmSync(mockDir, { recursive: true, force: true });
});

function serverConfig(extra: Record<string, unknown> = {}) {
  return { command: process.execPath, args: [...TS, mockServerFile], timeoutMs: 30_000, ...extra };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return true;
    await wait(25);
  }
  return check();
}

describe("Fase 8 — cliente MCP: elicitation, sampling, completion e logging", () => {
  test("parseElicitSchema entende string, boolean, enum e array", () => {
    const fields = parseElicitSchema({
      type: "object",
      required: ["nome"],
      properties: {
        nome: { type: "string", title: "Nome", description: "seu nome" },
        confirmar: { type: "boolean" },
        cor: { type: "string", enum: ["azul", "verde"], enumNames: ["Azul", "Verde"] },
        tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
        pontos: { type: "integer", title: "Pontos" },
      },
    });
    expect(fields.map((f) => `${f.name}:${f.kind}`)).toEqual([
      "nome:string",
      "confirmar:boolean",
      "cor:enum",
      "tags:array",
      "pontos:number",
    ]);
    expect(fields[0]).toMatchObject({ title: "Nome", description: "seu nome", required: true });
    expect(fields[2]?.enumValues).toEqual(["azul", "verde"]);
    expect(fields[2]?.enumLabels).toEqual(["Azul", "Verde"]);
  });

  test("handleElicitation pergunta cada campo, responde accept/decline/cancel e respeita timeout", async () => {
    const schema = {
      type: "object",
      properties: {
        nome: { type: "string", title: "Nome" },
        confirmar: { type: "boolean", title: "Confirmar?" },
        cor: { type: "string", title: "Cor", enum: ["azul", "verde"] },
      },
    };
    const asked: string[] = [];
    const accepted = await handleElicitation({
      server: "mock",
      message: "Preencha",
      requestedSchema: schema,
      ask: async (question, options) => {
        asked.push(`${question}|${(options ?? []).join(",")}`);
        if (question.includes("Nome")) return "Ana";
        if (options?.includes("Sim")) return "Sim";
        return "verde";
      },
    });
    expect(accepted).toEqual({ action: "accept", content: { nome: "Ana", confirmar: true, cor: "verde" } });
    expect(asked[0]).toContain("[MCP mock] Preencha");
    expect(asked[1]).toContain("|Sim,Não");
    expect(asked[2]).toContain("|azul,verde");

    // No terminal: decline, reason in the log.
    const declined = await handleElicitation({ server: "mock", message: "Preencha", requestedSchema: schema });
    expect(declined).toEqual({ action: "decline" });

    // Cancelled by the turn signal.
    const controller = new AbortController();
    const cancelled = await handleElicitation({
      server: "mock",
      message: "Preencha",
      requestedSchema: schema,
      signal: controller.signal,
      ask: async () => {
        controller.abort();
        throw new Error("operação cancelada");
      },
    });
    expect(cancelled).toEqual({ action: "cancel" });

    // Timeout.
    const timedOut = await handleElicitation({
      server: "mock",
      message: "Preencha",
      requestedSchema: schema,
      timeoutMs: 20,
      ask: (_q, _o, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
        }),
    });
    expect(timedOut).toEqual({ action: "cancel" });
    expect(ELICITATION_TIMEOUT_MS).toBe(300_000);
  });

  test("sem terminal interativo, elicitation responde decline e sampling/sem hooks falha com erro claro", async () => {
    const cwd = tempDir();
    const mcp = new McpManager(cwd);
    try {
      await mcp.connectAll({ mock: serverConfig() });
      const elicit = await mcp.callTool(qualifyMcpToolName("mock", "elicit"), {});
      expect(elicit.isError).toBe(false);
      expect(JSON.parse(elicit.result)).toEqual({ action: "decline" });

      const sample = await mcp.callTool(qualifyMcpToolName("mock", "sample"), {});
      expect(sample.result).toContain("ERRO:");
      expect(sample.result).toContain("sampling");
    } finally {
      await mcp.close();
    }
  });

  test("elicitation interativa pela sessão: resposta do usuário volta como accept", async () => {
    const cwd = tempDir();
    const config: AppConfig = {
      baseURL: "http://127.0.0.1:1/v1",
      apiKey: "k",
      model: "modelo-teste",
      reasoning: "none",
      mcpServers: { mock: serverConfig() },
    };
    const toolResults: string[] = [];
    const session = new AgentSession(config, {}, {
      cwd,
      interactive: true,
      stream: async function* (opts) {
        const res = await opts.executeTool(qualifyMcpToolName("mock", "elicit"), {});
        toolResults.push(res.result);
        yield { type: "done", content: "fim", reasoning: "", messages: [{ role: "assistant", content: "fim" }] } as StreamEvent;
      },
    });
    try {
      await session.start();
      const stop = session.subscribe((state) => {
        if (!state.question) return;
        const question = state.question.question;
        const answer = question.includes("Nome") ? "Ana" : question.includes("Confirmar") ? "Sim" : "verde";
        queueMicrotask(() => {
          session.answer(answer);
        });
      });
      await session.send("use a ferramenta");
      stop();
      expect(toolResults.length).toBe(1);
      const parsed = JSON.parse(toolResults[0]!);
      expect(parsed.action).toBe("accept");
      expect(parsed.content).toEqual({ nome: "Ana", confirmar: true, cor: "verde" });
      // The tool result does not leak into an error state.
      expect(session.getState().error).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  describe("sampling", () => {
    let provider: FakeProvider;
    beforeAll(async () => {
      provider = await startFakeProvider();
    });
    afterAll(async () => {
      await provider.close();
    });

    test("resolveSamplingModel respeita o catálogo chinês (todos falam o mesmo protocolo)", () => {
      const qwen: AppConfig = {
        baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        apiKey: "k",
        model: "qwen4-max",
        reasoning: "none",
      };
      expect(resolveSamplingModel(qwen, { hints: [{ name: "qwen3.8-max" }] })).toBe("qwen3.8-max");
      expect(resolveSamplingModel(qwen, { hints: [{ name: "glm-5.4" }] })).toBe("glm-5.4");
      expect(resolveSamplingModel(qwen, { hints: [{ name: "gpt-5" }] })).toBe("qwen4-max");
      expect(resolveSamplingModel(qwen, { hints: [{ name: "modelo-que-nao-existe" }] })).toBe("qwen4-max");
      expect(resolveSamplingModel(qwen, { hints: [{}] })).toBe("qwen4-max");
      expect(resolveSamplingModel(qwen, undefined)).toBe("qwen4-max");
    });

    test("samplingOutputLimit limita maxTokens pelo outputBudget do modelo", () => {
      const config: AppConfig = { baseURL: "https://api.exemplo.test/v1", apiKey: "k", model: "modelo-simples", reasoning: "none" };
      expect(samplingOutputLimit(config, 999999)).toBe(32768);
      expect(samplingOutputLimit(config, 100)).toBe(100);
      expect(samplingOutputLimit(config, undefined)).toBe(1024);
      expect(samplingOutputLimit(config, -5)).toBe(1024);
      const deepseek: AppConfig = { ...config, model: "deepseek-ai/DeepSeek-V4-Pro" };
      expect(samplingOutputLimit(deepseek, 999999)).toBe(393_216);
    });

    test("samplingMessagesToChat converte texto e imagem e avisa sobre áudio", () => {
      const messages = samplingMessagesToChat([
        { role: "user", content: { type: "text", text: "olhe" } },
        {
          role: "user",
          content: [
            { type: "image", data: "UE5H", mimeType: "image/png" },
            { type: "audio", data: "TVAz", mimeType: "audio/mpeg" },
          ],
        },
        { role: "assistant", content: { type: "text", text: "vi" } },
      ]);
      expect(messages[0]).toEqual({ role: "user", content: "olhe" });
      expect(messages[1]?.media?.[0]).toMatchObject({ kind: "image", mime: "image/png", data: "UE5H" });
      expect(messages[1]?.content).toContain("áudio");
      expect(messages[2]).toEqual({ role: "assistant", content: "vi" });
    });

    test("sampling pelo servidor MCP usa o provedor configurado, limita maxTokens e redige segredos", async () => {
      const cwd = tempDir();
      const API_KEY = "sk-segredo-1234567890";
      const config: AppConfig = { baseURL: provider.baseURL, apiKey: API_KEY, model: "meu-modelo", reasoning: "none" };
      provider.requests.length = 0;
      provider.enqueue({ kind: "text", text: `resposta com ${API_KEY} vazando` });

      const mcp = new McpManager(cwd);
      mcp.setClientHooks({ sample: (_server, params, signal) => sampleViaProvider(config, params, signal) });
      try {
        await mcp.connectAll({ mock: serverConfig() });
        const res = await mcp.callTool(qualifyMcpToolName("mock", "sample"), {});
        expect(res.isError).toBe(false);
        const answer = JSON.parse(res.result) as { model: string; role: string; content: { type: string; text: string } };
        expect(answer.model).toBe("meu-modelo");
        expect(answer.role).toBe("assistant");
        expect(answer.content.type).toBe("text");
        expect(answer.content.text).toContain("***");
        expect(answer.content.text).not.toContain(API_KEY);

        const request = provider.requests[0]!;
        expect(request.model).toBe("meu-modelo");
        expect(request.json.max_completion_tokens).toBe(32768);
        const system = request.messages[0] as { role: string; content: string };
        expect(system.role).toBe("system");
        expect(system.content).toBe("seja breve");
        expect(JSON.stringify(request.messages)).toContain("diga oi");
      } finally {
        await mcp.close();
      }
    });

    test('"sampling": false desliga o sampling do servidor (erro claro)', async () => {
      const cwd = tempDir();
      const config: AppConfig = { baseURL: "http://127.0.0.1:1/v1", apiKey: "k", model: "m", reasoning: "none" };
      provider.enqueue({ kind: "text", text: "não deve ser usado" });
      const before = provider.requests.length;
      const mcp = new McpManager(cwd);
      mcp.setClientHooks({ sample: (_server, params, signal) => sampleViaProvider(config, params, signal) });
      try {
        await mcp.connectAll({ mock: serverConfig({ sampling: false }) });
        const res = await mcp.callTool(qualifyMcpToolName("mock", "sample"), {});
        // The sampling capability is not even announced: the server gets a method-not-found error.
        expect(res.result).toContain("ERRO:");
        expect(res.result).toMatch(/method|not found|sem suporte|não suporta|not support/i);
        expect(provider.requests.length).toBe(before);
      } finally {
        await mcp.close();
      }
    });
  });

  test("completion responde a partir dos caches (prompt e resource), com até 100 valores", async () => {
    const cwd = tempDir();
    const mcp = new McpManager(cwd);
    try {
      await mcp.connectAll({ mock: serverConfig() });
      const res = await mcp.callTool(qualifyMcpToolName("mock", "complete"), {});
      expect(res.isError).toBe(false);
      const parsed = JSON.parse(res.result) as { completion: { values: string[]; total: number; hasMore: boolean } };
      expect(parsed.completion.values).toEqual(["alvo"]);
      expect(parsed.completion.total).toBe(1);
      expect(parsed.completion.hasMore).toBe(false);
    } finally {
      await mcp.close();
    }

    const prompts = [
      { server: "s", name: "revisar", arguments: [{ name: "alvo" }, { name: "modo" }] },
      { server: "s", name: "explicar", arguments: [] },
    ];
    const resources = Array.from({ length: 150 }, (_, i) => ({ server: "s", uri: `anvil://skills/skill-${String(i).padStart(3, "0")}` }));
    const byUri = completeFromCache({ ref: { type: "ref/resource" }, argument: { name: "uri", value: "anvil://" } }, prompts, resources);
    expect(byUri.completion.values.length).toBe(MAX_COMPLETION_VALUES);
    expect(byUri.completion.total).toBe(150);
    expect(byUri.completion.hasMore).toBe(true);
    const byPromptArg = completeFromCache({ ref: { type: "ref/prompt", name: "revisar" }, argument: { name: "alvo", value: "MO" } }, prompts, resources);
    expect(byPromptArg.completion.values).toEqual(["modo"]);
  });

  test("autocomplete da CLI de /mcp:<servidor>:<prompt> e dos argumentos", () => {
    const prompts = [
      { server: "mock", name: "revisar", description: "Revisa", arguments: [{ name: "alvo", description: "arquivo alvo" }, { name: "modo" }] },
      { server: "mock", name: "explicar", arguments: [] },
    ];
    const servers = getMcpPromptCompletion("/mcp:mo", 7, prompts);
    expect(servers?.items[0]?.insert).toBe("/mcp:mock:");
    const names = getMcpPromptCompletion("/mcp:mock:re", 12, prompts);
    expect(names?.items[0]?.insert).toBe("/mcp:mock:revisar ");
    expect(names?.items[0]?.hint).toBe("Revisa");
    const args = getMcpPromptCompletion("/mcp:mock:revisar a", 19, prompts);
    expect(args?.items[0]?.insert).toBe("alvo=");
    expect(getMcpPromptCompletion("/mcp:mock:revisar alvo=x ", 24, prompts)).toBeUndefined();
  });

  test("logging: aceita o nível, grava notifications/message redigidas em /mcp", async () => {
    const cwd = tempDir();
    const mcp = new McpManager(cwd);
    try {
      await mcp.connectAll({ mock: serverConfig() });
      expect(mcp.serverLogLevel("mock")).toBe("info");
      const res = await mcp.callTool(qualifyMcpToolName("mock", "log"), {});
      expect(res.result).toBe("enviado");
      const arrived = await waitFor(() => mcp.serverMessageLogs("mock").length > 0);
      expect(arrived).toBe(true);
      const lines = mcp.serverMessageLogs("mock");
      const line = lines[lines.length - 1]!;
      expect(line).toContain("[warning] teste:");
      expect(line).toContain("token=***");
      expect(line).toContain("sk-***");
      expect(line).not.toContain("segredo123456");
      const details = mcp.serverDetails("mock");
      expect(details?.logs).toEqual(lines);
    } finally {
      await mcp.close();
    }
  });
});
