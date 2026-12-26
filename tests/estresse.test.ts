import { afterEach, describe, expect, test } from "vitest";
import { TS, runSync, sleep } from "./helpers/node.js";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_TOOL_OUTPUT_CHARS } from "../src/context.js";
import { NOT_RUN_AFTER_CANCEL } from "../src/llm.js";
import type { RunResult } from "../src/run.js";
import { AgentSession } from "../src/session.js";
import { processGroupAlive } from "../src/shell.js";
import type { AppConfig, StreamEvent } from "../src/types.js";
import { startFakeProvider, type FakeProvider, type FakeProviderOptions, type FakeProviderRequest, type FakeScript } from "./helpers/fake-provider.js";
import { isWin } from "./helpers/processes.js";

// Stress package: the real session (or the real CLI), real shell, real files and real Git
// against a provider on 127.0.0.1. Nothing here reaches the network.

const ENTRY = join(import.meta.dirname, "..", "src", "index.tsx");

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-estresse-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const res = runSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  if (res.exitCode !== 0) throw new Error(res.stderr.toString());
  return res.stdout.toString();
}

function repo(files: Record<string, string>): string {
  const dir = tempDir();
  git(dir, "init", "-q");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

async function provider(scripts: FakeScript[], options?: FakeProviderOptions): Promise<FakeProvider> {
  const fake = await startFakeProvider(scripts, options);
  cleanups.push(() => fake.close());
  return fake;
}

async function open(cwd: string, scripts: FakeScript[], options?: FakeProviderOptions): Promise<{ session: AgentSession; fake: FakeProvider }> {
  const fake = await provider(scripts, options);
  const config = { baseURL: fake.baseURL, apiKey: "chave-de-teste", model: "fake", reasoning: "none", mode: "programação", mcpServers: {} } as unknown as AppConfig;
  const session = new AgentSession(config, {}, { cwd });
  cleanups.push(() => session.close());
  return { session, fake };
}

async function until(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`tempo esgotado esperando: ${label}`);
    await sleep(10);
  }
}

type Call = { name: string; arguments: Record<string, unknown> | string };
const calls = (...list: Call[]): FakeScript => ({ kind: "tool_calls", calls: list });
const call = (name: string, args: Record<string, unknown> | string): Call => ({ name, arguments: args });
const text = (value: string): FakeScript => ({ kind: "text", text: value });

interface SentMessage {
  role: string;
  content?: string | null;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}
const sent = (request: FakeProviderRequest | undefined): SentMessage[] => request!.messages as SentMessage[];
const toolResults = (request: FakeProviderRequest | undefined): string[] => sent(request).filter((m) => m.role === "tool").map((m) => String(m.content));

/** The rule providers enforce with a 400: each tool call is answered right after it, and nothing else is. */
function expectValidHistory(request: FakeProviderRequest | undefined): void {
  const messages = sent(request);
  let open: string[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      expect(open).toContain(message.tool_call_id!);
      open = open.filter((id) => id !== message.tool_call_id);
      continue;
    }
    expect(open).toEqual([]);
    for (const toolCall of message.tool_calls ?? []) {
      expect(JSON.parse(toolCall.function.arguments)).toBeTypeOf("object");
      open.push(toolCall.id);
    }
  }
  expect(open).toEqual([]);
}

