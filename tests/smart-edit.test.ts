import { describe, expect, test, afterEach } from "bun:test";
import { smartEditFile } from "../src/services/smart-edit.js";
import { writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("smart edit service", () => {
  const testFile = join(tmpdir(), `smart_edit_test_${Date.now()}.txt`);

  afterEach(async () => {
    try {
      await rm(testFile, { force: true });
    } catch {}
  });

  test("edits exact matching text in file", async () => {
    const initial = "function add(a, b) {\n  return a + b;\n}\n";
    await writeFile(testFile, initial, "utf8");

    const res = await smartEditFile({
      path: testFile,
      oldText: "return a + b;",
      newText: "return Number(a) + Number(b);",
    });
    expect(res.isError).toBe(false);
    expect(res.matchType).toBe("exact");

    const content = await readFile(testFile, "utf8");
    expect(content).toContain("return Number(a) + Number(b);");
  });

  test("edits matching text with different newline conventions (CRLF vs LF)", async () => {
    const initial = "line 1\r\nline 2\r\nline 3\r\n";
    await writeFile(testFile, initial, "utf8");

    // LLM sends LF only
    const res = await smartEditFile({
      path: testFile,
      oldText: "line 2\nline 3",
      newText: "line 2 modified\nline 3",
    });
    expect(res.isError).toBe(false);

    const content = await readFile(testFile, "utf8");
    expect(content).toContain("line 2 modified");
  });

  test("edits matching text with fuzzy whitespace indentation", async () => {
    const initial = "    const x = 10;\n    const y = 20;\n";
    await writeFile(testFile, initial, "utf8");

    // LLM sends with 2 spaces instead of 4
    const res = await smartEditFile({
      path: testFile,
      oldText: "  const x = 10;\n  const y = 20;",
      newText: "  const x = 100;\n  const y = 200;",
    });
    expect(res.isError).toBe(false);

    const content = await readFile(testFile, "utf8");
    expect(content).toContain("100");
  });

  test("rejects when oldText is not found in file", async () => {
    const initial = "hello world\n";
    await writeFile(testFile, initial, "utf8");

    const res = await smartEditFile({
      path: testFile,
      oldText: "non_existent_text",
      newText: "new text",
    });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("não encontrado");
  });

  describe("trecho atual no erro", () => {
    const source = [
      "use std::path::PathBuf;",
      "",
      "fn test_cache_dir() -> PathBuf {",
      '    std::env::temp_dir().join("cache-novo")',
      "}",
      "",
      ...Array.from({ length: 40 }, (_, i) => `fn outra_${i}() { assert!(true); }`),
      "#[test]",
      "fn falha_devolve_diagnosticos() {",
      "    let projeto = make_project();",
      "    assert_eq!(projeto.status(), 1);",
      "}",
      "",
    ].join("\n");
    const edit = (oldText: string) => smartEditFile({ path: testFile, oldText, newText: "x" });

    test("mostra as linhas de hoje quando o oldText é de memória", async () => {
      await writeFile(testFile, source, "utf8");
      const first = await edit('fn test_cache_dir() -> PathBuf {\n    std::env::temp_dir().join("cache-antigo")\n}');
      expect(first.isError).toBe(true);
      expect(first.result).toContain('\n4:     std::env::temp_dir().join("cache-novo")\n');
      expect(first.result.split("\n")[0]).toBe(`oldText não encontrado em ${testFile}.`);

      const second = await edit("#[test]\nfn falha_devolve_diagnosticos() {\n    let p = outro_nome();\n    assert!(p.falhou());\n}");
      expect(second.result).toContain("\n48: fn falha_devolve_diagnosticos() {\n");
      expect(second.result).not.toContain("test_cache_dir");
      expect(await readFile(testFile, "utf8")).toBe(source);
    });

    test("sem nada parecido, manda reler em vez de sugerir um trecho qualquer", async () => {
      await writeFile(testFile, source, "utf8");
      for (const oldText of ["palavras totalmente alheias ao conteúdo", "})];"]) {
        const res = await edit(oldText);
        expect(res.isError).toBe(true);
        expect(res.result).toContain("read_file");
        expect(res.result).not.toContain("mais parecido está");
      }
    });

    test("o trecho tem tamanho limitado e diz onde continuar", async () => {
      const long = Array.from({ length: 400 }, (_, i) => `linha ${i} ${"palavra ".repeat(100)}`).join("\n");
      await writeFile(testFile, long, "utf8");
      const res = await edit(long.replace("linha 200 ", "linha trocada "));
      expect(res.isError).toBe(true);
      expect(res.result.length).toBeLessThan(7000);
      expect(res.result).toMatch(/continua: read_file com offset=\d+/);
    });
  });
});
