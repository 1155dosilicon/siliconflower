import { resolve } from "node:path";
import { TodoStore } from "./todo.js";
import { BackgroundTasks } from "./services/background-tasks.js";
import { SubagentRegistry } from "./services/subagent.js";
import { FileStateStore } from "./services/smart-edit.js";

/**
 * Everything a session owns that used to be a process-wide singleton: the working directory,
 * the todo list, the background tasks and the subagent sessions. Tools read these from their
 * ToolContext, so two sessions (or a subagent in a worktree) no longer share state.
 */
export class SessionContext {
  readonly cwd: string;
  readonly todos: TodoStore;
  readonly backgroundTasks: BackgroundTasks;
  readonly subagents: SubagentRegistry;
  /** Fingerprints of files read/written by this session (stale-file check). */
  readonly fileStates: FileStateStore;

  constructor(cwd: string = process.cwd()) {
    this.cwd = resolve(cwd);
    this.todos = new TodoStore();
    this.backgroundTasks = new BackgroundTasks();
    this.subagents = new SubagentRegistry();
    this.fileStates = new FileStateStore();
  }
}