describe("estresse: cancelar no meio do streaming com tool call", () => {
  const MARK = "MARCA";
  /** `args` of a write_file, then a text. The deltas arrive in order: seeing the text means the call was received. */
  const stalledWrite = (args: string): FakeScript => ({
    kind: "stall",
    deltas: [
      { role: "assistant", content: "vou gravar " },
      { tool_calls: [{ index: 0, id: "pendente", type: "function", function: { name: "write_file", arguments: args } }] },
      { content: MARK },
    ],
  });

  for (const [label, cut] of [["pela metade", 0.5], ["já completos", 1]] as const) {
    test(`com os argumentos ${label}: a ferramenta não roda e o histórico segue válido`, async () => {
      const cwd = tempDir();
      const target = join(cwd, "novo.txt");
      const args = JSON.stringify({ path: target, content: "não deveria existir" });
      const { session, fake } = await open(cwd, [stalledWrite(args.slice(0, args.length * cut)), text("retomei")]);

      const turn = session.send("grave");
      await until(() => session.getState().liveText.includes(MARK), "tool call recebida");
      expect(session.cancel()).toBe(true);
      await turn;

      expect(session.getState()).toMatchObject({ status: "cancelado", streaming: false, error: null });
      expect(existsSync(target)).toBe(false);
      // Hanging up is what stops the provider from generating (and charging).
      await until(() => fake.requests[0]!.disconnected, "conexão encerrada");

      await session.send("e agora?");
      expect(session.getState().messages.at(-1)!.content).toBe("retomei");
      expectValidHistory(fake.requests[1]);
      const history = JSON.stringify(sent(fake.requests[1]));
      expect(history).toContain("interrompido pelo usuário");
      expect(history).not.toContain("pendente");
      expect(existsSync(target)).toBe(false);
    });
  }

  test("depois de um passo pronto: o que já rodou fica no histórico, a chamada cortada não", async () => {
    const cwd = tempDir();
    const { session, fake } = await open(cwd, [
      calls(call("write_file", { path: "feito.txt", content: "feito" })),
      stalledWrite(JSON.stringify({ path: "cortado.txt", content: "x" })),
      text("ok"),
    ]);
    const turn = session.send("grave os dois");
    await until(() => session.getState().liveText.includes(MARK), "segunda tool call recebida");
    session.cancel();
    await turn;
    expect({ feito: existsSync(join(cwd, "feito.txt")), cortado: existsSync(join(cwd, "cortado.txt")) }).toEqual({ feito: true, cortado: false });

    await session.send("continue");
    expectValidHistory(fake.requests[2]);
    const made = sent(fake.requests[2]).flatMap((m) => m.tool_calls ?? []).map((c) => c.function.arguments);
    expect(made).toHaveLength(1);
    expect(made[0]).toContain("feito.txt");
  });

  test("em cada evento do turno: o histórico diz a verdade sobre o que rodou", async () => {
    // One turn per cancel point, until a turn ends before reaching it.
    let points = 0;
    for (let at = 1; ; at++) {
      const cwd = tempDir();
      const { session, fake } = await open(cwd, [
        { kind: "tool_calls", text: "vou gravar", calls: [call("write_file", { path: "a.txt", content: "a" }), call("execute_command", { command: isWin ? "echo saiu; Set-Content b.txt b" : "echo saiu; touch b.txt" })] },
        { kind: "text", text: "tudo pronto", chunks: 3, chunkDelayMs: 5 },
      ]);
      let seen = 0;
      let cancelled = false;
      const stop = session.onStreamEvent(() => {
        if (++seen === at) cancelled = session.cancel();
      });
      await session.send("faça");
      stop();
      if (!cancelled) break;
      points++;

      fake.enqueue(text("segui"));
      await session.send("continue");
      const request = fake.requests.at(-1);
      expectValidHistory(request);
      const messages = sent(request);
      for (const [tool, file] of [["write_file", "a.txt"], ["execute_command", "b.txt"]] as const) {
        const made = messages.flatMap((m) => m.tool_calls ?? []).find((c) => c.function.name === tool);
        const result = messages.find((m) => m.role === "tool" && m.tool_call_id === made?.id)?.content;
        const exists = existsSync(join(cwd, file));
        // Never a file the model does not know about, nor a success for something that did not run.
        if (exists) expect({ at, tool, known: Boolean(made) && result !== NOT_RUN_AFTER_CANCEL }).toEqual({ at, tool, known: true });
        else expect({ at, tool, result: result ?? NOT_RUN_AFTER_CANCEL }).toEqual({ at, tool, result: expect.stringMatching(/cancel/i) });
      }
    }
    // Text, two calls, two results, the live output, the steps and the answer.
    expect(points).toBeGreaterThanOrEqual(8);
  }, 60_000);
});

