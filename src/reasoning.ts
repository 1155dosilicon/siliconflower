import type { ReasoningLevel } from "./types.js";

/*
 * What each provider family accepts in the request. Everything sent to an OpenAI-compatible
 * endpoint is a guess until the provider answers: these helpers name the family, and `llm.ts`
 * still adjusts a parameter the provider refuses (see the retries in `makeRequest`).
 */

/**
 * Chinese model families supported first-class. The family is read from the model name (the
 * model name survives gateways such as SiliconFlow and Alibaba Model Studio) and, for a generic
 * model name, from the vendor's own endpoint (multi-family gateways stay generic).
 */
export type ModelFamily = "deepseek" | "mimo" | "qwen" | "glm" | "generic";

function hostnameOf(baseURL: string): string {
  try {
    return new URL(baseURL).hostname.toLowerCase();
  } catch {
    return "";
  }
}

const hostIs = (hostname: string, domain: string) => hostname === domain || hostname.endsWith(`.${domain}`);

export function isXiaomiMimoEndpoint(baseURL: string): boolean {
  const hostname = hostnameOf(baseURL);
  return hostIs(hostname, "xiaomimimo.com") || hostIs(hostname, "mimo.mi.com");
}

/**
 * DeepSeek's own API. Two rules of its thinking mode are unlike any other provider:
 * - With `tools` in the request, the `reasoning_content` of every earlier turn has to be sent
 *   back, and only then is it kept in the context: a turn is entirely a tool loop here, so it
 *   always applies. Without the field the model re-reads the whole file it just read.
 * - Thinking is on by default with effort `high`: leaving `reasoning_effort` out does not turn
 *   it off, only `thinking.type = "disabled"` does.
 */
export function isDeepSeekEndpoint(baseURL: string): boolean {
  const hostname = hostnameOf(baseURL);
  return hostname === "api.deepseek.com" || hostname === "api.deepseek.ai";
}

/**
 * Resellers and gateways of DeepSeek's models (SiliconFlow, Aliyun's compatible mode, ...).
 * The model name says DeepSeek; the endpoint style chooses how thinking is enabled, and a
 * gateway that refuses the parameter gets the request again without it.
 */
export function isDeepSeekModel(model: string): boolean {
  return /deepseek/i.test(model);
}

/** Alibaba Model Studio (DashScope) endpoints, including the per-workspace `*.maas.aliyuncs.com`. */
export function isQwenEndpoint(baseURL: string): boolean {
  return hostIs(hostnameOf(baseURL), "aliyuncs.com");
}

/** Zhipu / Z.AI (BigModel) endpoints. */
export function isGlmEndpoint(baseURL: string): boolean {
  const hostname = hostnameOf(baseURL);
  return hostIs(hostname, "bigmodel.cn") || hostIs(hostname, "zhipuai.cn") || hostIs(hostname, "z.ai");
}

/**
 * SiliconFlow's OpenAI-compatible gateway. It, like Alibaba Model Studio, controls thinking with
 * `enable_thinking`, not with the official vendors' `thinking: { type }` object.
 */
export function isSiliconFlowEndpoint(baseURL: string): boolean {
  const hostname = hostnameOf(baseURL);
  return hostIs(hostname, "siliconflow.cn") || hostIs(hostname, "siliconflow.com");
}

export function isQwenModel(model: string): boolean {
  return /qwen/i.test(model);
}

export function isGlmModel(model: string): boolean {
  return /glm|zhipu/i.test(model);
}

export function isXiaomiMimoModel(model: string): boolean {
  return /mimo/i.test(model);
}

/** Qwen-Omni models accept audio and video in the Alibaba/SiliconFlow multimodal formats. */
export function isQwenOmniModel(model: string): boolean {
  return /qwen/i.test(model) && /omni/i.test(model);
}

/**
 * Qwen text/VL models that take video files (`video_url`) even without "omni" in the name:
 * Alibaba Model Studio documents video input for Qwen4, Qwen3.8, Qwen3.7, Qwen3.6, Qwen3.5 and
 * Qwen3-VL; SiliconFlow documents it for Qwen3-VL (and Qwen3-Omni, handled above).
 */
export function isQwenVideoModel(model: string): boolean {
  return /qwen[-_.]?4|qwen3\.(5|6|7|8)|qwen3[-_.]?vl|qwen3[-_.]?omni/i.test(model);
}

