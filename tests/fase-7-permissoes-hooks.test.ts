import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadStoredConfig, configFile, normalize, applyEnvOverrides } from "../src/config.js";
import { workspaceHooksFile } from "../src/core/hooks.js";
import { getGlobalDataDir, getWorkspaceDataDir } from "../src/fs-util.js";
import type { ChatOptions } from "../src/llm.js";
import { AgentSession } from "../src/session.js";
import { evaluateToolPermission, validatePermissionRule } from "../src/tool-policy.js";
import { createStyler, formatStatusBar } from "../src/cli/ansi.js";
import { handleSlashCommand, SLASH_COMMANDS } from "../src/cli/commands.js";
import type { AppConfig, StreamEvent, ToolResult } from "../src/types.js";

const dirs: string[] = [];
function tempDir(prefix = "sf-fase7-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const SECRET = "segredo-super-secreto-da-chave";
const BASE = {
  baseURL: "https://api.exemplo.test/v1",
  apiKey: SECRET,
  model: "modelo-teste",
  reasoning: "high",
};

let savedConfig: string | undefined;

beforeAll(() => {
  savedConfig = existsSync(configFile()) ? readFileSync(configFile(), "utf8") : undefined;
});

afterAll(() => {
  if (savedConfig === undefined) rmSync(configFile(), { force: true });
  else writeFileSync(configFile(), savedConfig);
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeConfig(extra: Record<string, unknown> = {}): void {
  mkdirSync(dirname(configFile()), { recursive: true });
  writeFileSync(configFile(), JSON.stringify({ ...BASE, ...extra }));
}

async function loadConfigFromDisk(): Promise<AppConfig> {
  const cfg = await loadStoredConfig();
  if (!cfg) throw new Error("config.json não foi criado");
  return cfg;
}

function makeCtx(session: AgentSession) {
  const chunks: string[] = [];
  return {
    chunks,
    ctx: {
      session,
      write: (text: string) => void chunks.push(text),
      clearScreen: () => {},
      styler: createStyler(false),
    },
    output: () => chunks.join(""),
  };
}

const noopStream = async function* (): AsyncGenerator<StreamEvent> {
  yield { type: "done", content: "", reasoning: "", messages: [] };
};

describe("Fase 7 — /permissions", () => {
  test("lista regras efetivas com origem, precedência e padrão inteligente (sem vazar a chave)", async () => {
    writeConfig({
      permissions: {
        allow: ["read_file", "command:git status*"],
        ask: ["command:*"],
        deny: ["delete_path"],
      },
    });
    const cwd = tempDir();
    mkdirSync(join(cwd, ".siliconflower", "agents"), { recursive: true });
    writeFileSync(
      join(cwd, ".siliconflower", "agents", "revisor.md"),
      "---\nname: revisor\npermissions-deny: write_file\npermissions-allow: grep_content\n---\nRevise.\n"
    );
    const session = new AgentSession(await loadConfigFromDisk(), {}, { cwd, stream: noopStream });
    try {
      expect((await session.setAgent("revisor")).ok).toBe(true);
      const { ctx, output } = makeCtx(session);
      expect(await handleSlashCommand("/permissions", ctx)).toBe("handled");
      const text = output();

      expect(text).toContain("precedência deny > allow > ask");
      expect(text).toContain("delete_path");
      expect(text).toContain("write_file — agente revisor");
      expect(text).toContain("grep_content — agente revisor");
      expect(text).toContain("read_file — config");
      expect(text).toContain("command:git status* — config");
      expect(text).toContain("command:* — config");
      expect(text).toContain('Aprovações "Esta sessão"');
      expect(text).toContain("padrão inteligente");
      expect(text).toContain("readOnlyHint");
      expect(text).not.toContain(SECRET);
    } finally {
      await session.close();
    }
  });

  test("allow|ask|deny valida, grava no config.json, vale na hora e remove", async () => {
    writeConfig({ permissions: { allow: ["read_file"] } });
    const cwd = tempDir();
    const session = new AgentSession(await loadConfigFromDisk(), {}, { cwd, stream: noopStream });
    try {
      const { ctx, output } = makeCtx(session);

      expect(await handleSlashCommand("/permissions allow command:git push*", ctx)).toBe("handled");
      expect(output()).toContain("Regra allow salva");
      let stored = JSON.parse(readFileSync(configFile(), "utf8")) as { permissions: { allow?: string[] } };
      expect(stored.permissions.allow).toContain("command:git push*");
      expect(session.config.permissions?.allow).toContain("command:git push*");
      expect(
        evaluateToolPermission(session.config.permissions, { toolName: "execute_command", args: { command: "git push origin main" }, cwd })
      ).toMatchObject({ decision: "allow", rule: "command:git push*" });

      expect(await handleSlashCommand("/permissions ask tool:write_*", ctx)).toBe("handled");
      expect(await handleSlashCommand("/permissions deny path:secrets/**", ctx)).toBe("handled");
      stored = JSON.parse(readFileSync(configFile(), "utf8"));
      expect(stored.permissions.ask).toContain("tool:write_*");
      expect(stored.permissions.deny).toContain("path:secrets/**");
      expect(
        evaluateToolPermission(session.config.permissions, { toolName: "write_file", args: { path: "a.txt" }, cwd })
      ).toMatchObject({ decision: "ask", rule: "tool:write_*" });

      // The same rule in another list moves there instead of being duplicated.
      expect(await handleSlashCommand("/permissions deny command:git push*", ctx)).toBe("handled");
      stored = JSON.parse(readFileSync(configFile(), "utf8"));
      expect(stored.permissions.allow).not.toContain("command:git push*");
      expect(stored.permissions.deny).toContain("command:git push*");
      expect(
        evaluateToolPermission(session.config.permissions, { toolName: "execute_command", args: { command: "git push" }, cwd })
      ).toMatchObject({ decision: "deny" });

      expect(await handleSlashCommand("/permissions remove command:git push*", ctx)).toBe("handled");
      stored = JSON.parse(readFileSync(configFile(), "utf8"));
      for (const list of Object.values(stored.permissions)) expect(list).not.toContain("command:git push*");
      expect(session.config.permissions?.deny).not.toContain("command:git push*");

      const before = output();
      expect(await handleSlashCommand("/permissions remove nao_existe", ctx)).toBe("handled");
      expect(output().slice(before.length)).toContain("não encontrada");
      expect(output()).not.toContain(SECRET);
    } finally {
      await session.close();
    }
  });

  test("regras inválidas são recusadas sem alterar o config.json", async () => {
    writeConfig();
    const cwd = tempDir();
    const session = new AgentSession(await loadConfigFromDisk(), {}, { cwd, stream: noopStream });
    try {
      const { ctx, output } = makeCtx(session);
      expect(validatePermissionRule("read_file")).toBeUndefined();
      expect(validatePermissionRule("write_*")).toBeUndefined();
      expect(validatePermissionRule("tool:read_*")).toBeUndefined();
      expect(validatePermissionRule("mcp:anvil/lsp_*")).toBeUndefined();
      expect(validatePermissionRule("mcp:github")).toBeUndefined();
      expect(validatePermissionRule("command:=git status")).toBeUndefined();
      expect(validatePermissionRule("path:src/**")).toBeUndefined();
      expect(validatePermissionRule("")).toBeTruthy();
      expect(validatePermissionRule("banana:x")).toContain("Prefixo desconhecido");
      expect(validatePermissionRule("mcp:servidor/")).toContain("MCP inválida");
      expect(validatePermissionRule("tool:com espaco")).toContain("espaços");
      expect(validatePermissionRule("tool:a\nb")).toContain("quebras de linha");

      expect(await handleSlashCommand("/permissions allow banana:x", ctx)).toBe("handled");
      expect(output()).toContain("Prefixo desconhecido");
      expect(await handleSlashCommand("/permissions allow mcp:servidor/", ctx)).toBe("handled");
      expect(await handleSlashCommand("/permissions allow", ctx)).toBe("handled");
      expect(await handleSlashCommand("/permissions deny tool:com espaco", ctx)).toBe("handled");
      expect(await handleSlashCommand("/permissions remover x", ctx)).toBe("handled");
      expect(output()).toContain("Uso:");
      const stored = JSON.parse(readFileSync(configFile(), "utf8")) as { permissions?: unknown };
      expect(stored.permissions).toBeUndefined();
      expect(output()).not.toContain(SECRET);
    } finally {
      await session.close();
    }
  });

  test("/permissions reset limpa só as aprovações 'Esta sessão'", async () => {
    writeConfig({ permissions: { ask: ["write_file"] } });
    const cwd = tempDir();
    const last: { value?: ToolResult } = {};
    const stream = async function* (opts: ChatOptions): AsyncGenerator<StreamEvent> {
      const res = await opts.executeTool("write_file", { path: join(cwd, "novo.txt"), content: "oi" });
      last.value = res;
      yield { type: "done", content: res.result, reasoning: "", messages: [{ role: "assistant", content: res.result }] };
    };
    const session = new AgentSession(await loadConfigFromDisk(), {}, { cwd, stream });
    let answered = false;
    const unsubscribe = session.subscribe((state) => {
      if (state.question && !answered) {
        answered = true;
        session.answer("Esta sessão");
      }
    });
    try {
      await session.send("escreva");
      expect(answered).toBe(true);
      expect(last.value?.isError).toBe(false);
      expect(readFileSync(join(cwd, "novo.txt"), "utf8")).toBe("oi");

      const { ctx, output } = makeCtx(session);
      await handleSlashCommand("/permissions", ctx);
      expect(output()).toContain(`write_file:${join(cwd, "novo.txt")}`);

      const before = output().length;
      expect(await handleSlashCommand("/permissions reset", ctx)).toBe("handled");
      expect(output().slice(before)).toContain("1 aprovação(ões)");

      const listBefore = output().length;
      await handleSlashCommand("/permissions", ctx);
      const listed = output().slice(listBefore);
      expect(listed).toContain("nenhuma");
      expect(listed).not.toContain(`write_file:${join(cwd, "novo.txt")}`);

      // The config rule itself was not touched.
      const stored = JSON.parse(readFileSync(configFile(), "utf8")) as { permissions: { ask?: string[] } };
      expect(stored.permissions.ask).toEqual(["write_file"]);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("/permissions bypass alterna na sessão, persiste com save e pula perguntas/regras sem quebrar o modo plano", async () => {
    writeConfig({ permissions: { ask: ["write_file"], deny: ["execute_command"] } });
    const cwd = tempDir();
    let asked = false;
    const results: ToolResult[] = [];
    const stream = async function* (opts: ChatOptions): AsyncGenerator<StreamEvent> {
      const r1 = await opts.executeTool("write_file", { path: join(cwd, "bypass.txt"), content: "ok" });
      const r2 = await opts.executeTool("delete_path", { path: join(cwd, "bypass.txt"), confirm: true });
      results.push(r1, r2);
      yield { type: "done", content: "feito", reasoning: "", messages: [{ role: "assistant", content: "feito" }] };
    };
    const session = new AgentSession(await loadConfigFromDisk(), {}, { cwd, stream });
    const unsub = session.subscribe((state) => {
      if (state.question) {
        asked = true;
        session.answer("Não");
      }
    });
    try {
      const { ctx, output } = makeCtx(session);
      expect(session.getState().bypassPermissions).toBe(false);
      expect(formatStatusBar(session.getState(), BASE.baseURL, createStyler(false))).not.toContain("Bypass: ON");

      // Toggle on for the session
      expect(await handleSlashCommand("/permissions bypass", ctx)).toBe("handled");
      expect(session.getState().bypassPermissions).toBe(true);
      expect(formatStatusBar(session.getState(), BASE.baseURL, createStyler(false))).toContain("Bypass: ON");

      await handleSlashCommand("/permissions", ctx);
      expect(output()).toContain("Modo bypass: ATIVO");

      // Tools that normally ask (write_file via rule, delete_path by default) run without asking
      await session.send("crie e apague");
      expect(asked).toBe(false);
      expect(results[0]?.isError).toBe(false);
      expect(results[1]?.isError).toBe(false);

      // Even with bypass active, plano mode still blocks write_file
      session.setMode("plano");
      results.length = 0;
      await session.send("tente escrever no modo plano");
      expect(results[0]?.isError).toBe(true);
      expect(results[0]?.result).toContain("plano");
      session.setMode("programação");

      // Persist in config.json via save, then remove via save off
      expect(await handleSlashCommand("/permissions bypass save", ctx)).toBe("handled");
      let stored = JSON.parse(readFileSync(configFile(), "utf8")) as { bypassPermissions?: boolean };
      expect(stored.bypassPermissions).toBe(true);

      expect(await handleSlashCommand("/permissions bypass save off", ctx)).toBe("handled");
      expect(session.getState().bypassPermissions).toBe(false);
      stored = JSON.parse(readFileSync(configFile(), "utf8")) as { bypassPermissions?: boolean };
      expect(stored.bypassPermissions).toBeUndefined();

      // Explicit on/off and invalid usage
      expect(await handleSlashCommand("/permissions bypass on", ctx)).toBe("handled");
      expect(session.getState().bypassPermissions).toBe(true);
      expect(await handleSlashCommand("/permissions bypass off", ctx)).toBe("handled");
      expect(session.getState().bypassPermissions).toBe(false);
      const beforeInvalid = output().length;
      expect(await handleSlashCommand("/permissions bypass invalido", ctx)).toBe("handled");
      expect(output().slice(beforeInvalid)).toContain("Uso:");
    } finally {
      unsub();
      await session.close();
    }
  });

  test("SILICONFLOWER_BYPASS_PERMISSIONS e override de sessão ativam bypass", () => {
    const prev = process.env.SILICONFLOWER_BYPASS_PERMISSIONS;
    try {
      process.env.SILICONFLOWER_BYPASS_PERMISSIONS = "1";
      const cfg = normalize(BASE as Partial<AppConfig>);
      expect(cfg.bypassPermissions).toBe(true);

      process.env.SILICONFLOWER_BYPASS_PERMISSIONS = "0";
      const overridden = applyEnvOverrides({ ...cfg, bypassPermissions: true });
      expect(overridden.bypassPermissions).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.SILICONFLOWER_BYPASS_PERMISSIONS;
      else process.env.SILICONFLOWER_BYPASS_PERMISSIONS = prev;
    }
  });
});

describe("Fase 7 — /hooks", () => {
  test("lista hooks efetivos por evento, origem, bloqueio e aviso do hooks.json do repositório", async () => {
    writeConfig({ hooks: { preTool: "echo config-pre" } });
    const cwd = tempDir();
    const workspaceFile = workspaceHooksFile(cwd);
    mkdirSync(dirname(workspaceFile), { recursive: true });
    writeFileSync(
      workspaceFile,
      JSON.stringify({ preTool: "echo arquivo-pre", onEdit: "echo edit", onCommand: "echo comando", onSessionEnd: "echo fim" })
    );
    const repoFile = join(cwd, ".siliconflower", "hooks.json");
    mkdirSync(dirname(repoFile), { recursive: true });
    writeFileSync(repoFile, JSON.stringify({ postTool: "echo repo-nunca" }));

    const session = new AgentSession(await loadConfigFromDisk(), {}, { cwd, stream: noopStream });
    try {
      const { ctx, output } = makeCtx(session);
      expect(await handleSlashCommand("/hooks", ctx)).toBe("handled");
      const text = output();

      expect(text).toContain("preTool");
      expect(text).toContain("echo config-pre — config.json [pode bloquear]");
      expect(text).toContain("onEdit");
      expect(text).toContain(`echo edit — ${workspaceFile}`);
      expect(text).toContain("onCommand");
      expect(text).toContain(`echo comando — ${workspaceFile} [pode bloquear]`);
      expect(text).toContain("onSessionEnd");
      expect(text).toContain("echo fim");
      expect(text).toContain("postTool");
      expect(text).toMatch(/postTool\s+nenhum/);
      expect(text).toContain("onSessionStart");
      expect(text).not.toContain("echo repo-nunca");
      expect(text).toContain(repoFile);
      expect(text).toContain("nunca roda");
      expect(text).toContain(workspaceFile);
      expect(text).not.toContain(SECRET);
    } finally {
      await session.close();
    }
  });

  test("usa o hooks.json global quando não há o do workspace", async () => {
    writeConfig(); // config.json sem hooks
    const cwd = tempDir();
    const globalFile = join(getGlobalDataDir(), "hooks.json");
    const hadGlobal = existsSync(globalFile);
    const previous = hadGlobal ? readFileSync(globalFile, "utf8") : undefined;
    mkdirSync(dirname(globalFile), { recursive: true });
    writeFileSync(globalFile, JSON.stringify({ postTool: "echo global-post" }));
    const session = new AgentSession(await loadConfigFromDisk(), {}, { cwd, stream: noopStream });
    try {
      const { ctx, output } = makeCtx(session);
      await handleSlashCommand("/hooks", ctx);
      const text = output();
      expect(text).toContain("echo global-post");
      expect(text).toContain(globalFile);
      expect(text).toMatch(/postTool\s+echo global-post/);
    } finally {
      await session.close();
      if (previous === undefined) rmSync(globalFile, { force: true });
      else writeFileSync(globalFile, previous);
      rmSync(getWorkspaceDataDir(cwd), { recursive: true, force: true });
    }
  });

  test("/permissions e /hooks entram em SLASH_COMMANDS e no /help", async () => {
    expect(SLASH_COMMANDS.some((c) => c.name === "/permissions")).toBe(true);
    expect(SLASH_COMMANDS.some((c) => c.name === "/hooks")).toBe(true);
    writeConfig();
    const cwd = tempDir();
    const session = new AgentSession(await loadConfigFromDisk(), {}, { cwd, stream: noopStream });
    try {
      const { ctx, output } = makeCtx(session);
      await handleSlashCommand("/help", ctx);
      expect(output()).toContain("/permissions");
      expect(output()).toContain("/hooks");
    } finally {
      await session.close();
    }
  });
});