describe("estresse: saída gigante do execute_command", () => {
  const LINES = 60_000;
  const flood = (stream = "") => isWin
    ? `$to = [Console]::${stream ? "Error" : "Out"}; $to.NewLine = "\`n"; for ($i = 1; $i -le ${LINES}; $i++) { $to.WriteLine("linha $i ação") }`
    : `awk 'BEGIN { for (i = 1; i <= ${LINES}; i++) print "linha " i " ação" }' ${stream}`;
  /** Header, path and separators on top of the limit itself. */
  const BOUND = MAX_TOOL_OUTPUT_CHARS + 1_000;
  const savedPath = (result: string): string => {
    const path = /\[Saída completa salva em: (.+?)\]/.exec(result)?.[1];
    expect(path).toBeTypeOf("string");
    return path!;
  };

  test("o modelo recebe começo e fim, e a saída inteira fica num arquivo que ele consegue ler", async () => {
    const { session, fake } = await open(tempDir(), [calls(call("execute_command", { command: flood() })), text("ok")]);
    await session.send("rode");
    const result = toolResults(fake.requests[1])[0]!;
    expect(result.length).toBeLessThan(BOUND);
    expect(result).toContain("Código de saída: 0");
    expect(result).toContain("linha 1 ação\n");
    expect(result).toContain(`linha ${LINES} ação`);
    // The tool and the loop both limit the result: it must be cut only once.
    expect(result.split("SAÍDA GRANDE TRUNCADA")).toHaveLength(2);

    const path = savedPath(result);
    const lines = readFileSync(path, "utf8").trimEnd().split("\n").slice(1);
    expect(lines).toHaveLength(LINES);
    expect(lines.every((line, i) => line === `linha ${i + 1} ação`)).toBe(true);

    fake.enqueue(calls(call("read_file", { path, offset: 30_001, limit: 1 })), text("li"));
    await session.send("leia o meio");
    expect(toolResults(fake.requests.at(-1)).at(-1)).toContain("linha 30000 ação");
  }, 30_000);

  test("num comando que falha, o código de saída e o fim do stderr sobrevivem ao corte", async () => {
    const { session, fake } = await open(tempDir(), [
      calls(call("execute_command", { command: `${flood()}; ${flood(">&2")}; ${isWin ? "$to.WriteLine('CAUSA DO ERRO')" : "echo 'CAUSA DO ERRO' >&2"}; exit 7` })),
      text("ok"),
    ]);
    const events: StreamEvent[] = [];
    session.onStreamEvent((ev) => events.push(ev));
    await session.send("rode");
    expect(events.find((ev) => ev.type === "tool_result")).toMatchObject({ isError: true });
    const result = toolResults(fake.requests[1])[0]!;
    expect(result.length).toBeLessThan(BOUND);
    expect(result).toContain("código de saída 7");
    expect(result).toContain("CAUSA DO ERRO");
    expect(readFileSync(savedPath(result), "utf8")).toContain("--- STDERR ---\nlinha 1 ação");
  }, 30_000);

  test("um comando que nunca para de escrever é encerrado no limite, sem esperar o tempo limite", async () => {
    const cwd = tempDir();
    const { session, fake } = await open(cwd, [calls(call("execute_command", { command: isWin ? "Set-Content pid $PID; for (;;) { 'inundação ' * 1000 }" : "echo $$ > pid; exec yes inundação", timeout: 120_000 })), text("ok")]);
    await session.send("rode");
    const result = toolResults(fake.requests[1])[0]!;
    expect(result.length).toBeLessThan(BOUND);
    expect(result).toContain("Saída excedeu o limite");
    expect(processGroupAlive(Number(readFileSync(join(cwd, "pid"), "utf8")))).toBe(false);
    expect(session.getState()).toMatchObject({ status: "pronto", error: null });
  }, 30_000);
});

