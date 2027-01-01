import { select, input, password, editor, confirm } from "@inquirer/prompts";
import { ALIBABA_ENDPOINTS, messagesBaseURL, saveConfig, loadConfig, loadStoredConfig, isValid, configFile, configDir } from "./config.js";
import type { AppConfig, McpServerConfig, ReasoningLevel } from "./types.js";
import { isWindows } from "./platform.js";
import { CHAT_MODELS, isChatModel, modelNotice } from "./providers/catalog.js";
import { isAlibabaEndpoint, reasoningOptions } from "./reasoning.js";

const LABELS: Record<ReasoningLevel, string> = {
  none: "None (no reasoning)",
  low: "Low (fast)",
  medium: "Medium (balanced)",
  high: "High (deep)",
  max: "Max (deeper and slower; falls back to high if the provider refuses it)",
  ultra: "Ultra (deepest and slowest; falls back to high if the provider refuses it)",
};

const OTHER = "";

export function validateBaseURL(url: string): true | string {
  return isAlibabaEndpoint(url.trim()) || "Use um endereço https da Alibaba Cloud (aliyuncs.com), terminado em /apps/anthropic.";
}

export function validateModel(model: string): true | string {
  if (!model.trim()) return "Informe o modelo.";
  return isChatModel(model) || modelNotice(model)!;
}

export async function runSetup(existing: AppConfig | null): Promise<AppConfig> {
  console.clear();
  console.log("\n\x1b[35m✦ Setup Wizard\x1b[0m\n");

  const currentURL = existing?.baseURL && validateBaseURL(existing.baseURL) === true ? messagesBaseURL(existing.baseURL) : undefined;
  let baseURL = await select<string>({
    message: "Endereço da Alibaba Cloud:",
    default: currentURL ?? ALIBABA_ENDPOINTS[0]!.url,
    choices: [
      ...(currentURL && !ALIBABA_ENDPOINTS.some((e) => e.url === currentURL) ? [{ name: `Atual: ${currentURL}`, value: currentURL }] : []),
      ...ALIBABA_ENDPOINTS.map((e) => ({ name: `${e.name} - ${e.url}`, value: e.url })),
      { name: "Outro endereço aliyuncs.com (outra região ou workspace)", value: OTHER },
    ],
  });
  if (baseURL === OTHER) {
    baseURL = await input({ message: "Endereço (baseURL):", validate: validateBaseURL });
  }

  let apiKey = "";
  if (existing?.apiKey) {
    const keep = await confirm({
      message: `Keep the existing API key (${existing.apiKey.slice(-4).padStart(existing.apiKey.length, "*")})?`,
      default: true,
    });
    if (keep) {
      apiKey = existing.apiKey;
    } else {
      apiKey = await password({ message: "API key:", mask: "*" });
    }
  } else {
    apiKey = await password({ message: "API key:", mask: "*" });
  }

  // The model of a config from another provider is not offered: it does not exist here.
  const currentModel = currentURL && existing?.model && validateModel(existing.model) === true ? existing.model.trim() : undefined;
  let model = await select<string>({
    message: "Modelo:",
    default: currentModel ?? CHAT_MODELS[0]!,
    pageSize: 12,
    choices: [
      ...(currentModel && !CHAT_MODELS.includes(currentModel) ? [{ name: `${currentModel} (atual)`, value: currentModel }] : []),
      ...CHAT_MODELS.map((m) => ({ name: m, value: m })),
      { name: "Outro modelo", value: OTHER },
    ],
  });
  if (model === OTHER) {
    model = await input({ message: "Nome do modelo:", validate: validateModel });
    const notice = modelNotice(model);
    if (notice) console.log(notice);
  }

  const availableReasoning = reasoningOptions(model);
  const defaultReasoning = existing?.reasoning && availableReasoning.includes(existing.reasoning)
    ? existing.reasoning
    : availableReasoning.includes("high") ? "high" : availableReasoning[0];
  const reasoning = (await select<ReasoningLevel>({
    message: "Default reasoning level:",
    default: defaultReasoning,
    choices: availableReasoning.map((l) => ({
      name: `${l} - ${LABELS[l]}`,
      value: l,
    })),
  })) as ReasoningLevel;

  const useSystem = await confirm({
    message: "Define an optional custom system prompt?",
    default: Boolean(existing?.system),
  });
  let system: string | undefined = undefined;
  if (useSystem) {
    try {
      if (existing?.system) {
        const reuse = await confirm({ message: "Reuse the existing system prompt?", default: true });
        if (reuse) {
          system = existing.system;
        } else {
          system = await editor({ message: "System prompt:", default: existing.system });
        }
      } else {
        system = await editor({ message: "System prompt:" });
      }
    } catch {
      system = await input({
        message: "System prompt (single line):",
        default: existing?.system ?? "",
      });
    }
  }

  const mcpServers: Record<string, McpServerConfig> = { ...(existing?.mcpServers ?? {}) };
  let addMcp = await confirm({
    message: "Add an MCP server now? (you can edit later)",
    default: false,
  });
  while (addMcp) {
    const name = await input({ message: "MCP server name:", validate: (v) => (v.trim() ? true : "required") });
    const command = await input({ message: "Command:", default: "npx", validate: (v) => (v.trim() ? true : "required") });
    const argsRaw = await input({ message: "Arguments (space-separated):", default: `-y @modelcontextprotocol/server-filesystem ${isWindows() ? "C:/" : "/"}` });
    mcpServers[name.trim()] = {
      command: command.trim(),
      args: argsRaw.trim() ? argsRaw.trim().split(/\s+/) : [],
    };
    addMcp = await confirm({ message: "Add another MCP server?", default: false });
  }

  const finalKey = (apiKey || (existing?.apiKey ?? "")).trim();

  // Start from the stored file so fields the wizard does not edit (modelProfiles,
  // permissions, bypassPermissions, askAfter*, tokenWeights, prices...) are preserved.
  const config: AppConfig = {
    ...(existing ?? {}),
    baseURL: messagesBaseURL(baseURL),
    apiKey: finalKey.trim(),
    model: model.trim(),
    reasoning,
    mode: existing?.mode ?? "programação",
    system: system?.trim() || undefined,
    mcpServers,
    hooks: existing?.hooks,
    // Left out when the file has none: the default follows the model (see context.ts).
    contextTokens: existing?.contextTokens,
  };

  await saveConfig(config);
  console.log(`\n[OK] Config saved at ${configFile()}`);
  console.log(`      Directory: ${configDir()}\n`);
  return config;
}

/** With nobody to answer, the wizard would end in silence, as if it had saved something. */
export function requireTerminal(): void {
  if (process.stdin.isTTY && process.stdout.isTTY) return;
  throw new Error(`a configuração faz perguntas e precisa de um terminal. Rode \`siliconflower config\` num terminal, ou crie ${configFile()}.`);
}

export async function ensureConfig(): Promise<AppConfig> {
  const effective = await loadConfig();
  if (effective && isValid(effective)) {
    return effective;
  }
  requireTerminal();
  // Edit the stored file only, so environment overrides are never persisted.
  return runSetup(await loadStoredConfig());
}
