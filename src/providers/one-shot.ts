/**
 * One-shot Chat Completions requests (provider check, MCP sampling, semantic compaction):
 * a single model call that adjusts the optional parameters a gateway refuses instead of failing.
 * The streaming loop in `llm.ts` keeps the same adjustments in its own state so they last for
 * the remaining steps of a turn; see `adjustOneShotParams` for the shared rules.
 */
import { reasoningEffortFor, thinkingFieldsFor, tokenParamFor } from "../reasoning.js";
import type { ReasoningLevel } from "../types.js";
import {
  isMaxCompletionTokensParameterRejection,
  isMaxTokensParameterRejection,
  isPreserveThinkingRejection,
  isReasoningEffortRejection,
  isThinkingParameterRejection,
} from "./errors.js";

export interface OneShotRequestOptions {
  baseURL: string;
  model: string;
  /** Reasoning level a real turn would use; `none` for sampling and compaction. */
  reasoning: ReasoningLevel;
  maxTokens: number;
  /** Send `preserve_thinking`/`clear_thinking`; false for one-shot requests that do not need it. */
  includePreserve?: boolean;
  /** Send `reasoning_effort`; false on a generic endpoint (the provider check only tests the families). */
  includeEffort?: boolean;
}

export type OneShotTokenParam = "max_tokens" | "max_completion_tokens";
export type OneShotAdjustment = "reasoning" | "max_completion_tokens" | "max_tokens";

export interface OneShotParamsState {
  params: Record<string, unknown>;
  tokenParam: OneShotTokenParam;
  maxTokens: number;
  /** Adjustments already applied, for the note shown by the provider check. */
  adjustments: OneShotAdjustment[];
  switchedToCompletion: boolean;
  switchedBack: boolean;
}

/** Reasoning parameters a gateway may refuse independently of the prompt; removed together. */
const REASONING_KEYS = ["thinking", "enable_thinking", "preserve_thinking", "clear_thinking", "reasoning_effort", "thinking_budget"];

export function initialOneShotParams(opts: OneShotRequestOptions): OneShotParamsState {
  const tokenParam = tokenParamFor(opts.baseURL, opts.model);
  const params: Record<string, unknown> = {
    [tokenParam]: opts.maxTokens,
    ...thinkingFieldsFor(opts.baseURL, opts.model, opts.reasoning, { includePreserve: opts.includePreserve === true }),
  };
  if (opts.includeEffort !== false) {
    const effort = reasoningEffortFor(opts.baseURL, opts.model, opts.reasoning);
    if (effort) params.reasoning_effort = effort;
  }
  return {
    params,
    tokenParam,
    maxTokens: opts.maxTokens,
    adjustments: [],
    switchedToCompletion: tokenParam === "max_completion_tokens",
    switchedBack: false,
  };
}

/**
 * Applies the retry a refused parameter asks for, at most once per adjustment. Returns false when
 * the failure is not a parameter this helper knows how to remove or rename.
 */
export function adjustOneShotParams(state: OneShotParamsState, err: unknown): boolean {
  const hasReasoning = REASONING_KEYS.some((key) => key in state.params);
  if (
    hasReasoning &&
    (isThinkingParameterRejection(err) || isPreserveThinkingRejection(err) || isReasoningEffortRejection(err))
  ) {
    for (const key of REASONING_KEYS) delete state.params[key];
    state.adjustments.push("reasoning");
    return true;
  }
  if (state.tokenParam === "max_tokens" && !state.switchedToCompletion && isMaxTokensParameterRejection(err)) {
    delete state.params.max_tokens;
    state.params.max_completion_tokens = state.maxTokens;
    state.tokenParam = "max_completion_tokens";
    state.switchedToCompletion = true;
    state.adjustments.push("max_completion_tokens");
    return true;
  }
  if (
    state.tokenParam === "max_completion_tokens" &&
    !state.switchedBack &&
    isMaxCompletionTokensParameterRejection(err)
  ) {
    delete state.params.max_completion_tokens;
    state.params.max_tokens = state.maxTokens;
    state.tokenParam = "max_tokens";
    state.switchedBack = true;
    state.adjustments.push("max_tokens");
    return true;
  }
  return false;
}

/** What the provider check reports about the adjustments a gateway forced. */
export function oneShotNote(state: OneShotParamsState): string {
  const notes: string[] = [];
  if (state.adjustments.includes("reasoning")) {
    notes.push(" O provedor recusa os parâmetros de raciocínio (`thinking`/`enable_thinking`/`reasoning_effort`): o agente repete o pedido sem eles.");
  }
  if (state.adjustments.includes("max_completion_tokens")) {
    notes.push(" O provedor exige `max_completion_tokens` no lugar de `max_tokens`: o agente usa esse nome.");
  }
  if (state.adjustments.includes("max_tokens")) {
    notes.push(" O provedor não aceita `max_completion_tokens`: o agente usa `max_tokens`.");
  }
  return notes.join("");
}

const MAX_ONE_SHOT_ATTEMPTS = 8;

/** Runs `send` with the current parameters, adjusting and retrying on a refused parameter. */
export async function withOneShotFallback<T>(
  state: OneShotParamsState,
  send: (params: Record<string, unknown>) => Promise<T>
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send({ ...state.params });
    } catch (err) {
      if (attempt >= MAX_ONE_SHOT_ATTEMPTS || !adjustOneShotParams(state, err)) throw err;
    }
  }
}
