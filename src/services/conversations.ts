import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { tempSiblingPath } from "../fs-util.js";
import type { ChatMessage, TodoItem } from "../types.js";
import type { SnapshotInfo } from "./snapshot.js";

/** Conversation ids: the store and the MCP server validate with the same rule. */
export const VALID_ID = /^[a-z0-9-]{1,64}$/;
const HEADER_MAX_BYTES = 16 * 1024;
const RENAME_ATTEMPTS = 5;
const TITLE_MAX_CHARS = 80;
/** A save takes milliseconds: a lock older than this was left by a process that died. */
const LOCK_STALE_MS = 5000;
const LOCK_RETRY_MS = 15;

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
  /**
   * Random per save: tells two saves apart even within the same millisecond, which
   * `updatedAt` alone does not. Files saved before it existed fall back to `updatedAt`.
   */
  rev?: string;
}

export interface ToolActivity {
  /** Unique in this session, unlike `id`, which comes from the provider. */
  key: number;
  id: string;
  name: string;
  args: string;
  result?: string;
  isError?: boolean;
  /** Number of messages already shown when the tool ran: places the card in the timeline. */
  afterMessage: number;
}

export interface StoredMessage {
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
}

export interface ConversationBody {
  /** API history, always made of complete turns. */
  history: ChatMessage[];
  messages: StoredMessage[];
  activities: ToolActivity[];
  todos: TodoItem[];
  /**
   * Files before a turn still running when it was saved. Only a crash leaves it in the file: the
   * save at the end of the turn drops it.
   */
  undo?: SnapshotInfo;
}

function validSnapshot(value: any): SnapshotInfo | undefined {
  // The hash goes to the git command line.
  if (typeof value?.tree !== "string" || !/^[0-9a-f]{40,64}$/.test(value.tree)) return undefined;
  if (typeof value.repoRoot !== "string" || typeof value.capturedAt !== "number") return undefined;
  return { tree: value.tree, repoRoot: value.repoRoot, capturedAt: value.capturedAt };
}

export function newRevision(): string {
  return randomBytes(8).toString("hex");
}

/** What `save` compares to tell whether another window wrote the file. */
function stampOf(header: ConversationSummary): string {
  return typeof header.rev === "string" && header.rev ? header.rev : header.updatedAt;
}