/**
 * Models that take only text, measured on the real API: GLM-5.2/5.3 and qwen3.7-max refuse an
 * image with HTTP 400, and deepseek-v4-pro ignores it without any error (the model answers as if
 * nothing had been sent). Exact versions only: the vision variants (`glm-5.2v`) and the
 * neighbours (`qwen3.7-plus`, `deepseek-v4.1-flash`, `glm-5.4`) do see images.
 */
export function isTextOnlyModel(model: string): boolean {
  return /(?:^|\/)(?:glm-5\.[23]|qwen3\.7-max|deepseek-v4-pro)(?:-\d{4,8})?$/i.test(model.trim());
}

/** Qwen3-VL models: video input on SiliconFlow too, without the Qwen-Omni audio support. */
export function isQwen3VlModel(model: string): boolean {
  return /qwen3[-_.]?vl/i.test(model);
}

/** Model family by name; gateways keep the name, so this works there too. */
export function modelFamily(model: string): ModelFamily {
  if (isDeepSeekModel(model)) return "deepseek";
  if (isXiaomiMimoModel(model)) return "mimo";
  if (isQwenModel(model)) return "qwen";
  if (isGlmModel(model)) return "glm";
  return "generic";
}

/** Model family, falling back to the endpoint when the model name is generic. */
export function familyOf(baseURL: string, model = ""): ModelFamily {
  const byModel = modelFamily(model);
  if (byModel !== "generic") return byModel;
  if (isDeepSeekEndpoint(baseURL)) return "deepseek";
  if (isXiaomiMimoEndpoint(baseURL)) return "mimo";
  if (isGlmEndpoint(baseURL)) return "glm";
  // Alibaba Model Studio hosts several families and generic aliases (auto, decision-model):
  // only the model name says which family it is, so an unknown name stays generic.
  return "generic";
}

/**
 * The DeepSeek models with the 1M window: the V4 family, which is what `deepseek-flash` and
 * `deepseek-v4-pro` are on the API and `deepseek-ai/DeepSeek-V4-Pro` is on a gateway. The name is
 * all there is on a gateway, and an older `deepseek-chat`/`deepseek-r1` hosted there has a much
 * smaller window: assuming 1M for it would make the first long request be refused and the turn end
 * in an error instead of compacting.
 */
export function isDeepSeekWideWindow(model: string): boolean {
  return isDeepSeekModel(model) && /v4|flash/i.test(model);
}

/**
 * Several current models (GLM-5.4/5.3/5.3-Flash, qwen3.8-2.4t, qwen3.7-max-preview and its
 * 2026-05-17 snapshot) only think: sending an explicit disable is a 400. For those the thinking
 * parameter is left out instead. GLM-4.7 supports turn-level thinking and CAN be disabled.
 */
export function canDisableThinking(model: string): boolean {
  const name = model.toLowerCase();
  if (/glm[-_.]?5\.(4|3)/.test(name)) return false;
  if (/qwen3\.8-2\.4t|qwen3\.7-max-preview|qwen3\.7-max-2026-05-17/.test(name)) return false;
  if (/deepseek[-_.]?r1/.test(name)) return false;
  return true;
}

/** Qwen3.5-Omni has no deep thinking; sending a thinking/reasoning field is a 400. */
export function modelSupportsThinking(model: string): boolean {
  return !/qwen3\.5-omni/i.test(model);
}

/** The levels the model actually distinguishes; thinking-only models never offer "none". */
export function reasoningOptions(baseURL: string, model = ""): ReasoningLevel[] {
  const family = familyOf(baseURL, model);
  if (family === "mimo") return ["none", "high"];
  if (!modelSupportsThinking(model)) return ["none"];
  if (family === "generic") return ["none", "low", "medium", "high", "max", "ultra"];
  const levels: ReasoningLevel[] =
    reasoningEffortFor(baseURL, model, "max") !== undefined
      ? ["none", "low", "medium", "high", "max", "ultra"]
      : ["none", "high"];
  return canDisableThinking(model) ? levels : levels.filter((level) => level !== "none");
}

/** The level used when the wanted one is not offered: every provider has "high". */
export const DEFAULT_REASONING = "high" satisfies ReasoningLevel;

/** "max", "ultra" and the mapped "xhigh" exist only on some endpoints; a refusal falls back to "high". */
export function isExtendedReasoning(level: string): boolean {
  return level === "xhigh" || level === "max" || level === "ultra";
}

