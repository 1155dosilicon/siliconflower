/**
 * Catalog of known models: context window and output limit, so the budget follows the model
 * instead of a fixed 90K ceiling. Gateway names carry a prefix (`deepseek-ai/DeepSeek-V4-Pro`,
 * `Pro/zai-org/GLM-5.4`), so entries match on the model id they contain.
 */
export interface ModelSpec {
  /** Id shown by `/model` and accepted in `modelProfiles`. */
  id: string;
  contextWindow: number;
  maxOutputTokens: number;
  /**
   * Output ceiling when thinking is explicitly disabled, for models whose documented limit is
   * smaller without thinking (qwen4-max: 262144 with thinking, 131072 without).
   */
  maxOutputTokensNoThinking?: number;
  /** Tested against the lowercased model name. */
  match: RegExp;
}

const K1 = 1_000_000;
const K262 = 262_144;
const K131 = 131_072;
const K65 = 65_536;
const K16 = 16_384;
const K200 = 200_000;

export const MODEL_CATALOG: ModelSpec[] = [
  { id: "deepseek-v4", contextWindow: K1, maxOutputTokens: 393_216, match: /deepseek.*(v4|flash)/ },
  { id: "mimo-v2.6", contextWindow: K1, maxOutputTokens: K131, match: /mimo/ },
  { id: "qwen3.5-omni", contextWindow: K262, maxOutputTokens: K65, match: /qwen3\.5[-_.]?omni/ },
  { id: "qwen3-omni", contextWindow: 65_536, maxOutputTokens: K16, match: /qwen3[-_.]?omni/ },
  { id: "qwen4", contextWindow: K1, maxOutputTokens: K262, maxOutputTokensNoThinking: K131, match: /qwen[-_.]?4/ },
  { id: "qwen3.8", contextWindow: K1, maxOutputTokens: K131, match: /qwen3\.8/ },
  { id: "qwen3.7", contextWindow: K1, maxOutputTokens: K131, match: /qwen3\.7/ },
  { id: "qwen3.6", contextWindow: K1, maxOutputTokens: K65, match: /qwen3\.6/ },
  { id: "qwen3.5", contextWindow: K1, maxOutputTokens: K65, match: /qwen3\.5/ },
  { id: "qwen3", contextWindow: K131, maxOutputTokens: 32_768, match: /qwen3/ },
  { id: "qwen", contextWindow: K131, maxOutputTokens: 32_768, match: /qwen/ },
  { id: "glm-5.4", contextWindow: K1, maxOutputTokens: K131, match: /glm[-_.]?5\.4/ },
  { id: "glm-5.3", contextWindow: K1, maxOutputTokens: K131, match: /glm[-_.]?5\.3/ },
  { id: "glm-5.2", contextWindow: K1, maxOutputTokens: K131, match: /glm[-_.]?5\.2/ },
  { id: "glm", contextWindow: K200, maxOutputTokens: K131, match: /glm|zhipu/ },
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

export function maxOutputFor(model: string, opts: { thinking?: boolean } = {}): number | undefined {
  const spec = modelSpec(model);
  if (!spec) return undefined;
  return opts.thinking === false && spec.maxOutputTokensNoThinking !== undefined
    ? spec.maxOutputTokensNoThinking
    : spec.maxOutputTokens;
}

/** Short list for `/model` and docs: one line per catalog id. */
export function catalogSummary(): { id: string; contextWindow: number; maxOutputTokens: number }[] {
  return MODEL_CATALOG.map(({ id, contextWindow, maxOutputTokens }) => ({ id, contextWindow, maxOutputTokens }));
}
