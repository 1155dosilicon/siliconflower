import { StringDecoder } from "node:string_decoder";
import type { ChildProcess } from "node:child_process";
import { log } from "../logger.js";
import { pkexecExtension } from "../command-risk.js";
import { startShell, killProcessTree, describeFailure } from "../shell.js";

export type BackgroundTaskType = "command" | "subagent";
export type BackgroundTaskStatus = "running" | "completed" | "failed" | "killed";

export interface BackgroundTaskRecord {
  id: string;
  type: BackgroundTaskType;
  description: string;
  command?: string;
  /** Working directory the command/subagent runs in. */
  cwd?: string;
  role?: string;
  status: BackgroundTaskStatus;
  result?: string;
  startedAt: string;
  completedAt?: string;
  /** Subagent that started this command: ending it ends the command too. */
  parentId?: string;
  processRef?: ChildProcess;
  cancel?: () => void;
  /** Settles when a cancelled subagent has really stopped, with the commands it was running. */
  done?: Promise<unknown>;
}

/** What a front end sees: the task record without the live process handle and cancel hook. */
export type BackgroundTaskView = Omit<BackgroundTaskRecord, "processRef" | "cancel" | "done">;

/** What a running command has printed so far is kept up to here (its end, the newest part). */
const MAX_PARTIAL_CHARS = 16_000;
// Finished (non-running) records are never removed otherwise, so a long-lived session
// running many background commands/subagents would grow this map without bound.
const MAX_FINISHED_TASKS = 200;
/** How long `killAll` waits for a subagent: more than the SIGTERM grace, less than a front end's exit limit. */
const SUBAGENT_STOP_MS = 3_000;

/**
 * Registry of the background commands and subagents of one session. Each session owns one
 * (through SessionContext), so two sessions in the same process no longer see each other's
 * tasks or wake each other up.
 */
export class BackgroundTasks {
  private readonly tasks = new Map<string, BackgroundTaskRecord>();
  private readonly changeListeners = new Set<() => void>();
  private readonly settleListeners = new Set<(task: BackgroundTaskView) => void>();
  /** Calls of `wait` still pending, by task id. */
  private readonly waiters = new Map<string, Set<() => void>>();
  /** Tasks already marked as killed whose processes may still be alive. */
  private readonly stopping = new Set<Promise<unknown>>();

  /** Called when a task starts, ends or is killed. Returns the unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /**
   * Called once when a running task finishes by itself (completed or failed; a killed task
   * does not wake anyone up). Returns the unsubscribe function.
   */
  onSettled(listener: (task: BackgroundTaskView) => void): () => void {
    this.settleListeners.add(listener);
    return () => this.settleListeners.delete(listener);
  }

