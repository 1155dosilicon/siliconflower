import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateToolPermission, permissionRequestKey, rememberedPermissionRule, defaultPermission, type PermissionRequest } from "../src/tool-policy.js";
import { hookBlockReason } from "../src/core/hooks.js";
import { runBuiltin } from "../src/tools.js";
import { AgentSession } from "../src/session.js";
import { saveConfig, loadStoredConfig, configFile } from "../src/config.js";
import type { AppConfig, StreamEvent, ToolResult } from "../src/types.js";
import type { ChatOptions } from "../src/llm.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-perm-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const BASE: AppConfig = {
  baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  apiKey: "k",
  model: "m",
  reasoning: "high",
  mcpServers: {},
};

function request(toolName: string, args: Record<string, unknown> = {}, extra: Partial<PermissionRequest> = {}): PermissionRequest {
  return { toolName, args, cwd: "/projeto", ...extra };
}

describe("avaliação de regras de permissão", () => {
  test("deny vence allow e ask; allow explícito vence ask amplo", () => {
    expect(evaluateToolPermission({ deny: ["execute_command"], allow: ["*"] }, request("execute_command", { command: "ls" })).decision).toBe("deny");
    expect(evaluateToolPermission({ allow: ["command:git *"], ask: ["command:*"] }, request("execute_command", { command: "git status" })).decision).toBe("allow");
    expect(evaluateToolPermission({ ask: ["command:*"] }, request("execute_command", { command: "rm x" })).decision).toBe("ask");
    expect(evaluateToolPermission({ ask: ["command:*"] }, request("read_file", { path: "a" })).decision).toBe("allow");
  });

  test("tool name globs and prefixes", () => {
    expect(evaluateToolPermission({ deny: ["write_*"] }, request("write_file", { path: "a" }))).toMatchObject({ decision: "deny", rule: "write_*", defaulted: false });
    expect(evaluateToolPermission({ allow: ["tool:read_file"] }, request("read_file", { path: "a" })).decision).toBe("allow");
    expect(evaluateToolPermission({ deny: ["edit_file"] }, request("read_file", { path: "a" })).decision).toBe("allow");
  });

  test("MCP rules by server/tool and smart defaults from annotations", () => {
    const mcp = { server: "anvil", name: "mcp_anvil_lsp_hover_1234", originalName: "lsp_hover", annotations: { readOnlyHint: true } };
    expect(evaluateToolPermission({ allow: ["mcp:anvil/lsp_*"] }, request("mcp_anvil_lsp_hover_1234", {}, { mcpTool: mcp })).decision).toBe("allow");
    expect(evaluateToolPermission({ deny: ["mcp:anvil/*"] }, request("mcp_anvil_lsp_hover_1234", {}, { mcpTool: mcp })).decision).toBe("deny");
    expect(evaluateToolPermission({ deny: ["mcp:outro"] }, request("mcp_anvil_lsp_hover_1234", {}, { mcpTool: mcp })).decision).toBe("allow");
    expect(defaultPermission(request("x", {}, { mcpTool: mcp }))).toBe("allow");
    expect(defaultPermission(request("x", {}, { mcpTool: { server: "s", name: "n", annotations: { destructiveHint: true } } }))).toBe("ask");
    expect(defaultPermission(request("delete_path", {}, { destructive: true }))).toBe("ask");
    expect(defaultPermission(request("edit_file"))).toBe("allow");
  });

  test("command rules: glob and exact (=) form; path rules relative to cwd", () => {
    expect(evaluateToolPermission({ allow: ["shell:git status"] }, request("execute_command", { command: "git status" })).decision).toBe("allow");
    expect(evaluateToolPermission({ deny: ["command:rm -rf *"] }, request("execute_command", { command: "rm -rf build" })).decision).toBe("deny");
    // `=` means exact text: no glob interpretation.
    expect(evaluateToolPermission({ allow: ["command:=echo a * b"] }, request("execute_command", { command: "echo a * b" })).decision).toBe("allow");
    expect(evaluateToolPermission({ ask: ["command:=echo a * b"] }, request("execute_command", { command: "echo a x b" })).decision).toBe("allow");

    expect(evaluateToolPermission({ allow: ["path:src/**"] }, request("write_file", { path: "src/a/b.ts" })).decision).toBe("allow");
    expect(evaluateToolPermission({ allow: ["path:src/**"] }, request("write_file", { path: "docs/a.md" })).decision).toBe("allow");
    expect(evaluateToolPermission({ deny: ["path:*.env"] }, request("write_file", { path: "/projeto/.env" })).decision).toBe("deny");
    // A rule that starts with "/" is an absolute path, and on Windows those start with the drive.
    if (process.platform !== "win32") expect(evaluateToolPermission({ deny: ["path:/etc/**"] }, request("read_file", { path: "/etc/passwd" })).decision).toBe("deny");
    if (process.platform === "win32") {
      const denied = (rule: string, path: string) => evaluateToolPermission({ deny: [rule] }, { ...request("read_file", { path }), cwd: "C:\\proj" }).decision === "deny";
      expect(denied("path:C:/Users/x/**", "c:\\users\\X\\a")).toBe(true);
      expect(denied("path:C:/Users/x/**", "C:\\Users\\y\\a")).toBe(false);
      for (const path of [".env", ".ENV", ".env::$DATA", ".env.", "\\\\?\\C:\\proj\\.env", "\\\\localhost\\c$\\proj\\.env"]) expect([path, denied("path:**/.env", path)]).toEqual([path, true]);
    }
    // destination/source of move_path also count as paths.
    expect(evaluateToolPermission({ deny: ["path:segredo/**"] }, request("move_path", { source: "a", destination: "segredo/b" })).decision).toBe("deny");
  });

  test("request key and remembered rule", () => {
    expect(permissionRequestKey(request("execute_command", { command: "rm x" }))).toBe("command:rm x");
    expect(permissionRequestKey(request("write_file", { path: "a.txt" }))).toBe("write_file:a.txt");
    expect(rememberedPermissionRule(request("execute_command", { command: "rm x" }))).toBe("command:=rm x");
    expect(rememberedPermissionRule(request("write_file", { path: "a.txt" }))).toBe("write_file");
  });

  test("hookBlockReason reads non-zero failure and the block: prefix", () => {
    expect(hookBlockReason(undefined)).toBeUndefined();
    expect(hookBlockReason({ executed: true, output: "tudo certo" })).toBeUndefined();
    expect(hookBlockReason({ executed: true, output: "block: não pode", error: undefined })).toBe("não pode");
    expect(hookBlockReason({ executed: true, output: "nao mexa", error: "código de saída 1" })).toBe("nao mexa");
    expect(hookBlockReason({ executed: true, error: "código de saída 2" })).toBe("código de saída 2");
  });
});