describe("estresse: patch depois de uma edição externa", () => {
  const ORIGINAL = "um\ndois\ntrês\nquatro\n";
  const PATCH = call("apply_patch", { path: "a.txt", changes: [{ oldText: "um", newText: "UM" }, { oldText: "quatro", newText: "QUATRO" }] });
  const READ = call("read_file", { path: "a.txt" });

  for (const [name, edit] of [["apply_patch", PATCH], ["edit_file", call("edit_file", { path: "a.txt", oldText: "um", newText: "UM" })]] as const) {
    test(`${name} recusa, preserva a edição e funciona depois de reler`, async () => {
      const cwd = tempDir();
      const path = join(cwd, "a.txt");
      writeFileSync(path, ORIGINAL);
      const { session, fake } = await open(cwd, [calls(READ), calls(edit), calls(READ), calls(edit), text("ok")]);
      // The user saves the file between the model's read and its patch. The stretches of the
      // patch are still there: only the read check can notice it.
      const external = ORIGINAL.replace("dois", "dois, do usuário");
      const contents: string[] = [];
      session.onStreamEvent((ev) => {
        if (ev.type !== "tool_result") return;
        if (contents.length === 0) writeFileSync(path, external);
        contents.push(readFileSync(path, "utf8"));
      });
      await session.send("edite");

      expect(contents[1]).toBe(external);
      const results = toolResults(fake.requests.at(-1));
      expect(results[1]).toContain("modificado externamente");
      expect(results[1]).toContain("read_file");
      expect(results[2]).toContain("dois, do usuário");
      const expected = external.replace("um", "UM");
      expect(readFileSync(path, "utf8")).toBe(name === "apply_patch" ? expected.replace("quatro", "QUATRO") : expected);
    });
  }

  test("edição entre dois turnos: um bloco que não existe mais não deixa o patch pela metade", async () => {
    const cwd = tempDir();
    const path = join(cwd, "a.txt");
    writeFileSync(path, ORIGINAL);
    const { session, fake } = await open(cwd, [calls(READ), text("li")]);
    await session.send("leia");
    const external = ORIGINAL.replace("quatro", "cinco");
    writeFileSync(path, external);

    const patch = call("apply_patch", { path: "a.txt", changes: [{ oldText: "um", newText: "UM" }, { oldText: "três\nquatro", newText: "QUATRO" }] });
    fake.enqueue(calls(READ), calls(patch), text("falhou"));
    await session.send("aplique");
    const failure = toolResults(fake.requests.at(-1)).at(-1)!;
    expect(failure).toContain("Erro no bloco 2");
    expect(failure).toContain("cinco"); // the current lines, so the model can fix the patch
    expect(readFileSync(path, "utf8")).toBe(external);
  });

  test("arquivo apagado por fora: dá erro e não recria o arquivo", async () => {
    const cwd = tempDir();
    const path = join(cwd, "a.txt");
    writeFileSync(path, ORIGINAL);
    const { session, fake } = await open(cwd, [calls(READ), text("li")]);
    await session.send("leia");
    rmSync(path);
    fake.enqueue(calls(PATCH), text("falhou"));
    const errors: boolean[] = [];
    session.onStreamEvent((ev) => ev.type === "tool_result" && errors.push(ev.isError));
    await session.send("aplique");
    expect(errors).toEqual([true]);
    expect(existsSync(path)).toBe(false);
  });
});

