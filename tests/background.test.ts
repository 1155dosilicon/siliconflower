import { describe, expect, test } from "bun:test";
import { BackgroundTasks, startBackgroundCommand, listBackgroundTasks, getBackgroundTask, killBackgroundTask, registerBackgroundTask, settleBackgroundTask } from "../src/services/background-tasks.js";
import { runBuiltin } from "../src/tools.js";

describe("background tasks service", () => {
  test("starts, queries status, and lists background command task", async () => {
    const cmd = "Start-Sleep -Seconds 10";

    const taskId = startBackgroundCommand(cmd);
    expect(taskId).toBeDefined();

    const taskInfo = getBackgroundTask(taskId);
    expect(taskInfo?.status).toBe("running");

    const allTasks = listBackgroundTasks();
    expect(allTasks.some((t) => t.id === taskId)).toBe(true);

    // Kill background task
    const killRes = killBackgroundTask(taskId);
    expect(killRes.success).toBe(true);

    const updatedTask = getBackgroundTask(taskId);
    expect(updatedTask?.status).toBe("killed");
  });

  test("a killed task cannot later become completed", () => {
    const id = `manual_${Date.now()}`;
    let cancelled = false;
    registerBackgroundTask({
      id,
      type: "subagent",
      description: "manual test",
      status: "running",
      startedAt: new Date().toISOString(),
      cancel: () => { cancelled = true; },
    });
    expect(killBackgroundTask(id).success).toBe(true);
    settleBackgroundTask(id, "completed", "late result");
    expect(cancelled).toBe(true);
    expect(getBackgroundTask(id)?.status).toBe("killed");
  });

  test("subagent background task exposes partialOutput via manage_background_task while running", async () => {
    const tasks = new BackgroundTasks();
    tasks.register({
      id: "sub_partial_1",
      type: "subagent",
      description: "pesquisa longa",
      role: "research",
      status: "running",
      startedAt: new Date().toISOString(),
    });
    tasks.updatePartial("sub_partial_1", "[ferramenta] read_file\n\nAnalisando arquivos...");

    const statusRes = await runBuiltin("manage_background_task", { action: "status", taskId: "sub_partial_1" }, { backgroundTasks: tasks });
    expect(statusRes.isError).toBe(false);
    const parsed = JSON.parse(statusRes.result);
    expect(parsed.status).toBe("running");
    expect(parsed.partialOutput).toContain("[ferramenta] read_file");
    expect(parsed.partialOutput).toContain("Analisando arquivos...");

    tasks.kill("sub_partial_1");
    expect(tasks.get("sub_partial_1")?.result).toContain("Analisando arquivos...");
  });
});