function toolCallingStream(call: (opts: ChatOptions) => Promise<ToolResult>, state: { last?: ToolResult }): typeof import("../src/session.js").AgentSession extends never ? never : any {
  return async function* (opts: ChatOptions): AsyncGenerator<StreamEvent> {
    const res = await call(opts);
    state.last = res;
    yield { type: "done", content: res.result, reasoning: "", messages: [{ role: "assistant", content: res.result }] };
  };
}

describe("permissões na sessão", () => {
  test("regra deny bloqueia a ferramenta e o motivo volta ao modelo", async () => {
    const dir = tempDir();
    const state: { last?: ToolResult } = {};
    const session = new AgentSession(
      { ...BASE, permissions: { deny: ["write_file"] } },
      {},
      {
        cwd: dir,
        stream: toolCallingStream((opts) => opts.executeTool("write_file", { path: join(dir, "x.txt"), content: "oi" }), state),
      }
    );
    await session.send("escreva");
    expect(state.last?.isError).toBe(true);
    expect(state.last?.result).toContain("PERMISSÃO NEGADA");
    expect(existsSync(join(dir, "x.txt"))).toBe(false);
  });

  test("ask responde 'Esta sessão' (E): aprova agora e nas próximas chamadas iguais", async () => {
    const dir = tempDir();
    const state: { last?: ToolResult } = {};
    const session = new AgentSession(
      { ...BASE, permissions: { ask: ["command:echo *"] } },
      {},
      { cwd: dir, stream: toolCallingStream((opts) => opts.executeTool("execute_command", { command: "echo permitido" }), state) }
    );
    let questions = 0;
    session.subscribe((s) => {
      if (s.question && s.question.shortcuts?.some((x) => x.key === "E")) {
        questions++;
        const options = s.question.options ?? [];
        expect(options).toEqual(["Sim", "Não", "Esta sessão", "Projeto"]);
        queueMicrotask(() => session.answer("E"));
      }
    });
    await session.send("um");
    expect(state.last?.isError).toBe(false);
    expect(state.last?.result).toContain("permitido");
    expect(questions).toBe(1);
    await session.send("dois");
    expect(state.last?.isError).toBe(false);
    expect(questions).toBe(1);
  });

  test("ask responde 'Não' (N): nega e o comando não roda", async () => {
    const dir = tempDir();
    const state: { last?: ToolResult } = {};
    const session = new AgentSession(
      { ...BASE, permissions: { ask: ["command:echo *"] } },
      {},
      { cwd: dir, stream: toolCallingStream((opts) => opts.executeTool("execute_command", { command: `echo negado > ${join(dir, "nao.txt")}` }), state) }
    );
    session.subscribe((s) => {
      if (s.question?.shortcuts?.some((x) => x.key === "N")) queueMicrotask(() => session.answer("N"));
    });
    await session.send("rode");
    expect(state.last?.isError).toBe(true);
    expect(state.last?.result).toContain("O usuário negou");
    expect(existsSync(join(dir, "nao.txt"))).toBe(false);
  });

  test("ask respondida com número da opção também funciona (3 = Esta sessão)", async () => {
    const dir = tempDir();
    const state: { last?: ToolResult } = {};
    const session = new AgentSession(
      { ...BASE, permissions: { ask: ["command:echo *"] } },
      {},
      { cwd: dir, stream: toolCallingStream((opts) => opts.executeTool("execute_command", { command: "echo numero" }), state) }
    );
    session.subscribe((s) => {
      if (s.question?.shortcuts?.length) queueMicrotask(() => session.answer("3"));
    });
    await session.send("rode");
    expect(state.last?.isError).toBe(false);
    expect(state.last?.result).toContain("numero");
  });

  test("ask sem terminal interativo vira recusa com instrução de como liberar", async () => {
    const dir = tempDir();
    const state: { last?: ToolResult } = {};
    const session = new AgentSession(
      { ...BASE, permissions: { ask: ["command:echo *"] } },
      {},
      {
        cwd: dir,
        interactive: false,
        stream: toolCallingStream((opts) => opts.executeTool("execute_command", { command: "echo bla" }), state),
      }
    );
    await session.send("rode");
    expect(state.last?.isError).toBe(true);
    expect(state.last?.result).toContain("PERMISSÃO NECESSÁRIA");
    expect(state.last?.result).toContain("/permissions allow");
  });

  test("'Projeto' (P) salva a regra no config.json e libera a ferramenta", async () => {
    const dir = tempDir();
    const state: { last?: ToolResult } = {};
    const storedBefore = await loadStoredConfig();
    await saveConfig({ ...BASE, model: "m", reasoning: "high" });
    try {
      const session = new AgentSession(
        { ...BASE, permissions: { ask: ["write_file"] } },
        {},
        {
          cwd: dir,
          stream: toolCallingStream((opts) => opts.executeTool("write_file", { path: join(dir, "projeto.txt"), content: "ok" }), state),
        }
      );
      session.subscribe((s) => {
        if (s.question?.shortcuts?.some((x) => x.key === "P")) queueMicrotask(() => session.answer("P"));
      });
      await session.send("escreva");
      expect(state.last?.isError).toBe(false);
      expect(existsSync(join(dir, "projeto.txt"))).toBe(true);
      const saved = await loadStoredConfig();
      expect(saved?.permissions?.allow).toContain("write_file");
      expect(session.config.permissions?.allow).toContain("write_file");
    } finally {
      if (storedBefore) await saveConfig(storedBefore);
      else rmSync(configFile(), { force: true });
    }
  });
});

