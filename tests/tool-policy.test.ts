import { describe, expect, test } from "bun:test";
import { hasReadOnlyUse, isToolAllowedInMode } from "../src/tool-policy.js";

describe("tool policy", () => {
  test("plan mode permits read-only tools", () => {
    expect(isToolAllowedInMode("plano", "read_file")).toBe(true);
    expect(isToolAllowedInMode("plano", "read_media")).toBe(true);
    expect(isToolAllowedInMode("plano", "show_hooks")).toBe(true);
    expect(isToolAllowedInMode("plano", "artifact", { action: "list" })).toBe(true);
    expect(isToolAllowedInMode("plano", "artifact", { action: "read" })).toBe(true);
    expect(isToolAllowedInMode("plano", "memory", { action: "recall" })).toBe(true);
    expect(isToolAllowedInMode("plano", "manage_background_task", { action: "status" })).toBe(true);
    expect(isToolAllowedInMode("plano", "manage_background_task", { action: "wait" })).toBe(true);
  });

  test("plan mode blocks the actions that change memories and artifacts", () => {
    expect(isToolAllowedInMode("plano", "memory", { action: "save" })).toBe(false);
    expect(isToolAllowedInMode("plano", "memory", { action: "forget" })).toBe(false);
    expect(isToolAllowedInMode("plano", "memory")).toBe(false);
    expect(isToolAllowedInMode("plano", "artifact", { action: "create" })).toBe(false);
    expect(isToolAllowedInMode("plano", "artifact", { action: "delete" })).toBe(false);
    expect(isToolAllowedInMode("plano", "artifact", { _raw: "{" })).toBe(false);
  });

  test("plan mode blocks mutations, subagents, unannotated MCP and task cancellation", () => {
    for (const name of ["write_file", "enter_worktree", "run_task", "send_subagent_message", "mcp_server_tool_hash"]) {
      expect(isToolAllowedInMode("plano", name)).toBe(false);
    }
    expect(isToolAllowedInMode("plano", "manage_background_task", { action: "kill" })).toBe(false);
  });

  test("plan mode permits MCP tools explicitly marked readOnlyHint and blocks destructive ones", () => {
    const readOnlyLsp = { server: "anvil", annotations: { readOnlyHint: true, destructiveHint: false } };
    const mutatingBuild = { server: "anvil", annotations: { readOnlyHint: false, destructiveHint: true } };
    const contradictory = { server: "anvil", annotations: { readOnlyHint: true, destructiveHint: true } };
    const unannotated = { server: "anvil" };

    expect(isToolAllowedInMode("plano", "mcp_anvil_lsp_hover_12345678", {}, readOnlyLsp)).toBe(true);
    expect(hasReadOnlyUse("mcp_anvil_lsp_hover_12345678", readOnlyLsp)).toBe(true);

    for (const blocked of [mutatingBuild, contradictory, unannotated]) {
      expect(isToolAllowedInMode("plano", "mcp_anvil_rust_cargo_12345678", {}, blocked)).toBe(false);
      expect(hasReadOnlyUse("mcp_anvil_rust_cargo_12345678", blocked)).toBe(false);
    }
  });
});
