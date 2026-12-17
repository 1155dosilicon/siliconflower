import { resolve } from "node:path";
import { TodoStore } from "./todo.js";
import { BackgroundTasks } from "./services/background-tasks.js";
import { SubagentRegistry } from "./services/subagent.js";
import { FileStateStore } from "./services/smart-edit.js";
import { DiagnosticsStore, diagnosticsStoreFor } from "./services/diagnostics.js";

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
  /** Post-edit diagnostics already reported in this session (new errors per file). */
  readonly diagnostics: DiagnosticsStore;

  constructor(cwd: string = process.cwd()) {
    this.cwd = resolve(cwd);
    this.todos = new TodoStore();
    this.backgroundTasks = new BackgroundTasks();
    this.subagents = new SubagentRegistry();
    this.fileStates = new FileStateStore();
    // Keyed by the same owner shared with subagents, so a session and its subagents do not
    // report each other's errors as new while staying isolated from other sessions/workspaces.
    this.diagnostics = diagnosticsStoreFor(this.fileStates);
  }
}