describe("hooks bloqueantes", () => {
  test("preTool com 'block:' bloqueia e o motivo chega ao modelo", async () => {
    const dir = tempDir();
    const config: AppConfig = { ...BASE, hooks: { preTool: "echo 'block: nao mexa nesse arquivo'" } };
    const res = await runBuiltin("write_file", { path: join(dir, "x.txt"), content: "oi" }, { config, cwd: dir });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("[BLOQUEADO PELO HOOK preTool]");
    expect(res.result).toContain("nao mexa nesse arquivo");
    expect(existsSync(join(dir, "x.txt"))).toBe(false);
  });

  test("preTool com saída diferente de zero bloqueia com o stderr como motivo", async () => {
    const dir = tempDir();
    const config: AppConfig = { ...BASE, hooks: { preTool: "echo 'proibido pelo projeto' >&2; exit 3" } };
    const res = await runBuiltin("create_directory", { path: join(dir, "nova") }, { config, cwd: dir });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("proibido pelo projeto");
    expect(existsSync(join(dir, "nova"))).toBe(false);
  });

  test("onCommand bloqueia o comando antes de executar", async () => {
    const dir = tempDir();
    const marker = join(dir, "executou.txt");
    const config: AppConfig = { ...BASE, hooks: { onCommand: "echo 'block: comando proibido'" } };
    const res = await runBuiltin("execute_command", { command: `echo feito > ${marker}` }, { config, cwd: dir });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("[BLOQUEADO PELO HOOK onCommand]");
    expect(res.result).toContain("comando proibido");
    expect(existsSync(marker)).toBe(false);
  });

  test("hook que permite não atrapalha a ferramenta", async () => {
    const dir = tempDir();
    const config: AppConfig = { ...BASE, hooks: { preTool: "echo ok" } };
    const res = await runBuiltin("write_file", { path: join(dir, "ok.txt"), content: "oi" }, { config, cwd: dir });
    expect(res.isError).toBe(false);
    expect(existsSync(join(dir, "ok.txt"))).toBe(true);
  });
});
