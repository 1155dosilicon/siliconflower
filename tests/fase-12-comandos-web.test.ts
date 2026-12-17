import { describe, expect, test } from "bun:test";
import { expandCommand } from "../src/commands.js";
import { webFetch, webSearch } from "../src/services/web.js";

// ---------------------------------------------------------------------------
// Helpers: mocks de rede e de timer, sem tocar na rede real.
// ---------------------------------------------------------------------------

type FetchHandler = (
  url: string,
  init: RequestInit & { tls?: { serverName?: string } }
) => Response | Promise<Response>;

function mockFetch(handler: FetchHandler) {
  const original = globalThis.fetch;
  const calls: { url: string; signal?: AbortSignal }[] = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit & { tls?: { serverName?: string } }
  ) => {
    const url = String(input);
    calls.push({ url, ...(init?.signal ? { signal: init.signal } : {}) });
    return handler(url, init ?? {});
  }) as unknown as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** Fetch que fica pendente e rejeita com AbortError assim que o sinal recebido é abortado. */
function abortableFetch(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const fail = () => reject(new DOMException("Abortado", "AbortError"));
    if (signal?.aborted) return fail();
    signal?.addEventListener("abort", fail, { once: true });
  });
}

const RESOLVER_PUBLICO = async () => [{ address: "93.184.216.34" }];

/** Encurta um timer específico para não esperar o timeout real no teste. */
function accelerateTimeout(fromMs: number, toMs: number): () => void {
  const original = globalThis.setTimeout;
  const call = original.bind(globalThis) as unknown as (
    handler: (...args: unknown[]) => void,
    timeout?: number,
    ...args: unknown[]
  ) => unknown;
  globalThis.setTimeout = ((handler: (...args: unknown[]) => void, timeout?: number, ...args: unknown[]) =>
    call(handler, timeout === fromMs ? toMs : timeout, ...args)) as unknown as typeof setTimeout;
  return () => {
    globalThis.setTimeout = original;
  };
}

// ---------------------------------------------------------------------------
// M26 — expansão de comando / customizado com $ARGUMENTS
// ---------------------------------------------------------------------------
describe("M26 — expansão de comando / customizado com $ARGUMENTS", () => {
  test("insere os argumentos literalmente e não interpreta $&, $$, $' nem $` como padrões", () => {
    expect(expandCommand({ prompt: "Use $ARGUMENTS aqui" }, "valor $& e $$")).toBe("Use valor $& e $$ aqui");
    expect(expandCommand({ prompt: "Use $ARGUMENTS aqui" }, "it's $'")).toBe("Use it's $' aqui");
    expect(expandCommand({ prompt: "Use $ARGUMENTS aqui" }, "crase $`")).toBe("Use crase $` aqui");
    expect(expandCommand({ prompt: "A $ARGUMENTS / B $ARGUMENTS" }, "$& $$ $' $`")).toBe(
      "A $& $$ $' $` / B $& $$ $' $`"
    );
  });

  test("sem argumentos, limpa só o espaço do placeholder e preserva indentação e código", () => {
    expect(expandCommand({ prompt: "Revise $ARGUMENTS agora" }, "")).toBe("Revise agora");
    expect(expandCommand({ prompt: "  indented $ARGUMENTS code" }, "")).toBe("  indented code");
    expect(expandCommand({ prompt: "Revise:\n  indented code $ARGUMENTS\n    return  a  +  b;" }, "")).toBe(
      "Revise:\n  indented code\n    return  a  +  b;"
    );
    expect(expandCommand({ prompt: "Antes\n$ARGUMENTS\nDepois" }, "")).toBe("Antes\n\nDepois");
    expect(expandCommand({ prompt: "  $ARGUMENTS\n  indented code" }, "")).toBe("  indented code");
  });

  test("sem placeholder, continua anexando os argumentos ao final", () => {
    expect(expandCommand({ prompt: "Rode os testes." }, "no pacote api")).toBe("Rode os testes.\n\nno pacote api");
    expect(expandCommand({ prompt: "Rode os testes." }, "   ")).toBe("Rode os testes.");
  });
});