export function reasoningLabel(level: ReasoningLevel, baseURL: string, model = ""): string {
  if (familyOf(baseURL, model) === "mimo") return level === "none" ? "off" : "on";
  if (!modelSupportsThinking(model)) return "off";
  if (level === "none" && !canDisableThinking(model)) return "on (forçado)";
  return ({ none: "off", low: "low", medium: "med", high: "high", max: "max", ultra: "ultra" })[level];
}

/**
 * How the endpoint picks the thinking parameter:
 * - `object`: official DeepSeek/MiMo/Zhipu APIs use `thinking: { type: "enabled" | "disabled" }`;
 * - `boolean`: Alibaba Model Studio and SiliconFlow use `enable_thinking: true | false`;
 * - `none`: no family-specific thinking parameter (generic OpenAI-compatible endpoints).
 */
export type ThinkingStyle = "object" | "boolean" | "none";

export function thinkingStyle(baseURL: string, model = ""): ThinkingStyle {
  const family = familyOf(baseURL, model);
  if (family === "generic") return "none";
  if (isQwenEndpoint(baseURL) || isSiliconFlowEndpoint(baseURL)) return "boolean";
  if (family === "qwen") return "boolean";
  return "object";
}

export interface ThinkingFieldOptions {
  /** Retry of a step that spent the whole output limit thinking: force it off. */
  lowered?: boolean;
  /** False after a provider refuses `preserve_thinking`/`clear_thinking`. */
  preserveThinking?: boolean;
  /** False for one-shot summaries (compaction, sampling) that do not need the flag. */
  includePreserve?: boolean;
}

/**
 * Request fields that enable/disable thinking, and the preservation flags that keep the full
 * `reasoning_content` of earlier turns in context. Qwen and GLM only keep earlier reasoning when
 * the client returns it completely (Qwen `preserve_thinking`, GLM `clear_thinking: false`), and
 * that is also what keeps their prompt-prefix cache hit.
 */
export function thinkingFieldsFor(
  baseURL: string,
  model: string,
  reasoning: ReasoningLevel,
  opts: ThinkingFieldOptions = {}
): Record<string, unknown> {
  const family = familyOf(baseURL, model);
  if (family === "generic") return {};
  if (!modelSupportsThinking(model)) return {};
  const on = reasoning !== "none" && !opts.lowered;
  if (!on && !canDisableThinking(model)) return {};
  const style = thinkingStyle(baseURL, model);
  const preserve = on && opts.includePreserve !== false && opts.preserveThinking !== false;
  if (style === "boolean") {
    const fields: Record<string, unknown> = { enable_thinking: on };
    // Alibaba Model Studio exposes `preserve_thinking` for Qwen and `clear_thinking` for GLM.
    if (preserve && isQwenEndpoint(baseURL)) {
      if (family === "qwen" && /qwen[-_.]?4|qwen3\.(8|7|6)/i.test(model)) fields.preserve_thinking = true;
      if (family === "glm" && /glm[-_.]?5/i.test(model)) fields.clear_thinking = false;
    }
    return fields;
  }
  const thinking: Record<string, unknown> = { type: on ? "enabled" : "disabled" };
  // Z.AI accepts `thinking.clear_thinking`; older GLM models may refuse it and the retry drops it.
  if (preserve && family === "glm" && isGlmEndpoint(baseURL)) thinking.clear_thinking = false;
  return { thinking };
}

/**
 * Whether a GLM model takes `reasoning_effort` (and which endpoint allows it). Zhipu/Z.AI only
 * documents it for GLM-5.2+ (5.2, 5.3, 5.4); GLM-4.6/4.7/5/5.1 do not take it. Alibaba Model
 * Studio documents it for its GLM-5.x line; SiliconFlow only for Pro/zai-org/GLM-5.2.
 */
function glmSupportsEffort(baseURL: string, model: string): boolean {
  if (isSiliconFlowEndpoint(baseURL)) return /glm[-_.]?5\.2/i.test(model);
  if (isQwenEndpoint(baseURL)) return /glm[-_.]?5/i.test(model);
  return /glm[-_.]?5\.[234]/i.test(model);
}

/**
 * The `reasoning_effort` value to send. MiMo has only on/off and GLM-4.6/4.7/5/5.1 do not take
 * an effort; where the endpoint documents only `high`/`max` (SiliconFlow) or maps the levels
 * itself, the app levels are mapped instead of provoking a 400.
 */
