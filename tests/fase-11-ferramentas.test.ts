import { afterAll, describe, expect, test } from "vitest";
import { runSync } from "./helpers/node.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { LspManager, resetExecutableCache } from "../src/services/lsp.js";
import { SnapshotManager } from "../src/services/snapshot.js";
import { runBuiltin } from "../src/tools.js";
import { resetRipgrepCache, searchContent } from "../src/grep.js";
import { isWin } from "./helpers/processes.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const res = runSync(["git", ...args], { cwd });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} falhou: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

function makeRepo(): string {
  const dir = tempDir("sf-f11-repo-");
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "a\n");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "b.txt"), "b\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

/**
 * Minimal stdio LSP server for tests. Mode "exit-on-shutdown" makes it terminate by SIGTERM
 * when it receives `shutdown` (simulating a server that already died by signal).
 */
const FAKE_LSP = `const fs = require("node:fs");
const spawnLog = process.env.SF_LSP_SPAWN_LOG;
if (spawnLog) fs.appendFileSync(spawnLog, process.pid + "\\n");
const pidFile = process.env.SF_LSP_PID_FILE;
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
const mode = process.argv[2] || "normal";
let buf = Buffer.alloc(0);
const last = new Map();
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
function diagnosticsFor(text) {
  const out = [];
  text.split("\\n").forEach((line, i) => {
    if (line.includes("BROKEN")) {
      out.push({ range: { start: { line: i, character: 0 }, end: { line: i, character: 6 } }, severity: 1, message: "erro de teste", source: "fake", code: "E001" });
    }
  });
  return out;
}
function handle(msg) {
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: { openClose: true, change: 1, save: { includeText: true } } } } });
  } else if (msg.method === "shutdown") {
    if (mode === "exit-on-shutdown") {
      process.kill(process.pid, "SIGTERM");
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "exit") {
    process.exit(0);
  } else if (msg.method === "textDocument/didOpen" || msg.method === "textDocument/didChange" || msg.method === "textDocument/didSave") {
    const doc = msg.params.textDocument;
    let text = last.get(doc.uri);
    if (msg.method === "textDocument/didOpen") text = doc.text;
    else if (msg.method === "textDocument/didChange") text = msg.params.contentChanges[0].text;
    else if (typeof msg.params.text === "string") text = msg.params.text;
    if (typeof text === "string") last.set(doc.uri, text);
    if (typeof text === "string") {
      send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: doc.uri, diagnostics: diagnosticsFor(text) } });
    }
  }
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const headerEnd = buf.indexOf("\\r\\n\\r\\n");
    if (headerEnd === -1) return;
    const header = buf.subarray(0, headerEnd).toString("ascii");
    const m = /content-length:\\s*(\\d+)/i.exec(header);
    if (!m) return;
    const len = Number(m[1]);
    if (buf.length < headerEnd + 4 + len) return;
    const body = buf.subarray(headerEnd + 4, headerEnd + 4 + len).toString("utf8");
    buf = buf.subarray(headerEnd + 4 + len);
    try { handle(JSON.parse(body)); } catch {}
  }
});
`;

function writeFakeLsp(dir: string): string {
  const script = join(dir, "fake-lsp.cjs");
  writeFileSync(script, FAKE_LSP);
  return script;
}

function writeFakeRg(dir: string, marker: string, sleepSeconds: number, emitMatch = true): string {
  if (isWin) {
    const program = join(dir, "rg.js");
    const line = JSON.stringify({ type: "match", data: { path: { text: "needle.txt" }, line_number: 1, lines: { text: "needle" } } });
    writeFileSync(program, `require("fs").appendFileSync(${JSON.stringify(marker)}, process.pid + "\\n");${emitMatch ? `console.log(${JSON.stringify(line)});` : ""}setTimeout(() => {}, ${sleepSeconds * 1000});`);
    writeFileSync(join(dir, "rg.cmd"), `@"${process.execPath}" "${program}"\r\n`);
    return join(dir, "rg.cmd");
  }
  const script = join(dir, "rg");
  const matchLine = `printf '%s\\n' '{"type":"match","data":{"path":{"text":"needle.txt"},"line_number":1,"lines":{"text":"needle"}}}'\n`;
  writeFileSync(
    script,
    `#!/bin/sh
echo "$$" >> ${JSON.stringify(marker)}
${emitMatch ? matchLine : ""}sleep ${sleepSeconds}
`
  );
  chmodSync(script, 0o755);
  return script;
}

