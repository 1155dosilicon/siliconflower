/**
 * One-shot requests (provider check, MCP sampling, semantic compaction): a single
 * model call that drops the reasoning parameters a model refuses instead of failing. The streaming
 * loop in `llm.ts` keeps its own state, so the adjustments last for the remaining steps of a turn.
 */
import { reasoningEffortFor, thinkingFieldsFor } from "../reasoning.js";
import type { ReasoningLevel } from "../types.js";
import { isReasoningEffortRejection, isThinkingParameterRejection } from "./errors.js";

export interface OneShotRequestOptions {
  model: string;
  /** Reasoning level a real turn would use; `none` for sampling and compaction. */
  reasoning: ReasoningLevel;
  maxTokens: number;
  /** Send `output_config.effort`; false for a model outside the known families (provider check). */
  includeEffort?: boolean;
}

export interface OneShotParams {
  max_tokens: number;
  thinking?: { type: "enabled" | "disabled" };
  output_config?: { effort: string };
}

export interface OneShotParamsState {
  params: OneShotParams;
  /** The model refused the reasoning parameters, and they were removed. */
  reasoningDropped: boolean;
}

/** Reasoning parameters a model may refuse independently of the prompt; removed together. */
const REASONING_KEYS = ["thinking", "output_config"] as const;

export function initialOneShotParams(opts: OneShotRequestOptions): OneShotParamsState {
  const params: OneShotParams = { max_tokens: opts.maxTokens, ...thinkingFieldsFor(opts.model, opts.reasoning) };
  if (opts.includeEffort !== false) {
    const effort = reasoningEffortFor(opts.model, opts.reasoning);
    if (effort) params.output_config = { effort };
  }
  return { params, reasoningDropped: false };
}

/**
 * Removes the reasoning parameters when the failure is about them. Returns false when there is
 * nothing left to remove or the failure is something else.
 */
export function adjustOneShotParams(state: OneShotParamsState, err: unknown): boolean {
  if (!REASONING_KEYS.some((key) => key in state.params)) return false;
  if (!isThinkingParameterRejection(err) && !isReasoningEffortRejection(err)) return false;
  for (const key of REASONING_KEYS) delete state.params[key];
  state.reasoningDropped = true;
  return true;
}

/** What the provider check reports about a refused parameter. */
export function oneShotNote(state: OneShotParamsState): string {
  return state.reasoningDropped
    ? " O modelo recusa os parâmetros de raciocínio (`thinking`/`output_config.effort`): o agente repete o pedido sem eles."
    : "";
}

/** Runs `send` with the current parameters, adjusting and retrying on a refused parameter. */
export async function withOneShotFallback<T>(
  state: OneShotParamsState,
  send: (params: OneShotParams) => Promise<T>
): Promise<T> {
  try {
    return await send({ ...state.params });
  } catch (err) {
    if (!adjustOneShotParams(state, err)) throw err;
    return send({ ...state.params });
  }
}
