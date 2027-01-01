import { afterAll, describe, expect, test } from "vitest";
import { TS, TS_LINE, sleep, start } from "./helpers/node.js";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsoleScreen } from "./helpers/console-screen.js";
import { isWin, processIds } from "./helpers/processes.js";
import { startFakeProvider, type FakeProvider, type FakeScript } from "./helpers/fake-provider.js";
import { flat } from "./helpers/wire.js";

// The Rust interface with the real engine, typed at in a real terminal (tmux, or a Windows
// pseudoconsole). Only the provider is fake. Skipped without tmux on Linux or without the interface built (`cd tela && cargo build`).
const ROOT = join(import.meta.dirname, "..");
const BINARY = ["debug", "release"]
  .map((kind) => join(ROOT, "tela", "target", kind, isWin ? "siliconflower-tela.exe" : "siliconflower-tela"))
  .filter(existsSync)
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
const ready = Boolean(BINARY) && (isWin || spawnSync("tmux", ["-V"]).status === 0);

// All the tests open at once, and on Windows each command opens a PowerShell.
const [PATIENCE, LIMIT] = isWin ? [45_000, 150_000] : [15_000, 60_000];

const dirs: string[] = [];
afterAll(async () => {
  // On Windows a folder stays busy until the engine that was using it has saved and left.
  for (const dir of dirs) {
    for (let tries = 0; ; tries++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (tries > 60) throw error;
        await sleep(200);
      }
    }
  }
}, 30_000);
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-tela-"));
  dirs.push(dir);
  return dir;
}

let counter = 0;
class Screen {
  private readonly server = `sf-tela-${process.pid}-${counter++}`;
  readonly project = tempDir();
  readonly dataDir = tempDir();
  readonly env: Record<string, string>;
  private console?: ConsoleScreen;

