import { Terminal } from "@xterm/headless";
import { spawn, type IPty } from "@lydell/node-pty";
import { sleep } from "./node.js";

const KEYS: Record<string, string> = {
  Enter: "\r",
  Escape: "\x1b",
  Up: "\x1b[A",
  Down: "\x1b[B",
  BTab: "\x1b[Z",
  BSpace: "\x7f",
  "C-t": "\x14",
  "C-u": "\x15",
};

/** A program in a Windows pseudoconsole, and what its window would show. Does the job of tmux. */
export class ConsoleScreen {
  private readonly view = new Terminal({ cols: 100, rows: 30, allowProposedApi: true });
  private readonly child: IPty;
  private code: number | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(command: string[], cwd: string, env: Record<string, string>) {
    const view = this.view;
    this.child = spawn(command[0]!, command.slice(1), { cols: 100, rows: 30, cwd, env: { ...process.env, ...env } });
    this.child.onData((data) => view.write(data));
    this.child.onExit(({ exitCode }) => { this.code = exitCode; });
    // The pseudoconsole asks the terminal things (cursor position), and waits for the answer.
    view.onData((data) => { if (!this.ended) this.child.write(data); });
  }

  text(): string {
    const { active } = this.view.buffer;
    return Array.from({ length: this.view.rows }, (_, y) => active.getLine(active.baseY + y)?.translateToString(true) ?? "").join("\n");
  }

  get exitCode(): number | null {
    return this.code;
  }

  get ended(): boolean {
    return this.exitCode !== null;
  }

  press(...keys: string[]): void {
    for (const key of keys) this.send(KEYS[key]!);
  }

  type(text: string, enter: boolean): void {
    this.send(text);
    if (!enter) return;
    // Like a person, only sends what is already in the box.
    const box = `│ ${text}`;
    this.queue = this.queue.then(async () => {
      for (let i = 0; i < 200 && !this.text().includes(box); i++) await sleep(25);
    });
    this.press("Enter");
  }

  /** Everything at once, as Windows Terminal hands over what is pasted. */
  paste(text: string): void {
    this.send(text.replace(/\n/g, "\r"));
  }

  async typed(): Promise<void> {
    await this.queue;
  }

  close(): void {
    if (!this.ended) this.child.kill();
  }

  /** One at a time with a pause: keys that arrive together are a paste. */
  private send(data: string): void {
    this.queue = this.queue.then(async () => {
      if (!this.ended) this.child.write(data);
      await sleep(50);
    });
  }
}
