import OpenAI from "openai";
import { log } from "./logger.js";
import { askAfterMinutes, askAfterSteps, askAfterTokens, knownSecrets, redactKnownSecrets } from "./config.js";
import {
  MIN_HISTORY_TOKENS,
  buildCompactionTranscript,
  buildSummaryMessage,
  compressHistory,
  contextBudget,
  estimateTokens,
  needsSemanticCompaction,
  processToolOutput,
  splitHistoryForCompaction,
} from "./context.js";
import { LoopGuard, TurnBudget, describeLimit, limitHeader, wrapUpPrompt, type LimitHit } from "./turn-limits.js";
import type { AppConfig, ChatMessage, MediaAttachment, McpTool, ReasoningLevel, StreamEvent, TodoItem, ToolResult } from "./types.js";
import { isConcurrencySafeTool } from "./tool-policy.js";
import { resolveMcpToolName } from "./mcp.js";
import {
  DEFAULT_REASONING,
  familyOf,
  keepsAssistantReasoning,
  keepsToolCallReasoning,
  reasoningEffortFor,
  thinkingFieldsFor,
  isDeepSeekModel,
  isDeepSeekEndpoint,
  isExtendedReasoning,
  isXiaomiMimoEndpoint,
  tokenParamFor,
  usesReasoningContent,
} from "./reasoning.js";
import { hasMediaData, mediaNote, pruneMedia, rejectMedia } from "./services/media.js";
import { configForRole } from "./providers/profiles.js";
import { buildOpenAIMessages, buildOpenAITools } from "./providers/openai-chat.js";
import { maxOutputFor } from "./providers/catalog.js";
import {
  describeApiError,
  connectFailureReason,
  htmlErrorSummary,
  isConnectionDrop,
  isOutOfBalance,
  isContextOverflow,
  isMaxCompletionTokensParameterRejection,
  isMaxTokensParameterRejection,
  isOutputLimitRejection,
  isPayloadRejection,
  isPreserveThinkingRejection,
  isReasoningContentRejection,
  isReasoningEffortRejection,
  isThinkingParameterRejection,
  isTransientFailure,
  retryAfterMs,
} from "./providers/errors.js";
import {
  STREAM_CONNECT_TIMEOUT_MS,
  withConnectTimeout,
  withIdleTimeout,
} from "./providers/http.js";
import { initialOneShotParams, withOneShotFallback } from "./providers/one-shot.js";

export { buildOpenAIMessages, buildOpenAITools } from "./providers/openai-chat.js";
export type { BuildMessagesOptions } from "./providers/openai-chat.js";
export { keepsToolCallReasoning } from "./reasoning.js";
export { isConnectionDrop, isContextOverflow } from "./providers/errors.js";
export { withIdleTimeout, STREAM_IDLE_TIMEOUT_MS } from "./providers/http.js";

export interface ChatOptions {
  config: AppConfig;
  messages: ChatMessage[];
  tools: McpTool[];
  /**
   * Re-read before every step: deferred MCP tools activated during the turn must reach the
   * next request (mcp_activate_tool) without waiting for a new user message.
   */
  getTools?: () => McpTool[];
  reasoning: ReasoningLevel;
  executeTool: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
  signal?: AbortSignal;
  /** Current plan (`todowrite`), carried into the compaction note so it survives a cut history. */
  plan?: TodoItem[];
  /**
   * Asked when the turn reaches a limit (`askAfterSteps`, `askAfterTokens`, `askAfterMinutes`)
   * or looks stuck in a loop: true goes on. Without it (subagents, `run` without a terminal),
   * nobody could answer: the turn ends there with a summary written without tools.
   */
  confirmContinue?: (hit: LimitHit) => Promise<boolean>;
  /**
   * Messages typed by the user while this turn is running (steering). Drained at the next
   * step, so the model adjusts course without the turn having to end.
   */
  takeSteering?: () => string[];
}

export async function* streamChat(opts: ChatOptions): AsyncGenerator<StreamEvent> {
  try {
    yield* streamOpenAI(opts);
  } catch (err) {
    if (isCancellation(err, opts.signal)) throw err;
    void log("error", `streamChat: ${describeApiError(err)}`);
    yield { type: "error", message: enrichError(err, opts.config) };
  }
}

/**
 * Whether the error is the user's cancel. Only the turn's signal says so: a network failure
 * whose text has "aborted" in it ("connection aborted by peer") is an error to show.
 */
export function isCancellation(err: unknown, signal?: AbortSignal): boolean {
  if (signal) return signal.aborted;
  return err instanceof Error && err.name === "AbortError";
}

export function enrichError(err: unknown, config: AppConfig): string {
  const e = err as { message?: string; status?: number; status_code?: number; error?: { message?: string } };
  const status = e?.status ?? e?.status_code;
  const raw = e?.error?.message ?? e?.message ?? String(err);
  const unreachable = connectFailureReason(err);
  const inner = unreachable
    ? `Sem conexão com o provedor: ${unreachable}`
    : isConnectionDrop(err)
      ? `A conexão com o provedor caiu antes do fim da resposta (${raw.slice(0, 80).split(/[:.]/)[0]})`
      : err instanceof SyntaxError
        ? `O provedor enviou uma resposta inválida (${raw})`
        : htmlErrorSummary(raw) ?? raw;
  const hint = isOutOfBalance(err)
    ? " - sem saldo: confira os créditos no painel do provedor."
    : status === 404
      ? ' - confira o baseURL e o nome do modelo. SiliconFlow (https://api.siliconflow.cn/v1), Alibaba Model Studio e outros provedores compatíveis com OpenAI usam um baseURL terminado em "/v1".'
      : status === 401
        ? " - a chave de API é inválida ou venceu: rode `siliconflower config` para trocar."
        : status === 429
          ? " - limite de uso do provedor: espere um pouco; se continuar, confira o saldo e a cota no painel."
          : status !== undefined && status >= 500
            ? " - falha do lado do provedor: tente de novo em alguns minutos."
            : "";
  return `[${config.model}] ${inner}${status ? ` (HTTP ${status})` : ""}${hint}`;
}

/* ----------------------------- OpenAI-compatible ----------------------------- */

// Enough for a large file in one call, even with reasoning on. A higher value only makes a
// runaway response cost more: 16k tokens already took 4.5 minutes on MiMo.
const MAX_OUTPUT_TOKENS = 32768;
// Models and providers with a smaller cap reject the value above instead of clamping it.
const FALLBACK_OUTPUT_TOKENS = 16384;
/**
 * The documented ceiling of the DeepSeek V4 models: 384K of output. Asking for less only splits
 * large files in pieces; a generation that would pass the window still ends at the context limit.
 */
