import { afterAll, describe, expect, test } from "vitest";
import { EventEmitter } from "node:events";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo, Server } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { pinnedDispatcher } from "../src/network.js";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { readPrompt, sanitizePastedText } from "../src/cli/prompt.js";
import { createStyler } from "../src/cli/ansi.js";
import { SessionContext } from "../src/session-context.js";
import { runBuiltin } from "../src/tools.js";
import {
  DiagnosticsStore,
  diagnosticsFeedback,
  resetDiagnosticsState,
} from "../src/services/diagnostics.js";
import { generateRepoMap } from "../src/services/repomap.js";
import { isPrivateAddress, parseDuckDuckGoHtml, webFetch } from "../src/services/web.js";
import type { McpManager } from "../src/mcp.js";
import type { McpTool } from "../src/types.js";

const dirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

function mockFetch(
  handler: (url: string, init: { headers?: unknown }) => Response | Promise<Response>
) {
  const original = globalThis.fetch;
  const calls: { url: string; address?: string }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit & { dispatcher?: { address?: string } }) => {
    const url = String(input);
    calls.push({ url, address: init?.dispatcher?.address });
    return handler(url, init ?? {});
  }) as unknown as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

// ---------------------------------------------------------------------------
// M06 — repo_map com focusPath symlink não pode ler fora do workspace
// ---------------------------------------------------------------------------
describe("M06 — repo_map e symlinks", () => {
  test("rejeita focusPath que é symlink para fora do workspace e não lê os arquivos de destino", async () => {
    const base = await tempDir("sf-m06-");
    const repo = join(base, "repo");
    const outside = join(base, "outside");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(repo, "src", "inside.ts"), "export function insideFn(): number { return 1; }\n");
    await writeFile(join(outside, "leak.c"), "int hidden_secret_fn(void) { return 42; }\n");
    await symlink(outside, join(repo, "link"), "dir");
    // A file symlink inside the repository pointing outside must also be ignored.
    await symlink(join(outside, "leak.c"), join(repo, "src", "leak.c"));

    const escaped = await generateRepoMap(repo, { focusPath: "link" });
    expect(escaped.fileCount).toBe(0);
    expect(escaped.symbolCount).toBe(0);
    expect(escaped.mapText).toContain("fora do repositório");
    expect(escaped.mapText).not.toContain("hidden_secret_fn");

    const whole = await generateRepoMap(repo);
    expect(whole.mapText).toContain("insideFn");
    expect(whole.mapText).not.toContain("hidden_secret_fn");

    const inSubdir = await generateRepoMap(repo, { focusPath: "src" });
    expect(inSubdir.mapText).toContain("insideFn");
    expect(inSubdir.mapText).not.toContain("hidden_secret_fn");
  });

  test("mantém focusPath em symlink que aponta para dentro do workspace", async () => {
    const base = await tempDir("sf-m06-ok-");
    const repo = join(base, "repo");
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src", "inside.ts"), "export function insideFn(): number { return 1; }\n");
    await symlink(join(repo, "src"), join(repo, "alias"), "dir");

    const map = await generateRepoMap(repo, { focusPath: "alias" });
    expect(map.fileCount).toBe(1);
    expect(map.mapText).toContain("insideFn");
  });
});

// ---------------------------------------------------------------------------
// M16 — bracketed paste não pode inserir ESC/controles crus
// ---------------------------------------------------------------------------
describe("M16 — bracketed paste na CLI", () => {
  test("sanitizePastedText remove controles C0/C1 preservando quebras de linha", () => {
    expect(sanitizePastedText("ola\u001b]52;c;Y2xpcGJvYXJk\u0007mundo")).toBe("ola]52;c;Y2xpcGJvYXJkmundo");
    expect(sanitizePastedText("a\r\nb\rc\td\u009b31m\u0000")).toBe("a\nb\nc  d31m");
    expect(sanitizePastedText("linha1\nlinha2")).toBe("linha1\nlinha2");
  });

  test("pasted text com OSC 52 não chega ao terminal nem ao texto submetido", async () => {
    const input = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {},
    }) as unknown as NodeJS.ReadStream;
    let rendered = "";
    const output = Object.assign(new EventEmitter(), {
      isTTY: true,
      columns: 100,
      write: (chunk: string) => {
        rendered += chunk;
        return true;
      },
    }) as unknown as NodeJS.WriteStream;

    const promise = readPrompt({
      input,
      output,
      styler: createStyler(false),
      history: [],
      getStatusBar: () => "status",
      onCycleMode: () => {},
      onCycleReasoning: () => {},
    });

    // Paste arrives in two chunks: start+part1, then part2+end+Enter.
    input.emit("data", Buffer.from("\x1b[200~ola\u001b]52;c;Y2xpcGJvYXJk\u0007mun", "utf8"));
    input.emit("data", Buffer.from("do\r\nlinha2\x1b[201~\r", "utf8"));

    const ev = await promise;
    expect(ev).toEqual({ type: "submit", text: "ola]52;c;Y2xpcGJvYXJkmundo\nlinha2" });
    const text = ev.type === "submit" ? ev.text : "";
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(rendered).not.toContain("\x1b]52");
  });
});