// ---------------------------------------------------------------------------
// B06 — cancelamento e timeout em webFetch/webSearch
// ---------------------------------------------------------------------------
describe("B06 — cancelamento e timeout em webFetch/webSearch", () => {
  test("webFetch com signal já abortado retorna cancelado sem resolver DNS nem chamar fetch", async () => {
    const controller = new AbortController();
    controller.abort();
    const mock = mockFetch(() => new Response("não deveria buscar", { status: 200 }));
    let lookups = 0;
    try {
      const res = await webFetch("example.com/pagina", {
        signal: controller.signal,
        resolver: async () => {
          lookups++;
          return [{ address: "93.184.216.34" }];
        },
      });
      expect(res.isError).toBe(true);
      expect(res.url).toBe("https://example.com/pagina");
      expect(res.content).toContain("cancelado pelo usuário");
      expect(res.content).not.toContain("Tempo limite");
      expect(lookups).toBe(0);
      expect(mock.calls.length).toBe(0);
    } finally {
      mock.restore();
    }
  });

  test("webFetch em andamento: cancelamento externo não vira tempo limite", async () => {
    const controller = new AbortController();
    const mock = mockFetch((_url, init) => {
      setTimeout(() => controller.abort(), 0);
      return abortableFetch(init.signal);
    });
    try {
      const res = await webFetch("https://example.com/", {
        signal: controller.signal,
        timeoutMs: 5000,
        resolver: RESOLVER_PUBLICO,
      });
      expect(res.isError).toBe(true);
      expect(res.content).toContain("cancelado pelo usuário");
      expect(res.content).not.toContain("Tempo limite");
      expect(mock.calls.length).toBe(1);
    } finally {
      mock.restore();
    }
  });

  test("webFetch mantém o erro de tempo limite quando o timer interno dispara", async () => {
    const restoreTimer = accelerateTimeout(1000, 10);
    const mock = mockFetch((_url, init) => abortableFetch(init.signal));
    try {
      const res = await webFetch("https://example.com/", {
        timeoutMs: 1000,
        resolver: RESOLVER_PUBLICO,
      });
      expect(res.isError).toBe(true);
      expect(res.content).toContain("Tempo limite de 1000ms excedido");
      expect(mock.calls.length).toBe(1);
    } finally {
      restoreTimer();
      mock.restore();
    }
  });

  test("webSearch com signal já abortado retorna cancelado sem chamar fetch", async () => {
    const controller = new AbortController();
    controller.abort();
    const mock = mockFetch(() => new Response("<html></html>", { status: 200 }));
    try {
      const res = await webSearch("consulta", 5, controller.signal);
      expect(res.isError).toBe(true);
      expect(res.results).toEqual([]);
      expect(res.error).toContain("cancelado pelo usuário");
      expect(res.error).not.toContain("Tempo limite");
      expect(mock.calls.length).toBe(0);
    } finally {
      mock.restore();
    }
  });

  test("webSearch em andamento: cancelamento externo não é reportado como tempo limite", async () => {
    const controller = new AbortController();
    const mock = mockFetch((_url, init) => {
      setTimeout(() => controller.abort(), 0);
      return abortableFetch(init.signal);
    });
    try {
      const res = await webSearch("consulta", 5, controller.signal);
      expect(res.isError).toBe(true);
      expect(res.error).toContain("cancelado pelo usuário");
      expect(res.error).not.toContain("Tempo limite");
      expect(mock.calls.length).toBe(1);
    } finally {
      mock.restore();
    }
  });

  test("webSearch mantém 'Tempo limite de busca excedido' quando o timer interno dispara", async () => {
    const restoreTimer = accelerateTimeout(15000, 10);
    const mock = mockFetch((_url, init) => abortableFetch(init.signal));
    try {
      const res = await webSearch("consulta", 5);
      expect(res.isError).toBe(true);
      expect(res.error).toBe("Tempo limite de busca excedido");
      expect(mock.calls.length).toBe(1);
    } finally {
      restoreTimer();
      mock.restore();
    }
  });
});