  private notifyChange(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // A listener of the interface must never break a task.
      }
    }
  }

  /** Wakes whoever waits for this task. Returns whether somebody did. */
  private releaseWaiters(id: string): boolean {
    const waiting = this.waiters.get(id);
    if (!waiting?.size) return false;
    this.waiters.delete(id);
    for (const release of waiting) release();
    return true;
  }

  /**
   * Waits until the task ends, up to `ms`. Ends early when `signal` aborts or `interrupt`
   * (which subscribes a callback and returns the unsubscribe function) calls back. Returns
   * the task as it is then, or undefined when the id is unknown.
   */
  async wait(
    id: string,
    ms: number,
    signal?: AbortSignal,
    interrupt?: (listener: () => void) => () => void
  ): Promise<BackgroundTaskView | undefined> {
    const task = this.tasks.get(id);
    if (!task) return undefined;
    if (task.status === "running" && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const waiting = this.waiters.get(id) ?? new Set<() => void>();
        this.waiters.set(id, waiting);
        let unsubscribe: (() => void) | undefined;
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          waiting.delete(finish);
          signal?.removeEventListener("abort", finish);
          unsubscribe?.();
          resolve();
        };
        const timer = setTimeout(finish, ms);
        waiting.add(finish);
        signal?.addEventListener("abort", finish, { once: true });
        unsubscribe = interrupt?.(finish);
        if (finished) unsubscribe?.();
      });
    }
    return viewOf(task);
  }

  private notifySettled(task: BackgroundTaskRecord): void {
    // Whoever waits gets the result from `wait`: announcing it too would send it twice.
    if (this.releaseWaiters(task.id)) return;
    const view = viewOf(task);
    for (const listener of this.settleListeners) {
      try {
        listener(view);
      } catch {
        // A listener of the session must never break a task.
      }
    }
  }

  private pruneFinishedTasks(): void {
    const finished = [...this.tasks.entries()].filter(([, t]) => t.status !== "running");
    const excess = finished.length - MAX_FINISHED_TASKS;
    if (excess <= 0) return;
    // Prune by completion time, not by insertion (start) order: a task started long ago that
    // just finished is the most recent result and must outlive older finished tasks. The sort
    // is stable, so insertion order breaks ties.
    finished.sort(([, a], [, b]) => {
      const at = Date.parse(a.completedAt ?? a.startedAt);
      const bt = Date.parse(b.completedAt ?? b.startedAt);
      const aKnown = Number.isFinite(at);
      const bKnown = Number.isFinite(bt);
      if (aKnown && bKnown && at !== bt) return at - bt;
      if (aKnown !== bKnown) return aKnown ? -1 : 1;
      return 0;
    });
    for (const [id] of finished.slice(0, excess)) this.tasks.delete(id);
  }

  register(task: BackgroundTaskRecord): void {
    this.tasks.set(task.id, task);
    this.notifyChange();
  }

  /** Updates the in-progress partial output of a running task (command or subagent). */
  updatePartial(id: string, text: string): void {
    const task = this.tasks.get(id);
    if (!task || task.status !== "running") return;
    task.result = text.slice(-MAX_PARTIAL_CHARS);
  }

  settle(id: string, status: Extract<BackgroundTaskStatus, "completed" | "failed">, result: string): void {
    const task = this.tasks.get(id);
    if (!task || task.status !== "running") return;
    task.status = status;
    task.result = result;
    task.completedAt = new Date().toISOString();
    this.pruneFinishedTasks();
    this.notifyChange();
    this.notifySettled(task);
  }

  /** `redact` takes the known keys out of the output, before only its end is kept. */
  startCommand(
    command: string,
    cwd: string = process.cwd(),
    timeout = 300000,
    parentId?: string,
    redact: (text: string) => string = (text) => text
  ): string {
    timeout = Number.isFinite(timeout) ? Math.min(3_600_000, Math.max(1_000, Math.floor(timeout))) : 300_000;
    const taskId = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const taskRecord: BackgroundTaskRecord = {
      id: taskId,
      type: "command",
      description: `Comando: ${command}`,
      command,
      cwd,
      ...(parentId ? { parentId } : {}),
      status: "running",
      startedAt: new Date().toISOString(),
    };

    this.tasks.set(taskId, taskRecord);
    let child: ChildProcess;
    try {
      const started = startShell(command, { cwd, timeout, extend: pkexecExtension(command) });
      child = started.child;
      // A server or a watcher never ends: its output so far must be readable while it runs.
      const keepPartial = (decoder: StringDecoder) => (chunk: Buffer) => {
        if (taskRecord.status !== "running") return;
        // Over the joined text: a key may arrive in two chunks, and so may a letter.
        taskRecord.result = redact((taskRecord.result ?? "") + decoder.write(chunk)).slice(-MAX_PARTIAL_CHARS);
      };
      child.stdout?.on("data", keepPartial(new StringDecoder("utf8")));
      child.stderr?.on("data", keepPartial(new StringDecoder("utf8")));
      void started.done.then((res) => {
        taskRecord.completedAt = new Date().toISOString();
        // The process handle is no longer useful once it exits; drop it so it can be collected.
        taskRecord.processRef = undefined;
        const stdoutBuf = redact(res.stdout).trim();
        const stderrBuf = redact(res.stderr).trim();

        let finalOutput = stdoutBuf;
        if (stderrBuf) {
          finalOutput += (finalOutput ? "\n--- STDERR ---\n" : "") + stderrBuf;
        }

        if (taskRecord.status === "killed") return;

        const failure = describeFailure(res, res.timeoutMs ?? timeout);
        if (failure) {
          taskRecord.status = "failed";
          taskRecord.result = `Erro (${failure})\n${finalOutput}`;
        } else {
          taskRecord.status = "completed";
          taskRecord.result = finalOutput || "(Comando em background concluído sem saída)";
        }
        void log("info", `[Background Task ${taskId}] concluída com status: ${taskRecord.status}`);
        this.pruneFinishedTasks();
        this.notifyChange();
        this.notifySettled(taskRecord);
      });
    } catch (error) {
      taskRecord.status = "failed";
      taskRecord.completedAt = new Date().toISOString();
      taskRecord.result = `Erro ao iniciar processo: ${error instanceof Error ? error.message : String(error)}`;
      this.notifyChange();
      return taskId;
    }

    taskRecord.processRef = child;
    this.notifyChange();
    log("info", `[Background Task ${taskId}] iniciada: ${command}`);

    return taskId;
  }

  list(): BackgroundTaskView[] {
    return Array.from(this.tasks.values()).map(viewOf);
  }

  get(id: string): BackgroundTaskView | undefined {
    const task = this.tasks.get(id);
    return task ? viewOf(task) : undefined;
  }

  /** Stops what the task runs; `killAll` waits for it, since an exit before SIGKILL leaves orphans. */
  private stop(task: BackgroundTaskRecord): void {
    const ends: Promise<unknown>[] = [];
    // killProcessTree ends the whole process group, so children are not orphaned.
    if (task.processRef) ends.push(killProcessTree(task.processRef));
    try {
      task.cancel?.();
    } catch {
      // Best effort cancellation
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (task.done) ends.push(Promise.race([task.done, new Promise((late) => { timer = setTimeout(late, SUBAGENT_STOP_MS); })]));
    const ended = Promise.allSettled(ends).then(() => {
      clearTimeout(timer);
      this.stopping.delete(ended);
    });
    this.stopping.add(ended);
  }

  /**
   * Ends every running task, for a front end that is closing: `process.exit` would otherwise
   * leave the commands running as orphans. Resolves when their process trees are gone, those
   * of tasks killed just before included.
   */
  async killAll(): Promise<void> {
    for (const task of this.tasks.values()) {
      if (task.status !== "running") continue;
      this.stop(task);
      task.status = "killed";
      task.completedAt = new Date().toISOString();
      task.result = "(Processo em background interrompido ao fechar o aplicativo)";
      this.releaseWaiters(task.id);
    }
    this.notifyChange();
    await Promise.allSettled([...this.stopping]);
  }

  /** Resolves when the tasks already killed have really stopped writing. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.stopping]);
  }

  kill(id: string): { success: boolean; message: string } {
    const task = this.tasks.get(id);
    if (!task) {
      return { success: false, message: `Tarefa com ID '${id}' não encontrada.` };
    }

    if (task.status !== "running") {
      return { success: false, message: `A tarefa '${id}' já foi concluída/encerrada com status '${task.status}'.` };
    }

    this.stop(task);
    task.status = "killed";
    task.completedAt = new Date().toISOString();
    const partial = task.result ? `\n${task.result}` : "";
    task.result = `(Processo em background interrompido pelo usuário)${partial}`;
    this.releaseWaiters(id);
    for (const child of [...this.tasks.values()]) {
      if (child.parentId === id && child.status === "running") this.kill(child.id);
    }
    this.pruneFinishedTasks();
    this.notifyChange();

    return { success: true, message: `Tarefa em background '${id}' foi encerrada com sucesso.` };
  }
}

function viewOf(task: BackgroundTaskRecord): BackgroundTaskView {
  const { processRef, cancel, done, ...rest } = task;
  return rest;
}

/** Registry used when no session context is given (tests and legacy call sites). */
export const defaultBackgroundTasks = new BackgroundTasks();

/* ----------------------- Legacy module-level functions ----------------------- */

export function onBackgroundTasksChange(listener: () => void): () => void {
  return defaultBackgroundTasks.onChange(listener);
}

export function registerBackgroundTask(task: BackgroundTaskRecord): void {
  defaultBackgroundTasks.register(task);
}

export function settleBackgroundTask(
  id: string,
  status: Extract<BackgroundTaskStatus, "completed" | "failed">,
  result: string
): void {
  defaultBackgroundTasks.settle(id, status, result);
}

export function startBackgroundCommand(command: string, cwd: string = process.cwd(), timeout = 300000): string {
  return defaultBackgroundTasks.startCommand(command, cwd, timeout);
}

export function listBackgroundTasks(): BackgroundTaskView[] {
  return defaultBackgroundTasks.list();
}

export function getBackgroundTask(id: string): BackgroundTaskView | undefined {
  return defaultBackgroundTasks.get(id);
}

export function killAllBackgroundTasks(): Promise<void> {
  return defaultBackgroundTasks.killAll();
}

export function killBackgroundTask(id: string): { success: boolean; message: string } {
  return defaultBackgroundTasks.kill(id);
}
