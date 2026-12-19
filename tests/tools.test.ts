import { describe, expect, test } from "bun:test";
import { builtinToolsAsMcp, isBuiltin, runBuiltin, BUILTIN_TOOLS } from "../src/tools.js";
import { parse } from "node:path";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

describe("tools", () => {
  test("isBuiltin recognizes builtin tools", () => {
    expect(isBuiltin("read_file")).toBe(true);
    expect(isBuiltin("write_file")).toBe(true);
    expect(isBuiltin("execute_command")).toBe(true);
    expect(isBuiltin("unknown_tool")).toBe(false);
  });

  test("builtinToolsAsMcp returns all tools in MCP schema format", () => {
    const list = builtinToolsAsMcp();
    expect(list.length).toBe(BUILTIN_TOOLS.length);
    expect(list.every((t) => t.server === "builtin")).toBe(true);
  });

  test("delete_path enforces confirm requirement", async () => {
    const res = await runBuiltin("delete_path", { path: "some_file.txt", confirm: false });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("confirmação");
  });

  test("delete_path refuses filesystem roots even with confirmation", async () => {
    const res = await runBuiltin("delete_path", { path: parse(process.cwd()).root, recursive: true, confirm: true });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("caminho crítico");
  });

  test("blocked paths prevent access to system directories", async () => {
    const blocked = process.platform === "win32"
      ? "C:\\Windows\\System32\\config\\SAM"
      : "/etc/passwd";
    const res = await runBuiltin("read_file", { path: blocked });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("bloqueado");
  });

  test("recursive search tools cannot bypass sensitive path guards", async () => {
    const sensitivePath = join(tmpdir(), ".ssh");
    const grepRes = await runBuiltin("grep_content", { path: sensitivePath, pattern: "secret" });
    const listRes = await runBuiltin("list_directory", { path: sensitivePath });
    expect(grepRes.isError).toBe(true);
    expect(listRes.isError).toBe(true);
  });

  test("execute_command runs shell commands and returns output", async () => {
    const cmd = process.platform === "win32"
      ? "Write-Output 'hello siliconflower'"
      : "echo 'hello siliconflower'";
    const res = await runBuiltin("execute_command", { command: cmd });
    expect(res.isError).toBe(false);
    expect(res.result).toContain("Código de saída: 0");
    expect(res.result).toContain("hello siliconflower");
  });

  test("write_file indicates overwrite in its confirmation message", async () => {
    const file = join(tmpdir(), `sf-overwrite-${Date.now()}.txt`);
    const created = await runBuiltin("write_file", { path: file, content: "linha 1\n" });
    expect(created.isError).toBe(false);
    expect(created.result).not.toContain("sobrescrito");
    const overwritten = await runBuiltin("write_file", { path: file, content: "linha 2\n" });
    expect(overwritten.isError).toBe(false);
    expect(overwritten.result).toContain("sobrescrito");
    expect(overwritten.result).toContain("Diff:");
  });

  test("edit_file rejects empty oldText", async () => {
    const res = await runBuiltin("edit_file", { path: "package.json", oldText: "", newText: "foo" });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("oldText não pode ser vazio");
  });

  test("apply_patch que não acha o bloco mostra o trecho atual e não grava nada", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf_patch_"));
    const path = join(dir, "a.ts");
    const source = "const limite = 120;\nconst nome = 'b';\nexport function roda() {\n  return limite;\n}\n";
    try {
      writeFileSync(path, source);
      const wrong = await runBuiltin("apply_patch", { path, changes: [
        { oldText: "const nome = 'b';", newText: "const nome = 'c';" },
        { oldText: "export function roda() {\n  return 120;\n}", newText: "x" },
      ] });
      expect(wrong.isError).toBe(true);
      expect(wrong.result).toStartWith("Erro no bloco 2: oldText não encontrado");
      expect(wrong.result).toContain("\n2: const nome = 'b';\n");
      expect(wrong.result).toContain("\n4:   return limite;\n");

      const overlap = await runBuiltin("apply_patch", { path, changes: [
        { oldText: "const limite = 120;", newText: "const limite = 600;" },
        { oldText: "const limite = 120;\nconst nome", newText: "x" },
      ] });
      expect(overlap.isError).toBe(true);
      expect(overlap.result).toContain("um bloco anterior desta chamada já o mudou");
      expect(readFileSync(path, "utf8")).toBe(source);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("apply_patch aceita diferença só de espaçamento, se o trecho for um só", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf_patch_"));
    const path = join(dir, "a.md");
    const source = "# Itens\r\n1. um\r\n    fim.\r\n2. dois\r\n  igual\r\n3. três\r\n    igual\r\n";
    try {
      writeFileSync(path, source);
      const ok = await runBuiltin("apply_patch", { path, changes: [
        { oldText: "# Itens", newText: "# Lista" },
        { oldText: "     fim.", newText: "     fim.\n     mais." },
      ] });
      expect(ok.isError).toBe(false);
      expect(ok.result).toContain("No oldText do bloco 2, o espaçamento estava diferente");
      expect(readFileSync(path, "utf8")).toBe(source.replace("# Itens", "# Lista").replace("    fim.", "    fim.\r\n    mais."));

      const other = join(dir, "b.md");
      writeFileSync(other, source);
      const ambiguous = await runBuiltin("apply_patch", { path: other, changes: [
        { oldText: "1. um", newText: "1. uma" },
        { oldText: "      igual", newText: "x" },
      ] });
      expect(ambiguous.isError).toBe(true);
      expect(ambiguous.result).toContain("2 trechos diferentes");
      expect(ambiguous.result).toContain("(linhas: 5, 7)");

      // Um bloco anterior levou o trecho: o mesmo texto com outro espaçamento é outro lugar.
      const taken = await runBuiltin("apply_patch", { path: other, changes: [
        { oldText: "2. dois\n  igual", newText: "2. dois" },
        { oldText: "2. dois\n  igual", newText: "x" },
      ] });
      expect(taken.isError).toBe(true);
      expect(taken.result).toContain("um bloco anterior desta chamada já o mudou");
      expect(readFileSync(other, "utf8")).toBe(source);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("apply_patch rejects empty oldText in changes", async () => {
    const res = await runBuiltin("apply_patch", { path: "package.json", changes: [{ oldText: "", newText: "foo" }] });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("oldText não pode ser vazio");
  });

  test("memory and artifact check the fields of each action", async () => {
    for (const [name, args, expected] of [
      ["memory", { action: "save", name: "x" }, "type, description, content"],
      ["memory", { action: "forget" }, "name"],
      ["memory", { action: "apagar" }, "action inválida"],
      ["memory", {}, "action inválida"],
      ["artifact", { action: "create", id: "x" }, "title, type, content, summary"],
      ["artifact", { action: "read" }, "id"],
      ["artifact", { action: "delete" }, "id"],
      ["artifact", {}, "action inválida"],
    ] as const) {
      const res = await runBuiltin(name, args);
      expect(res.isError).toBe(true);
      expect(res.result).toContain(expected);
    }
  });

  test("artifact goes through its whole cycle in one tool", async () => {
    const id = `teste_${Date.now()}`;
    const fields = { id, title: "T", type: "markdown", content: "corpo do artefato", summary: "S", scope: "global" };
    expect((await runBuiltin("artifact", { action: "create", ...fields })).isError).toBe(false);
    expect((await runBuiltin("artifact", { action: "read", id })).result).toContain("corpo do artefato");
    expect((await runBuiltin("artifact", { action: "list" })).result).toContain(id);
    expect((await runBuiltin("artifact", { action: "delete", id, scope: "global" })).isError).toBe(false);
    expect((await runBuiltin("artifact", { action: "read", id })).isError).toBe(true);
  });

  test("memory goes through its whole cycle in one tool", async () => {
    const name = `teste_${Date.now()}`;
    const fields = { name, type: "reference", description: "D", content: "conteudo da memoria", scope: "global" };
    expect((await runBuiltin("memory", { action: "save", ...fields })).isError).toBe(false);
    expect((await runBuiltin("memory", { action: "recall", query: name })).result).toContain("conteudo da memoria");
    expect((await runBuiltin("memory", { action: "forget", name, scope: "global" })).isError).toBe(false);
    expect((await runBuiltin("memory", { action: "recall", query: name })).result).toContain("Nenhuma memória");
  });

  describe("onEdit hook", () => {
    const win = process.platform === "win32";
    const config = (onEdit: string) => ({ baseURL: "http://x/v1", apiKey: "k", model: "m", reasoning: "none" as const, hooks: { onEdit } });
    const write = (onEdit: string) =>
      runBuiltin("write_file", { path: join(tmpdir(), `sf-hook-${Date.now()}.txt`), content: "x" }, { config: config(onEdit) });

    test("its output reaches the model", async () => {
      const res = await write(win ? "Write-Output 'erro de tipo na linha 3'" : "echo 'erro de tipo na linha 3'");
      expect(res.isError).toBe(false);
      expect(res.result).toContain("Arquivo escrito");
      expect(res.result).toContain("--- Hook onEdit ---");
      expect(res.result).toContain("erro de tipo na linha 3");
    });

    test("a failing check does not turn the edit into an error", async () => {
      const res = await write(win ? "Write-Output 'falhou aqui'; exit 3" : "echo 'falhou aqui'; exit 3");
      expect(res.isError).toBe(false);
      expect(res.result).toContain("Hook onEdit falhou");
      expect(res.result).toContain("falhou aqui");
    });

    test("a silent check adds nothing", async () => {
      const res = await write(win ? "$null = 1" : "true");
      expect(res.result).not.toContain("Hook onEdit");
    });

    test("a long output is cut", async () => {
      const res = await write(win ? "'y' * 20000" : "head -c 20000 /dev/zero | tr '\\0' y");
      expect(res.result.length).toBeLessThan(9000);
      expect(res.result).toContain("TRUNCADA");
    });
  });

  test("todowrite normalizes status and priority synonyms", async () => {
    const res = await runBuiltin("todowrite", {
      todos: [
        { content: "Task 1", status: "done", priority: "HIGH" },
        { content: "Task 2", status: "in-progress", priority: "LOW" },
      ],
    });
    expect(res.isError).toBe(false);
    expect(res.result).toContain("2 itens");
  });
});