export function reasoningEffortFor(baseURL: string, model: string, reasoning: ReasoningLevel): string | undefined {
  if (reasoning === "none") return undefined;
  if (!modelSupportsThinking(model)) return undefined;
  const family = familyOf(baseURL, model);
  if (family === "mimo") return undefined;
  if (family === "glm") {
    if (!glmSupportsEffort(baseURL, model)) return undefined;
    if (isSiliconFlowEndpoint(baseURL)) {
      return reasoning === "high" || reasoning === "low" || reasoning === "medium" ? "high" : "max";
    }
    // On Alibaba, glm-5.1 tops out at xhigh (max is not accepted there).
    if (isQwenEndpoint(baseURL) && /glm[-_.]?5\.1/i.test(model)) {
      if (reasoning === "max" || reasoning === "ultra") return "xhigh";
      return reasoning === "medium" ? "high" : reasoning;
    }
    if (reasoning === "ultra") return "max";
    if (reasoning === "medium") return "high";
    return reasoning;
  }
  if (family === "qwen") {
    // SiliconFlow has no reasoning_effort for Qwen (only enable_thinking/thinking_budget).
    if (isSiliconFlowEndpoint(baseURL)) return undefined;
    // Only Qwen3.8-Omni-Flash takes reasoning_effort; Qwen3-Omni-Flash uses enable_thinking
    // alone (and Qwen3.5-Omni has no deep thinking, already handled above).
    if (isQwenOmniModel(model) && !/qwen3\.8[-_.]?omni/i.test(model)) return undefined;
    // Alibaba Model Studio accepts `max` on qwen4/qwen3.8 (mapped there to xhigh), but the
    // qwen3.7/3.6/3.5 line only accepts up to `xhigh`: sending `max` returns 400.
    const top = /qwen[-_.]?4|qwen3\.8/i.test(model) ? "max" : "xhigh";
    if (reasoning === "ultra" || reasoning === "max") return top;
    return reasoning;
  }
  if (family === "deepseek") {
    if (isSiliconFlowEndpoint(baseURL)) {
      if (!isDeepSeekWideWindow(model)) return undefined;
      // SiliconFlow documents high/max; low and medium map to high, xhigh to max.
      return reasoning === "high" || reasoning === "low" || reasoning === "medium" ? "high" : "max";
    }
    // DeepSeek maps medium to high and ultra to max; sending the mapped values also works on
    // gateways (Alibaba) whose v4-pro only lists low/high/max.
    if (reasoning === "ultra") return "max";
    if (reasoning === "medium") return "high";
    return reasoning;
  }
  return reasoning;
}

export type TokenParam = "max_tokens" | "max_completion_tokens";

/**
 * Name of the output-limit parameter the endpoint documents. Xiaomi MiMo only documents
 * `max_completion_tokens`; Alibaba Model Studio deprecates `max_tokens` and recommends
 * `max_completion_tokens` (the only name that always counts thinking + response there);
 * DeepSeek, Zhipu and SiliconFlow document `max_tokens`. A provider that refuses the chosen
 * name makes the request repeat with the other one (see `llm.ts` and `one-shot.ts`).
 */
export function tokenParamFor(baseURL: string, model = ""): TokenParam {
  if (familyOf(baseURL, model) === "mimo") return "max_completion_tokens";
  if (isQwenEndpoint(baseURL)) return "max_completion_tokens";
  return "max_tokens";
}

/** Families whose assistant tool-call message must carry `reasoning_content` back. */
export function keepsToolCallReasoning(baseURL: string, model = ""): boolean {
  return familyOf(baseURL, model) !== "generic";
}

/**
 * Families whose every assistant message keeps its reasoning in the context (and therefore in
 * the cache prefix). MiMo, DeepSeek, Qwen and GLM all return `reasoning_content` and keep the
 * complete history: truncating or dropping it breaks the preserved thinking / prompt cache.
 */
export function keepsAssistantReasoning(baseURL: string, model = ""): boolean {
  return familyOf(baseURL, model) !== "generic";
}

/** Families that return `reasoning_content` and accept it back in the history. */
export function usesReasoningContent(baseURL: string, model = ""): boolean {
  return familyOf(baseURL, model) !== "generic";
}