function withPathPrefix<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${oldPath ?? ""}`;
  resetRipgrepCache();
  return run().finally(() => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    resetRipgrepCache();
  });
}

describe("Fase 11B: LSP (M12, B15)", () => {
  test("M12: chamadas concorrentes a getDiagnostics compartilham um único servidor", async () => {
    const dir = tempDir("sf-f11-lsp-m12-");
    const fake = writeFakeLsp(dir);
    const spawnLog = join(dir, "spawns.log");
    const a = join(dir, "a.ts");
    const b = join(dir, "b.ts");
    writeFileSync(a, "const BROKEN_A = 1;\n");
    writeFileSync(b, "const BROKEN_B = 2;\n");
    resetExecutableCache();
    const manager = new LspManager(dir, {
      servers: { typescript: [{ command: process.execPath, args: [fake] }] },
      env: { SF_LSP_SPAWN_LOG: spawnLog },
      initTimeoutMs: 3000,
    });
    try {
      const [ra, rb] = await Promise.all([
        manager.getDiagnostics(a, { timeoutMs: 3000 }),
        manager.getDiagnostics(b, { timeoutMs: 3000 }),
      ]);
      expect(ra).not.toBeNull();
      expect(rb).not.toBeNull();
      expect(ra!.diagnostics.length).toBeGreaterThan(0);
      expect(rb!.diagnostics.length).toBeGreaterThan(0);
      expect(ra!.diagnostics[0]!.message).toBe("erro de teste");
      expect(rb!.diagnostics[0]!.message).toBe("erro de teste");
      const spawns = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
      expect(spawns).toHaveLength(1);
    } finally {
      await manager.close();
    }
  });

  test("B15: close não manda sinal a servidor que já saiu por sinal", async () => {
    const dir = tempDir("sf-f11-lsp-b15-");
    const fake = writeFakeLsp(dir);
    const pidFile = join(dir, "server.pid");
    const file = join(dir, "a.ts");
    writeFileSync(file, "const BROKEN = 1;\n");
    resetExecutableCache();
    const manager = new LspManager(dir, {
      servers: { typescript: [{ command: process.execPath, args: [fake, "exit-on-shutdown"] }] },
      env: { SF_LSP_PID_FILE: pidFile },
      initTimeoutMs: 3000,
    });
    try {
      const res = await manager.getDiagnostics(file, { timeoutMs: 3000 });
      expect(res).not.toBeNull();
      expect(res!.diagnostics.length).toBeGreaterThan(0);
      const serverPid = Number(readFileSync(pidFile, "utf8"));
      expect(serverPid).toBeGreaterThan(0);

      const originalKill = process.kill;
      const kills: number[] = [];
      process.kill = ((pid: number, signal?: string | number) => {
        kills.push(pid);
        return originalKill.call(process, pid, signal);
      }) as typeof process.kill;
      try {
        await manager.close();
      } finally {
        process.kill = originalKill;
      }
      expect(kills.filter((pid) => pid === -serverPid || pid === serverPid)).toEqual([]);
    } finally {
      await manager.close().catch(() => {});
    }
  });
});

describe("Fase 11B: snapshot (M19)", () => {
  test("restore devolve arquivo que virou diretório sem EISDIR e sem estado parcial", async () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "x"), "conteudo original\n");
    const manager = new SnapshotManager(dir);
    const snapshot = (await manager.capture())!;
    rmSync(join(dir, "x"));
    mkdirSync(join(dir, "x"));
    writeFileSync(join(dir, "x", "y.txt"), "y\n");
    writeFileSync(join(dir, "x", "z.txt"), "z\n");

    const result = await manager.restore(snapshot);
    expect(statSync(join(dir, "x")).isFile()).toBe(true);
    expect(readFileSync(join(dir, "x"), "utf8")).toBe("conteudo original\n");
    expect(existsSync(join(dir, "x", "y.txt"))).toBe(false);
    expect(existsSync(join(dir, "x", "z.txt"))).toBe(false);
    expect(result.restored).toContain("x");
    expect(result.deleted).toContain("x/y.txt");
    expect(result.deleted).toContain("x/z.txt");
  });

  test("restore recria diretório que virou arquivo (troca inversa)", async () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "pasta"));
    writeFileSync(join(dir, "pasta", "dentro.txt"), "dentro\n");
    const manager = new SnapshotManager(dir);
    const snapshot = (await manager.capture())!;
    rmSync(join(dir, "pasta"), { recursive: true, force: true });
    writeFileSync(join(dir, "pasta"), "arquivo agora\n");

    const result = await manager.restore(snapshot);
    expect(statSync(join(dir, "pasta")).isDirectory()).toBe(true);
    expect(readFileSync(join(dir, "pasta", "dentro.txt"), "utf8")).toBe("dentro\n");
    expect(result.restored).toContain("pasta/dentro.txt");
    expect(result.deleted).toContain("pasta");
  });
});

describe("Fase 11B: grep (B14)", () => {
  test("listener de abort é registrado antes da checagem e evita iniciar o rg", async () => {
    const dir = tempDir("sf-f11-rg-b14-");
    const marker = join(dir, "rg-started");
    writeFileSync(join(dir, "needle.txt"), "needle\n");
    writeFakeRg(dir, marker, 3);

    await withPathPrefix(dir, async () => {
      // Simulates an abort landing in the gap before the listener exists: abort becomes visible
      // as soon as the listener is registered (and the signal never notifies it afterwards).
      let listenerRegistered = false;
      const signal = {
        get aborted() {
          return listenerRegistered;
        },
        addEventListener(_type: string, _listener: unknown) {
          listenerRegistered = true;
        },
        removeEventListener() {},
      } as unknown as AbortSignal;
      const started = Date.now();
      const matches = await searchContent({ basePath: dir, pattern: "needle", signal });
      expect(matches).toEqual([]);
      expect(existsSync(marker)).toBe(false);
      expect(Date.now() - started).toBeLessThan(1500);
    });
  });

  test("abort durante a busca do rg encerra o processo e resolve vazio", async () => {
    const dir = tempDir("sf-f11-rg-abort-");
    const marker = join(dir, "rg-started");
    writeFileSync(join(dir, "needle.txt"), "needle\n");
    writeFakeRg(dir, marker, 5, false);

    await withPathPrefix(dir, async () => {
      const controller = new AbortController();
      const started = Date.now();
      const pending = searchContent({ basePath: dir, pattern: "needle", signal: controller.signal });
      const deadline = Date.now() + 3000;
      while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      expect(existsSync(marker)).toBe(true);
      controller.abort();
      const matches = await pending;
      expect(matches).toEqual([]);
      expect(Date.now() - started).toBeLessThan(2500);
    });
  });
});

function crossDevicePair(): { srcRoot: string; dstRoot: string } | null {
  const shmRoot = "/dev/shm";
  try {
    if (!existsSync(shmRoot)) return null;
    const srcRoot = mkdtempSync(join(shmRoot, "sf-f11-move-"));
    const dstRoot = mkdtempSync(join(tmpdir(), "sf-f11-move-"));
    dirs.push(srcRoot, dstRoot);
    if (statSync(srcRoot).dev === statSync(dstRoot).dev) return null;
    return { srcRoot, dstRoot };
  } catch {
    return null;
  }
}

describe("Fase 11B: move_path entre filesystems (M20)", () => {
  const pair = crossDevicePair();

  test.skipIf(!pair)("move arquivo entre filesystems (EXDEV) copiando e removendo a origem", async () => {
    const { srcRoot, dstRoot } = pair!;
    const src = join(srcRoot, "origem.txt");
    writeFileSync(src, "conteudo cross-device\n");
    const dst = join(dstRoot, "sub", "destino.txt");
    const res = await runBuiltin("move_path", { source: src, destination: dst }, { cwd: dstRoot });
    expect(res.isError).toBe(false);
    expect(readFileSync(dst, "utf8")).toBe("conteudo cross-device\n");
    expect(existsSync(src)).toBe(false);
  });

  test.skipIf(!pair)("move diretório entre filesystems (EXDEV) preservando a árvore", async () => {
    const { srcRoot, dstRoot } = pair!;
    const src = join(srcRoot, "pasta");
    mkdirSync(join(src, "sub"), { recursive: true });
    writeFileSync(join(src, "a.txt"), "a\n");
    writeFileSync(join(src, "sub", "b.txt"), "b\n");
    const dst = join(dstRoot, "movida");
    const res = await runBuiltin("move_path", { source: src, destination: dst }, { cwd: dstRoot });
    expect(res.isError).toBe(false);
    expect(readFileSync(join(dst, "a.txt"), "utf8")).toBe("a\n");
    expect(readFileSync(join(dst, "sub", "b.txt"), "utf8")).toBe("b\n");
    expect(existsSync(src)).toBe(false);
  });

  test("mesmo filesystem continua usando rename e erro de origem inexistente é isError", async () => {
    const dir = tempDir("sf-f11-move-same-");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const ok = await runBuiltin(
      "move_path",
      { source: join(dir, "a.txt"), destination: join(dir, "b.txt") },
      { cwd: dir }
    );
    expect(ok.isError).toBe(false);
    expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("a\n");
    expect(existsSync(join(dir, "a.txt"))).toBe(false);

    const missing = await runBuiltin(
      "move_path",
      { source: join(dir, "nao-existe"), destination: join(dir, "x") },
      { cwd: dir }
    );
    expect(missing.isError).toBe(true);
  });
});
