import type OpenAI from "openai";
import type { AppConfig, ChatMessage, McpTool } from "../types.js";
import { familyOf, usesReasoningContent } from "../reasoning.js";
import { mediaTransportFor, userContent } from "../services/media.js";

export interface BuildMessagesOptions {
  /**
   * Send `reasoning_content` back. On by default for the Chinese families (DeepSeek, MiMo, Qwen,
   * GLM), including a model hosted by a gateway where only the model name identifies it. Qwen and
   * GLM need the complete `reasoning_content` of earlier assistant messages for preserved thinking
   * and for their prompt-prefix cache; a gateway that refuses the field gets the request again
   * without it (see `streamOpenAI`).
   */
  echoReasoning?: boolean;
}

export function buildOpenAIMessages(
  config: AppConfig,
  messages: ChatMessage[],
  opts: BuildMessagesOptions = {}
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const family = familyOf(config.baseURL, config.model);
  const echoReasoning = opts.echoReasoning ?? usesReasoningContent(config.baseURL, config.model);
  const mediaTransport = mediaTransportFor(config);
  // The complete, unmodified reasoning of every assistant message is sent back. DeepSeek always
  // gets the field (empty when the thinking was dropped); the other families get it when the
  // message has reasoning. This is what makes Qwen/GLM preserved thinking and the prompt cache
  // see the same prefix on every step.
  const reasoningField = (reasoning: string | undefined) =>
    family === "deepseek"
      ? { reasoning_content: reasoning ?? "" }
      : reasoning !== undefined
        ? { reasoning_content: reasoning }
        : {};
  const out: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];
  if (config.system) out.push({ role: "system", content: config.system });
  // compressHistory may drop the assistant(tool_calls) message that a tool result answers;
  // an orphan tool message makes the API reject the request, so skip those.
  const knownCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.toolCalls) for (const c of m.toolCalls) knownCallIds.add(c.id);
  }
  for (const m of messages) {
    if (m.role === "tool" && m.toolCallId && !knownCallIds.has(m.toolCallId)) continue;
    if (m.role === "user") {
      out.push({
        role: "user",
        // Images go to every provider; audio and video only where the endpoint/model takes them.
        content: m.media ? userContent(m, mediaTransport) : m.content,
      } as OpenAI.Chat.Completions.ChatCompletionUserMessageParam);
    } else if (m.role === "assistant") {
      if (m.toolCalls && m.toolCalls.length > 0) {
        out.push({
          role: "assistant",
          content: m.content || "",
          tool_calls: m.toolCalls,
          ...(echoReasoning ? reasoningField(m.reasoning) : {}),
        } as OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam);
      } else {
        out.push({
          role: "assistant",
          content: m.content,
          ...(echoReasoning ? reasoningField(m.reasoning) : {}),
        } as OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam);
      }
    } else if (m.role === "tool") {
      out.push({
        role: "tool",
        content: m.content,
        tool_call_id: m.toolCallId ?? m.toolName ?? "call",
      });
    }
  }
  return out;
}

export function buildOpenAITools(tools: McpTool[]): OpenAI.Chat.Completions.ChatCompletionTool[] {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description ?? `MCP tool from "${t.server}"`,
      parameters: t.inputSchema as Record<string, unknown>,
    },
  }));
}