const DEEPSEEK_MAX_OUTPUT_TOKENS = 393_216;
/**
 * The output limit for this provider: 393216 tokens (the 384K ceiling of DeepSeek V4) whenever
 * the model is theirs, on their API or on a gateway that hosts it; 32768 everywhere else.
 * Asking for less only makes a large file arrive in pieces. A provider with a smaller cap
 * refuses the value, and the request is repeated with a smaller one.
 *
 * `thinking` selects the documented ceiling when it differs: qwen4-max allows 262144 output
 * tokens with thinking on and 131072 with it off (the caller passes whether the request keeps
 * thinking enabled).
 */
export function outputBudget(baseURL: string, model = "", thinking = true): number {
  if (isDeepSeekEndpoint(baseURL) || isDeepSeekModel(model)) return DEEPSEEK_MAX_OUTPUT_TOKENS;
  // Catalog models (Qwen, GLM, MiMo...) have their own documented output ceiling.
  return maxOutputFor(model, { thinking }) ?? MAX_OUTPUT_TOKENS;
}
// Keeps room for the conversation even when many MCP tools fill most of the context budget.
// (MIN_HISTORY_TOKENS lives in context.ts so the session can compute the same budget.)
/** How many read-only tool calls of one step run at the same time. */
export const PARALLEL_TOOL_LIMIT = 6;
/** How many semantic compactions one turn may trigger (protects against a runaway loop). */
const MAX_SEMANTIC_COMPACTIONS_PER_TURN = 8;

/**
 * Summarizes older messages into the structured report used by semantic compaction
 * (objetivo, decisões, arquivos modificados, testes, pendências). Returns undefined when the
 * provider refuses the request: the caller falls back to the deterministic compaction.
 */
export interface SummarizeHistoryOptions {
  config: AppConfig;
  messages: ChatMessage[];
  plan?: TodoItem[];
  /** Token budget for the transcript sent to the summarizing call. */
  inputBudget?: number;
  signal?: AbortSignal;
  /** Usage of the summarizing request, so its tokens can enter the turn budget and costs. */
  onUsage?: (promptTokens: number, completionTokens: number, cachedTokens?: number) => void;
}

const SUMMARY_SYSTEM_PROMPT = `Você resume conversas entre um usuário e um agente de programação. Escreva em português do Brasil, de forma técnica e concisa (no máximo ~700 palavras). Não invente nada que não esteja na conversa: o resumo substitui as mensagens antigas no contexto do agente.`;
const SUMMARY_INSTRUCTION = `Resuma a conversa abaixo como contexto para o agente continuar o trabalho. Use exatamente estas seções, omitindo uma seção apenas se não houver nada para ela:

## Objetivo
## Decisões
## Arquivos modificados
## Testes
## Pendências

Liste caminhos de arquivo e comandos quando aparecerem na conversa. Destaque o que ainda falta fazer.`;

export async function summarizeHistory(opts: SummarizeHistoryOptions): Promise<string | undefined> {
  const { messages, signal } = opts;
  const config = configForRole(opts.config, "compaction");
  if (!messages.length) return undefined;
  try {
    const context = contextBudget(config.contextTokens, config.model);
    const summaryTokens = Math.min(4096, Math.max(512, Math.floor(context * 0.2)));
    // Leave room for the instruction, the summary output and a safety margin.
    const inputBudget = Math.max(1000, Math.min(opts.inputBudget ?? 60_000, context - summaryTokens - 1500));
    const bounded = compressHistory(messages, inputBudget, { plan: opts.plan });
    const transcript = buildCompactionTranscript(bounded);
    const transcriptMessage = `${SUMMARY_INSTRUCTION}\n\n--- INÍCIO DA CONVERSA ---\n${transcript}\n--- FIM DA CONVERSA ---`;
    const client = new OpenAI({ baseURL: config.baseURL, apiKey: config.apiKey, maxRetries: 0 });
    // The Chinese families accept the same thinking-disable field as a real turn; a summary
    // does not need reasoning (a model that cannot disable it is left to its default). A gateway
    // that refuses that field or the token name is retried with the adjustment.
    const state = initialOneShotParams({
      baseURL: config.baseURL,
      model: config.model,
      reasoning: "none",
      maxTokens: summaryTokens,
      includePreserve: false,
    });
    const res = await withOneShotFallback(state, (params) =>
      client.chat.completions.create(
        {
          model: config.model,
          messages: [
            { role: "system", content: SUMMARY_SYSTEM_PROMPT },
            { role: "user", content: transcriptMessage },
          ],
          stream: false,
          ...params,
        } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
        { signal }
      )
    );
    if (res.usage) {
      const prompt = res.usage.prompt_tokens ?? 0;
      const completion = res.usage.completion_tokens ?? Math.max(0, (res.usage.total_tokens ?? 0) - prompt);
      opts.onUsage?.(prompt, completion, cachedInputTokens(res.usage));
    }
    const text = res.choices?.[0]?.message?.content?.trim();
    if (!text) {
      void log("warn", "Compactação semântica: o modelo não escreveu resumo; usando a compactação determinística");
      return undefined;
    }
    return text;
  } catch (err) {
    if (signal?.aborted || isCancellation(err, signal)) return undefined;
    void log("warn", `Compactação semântica falhou; usando a compactação determinística: ${describeApiError(err)}`);
    return undefined;
  }
}

/**
 * The share of the input the provider served from its prompt cache. OpenAI reports it in
 * `prompt_tokens_details.cached_tokens` (a hit inside `prompt_tokens`); DeepSeek in
 * `prompt_cache_hit_tokens` (a count beside `prompt_tokens`). Providers that report neither
 * get 0, and the whole input is priced as new.
 */
function cachedInputTokens(usage: {
  prompt_tokens_details?: { cached_tokens?: number | null } | null;
  prompt_cache_hit_tokens?: number | null;
}): number {
  const openai = usage.prompt_tokens_details?.cached_tokens;
  if (typeof openai === "number" && openai > 0) return openai;
  const deepseek = usage.prompt_cache_hit_tokens;
  return typeof deepseek === "number" && deepseek > 0 ? deepseek : 0;
}

const GENERIC_RETRY_DELAY_MS = 1000;

/**
 * Xiaomi MiMo sometimes answers a valid request with HTTP 400 and only "Request failed"
 * (the same request works right after). Any 400 that explains itself is a real error.
 */
function isGenericRejection(err: unknown): boolean {
  const e = err as { status?: number; error?: { message?: string } };
  return e?.status === 400 && /^request failed\.?$/i.test(e.error?.message?.trim() ?? "");
}

