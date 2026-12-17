import type { ProviderId } from "../types.js";

/**
 * Catalog of known models: context window and output limit, so the budget follows the model
 * instead of a fixed 90K ceiling. Gateway names carry a prefix (`anthropic/claude-...`,
 * `deepseek-ai/DeepSeek-V4-Pro`), so entries match on the model id they contain.
 */
export interface ModelSpec {
  /** Id shown by `/model` and accepted in `modelProfiles`. */
  id: string;
  /** Adapter used when `provider` is not set in config.json; the endpoint host decides the rest. */
  provider: ProviderId;
  contextWindow: number;
  maxOutputTokens: number;
  /** Tested against the lowercased model name. */
  match: RegExp;
}

const K1 = 1_000_000;
const K200 = 200_000;
const K400 = 400_000;

export const MODEL_CATALOG: ModelSpec[] = [
  { id: "deepseek-v4", provider: "openai-chat", contextWindow: K1, maxOutputTokens: 393_216, match: /deepseek.*(v4|flash)/ },
  { id: "claude-opus-4", provider: "anthropic-messages", contextWindow: K200, maxOutputTokens: 64_000, match: /claude.*opus-4/ },
  { id: "claude-sonnet-4", provider: "anthropic-messages", contextWindow: K200, maxOutputTokens: 64_000, match: /claude.*sonnet-4/ },
  { id: "claude-3-7", provider: "anthropic-messages", contextWindow: K200, maxOutputTokens: 64_000, match: /claude-3[-.]?7/ },
  { id: "claude-3-5", provider: "anthropic-messages", contextWindow: K200, maxOutputTokens: 8_192, match: /claude-3[-.]?5/ },
  { id: "claude", provider: "anthropic-messages", contextWindow: K200, maxOutputTokens: 64_000, match: /claude/ },
  { id: "gemini-2.5", provider: "google-gemini", contextWindow: 1_048_576, maxOutputTokens: 65_536, match: /gemini-2\.5/ },
  { id: "gemini-2.0", provider: "google-gemini", contextWindow: 1_048_576, maxOutputTokens: 8_192, match: /gemini-(2\.0|1\.5)/ },
  { id: "gemini", provider: "google-gemini", contextWindow: 1_048_576, maxOutputTokens: 65_536, match: /gemini/ },
  { id: "gpt-5", provider: "openai-responses", contextWindow: K400, maxOutputTokens: 128_000, match: /gpt-5/ },
  { id: "gpt-4.1", provider: "openai-chat", contextWindow: 1_047_576, maxOutputTokens: 32_768, match: /gpt-4\.1/ },
  { id: "gpt-4o", provider: "openai-chat", contextWindow: 128_000, maxOutputTokens: 16_384, match: /gpt-4o/ },
  { id: "o3", provider: "openai-responses", contextWindow: K200, maxOutputTokens: 100_000, match: /(^|[^a-z0-9])o[34](-|$|\/)/ },
];

/** The catalog entry for a model name (with or without a gateway prefix). */
export function modelSpec(model: string): ModelSpec | undefined {
  const name = model.trim().toLowerCase();
  if (!name) return undefined;
  return MODEL_CATALOG.find((spec) => spec.match.test(name));
}

export function contextWindowFor(model: string): number | undefined {
  return modelSpec(model)?.contextWindow;
}

export function maxOutputFor(model: string): number | undefined {
  return modelSpec(model)?.maxOutputTokens;
}

/** Short list for `/model` and docs: one line per catalog id. */
export function catalogSummary(): { id: string; provider: ProviderId; contextWindow: number; maxOutputTokens: number }[] {
  return MODEL_CATALOG.map(({ id, provider, contextWindow, maxOutputTokens }) => ({ id, provider, contextWindow, maxOutputTokens }));
}
