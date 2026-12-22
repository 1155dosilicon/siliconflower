import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBuiltin } from "../src/tools.js";
import { searchContent, GREP_MAX_MATCHES } from "../src/grep.js";
import { loadSkills, parseSkillFrontmatter, readSkillContent, skillsDir } from "../src/skills.js";
import { extractSymbols, generateRepoMap } from "../src/services/repomap.js";
import { FileStateStore, smartEditFile, unifiedDiff } from "../src/services/smart-edit.js";
import { collectDiagnostics, diagnosticsFeedback, languagesCoveredByMcp, resetDiagnosticsState } from "../src/services/diagnostics.js";
import { languageForFile, LspManager } from "../src/services/lsp.js";
import { createStyler, extractDiffFromToolResult, formatUnifiedDiff } from "../src/cli/ansi.js";
import { buildSystemPrompt } from "../src/modes.js";
import type { McpManager } from "../src/mcp.js";
import type { McpTool } from "../src/types.js";

const dirs: string[] = [];
async function tempDir(prefix = "sf-fase4-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function makeGrepTree(): Promise<string> {
  const dir = await tempDir("sf-grep4-");
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "ignored_dir"), { recursive: true });
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await writeFile(join(dir, ".gitignore"), "ignored.txt\nignored_dir/\n*.log\n");
  await writeFile(join(dir, "src", "a.ts"), "const Foo = 1;\n// needle here\nconst needle = Foo;\nconst tail = 2;\n");
  await writeFile(join(dir, "src", "b.ts"), "needle B\n");
  await writeFile(join(dir, "ignored.txt"), "needle ignored\n");
  await writeFile(join(dir, "ignored_dir", "x.ts"), "needle ignored dir\n");
  await writeFile(join(dir, "node_modules", "lib.js"), "needle node_modules\n");
  await writeFile(join(dir, "src", "app.log"), "needle log\n");
  await writeFile(join(dir, "src", ".hidden"), "needle hidden file\n");
  return dir;
}

describe("Fase 4: grep_content com ripgrep, .gitignore e opções", () => {
  test("respeita .gitignore nos dois motores (rg e fallback JS)", async () => {
    const dir = await makeGrepTree();
    for (const useRipgrep of [true, false]) {
      const matches = await searchContent({ basePath: dir, pattern: "needle", useRipgrep });
      const files = matches.map((m) => m.file.replace(dir, "").replaceAll("\\", "/")).sort();
      expect(files).toEqual(["/src/a.ts", "/src/a.ts", "/src/b.ts"]);
      expect(files.some((f) => f.includes("ignored") || f.includes("node_modules") || f.includes(".log") || f.includes(".hidden"))).toBe(false);
    }
  });

  test("caseSensitive diferencia maiúsculas nos dois motores", async () => {
    const dir = await makeGrepTree();
    for (const useRipgrep of [true, false]) {
      const sensitive = await searchContent({ basePath: dir, pattern: "NEEDLE", caseSensitive: true, useRipgrep });
      expect(sensitive.length).toBe(0);
      const insensitive = await searchContent({ basePath: dir, pattern: "NEEDLE", caseSensitive: false, useRipgrep });
      expect(insensitive.length).toBe(3);
    }
  });

  test("contextLines traz linhas antes e depois nos dois motores", async () => {
    const dir = await makeGrepTree();
    for (const useRipgrep of [true, false]) {
      const matches = await searchContent({ basePath: dir, pattern: "needle here", contextLines: 1, useRipgrep });
      expect(matches.length).toBe(1);
      expect(matches[0]!.line).toBe(2);
      expect(matches[0]!.before?.[0]).toMatchObject({ line: 1, content: "const Foo = 1;" });
      expect(matches[0]!.after?.[0]).toMatchObject({ line: 3, content: "const needle = Foo;" });
    }
    const res = await runBuiltin("grep_content", { path: dir, pattern: "needle here", contextLines: 1 });
    expect(res.isError).toBe(false);
    expect(res.result).toContain(":2: // needle here");
    expect(res.result).toContain("-1- const Foo = 1;");
    expect(res.result).toContain("-3- const needle = Foo;");
  });

  test("filesOnly devolve só os caminhos nos dois motores e pela ferramenta", async () => {
    const dir = await makeGrepTree();
    for (const useRipgrep of [true, false]) {
      const matches = await searchContent({ basePath: dir, pattern: "needle", filesOnly: true, useRipgrep });
      expect(matches.map((m) => m.file.replace(dir, "").replaceAll("\\", "/")).sort()).toEqual(["/src/a.ts", "/src/b.ts"]);
      expect(matches.every((m) => m.line === 0 && m.content === "")).toBe(true);
    }
    const res = await runBuiltin("grep_content", { path: dir, pattern: "needle", filesOnly: true });
    expect(res.isError).toBe(false);
    const lines = res.result.trim().split("\n").sort();
    expect(lines.length).toBe(2);
    expect(lines.every((line) => line.endsWith(".ts"))).toBe(true);
    expect(res.result).not.toContain("const");
  });

  test("limite de ocorrências vale nos dois motores (com e sem ripgrep)", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "many.txt"), "agulha\n".repeat(GREP_MAX_MATCHES + 5));
    for (const useRipgrep of [true, false]) {
      const matches = await searchContent({ basePath: dir, pattern: "agulha", useRipgrep });
      expect(matches.length).toBe(GREP_MAX_MATCHES);
    }
  });
});

