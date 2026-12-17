import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { globToRegex, search } from "../src/glob-util.js";
import { hasNestedRepetition, searchContent } from "../src/grep.js";
import { evaluateToolPermission, validatePermissionRule } from "../src/tool-policy.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("Fase 10 — M02: regra path com glob inválido não quebra as tools", () => {
  test("validatePermissionRule recusa glob de caminho que não compila", () => {
    const error = validatePermissionRule("path:[z-a]");
    expect(error).toBeTruthy();
    expect(error).toContain("inválido");
    expect(validatePermissionRule("path:src/**")).toBeUndefined();
    expect(validatePermissionRule("path:=src/a.txt")).toBeUndefined();
  });

  test("matchesPath ignora a regra inválida em vez de lançar e deixa as outras valerem", () => {
    const cwd = "/tmp";
    const invalidAllow = { allow: ["path:[z-a]"] };
    expect(() =>
      evaluateToolPermission(invalidAllow, { toolName: "read_file", args: { path: "x" }, cwd })
    ).not.toThrow();
    expect(
      evaluateToolPermission(invalidAllow, { toolName: "read_file", args: { path: "x" }, cwd })
    ).toMatchObject({ decision: "allow", defaulted: true });
    // pathArguments also covers source/destination.
    expect(
      evaluateToolPermission(invalidAllow, {
        toolName: "move_path",
        args: { source: "a", destination: "b" },
        cwd,
      })
    ).toMatchObject({ decision: "allow", defaulted: true });
    // The broken rule is inert; a later valid deny rule still applies.
    expect(
      evaluateToolPermission(
        { deny: ["path:[z-a]", "path:secret/**"] },
        { toolName: "read_file", args: { path: "secret/token.txt" }, cwd }
      )
    ).toMatchObject({ decision: "deny", rule: "path:secret/**", defaulted: false });
  });
});

describe("Fase 10 — M03: prefixos em maiúsculas valem como os minúsculos", () => {
  const cwd = "/tmp";
  const readReq = { toolName: "read_file", args: { path: "src/a.ts" }, cwd };

  test("a validação continua aceitando TODOS os prefixos em maiúsculas", () => {
    expect(validatePermissionRule("TOOL:read_file")).toBeUndefined();
    expect(validatePermissionRule("COMMAND:git push*")).toBeUndefined();
    expect(validatePermissionRule("SHELL:ls*")).toBeUndefined();
    expect(validatePermissionRule("PATH:src/**")).toBeUndefined();
    expect(validatePermissionRule("MCP:anvil/lsp_*")).toBeUndefined();
  });

  test("ruleMatches normaliza TOOL:, COMMAND:, SHELL:, PATH: e MCP:", () => {
    expect(evaluateToolPermission({ allow: ["TOOL:read_file"] }, readReq)).toMatchObject({
      decision: "allow",
      rule: "TOOL:read_file",
      defaulted: false,
    });
    expect(evaluateToolPermission({ deny: ["TOOL:read_file"] }, readReq)).toMatchObject({
      decision: "deny",
      rule: "TOOL:read_file",
      defaulted: false,
    });
    expect(
      evaluateToolPermission(
        { allow: ["COMMAND:git push*"] },
        { toolName: "execute_command", args: { command: "git push origin main" }, cwd }
      )
    ).toMatchObject({ decision: "allow", rule: "COMMAND:git push*", defaulted: false });
    expect(
      evaluateToolPermission(
        { allow: ["SHELL:ls*"] },
        { toolName: "execute_command", args: { command: "ls -la" }, cwd }
      )
    ).toMatchObject({ decision: "allow", rule: "SHELL:ls*", defaulted: false });
    expect(evaluateToolPermission({ deny: ["PATH:src/**"] }, readReq)).toMatchObject({
      decision: "deny",
      rule: "PATH:src/**",
      defaulted: false,
    });
    expect(
      evaluateToolPermission(
        { allow: ["MCP:anvil/lsp_*"] },
        {
          toolName: "mcp_anvil_lsp_hover_12345678",
          args: {},
          cwd,
          mcpTool: { server: "anvil", name: "lsp_hover", originalName: "lsp_hover" },
        }
      )
    ).toMatchObject({ decision: "allow", rule: "MCP:anvil/lsp_*", defaulted: false });
  });

  test("prefixos mistos e minúsculos continuam funcionando", () => {
    expect(evaluateToolPermission({ allow: ["Tool:read_file"] }, readReq)).toMatchObject({
      decision: "allow",
      defaulted: false,
    });
    expect(
      evaluateToolPermission(
        { allow: ["command:git push*"] },
        { toolName: "execute_command", args: { command: "git push" }, cwd }
      )
    ).toMatchObject({ decision: "allow", defaulted: false });
  });
});

