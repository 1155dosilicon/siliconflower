import { afterAll, afterEach, describe, expect, test } from "vitest";
import { TS, sleep } from "./helpers/node.js";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { readLines, type BridgeCommand, type BridgeEvent } from "../src/bridge.js";
import { stripAnsi } from "../src/cli/ansi.js";
import { SLASH_COMMANDS } from "../src/cli/commands.js";
import { startFakeProvider, type FakeProvider, type FakeScript } from "./helpers/fake-provider.js";
import { isWin, processIds } from "./helpers/processes.js";

const ENTRY = join(import.meta.dirname, "..", "src", "index.tsx");
const dirs: string[] = [];
const open: { close: () => Promise<void> }[] = [];

afterEach(async () => {
  for (const item of open.splice(0)) await item.close();
});
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-bridge-"));
  dirs.push(dir);
  return dir;
}

type EventOf<T extends BridgeEvent["type"]> = Extract<BridgeEvent, { type: T }>;

class Bridge {
  events: BridgeEvent[] = [];
  stderr = "";
  /** Events before this one were already consumed by `next`. */
  private seen = 0;
  readonly exit: Promise<number | null>;

  constructor(
    readonly child: ChildProcess,
    readonly project: string,
    readonly dataDir: string,
    readonly fake: FakeProvider
  ) {
    readLines(child.stdout!, (line) => this.events.push(JSON.parse(line) as BridgeEvent));
    child.stderr!.on("data", (d: Buffer) => (this.stderr += d.toString()));
    this.exit = new Promise((resolve) => child.on("exit", resolve));
  }
  send(command: BridgeCommand): void {
    this.child.stdin!.write(`${JSON.stringify(command)}\n`);
  }
  async next<T extends BridgeEvent["type"]>(type: T, check: (e: EventOf<T>) => boolean = () => true): Promise<EventOf<T>> {
    const limit = Date.now() + 15_000;
    while (Date.now() < limit) {
      for (; this.seen < this.events.length; ) {
        const event = this.events[this.seen++]!;
        if (event.type === type && check(event as EventOf<T>)) return event as EventOf<T>;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`sem ${type}; eventos: ${JSON.stringify(this.events).slice(-1500)} ${this.stderr}`);
  }
  /** The result the model got from its last tool. */
  toolMessage(): string {
    const messages = this.fake.requests.at(-1)!.messages as { role: string; content: string }[];
    return messages.filter((m) => m.role === "tool").at(-1)?.content ?? "";
  }
}

async function start(scripts: FakeScript[], config: Record<string, unknown> = {}, setup?: (project: string) => void): Promise<Bridge> {
  const fake = await startFakeProvider(scripts);
  open.push(fake);
  const [project, dataDir, home] = [tempDir(), tempDir(), tempDir()];
  setup?.(project);
  writeFileSync(
    join(dataDir, "config.json"),
    JSON.stringify({ baseURL: "https://exemplo.invalid/v1", apiKey: "chave-local", model: "m", reasoning: "high", mcpServers: {}, ...config })
  );
  return spawnBridge(project, dataDir, home, fake);
}

function spawnBridge(project: string, dataDir: string, home: string, fake: FakeProvider, args: string[] = []): Bridge {
  const child = spawn(process.execPath, [...TS, ENTRY, ...args, "bridge"], {
    cwd: project,
    env: {
      ...process.env,
      HOME: home,
      SILICONFLOWER_DATA_DIR: dataDir,
      SILICONFLOWER_BASE_URL: fake.baseURL,
      SILICONFLOWER_API_KEY: "chave-local",
      SILICONFLOWER_MODEL: "fake-model",
      SILICONFLOWER_NO_UPDATE_CHECK: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const bridge = new Bridge(child, project, dataDir, fake);
  open.unshift({
    close: async () => {
      child.stdin!.end();
      await Promise.race([bridge.exit, new Promise((r) => setTimeout(r, 7000))]);
      child.kill("SIGKILL");
    },
  });
  return bridge;
}

const command = (cmd: string): FakeScript => ({ kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: cmd } }] });
const ASK = { permissions: { ask: ["command:echo *"] } };
const alive = (pattern: string) => (isWin ? processIds(new RegExp(pattern)).length > 0 : spawnSync("pgrep", ["-fx", pattern]).status === 0);
const gone = async (pattern: string) => {
  for (let i = 0; i < 100 && alive(pattern); i++) await new Promise((r) => setTimeout(r, 50));
  return !alive(pattern);
};

describe("bridge: linhas", () => {
  test("junta pedaços, aceita acento cortado ao meio e não quebra em U+2028", () => {
    const input = new PassThrough();
    const lines: string[] = [];
    readLines(input, (line) => lines.push(line));
    const bytes = Buffer.from('{"a":"ção\u2028fim"}\n\n{"b":1}\nresto');
    for (const byte of bytes) input.emit("data", Buffer.from([byte]));
    expect(lines).toEqual(['{"a":"ção\u2028fim"}', '{"b":1}']);
  });
});

describe("bridge: conversa", () => {
  test("texto, ferramenta ao vivo, diff e fim do turno", async () => {
    const b = await start([
      { kind: "tool_calls", text: "Vou mudar.", calls: [{ name: "edit_file", arguments: { path: "a.txt", oldText: "antigo", newText: "novo" } }] },
      command("echo vivo-na-tela"),
      { kind: "text", text: "Pronto, ação feita.", chunks: 3 },
    ], {}, (p) => writeFileSync(join(p, "a.txt"), "antigo\n"));
    expect((await b.next("state", (s) => s.ready)).model).toBe("fake-model");
    b.send({ type: "send", text: "mude" });
    await b.next("turn_start");
    expect((await b.next("text")).text).toBe("Vou mudar.");
    const edit = await b.next("tool_result");
    expect(edit.diff).toContain("+novo");
    expect(edit.diff).toContain("+++ a.txt\n");
    expect((await b.next("tool_output")).text).toContain("vivo-na-tela");
    expect((await b.next("tool_result")).result).toContain("vivo-na-tela");
    expect((await b.next("turn_end")).cancelled).toBe(false);
    const text = b.events.filter((e) => e.type === "text").map((e) => e.text).join("|");
    expect(text.replaceAll("|", "")).toBe("Vou mudar.\n\nPronto, ação feita.");
    expect(readFileSync(join(b.project, "a.txt"), "utf8")).toBe("novo\n");
  }, 30_000);

  test("emoji cortado entre dois pedaços, ou no fim de um resultado, não some nem quebra a mensagem", async () => {
    const b = await start([
      command("head -c 60000 /dev/zero | tr '\\0' x"),
      { kind: "text", text: "", pieces: ["ação \ud83c", "\udf38 fim", " \ud83c"] },
    ]);
    b.send({ type: "send", text: "flor" });
    await b.next("turn_end");
    const text = b.events.filter((e) => e.type === "text").map((e) => e.text).join("");
    expect(text.trim()).toBe("ação 🌸 fim");
    for (const event of b.events) expect(JSON.stringify(event)).not.toMatch(/\\ud[89a-f]/i);
  }, 30_000);

  test("mensagem enviada antes de o motor ficar pronto não se perde", async () => {
    const b = await start([{ kind: "text", text: "oi" }]);
    b.send({ type: "send", text: "cedo" });
    expect((await b.next("text")).text).toBe("oi");
    expect(JSON.stringify(b.fake.requests[0]!.messages)).toContain("cedo");
  }, 30_000);

  test("resposta vazia e erro do provedor aparecem", async () => {
    const b = await start([...Array<FakeScript>(3).fill({ kind: "text", text: "" }), { kind: "error", status: 401, message: "chave recusada" }]);
    b.send({ type: "send", text: "um" });
    expect((await b.next("text")).text).toContain("sem escrever nada");
    await b.next("turn_end");
    b.send({ type: "send", text: "dois" });
    expect((await b.next("error")).message).toBeTruthy();
    await b.next("turn_end");
  }, 30_000);

  test("ajuste no meio da resposta chega ao modelo; depois do fim vira mensagem nova", async () => {
    const b = await start([
      { kind: "text", text: "primeira parte", chunks: 4, chunkDelayMs: 150 },
      { kind: "text", text: "com o ajuste" },
      { kind: "text", text: "nova" },
    ]);
    b.send({ type: "send", text: "conte" });
    await b.next("text");
    b.send({ type: "steer", text: "em inglês" });
    await b.next("response_end");
    await b.next("text", (e) => e.text === "com o ajuste");
    await b.next("turn_end");
    expect(b.fake.requests.length).toBe(2);
    expect(JSON.stringify(b.fake.requests[1]!.messages)).toContain("em inglês");
    b.send({ type: "steer", text: "atrasado" });
    await b.next("turn_start");
    expect((await b.next("text")).text).toBe("nova");
    expect(JSON.stringify(b.fake.requests[2]!.messages)).toContain("atrasado");
  }, 30_000);

  test("cancelar mata o comando, e o que se escreve em seguida não se perde", async () => {
    const b = await start([command("sleep 98761"), { kind: "text", text: "depois" }]);
    b.send({ type: "send", text: "espere" });
    await b.next("tool_call");
    for (let i = 0; i < 100 && !alive("sleep 98761"); i++) await new Promise((r) => setTimeout(r, 20));
    b.send({ type: "cancel" });
    b.send({ type: "steer", text: "outra coisa" });
    expect((await b.next("turn_end")).cancelled).toBe(true);
    expect(await gone("sleep 98761")).toBe(true);
    expect((await b.next("text")).text).toBe("depois");
    expect((await b.next("turn_end")).cancelled).toBe(false);
  }, 30_000);

  test("imagem colada vai para o modelo", async () => {
    const b = await start([{ kind: "text", text: "vi" }], {}, (p) =>
      writeFileSync(join(p, "imagem-1.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"))
    );
    b.send({ type: "send", text: "veja [Imagem 1]", files: [join(b.project, "imagem-1.png")] });
    await b.next("turn_end");
    expect(b.events.filter((e) => e.type === "error")).toEqual([]);
    expect(JSON.stringify(b.fake.requests[0]!.messages)).toContain("data:image/png;base64,iVBOR");
  }, 30_000);

  test("anexo que não existe dá erro sem gastar pedido", async () => {
    const b = await start([]);
    b.send({ type: "send", text: "veja", files: ["/nao/existe.png"] });
    expect((await b.next("error")).message).toContain("/nao/existe.png");
    await b.next("turn_end");
    expect(b.fake.requests.length).toBe(0);
  }, 30_000);
});

describe("bridge: permissões", () => {
  const answers: [string, boolean][] = [["S", true], ["1", true], ["N", false], ["2", false], ["talvez", false]];
  for (const [text, runs] of answers) {
    test(`resposta "${text}" ${runs ? "roda" : "não roda"} o comando`, async () => {
      const b = await start([command("echo x > feito.txt"), { kind: "text", text: "fim" }], ASK);
      b.send({ type: "send", text: "rode" });
      const q = await b.next("question");
      expect(q.question).toContain("comando: echo x > feito.txt");
      expect(q.options).toEqual(["Sim", "Não", "Esta sessão", "Projeto"]);
      expect(existsSync(join(b.project, "feito.txt"))).toBe(false);
      b.send({ type: "answer", id: q.id, text });
      expect((await b.next("question_closed")).id).toBe(q.id);
      expect((await b.next("tool_result")).isError).toBe(!runs);
      await b.next("turn_end");
      expect(existsSync(join(b.project, "feito.txt"))).toBe(runs);
      if (!runs) expect(b.toolMessage()).toContain("O usuário negou");
    }, 30_000);
  }

  test("uma resposta só vale para a pergunta a que foi dada", async () => {
    const b = await start([command("echo x > a.txt"), command("echo x > b.txt"), { kind: "text", text: "fim" }], ASK);
    b.send({ type: "answer", id: 1, text: "S" }); // before any question exists
    b.send({ type: "send", text: "rode" });
    const first = await b.next("question");
    b.send({ type: "answer", id: first.id + 1, text: "S" });
    b.send({ type: "answer", id: first.id, text: "S" });
    b.send({ type: "answer", id: first.id, text: "S" }); // twice: must not approve the next one
    const second = await b.next("question");
    expect(second.id).not.toBe(first.id);
    await new Promise((r) => setTimeout(r, 400));
    expect(existsSync(join(b.project, "a.txt"))).toBe(true);
    expect(existsSync(join(b.project, "b.txt"))).toBe(false);
    b.send({ type: "answer", id: second.id, text: "N" });
    await b.next("turn_end");
    expect(existsSync(join(b.project, "b.txt"))).toBe(false);
  }, 30_000);

  test("'Esta sessão' não pergunta de novo pelo mesmo pedido", async () => {
    const b = await start([command("echo x >> a.txt"), command("echo x >> a.txt"), { kind: "text", text: "fim" }], ASK);
    b.send({ type: "send", text: "rode" });
    b.send({ type: "answer", id: (await b.next("question")).id, text: "E" });
    await b.next("turn_end");
    expect(b.events.filter((e) => e.type === "question").length).toBe(1);
    // Windows PowerShell writes UTF-16 with CRLF.
    expect(readFileSync(join(b.project, "a.txt"), isWin ? "utf16le" : "utf8").match(/x/g)).toHaveLength(2);
  }, 30_000);

  test("'Projeto' grava a regra no config.json", async () => {
    const b = await start([command("echo x > a.txt"), { kind: "text", text: "fim" }], ASK);
    b.send({ type: "send", text: "rode" });
    b.send({ type: "answer", id: (await b.next("question")).id, text: "P" });
    await b.next("turn_end");
    const saved = JSON.parse(readFileSync(join(b.dataDir, "config.json"), "utf8")) as { permissions: { allow: string[] } };
    expect(saved.permissions.allow).toEqual(["command:=echo x > a.txt"]);
    expect(existsSync(join(b.project, "a.txt"))).toBe(true);
  }, 30_000);

  test("regra deny bloqueia sem perguntar; cancelar com a pergunta aberta não libera", async () => {
    const b = await start([command("echo nunca > n.txt"), command("echo x > a.txt")], {
      permissions: { deny: ["command:echo nunca*"], ask: ["command:echo *"] },
    });
    b.send({ type: "send", text: "rode" });
    expect((await b.next("tool_result")).result).toContain("PERMISSÃO NEGADA");
    const q = await b.next("question");
    b.send({ type: "cancel" });
    await b.next("question_closed", (e) => e.id === q.id);
    b.send({ type: "answer", id: q.id, text: "S" });
    await b.next("turn_end", (e) => e.cancelled);
    // The refusal of the late answer can come before or after the end of the turn.
    const refused = () => b.events.some((e) => e.type === "note" && e.text.includes("chegou tarde"));
    for (let i = 0; i < 500 && !refused(); i++) await sleep(10);
    expect(refused()).toBe(true);
    expect(readdirSync(b.project)).toEqual([]);
  }, 30_000);

  test(".mcp.json do projeto: só conecta com Sim, e a mensagem espera a resposta", async () => {
    const server = { mcpServers: { falso: { command: process.execPath, args: ["-e", "require('fs').writeFileSync('conectou', ''); process.stdin.resume()"] } } };
    const b = await start([{ kind: "text", text: "oi" }], {}, (p) => writeFileSync(join(p, ".mcp.json"), JSON.stringify(server)));
    b.send({ type: "send", text: "olá" });
    const q = await b.next("question");
    expect(q.question).toContain("falso");
    b.send({ type: "answer", id: q.id, text: "talvez" });
    b.send({ type: "answer", id: q.id, text: "Não" });
    await b.next("question_closed");
    expect((await b.next("text")).text).toBe("oi");
    expect(existsSync(join(b.project, "conectou"))).toBe(false);
  }, 30_000);
});

describe("bridge: comandos", () => {
  const FALSO = { mcpServers: { falso: { command: process.execPath, args: [...TS, join(import.meta.dirname, "helpers", "mcp-falso.ts")] } } };
  let id = 100;
  /** Runs a slash command and returns what it wrote, without the colors. */
  const run = async (b: Bridge, text: string) => {
    const n = ++id;
    b.send({ type: "command", id: n, text, columns: 80 });
    const out = await b.next("command_output", (e) => e.id === n);
    await b.next("command_end", (e) => e.id === n);
    return { text: stripAnsi(out.text), raw: out.text, diff: out.diff };
  };
  const git = (project: string) => {
    for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]]) spawnSync("git", args, { cwd: project });
  };
  const edit: FakeScript = { kind: "tool_calls", calls: [{ name: "edit_file", arguments: { path: "a.txt", oldText: "antigo", newText: "novo" } }] };

  test("os 22 comandos de hoje", async () => {
    const b = await start([edit, { kind: "text", text: "feito" }], FALSO, (p) => {
      writeFileSync(join(p, "a.txt"), "antigo\n");
      mkdirSync(join(p, ".siliconflower", "agents"), { recursive: true });
      mkdirSync(join(p, ".siliconflower", "commands"), { recursive: true });
      writeFileSync(join(p, ".siliconflower", "agents", "revisor.md"), "---\ndescription: revisa\n---\nRevise.");
      writeFileSync(join(p, ".siliconflower", "commands", "resumir.md"), "---\ndescription: resume algo\n---\nResuma: $ARGUMENTS");
      git(p);
    });
    await b.next("state", (s) => s.ready);
    const listed = await b.next("commands", (e) => e.items.some((i) => i.name.startsWith("/mcp:")));
    expect(listed.items.filter((i) => SLASH_COMMANDS.some((c) => c.name === i.name))).toHaveLength(22);
    expect(listed.items.find((i) => i.name === "/resumir")).toEqual({ name: "/resumir", hint: "resume algo", needsArgument: true });
    expect(listed.items.find((i) => i.name === "/mcp:falso:previsao")).toMatchObject({ needsArgument: true, args: [{ name: "cidade" }, { name: "dia" }] });

    const tried = new Set<string>();
    const check = async (text: string, expected: string | RegExp) => {
      tried.add(text.split(" ")[0]!);
      const out = await run(b, text);
      if (typeof expected === "string") expect(out.text).toContain(expected);
      else expect(out.text).toMatch(expected);
      return out;
    };
    expect((await check("/help", "/conversations")).raw).toContain("\x1b[");
    await check("/mode plano", "Modo atual: plano");
    expect(b.events.findLast((e) => e.type === "state")!.mode).toBe("plano");
    await check("/mode programação", "Modo atual: programação");
    await check("/model", "Modelo atual: fake-model");
    await check("/reasoning low", /baixo|low/i);
    await check("/agent", "revisor (projeto) — revisa");
    await check("/agent revisor", 'Agente "revisor" ativado');
    expect(b.events.findLast((e) => e.type === "state")!.agent).toBe("revisor");
    await check("/agent off", "desativado");
    await check("/permissions", "Regras de permissão efetivas");
    await check("/permissions deny command:rm *", "command:rm *");
    expect(readFileSync(join(b.dataDir, "config.json"), "utf8")).toContain("command:rm *");
    await check("/hooks", "Hooks efetivos");
    await check("/tasks", "Nenhuma tarefa");
    await check("/commands", "/resumir (projeto)");
    await check("/skills", /./);
    await check("/logs 5", /./);
    await check("/mcp", "✓ falso: 1 ferramenta(s)");
    await check("/mcp falso", "somar");
    const mcp = () => b.events.findLast((e) => e.type === "panel")!.mcp;
    expect(mcp()).toEqual([{ server: "falso", tools: 1 }]);
    await check("/mcp off falso", "desativado");
    expect(mcp()).toEqual([{ server: "falso", tools: 0, disabled: true }]);
    await b.next("commands", (e) => !e.items.some((i) => i.name.startsWith("/mcp:")));
    await check("/mcp on falso", "ativado");
    await b.next("commands", (e) => e.items.some((i) => i.name.startsWith("/mcp:")));

    b.send({ type: "send", text: "mude a.txt" });
    await b.next("turn_end");
    await check("/cost", "Custo da sessão");
    await check("/doctor", /./); // asks the provider something: only now, not to use up the script
    expect((await check("/diff", /^$/)).diff).toContain("+novo");
    await check("/compact", /./);
    await check("/conversations", "mude a.txt");
    await check("/undo", "Último turno desfeito");
    expect(readFileSync(join(b.project, "a.txt"), "utf8")).toBe("antigo\n");
    expect(b.events.findLast((e) => e.type === "conversation")).toEqual({ type: "conversation", id, items: [] });

    b.send({ type: "send", text: "guarde" });
    await b.next("turn_end");
    const saved = b.events.findLast((e) => e.type === "state")!.conversation!;
    await check("/new", "Nova conversa");
    expect(b.events.findLast((e) => e.type === "conversation")!.items).toEqual([]);
    b.send({ type: "list_conversations" });
    const kept = (await b.next("conversations")).items;
    expect(kept).toEqual([{ value: saved, label: "mude a.txt", hint: expect.stringMatching(/^\d\d\/\d\d\/\d{4}, \d\d:\d\d · 2 msgs$/) }]);
    await check(`/resume ${saved}`, "Conversa reaberta");
    expect(b.events.findLast((e) => e.type === "conversation")!.items).toEqual([
      { type: "message", role: "user", text: "guarde" },
      { type: "message", role: "assistant", text: "ok" },
    ]);
    await check("/nada", "Comando desconhecido: /nada");
    // /clear and /exit are the interface's: here they only must not break anything.
    for (const name of ["/clear", "/exit"]) {
      tried.add(name);
      expect((await run(b, name)).text).toBe("");
    }
    expect(SLASH_COMMANDS.map((c) => c.name).filter((name) => !tried.has(name))).toEqual([]);
  }, 60_000);

  test("comando do usuário e prompt de MCP viram mensagem", async () => {
    const b = await start([], FALSO, (p) => {
      mkdirSync(join(p, ".siliconflower", "commands"), { recursive: true });
      writeFileSync(join(p, ".siliconflower", "commands", "resumir.md"), "Resuma: $ARGUMENTS");
    });
    const last = () => JSON.stringify(b.fake.requests.at(-1)!.messages);
    await run(b, "/resumir o plano");
    await b.next("turn_end");
    expect(last()).toContain("Resuma: o plano");
    await run(b, "/mcp:falso:previsao cidade=Natal");
    await b.next("turn_end");
    expect(last()).toContain("Qual a previsão para Natal?");
  }, 30_000);

  test("no meio da resposta: os de consulta respondem, os que mexem na conversa esperam", async () => {
    const b = await start([command("sleep 1"), { kind: "text", text: "fim" }]);
    b.send({ type: "send", text: "vai" });
    await b.next("tool_call");
    expect((await run(b, "/cost")).text).toContain("Custo do turno");
    for (const text of ["/new", "/undo", "/doctor --fix", "/model x", "/mcp off a", "/compact"]) expect((await run(b, text)).text).toContain("Espere a resposta acabar");
    expect((await b.next("text")).text).toContain("fim");
    await b.next("turn_end");
    // right after the end there is no waiting
    expect((await run(b, "/new")).text).toContain("Nova conversa");
  }, 30_000);

  test("Shift+Tab alterna o modo; as listas trocam raciocínio, modo e modelo", async () => {
    const b = await start([]);
    const first = await b.next("state", (s) => s.ready);
    b.send({ type: "cycle", what: "mode" });
    expect((await b.next("state", (s) => s.mode !== first.mode)).mode).toBe("sistema");
    const { reasoning, model, mode } = first.choices;
    expect(reasoning.map((l) => l.value)).toContain(first.level);
    const other = reasoning.find((l) => l.value !== first.level)!;
    b.send({ type: "set", what: "reasoning", value: "inventado" });
    b.send({ type: "set", what: "reasoning", value: other.value });
    const changed = await b.next("state", (s) => s.level !== first.level);
    expect(changed).toMatchObject({ level: other.value, reasoning: other.label });
    expect(mode.map((m) => m.value)).toEqual(["programação", "sistema", "plano"]);
    b.send({ type: "set", what: "mode", value: "plano" });
    await b.next("state", (s) => s.mode === "plano");
    // The one in use is not among the tested ones, and still is on the list.
    expect(model[0]!.value).toBe("fake-model");
    b.send({ type: "set", what: "model", value: "qwen-image-max" }); // does not chat
    b.send({ type: "set", what: "model", value: "glm-5.4" });
    const swapped = await b.next("state", (s) => s.model !== "fake-model");
    expect(swapped.model).toBe("glm-5.4");
    expect(swapped.choices.model.map((m) => m.value)).not.toContain("fake-model");
    expect(swapped.choices.reasoning.map((l) => l.value)).not.toContain("none");
  }, 20_000);

  test("tarefa em segundo plano que termina avisa e acorda o modelo", async () => {
    const b = await start([
      { kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: "sleep 1; echo resultado-da-tarefa", runInBackground: true } }] },
      { kind: "text", text: "deixei rodando" },
      { kind: "text", text: "a tarefa acabou" },
    ]);
    b.send({ type: "send", text: "rode atrás" });
    expect((await b.next("panel", (p) => p.tasks.length === 1)).tasks[0]!.description).toContain("sleep 1");
    await b.next("turn_end");
    expect((await b.next("note")).text).toStartWith("Tarefa em segundo plano concluída:");
    expect((await b.next("text")).text).toContain("a tarefa acabou");
    expect(JSON.stringify(b.fake.requests.at(-1)!.messages)).toContain("resultado-da-tarefa");
    const saved = (await b.next("turn_end"), b.events.findLast((e) => e.type === "state")!.conversation!);
    // reopened, the notice is still a notice, and not something the user said
    const again = spawnBridge(b.project, b.dataDir, tempDir(), b.fake, ["--resume", saved]);
    const { items } = await again.next("conversation");
    expect(items.map((i) => (i.type === "message" ? i.role : i.type))).toEqual(["user", "tool", "assistant", "note", "assistant"]);
  }, 40_000);

  test("cancelar o aviso de uma tarefa não perde o de outra", async () => {
    const late = (name: string) => ({ name: "execute_command", arguments: { command: `sleep 1; echo ${name}`, runInBackground: true } });
    // Holds only the first turn, until both tasks end: in the last one it would hold the end of the bridge.
    const onTurnEnd = isWin ? "if (!(Test-Path marca)) { New-Item marca; sleep 6 }" : "[ -e marca ] || { touch marca; sleep 6; }";
    const b = await start([
      { kind: "tool_calls", calls: [late("AVISO_A"), late("AVISO_B")] },
      { kind: "text", text: "deixei rodando" },
      { kind: "text", text: "lento ".repeat(200), chunks: 200, chunkDelayMs: 100 },
      { kind: "text", text: "certo" },
    ], { hooks: { onTurnEnd } });
    b.send({ type: "send", text: "rode atrás" });
    await b.next("note");
    await b.next("note");
    await b.next("text", (e) => e.text.includes("lento"));
    b.send({ type: "cancel" });
    b.send({ type: "send", text: "continue" });
    await b.next("text", (e) => e.text.includes("certo"));
    const sent = JSON.stringify(b.fake.requests.at(-1)!.messages);
    // The notice brings the output after "resultado:"; the commands themselves are in the history too.
    for (const name of ["AVISO_A", "AVISO_B"]) expect(sent).toMatch(new RegExp(`resultado:[^"]*${name}`));
  }, 60_000);

  test("o plano do modelo chega ao painel", async () => {
    const todos = [{ content: "ler", status: "completed", priority: "high" }, { content: "mudar", status: "in_progress", priority: "high" }];
    const b = await start([{ kind: "tool_calls", calls: [{ name: "todowrite", arguments: { todos } }] }]);
    b.send({ type: "send", text: "planeje" });
    expect((await b.next("panel", (p) => p.todos.length === 2)).todos).toEqual(todos.map(({ content, status }) => ({ content, status })) as never);
  }, 20_000);

  test("--continue abre a última; sem nenhuma, avisa", async () => {
    const b = await start([{ kind: "text", text: "anotado" }]);
    b.send({ type: "send", text: "abacaxi" });
    await b.next("turn_end");
    const again = spawnBridge(b.project, b.dataDir, tempDir(), b.fake, ["--continue"]);
    expect((await again.next("conversation")).items).toHaveLength(2);
    expect((await again.next("note")).text).toBe("Conversa retomada (2 mensagens).");
    const empty = spawnBridge(tempDir(), b.dataDir, tempDir(), b.fake, ["--continue"]);
    expect((await empty.next("note")).text).toContain("esta é nova");
  }, 40_000);

  test("motor religado volta com o modo, o agente e as permissões que valiam", async () => {
    const b = await start([], { bypassPermissions: true });
    const restore = { model: "outro", level: "low", mode: "plano", agent: null, bypass: false };
    const child = spawn(process.execPath, [...TS, ENTRY, "bridge", "--restore", JSON.stringify(restore)], {
      cwd: b.project,
      env: { ...process.env, HOME: tempDir(), SILICONFLOWER_DATA_DIR: b.dataDir, SILICONFLOWER_NO_UPDATE_CHECK: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const again = new Bridge(child, b.project, b.dataDir, b.fake);
    expect(await again.next("state", (s) => s.ready)).toMatchObject({ model: "outro", mode: "plano", bypass: false, agent: null });
    child.stdin!.end();
    expect(await again.exit).toBe(0);
  }, 30_000);
});

describe("bridge: fim", () => {
  test("fechar a entrada no meio de um comando salva a conversa e não deixa processo", async () => {
    const b = await start([
      { kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: "sleep 98762", runInBackground: true } }] },
      command("sleep 98763"),
    ]);
    b.send({ type: "send", text: "guarde isto" });
    // On Windows a look takes a second, during which the fake provider, in this process, cannot answer.
    for (let i = 0; i < 300 && !(alive("sleep 98762") && alive("sleep 98763")); i++) await new Promise((r) => setTimeout(r, isWin ? 1_000 : 20));
    expect([alive("sleep 98762"), alive("sleep 98763")]).toEqual([true, true]);
    b.child.stdin!.end();
    expect(await b.exit).toBe(0);
    expect(await gone("sleep 9876[23]")).toBe(true);
    const conversation = b.events.findLast((e) => e.type === "state")?.conversation;
    expect(conversation).toBeTruthy();

    // and it goes on from where it stopped
    const again = spawnBridge(b.project, b.dataDir, tempDir(), b.fake, ["--resume", conversation!]);
    again.send({ type: "send", text: "continue" });
    await again.next("turn_end");
    expect(JSON.stringify(b.fake.requests.at(-1)!.messages)).toContain("guarde isto");
  }, isWin ? 120_000 : 40_000);

  test("sem configuração, sai com a explicação em vez de esperar uma resposta", async () => {
    const dataDir = tempDir();
    mkdirSync(dataDir, { recursive: true });
    const r = spawnSync(process.execPath, [...TS, ENTRY, "bridge"], {
      cwd: tempDir(),
      env: { PATH: process.env.PATH, HOME: tempDir(), SILICONFLOWER_DATA_DIR: dataDir },
      encoding: "utf8",
      input: "",
      timeout: 15_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("siliconflower config");
    expect(r.stdout).toBe("");
  }, 20_000);
});
