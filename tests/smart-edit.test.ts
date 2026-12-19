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

  test("indentação errada por igual no oldText é corrigida também no newText", async () => {
    const run = async (initial: string, oldText: string, newText: string) => {
      await writeFile(testFile, initial, "utf8");
      const res = await smartEditFile({ path: testFile, oldText, newText });
      expect(res.matchType).toBe("fuzzy_whitespace");
      return readFile(testFile, "utf8");
    };
    const python = "class A:\n    def f(self):\n        return 1\n";
    // Sem a indentação do arquivo.
    expect(await run(python, "def f(self):\n    return 2 - 1".replace("2 - 1", "1"), "def f(self):\n    x = 1\n\n    return x")).toBe(
      "class A:\n    def f(self):\n        x = 1\n\n        return x\n"
    );
    // Com um espaço a mais; a linha na margem continua na margem.
    expect(await run("19. item\n    fim do item.\n", "     fim do item.", "     fim do item.\n20. outro\n     resto.")).toBe(
      "19. item\n    fim do item.\n20. outro\n    resto.\n"
    );
    // Diferença desigual: não há como saber, fica como o modelo escreveu.
    expect(await run("- a\n  b\n", "- a\nb", "- a\nc")).toBe("- a\nc\n");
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

    test("janelas empatadas: mostra a função certa inteira, não a vizinha parecida", async () => {
      const flag = (name: string, doc: string) => [
        `/// ${doc}`,
        `fn ${name}_flag(args: &Value) -> Result<bool, String> {`,
        `    match args.get("${name}") {`,
        "        None => Ok(false),",
        "        Some(v) => v",
        "            .as_bool()",
        `            .ok_or_else(|| "Parâmetro '${name}' deve ser booleano.".to_string()),`,
        "    }",
        "}",
        "",
      ];
      const file = [...flag("single", "Valida `single`: booleano."), ...flag("json", "Valida `json` de `zig_doctor`."), "fn fim() {}", ""];
      await writeFile(testFile, file.join("\n"), "utf8");
      const res = await edit(["/// Lê o parâmetro opcional json do zig_doctor.", "/// Ausente = false.", ...flag("json", "").slice(1, 9)].join("\n"));
      expect(res.isError).toBe(true);
      for (let i = 10; i < 19; i++) expect(res.result).toContain(`\n${i + 1}: ${file[i]}`);
      expect(res.result).not.toContain("fn single_flag");
      expect(res.result).not.toContain("Outro trecho parecido");
    });

    test("sem linha igual, mostra também o segundo lugar parecido", async () => {
      const file = [
        "fn usage() {",
        '    eprintln!("Uso: anvil-zig <comando>");',
        '    eprintln!("  search <nome>        Procura declarações pub pelo nome exato");',
        '    eprintln!("  fmt <arquivo.zig>    Formata o arquivo no lugar");',
        "}",
        ...Array.from({ length: 30 }, (_, i) => `fn outra_${i}() { assert!(true); }`),
        '        Some("search") => {',
        '            eprintln!("Uso: anvil-zig search <nome>");',
        "        }",
        "",
      ];
      await writeFile(testFile, file.join("\n"), "utf8");
      const res = await edit('    eprintln!("  anvil-zig search <nome>");');
      expect(res.isError).toBe(true);
      expect(res.result).toContain(`\n37: ${file[36]}`);
      expect(res.result).toContain("\nOutro trecho parecido (linhas 1 a ");
      expect(res.result).toContain(`\n3: ${file[2]}`);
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