describe("estresse: /undo depois de um turno com subagente", () => {
  const FILES = { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" };
  const read = (cwd: string, name: string) => (existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), "utf8") : null);
  const tree = (cwd: string) => Object.fromEntries(["a.txt", "b.txt", "c.txt", "pasta/novo.txt"].map((name) => [name, read(cwd, name)]));
  const subagentWork: FakeScript[] = [
    calls(
      call("edit_file", { path: "b.txt", oldText: "b", newText: "b do subagente" }),
      call("write_file", { path: "pasta/novo.txt", content: "novo\n" }),
      call("execute_command", { command: "rm c.txt" })
    ),
    text("RESUMO DO SUBAGENTE"),
  ];

  test("desfaz o que o agente e o subagente fizeram, um turno por vez", async () => {
    const cwd = repo(FILES);
    const { session, fake } = await open(cwd, [
      calls(call("edit_file", { path: "a.txt", oldText: "a", newText: "a1" })),
      text("turno um"),
      calls(call("edit_file", { path: "a.txt", oldText: "a1", newText: "a2" }), call("run_task", { description: "mexer", prompt: "mexa" })),
      ...subagentWork,
      text("turno dois"),
    ]);
    await session.send("primeiro");
    await session.send("SEGUNDO PEDIDO");
    expect(tree(cwd)).toEqual({ "a.txt": "a2\n", "b.txt": "b do subagente\n", "c.txt": null, "pasta/novo.txt": "novo\n" });

    const undone = await session.undoLastTurn();
    expect(undone.ok).toBe(true);
    expect(undone.deleted).toEqual(["pasta/novo.txt"]);
    expect([...undone.restored!].sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(tree(cwd)).toEqual({ "a.txt": "a1\n", "b.txt": "b\n", "c.txt": "c\n", "pasta/novo.txt": null });
    expect(session.getState().messages.map((m) => m.content)).toEqual(["primeiro", "turno um"]);

    // The conversation goes on from the first turn, without a trace of the second.
    fake.enqueue(calls(call("read_file", { path: "a.txt" })), calls(call("edit_file", { path: "a.txt", oldText: "a1", newText: "a3" })), text("ok"));
    await session.send("terceiro");
    expect(read(cwd, "a.txt")).toBe("a3\n");
    expectValidHistory(fake.requests.at(-1));
    const history = JSON.stringify(sent(fake.requests.at(-1)));
    expect(history).not.toContain("SEGUNDO PEDIDO");
    expect(history).not.toContain("RESUMO DO SUBAGENTE");

    expect((await session.undoLastTurn()).ok).toBe(true);
    expect((await session.undoLastTurn()).ok).toBe(true);
    expect(tree(cwd)).toEqual({ ...FILES, "pasta/novo.txt": null });
    expect(git(cwd, "status", "--porcelain")).toBe("");
  }, 30_000);

  test("com o turno cancelado enquanto o subagente trabalhava", async () => {
    const cwd = repo(FILES);
    const { session, fake } = await open(cwd, [
      calls(call("run_task", { description: "mexer", prompt: "mexa" })),
      subagentWork[0]!,
      { kind: "stall", deltas: [{ role: "assistant", content: "ainda vou" }] },
    ]);
    const turn = session.send("delegue");
    await until(() => fake.requests.length === 3, "subagente no segundo passo");
    expect(read(cwd, "pasta/novo.txt")).toBe("novo\n");
    session.cancel();
    await turn;
    await until(() => fake.requests[2]!.disconnected, "conexão do subagente encerrada");

    expect((await session.undoLastTurn()).ok).toBe(true);
    expect(tree(cwd)).toEqual({ ...FILES, "pasta/novo.txt": null });
  }, 30_000);

  test("com o subagente em background: só depois que ele termina", async () => {
    const cwd = repo(FILES);
    const child = [...subagentWork];
    const { session } = await open(cwd, [calls(call("run_task", { description: "mexer", prompt: "TAREFA DO FILHO", runInBackground: true })), text("deleguei")], {
      // Its requests and the main agent's arrive in any order.
      route: (request) => (sent(request).find((m) => m.role === "user")?.content === "TAREFA DO FILHO" ? child.shift() : undefined),
    });
    await session.send("delegue");
    const task = session.context.backgroundTasks.list()[0]!;
    await until(() => session.context.backgroundTasks.get(task.id)!.status === "completed", "subagente concluído");
    expect(read(cwd, "pasta/novo.txt")).toBe("novo\n");

    // What it wrote after the end of the turn, if anything, asks for a confirmation.
    const first = await session.undoLastTurn();
    if (!first.ok) {
      expect(first.detail).toContain("Repita /undo para confirmar");
      expect((await session.undoLastTurn()).ok).toBe(true);
    }
    expect(tree(cwd)).toEqual({ ...FILES, "pasta/novo.txt": null });
  }, 30_000);
});

