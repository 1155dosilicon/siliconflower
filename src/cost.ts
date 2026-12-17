import { modelSpec } from "./providers/catalog.js";
import type { ModelPrice, PriceTable } from "./types.js";

/**
 * Money cost of a model's usage. Prices come from the user (`prices` in config.json), in
 * currency per 1 million tokens: nothing is fetched from the network.
 */

export const DEFAULT_CURRENCY = "USD";

/** Tokens counted for a turn or a session: `cached` is the share of `input` served from cache. */
export interface TokenTotals {
  input: number;
  output: number;
  cached: number;
}

/** Cost broken down by kind. `cacheHit` is part of `input`, not added to it. */
export interface MoneyCost {
  input: number;
  cacheHit: number;
  output: number;
  total: number;
  currency: string;
}

/** `prices` of config.json as stored: only valid keys and non-negative numbers survive. */
export function parsePrices(value: unknown): PriceTable | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: PriceTable = {};
  // Only real JSON numbers count: Number(true)/Number([5])/Number("5") must not become prices.
  const num = (raw: unknown): number | undefined =>
    typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  for (const [rawKey, rawPrice] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key || !rawPrice || typeof rawPrice !== "object" || Array.isArray(rawPrice)) continue;
    const data = rawPrice as Record<string, unknown>;
    const input = num(data.input);
    const output = num(data.output);
    const cacheHit = num(data.cacheHit);
    const currency = typeof data.currency === "string" && data.currency.trim() ? data.currency.trim().toUpperCase() : undefined;
    if (input === undefined && output === undefined && cacheHit === undefined) continue;
    out[key] = {
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(cacheHit !== undefined ? { cacheHit } : {}),
      ...(currency ? { currency } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The price for a model: the most specific (longest) key that matches. A key matches the exact
 * model name, a prefix of the model name (`claude-sonnet-4` for `claude-sonnet-4-5`,
 * `deepseek` for `deepseek-ai/...`) or, as a fallback, the catalog id of the model
 * (`modelSpec`, e.g. `claude-opus-4`). The model name prefix wins over the catalog id: a
 * generic catalog id must never charge a cheaper model the price of another one.
 */
export function resolveModelPrice(
  prices: PriceTable | undefined,
  model: string
): { key: string; price: ModelPrice } | undefined {
  if (!prices) return undefined;
  const name = model.trim().toLowerCase();
  if (!name) return undefined;
  const specId = modelSpec(model)?.id.toLowerCase();
  let best: { key: string; price: ModelPrice; tier: number } | undefined;
  for (const [rawKey, price] of Object.entries(prices)) {
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;
    let tier = -1;
    if (name === key) tier = 3;
    else if (name.startsWith(key) || name.includes(`/${key}`)) tier = 2;
    else if (specId && specId === key) tier = 1;
    else if (name.includes(key)) tier = 0;
    if (tier < 0) continue;
    if (!best || tier > best.tier || (tier === best.tier && key.length > best.key.length)) {
      best = { key: rawKey, price, tier };
    }
  }
  return best ? { key: best.key, price: best.price } : undefined;
}

/** Money cost of a set of tokens under one price (per 1 million tokens). */
export function computeMoneyCost(price: ModelPrice, totals: TokenTotals): MoneyCost {
  const currency = (price.currency ?? DEFAULT_CURRENCY).toUpperCase();
  const inputPrice = price.input ?? 0;
  const outputPrice = price.output ?? 0;
  const cachePrice = price.cacheHit ?? inputPrice;
  const input = Math.max(0, totals.input);
  const cached = Math.min(Math.max(0, totals.cached), input);
  const fresh = input - cached;
  const inputCost = (fresh * inputPrice) / 1_000_000;
  const cacheCost = (cached * cachePrice) / 1_000_000;
  const outputCost = (Math.max(0, totals.output) * outputPrice) / 1_000_000;
  return { input: inputCost, cacheHit: cacheCost, output: outputCost, total: inputCost + cacheCost + outputCost, currency };
}

export function addMoneyCost(a: MoneyCost | undefined, b: MoneyCost): MoneyCost {
  if (!a) return b;
  return {
    input: a.input + b.input,
    cacheHit: a.cacheHit + b.cacheHit,
    output: a.output + b.output,
    total: a.total + b.total,
    currency: b.currency,
  };
}

/** Human-readable amount: `US$ 0.0123`, `US$ 0.000123` for tiny ones, `39.90 BRL` otherwise. */
export function formatMoney(value: number, currency: string = DEFAULT_CURRENCY): string {
  const code = (currency || DEFAULT_CURRENCY).toUpperCase();
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  const decimals = abs > 0 && abs < 0.01 ? 6 : abs < 1 ? 4 : 2;
  const amount = abs.toFixed(decimals);
  return code === "USD" ? `${sign}US$ ${amount}` : `${sign}${amount} ${code}`;
}
