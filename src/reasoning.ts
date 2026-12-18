import type { ReasoningLevel } from "./types.js";

/*
 * What each model family accepts on Alibaba Model Studio (the only supported provider), measured
 * on the real API. `llm.ts` still adjusts a parameter the endpoint refuses, for models released
 * after this list (see the retries in `makeRequest`).
 */

/** Families hosted by Alibaba, read from the model name. `auto` is Alibaba's own router. */
export type ModelFamily = "deepseek" | "qwen" | "glm" | "generic";

/** Alibaba's endpoints: Model Studio/DashScope of every region, workspaces and the Token Plan. */
export function isAlibabaEndpoint(baseURL: string): boolean {
  try {
    const { hostname, protocol } = new URL(baseURL);
    return protocol === "https:" && hostname.toLowerCase().endsWith(".aliyuncs.com");
  } catch {
    return false;
  }
}

/** `auto` takes the same parameters as the Qwen models. */
function isAutoModel(model: string): boolean {
  return model.trim().toLowerCase() === "auto";
}

export function modelFamily(model: string): ModelFamily {
  if (/deepseek/i.test(model)) return "deepseek";
  if (/qwen/i.test(model) || isAutoModel(model)) return "qwen";
  if (/glm/i.test(model)) return "glm";
  return "generic";
}

/** Qwen-Omni models accept audio and video. */
export function isQwenOmniModel(model: string): boolean {
  return /qwen/i.test(model) && /omni/i.test(model);
}

/** Models that take video files (`video_url`) even without "omni" in the name. */
export function isVideoModel(model: string): boolean {
  return isAutoModel(model) || /qwen[-_.]?4|qwen3\.(5|6|7|8)|qwen3[-_.]?vl|qwen3[-_.]?omni|glm-5\.4/i.test(model);
}

/**
 * Models that take only text: GLM-5.2/5.3 and qwen3.7-max refuse an image with HTTP 400, and
 * deepseek-v4-pro/v4-flash ignore it without any error (the model answers as if nothing had been
 * sent, or makes up a colour). Exact versions only: the neighbours (`qwen3.7-plus`,
 * `deepseek-v4.1-flash`, `glm-5.4`) do see images.
 */
export function isTextOnlyModel(model: string): boolean {
  return /(?:^|\/)(?:glm-5\.[23]|qwen3\.7-max|deepseek-v4-(?:pro|flash))(?:-\d{4,8})?$/i.test(model.trim());
}

/**
 * Some models only think (GLM-5.4/5.3, qwen3.8-2.4t, qwen3.7-max-preview and its 2026-05-17
 * snapshot): sending an explicit disable is a 400, so the parameter is left out instead.
 */
export function canDisableThinking(model: string): boolean {
  return !/glm[-_.]?5\.(4|3)|qwen3\.8-2\.4t|qwen3\.7-max-preview|qwen3\.7-max-2026-05-17|deepseek[-_.]?r1/i.test(model);
}

/** Qwen3.5-Omni has no deep thinking; sending a thinking/reasoning field is a 400. */
export function modelSupportsThinking(model: string): boolean {
  return !/qwen3\.5-omni/i.test(model);
}

/** The levels the model actually distinguishes; thinking-only models never offer "none". */
export function reasoningOptions(model = ""): ReasoningLevel[] {
  if (!modelSupportsThinking(model)) return ["none"];
  const levels: ReasoningLevel[] =
    reasoningEffortFor(model, "max") !== undefined ? ["none", "low", "medium", "high", "max", "ultra"] : ["none", "high"];
  return canDisableThinking(model) ? levels : levels.filter((level) => level !== "none");
}

/** The level used when the wanted one is not offered: every model has "high". */
export const DEFAULT_REASONING = "high" satisfies ReasoningLevel;

/** "max" and "xhigh" exist only on some models; a refusal falls back to "high". */
export function isExtendedReasoning(level: string): boolean {
  return level === "xhigh" || level === "max" || level === "ultra";
}

export function reasoningLabel(level: ReasoningLevel, model = ""): string {
  if (!modelSupportsThinking(model)) return "off";
  if (level === "none" && !canDisableThinking(model)) return "on (forçado)";
  return ({ none: "off", low: "low", medium: "med", high: "high", max: "max", ultra: "ultra" })[level];
}

export interface ThinkingFieldOptions {
  /** Retry of a step that spent the whole output limit thinking: force it off. */
  lowered?: boolean;
  /** False after the endpoint refuses `preserve_thinking`/`clear_thinking`. */
  preserveThinking?: boolean;
  /** False for one-shot summaries (compaction, sampling) that do not need the flag. */
  includePreserve?: boolean;
}

/**
 * `enable_thinking`, and the flags that keep the full `reasoning_content` of earlier turns in
 * context (`preserve_thinking` for Qwen, `clear_thinking: false` for GLM), which is also what keeps
 * the prompt-prefix cache hit. An unknown model gets none of them.
 */
export function thinkingFieldsFor(model: string, reasoning: ReasoningLevel, opts: ThinkingFieldOptions = {}): Record<string, unknown> {
  const family = modelFamily(model);
  if (family === "generic" || !modelSupportsThinking(model)) return {};
  const on = reasoning !== "none" && !opts.lowered;
  if (!on && !canDisableThinking(model)) return {};
  const fields: Record<string, unknown> = { enable_thinking: on };
  if (on && opts.includePreserve !== false && opts.preserveThinking !== false) {
    if (isAutoModel(model) || /qwen[-_.]?4|qwen3\.(8|7|6)/i.test(model)) fields.preserve_thinking = true;
    if (family === "glm" && /glm[-_.]?5/i.test(model)) fields.clear_thinking = false;
  }
  return fields;
}

/**
 * The `reasoning_effort` value to send: the endpoint answers 400 to a level the model does not
 * list, so the app levels are mapped to the closest one it takes. No model lists "ultra".
 */
export function reasoningEffortFor(model: string, reasoning: ReasoningLevel): string | undefined {
  if (reasoning === "none" || !modelSupportsThinking(model)) return undefined;
  const top = reasoning === "max" || reasoning === "ultra";
  switch (modelFamily(model)) {
    case "glm":
      if (!/glm[-_.]?5/i.test(model)) return undefined;
      // glm-5.4/5.3 list only low/high/max; glm-5.1 tops out at xhigh.
      if (top) return /glm[-_.]?5\.1/i.test(model) ? "xhigh" : "max";
      return reasoning === "medium" ? "high" : reasoning;
    case "qwen":
      // Qwen3-Omni-Flash uses enable_thinking alone; only Qwen3.8-Omni-Flash takes an effort.
      if (isQwenOmniModel(model) && !/qwen3\.8[-_.]?omni/i.test(model)) return undefined;
      // The qwen3.7/3.6/3.5 line stops at xhigh.
      if (top) return isAutoModel(model) || /qwen[-_.]?4|qwen3\.8/i.test(model) ? "max" : "xhigh";
      return reasoning;
    case "deepseek":
      if (top) return "max";
      return reasoning === "medium" ? "high" : reasoning;
    default:
      return reasoning;
  }
}

/**
 * Whether every assistant message keeps its `reasoning_content` in the history and sends it back:
 * dropping or cutting it breaks the preserved thinking and the prompt cache.
 */
export function keepsReasoning(model = ""): boolean {
  return modelFamily(model) !== "generic";
}