/** Null when the arguments are not a JSON object: usually a response cut off mid tool call. */
function parseToolArgs(raw: string): Record<string, unknown> | null {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function invalidArgsMessage(name: string, finishReason: string | null, outputLimit: number): string {
  if (finishReason === "length") {
    return `Nada foi executado: a resposta atingiu o limite de ${outputLimit} tokens de saída e os argumentos de ${name} foram cortados. Refaça em partes menores: escreva o arquivo com a primeira parte e acrescente o restante em chamadas separadas com edit_file.`;
  }
  // The stream ended without a finish_reason: the arguments may have been correct so far.
  if (finishReason === null) {
    return `Nada foi executado: a resposta foi interrompida antes do fim (o provedor ou a conexão encerrou o stream) e os argumentos de ${name} ficaram incompletos. Repita a chamada.`;
  }
  return `Nada foi executado: os argumentos de ${name} não são um objeto JSON válido. Corrija e tente de novo.`;
}

/**
 * The provider's limit on the request size counts against an estimate: the history is cut in half
 * and sent again, at most this many times. Three halvings take 800K down to 100K, which is under
 * the smallest window a DeepSeek gateway model may have: a reachable size, not a failed turn.
 */
const CONTEXT_OVERFLOW_SHRINK = 0.5;
const MAX_CONTEXT_OVERFLOW_RETRIES = 3;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Abortado", "AbortError");
}

/** Result of the calls of a step that never ran: every call needs one, or the history is invalid. */
export const NOT_RUN_AFTER_CANCEL = "Não executada: o usuário cancelou o turno antes desta chamada.";

/** An empty response (no text, no tool call) is requested again this many times. */
const EMPTY_RESPONSE_RETRIES = 2;
/** A connection that drops in the middle of a response: the step is requested again this many times. */
const STREAM_DROP_RETRIES = 2;
/** A rate limit or a provider failure: how many times the same request is sent again. */
const TRANSIENT_RETRIES = 3;
const TRANSIENT_RETRY_BASE_DELAY_MS = 1_000;
const STREAM_DROP_RETRY_DELAY_MS = 1000;

