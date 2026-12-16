import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderLogo } from "../src/ascii.js";
import { createStyler, divider, formatStatusBar, stripAnsi, visibleLength } from "../src/cli/ansi.js";
import { handleSlashCommand } from "../src/cli/commands.js";
import { renderMarkdown, StreamingMarkdownRenderer } from "../src/cli/markdown.js";
import type { ChatOptions } from "../src/llm.js";
import { ConversationStore } from "../src/services/conversations.js";
import { AgentSession } from "../src/session.js";
import type { AppConfig, StreamEvent } from "../src/types.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-cli-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const CONFIG: AppConfig = {
  baseURL: "https://api.siliconflow.com/v1",
  apiKey: "sk-test",
  model: "deepseek-ai/DeepSeek-V4-Pro",
  reasoning: "high",
  mcpServers: {},
};

const echoStream = async function* (opts: ChatOptions): AsyncGenerator<StreamEvent> {
  const text = `eco: ${String(opts.messages.at(-1)?.content)}`;
  yield { type: "text", text };
  yield { type: "done", content: text, reasoning: "", messages: [{ role: "assistant", content: text }] };
};

describe("ascii logo", () => {
  test("picks wide, stacked or compact variant based on terminal width", () => {
    const wide = renderLogo(120);
    const stacked = renderLogo(60);
    const compact = renderLogo(30);

    expect(wide.color).toBe("magenta");
    expect(wide.art.split("\n").length).toBe(6);
    expect(stacked.art.split("\n").length).toBe(12);
    expect(compact.art).toBe("SILICONFLOWER");
  });
});

describe("cli ansi helpers", () => {
  test("strips ANSI sequences and measures visible width", () => {
    const s = createStyler(true);
    const styled = `${s.bold(s.cyan("voce>"))} olá`;
    expect(stripAnsi(styled)).toBe("voce> olá");
    expect(visibleLength(styled)).toBe(9);
  });

  test("formats status bar with model, reasoning, mode, tools, skills and tokens", () => {
    const plain = createStyler(false);
    const bar = formatStatusBar(
      {
        model: "mimo-v2.5-pro",
        reasoning: "high",
        mode: "programação",
        toolCount: 34,
        skillCount: 3,
        apiTokens: 5900,
        estimatedTokens: 100,
      },
      "https://api.siliconflow.com/v1",
      plain
    );
    expect(bar).toContain("Model: mimo-v2.5-pro");
    expect(bar).toContain("Reasoning: high");
    expect(bar).toContain("Mode: PROG");
    expect(bar).toContain("MCP: 0");
    expect(bar).toContain("Tools: 34");
    expect(bar).toContain("Skills: 3");
    expect(bar).toContain("Tokens: 5.9K");
    expect(divider(40, plain).length).toBe(40);

    const withMcp = formatStatusBar(
      {
        model: "mimo-v2.5-pro",
        reasoning: "high",
        mode: "programação",
        mcpActive: 2,
        mcpTotal: 3,
        toolCount: 40,
        skillCount: 1,
        apiTokens: 1000,
        estimatedTokens: 100,
      },
      "https://api.siliconflow.com/v1",
      plain
    );
    expect(withMcp).toContain("MCP: 2/3");
  });
});

describe("cli markdown renderer", () => {
  test("renders headings, bullets, inline code, bold and fenced diffs", () => {
    const s = createStyler(true);
    const md = [
      "# Título",
      "- item com `codigo` e **negrito**",
      "```diff",
      "+linha nova",
      "-linha velha",
      "```",
    ].join("\n");
    const rendered = renderMarkdown(md, s);
    expect(rendered).toContain("\x1b[34m"); // heading blue
    expect(rendered).toContain("\x1b[33mcodigo\x1b[0m"); // inline code yellow
    expect(rendered).toContain("\x1b[1mnegrito\x1b[0m"); // bold
    expect(rendered).toContain("\x1b[32m+linha nova\x1b[0m"); // diff +
    expect(rendered).toContain("\x1b[31m-linha velha\x1b[0m"); // diff -
    expect(stripAnsi(rendered)).toContain("• item com codigo e negrito");
  });

  test("streams chunks across line boundaries without losing text", () => {
    const renderer = new StreamingMarkdownRenderer(createStyler(false));
    let out = "";
    out += renderer.push("Olá ");
    out += renderer.push("**mundo**\nSegunda ");
    out += renderer.push("linha");
    out += renderer.flush();
    expect(out).toBe("Olá mundo\nSegunda linha\n");
  });
});

describe("cli slash commands", () => {
  test("handles /mode, /reasoning, /new, /conversations, /resume, /mcp, /help, /clear and /exit", async () => {
    const store = new ConversationStore(tempDir());
    const session = new AgentSession(CONFIG, {}, { stream: echoStream, store });
    await session.start();
    const styler = createStyler(false);
    let output = "";
    let cleared = 0;
    const ctx = {
      session,
      styler,
      write: (t: string) => { output += t; },
      clearScreen: () => { cleared++; },
    };

    try {
      expect(await handleSlashCommand("mensagem normal", ctx)).toBe("not_command");

      expect(await handleSlashCommand("/help", ctx)).toBe("handled");
      expect(output).toContain("/mode");
      expect(output).toContain("Shift+Tab");

      expect(await handleSlashCommand("/mode plano", ctx)).toBe("handled");
      expect(session.getState().mode).toBe("plano");

      expect(await handleSlashCommand("/mode", ctx)).toBe("handled");
      expect(session.getState().mode).toBe("programação");

      expect(await handleSlashCommand("/reasoning low", ctx)).toBe("handled");
      expect(session.getState().reasoning).toBe("low");

      await session.send("primeira pergunta");
      const firstId = session.getState().conversationId!;

      expect(await handleSlashCommand("/new", ctx)).toBe("handled");
      expect(session.getState().conversationId).toBeNull();

      output = "";
      expect(await handleSlashCommand("/conversations", ctx)).toBe("handled");
      expect(output).toContain(firstId);

      output = "";
      expect(await handleSlashCommand("/resume 1", ctx)).toBe("handled");
      expect(session.getState().conversationId).toBe(firstId);

      output = "";
      expect(await handleSlashCommand("/mcp", ctx)).toBe("handled");
      expect(output).toContain("Nenhum servidor MCP");

      expect(await handleSlashCommand("/clear", ctx)).toBe("handled");
      expect(cleared).toBe(1);

      expect(await handleSlashCommand("/exit", ctx)).toBe("exit");
    } finally {
      await session.close();
    }
  });
});
