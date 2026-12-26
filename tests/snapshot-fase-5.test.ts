import { afterAll, describe, expect, test } from "vitest";
import { runSync } from "./helpers/node.js";
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SnapshotManager } from "../src/services/snapshot.js";
import { AgentSession } from "../src/session.js";
import { handleSlashCommand } from "../src/cli/commands.js";
import { createStyler } from "../src/cli/ansi.js";
import type { AppConfig, StreamEvent } from "../src/types.js";
import type { ChatOptions } from "../src/llm.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-snap-"));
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
  const dir = tempDir();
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

const BASE: AppConfig = {
  baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  apiKey: "k",
  model: "m",
  reasoning: "high",
  permissions: { allow: ["delete_path"] },
  mcpServers: {},
};

/** A stream that edits the working tree through the tools of a turn, then answers. */
function editingStream(edit: (opts: ChatOptions) => Promise<void> | void): (opts: ChatOptions) => AsyncGenerator<StreamEvent> {
  return async function* (opts: ChatOptions): AsyncGenerator<StreamEvent> {
    await edit(opts);
    yield { type: "text", text: "feito" };
    yield { type: "done", content: "feito", reasoning: "", messages: [{ role: "assistant", content: "feito" }] };
  };
}

describe("SnapshotManager", () => {
  test("capture does not touch the real index, git status or stash", async () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "a.txt"), "a2\n");
    writeFileSync(join(dir, "novo.txt"), "novo\n");
    rmSync(join(dir, "sub", "b.txt"));
    const statusBefore = git(dir, "status", "--porcelain");
    const manager = new SnapshotManager(dir);
    const snapshot = await manager.capture();
    expect(snapshot?.tree).toMatch(/^[0-9a-f]{40}$/);
    expect(git(dir, "status", "--porcelain")).toBe(statusBefore);
    expect(git(dir, "diff", "--cached", "--name-only")).toBe("");
    expect(git(dir, "stash", "list")).toBe("");
  });

  test("capture returns undefined outside a Git repository", async () => {
    const dir = tempDir();
    const manager = new SnapshotManager(dir);
    expect(await manager.capture()).toBeUndefined();
  });

  test("restore brings modified, deleted and created files back to the snapshot", async () => {
    const dir = makeRepo();
    const manager = new SnapshotManager(dir);
    const before = (await manager.capture())!;
    writeFileSync(join(dir, "a.txt"), "mudado\n");
    writeFileSync(join(dir, "novo.txt"), "novo\n");
    rmSync(join(dir, "sub", "b.txt"));
    const after = (await manager.capture())!;
    const diff = await manager.diffTrees(before.tree, after.tree);
    expect(diff).toContain("-a");
    expect(diff).toContain("+mudado");
    expect(diff).toContain("novo.txt");
    expect(diff).toContain("sub/b.txt");

    const result = await manager.restore(before);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a\n");
    expect(existsSync(join(dir, "novo.txt"))).toBe(false);
    expect(readFileSync(join(dir, "sub", "b.txt"), "utf8")).toBe("b\n");
    expect(result.restored).toContain("a.txt");
    expect(result.restored).toContain("sub/b.txt");
    expect(result.deleted).toContain("novo.txt");
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(git(dir, "stash", "list")).toBe("");
  });

  test("untracked files (not ignored) are captured and restored; .gitignore is respected", async () => {
    const dir = makeRepo();
    writeFileSync(join(dir, ".gitignore"), "ignorado.txt\n");
    git(dir, "add", ".gitignore");
    git(dir, "commit", "-qm", "ignore");
    const manager = new SnapshotManager(dir);
    const before = (await manager.capture())!;
    writeFileSync(join(dir, "novo.txt"), "novo\n");
    writeFileSync(join(dir, "ignorado.txt"), "ignorado\n");
    const after = (await manager.capture())!;
    const diff = await manager.diffTrees(before.tree, after.tree);
    expect(diff).toContain("novo.txt");
    expect(diff).not.toContain("ignorado.txt");
  });
});

/** The files as the turn left them are captured right after it: a change made before that counts as the turn's. */
const endCapture = (session: AgentSession) => (session as unknown as { endCapture?: Promise<unknown> }).endCapture;

