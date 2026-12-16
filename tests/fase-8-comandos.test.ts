import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandCommand, loadCommands, MAX_COMMAND_CHARS, userCommandsDir } from "../src/commands.js";
import { getCompletion, rankCommands } from "../src/services/completion.js";
import { handleSlashCommand, SLASH_COMMANDS } from "../src/cli/commands.js";
import { createStyler } from "../src/cli/ansi.js";
import { AgentSession } from "../src/session.js";
import type { AppConfig, StreamEvent } from "../src/types.js";

const dirs: string[] = [];
const userFiles: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-fase8-cmd-"));
  dirs.push(dir);
  return dir;
}
function writeUserCommand(name: string, content: string): void {
  mkdirSync(userCommandsDir(), { recursive: true });
  const path = join(userCommandsDir(), name);
  writeFileSync(path, content, "utf8");
  userFiles.push(path);
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const file of userFiles.splice(0)) rmSync(file, { force: true });
});

const BASE: AppConfig = { baseURL: "https://api.exemplo.test/v1", apiKey: "k", model: "modelo-teste", reasoning: "none", mcpServers: {} };
const noopStream = async function* (): AsyncGenerator<StreamEvent> {
  yield { type: "done", content: "", reasoning: "", messages: [] };
};

function makeCtx(session: AgentSession) {
  const chunks: string[] = [];
  return {
    ctx: { session, write: (t: string) => void chunks.push(t), clearScreen: () => {}, styler: createStyler(false) },
    output: () => chunks.join(""),
  };
}

describe("Fase 8 — comandos / customizados", () => {
  test("carrega usuário e projeto, com o projeto sobrescrevendo o usuário", async () => {
    const cwd = tempDir();
    writeUserCommand("revisar.md", "---\ndescription: Revisa o diff\n---\nRevise $ARGUMENTS com atenção.\n");
    writeUserCommand("unico-usuario.md", "Só do usuário.\n");
    mkdirSync(join(cwd, ".siliconflower", "commands"), { recursive: true });
    writeFileSync(
      join(cwd, ".siliconflower", "commands", "revisar.md"),
      "---\ndescription: Revisão do projeto\n---\nRevise o projeto $ARGUMENTS.\n"
    );
    writeFileSync(join(cwd, ".siliconflower", "commands", "testar.md"), "Rode os testes.\n");

    const commands = await loadCommands(cwd, { reserved: SLASH_COMMANDS.map((c) => c.name) });
    const byName = new Map(commands.map((c) => [c.name, c]));
    expect(byName.get("revisar")?.scope).toBe("project");
    expect(byName.get("revisar")?.description).toBe("Revisão do projeto");
    expect(byName.get("revisar")?.prompt).toContain("Revise o projeto");
    expect(byName.get("unico-usuario")?.scope).toBe("user");
    expect(byName.get("testar")?.prompt).toBe("Rode os testes.");
  });

  test("ignora nome inválido, comando fixo colidente, corpo vazio e corta em 20 mil caracteres", async () => {
    const cwd = tempDir();
    writeUserCommand("Maiúsculo.md", "corpo");
    writeUserCommand("com espaço.md", "corpo");
    writeUserCommand("help.md", "tentar sobrescrever /help");
    writeUserCommand("vazio.md", "---\ndescription: sem corpo\n---\n   \n");
    writeUserCommand("gigante.md", "x".repeat(MAX_COMMAND_CHARS + 500));
    const commands = await loadCommands(cwd, { reserved: SLASH_COMMANDS.map((c) => c.name) });
    const names = commands.map((c) => c.name);
    expect(names).not.toContain("Maiúsculo");
    expect(names).not.toContain("com espaço");
    expect(names).not.toContain("help");
    expect(names).not.toContain("vazio");
    const gigante = commands.find((c) => c.name === "gigante");
    expect(gigante).toBeDefined();
    expect(gigante!.prompt.length).toBeLessThan(MAX_COMMAND_CHARS + 200);
    expect(gigante!.prompt).toContain("caracteres omitidos");
  });

  test("expande $ARGUMENTS (com e sem argumentos) e anexa quando não há placeholder", () => {
    expect(expandCommand({ prompt: "Revise $ARGUMENTS agora" }, "src/a.ts")).toBe("Revise src/a.ts agora");
    expect(expandCommand({ prompt: "Revise $ARGUMENTS agora" }, "")).toBe("Revise agora");
    expect(expandCommand({ prompt: "Rode os testes." }, "no pacote api")).toBe("Rode os testes.\n\nno pacote api");
    expect(expandCommand({ prompt: "Rode os testes." }, "")).toBe("Rode os testes.");
  });

  test("/nome [argumentos] vira mensagem de usuário; /commands e /help listam; /commands vazio responde em uma linha", async () => {
    const cwd = tempDir();
    writeUserCommand("resumir.md", "---\ndescription: Resume um arquivo\n---\nResuma o arquivo $ARGUMENTS em 3 frases.\n");
    const session = new AgentSession(BASE, {}, { cwd, stream: noopStream });
    try {
      const { ctx, output } = makeCtx(session);
      const slash = await handleSlashCommand("/resumir src/cli/index.ts", ctx);
      expect(slash).toEqual({ type: "send", text: "Resuma o arquivo src/cli/index.ts em 3 frases.", label: "/resumir" });

      expect(await handleSlashCommand("/commands", ctx)).toBe("handled");
      expect(output()).toContain("/resumir");
      expect(output()).toContain("(usuário)");
      expect(output()).toContain("Resume um arquivo");

      const help = makeCtx(session);
      expect(await handleSlashCommand("/help", help.ctx)).toBe("handled");
      expect(help.output()).toContain("Comandos do usuário:");
      expect(help.output()).toContain("/resumir");

      const unknown = makeCtx(session);
      expect(await handleSlashCommand("/nao-existe", unknown.ctx)).toBe("handled");
      expect(unknown.output()).toContain("Comando desconhecido");
    } finally {
      await session.close();
    }

    const empty = tempDir();
    rmSync(join(userCommandsDir(), "resumir.md"), { force: true });
    const emptySession = new AgentSession(BASE, {}, { cwd: empty, stream: noopStream });
    try {
      const { ctx, output } = makeCtx(emptySession);
      expect(await handleSlashCommand("/commands", ctx)).toBe("handled");
      expect(output().trim().split("\n").length).toBe(1);
      expect(output()).toContain("Nenhum comando / customizado");
    } finally {
      await emptySession.close();
    }
  });

  test("autocomplete inclui os comandos do usuário e /commands está em SLASH_COMMANDS", () => {
    expect(SLASH_COMMANDS.some((c) => c.name === "/commands")).toBe(true);
    const commands = [...SLASH_COMMANDS, { name: "/triagem", hint: "Faz a triagem" }];
    expect(rankCommands(commands, "tria")[0]?.name).toBe("/triagem");
    const completion = getCompletion("/tria", 5, { commands, files: [] });
    expect(completion?.kind).toBe("command");
    expect(completion?.items[0]?.insert).toBe("/triagem ");
  });
});
