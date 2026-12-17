import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addMoneyCost, computeMoneyCost, formatMoney, parsePrices, resolveModelPrice } from "../src/cost.js";
import { normalize } from "../src/config.js";
import { AgentSession } from "../src/session.js";
import { runTurn } from "../src/run.js";
import { handleSlashCommand } from "../src/cli/commands.js";
import { createStyler } from "../src/cli/ansi.js";
import type { StreamEvent } from "../src/types.js";

const PRICES = {
  "meu-modelo": { input: 2, output: 10, cacheHit: 0.5, currency: "usd" },
  meu: { input: 100, output: 100 },
};

describe("Fase 8 — /cost com preços configuráveis", () => {
  test("parsePrices ignora entradas inválidas e normaliza a moeda", () => {
    const parsed = parsePrices({
      a: { input: 1, output: 2, currency: "brl" },
      b: { input: "x", output: -5 },
      c: "não é objeto",
      "": { input: 1 },
      d: { cacheHit: 0.1 },
    });
    expect(parsed).toEqual({
      a: { input: 1, output: 2, currency: "BRL" },
      d: { cacheHit: 0.1 },
    });
    expect(parsePrices(null)).toBeUndefined();
    expect(parsePrices({})).toBeUndefined();
  });

  test("casamento por prefixo: exato > prefixo do nome > catálogo, e o mais específico vence", () => {
    // Exact key wins over the shorter prefix.
    expect(resolveModelPrice(PRICES, "meu-modelo")?.key).toBe("meu-modelo");
    // Unknown model matches by prefix.
    expect(resolveModelPrice(PRICES, "meu-modelo-2")?.key).toBe("meu-modelo");
    expect(resolveModelPrice({ meu: { input: 100 } }, "meu-outro")?.key).toBe("meu");
    // Gateway prefix (provider/model) matches the prefix key.
    expect(resolveModelPrice({ "deepseek-v4": { input: 1 } }, "deepseek-ai/DeepSeek-V4-Pro")?.key).toBe("deepseek-v4");
    // A prefix of the model name wins over a catalog id; opus/sonnet are distinct entries.
    expect(resolveModelPrice({ "claude-sonnet-4": { input: 3 } }, "claude-sonnet-4-20250514")?.key).toBe("claude-sonnet-4");
    expect(resolveModelPrice({ "claude-opus-4": { input: 3 } }, "claude-sonnet-4-20250514")).toBeUndefined();
    expect(resolveModelPrice(PRICES, "desconhecido-sem-preco")).toBeUndefined();
    expect(resolveModelPrice(undefined, "meu-modelo")).toBeUndefined();
  });

  test("computeMoneyCost separa entrada, cache e saída e soma em addMoneyCost", () => {
    const cost = computeMoneyCost({ input: 2, output: 10, cacheHit: 0.5, currency: "USD" }, { input: 1000, output: 500, cached: 200 });
    expect(cost.input).toBeCloseTo(0.0016, 10);
    expect(cost.cacheHit).toBeCloseTo(0.0001, 10);
    expect(cost.output).toBeCloseTo(0.005, 10);
    expect(cost.total).toBeCloseTo(0.0067, 10);
    const sum = addMoneyCost(cost, cost);
    expect(sum.total).toBeCloseTo(0.0134, 10);
    expect(addMoneyCost(undefined, cost)).toEqual(cost);
    // Without cacheHit price, cached tokens are priced as input.
    const noCache = computeMoneyCost({ input: 2, output: 0 }, { input: 1_000_000, output: 0, cached: 1_000_000 });
    expect(noCache.total).toBeCloseTo(2, 10);
  });

  test("formatMoney usa US$ para USD e o código para outras moedas", () => {
    expect(formatMoney(0.0067, "USD")).toBe("US$ 0.006700");
    expect(formatMoney(0.1234, "USD")).toBe("US$ 0.1234");
    expect(formatMoney(12.5, "BRL")).toBe("12.50 BRL");
  });

  test("normalize preserva prices do config.json", () => {
    const config = normalize({ baseURL: "https://x/v1", apiKey: "k", model: "m", prices: PRICES as never });
    expect(config.prices).toEqual({
      meu: { input: 100, output: 100 },
      "meu-modelo": { input: 2, output: 10, cacheHit: 0.5, currency: "USD" },
    });
  });

  test("sessão soma tokens/custo do turno e da sessão; /cost mostra com e sem preço", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-fase8-cost-"));
    try {
      const usageTurn = (promptTokens: number, completionTokens: number, cachedTokens: number) =>
        async function* (): AsyncGenerator<StreamEvent> {
          yield { type: "usage", promptTokens, completionTokens, cachedTokens, totalTokens: promptTokens + completionTokens };
          yield { type: "done", content: "ok", reasoning: "", messages: [{ role: "assistant", content: "ok" }] };
        };
      const session = new AgentSession(
        { baseURL: "https://api.exemplo.test/v1", apiKey: "k", model: "meu-modelo", reasoning: "none", mcpServers: {}, prices: PRICES as never },
        {},
        { cwd, stream: () => usageTurn(1000, 500, 200)() }
      );
      try {
        await session.send("um");
        const first = session.costSummary();
        expect(first.model).toBe("meu-modelo");
        expect(first.price?.key).toBe("meu-modelo");
        expect(first.turn).toMatchObject({ input: 1000, output: 500, cached: 200, tokens: 1500 });
        expect(first.turn.money?.total).toBeCloseTo(0.0067, 10);
        expect(first.session.tokens).toBe(1500);

        await session.send("dois");
        const second = session.costSummary();
        expect(second.turn.tokens).toBe(1500); // reset per turn
        expect(second.session.tokens).toBe(3000);
        expect(second.session.money?.total).toBeCloseTo(0.0134, 10);

        let output = "";
        await handleSlashCommand("/cost", {
          session,
          write: (t) => { output += t; },
          clearScreen: () => {},
          styler: createStyler(false),
        });
        expect(output).toContain("Custo do turno:");
        expect(output).toContain("Custo da sessão:");
        expect(output).toContain("US$ 0.0134");
        expect(output).toContain("(preço: meu-modelo)");
        expect(output).not.toContain("Sem preço configurado");
      } finally {
        await session.close();
      }

      const noPrice = new AgentSession(
        { baseURL: "https://api.exemplo.test/v1", apiKey: "k", model: "sem-preco", reasoning: "none", mcpServers: {} },
        {},
        { cwd, stream: () => usageTurn(100, 50, 0)() }
      );
      try {
        await noPrice.send("um");
        expect(noPrice.costSummary().turn.money).toBeUndefined();
        expect(noPrice.costSummary().turn.tokens).toBe(150);
        let output = "";
        await handleSlashCommand("/cost", {
          session: noPrice,
          write: (t) => { output += t; },
          clearScreen: () => {},
          styler: createStyler(false),
        });
        expect(output).toContain("Sem preço configurado para \"sem-preco\"");
        expect(output).toContain("150 tokens");
      } finally {
        await noPrice.close();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("run --json ganha turnCostMoney/sessionCost quando há preço", async () => {
    const turn = async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "usage", promptTokens: 1000, completionTokens: 500, cachedTokens: 200, totalTokens: 1500 };
      yield { type: "text", text: "oi" };
      yield { type: "done", content: "oi", reasoning: "", messages: [{ role: "assistant", content: "oi" }] };
    };
    const make = (prices?: typeof PRICES) =>
      new AgentSession(
        {
          baseURL: "https://api.exemplo.test/v1",
          apiKey: "k",
          model: "meu-modelo",
          reasoning: "none",
          mcpServers: {},
          ...(prices ? { prices: prices as never } : {}),
        },
        {},
        { interactive: false, stream: () => turn() }
      );

    const priced = make(PRICES);
    let out = "";
    const result = await runTurn(priced, { prompt: "oi", json: true }, { out: (t) => { out += t; }, err: () => {} });
    expect(result.turnTokens).toBe(1500);
    expect(result.cachedTokens).toBe(200);
    expect(result.turnCostMoney).toBeCloseTo(0.0067, 10);
    expect(result.sessionCost).toBeCloseTo(0.0067, 10);
    expect(result.currency).toBe("USD");
    const json = JSON.parse(out.trim());
    expect(json.turnCostMoney).toBeCloseTo(0.0067, 10);
    expect(json.sessionCost).toBeCloseTo(0.0067, 10);
    expect(json.currency).toBe("USD");
    expect(json.turnTokens).toBe(1500);
    expect(typeof json.turnCost).toBe("number");
    await priced.close();

    const free = make();
    out = "";
    const plain = await runTurn(free, { prompt: "oi", json: true }, { out: (t) => { out += t; }, err: () => {} });
    expect(plain.turnCostMoney).toBeUndefined();
    expect(plain.sessionCost).toBeUndefined();
    const plainJson = JSON.parse(out.trim());
    expect(plainJson.turnCostMoney).toBeUndefined();
    expect(plainJson.turnTokens).toBe(1500);
    await free.close();
  });
});