describe("Fase 4: skills modernas com frontmatter e escopo de projeto", () => {
  test("parseSkillFrontmatter lê name/description e separa o corpo", () => {
    const parsed = parseSkillFrontmatter(`---\nname: "minha-skill"\ndescription: Fazer algo útil\n---\n# Título\n\nCorpo aqui.\n`);
    expect(parsed.meta.name).toBe("minha-skill");
    expect(parsed.meta.description).toBe("Fazer algo útil");
    expect(parsed.body.startsWith("# Título")).toBe(true);
    expect(parsed.body).not.toContain("---");
    const without = parseSkillFrontmatter("# Só corpo\n");
    expect(without.meta).toEqual({});
    expect(without.body).toBe("# Só corpo\n");
  });

  test("carrega ~/.siliconflower/skills/<nome>/SKILL.md e <projeto>/.agents/skills/<nome>/SKILL.md", async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const userDir = join(skillsDir(), `skill-moderna-${suffix}`);
    const project = await tempDir("sf-skillproj-");
    const projectSkillDir = join(project, ".agents", "skills", "projeto-skill");
    const legacyPath = join(skillsDir(), `legado-${suffix}.md`);
    try {
      await mkdir(userDir, { recursive: true });
      await writeFile(
        join(userDir, "SKILL.md"),
        `---\nname: skill-moderna-${suffix}\ndescription: Skill do usuário\n---\n# Moderna\n\nPassos.\n`
      );
      await writeFile(legacyPath, "# Legado\n\nConteúdo legado.\n");
      await mkdir(projectSkillDir, { recursive: true });
      await writeFile(
        join(projectSkillDir, "SKILL.md"),
        `---\nname: projeto-skill\ndescription: Descrição do projeto\n---\n# Projeto Skill\n\nDetalhes do projeto.\n`
      );

      const skills = await loadSkills(project);
      const modern = skills.find((s) => s.name === `skill-moderna-${suffix}`);
      expect(modern).toBeDefined();
      expect(modern!.description).toBe("Skill do usuário");
      expect(modern!.scope).toBe("user");
      expect(modern!.content).toContain("Passos.");
      expect(modern!.content).not.toContain("description:");

      const legacy = skills.find((s) => s.name === `legado-${suffix}`);
      expect(legacy).toBeDefined();
      expect(legacy!.content).toContain("Conteúdo legado.");

      const projectSkill = skills.find((s) => s.name === "projeto-skill");
      expect(projectSkill).toMatchObject({ description: "Descrição do projeto", scope: "project" });
      expect(projectSkill!.title).toBe("Projeto Skill");
      expect(await readSkillContent("projeto-skill", project)).toContain("Detalhes do projeto.");
      expect(await readSkillContent(legacyPath.replace(/\.md$/, ""), project)).toContain("Conteúdo legado.");

      const prompt = buildSystemPrompt("programação", undefined, [projectSkill!], undefined, undefined, undefined, project);
      expect(prompt).toContain("- projeto-skill: Descrição do projeto");
    } finally {
      await rm(userDir, { recursive: true, force: true });
      await rm(legacyPath, { force: true });
    }
  });

  test("skill de projeto sobrescreve a do usuário com o mesmo nome", async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const name = `conflito-${suffix}`;
    const userDir = join(skillsDir(), name);
    const project = await tempDir("sf-skillover-");
    const projectSkillDir = join(project, ".agents", "skills", name);
    try {
      await mkdir(userDir, { recursive: true });
      await writeFile(join(userDir, "SKILL.md"), `---\nname: ${name}\ndescription: usuário\n---\nCorpo do usuário\n`);
      await mkdir(projectSkillDir, { recursive: true });
      await writeFile(
        join(projectSkillDir, "SKILL.md"),
        `---\nname: ${name}\ndescription: projeto\n---\nCorpo do projeto\n`
      );
      const skills = await loadSkills(project);
      const found = skills.find((s) => s.name === name);
      expect(found?.description).toBe("projeto");
      expect(found?.scope).toBe("project");
      expect(found?.content).toContain("Corpo do projeto");
    } finally {
      await rm(userDir, { recursive: true, force: true });
    }
  });
});