  constructor(readonly fake: FakeProvider, config: Record<string, unknown>, setup?: (project: string) => void) {
    setup?.(this.project);
    const base = { baseURL: "https://exemplo.invalid/v1", apiKey: "chave-local", model: "m", reasoning: "high", mcpServers: {}, ...config };
    writeFileSync(join(this.dataDir, "config.json"), JSON.stringify(base));
    const engine = join(this.dataDir, isWin ? "engine.cmd" : "engine");
    const index = join(ROOT, "src", "index.tsx");
    writeFileSync(engine, isWin ? `@"${process.execPath}" ${TS_LINE} "${index}" %*\r\n` : `#!/bin/sh\nexec '${process.execPath}' ${TS_LINE} '${index}' "$@"\n`);
    chmodSync(engine, 0o755);
    this.env = {
      [isWin ? "USERPROFILE" : "HOME"]: tempDir(),
      SILICONFLOWER_DATA_DIR: this.dataDir,
      SILICONFLOWER_BASE_URL: fake.baseURL,
      SILICONFLOWER_API_KEY: "chave-local",
      SILICONFLOWER_MODEL: "fake-model",
      SILICONFLOWER_NO_UPDATE_CHECK: "1",
      SILICONFLOWER_ENGINE: engine,
    };
    if (isWin) {
      this.console = new ConsoleScreen([BINARY!], this.project, this.env);
      return;
    }
    const vars = Object.entries(this.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    this.tmux("-f", "/dev/null", "new-session", "-d", "-x", "100", "-y", "30", "-c", this.project, ...vars, BINARY!);
    this.tmux("set-option", "-g", "remain-on-exit", "on");
  }
  tmux(...args: string[]): string {
    return spawnSync("tmux", ["-L", this.server, ...args], { encoding: "utf8", env: { ...process.env, TMUX: "" } }).stdout;
  }
  text(): string {
    return this.console?.text() ?? this.tmux("capture-pane", "-p");
  }
  async sees(what: string | RegExp): Promise<string> {
    const limit = Date.now() + PATIENCE;
    for (;;) {
      const text = this.text();
      if (typeof what === "string" ? text.includes(what) : what.test(text)) return text;
      if (Date.now() > limit) throw new Error(`não apareceu ${what}:\n${text}`);
      await sleep(25);
    }
  }
  /** The turn ends a little after its last text; until then the commands are refused. */
  async idle(): Promise<void> {
    const limit = Date.now() + PATIENCE;
    while (this.text().includes("s · Esc cancela")) {
      if (Date.now() > limit) throw new Error(`o turno não acabou:\n${this.text()}`);
      await sleep(25);
    }
  }
  /** Asks tmux instead of reading "Pane is dead": under load, tmux 3.4 does not always draw it. */
  async ended(): Promise<void> {
    const limit = Date.now() + PATIENCE;
    while (this.console ? !this.console.ended : this.tmux("display-message", "-p", "#{pane_dead}").trim() !== "1") {
      if (Date.now() > limit) throw new Error(`não terminou:\n${this.text()}`);
      await sleep(25);
    }
  }
  /** Names as tmux has them. */
  press(...keys: string[]): void {
    if (this.console) this.console.press(...keys);
    else this.tmux("send-keys", ...keys);
  }
  type(text: string, enter = true): void {
    if (this.console) return this.console.type(text, enter);
    this.press("-l", text);
    if (enter) this.press("Enter");
  }
  paste(text: string): void {
    this.console!.paste(text);
  }
  /** Waits until everything typed so far has reached the terminal. */
  async typed(): Promise<void> {
    await this.console?.typed();
  }
  async ready(): Promise<void> {
    await this.sees("Modelo: fake-model");
  }
  /** Waits until the question takes an answer, and gives it. */
  async answer(text: string): Promise<void> {
    await this.sees("Responda de 1 a 4");
    this.type(text);
  }
  /** Leaves and opens it again in the same project. */
  async reopen(...args: string[]): Promise<void> {
    this.type("/sair");
    await this.ended();
    if (isWin) this.console = new ConsoleScreen([BINARY!, ...args], this.project, this.env);
    else this.tmux("respawn-pane", "-k", "-c", this.project, BINARY!, ...args);
    await this.ready();
  }
  close(): void {
    if (this.console) this.console.close();
    else this.tmux("kill-server");
  }
}

async function withScreen(scripts: FakeScript[], config: Record<string, unknown>, run: (s: Screen) => Promise<void>, setup?: (project: string) => void): Promise<void> {
  const fake = await startFakeProvider(scripts);
  const screen = new Screen(fake, config, setup);
  try {
    await screen.ready();
    await run(screen);
  } finally {
    screen.close();
    await fake.close();
  }
}

const command = (cmd: string): FakeScript => ({ kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: cmd } }] });
/** What `echo x > file` leaves: Windows PowerShell writes UTF-16 with CRLF. */
const written = (path: string) => readFileSync(path, isWin ? "utf16le" : "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
/** The engine itself: not the .cmd that opens it, nor who takes care of both. */
const engineOf = (dataDir: string) => {
  const folder = dataDir.split("\\").at(-1)!;
  const script = processIds(new RegExp(`cmd\\.exe.*${folder}`)).at(-1);
  const child = `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${script}" | Where-Object Name -ne conhost.exe).ProcessId`;
  return Number(spawnSync("powershell.exe", ["-NoProfile", "-Command", child], { encoding: "utf8" }).stdout.trim());
};
const END: FakeScript = { kind: "text", text: "Terminei **tudo**." };
const ASK = { permissions: { ask: ["command:echo *"] } };
const lastTool = (fake: FakeProvider) =>
  flat(fake.requests.at(-1)!.json).filter((m) => m.role === "tool").at(-1)?.content ?? "";

describe.skipIf(!ready)("tela em Rust com o motor", () => {
  const each = test.concurrent;

  each("uma tarefa inteira: texto, edição com diff, comando ao vivo e fim", () =>
    withScreen(
      [
        { kind: "tool_calls", text: "Vou mudar.", calls: [{ name: "edit_file", arguments: { path: "a.txt", oldText: "antigo", newText: "novo" } }] },
        command("echo ao-vivo; sleep 1"),
        END,
      ],
      {},
      async (s) => {
        writeFileSync(join(s.project, "a.txt"), "antigo\n");
        s.type("mude a.txt");
        await s.sees(/│ ao-vivo/);
        const text = await s.sees("Terminei tudo.");
        expect(text).toContain("› mude a.txt");
        expect(text).toContain("● Vou mudar.");
        expect(text).toMatch(/▸ edit_file {2}a\.txt/);
        expect(text).toMatch(/1 - antigo/);
        expect(text).toMatch(/1 \+ novo/);
        expect(text).toMatch(/▸ execute_command {2}echo ao-vivo; sleep 1/);
        expect(text).not.toContain("│ ao-vivo");
        expect(readFileSync(join(s.project, "a.txt"), "utf8")).toBe("novo\n");
      }
    ), LIMIT);

  for (const [answer, runs, shown] of [["1", true, "→ Sim"], ["s", true, "→ Sim"], ["2", false, "→ Não"], ["n", false, "→ Não"]] as const) {
    each(`permissão respondida com "${answer}" ${runs ? "roda" : "não roda"}`, () =>
      withScreen([command("echo x > feito.txt"), END], ASK, async (s) => {
        s.type("rode");
        const asked = await s.sees("4. Projeto");
        expect(asked).toContain("comando: echo x > feito.txt");
        expect(readdirSync(s.project)).toEqual([]);
        await s.answer(answer);
        expect(await s.sees("Terminei tudo.")).toContain(shown);
        expect(existsSync(join(s.project, "feito.txt"))).toBe(runs);
        if (!runs) expect(lastTool(s.fake)).toContain("O usuário negou");
      }), LIMIT);
  }

  // In the console a capital letter comes with the Shift key, which used to end the paste early.
  test.skipIf(!isWin)("colar linhas que começam por maiúscula não envia a mensagem", () =>
    withScreen([END], {}, async (s) => {
      for (const text of ["A\nB\nC", "}\nFoo bar", '{\n"a": 1\n}']) {
        s.paste(text);
        await s.sees(text.split("\n").at(-1)!);
        await sleep(300);
        expect([text, s.fake.requests.length]).toEqual([text, 0]);
      }
    }), LIMIT);

  each("'Esta sessão' não pergunta de novo; 'Projeto' grava a regra", () =>
    withScreen([command("echo x >> a.txt"), command("echo x >> a.txt"), command("echo y > b.txt"), END], ASK, async (s) => {
      s.type("rode");
      await s.answer("3");
      await s.sees("comando: echo y > b.txt");
      expect(written(join(s.project, "a.txt"))).toBe("x\nx\n");
      await s.answer("4");
      await s.sees("Terminei tudo.");
      const saved = JSON.parse(readFileSync(join(s.dataDir, "config.json"), "utf8")) as { permissions: { allow: string[] } };
      expect(saved.permissions.allow).toEqual(["command:=echo y > b.txt"]);
    }), LIMIT);

  each("regra deny bloqueia sem perguntar", () =>
    withScreen([command("echo nunca > n.txt"), END], { permissions: { deny: ["command:echo *"] } }, async (s) => {
      s.type("rode");
      const text = await s.sees("Terminei tudo.");
      expect(text).toContain("PERMISSÃO NEGADA");
      expect(text).not.toContain("Permitir");
      expect(readdirSync(s.project)).toEqual([]);
    }), LIMIT);

  // Alone: beside the others the typing has pauses, and after half a second without keys an answer counts.
  test("o que já estava sendo digitado não libera nada, e volta para a caixa", () =>
    withScreen([command("echo x > feito.txt"), END], ASK, async (s) => {
      s.type("rode");
      // "1" and Enter, over and over, since before the question exists
      for (let i = 0; i < 40 || !s.text().includes("Permitir a execução"); i++) {
        s.type("1");
        await s.typed();
        await sleep(20);
        if (i > 150) throw new Error(`a pergunta não veio:\n${s.text()}`);
      }
      for (let i = 0; i < 40; i++) s.type("1");
      await s.typed();
      expect(existsSync(join(s.project, "feito.txt"))).toBe(false);
      await s.answer("texto qualquer");
      await s.sees("Escolha uma das opções, de 1 a 4");
      expect(existsSync(join(s.project, "feito.txt"))).toBe(false);
      s.press("C-u");
      // In the console, keys that arrive together are a paste, and may have left several lines.
      for (let i = 0; isWin && i < 100 && /│ 1/.test(s.text()); i++) {
        s.press("BSpace", "C-u");
        await s.typed();
      }
      s.type("2");
      await s.sees("→ Não");
      expect(existsSync(join(s.project, "feito.txt"))).toBe(false);
    }), LIMIT);

  each("Esc com a pergunta aberta cancela sem liberar; ajuste no meio da resposta chega ao modelo", () =>
    withScreen(
      [command("echo x > feito.txt"), { kind: "text", text: "uma resposta que demora", chunks: 8, chunkDelayMs: 200 }, END],
      ASK,
      async (s) => {
        s.type("rode");
        await s.sees("Responda de 1 a 4");
        s.press("Escape");
        await s.sees("Resposta cancelada.");
        expect(readdirSync(s.project)).toEqual([]);
        s.type("conte");
        await s.sees("uma");
        s.type("em inglês");
        await s.sees("Terminei tudo.");
        expect(JSON.stringify(s.fake.requests.at(-1)!.messages)).toContain("em inglês");
      }
    ), LIMIT);

  each("fechar no meio guarda a conversa, e o siliconflower de hoje continua dela", () =>
    withScreen([command("sleep 98764"), { kind: "text", text: "lembrei" }], {}, async (s) => {
      s.type("lembre do abacaxi");
      await s.sees("Rodando execute_command");
      s.type("/sair");
      await s.ended();
      if (isWin) expect(processIds(/sleep 98764/)).toEqual([]);
      else expect(spawnSync("pgrep", ["-fx", "sleep 98764"]).status).toBe(1);
      const env = { ...process.env, ...s.env };
      // Not spawnSync: it would freeze the typing of the tests running beside this one.
      const run = start([process.execPath, ...TS, join(ROOT, "src", "index.tsx"), "run", "-q", "--continue", "e então?"], { cwd: s.project, env });
      expect(await run.text()).toContain("lembrei");
      expect(JSON.stringify(s.fake.requests.at(-1)!.messages)).toContain("abacaxi");
    }), LIMIT);

  each("os comandos, do menu ao resultado", () =>
    withScreen([], {}, async (s) => {
      // What each one shows, in a project where nothing happened yet.
      const all: Record<string, string | RegExp> = {
        "/help": "executa um prompt MCP",
        "/mode plano": "Modo: plano",
        "/mode programação": "Modo: programação",
        "/model": "Modelo: setas escolhem",
        "/mode": "Modo: setas escolhem",
        "/reasoning": "Raciocínio: setas escolhem",
        "/agent": "Nenhum agente",
        "/permissions": "Regras de permissão efetivas",
        "/hooks": "Hooks efetivos",
        "/tasks": "Nenhuma tarefa em background",
        "/new": "Nova conversa iniciada",
        "/compact": "Nada para compactar",
        "/commands": "/resumir (projeto)",
        "/cost": "Custo da sessão",
        "/undo": "Nenhum turno para desfazer",
        "/diff": "Não é um repositório Git",
        "/conversations": "Nenhuma conversa salva",
        "/resume 1": "Não consegui abrir",
        "/mcp": "Nenhum servidor MCP configurado",
        "/skills": /· |• /,
        "/logs 3": /\d\d:\d\d/,
        "/doctor": /onfigura/,
        "/nada": "Comando desconhecido: /nada",
      };
      for (const [command, expected] of Object.entries(all)) {
        s.type("/clear");
        // An Enter still unread when the next keys arrive would be taken with them as a paste.
        await s.typed();
        for (let i = 0; i < 400 && s.text().includes("│ /clear"); i++) await sleep(25);
        await s.sees("ajuda mostra as teclas");
        s.type(command);
        await s.sees(expected);
      }
      s.type("/res", false);
      await s.sees("comando do projeto");
      s.press("Down");
      s.press("Enter");
      s.type("o livro");
      await s.sees("● ok"); // the script went to /doctor, which also asks the provider
      expect(JSON.stringify(s.fake.requests.at(-1)!.messages)).toContain("Resuma: o livro");
    }, (p) => {
      mkdirSync(join(p, ".siliconflower", "commands"), { recursive: true });
      writeFileSync(join(p, ".siliconflower", "commands", "resumir.md"), "---\ndescription: comando do projeto\n---\nResuma: $ARGUMENTS");
    }), LIMIT);

  each("Shift+Tab, Ctrl+T, /painel, e o modo plano que sobrevive à queda do motor", () =>
    withScreen([], {}, async (s) => {
      await s.sees("Modo: programação");
      s.press("BTab");
      await s.sees("Modo: sistema");
      s.press("BTab");
      await s.sees("Modo: plano");
      const before = /Raciocínio: \S+/.exec(s.text())![0];
      s.press("C-t");
      await s.sees("Raciocínio: setas escolhem");
      s.press("Down");
      s.press("Enter");
      for (let i = 0; i < 200 && s.text().includes(before); i++) await sleep(25);
      const after = /Raciocínio: \S+/.exec(s.text())![0];
      expect(after).not.toBe(before);
      s.type("/painel");
      await s.sees("Tarefas em segundo plano");
      s.press("Escape");
      for (let i = 0; i < 200 && s.text().includes("Esc fecha"); i++) await sleep(25);
      expect(s.text()).not.toContain("Esc fecha");
      const engine = isWin ? engineOf(s.dataDir) : spawnSync("pgrep", ["-f", `^${process.execPath} .*${join(ROOT, "src", "index.tsx")}`], { encoding: "utf8" }).stdout.trim().split("\n")
        .find((pid) => readFileSync(`/proc/${pid}/environ`, "utf8").includes(s.dataDir))!;
      process.kill(Number(engine), "SIGKILL");
      await s.sees("O motor parou");
      s.type("oi");
      await s.sees("● ok");
      expect(s.text()).toContain("Modo: plano");
      expect(s.text()).toContain(after);
    }), LIMIT);

  each("/undo volta o arquivo e a conversa; /diff mostra o que mudou", () =>
    withScreen(
      [{ kind: "tool_calls", calls: [{ name: "edit_file", arguments: { path: "a.txt", oldText: "antigo", newText: "novo" } }] }, END],
      {},
      async (s) => {
        s.type("mude a.txt");
        await s.sees("Terminei tudo.");
        await s.idle();
        s.type("/clear");
        await s.sees("ajuda mostra as teclas");
        s.type("/diff");
        await s.sees(/1 \+ novo/);
        s.type("/undo");
        const text = await s.sees("Último turno desfeito");
        expect(text).not.toContain("mude a.txt");
        expect(readFileSync(join(s.project, "a.txt"), "utf8")).toBe("antigo\n");
      },
      (p) => {
        writeFileSync(join(p, "a.txt"), "antigo\n");
        for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]]) spawnSync("git", args, { cwd: p });
      }
    ), LIMIT);

  each("--continue traz a conversa de volta; /new e /resume trocam de conversa", () =>
    withScreen([command("echo x"), { kind: "text", text: "guardei o abacaxi" }], {}, async (s) => {
      s.type("lembre do abacaxi");
      await s.sees("guardei o abacaxi");
      await s.reopen("--continue");
      const text = await s.sees("Conversa retomada");
      expect(text).toContain("› lembre do abacaxi");
      expect(text).toContain("▸ execute_command  echo x");
      expect(text).toContain("● guardei o abacaxi");
      s.type("/new");
      await s.sees("Nova conversa iniciada");
      expect(s.text()).not.toContain("guardei");
      s.type("/conversations");
      await s.sees("1. lembre do abacaxi");
      s.type("/resume");
      await s.sees("Conversas: setas escolhem");
      await s.sees(/› lembre do abacaxi +\d\d\//);
      s.press("Enter");
      await s.sees("Conversa reaberta");
      await s.sees("● guardei o abacaxi");
    }), LIMIT);

  each("tarefa em segundo plano que termina avisa, sem mexer no que se está escrevendo", () =>
    withScreen(
      [
        { kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: "sleep 2", runInBackground: true } }] },
        { kind: "text", text: "deixei rodando" },
        { kind: "text", text: "a tarefa acabou" },
      ],
      {},
      async (s) => {
        s.type("rode atrás");
        await s.sees("deixei rodando");
        s.type("meu rascunho", false);
        const text = await s.sees("● a tarefa acabou");
        expect(text).toContain("Tarefa em segundo plano concluída");
        expect(text).toContain("│ meu rascunho");
      }
    ), LIMIT);
});
