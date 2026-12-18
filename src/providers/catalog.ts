/**
 * Models of Alibaba Model Studio: context window and output limit, so the budget follows the model
 * instead of a fixed 90K ceiling. The output limits were checked on the real API where it states
 * them. A model outside the list still runs, with the conservative defaults.
 */
export interface ModelSpec {
  /** Name of the family, for the docs. */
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
  { id: "qwen3.5-omni", contextWindow: K262, maxOutputTokens: K65, match: /qwen3\.5[-_.]?omni/ },
  { id: "qwen3-omni", contextWindow: 65_536, maxOutputTokens: K16, match: /qwen3[-_.]?omni/ },
  { id: "qwen4", contextWindow: K1, maxOutputTokens: K262, maxOutputTokensNoThinking: K131, match: /qwen[-_.]?4/ },
  { id: "qwen3.8", contextWindow: K1, maxOutputTokens: K131, match: /qwen3\.8/ },
  { id: "qwen3.7", contextWindow: K1, maxOutputTokens: K131, match: /qwen3\.7/ },
  { id: "qwen3.6", contextWindow: K1, maxOutputTokens: K131, match: /qwen3\.6/ },
  { id: "qwen3.5", contextWindow: K1, maxOutputTokens: K65, match: /qwen3\.5/ },
  { id: "qwen3", contextWindow: K131, maxOutputTokens: 32_768, match: /qwen3/ },
  { id: "qwen", contextWindow: K131, maxOutputTokens: 32_768, match: /qwen/ },
  { id: "glm-5.4", contextWindow: K1, maxOutputTokens: K131, match: /glm[-_.]?5\.4/ },
  { id: "glm-5.3", contextWindow: K1, maxOutputTokens: K131, match: /glm[-_.]?5\.3/ },
  { id: "glm-5.2", contextWindow: K1, maxOutputTokens: K131, match: /glm[-_.]?5\.2/ },
  { id: "glm", contextWindow: K200, maxOutputTokens: K131, match: /glm/ },
  // Alibaba's router: the window of the model it picks is unknown, so it gets a cautious one.
  { id: "auto", contextWindow: K131, maxOutputTokens: 32_768, match: /^auto$/ },
];

/** Models offered by `/model` and by the setup wizard: the ones tested with the agent. */
export const CHAT_MODELS = [
  "qwen4-max",
  "qwen4-35b-a3b",
  "qwen3.8-max",
  "qwen3.8-flash",
  "qwen3.7-max",
  "qwen3.7-plus",
  "qwen3.6-flash",
  "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash-1017",
  "deepseek-v4-pro",
  "deepseek-v4-pro-0813",
  "deepseek-v4-flash-0731",
  "glm-5.4",
  "glm-5.3",
  "glm-5.2",
  "auto",
];

/**
 * Speech, image and video models of the same plan: they answer on other APIs and refuse a
 * conversation ("url error, please check url"), so they cannot run the agent.
 */
const NOT_CHAT = /(?:^|\/)(?:qwen-(?:audio|image)|wan\d|happywan|happyhorse|decision-model)|-(?:tts|asr|realtime|image)(?:-|$)/i;

export function isChatModel(model: string): boolean {
  return !NOT_CHAT.test(model.trim());
}

/** What the user should know before using this model; undefined when it is on the list. */
export function modelNotice(model: string): string | undefined {
  const name = model.trim().toLowerCase();
  if (!isChatModel(name)) return `${model} é um modelo de voz, imagem ou vídeo e não conversa: escolha outro (ex.: qwen4-max).`;
  if (CHAT_MODELS.includes(name)) return undefined;
  return `${model} não está na lista de modelos testados: pode funcionar, mas os limites dele são estimados.`;
}

/** The catalog entry for a model name (any case). */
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