describe("Fase 4: edição segura, stale check e mini-diff unificado", () => {
  test("unifiedDiff produz cabeçalho e hunks compactos", () => {
    const diff = unifiedDiff("um\ndois\ntres\n", "um\nDOIS\ntres\n", "arquivo.ts");
    expect(diff).toContain("--- arquivo.ts");
    expect(diff).toContain("+++ arquivo.ts");
    expect(diff).toContain("@@");
    expect(diff).toContain("-dois");
    expect(diff).toContain("+DOIS");
    expect(unifiedDiff("igual\n", "igual\n", "x")).toBe("");
  });

  test("edit_file e apply_patch devolvem o diff unificado", async () => {
    const dir = await tempDir();
    const file = join(dir, "codigo.ts");
    await writeFile(file, "const a = 1;\nconst b = 2;\n");
    const edit = await runBuiltin("edit_file", { path: file, oldText: "const b = 2;", newText: "const b = 3;" });
    expect(edit.isError).toBe(false);
    expect(edit.result).toContain("Diff:\n--- ");
    expect(edit.result).toContain("-const b = 2;");
    expect(edit.result).toContain("+const b = 3;");

    const patch = await runBuiltin("apply_patch", {
      path: file,
      changes: [{ oldText: "const a = 1;", newText: "const a = 10;" }],
    });
    expect(patch.isError).toBe(false);
    expect(patch.result).toContain("Diff:\n--- ");
    expect(patch.result).toContain("-const a = 1;");
    expect(patch.result).toContain("+const a = 10;");
  });

  test("stale-file check recusa edição após mudança externa até reler", async () => {
    const dir = await tempDir();
    const file = join(dir, "stale.ts");
    await writeFile(file, "const valor = 1;\n");

    const read = await runBuiltin("read_file", { path: file });
    expect(read.isError).toBe(false);

    // Same byte length on purpose: only the hash/mtime tell it changed.
    await writeFile(file, "const valor = 2;\n");
    const blocked = await runBuiltin("edit_file", { path: file, oldText: "const valor = 2;", newText: "const valor = 3;" });
    expect(blocked.isError).toBe(true);
    expect(blocked.result).toContain("modificado externamente");
    expect(await readFile(file, "utf8")).toBe("const valor = 2;\n");

    const patchBlocked = await runBuiltin("apply_patch", {
      path: file,
      changes: [{ oldText: "const valor = 2;", newText: "const valor = 3;" }],
    });
    expect(patchBlocked.isError).toBe(true);
    expect(patchBlocked.result).toContain("modificado externamente");

    const writeBlocked = await runBuiltin("write_file", { path: file, content: "const valor = 9;\n" });
    expect(writeBlocked.isError).toBe(true);
    expect(writeBlocked.result).toContain("modificado externamente");

    await runBuiltin("read_file", { path: file });
    const allowed = await runBuiltin("edit_file", { path: file, oldText: "const valor = 2;", newText: "const valor = 3;" });
    expect(allowed.isError).toBe(false);
    expect(await readFile(file, "utf8")).toBe("const valor = 3;\n");

    // A second edit right after a successful one does not need another read.
    const second = await runBuiltin("edit_file", { path: file, oldText: "const valor = 3;", newText: "const valor = 4;" });
    expect(second.isError).toBe(false);
  });

  test("FileStateStore classifica alteração por hash/mtime e smartEditFile aceita o store", async () => {
    const dir = await tempDir();
    const file = join(dir, "store.txt");
    await writeFile(file, "abc\n");
    const store = new FileStateStore();
    await store.remember(file);
    expect((await store.check(file)).stale).toBe(false);
    await writeFile(file, "abd\n");
    const stale = await store.check(file);
    expect(stale.stale).toBe(true);
    expect(stale.detail).toBe("conteúdo mudou");
    await store.remember(file);
    const edit = await smartEditFile({ path: file, oldText: "abd", newText: "abe", fileStates: store });
    expect(edit.isError).toBe(false);
    expect(edit.diff).toContain("+abe");
  });

  test("CLI extrai e colore o diff sem imprimir os diagnósticos", () => {
    const result = "Editado: /tmp/x.ts\n\nDiff:\n--- /tmp/x.ts\n+++ /tmp/x.ts\n@@ -1,1 +1,1 @@\n-velho\n+novo\n\n--- Diagnósticos pós-edição (LSP nativo) ---\nNovos erros (1):\n/tmp/x.ts:1:1: erro: x";
    const diff = extractDiffFromToolResult(result);
    expect(diff).toContain("+novo");
    expect(diff).not.toContain("Diagnósticos");
    const colored = formatUnifiedDiff(diff!, createStyler(true));
    expect(colored).toContain("\x1b[31m");
    expect(colored).toContain("\x1b[32m");
    expect(extractDiffFromToolResult("sem diff")).toBeUndefined();
  });
});

