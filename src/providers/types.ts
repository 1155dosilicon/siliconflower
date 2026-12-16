import type { AppConfig, ChatMessage, McpTool, ProviderId, ReasoningLevel, StreamEvent } from "../types.js";

export type { ProviderId };
export { PROVIDER_IDS } from "../types.js";

export interface PendingToolCall {
  id: string;
  name: string;
  args: string;
}

/** What one model step produced once its stream ended. */
export interface StepResult {
  /** Text written in this step (without the separator added before it). */
  content: string;
  /** Reasoning written in this step. */
  thinking: string;
  toolCalls: PendingToolCall[];
  /** Normalized to the OpenAI vocabulary: "stop", "tool_calls", "length" or null. */
  finishReason: string | null;
  /** Anthropic thinking signature, kept with the assistant tool-call message (tool loops). */
  thinkingSignature?: string;
}

export interface ProviderStepRequest {
  config: AppConfig;
  model: string;
  /** System prompt override; defaults to config.system. */
  system?: string;
  /** Full API history (already compressed to the token budget). */
  messages: ChatMessage[];
  tools: McpTool[];
  reasoning: ReasoningLevel;
  /** Ceiling for the output of this step. */
  outputLimit: number;
  signal?: AbortSignal;
  /** Text/reasoning already written before this step (for the blank-line separator). */
  priorContent?: string;
  priorThinking?: string;
  /** Called with the usage of the step, so the turn budget can add it. */
  onUsage?: (promptTokens: number, completionTokens: number, cachedTokens: number) => void;
}

export interface ProviderAdapter {
  id: ProviderId;
  /**
   * Streams one step: yields public events (`text`, `thinking`, `usage`, `retry`) and returns the
   * text, reasoning and tool calls of the step. Retries (rate limit, dropped connection, refused
   * media) happen here; a context overflow throws ContextOverflowError for the caller to shrink
   * the history and try again.
   */
  streamStep(req: ProviderStepRequest): AsyncGenerator<StreamEvent, StepResult>;
}