export function newConversationId(): string {
  return `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

/** A title typed by the user: one line, bounded. Empty when nothing usable is left. */
export function cleanTitle(raw: string): string {
  const line = raw.replace(/[\x00-\x1F\x7F]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > TITLE_MAX_CHARS ? `${line.slice(0, TITLE_MAX_CHARS - 3)}...` : line;
}

export function conversationTitle(firstMessage: string): string {
  const line = firstMessage.split("\n").find((l) => l.trim())?.trim() ?? "";
  if (!line) return "Conversa";
  return line.length > TITLE_MAX_CHARS ? `${line.slice(0, TITLE_MAX_CHARS - 3)}...` : line;
}

/**
 * Every assistant message with tool calls must be followed by their results, or the API
 * rejects the whole conversation. Cuts the history at the first turn that breaks this.
 */
export function completeHistory(history: ChatMessage[]): ChatMessage[] {
  let end = 0;
  let i = 0;
  while (i < history.length) {
    const message = history[i]!;
    if (message.role === "tool") break; // a result without its call
    i++;
    if (message.toolCalls?.length) {
      const wanted = new Set(message.toolCalls.map((call) => call.id));
      while (i < history.length && history[i]!.role === "tool") {
        wanted.delete(history[i]!.toolCallId ?? "");
        i++;
      }
      if (wanted.size) break;
    }
    end = i;
  }
  return history.slice(0, end);
}

function isSummary(value: any): value is ConversationSummary {
  return (
    typeof value?.id === "string" &&
    VALID_ID.test(value.id) &&
    typeof value.title === "string" &&
    typeof value.updatedAt === "string" &&
    typeof value.messageCount === "number"
  );
}

/**
 * The conversations of one project, one `<id>.jsonl` file each: a line with the summary, so
 * listing does not read whole histories, and a line with the content. Files are replaced
 * atomically, so a crash in the middle of a save keeps the previous version.
 */
export class ConversationStore {
  private queue: Promise<unknown> = Promise.resolve();
  /** Where a conflict sent the saves of a session: the ones already queued must follow to the same copy. */
  private readonly copies = new WeakMap<ReadonlySet<string>, string>();

  constructor(private readonly dir: string) {}

  private file(id: string): string {
    // The id comes from the page: it must never leave this folder.
    if (!VALID_ID.test(id)) throw new Error(`id de conversa inválido: ${id}`);
    return join(this.dir, `${id}.jsonl`);
  }

  private async readHeader(name: string): Promise<ConversationSummary | null> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(join(this.dir, name), "r");
      const buffer = Buffer.alloc(HEADER_MAX_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, HEADER_MAX_BYTES, 0);
      const text = buffer.toString("utf8", 0, bytesRead);
      const end = text.indexOf("\n");
      if (end === -1) return null;
      const header: unknown = JSON.parse(text.slice(0, end));
      return isSummary(header) && `${header.id}.jsonl` === name ? header : null;
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  /** Every conversation file with its summary, null when the file is damaged. */
  private async headers(): Promise<{ name: string; header: ConversationSummary | null }[]> {
    let names: string[];
    try {
      names = (await readdir(this.dir)).filter((name) => name.endsWith(".jsonl"));
    } catch {
      return []; // no conversation saved yet
    }
    return Promise.all(names.map(async (name) => ({ name, header: await this.readHeader(name) })));
  }

  /** Most recent first. Damaged files are counted and left alone. */
  async list(): Promise<{ items: ConversationSummary[]; damaged: number }> {
    const headers = await this.headers();
    const items = headers.map((entry) => entry.header).filter((h): h is ConversationSummary => h !== null);
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { items, damaged: headers.length - items.length };
  }

  /** Paths of the files `list` counts as damaged, for `siliconflower doctor` to name them. */
  async damagedFiles(): Promise<string[]> {
    return (await this.headers()).filter((entry) => entry.header === null).map((entry) => join(this.dir, entry.name));
  }

  /** Throws when the conversation does not exist or is damaged. */
  async load(id: string): Promise<ConversationBody> {
    const text = await readFile(this.file(id), "utf8");
    const end = text.indexOf("\n");
    if (end === -1) throw new Error("arquivo de conversa incompleto");
    const body = JSON.parse(text.slice(end + 1));
    if (!Array.isArray(body?.history) || !Array.isArray(body?.messages)) {
      throw new Error("arquivo de conversa em formato inválido");
    }
    const undo = validSnapshot(body.undo);
    return {
      ...(undo ? { undo } : {}),
      history: completeHistory(body.history),
      messages: body.messages.filter((m: any) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string"),
      activities: Array.isArray(body.activities) ? body.activities : [],
      todos: Array.isArray(body.todos) ? body.todos : [],
    };
  }

  /** Writes run one at a time: two renames of the same file could otherwise cross. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Runs `task` while no other process writes this conversation. Without it, two windows saving
   * at the same moment both find the file unchanged, and the last one erases the other's turn.
   */
  private async locked<T>(target: string, task: () => Promise<T>): Promise<T> {
    const lock = `${target}.lock`;
    for (;;) {
      try {
        await (await open(lock, "wx")).close();
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const held = await stat(lock).catch(() => undefined);
      if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) await rm(lock, { force: true });
      else await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
    try {
      return await task();
    } finally {
      await rm(lock, { force: true }).catch(() => {});
    }
  }

  /** Revision of the saved file (`rev`, or `updatedAt` in older files); undefined when there is none. */
  async stamp(id: string): Promise<string | undefined> {
    this.file(id); // validates the id
    const header = await this.readHeader(`${id}.jsonl`);
    return header ? stampOf(header) : undefined;
  }

  /**
   * Saves the conversation and returns the id it was saved under. `expected` holds
   * the stamps (see `stamp`) this session saw or wrote: when the file has another one, a second
   * window (browser and app on the same project) wrote it meanwhile, and saving over it
   * would lose that window's turns. The conversation is then saved as a copy, under a new id.
   * The check runs inside the queue, so a delete or a save already queued comes first.
   */
  async save(summary: ConversationSummary, body: ConversationBody, expected?: string | ReadonlySet<string>): Promise<string> {
    this.file(summary.id); // validates the id before anything is queued
    let id = summary.id;
    await this.enqueue(async () => {
      await mkdir(this.dir, { recursive: true });
      if (expected !== undefined && typeof expected !== "string") id = this.copies.get(expected) ?? id;
      await this.locked(this.file(id), async () => {
        if (expected !== undefined) {
          const header = await this.readHeader(`${id}.jsonl`);
          const known = header && (typeof expected === "string" ? stampOf(header) === expected : expected.has(stampOf(header)));
          if (header && !known) {
            id = newConversationId();
            if (typeof expected !== "string") this.copies.set(expected, id);
          }
        }
        const target = this.file(id);
        const temp = tempSiblingPath(target);
        await writeFile(temp, `${JSON.stringify({ ...summary, id })}\n${JSON.stringify(body)}\n`, "utf8");
        await this.replace(temp, target);
      });
    });
    return id;
  }

  /** Changes only the title: the date stays, so the conversation keeps its place in the list. */
  async rename(id: string, title: string): Promise<void> {
    const target = this.file(id);
    return this.enqueue(() => this.locked(target, async () => {
      const text = await readFile(target, "utf8");
      const end = text.indexOf("\n");
      if (end === -1) throw new Error("arquivo de conversa incompleto");
      const header: unknown = JSON.parse(text.slice(0, end));
      if (!isSummary(header)) throw new Error("arquivo de conversa em formato inválido");
      const temp = tempSiblingPath(target);
      await writeFile(temp, `${JSON.stringify({ ...header, title })}${text.slice(end)}`, "utf8");
      await this.replace(temp, target);
    }));
  }

  /** An antivirus or indexer holding the old file makes the rename fail for a moment. */
  private async replace(temp: string, target: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(temp, target);
        return;
      } catch (error) {
        if (attempt >= RENAME_ATTEMPTS) {
          await rm(temp, { force: true }).catch(() => {});
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      }
    }
  }

  /** Waits for the saves already queued: one finishing later would bring the file back. */
  async remove(id: string): Promise<void> {
    const target = this.file(id);
    return this.enqueue(() => rm(target, { force: true }));
  }
}
