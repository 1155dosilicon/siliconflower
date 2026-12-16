import type { AppConfig } from "../types.js";

export type ModelRole = "main" | "subagent" | "compaction";

/**
 * Model of a role: a profile (`subagent`/`compaction`) falls back to `main`, and `main` falls
 * back to `config.model`. A `main` already switched by `/model` lives in `SessionState.model`,
 * not here.
 */
export function resolveProfileModel(config: AppConfig, role: ModelRole): string {
  const profiles = config.modelProfiles ?? {};
  if (role === "main") return profiles.main || config.model;
  return profiles[role] || profiles.main || config.model;
}

/** Copy of the config with the model of the role, for the compaction call and the subagents. */
export function configForRole(config: AppConfig, role: ModelRole): AppConfig {
  const model = resolveProfileModel(config, role);
  return model === config.model ? config : { ...config, model };
}
