// A tiny MCP server (stdio) for tests: one tool, one resource and one prompt with arguments.
import { createInterface } from "node:readline";

const results: Record<string, (params: { arguments?: Record<string, string> }) => unknown> = {
  initialize: () => ({
    protocolVersion: "2025-06-18",
    capabilities: { tools: {}, prompts: {}, resources: {} },
    serverInfo: { name: "falso", version: "1" },
  }),
  ping: () => ({}),
  "tools/list": () => ({ tools: [{ name: "somar", description: "soma", inputSchema: { type: "object", properties: {} } }] }),
  "resources/list": () => ({ resources: [{ uri: "falso://um", name: "um" }] }),
  "resources/templates/list": () => ({ resourceTemplates: [] }),
  "prompts/list": () => ({
    prompts: [{ name: "previsao", description: "previsão do tempo", arguments: [{ name: "cidade", required: true }, { name: "dia" }] }],
  }),
  "prompts/get": (p) => ({ messages: [{ role: "user", content: { type: "text", text: `Qual a previsão para ${p.arguments?.cidade}?` } }] }),
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as { id?: number; method: string; params?: Record<string, never> };
  if (message.id === undefined) return;
  const result = results[message.method];
  const answer = result ? { result: result(message.params ?? {}) } : { error: { code: -32601, message: "no such method" } };
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer })}\n`);
});