// ---------------------------------------------------------------------------
// M17 — SSRF em IPv6 6to4/Teredo e DNS rebinding
// ---------------------------------------------------------------------------
describe("M17 — SSRF e DNS rebinding", () => {
  test("isPrivateAddress decodifica IPv4 embutido em 6to4 e Teredo", () => {
    // 6to4 (2002:AABB:CCDD::/48) carrega o IPv4 nos 32 bits seguintes ao prefixo.
    expect(isPrivateAddress("2002:7f00:1::")).toBe(true); // 127.0.0.1
    expect(isPrivateAddress("2002:0a00:1::")).toBe(true); // 10.0.0.1
    expect(isPrivateAddress("2002:c0a8:101::")).toBe(true); // 192.168.1.1
    expect(isPrivateAddress("2002:0808:0808::")).toBe(false); // 8.8.8.8
    expect(isPrivateAddress(new URL("http://[2002:7f00:1::]/").hostname)).toBe(true);

    // Teredo (2001:0000::/32): servidor em claro e cliente XOR 0xffffffff nos últimos 32 bits.
    expect(isPrivateAddress("2001:0:4136:e378:8000:63bf:3fff:fdd2")).toBe(true); // cliente 192.0.2.45
    expect(isPrivateAddress("2001:0:4136:e378:8000:63bf:f7f7:f7f7")).toBe(false); // cliente 8.8.8.8

    // Formas já cobertas continuam funcionando.
    expect(isPrivateAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isPrivateAddress("::ffff:808:808")).toBe(false);
    expect(isPrivateAddress("64:ff9b::7f00:1")).toBe(true);
    expect(isPrivateAddress("::ffff:0:127.0.0.1")).toBe(true); // IPv4-translated
    expect(isPrivateAddress("::ffff:0:8.8.8.8")).toBe(false);
    expect(isPrivateAddress("fe80::1")).toBe(true);
    expect(isPrivateAddress("2606:4700::1111")).toBe(false);
  });

  test("webFetch conecta no IP validado (Host e SNI originais), sem segunda resolução de DNS", async () => {
    const { calls, restore } = mockFetch(
      () => new Response("<html><body><h1>ok</h1></body></html>", { status: 200, headers: { "content-type": "text/html" } })
    );
    try {
      let lookups = 0;
      const res = await webFetch("https://example.com/page", {
        resolver: async () => {
          lookups++;
          // Uma segunda resolução (rebinding) apontaria para a rede privada.
          return lookups === 1 ? [{ address: "93.184.216.34" }] : [{ address: "127.0.0.1" }];
        },
      });
      expect(res.isError).toBe(false);
      expect(res.url).toBe("https://example.com/page");
      expect(lookups).toBe(1);
      expect(calls.length).toBe(1);
      expect(calls[0]).toEqual({ url: "https://example.com/page", address: "93.184.216.34" });
    } finally {
      restore();
    }
  });

  test("a conexão fixada vai para o IP dado, com o Host e o nome do certificado do site", async () => {
    // `.invalid` não existe no DNS: só chega ao servidor quem usa o endereço fixado.
    const hosts: (string | undefined)[] = [];
    const http = createHttpServer((req, res) => {
      hosts.push(req.headers.host);
      res.end("ok");
    });
    const names: string[] = [];
    const https = createTlsServer({ SNICallback: (name, done) => { names.push(name); done(new Error("sem certificado")); } }).on("tlsClientError", () => {});
    const port = async (server: Server) => {
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      return (server.address() as AddressInfo).port;
    };
    try {
      const [plain, secure] = [await port(http), await port(https)];
      const get = (url: string) => fetch(url, { dispatcher: pinnedDispatcher("127.0.0.1") } as RequestInit);
      expect(await (await get(`http://site.invalid:${plain}/`)).text()).toBe("ok");
      expect(hosts).toEqual([`site.invalid:${plain}`]);
      await expect(get(`https://site.invalid:${secure}/`)).rejects.toThrow();
      expect(names).toEqual(["site.invalid"]);
    } finally {
      http.close();
      https.close();
    }
  });

  test("webFetch bloqueia hostname que resolve para endereço privado ou misto antes de conectar", async () => {
    const { calls, restore } = mockFetch(() => new Response("não deveria conectar", { status: 200 }));
    try {
      const priv = await webFetch("https://internal.example/", {
        resolver: async () => [{ address: "127.0.0.1" }],
      });
      expect(priv.isError).toBe(true);
      expect(priv.content).toContain("não é permitido");
      expect(calls.length).toBe(0);

      const mixed = await webFetch("https://mixed.example/", {
        resolver: async () => [{ address: "93.184.216.34" }, { address: "10.0.0.5" }],
      });
      expect(mixed.isError).toBe(true);
      expect(calls.length).toBe(0);
    } finally {
      restore();
    }
  });

  test("webFetch revalida cada redirecionamento e segue saltos públicos fixando o IP", async () => {
    const privateHop = mockFetch((url) => {
      if (url.endsWith("/start")) {
        return new Response(null, { status: 302, headers: { location: "http://internal.example/secret" } });
      }
      return new Response("não deveria conectar", { status: 200 });
    });
    try {
      const res = await webFetch("http://public.example/start", {
        resolver: async (host) => (host === "public.example" ? [{ address: "93.184.216.34" }] : [{ address: "10.1.2.3" }]),
      });
      expect(res.isError).toBe(true);
      expect(res.content).toContain("não é permitido");
      expect(privateHop.calls.length).toBe(1);
      expect(privateHop.calls[0]).toEqual({ url: "http://public.example/start", address: "93.184.216.34" });
    } finally {
      privateHop.restore();
    }

    const publicHops = mockFetch((url) =>
      url.endsWith("/start")
        ? new Response(null, { status: 301, headers: { location: "https://final.example/done" } })
        : new Response("<html><body>final</body></html>", { status: 200, headers: { "content-type": "text/html" } })
    );
    try {
      const res = await webFetch("https://first.example/start", {
        resolver: async () => [{ address: "93.184.216.34" }],
      });
      expect(res.isError).toBe(false);
      expect(res.url).toBe("https://final.example/done");
      expect(publicHops.calls).toEqual([
        { url: "https://first.example/start", address: "93.184.216.34" },
        { url: "https://final.example/done", address: "93.184.216.34" },
      ]);
    } finally {
      publicHops.restore();
    }
  });
});