describe("Fase 4: C/C++ no repomap", () => {
  test("extractSymbols reconhece classes, structs, enums, typedefs e funções C/C++", () => {
    const code = `
#include <iostream>
namespace app {
class Engine {
public:
  int run(int value) const;
};
struct Config { int port; };
enum class Mode { Fast, Slow };
typedef unsigned long ulong_t;

int Engine::run(int value) const {
  if (value > 0) {
    return value;
  }
  return 0;
}
}
`;
    const symbols = extractSymbols(code, "engine.cpp");
    const names = symbols.map((s) => s.name);
    expect(names).toContain("Engine");
    expect(names).toContain("Config");
    expect(names).toContain("Mode");
    expect(names).toContain("ulong_t");
    expect(names).toContain("Engine::run");
    expect(names).not.toContain("if");
    expect(names).not.toContain("return");
    expect(symbols.find((s) => s.name === "Engine")?.kind).toBe("class");
    expect(symbols.find((s) => s.name === "Mode")?.kind).toBe("enum");
    expect(symbols.find((s) => s.name === "Engine::run")?.kind).toBe("function");
  });

  test("generateRepoMap inclui .c/.h/.cpp/.hpp", async () => {
    const dir = await tempDir("sf-repocpp-");
    await writeFile(join(dir, "main.c"), "int main(void) { return 0; }\n");
    await writeFile(join(dir, "device.hpp"), "class Device { public: void start(); };\n");
    const map = await generateRepoMap(dir);
    expect(map.mapText).toContain("main.c");
    expect(map.mapText).toContain("main(");
    expect(map.mapText).toContain("device.hpp");
    expect(map.mapText).toContain("Device");
  });
});