describe("Fase 10 — M04: guarda de ReDoS cobre grupos aninhados e alternância ambígua", () => {
  test("hasNestedRepetition pega grupos aninhados e alternativas ambíguas", () => {
    for (const pattern of [
      "(a+)+$",
      "((a+))+$",
      "(?:a+)+$",
      "(\\w*)*x",
      "((a)*)+",
      "([a-z]+)+",
      "(a{0,3}){2,}",
      "(a|aa)+$",
      "(a|a)+$",
      "(a|ab)+$",
      "(?:a|aa)+",
      "((a|aa))+$",
      "((a|a))+$",
    ]) {
      expect(hasNestedRepetition(pattern)).toBe(true);
    }
  });

  test("hasNestedRepetition não acusa padrões seguros nem parênteses escapados", () => {
    for (const pattern of [
      "(ab|cd)+",
      "(foo|bar|baz)+$",
      "(a|b)+",
      "(a|bb)+",
      "\\(a+\\)+",
      "(a{2})+",
      "a+",
      "(?=a+)b",
    ]) {
      expect(hasNestedRepetition(pattern)).toBe(false);
    }
  });

  test("fallback JS recusa padrões perigosos antes de testar linhas", async () => {
    const dir = tempDir("sf-fase10-grep-");
    try {
      writeFileSync(join(dir, "a.txt"), "a".repeat(40) + "b\n");
      for (const pattern of ["((a+))+$", "(a|aa)+$", "(a|a)+$"]) {
        let error = "";
        const started = Date.now();
        try {
          await searchContent({ basePath: dir, pattern, useRipgrep: false });
        } catch (e) {
          error = String(e);
        }
        expect(error).toContain("repetição aninhada");
        expect(error).toContain("alternância ambígua");
        expect(Date.now() - started).toBeLessThan(1000);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Fase 10 — M05: negação [!...] no glob compartilhado", () => {
  test("globToRegex converte [!...] em classe negada", () => {
    expect(globToRegex("[!a]*").test("b.txt")).toBe(true);
    expect(globToRegex("[!a]*").test("a.txt")).toBe(false);
    expect(globToRegex("[!a-c]*").test("d.txt")).toBe(true);
    expect(globToRegex("[!a-c]*").test("b.txt")).toBe(false);
    // The negated class composes with the rest of the glob, and [^...] still works.
    expect(globToRegex("src/[!t]*.ts").test("src/util.ts")).toBe(true);
    expect(globToRegex("src/[!t]*.ts").test("src/test.ts")).toBe(false);
    expect(globToRegex("[^a]*").test("b.txt")).toBe(true);
    expect(globToRegex("[^a]*").test("a.txt")).toBe(false);
  });

  test("classes com ] literal, escape e intervalos continuam válidas", () => {
    expect(globToRegex("[]a]*").test("]")).toBe(true);
    expect(globToRegex("[]a]*").test("a")).toBe(true);
    expect(globToRegex("[]a]*").test("b")).toBe(false);
    expect(globToRegex("[!]]*").test("a")).toBe(true);
    expect(globToRegex("[!]]*").test("]")).toBe(false);
    expect(globToRegex("[a-c]*").test("b")).toBe(true);
    expect(globToRegex("[a-c]*").test("d")).toBe(false);
    expect(globToRegex("a{b").test("a{b")).toBe(true);
    expect(globToRegex("**/*.{ts,tsx}").test("src/a.tsx")).toBe(true);
  });

  test("search_files/search respeita [!...]", async () => {
    const dir = tempDir("sf-fase10-glob-");
    try {
      writeFileSync(join(dir, "a.txt"), "");
      writeFileSync(join(dir, "b.txt"), "");
      const found = await search(dir, "[!a]*");
      expect(found.map((p) => basename(p)).sort()).toEqual(["b.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("grep_content no fallback JS aplica [!...] no includePattern", async () => {
    const dir = tempDir("sf-fase10-grep-include-");
    try {
      writeFileSync(join(dir, "a.ts"), "needle\n");
      writeFileSync(join(dir, "b.ts"), "needle\n");
      const matches = await searchContent({
        basePath: dir,
        pattern: "needle",
        includePattern: "[!a]*",
        useRipgrep: false,
      });
      expect(matches.map((m) => basename(m.file))).toEqual(["b.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("regra path: com [!...] nega o caminho", () => {
    const cwd = "/tmp";
    expect(
      evaluateToolPermission(
        { deny: ["path:[!a]*"] },
        { toolName: "read_file", args: { path: "b.txt" }, cwd }
      )
    ).toMatchObject({ decision: "deny", rule: "path:[!a]*", defaulted: false });
    expect(
      evaluateToolPermission(
        { deny: ["path:[!a]*"] },
        { toolName: "read_file", args: { path: "a.txt" }, cwd }
      )
    ).toMatchObject({ decision: "allow", defaulted: true });
  });
});
