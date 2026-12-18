import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { readLines, type BridgeCommand, type BridgeEvent } from "../src/bridge.js";
import { startFakeProvider, type FakeProvider, type FakeScript } from "./helpers/fake-provider.js";

const ENTRY = join(import.meta.dir, "..", "src", "index.tsx");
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
  const child = spawn(process.execPath, [ENTRY, ...args, "bridge"], {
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
const alive = (pattern: string) => spawnSync("pgrep", ["-fx", pattern]).status === 0;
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
    expect(readFileSync(join(b.project, "a.txt"), "utf8")).toBe("x\nx\n");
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
    await b.next("note");
    expect(readdirSync(b.project)).toEqual([]);
  }, 30_000);

  test(".mcp.json do projeto: só conecta com Sim, e a mensagem espera a resposta", async () => {
    const server = { mcpServers: { falso: { command: "sh", args: ["-c", "touch conectou; cat"] } } };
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

describe("bridge: fim", () => {
  test("fechar a entrada no meio de um comando salva a conversa e não deixa processo", async () => {
    const b = await start([
      { kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: "sleep 98762", runInBackground: true } }] },
      command("sleep 98763"),
    ]);
    b.send({ type: "send", text: "guarde isto" });
    for (let i = 0; i < 300 && !(alive("sleep 98762") && alive("sleep 98763")); i++) await new Promise((r) => setTimeout(r, 20));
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
  }, 40_000);

  test("sem configuração, sai com a explicação em vez de esperar uma resposta", async () => {
    const dataDir = tempDir();
    mkdirSync(dataDir, { recursive: true });
    const r = spawnSync(process.execPath, [ENTRY, "bridge"], {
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
