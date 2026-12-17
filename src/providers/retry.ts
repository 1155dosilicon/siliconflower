import type { StreamEvent } from "../types.js";
import { log } from "../logger.js";
import {
  ContextOverflowError,
  describeApiError,
  isContextOverflow,
  isConnectionDrop,
  isOutputLimitRejection,
  isPayloadRejection,
  isTransientFailure,
  retryAfterMs,
} from "./errors.js";
import type { PendingToolCall, ProviderStepRequest, StepResult } from "./types.js";

/** Events an adapter attempt yields while its stream runs; the step result comes at the end. */
export type AttemptEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "usage"; promptTokens: number; completionTokens: number; totalTokens?: number; cachedTokens?: number };

export type AttemptGenerator = AsyncGenerator<AttemptEvent, StepResult>;
export interface RetryState {
  /** Output limit for the next attempt (lowered when the provider refuses the value). */
  outputLimit: number;
}

const TRANSIENT_RETRIES = 3;
const TRANSIENT_RETRY_BASE_DELAY_MS = 1_000;
const STREAM_DROP_RETRIES = 2;
const STREAM_DROP_RETRY_DELAY_MS = 1_000;
const FALLBACK_OUTPUT_TOKENS = 16_384;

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

/**
 * Runs one provider step, retrying what a provider can refuse before answering (rate limit,
 * outage, dropped connection, refused media/output ceiling). The step is only recorded after a
 * complete answer, so retrying it runs no tool twice; a retry event tells the session to drop
 * the text already shown for this step.
 */
export async function* runProviderStep(
  req: ProviderStepRequest,
  openAttempt: (state: RetryState) => AttemptGenerator
): AsyncGenerator<StreamEvent, StepResult> {
  const state: RetryState = { outputLimit: req.outputLimit };
  let transientRetries = 0;
  let dropRetries = 0;
  let mediaRetries = 0;
  let outputRetries = 0;

  for (;;) {
    let content = "";
    let thinking = "";
    let stepHasText = false;
    let stepHasThinking = false;
    let runningFinal = req.priorContent ?? "";
    let gotUsage = false;
    try {
      const gen = openAttempt(state);
      let next = await gen.next();
      while (!next.done) {
        const ev = next.value;
        if (ev.type === "text") {
          if (!stepHasText && runningFinal && !runningFinal.endsWith("\n") && !ev.text.startsWith("\n")) {
            const sep = "\n\n";
            runningFinal += sep;
            yield { type: "text", text: sep };
          }
          stepHasText = true;
          content += ev.text;
          runningFinal += ev.text;
          yield { type: "text", text: ev.text };
        } else if (ev.type === "thinking") {
          if (!stepHasThinking && req.priorThinking && !req.priorThinking.endsWith("\n") && !ev.text.startsWith("\n")) {
            const sep = "\n\n";
            yield { type: "thinking", text: sep };
          }
          stepHasThinking = true;
          thinking += ev.text;
          yield { type: "thinking", text: ev.text };
        } else {
          gotUsage = true;
          const total = ev.totalTokens ?? ev.promptTokens + ev.completionTokens;
          req.onUsage?.(ev.promptTokens, ev.completionTokens, ev.cachedTokens ?? 0);
          yield {
            type: "usage",
            totalTokens: total,
            promptTokens: ev.promptTokens,
            completionTokens: ev.completionTokens,
            cachedTokens: ev.cachedTokens ?? 0,
          };
        }
        next = await gen.next();
      }
      const result = next.value;
      if (!gotUsage) {
        // A provider without usage in the stream still spends tokens: estimate them.
        // Imported here (not at module load) so an adapter never pulls context -> media ->
        // providers/index into the import cycle at startup (see B04).
        const { estimateTokens } = await import("../context.js");
        const prompt = estimateTokens(req.system ?? req.config.system ?? "") + estimateTokens(JSON.stringify(req.messages));
        const written = content.length + thinking.length + result.toolCalls.reduce((n, c) => n + c.name.length + c.args.length, 0);
        const completion = Math.ceil(written / 3.5);
        req.onUsage?.(prompt, completion, 0);
        yield { type: "usage", totalTokens: prompt + completion, promptTokens: prompt, completionTokens: completion, cachedTokens: 0 };
      }
      return {
        content,
        thinking,
        toolCalls: result.toolCalls,
        finishReason: result.finishReason,
        ...(result.thinkingSignature ? { thinkingSignature: result.thinkingSignature } : {}),
      };
    } catch (err) {
      if (req.signal?.aborted) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isContextOverflow(err)) {
        throw err instanceof ContextOverflowError ? err : new ContextOverflowError(err);
      }
      if (isConnectionDrop(err) && dropRetries < STREAM_DROP_RETRIES) {
        dropRetries++;
        void log("warn", `Provedor: conexão caiu no meio da resposta; repetindo o passo (${dropRetries}/${STREAM_DROP_RETRIES}): ${msg}`);
        yield { type: "retry", message: `⚠️ a conexão caiu; repetindo (${dropRetries}/${STREAM_DROP_RETRIES})...` };
        await wait(STREAM_DROP_RETRY_DELAY_MS * dropRetries, req.signal);
        if (req.signal?.aborted) throw err;
        continue;
      }
      // Before blaming the media: a 400 for the output ceiling is not a refusal of the file.
      const outputLimitRejection = isOutputLimitRejection(err);
      if (outputLimitRejection && outputRetries < 1 && state.outputLimit > FALLBACK_OUTPUT_TOKENS) {
        outputRetries++;
        state.outputLimit = FALLBACK_OUTPUT_TOKENS;
        void log("warn", `Provedor recusou o limite de saída; repetindo com ${state.outputLimit}: ${describeApiError(err)}`);
        continue;
      }
      if (!outputLimitRejection && isPayloadRejection(err) && mediaRetries < 2) {
        // Same reason as estimateTokens: media imports providers/index (B04).
        const { hasMediaData, rejectMedia } = await import("../services/media.js");
        if (hasMediaData(req.messages)) {
          mediaRetries++;
          void log("warn", `Provedor recusou um pedido com mídia; repetindo sem ela: ${describeApiError(err)}`);
          rejectMedia(req.messages);
          yield { type: "retry", message: "⚠️ o provedor recusou o anexo; repetindo sem o arquivo..." };
          continue;
        }
      }
      if (isTransientFailure(err) && transientRetries < TRANSIENT_RETRIES) {
        transientRetries++;
        const delay = retryAfterMs(err) ?? TRANSIENT_RETRY_BASE_DELAY_MS * 2 ** (transientRetries - 1);
        void log("warn", `Provedor indisponível ou limitado; repetindo em ${Math.round(delay / 1000)}s (${transientRetries}/${TRANSIENT_RETRIES}): ${describeApiError(err)}`);
        yield {
          type: "retry",
          message: `⏳ o provedor não respondeu (${(err as { status?: number })?.status ?? "?"}); tentando de novo em ${Math.round(delay / 1000)}s (${transientRetries}/${TRANSIENT_RETRIES})...`,
        };
        await wait(delay, req.signal);
        if (req.signal?.aborted) throw err;
        continue;
      }
      throw err;
    }
  }
}

export function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function toolCallsFrom(rawCalls: { id: string; name: string; args: string }[]): PendingToolCall[] {
  return rawCalls.map((call) => ({ id: call.id, name: call.name, args: call.args || "{}" }));
}
