import type OpenAI from "openai";
import type { AppConfig, ChatMessage, McpTool } from "../types.js";
import { isDeepSeekEndpoint, isDeepSeekModel, isXiaomiMimoEndpoint } from "../reasoning.js";
import { userContent } from "../services/media.js";

/** Official OpenAI endpoints reject `max_tokens` for reasoning models (o-series, gpt-5). */
export function isOfficialOpenAIEndpoint(baseURL: string): boolean {
  try {
    return new URL(baseURL).hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

export interface BuildMessagesOptions {
  /**
   * Send `reasoning_content` back. On by default for MiMo and for any DeepSeek model, including
   * one hosted by a gateway (the name is what identifies it there); a gateway that refuses the
   * field gets the request again without it (see `streamOpenAI`).
   */
  echoReasoning?: boolean;
}

export function buildOpenAIMessages(
  config: AppConfig,
  messages: ChatMessage[],
  opts: BuildMessagesOptions = {}
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  // MiMo and DeepSeek both need the reasoning of an earlier turn sent back. DeepSeek sends it
  // on every assistant message: in a request with `tools`, that is what keeps the reasoning in
  // its context (see reasoning.ts). A gateway that hosts a DeepSeek model follows the same rule.
  const isDeepSeek = isDeepSeekEndpoint(config.baseURL) || isDeepSeekModel(config.model);
  const echoReasoning = opts.echoReasoning ?? (isXiaomiMimoEndpoint(config.baseURL) || isDeepSeek);
  // A message whose thinking we dropped (an old conversation, a step that only thought) still
  // carries the field, empty.
  const reasoningField = (reasoning: string | undefined) =>
    isDeepSeek ? { reasoning_content: reasoning ?? "" } : reasoning !== undefined ? { reasoning_content: reasoning } : {};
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
        // Audio and video are MiMo's; images go to every provider.
        content: m.media ? userContent(m, isXiaomiMimoEndpoint(config.baseURL)) : m.content,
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
