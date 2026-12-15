import type { TodoItem } from "./types.js";

/**
 * Todo list of one session (or one conversation). A store per session keeps two sessions
 * (and two conversions) from overwriting each other's plan; the module-level helpers below
 * keep operating on a default store for callers that predate the SessionContext.
 */
export class TodoStore {
  private todos: TodoItem[] = [];
  private readonly listeners = new Set<(todos: TodoItem[]) => void>();

  get(): TodoItem[] {
    return this.todos;
  }

  set(todos: TodoItem[]): void {
    this.todos = todos;
    for (const listener of this.listeners) {
      listener(this.todos);
    }
  }

  /** Called when the list changes. Returns the unsubscribe function. */
  onChange(listener: (todos: TodoItem[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** Store used when no session context is given (tests and legacy call sites). */
export const defaultTodos = new TodoStore();

export function getTodos(): TodoItem[] {
  return defaultTodos.get();
}

export function setTodos(todos: TodoItem[]): void {
  defaultTodos.set(todos);
}

export function onTodosChange(listener: (todos: TodoItem[]) => void): () => void {
  return defaultTodos.onChange(listener);
}
