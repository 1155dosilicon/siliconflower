import { describe, expect, test } from "vitest";
import { sleep } from "./helpers/node.js";
import { BackgroundTasks, startBackgroundCommand, listBackgroundTasks, getBackgroundTask, killBackgroundTask, registerBackgroundTask, settleBackgroundTask } from "../src/services/background-tasks.js";
import { runBuiltin } from "../src/tools.js";

describe("background tasks service", () => {
  test("comando que nem inicia é erro na hora", async () => {
    const res = await runBuiltin("execute_command", { command: "echo \0", runInBackground: true }, { backgroundTasks: new BackgroundTasks() });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("Erro ao iniciar processo");
  });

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

  describe("wait", () => {
    const call = async (tasks: BackgroundTasks, args: Record<string, unknown>, ctx: Parameters<typeof runBuiltin>[2] = {}) => {
      const started = Date.now();
      const res = await runBuiltin("manage_background_task", { action: "wait", ...args }, { backgroundTasks: tasks, ...ctx });
      return { ...res, elapsed: Date.now() - started };
    };

    test("volta quando a tarefa termina, com o resultado, e o aviso automático não se repete", async () => {
      const tasks = new BackgroundTasks();
      const announced: string[] = [];
      tasks.onSettled((task) => announced.push(task.id));
      const taskId = tasks.startCommand("sleep 0.3; echo pronto-42");
      const res = await call(tasks, { taskId });
      expect(res.isError).toBe(false);
      expect(JSON.parse(res.result)).toMatchObject({ status: "completed", result: "pronto-42" });
      expect(res.elapsed).toBeLessThan(20_000);
      expect(announced).toEqual([]);

      // Already finished: answers at once. A task nobody waits for is still announced.
      expect(JSON.parse((await call(tasks, { taskId })).result).status).toBe("completed");
      const other = tasks.startCommand("exit 0");
      for (let i = 0; i < 1_000 && !announced.length; i++) await sleep(20);
      expect(announced).toEqual([other]);
    });

    test("no limite, devolve o andamento, e a tarefa segue e avisa no fim", async () => {
      const tasks = new BackgroundTasks();
      const announced: string[] = [];
      tasks.onSettled((task) => announced.push(task.id));
      tasks.register({ id: "t", type: "subagent", description: "x", status: "running", startedAt: new Date().toISOString() });
      tasks.updatePartial("t", "metade");
      const res = await call(tasks, { taskId: "t", timeout: 1 });
      expect(JSON.parse(res.result)).toMatchObject({ status: "running", partialOutput: "metade" });
      tasks.settle("t", "completed", "fim");
      expect(announced).toEqual(["t"]);
    });

    test("cancelar, encerrar a tarefa ou chegar uma mensagem termina a espera", async () => {
      const tasks = new BackgroundTasks();
      const running = (id: string) => tasks.register({ id, type: "subagent", description: id, status: "running", startedAt: new Date().toISOString() });
      for (const id of ["a", "b", "c"]) running(id);

      const controller = new AbortController();
      const aborted = call(tasks, { taskId: "a" }, { signal: controller.signal });
      const killed = call(tasks, { taskId: "b" });
      let notify = () => {};
      let unsubscribed = 0;
      const steered = call(tasks, { taskId: "c" }, { onSteering: (listener) => { notify = listener; return () => { unsubscribed++; }; } });
      await sleep(50);
      controller.abort();
      tasks.kill("b");
      notify();

      expect((await aborted).isError).toBe(true);
      expect(JSON.parse((await killed).result).status).toBe("killed");
      expect(JSON.parse((await steered).result).status).toBe("running");
      expect(unsubscribed).toBe(1);

      // A message already queued when the wait starts: does not wait at all.
      const queued = await call(tasks, { taskId: "c" }, { onSteering: (listener) => { listener(); return () => { unsubscribed++; }; } });
      expect(queued.elapsed).toBeLessThan(2_000);
      expect(unsubscribed).toBe(2);
    });

    test("tarefa de outra execução: diz para não esperar", async () => {
      for (const action of ["wait", "status"]) {
        const res = await call(new BackgroundTasks(), { action, taskId: "cmd_antiga" });
        expect(res.isError).toBe(true);
        expect(res.result).toContain("não passam de uma execução");
      }
    });

    test("só onde a resposta encerra as tarefas, o início avisa", async () => {
      const tasks = new BackgroundTasks();
      const start = async (tasksEndWithTurn: boolean) =>
        (await runBuiltin("execute_command", { command: "true", runInBackground: true }, { backgroundTasks: tasks, tasksEndWithTurn })).result;
      expect(await start(true)).toContain("encerrada quando você der a resposta final");
      expect(await start(false)).not.toContain("resposta final");
      await tasks.killAll();
    });
  });
});