describe("estresse: siliconflower run --json com erro de ferramenta", () => {
  async function runJson(cwd: string, fake: FakeProvider, extra: Record<string, unknown> = {}): Promise<{ code: number | null; json: RunResult; stderr: string }> {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ baseURL: fake.baseURL, apiKey: "chave-de-teste", model: "fake", reasoning: "none", mcpServers: {}, ...extra }));
    const child = spawn(process.execPath, [...TS, ENTRY, "run", "--json", "faça"], {
      cwd,
      env: {
        ...process.env,
        SILICONFLOWER_DATA_DIR: dataDir,
        SILICONFLOWER_BASE_URL: fake.baseURL,
        SILICONFLOWER_API_KEY: "chave-de-teste",
        SILICONFLOWER_MODEL: "fake",
        SILICONFLOWER_NO_UPDATE_CHECK: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(() => child.kill("SIGKILL"));
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (data: Buffer) => out.push(data));
    child.stderr.on("data", (data: Buffer) => err.push(data));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    const stdout = Buffer.concat(out).toString("utf8");
    // Scripts read one line: nothing from the tools may leak into it.
    expect(stdout.endsWith("\n")).toBe(true);
    expect(stdout.trimEnd().split("\n")).toHaveLength(1);
    return { code, json: JSON.parse(stdout) as RunResult, stderr: Buffer.concat(err).toString("utf8") };
  }

  test("cada falha aparece em tools, o modelo é avisado e o turno ainda termina bem", async () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, "pasta"));
    const fake = await provider([
      calls(
        call("read_file", { path: "nao-existe.txt" }),
        call("execute_command", { command: isWin ? "echo no-stdout; [Console]::Error.WriteLine('no-stderr'); exit 3" : "echo no-stdout; echo no-stderr >&2; exit 3" }),
        call("write_file", '{"path":"x.txt","content":"cort'),
        call("ferramenta_inventada", {}),
        call("execute_command", { command: "echo negado" }),
        call("list_directory", { path: "." })
      ),
      text("contornei os erros"),
    ]);
    const { code, json, stderr } = await runJson(cwd, fake, { permissions: { deny: ["command:echo negado"] } });

    expect(code).toBe(0);
    expect(json).toMatchObject({ ok: true, cancelled: false, error: null, stopped: null, text: "contornei os erros" });
    expect(json.tools.map((tool) => [tool.name, tool.isError])).toEqual([
      ["read_file", true],
      ["execute_command", true],
      ["write_file", true],
      ["ferramenta_inventada", true],
      ["execute_command", true],
      ["list_directory", false],
    ]);
    expect(stderr).toContain("✗");
    expect(existsSync(join(cwd, "x.txt"))).toBe(false);

    expectValidHistory(fake.requests[1]);
    const results = toolResults(fake.requests[1]);
    expect(results).toHaveLength(6);
    expect(results[1]).toContain("código de saída 3");
    expect(results[1]).toContain("no-stderr");
    expect(results[4]).toContain("PERMISSÃO NEGADA");
    expect(results[5]).toContain("pasta");
  }, 30_000);

  test("erro de ferramenta seguido de erro do provedor: ok false, código 1 e as ferramentas no JSON", async () => {
    const fake = await provider([calls(call("execute_command", { command: "exit 9" })), { kind: "error", status: 400, message: "pedido recusado pelo provedor" }]);
    const { code, json } = await runJson(tempDir(), fake);
    expect(code).toBe(1);
    expect(json).toMatchObject({ ok: false, cancelled: false, error: expect.stringContaining("pedido recusado pelo provedor") });
    expect(json.tools).toMatchObject([{ name: "execute_command", isError: true }]);
  }, 30_000);

  test("falha com saída gigante não entra no stdout", async () => {
    const fake = await provider([calls(call("execute_command", { command: isWin ? "[Console]::WriteLine((1..200000) -join [char]10); [Console]::Error.WriteLine('FIM_DO_ERRO'); exit 1" : "seq 1 200000; echo FIM_DO_ERRO >&2; exit 1" })), text("vi o erro")]);
    const { code, json, stderr } = await runJson(tempDir(), fake);
    expect(code).toBe(0);
    expect(json).toMatchObject({ ok: true, text: "vi o erro", tools: [{ name: "execute_command", isError: true }] });
    expect(JSON.stringify(json).length).toBeLessThan(2_000);
    expect(stderr.length).toBeLessThan(5_000);
    expect(toolResults(fake.requests[1])[0]).toContain("FIM_DO_ERRO");
  }, 30_000);
});