describe("Fase 4: LSP nativo e diagnósticos pós-edição", () => {
  async function writeFakeLsp(dir: string): Promise<string> {
    const script = join(dir, "fake-lsp.cjs");
    await writeFile(
      script,
      `let buf = Buffer.alloc(0);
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
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "textDocument/didOpen" || msg.method === "textDocument/didChange" || msg.method === "textDocument/didSave") {
    const doc = msg.params.textDocument;
    let text = last.get(doc.uri);
    if (msg.method === "textDocument/didOpen") text = msg.params.textDocument.text;
    else if (msg.method === "textDocument/didChange") text = msg.params.contentChanges[0].text;
    else if (typeof msg.params.text === "string") text = msg.params.text;
    if (typeof text === "string") last.set(doc.uri, text);
    if (process.argv[2] === "silent") return;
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
`
    );
    return script;
  }

  test("languageForFile mapeia as linguagens suportadas", () => {
    expect(languageForFile("a.ts")).toMatchObject({ language: "typescript", id: "typescript" });
    expect(languageForFile("a.tsx")).toMatchObject({ language: "typescript", id: "typescriptreact" });
    expect(languageForFile("a.rs")).toMatchObject({ language: "rust" });
    expect(languageForFile("a.cpp")).toMatchObject({ language: "c", id: "cpp" });
    expect(languageForFile("a.h")).toMatchObject({ language: "c", id: "c" });
    expect(languageForFile("a.py")).toMatchObject({ language: "python" });
    expect(languageForFile("a.go")).toMatchObject({ language: "go" });
    expect(languageForFile("a.txt")).toBeNull();
  });

  test("cliente nativo faz didOpen/didChange/didSave e devolve diagnósticos", async () => {
    const dir = await tempDir("sf-lsp-");
    const fake = await writeFakeLsp(dir);
    const file = join(dir, "index.ts");
    await writeFile(file, "const BROKEN = 1;\n");
    const manager = new LspManager(dir, {
      servers: { typescript: [{ command: process.execPath, args: [fake] }] },
    });
    try {
      const first = await manager.getDiagnostics(file, { timeoutMs: 2000 });
      expect(first).not.toBeNull();
      expect(first!.language).toBe("typescript");
      expect(first!.incomplete).toBe(false);
      expect(first!.diagnostics[0]).toMatchObject({
        line: 1,
        column: 1,
        severity: "error",
        message: "erro de teste",
        source: "fake",
        code: "E001",
      });

      await writeFile(file, "const ok = 1;\n");
      const second = await manager.getDiagnostics(file, { timeoutMs: 2000 });
      expect(second).not.toBeNull();
      expect(second!.diagnostics).toEqual([]);
      expect(second!.incomplete).toBe(false);

      const disabled = await manager.getDiagnostics(file, { disabledLanguages: ["typescript"] });
      expect(disabled).toBeNull();
    } finally {
      await manager.close();
    }
  });

  test("servidor ausente ou silencioso não quebra e marca incomplete no timeout", async () => {
    const dir = await tempDir("sf-lsp2-");
    const missing = new LspManager(dir, {
      servers: { typescript: [{ command: "__siliconflower_missing_lsp__", args: [] }] },
    });
    const file = join(dir, "a.ts");
    await writeFile(file, "const x = 1;\n");
    expect(await missing.getDiagnostics(file)).toBeNull();
    await missing.close();

    const fake = await writeFakeLsp(dir);
    const silent = new LspManager(dir, {
      servers: { typescript: [{ command: process.execPath, args: [fake, "silent"] }] },
      initTimeoutMs: 2000,
    });
    try {
      const res = await silent.getDiagnostics(file, { timeoutMs: 300 });
      expect(res).not.toBeNull();
      expect(res!.incomplete).toBe(true);
      expect(res!.diagnostics).toEqual([]);
    } finally {
      await silent.close();
    }
  });

  test("cobertura por MCP desativa o LSP nativo e evita servidor duplicado", async () => {
    const mcpTool: McpTool = {
      server: "anvil-unix",
      name: "mcp_anvil_unix_lsp_diagnostics_abc",
      originalName: "lsp_diagnostics",
      description: "1-based LSP diagnostics for a Rust/C/C++ file. Call again if complete false.",
      inputSchema: { type: "object" },
    };
    const calls: string[] = [];
    const fakeMcp = {
      allTools: () => [mcpTool],
      serverInstructions: () => [],
      resolveTool: (name: string) => (name === "lsp_diagnostics" ? mcpTool : undefined),
      callTool: async () => {
        calls.push("mcp");
        return {
          result: JSON.stringify({
            ok: true,
            complete: true,
            diagnostics: [{ line: 1, col: 1, severity: "error", message: "erro de compilação", source: "rustc", code: "E0308" }],
          }),
          isError: false,
        };
      },
    } as unknown as McpManager;
    expect([...languagesCoveredByMcp(fakeMcp)].sort()).toEqual(["c", "rust"]);
    expect(languagesCoveredByMcp(fakeMcp).has("typescript")).toBe(false);

    let nativeCalls = 0;
    const fakeLsp = {
      getDiagnostics: async () => {
        nativeCalls++;
        return {
          language: "typescript" as const,
          diagnostics: [{ line: 2, column: 1, severity: "error" as const, message: "erro TS" }],
          incomplete: false,
        };
      },
    } as unknown as LspManager;

    const dir = await tempDir("sf-diag-");
    const rs = join(dir, "main.rs");
    await writeFile(rs, "fn main() {}\n");
    const rsSnap = await collectDiagnostics(rs, { mcp: fakeMcp, lsp: fakeLsp });
    expect(rsSnap?.source).toBe("mcp");
    expect(rsSnap?.diagnostics[0]?.message).toBe("erro de compilação");
    expect(nativeCalls).toBe(0);

    const ts = join(dir, "app.ts");
    await writeFile(ts, "const x = 1;\n");
    const tsSnap = await collectDiagnostics(ts, { mcp: fakeMcp, lsp: fakeLsp });
    expect(tsSnap?.source).toBe("lsp");
    expect(tsSnap?.diagnostics[0]?.message).toBe("erro TS");
    expect(nativeCalls).toBe(1);
  });

  test("edit_file anexa só os erros novos do lsp_diagnostics MCP", async () => {
    resetDiagnosticsState();
    const dir = await tempDir("sf-diag2-");
    const file = join(dir, "lib.rs");
    await writeFile(file, "fn old() {}\n");
    const tool: McpTool = {
      server: "anvil-unix",
      name: "mcp_anvil_unix_lsp_diagnostics_abc",
      originalName: "lsp_diagnostics",
      description: "LSP diagnostics for Rust/C/C++",
      inputSchema: { type: "object" },
    };
    let call = 0;
    const fakeMcp = {
      allTools: () => [tool],
      serverInstructions: () => [],
      callTool: async () => {
        call++;
        const diagnostics =
          call === 1
            ? [{ line: 1, col: 1, severity: "error", message: "erro A" }]
            : call === 2
              ? [{ line: 1, col: 1, severity: "error", message: "erro A" }]
              : [
                  { line: 1, col: 1, severity: "error", message: "erro A" },
                  { line: 2, col: 1, severity: "error", message: "erro B" },
                ];
        return { result: JSON.stringify({ ok: true, complete: true, diagnostics }), isError: false };
      },
    } as unknown as McpManager;

    const first = await runBuiltin("edit_file", { path: file, oldText: "fn old()", newText: "fn novo()" }, { mcp: fakeMcp });
    expect(first.isError).toBe(false);
    expect(first.result).toContain("Diagnósticos pós-edição (lsp_diagnostics (anvil-unix))");
    expect(first.result).toContain("erro A");

    const second = await runBuiltin("edit_file", { path: file, oldText: "fn novo()", newText: "fn outro()" }, { mcp: fakeMcp });
    expect(second.isError).toBe(false);
    expect(second.result).not.toContain("Diagnósticos pós-edição");
    expect(second.result).not.toContain("erro A");

    const third = await runBuiltin("edit_file", { path: file, oldText: "fn outro()", newText: "fn final()" }, { mcp: fakeMcp });
    expect(third.isError).toBe(false);
    expect(third.result).toContain("erro B");
    expect(third.result).not.toContain("erro A");

    // A slow MCP server does not hold the edit answer past the timeout.
    const neverMcp = {
      allTools: () => [tool],
      serverInstructions: () => [],
      callTool: () => new Promise(() => {}),
    } as unknown as McpManager;
    const started = Date.now();
    const feedback = await diagnosticsFeedback(file, { mcp: neverMcp, timeoutMs: 500 });
    expect(feedback).toBe("");
    expect(Date.now() - started).toBeLessThan(2500);
  });
});