// ---------------------------------------------------------------------------
// M18 — percent-encoding malformado em uddg não derruba o web_search
// ---------------------------------------------------------------------------
describe("M18 — parseDuckDuckGoHtml tolera uddg inválido", () => {
  test("ignora só o resultado com percent-encoding malformado", () => {
    const html = `
      <div class="result">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=%E0%A4%A">Resultado quebrado</a>
        <a class="result__snippet">snippet ruim</a>
      </div>
      <div class="result">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fok.example%2Fpath%3Fa%3D1&amp;rut=1">Resultado bom</a>
        <a class="result__snippet">snippet bom</a>
      </div>
    `;
    const results = parseDuckDuckGoHtml(html, 5);
    expect(results).toEqual([{ title: "Resultado bom", url: "https://ok.example/path?a=1", snippet: "snippet bom" }]);
  });

  test("fallback de links também pula uddg inválido e degrada para lista vazia", () => {
    const mixed = `
      <a href="https://duckduckgo.com/l/?uddg=%E0%A4%A">Link quebrado</a>
      <a href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fok2.example%2F">Link bom</a>
    `;
    const results = parseDuckDuckGoHtml(mixed, 5);
    expect(results.length).toBe(1);
    expect(results[0]!.url).toBe("https://ok2.example/");

    expect(parseDuckDuckGoHtml('<a href="https://duckduckgo.com/l/?uddg=%E0%A4%A">Somente quebrado</a>', 5)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// B13 — seenDiagnostics isolado por sessão e com poda
// ---------------------------------------------------------------------------
describe("B13 — diagnósticos pós-edição por sessão", () => {
  const diagTool: McpTool = {
    server: "anvil-unix",
    name: "mcp_anvil_unix_lsp_diagnostics_b13",
    originalName: "lsp_diagnostics",
    description: "LSP diagnostics for Rust/C/C++",
    inputSchema: { type: "object" },
  };

  function diagMcp(): McpManager {
    return {
      allTools: () => [diagTool],
      serverInstructions: () => [],
      callTool: async (_name: string, args: Record<string, unknown>) => {
        const file = basename(String(args.file ?? ""));
        return {
          result: JSON.stringify({
            ok: true,
            complete: true,
            diagnostics: [{ line: 1, col: 1, severity: "error", message: `erro em ${file}` }],
          }),
          isError: false,
        };
      },
    } as unknown as McpManager;
  }

  test("duas sessões não compartilham os erros já vistos; a mesma sessão não repete", async () => {
    resetDiagnosticsState();
    const dir = await tempDir("sf-b13-");
    const file = join(dir, "lib.rs");
    await writeFile(file, "fn a() {}\n");
    const mcp = diagMcp();
    const sessionA = new SessionContext(dir);
    const sessionB = new SessionContext(dir);
    expect(sessionA.diagnostics).not.toBe(sessionB.diagnostics);

    const first = await runBuiltin(
      "edit_file",
      { path: file, oldText: "fn a()", newText: "fn b()" },
      { mcp, fileStates: sessionA.fileStates, diagnostics: sessionA.diagnostics }
    );
    expect(first.isError).toBe(false);
    expect(first.result).toContain("erro em lib.rs");

    const again = await runBuiltin(
      "edit_file",
      { path: file, oldText: "fn b()", newText: "fn c()" },
      { mcp, fileStates: sessionA.fileStates, diagnostics: sessionA.diagnostics }
    );
    expect(again.isError).toBe(false);
    expect(again.result).not.toContain("Diagnósticos pós-edição");
    expect(again.result).not.toContain("erro em lib.rs");

    // Outra sessão (mesmo arquivo e workspace) vê o erro como novo.
    const other = await runBuiltin(
      "edit_file",
      { path: file, oldText: "fn c()", newText: "fn d()" },
      { mcp, fileStates: sessionB.fileStates, diagnostics: sessionB.diagnostics }
    );
    expect(other.isError).toBe(false);
    expect(other.result).toContain("erro em lib.rs");

    // O hook de teste limpa também os stores de sessão ainda vivos.
    resetDiagnosticsState();
    const afterReset = await runBuiltin(
      "edit_file",
      { path: file, oldText: "fn d()", newText: "fn e()" },
      { mcp, fileStates: sessionB.fileStates, diagnostics: sessionB.diagnostics }
    );
    expect(afterReset.result).toContain("erro em lib.rs");
  });

  test("subagente com o mesmo fileStates herda o store da sessão", async () => {
    const dir = await tempDir("sf-b13-sub-");
    const file = join(dir, "sub.rs");
    await writeFile(file, "fn x() {}\n");
    const mcp = diagMcp();
    const session = new SessionContext(dir);

    const first = await runBuiltin(
      "edit_file",
      { path: file, oldText: "fn x()", newText: "fn y()" },
      { mcp, fileStates: session.fileStates, diagnostics: session.diagnostics }
    );
    expect(first.result).toContain("erro em sub.rs");

    // Sem `diagnostics` explícito (como o contexto de um subagente), o store é o mesmo.
    const viaFileStates = await runBuiltin(
      "edit_file",
      { path: file, oldText: "fn y()", newText: "fn z()" },
      { mcp, fileStates: session.fileStates }
    );
    expect(viaFileStates.result).not.toContain("erro em sub.rs");
  });

  test("DiagnosticsStore poda arquivos antigos (LRU) e reporta-os como novos de novo", async () => {
    const dir = await tempDir("sf-b13-lru-");
    const mcp = diagMcp();
    const store = new DiagnosticsStore(2);

    for (const name of ["a", "b", "c"]) {
      const file = join(dir, `${name}.rs`);
      await writeFile(file, "fn x() {}\n");
      const feedback = await diagnosticsFeedback(file, { mcp, store });
      expect(feedback).toContain(`erro em ${name}.rs`);
      expect(await diagnosticsFeedback(file, { mcp, store })).toBe("");
    }
    expect(store.size).toBe(2);

    // "a" saiu da janela: volta a ser reportado como erro novo.
    const fileA = join(dir, "a.rs");
    const again = await diagnosticsFeedback(fileA, { mcp, store });
    expect(again).toContain("erro em a.rs");
    expect(store.size).toBe(2);
  });
});