describe("/undo e /diff na sessão", () => {
  test("send captures, diff shows accumulated changes and undo restores files and history", async () => {
    const dir = makeRepo();
    const session = new AgentSession(BASE, {}, {
      cwd: dir,
      stream: editingStream(async (opts) => {
        await opts.executeTool("write_file", { path: join(dir, "a.txt"), content: "mudado\n" });
        await opts.executeTool("write_file", { path: join(dir, "novo.txt"), content: "novo\n" });
        await opts.executeTool("delete_path", { path: join(dir, "sub", "b.txt"), confirm: true });
      }),
    });
    await session.send("mude as coisas");
    expect(session.getState().messages.length).toBe(2);

    const diff = await session.diffSession();
    expect(diff.ok).toBe(true);
    expect(diff.diff).toContain("+mudado");
    expect(diff.diff).toContain("novo.txt");
    expect(diff.diff).toContain("sub/b.txt");

    // The turn's edits are still in the working tree before /undo.
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("mudado\n");
    expect(existsSync(join(dir, "novo.txt"))).toBe(true);

    const undo = await session.undoLastTurn();
    expect(undo.ok, undo.detail).toBe(true);
    expect(undo.restored).toContain("a.txt");
    expect(undo.restored).toContain("sub/b.txt");
    expect(undo.deleted).toContain("novo.txt");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a\n");
    expect(existsSync(join(dir, "novo.txt"))).toBe(false);
    expect(readFileSync(join(dir, "sub", "b.txt"), "utf8")).toBe("b\n");
    // History and shown messages lost the turn.
    expect(session.getState().messages.length).toBe(0);
    expect((session as unknown as { history: unknown[] }).history.length).toBe(0);
    // The working tree matches HEAD again, and the undo stack is empty.
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(git(dir, "stash", "list")).toBe("");
    expect((await session.undoLastTurn()).ok).toBe(false);
    expect((await session.diffSession()).diff).toBe("");
  });

  test("undo without changes reports that no file had changed", async () => {
    const dir = makeRepo();
    const session = new AgentSession(BASE, {}, { cwd: dir, stream: editingStream(() => {}) });
    await session.send("só conversa");
    const undo = await session.undoLastTurn();
    expect(undo.ok, undo.detail).toBe(true);
    expect(undo.detail).toContain("Nenhum arquivo tinha mudado");
    expect(session.getState().messages.length).toBe(0);
  });

  test("o que mudou depois do turno só volta com um segundo /undo", async () => {
    const dir = makeRepo();
    const session = new AgentSession(BASE, {}, {
      cwd: dir,
      stream: editingStream((opts) => opts.executeTool("write_file", { path: join(dir, "a.txt"), content: "do turno\n" }).then(() => {})),
    });
    await session.send("mude");
    await endCapture(session);
    writeFileSync(join(dir, "meu.txt"), "meu\n");
    const first = await session.undoLastTurn();
    expect(first.ok).toBe(false);
    expect(first.detail).toContain("meu.txt");
    expect(first.detail).not.toContain("a.txt");
    expect([readFileSync(join(dir, "a.txt"), "utf8"), existsSync(join(dir, "meu.txt"))]).toEqual(["do turno\n", true]);
    expect((await session.undoLastTurn()).ok).toBe(true);
    expect([readFileSync(join(dir, "a.txt"), "utf8"), existsSync(join(dir, "meu.txt"))]).toEqual(["a\n", false]);
  });

  test("a confirmação do /undo vale só para os arquivos que ele listou", async () => {
    const dir = makeRepo();
    const session = new AgentSession(BASE, {}, {
      cwd: dir,
      stream: editingStream((opts) => opts.executeTool("write_file", { path: join(dir, "a.txt"), content: "do turno\n" }).then(() => {})),
    });
    await session.send("mude");
    await endCapture(session);
    writeFileSync(join(dir, "um.txt"), "1\n");
    expect((await session.undoLastTurn()).detail).toContain("um.txt");
    writeFileSync(join(dir, "dois.txt"), "2\n"); // gave up undoing and went on working
    const again = await session.undoLastTurn();
    expect(again.ok).toBe(false);
    expect(again.detail).toContain("dois.txt");
    expect(existsSync(join(dir, "dois.txt"))).toBe(true);
    expect((await session.undoLastTurn()).ok).toBe(true);
    expect(existsSync(join(dir, "dois.txt"))).toBe(false);
  });

  test("com um subagente em background no começo do turno, /undo pede confirmação", async () => {
    const dir = makeRepo();
    const session = new AgentSession(BASE, {}, {
      cwd: dir,
      stream: editingStream(async (opts) => {
        await opts.executeTool("write_file", { path: join(dir, "a.txt"), content: "do turno\n" });
        writeFileSync(join(dir, "do-subagente.txt"), "x\n");
        session.context.backgroundTasks.settle("sub_z", "completed", "ok");
      }),
    });
    session.context.backgroundTasks.register({ id: "sub_z", type: "subagent", description: "z", status: "running", startedAt: new Date().toISOString() });
    await session.send("mude");
    const first = await session.undoLastTurn();
    expect(first.ok).toBe(false);
    expect(first.detail).toContain("do-subagente.txt");
    expect((await session.undoLastTurn()).ok).toBe(true);
  });

  test("mudança dentro de outro repositório não é negada", async () => {
    const dir = makeRepo();
    const inner = join(dir, "libs");
    mkdirSync(inner);
    git(inner, "init", "-q");
    writeFileSync(join(inner, "x.txt"), "1\n");
    git(inner, "add", "-A");
    git(inner, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x");
    let commit = false;
    const session = new AgentSession(BASE, {}, {
      cwd: dir,
      stream: editingStream(async (opts) => {
        await opts.executeTool("write_file", { path: join(inner, "x.txt"), content: `${commit}\n` });
        if (commit) git(inner, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "y");
      }),
    });
    await session.send("mude");
    expect((await session.undoLastTurn()).detail).toContain("submódulos");
    commit = true;
    await session.send("mude e grave");
    expect((await session.undoLastTurn()).detail).toContain("outros repositórios Git: libs");
    expect(readFileSync(join(inner, "x.txt"), "utf8")).toBe("true\n");
  });

  test("git init no meio da sessão liga o /undo", async () => {
    const dir = tempDir();
    const session = new AgentSession(BASE, {}, {
      cwd: dir,
      stream: editingStream((opts) => opts.executeTool("write_file", { path: join(dir, "a.txt"), content: "do turno\n" }).then(() => {})),
    });
    await session.send("sem git");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "init", "-q");
    await session.send("com git");
    expect((await session.undoLastTurn()).ok).toBe(true);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a\n");
  });

  test("/diff and /undo commands answer on the CLI", async () => {
    const dir = makeRepo();
    const session = new AgentSession(BASE, {}, {
      cwd: dir,
      stream: editingStream((opts) => opts.executeTool("write_file", { path: join(dir, "a.txt"), content: "via comando\n" }).then(() => {})),
    });
    await session.send("mude");
    const output: string[] = [];
    const ctx = { session, write: (t: string) => output.push(t), clearScreen: () => {}, styler: createStyler(false) };
    expect(await handleSlashCommand("/diff", ctx)).toBe("handled");
    expect(output.join("")).toContain("+via comando");
    output.length = 0;
    expect(await handleSlashCommand("/undo", ctx)).toBe("handled");
    expect(output.join("")).toContain("desfeito");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a\n");
    output.length = 0;
    expect(await handleSlashCommand("/undo", ctx)).toBe("handled");
    expect(output.join("")).toContain("Nenhum turno");
  });

  test("outside a Git repository /diff explains and /undo has nothing to restore", async () => {
    const dir = tempDir();
    const session = new AgentSession(BASE, {}, { cwd: dir, stream: editingStream(() => {}) });
    await session.send("oi");
    const diff = await session.diffSession();
    expect(diff.ok).toBe(false);
    expect(diff.detail).toContain("repositório Git");
    const output: string[] = [];
    const ctx = { session, write: (t: string) => output.push(t), clearScreen: () => {}, styler: createStyler(false) };
    expect(await handleSlashCommand("/undo", ctx)).toBe("handled");
    expect(output.join("")).toContain("Nenhum turno");
  });
});