/** Waits `ms`, or less if the turn is cancelled meanwhile. */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal?.aborted) return done();
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function* streamOpenAI(opts: ChatOptions): AsyncGenerator<StreamEvent> {
  const { config, messages, tools, reasoning, executeTool, signal, confirmContinue, plan, getTools, takeSteering } = opts;
  // Retries are ours (`isTransientFailure`): the SDK's own would multiply them and ignore the
  // `Retry-After` the provider sends.
  const client = new OpenAI({ baseURL: config.baseURL, apiKey: config.apiKey, maxRetries: 0 });
  const secrets = await knownSecrets(config);
  // `let`: `getTools` refreshes it between steps when lazy MCP tools are activated.
  let apiTools = buildOpenAITools(getTools ? getTools() : tools);
  const family = familyOf(config.baseURL, config.model);
  const isXiaomiMimo = family === "mimo";
  // The official endpoints require `reasoning_content` back, so the fallback that drops the
  // field never applies to them; a gateway may refuse it and gets the request again without it.
  const requiresReasoningBack = isDeepSeekEndpoint(config.baseURL) || isXiaomiMimoEndpoint(config.baseURL);
  // All four families keep the reasoning of every assistant message (MiMo's docs recommend
  // keeping the whole history; the others need it for preserved thinking/prefix cache).
  let keepAssistantReasoning = keepsAssistantReasoning(config.baseURL, config.model);
  let echoReasoning = usesReasoningContent(config.baseURL, config.model);
  // The assistant message of a tool-call step stores the reasoning where the provider needs it
  // back (the Chinese families, on the API or through a gateway).
  const storeToolCallReasoning = keepsToolCallReasoning(config.baseURL, config.model);
  // A gateway that hosts one of these models may reject `thinking`/`enable_thinking` or the
  // preservation flag: each one is dropped on its own instead of failing the request.
  // Declared outside the step loop so the adjustment is kept for the following steps.
  let sendThinking = family !== "generic";
  let preserveThinking = true;
  let effort = reasoningEffortFor(config.baseURL, config.model, reasoning);
  let effortReduced = false;
  let supportsEffort = true;
  let outputLimit = outputBudget(config.baseURL, config.model, reasoning !== "none");
  let tokenParam = tokenParamFor(config.baseURL, config.model);
  // Once a step tried a token-parameter name and the gateway refused it, there is no point
  // sending it again; the adjustment is kept for the following steps.
  let triedCompletion = tokenParam === "max_completion_tokens";
  let triedMaxTokens = tokenParam === "max_tokens";

  // `history` is the full conversation; `turn` collects only the messages produced in this
  // call (assistant tool calls, tool results, final answer) so the caller can persist them.
  // The history is re-compacted before every request: a long tool loop can otherwise grow
  // far beyond the context budget.
  const history: ChatMessage[] = [...messages];
  // The system prompt and the tool schemas are sent in every request and use the same budget.
  // `let`: a provider that refuses the size makes the next request fit a smaller window.
  let historyBudget = Math.max(
    MIN_HISTORY_TOKENS,
    contextBudget(config.contextTokens, config.model) - estimateTokens(config.system ?? "") - estimateTokens(JSON.stringify(apiTools))
  );
  const turn: ChatMessage[] = [];
  let finalContent = "";
  let finalThinking = "";
  // Semantic compaction (LLM summary) replaces older turns when the history nears the budget.
  // A failed summary falls back to the deterministic compressHistory for the rest of the turn.
  let semanticFailed = false;
  let semanticCompacted = false;
  let semanticAttempts = 0;
  const doneEvent = (content: string, reasoningText: string): StreamEvent => ({
    type: "done",
    content,
    reasoning: reasoningText,
    messages: turn,
    ...(semanticCompacted ? { history } : {}),
  });
  const budget = new TurnBudget(
    {
      steps: askAfterSteps(config.askAfterSteps),
      tokens: askAfterTokens(config.askAfterTokens),
      minutes: askAfterMinutes(config.askAfterMinutes),
    },
    () => Date.now(),
    config.tokenWeights
  );
  const loops = new LoopGuard();
  /** Set by the loop guard during a step: the turn stops (or asks) before the next one. */
  let loopStop: string | undefined;

  void log("info", `LLM request: model=${config.model}, tools=${apiTools.length}, reasoning=${reasoning}`);

  /** Text written before what comes next, separated from it by a blank line. */
  function* appendText(text: string): Generator<StreamEvent> {
    const sep = finalContent && !finalContent.endsWith("\n") ? "\n\n" : "";
    finalContent += sep + text;
    yield { type: "text", text: sep + text };
  }

  /**
   * The last request of a turn stopped at a limit, with nobody to ask: no tools, only a report
   * of what was done and what is left, so whoever called gets something to work with. If it
   * fails, the turn still ends with the note saying where it stopped.
   */
  async function* wrapUp(hit: LimitHit): AsyncGenerator<StreamEvent> {
    const header = limitHeader(hit);
    yield* appendText(`${header}\n\n`);
    const request = buildOpenAIMessages(
      config,
      [
        ...compressHistory(pruneMedia(history), historyBudget, {
          keepToolCallReasoning: isXiaomiMimo,
          keepAssistantReasoning,
          plan,
        }),
        { role: "user", content: wrapUpPrompt(hit) },
      ],
      { echoReasoning }
    );
    let summary = "";
    let failure = "";
    // tool_choice "none" keeps the request equal to the earlier ones (prompt cache); a provider
    // that refuses it gets the request again without tools.
    for (let withTools = apiTools.length > 0; ; withTools = false) {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (signal?.aborted) controller.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const stream = await withConnectTimeout(
          client.chat.completions.create(
            {
              model: config.model,
              messages: request,
              stream: true,
              [tokenParam]: outputLimit,
              stream_options: { include_usage: true },
              ...(supportsEffort && effort ? { reasoning_effort: "low" } : {}),
              // The summary does not need reasoning; a provider that cannot disable thinking
              // (forced-thinking models) simply gets no flag.
              ...(sendThinking
                ? thinkingFieldsFor(config.baseURL, config.model, "none", { includePreserve: false })
                : {}),
              ...(withTools ? { tools: apiTools, tool_choice: "none" } : {}),
            } as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
            { signal: controller.signal }
          ),
          signal,
          () => controller.abort()
        );
        const chunks = withIdleTimeout(stream as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>, signal, () => controller.abort());
        for await (const chunk of chunks) {
          if (chunk.usage) {
            const prompt = chunk.usage.prompt_tokens ?? 0;
            const completion = chunk.usage.completion_tokens ?? Math.max(0, (chunk.usage.total_tokens ?? 0) - prompt);
            const cached = cachedInputTokens(chunk.usage);
            budget.addUsage(prompt, completion, cached);
            yield {
              type: "usage",
              totalTokens: chunk.usage.total_tokens,
              promptTokens: chunk.usage.prompt_tokens,
              completionTokens: chunk.usage.completion_tokens,
              cachedTokens: cached,
            };
          }
          const delta = chunk.choices?.[0]?.delta as { content?: string | null; reasoning_content?: string; reasoning?: string } | undefined;
          const reasoningText = delta?.reasoning_content || delta?.reasoning;
          if (reasoningText) {
            finalThinking += reasoningText;
            yield { type: "thinking", text: reasoningText };
          }
          if (delta?.content) {
            summary += delta.content;
            finalContent += delta.content;
            yield { type: "text", text: delta.content };
          }
        }
        throwIfAborted(signal);
        break;
      } catch (err) {
        throwIfAborted(signal);
        void log("warn", `Resumo do turno parado falhou${withTools ? "; repetindo sem ferramentas" : ""}: ${describeApiError(err)}`);
        // Only before any text: otherwise the summary would be written twice.
        if (withTools && !summary) continue;
        failure = err instanceof Error ? err.message : String(err);
        break;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    }
    if (!summary.trim()) {
      const note = failure ? `[Não consegui escrever o resumo: ${failure}]` : "[O modelo não escreveu o resumo.]";
      summary += note;
      finalContent += note;
      yield { type: "text", text: note };
    }
    turn.push({ role: "assistant", content: `${header}\n\n${summary.trim()}` });
    history.push({ role: "assistant", content: `${header}\n\n${summary.trim()}` });
    const { reason, steps, tokens, elapsedMs, detail } = { ...hit, tokens: budget.tokens };
    yield { type: "limit", reason, steps, tokens, elapsedMs, ...(detail ? { detail } : {}) };
    yield doneEvent(finalContent, finalThinking);
  }

  // No hard step cap: a long task ends when the model answers without tools, on an error or
  // when the turn is cancelled. The history is re-compacted on every step, so it stays in
  // budget. When a budget runs out or the loop guard fires, the user is asked whether to go
  // on; with nobody to ask, the turn ends with a summary (wrapUp).
  for (let step = 0; ; step++) {
    throwIfAborted(signal);
    // Steering: messages typed while the turn runs enter the history before the next step.
    if (takeSteering) {
      for (const raw of takeSteering()) {
        const text = raw.trim();
        if (!text) continue;
        const steerMsg: ChatMessage = { role: "user", content: text, steering: true };
        history.push(steerMsg);
        turn.push(steerMsg);
        void log("info", `LLM step ${step}: ajuste do usuario injetado no turno: ${text.slice(0, 120)}`);
      }
    }
    // Semantic compaction: near 80% of the effective budget, let the model summarize the older
    // turns (goal, decisions, modified files, tests, pending work) and keep the recent ones.
    // A failure falls back to the deterministic compressHistory for the rest of the turn.
    if (
      !semanticFailed &&
      semanticAttempts < MAX_SEMANTIC_COMPACTIONS_PER_TURN &&
      needsSemanticCompaction(history, historyBudget)
    ) {
      const split = splitHistoryForCompaction(history, historyBudget);
      if (split) {
        const compactionUsages: { promptTokens: number; completionTokens: number; cachedTokens: number }[] = [];
        const summary = await summarizeHistory({
          config,
          messages: split.oldMessages,
          plan,
          inputBudget: Math.min(historyBudget, 60_000),
          signal,
          onUsage: (promptTokens, completionTokens, cachedTokens = 0) => {
            budget.addUsage(promptTokens, completionTokens, cachedTokens);
            compactionUsages.push({ promptTokens, completionTokens, cachedTokens });
          },
        });
        throwIfAborted(signal);
        for (const u of compactionUsages) {
          yield {
            type: "usage",
            promptTokens: u.promptTokens,
            completionTokens: u.completionTokens,
            totalTokens: u.promptTokens + u.completionTokens,
            cachedTokens: u.cachedTokens,
          };
        }
        if (summary) {
          history.splice(0, split.cutIndex, buildSummaryMessage(summary, split.oldMessages.length, plan));
          semanticCompacted = true;
          semanticAttempts++;
          void log("info", `LLM step ${step}: compactacao semantica (${split.oldMessages.length} mensagens resumidas)`);
          yield { type: "compact", mode: "semantic", dropped: split.oldMessages.length };
        } else {
          semanticFailed = true;
        }
      }
    }
    if (getTools) {
      const nextTools = buildOpenAITools(getTools());
      if (JSON.stringify(nextTools) !== JSON.stringify(apiTools)) {
        apiTools = nextTools;
        // A provider-forced shrink of historyBudget in this turn is kept only when no tool changed.
        historyBudget = Math.max(
          MIN_HISTORY_TOKENS,
          contextBudget(config.contextTokens, config.model) - estimateTokens(config.system ?? "") - estimateTokens(JSON.stringify(apiTools))
        );
        void log("info", `LLM step ${step}: ferramentas atualizadas (${apiTools.length})`);
      }
    }
    const hit: LimitHit | null = loopStop
      ? { reason: "loop", limit: 0, detail: loopStop, ...budget.usage() }
      : budget.exceeded();
    if (hit) {
      const goOn = confirmContinue ? await confirmContinue(hit) : false;
      throwIfAborted(signal);
      if (goOn) {
        if (hit.reason === "loop") loops.reset();
        loopStop = undefined;
        budget.extend();
      } else {
        void log("warn", `LLM step ${step}: turno parado (${hit.reason}): ${describeLimit(hit)}`);
        if (!confirmContinue) {
          yield* wrapUp(hit);
          return;
        }
        const notice = `[Turno pausado a pedido do usuário depois de ${step} passos. Envie uma mensagem para continuar ou mudar o rumo.]`;
        yield* appendText(notice);
        turn.push({ role: "assistant", content: notice });
        history.push({ role: "assistant", content: notice });
        yield { type: "limit", reason: hit.reason, steps: hit.steps, tokens: hit.tokens, elapsedMs: hit.elapsedMs, ...(hit.detail ? { detail: hit.detail } : {}) };
        yield doneEvent(finalContent, finalThinking);
        return;
      }
    }
    let content = "";
    let thinking = "";
    const pendingCalls: {
      id: string;
      name: string;
      args: string;
    }[] = [];
    let finishReason: string | null = null;
    // Set by the OpenAI-only retry with less thinking (the notice names it).
    let lowered = false;
    let argBuffersDebug = "";
    const buildRequest = () =>
      buildOpenAIMessages(
        config,
        compressHistory(pruneMedia(history), historyBudget, {
          keepToolCallReasoning: isXiaomiMimo,
          keepAssistantReasoning,
          plan,
        }),
        { echoReasoning }
      );
    let working = buildRequest();
    let argBuffers = new Map<number, { id?: string; name?: string; args: string }>();
    let toolCallChunkCount = 0;
    // What earlier steps wrote: a step requested again starts from here.
    const contentBefore = finalContent;
    const thinkingBefore = finalThinking;
    let drops = 0;
    let empties = 0;
    // The step spent the whole output limit thinking: it is requested again with less thinking.
    lowered = false;
    const thinkingField = () =>
      sendThinking
        ? thinkingFieldsFor(config.baseURL, config.model, reasoning, { lowered, preserveThinking })
        : {};
    // Whether the "less thinking" retry actually changes the request: a model that cannot
    // disable thinking (GLM-5.4/5.3, Qwen thinking-only on a gateway that has no
    // reasoning_effort) would otherwise be requested again with the exact same parameters.
    const canLowerReasoning = () => {
      if (reasoning === "none" || lowered) return false;
      if (supportsEffort && effort && effort !== "low") return true;
      if (sendThinking) {
        const next = thinkingFieldsFor(config.baseURL, config.model, reasoning, { lowered: true, preserveThinking });
        const disables =
          next.enable_thinking === false || (next.thinking as { type?: string } | undefined)?.type === "disabled";
        if (disables) return true;
      }
      return false;
    };
    let requestController: AbortController | undefined;
    let detachRequestAbort = () => {};
    const makeRequest = (withEffort: boolean) => {
      detachRequestAbort();
      requestController = new AbortController();
      if (signal?.aborted) requestController.abort();
      const onExternalAbort = () => requestController?.abort();
      signal?.addEventListener("abort", onExternalAbort, { once: true });
      detachRequestAbort = () => signal?.removeEventListener("abort", onExternalAbort);
      // After an empty response, the retry goes without reasoning_effort: with it, GLM-5.2 on
      // Alibaba sometimes writes the whole answer as thinking (10 of 36 requests; 0 of 12 without).
      const sentEffort = empties > 0 ? undefined : effort && lowered ? "low" : effort;
      const fields = thinkingField();
      // qwen4-max has a smaller output ceiling when thinking is off; the "less thinking" retry
      // may disable it, so the limit follows the request actually being sent.
      const thinkingDisabled =
        fields.enable_thinking === false || (fields.thinking as { type?: string } | undefined)?.type === "disabled";
      const requestLimit = Math.min(outputLimit, outputBudget(config.baseURL, config.model, !thinkingDisabled));
      return client.chat.completions.create(
        {
          model: config.model,
          messages: working,
          stream: true,
          [tokenParam]: requestLimit,
          stream_options: { include_usage: true },
          ...(withEffort && sentEffort ? { reasoning_effort: sentEffort } : {}),
          ...fields,
          ...(apiTools.length ? { tools: apiTools, tool_choice: "auto" } : {}),
        } as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
        { signal: requestController.signal }
      );
    };

    // One response for this step. Tools only run after it ends, so requesting it again (lost
    // connection, only thinking) runs nothing twice.
    for (;;) {
      content = "";
      thinking = "";
      argBuffers = new Map();
      finishReason = null;
      toolCallChunkCount = 0;
      finalContent = contentBefore;
      finalThinking = thinkingBefore;

      let stream: Awaited<ReturnType<typeof client.chat.completions.create>> | undefined;
      void log("info", `LLM step ${step}: conectando (timeout=${STREAM_CONNECT_TIMEOUT_MS / 1000}s)`);
      // Providers differ in which optional parameters they accept. Each rejected parameter
      // is adjusted at most once and remembered for the following steps.
      let retriedGeneric = false;
      // A 400/422 that names a parameter the request actually sent (and that the branches below
      // could not adjust, e.g. reasoning_content on the official DeepSeek API): never blamed on
      // the attached media.
      const sentParameterRejected = (err: unknown): boolean =>
        (echoReasoning && isReasoningContentRejection(err)) ||
        (preserveThinking && isPreserveThinkingRejection(err)) ||
        (sendThinking && isThinkingParameterRejection(err)) ||
        (supportsEffort && Boolean(effort) && isReasoningEffortRejection(err)) ||
        isMaxTokensParameterRejection(err) ||
        isMaxCompletionTokensParameterRejection(err);
      // Counted across the whole step: a retry loop that keeps failing must end somewhere.
      let transientRetries = 0;
      let overflowRetries = 0;
      while (!stream) {
        try {
          stream = await withConnectTimeout(makeRequest(supportsEffort), signal, () => requestController?.abort());
        } catch (err) {
          if (!retriedGeneric && isGenericRejection(err)) {
            // Refused before any output, so repeating it costs nothing and runs no tool.
            retriedGeneric = true;
            void log("warn", `Provedor recusou o pedido sem explicar; repetindo uma vez: ${describeApiError(err)}`);
            await new Promise((resolve) => setTimeout(resolve, GENERIC_RETRY_DELAY_MS));
            throwIfAborted(signal);
          } else if (isContextOverflow(err) && overflowRetries < MAX_CONTEXT_OVERFLOW_RETRIES) {
            // Our budget is an estimate: the provider knows the real window. Cutting the history
            // and asking again beats failing the whole turn over a few thousand tokens.
            overflowRetries++;
            const next = Math.max(MIN_HISTORY_TOKENS, Math.floor(historyBudget * CONTEXT_OVERFLOW_SHRINK));
            void log("warn", `Provedor recusou o tamanho do pedido; reduzindo o histórico de ${historyBudget} para ${next} tokens e repetindo: ${describeApiError(err)}`);
            if (next >= historyBudget) throw err;
            historyBudget = next;
            working = buildRequest();
            yield {
              type: "retry",
              message: `⚠️ o pedido passou do contexto do modelo; compactando o histórico e repetindo (${overflowRetries}/${MAX_CONTEXT_OVERFLOW_RETRIES})...`,
            };
          } else if (
            !signal?.aborted &&
            !isOutOfBalance(err) &&
            (isTransientFailure(err) || connectFailureReason(err) !== undefined || isConnectionDrop(err)) &&
            transientRetries < TRANSIENT_RETRIES
          ) {
            // Rate limit, provider outage or no network. Nothing was written yet, so the step is just resent.
            transientRetries++;
            const status = (err as { status?: number })?.status;
            const delay = retryAfterMs(err) ?? TRANSIENT_RETRY_BASE_DELAY_MS * 2 ** (transientRetries - 1);
            void log("warn", `Provedor indisponível ou limitado; repetindo em ${Math.round(delay / 1000)}s (${transientRetries}/${TRANSIENT_RETRIES}): ${describeApiError(err)}`);
            yield {
              type: "retry",
              message: `⏳ ${status === undefined ? "sem conexão com o provedor" : `o provedor não respondeu (${status})`}; tentando de novo em ${Math.round(delay / 1000)}s (${transientRetries}/${TRANSIENT_RETRIES})...`,
            };
            await wait(delay, signal);
            throwIfAborted(signal);
          } else if (outputLimit > FALLBACK_OUTPUT_TOKENS && isOutputLimitRejection(err)) {
            // Before the checks below: they would blame the media or the parameter name.
            outputLimit = FALLBACK_OUTPUT_TOKENS;
            void log("warn", `Provedor recusou o limite de saída; repetindo com ${outputLimit}: ${describeApiError(err)}`);
          } else if (echoReasoning && !requiresReasoningBack && isReasoningContentRejection(err)) {
            // A gateway that does not know the field: it is dropped (the official APIs require
            // it, so this only ever applies to a model recognized by name).
            echoReasoning = false;
            keepAssistantReasoning = false;
            preserveThinking = false;
            void log("warn", `Provedor não aceita reasoning_content; repetindo sem ele: ${describeApiError(err)}`);
            working = buildRequest();
          } else if (preserveThinking && isPreserveThinkingRejection(err)) {
            // A gateway that does not implement Qwen/GLM's preservation flag keeps working
            // without it; the history is still sent whole, only the vendor flag is dropped.
            preserveThinking = false;
            void log("warn", `Provedor não aceita preserve_thinking/clear_thinking; repetindo sem o campo: ${describeApiError(err)}`);
          } else if (sendThinking && isThinkingParameterRejection(err)) {
            // A gateway that does not implement the endpoint's thinking parameter: thinking
            // stays on unless the model lets `reasoning_effort` turn it off.
            sendThinking = false;
            void log("warn", `Provedor não aceita thinking; repetindo sem ele: ${describeApiError(err)}`);
          } else if (supportsEffort && effort && !effortReduced && isExtendedReasoning(effort) && isReasoningEffortRejection(err)) {
            // Most providers stop at "high": keep thinking on instead of dropping the parameter.
            void log("warn", `Provedor rejeitou reasoning_effort=${effort}; repetindo com ${DEFAULT_REASONING}`);
            effort = DEFAULT_REASONING;
            effortReduced = true;
          } else if (supportsEffort && effort && isReasoningEffortRejection(err)) {
            supportsEffort = false;
            void log("warn", "Provedor rejeitou reasoning_effort; repetindo sem ele");
          } else if (tokenParam === "max_tokens" && !triedCompletion && isMaxTokensParameterRejection(err)) {
            tokenParam = "max_completion_tokens";
            triedCompletion = true;
            void log("warn", "Provedor exige max_completion_tokens; repetindo");
          } else if (tokenParam === "max_completion_tokens" && !triedMaxTokens && isMaxCompletionTokensParameterRejection(err)) {
            tokenParam = "max_tokens";
            triedMaxTokens = true;
            void log("warn", "Provedor não aceita max_completion_tokens; repetindo com max_tokens");
          } else if (isPayloadRejection(err) && hasMediaData(history) && !sentParameterRejected(err)) {
            // Last among the 400/422 handling: a parameter refusal must not be blamed on the
            // file (dropping it would lose the attachment for nothing). Otherwise the refused
            // file would stay in the history and block the rest of the conversation.
            void log("warn", `Provedor recusou um pedido com mídia; repetindo sem ela: ${describeApiError(err)}`);
            rejectMedia(history);
            working = buildRequest();
          } else {
            detachRequestAbort();
            throw err;
          }
        }
      }
      void log("info", `LLM step ${step}: stream conectado`);

      let stepHasText = false;
      let stepHasThinking = false;
      let gotUsage = false;
      try {
        const chunks = withIdleTimeout(
          stream as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>,
          signal,
          () => requestController?.abort()
        );
        for await (const chunk of chunks) {
          if (chunk.usage) {
            gotUsage = true;
            const prompt = chunk.usage.prompt_tokens ?? 0;
            const completion = chunk.usage.completion_tokens ?? Math.max(0, (chunk.usage.total_tokens ?? 0) - prompt);
            const cached = cachedInputTokens(chunk.usage);
            budget.addUsage(prompt, completion, cached);
            yield {
              type: "usage",
              totalTokens: chunk.usage.total_tokens,
              promptTokens: chunk.usage.prompt_tokens,
              completionTokens: chunk.usage.completion_tokens,
              cachedTokens: cached,
            };
          }
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta as
            | (OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta & {
                reasoning_content?: string;
                reasoning?: string;
              })
            | undefined;
          if (!delta) continue;
          const reasoningText = delta.reasoning_content || delta.reasoning;
          if (reasoningText) {
            if (!stepHasThinking && finalThinking && !finalThinking.endsWith("\n") && !reasoningText.startsWith("\n")) {
              const sep = "\n\n";
              finalThinking += sep;
              yield { type: "thinking", text: sep };
            }
            stepHasThinking = true;
            thinking += reasoningText;
            yield { type: "thinking", text: reasoningText };
          }
          if (delta.content) {
            if (!stepHasText && finalContent && !finalContent.endsWith("\n") && !delta.content.startsWith("\n")) {
              const sep = "\n\n";
              finalContent += sep;
              yield { type: "text", text: sep };
            }
            stepHasText = true;
            content += delta.content;
            yield { type: "text", text: delta.content };
          }
          if (delta.tool_calls) {
            toolCallChunkCount += delta.tool_calls.length;
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const buf = argBuffers.get(idx) ?? { args: "" };
              if (tc.id) buf.id = tc.id;
              if (tc.function?.name) buf.name = tc.function.name;
              if (tc.function?.arguments) buf.args += tc.function.arguments;
              argBuffers.set(idx, buf);
            }
          }
        }
      } catch (err) {
        if (signal?.aborted || drops >= STREAM_DROP_RETRIES || !isConnectionDrop(err)) throw err;
        drops++;
        void log("warn", `LLM step ${step}: conexão caiu no meio da resposta; repetindo o passo (${drops}/${STREAM_DROP_RETRIES}): ${describeApiError(err)}`);
        yield { type: "retry", message: `⚠️ a conexão caiu; repetindo (${drops}/${STREAM_DROP_RETRIES})...` };
        await wait(STREAM_DROP_RETRY_DELAY_MS * drops, signal);
        throwIfAborted(signal);
        continue;
      } finally {
        detachRequestAbort();
      }
      // The SDK ends the iteration silently on abort: without this, a cancelled response would
      // count as finished and the tool calls received so far would still run.
      throwIfAborted(signal);
      // A provider without usage in the stream still spends tokens: estimate them.
      if (!gotUsage) {
        const written = content.length + thinking.length + [...argBuffers.values()].reduce((n, b) => n + b.args.length, 0);
        const prompt = estimateTokens(JSON.stringify(working));
        const completion = Math.ceil(written / 3.5);
        budget.addUsage(prompt, completion);
        yield {
          type: "usage",
          totalTokens: prompt + completion,
          promptTokens: prompt,
          completionTokens: completion,
          cachedTokens: 0,
        };
      }

      // Only thinking, cut at the output limit: there is no answer to continue, and "continue"
      // would think the same again.
      if (finishReason === "length" && !content && argBuffers.size === 0 && thinking && !lowered && canLowerReasoning()) {
        lowered = true;
        void log("warn", `LLM step ${step}: limite de saída gasto só com raciocínio (${thinking.length} chars); repetindo com menos raciocínio`);
        yield { type: "retry", message: "🧠 o modelo gastou o limite de saída pensando; repetindo com menos pensamento..." };
        continue;
      }
      // Some models end the response with nothing now and then (GLM-5.2 with a short answer).
      if (finishReason === "stop" && !content.trim() && argBuffers.size === 0 && empties < EMPTY_RESPONSE_RETRIES) {
        empties++;
        void log("warn", `LLM step ${step}: resposta vazia; repetindo o passo (${empties}/${EMPTY_RESPONSE_RETRIES})`);
        yield { type: "retry", message: `🔁 o modelo respondeu vazio; repetindo (${empties}/${EMPTY_RESPONSE_RETRIES})...` };
        continue;
      }
      break;
    }

    void log("info", `LLM step ${step}: finish_reason=${finishReason}, argBuffers=${argBuffers.size}, toolCallChunks=${toolCallChunkCount}`);

    for (const [, buf] of argBuffers) {
      if (buf.name) pendingCalls.push({ id: buf.id ?? `call_${Math.random().toString(36).slice(2)}`, name: buf.name, args: buf.args });
    }
    argBuffersDebug = JSON.stringify(Object.fromEntries(argBuffers));

    finalContent += content;
    finalThinking += thinking;

    void log("info", `LLM step ${step}: pendingCalls=${pendingCalls.length}, content=${content.length}chars`);

    if (pendingCalls.length === 0) {
      // Steering arrived while the answer was streaming: keep what the model already wrote and
      // continue from the new user message instead of ending the turn.
      if (takeSteering) {
        const pendingSteer = takeSteering().map((t) => t.trim()).filter(Boolean);
        if (pendingSteer.length) {
          if (content || thinking) {
            const said: ChatMessage = { role: "assistant", content, ...(thinking ? { reasoning: thinking } : {}) };
            turn.push(said);
            history.push(said);
          }
          for (const text of pendingSteer) {
            const steerMsg: ChatMessage = { role: "user", content: text, steering: true };
            history.push(steerMsg);
            turn.push(steerMsg);
            void log("info", `LLM step ${step}: ajuste do usuario injetado no turno: ${text.slice(0, 120)}`);
          }
          continue;
        }
      }
      if (finishReason === "tool_calls") {
        // O modelo sinalizou tool_calls mas nenhum foi parseado — log para diagnóstico
        void log("warn", `LLM step ${step}: finish_reason=tool_calls mas 0 calls parseados. argBuffers raw: ${argBuffersDebug}`);
      }
      if (finishReason === "length" && !content && thinking) {
        // The thinking stays out of the history: it led to nothing.
        const notice = `[O modelo gastou todo o limite de ${outputLimit} tokens de saída pensando e não escreveu nada${lowered ? ", mesmo com menos pensamento" : ""}. Reduza o nível de pensamento ou divida o pedido em partes menores.]`;
        finalContent += (finalContent ? "\n\n" : "") + notice;
        yield { type: "text", text: notice };
        turn.push({ role: "assistant", content: notice });
        history.push({ role: "assistant", content: notice });
        yield doneEvent(finalContent, finalThinking);
        return;
      }
      if (content || thinking) {
        const finalMsg: ChatMessage = { role: "assistant", content, ...(thinking ? { reasoning: thinking } : {}) };
        turn.push(finalMsg);
        history.push(finalMsg);
      }
      if (finishReason === "length") {
        const notice = `[Resposta cortada: atingiu o limite de ${outputLimit} tokens de saída. Envie "continue" para prosseguir.]`;
        finalContent += (finalContent ? "\n\n" : "") + notice;
        yield { type: "text", text: notice };
      } else if (finishReason === null) {
        void log("warn", `LLM step ${step}: stream encerrado sem finish_reason`);
        const notice = `[Resposta interrompida: o provedor ou a conexão encerrou o stream antes do fim, e ela pode estar incompleta. Envie "continue" para prosseguir.]`;
        finalContent += (finalContent ? "\n\n" : "") + notice;
        yield { type: "text", text: notice };
      } else if (finishReason === "insufficient_system_resource" || finishReason === "aborted") {
        // Finish reasons only the DeepSeek API documents: the generation was cut short by the
        // provider itself, and the text that came may be incomplete.
        void log("warn", `LLM step ${step}: finish_reason=${finishReason}`);
        const why = finishReason === "aborted" ? "a geração foi abortada pelo provedor" : "o provedor ficou sem recurso";
        const notice = `[Resposta interrompida: ${why}, e ela pode estar incompleta. Envie "continue" para prosseguir.]`;
        finalContent += (finalContent ? "\n\n" : "") + notice;
        yield { type: "text", text: notice };
      }
      yield doneEvent(finalContent, finalThinking);
      return;
    }

    // Record the assistant tool-call message and execute.
    const assistantMsg: ChatMessage = {
      role: "assistant",
      content: content || "",
      toolCalls: pendingCalls.map((c) => ({
        id: c.id,
        type: "function" as const,
        // Broken JSON in the history can make a provider refuse every later request.
        function: { name: c.name, arguments: parseToolArgs(c.args) ? c.args : "{}" },
      })),
      // MiMo and DeepSeek require reasoning_content on the assistant message preceding tool
      // results; Qwen and GLM preserve the full reasoning of every assistant message. All four
      // get it stored so the next request sees the same prefix.
      ...(storeToolCallReasoning ? { reasoning: thinking } : {}),
    };
    const stepMessages: ChatMessage[] = [];
    const record = (message: ChatMessage) => {
      history.push(message);
      turn.push(message);
      stepMessages.push(message);
    };
    record(assistantMsg);

    void log("info", `LLM step ${step}: executando ${pendingCalls.length} tool(s): ${pendingCalls.map(c => c.name).join(", ")}`);
    budget.steps++;
    // Nobody to ask at the limit: the model is told beforehand, so it can finish by itself.
    const landing = confirmContinue ? "" : budget.landingNotice();

    const stepMedia: MediaAttachment[] = [];
    const availableTools = getTools ? getTools() : tools;
    const isSafeCall = (name: string): boolean => {
      const tool = resolveMcpToolName(name, availableTools);
      return Boolean(tool && isConcurrencySafeTool(tool));
    };
    type CallOutcome = {
      parsed: Record<string, unknown> | null;
      result: string;
      isError: boolean;
      media: MediaAttachment[];
      notRun?: boolean;
    };
    const executeOne = async (call: { id: string; name: string; args: string }): Promise<CallOutcome> => {
      const parsed = parseToolArgs(call.args);
      if (!parsed) {
        return { parsed: null, result: invalidArgsMessage(call.name, finishReason, outputLimit), isError: true, media: [] };
      }
      try {
        const r = await executeTool(call.name, parsed);
        // Here and not in each tool: MCP servers and subagents can return megabytes too.
        // Secrets go first, before truncation could cut one in half.
        return {
          parsed,
          result: await processToolOutput(redactKnownSecrets(String(r.result ?? ""), secrets)),
          isError: r.isError,
          media: r.media ?? [],
        };
      } catch (err) {
        return { parsed, result: redactKnownSecrets(String(err), secrets), isError: true, media: [] };
      }
    };
    /** Applies the LoopGuard, the landing notice and logging; returns the final result text. */
    const finalize = (call: { id: string; name: string; args: string }, outcome: CallOutcome, index: number): string => {
      let result = outcome.result;
      if (outcome.parsed) {
        const verdict = loops.observe(call.name, outcome.parsed, result, outcome.isError);
        result += verdict.notice;
        if (verdict.stop) loopStop ??= verdict.stop;
      }
      if (landing && index === pendingCalls.length - 1) result += landing;
      void log(outcome.isError ? "warn" : "info", `LLM step ${step}: <- ${call.name} isError=${outcome.isError} result=${result.slice(0, 200)}`);
      return result;
    };

    // Read-only tool calls (native tools marked concurrencySafe and MCP tools with readOnlyHint)
    // run concurrently in batches of up to PARALLEL_TOOL_LIMIT; results are recorded in the
    // exact order of the calls so the assistant(tool_calls) -> tool(results) pairing holds.
    let cursor = 0;
    while (cursor < pendingCalls.length) {
      if (signal?.aborted) {
        // What already ran must not be forgotten: close the step so the turn can keep it.
        for (const skipped of pendingCalls.slice(cursor)) {
          record({ role: "tool", toolCallId: skipped.id, toolName: skipped.name, content: NOT_RUN_AFTER_CANCEL });
        }
        yield { type: "step", messages: stepMessages };
        throwIfAborted(signal);
      }
      const first = pendingCalls[cursor]!;
      let end = cursor + 1;
      if (isSafeCall(first.name) && parseToolArgs(first.args)) {
        while (end < pendingCalls.length) {
          const nextCall = pendingCalls[end]!;
          if (!isSafeCall(nextCall.name) || !parseToolArgs(nextCall.args)) break;
          end++;
        }
      }
      const batch = pendingCalls.slice(cursor, end);
      for (const call of batch) {
        void log("info", `LLM step ${step}: ->${call.name}(${call.args.slice(0, 200)})`);
        yield { type: "tool_call", id: call.id, name: call.name, args: call.args };
      }
      const outcomes: (CallOutcome | undefined)[] = new Array(batch.length);
      if (batch.length === 1) {
        outcomes[0] = await executeOne(batch[0]!);
      } else {
        let next = 0;
        const workers = Array.from({ length: Math.min(PARALLEL_TOOL_LIMIT, batch.length) }, async () => {
          for (;;) {
            const i = next++;
            if (i >= batch.length) return;
            if (signal?.aborted) {
              const call = batch[i]!;
              outcomes[i] = { parsed: parseToolArgs(call.args), result: NOT_RUN_AFTER_CANCEL, isError: true, media: [], notRun: true };
              continue;
            }
            outcomes[i] = await executeOne(batch[i]!);
          }
        });
        await Promise.all(workers);
      }
      for (let j = 0; j < batch.length; j++) {
        const call = batch[j]!;
        const outcome = outcomes[j] ?? { parsed: null, result: NOT_RUN_AFTER_CANCEL, isError: true, media: [], notRun: true };
        if (outcome.notRun) {
          record({ role: "tool", toolCallId: call.id, toolName: call.name, content: outcome.result });
          continue;
        }
        const result = finalize(call, outcome, cursor + j);
        if (outcome.media.length) stepMedia.push(...outcome.media);
        yield { type: "tool_result", id: call.id, name: call.name, result, isError: outcome.isError };
        record({ role: "tool", toolCallId: call.id, toolName: call.name, content: result });
      }
      cursor = end;
    }
    // After every result of the step: the API requires them right after the tool calls.
    if (stepMedia.length) {
      record({ role: "user", content: mediaNote(stepMedia), media: stepMedia });
    }
    yield { type: "step", messages: stepMessages };
    void log("info", `LLM step ${step}: histórico agora: ${history.length} mensagens`);
    // loop continues: model sees tool results and may respond or call again.
  }
}
