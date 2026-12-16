import { createInterface } from "node:readline/promises";
import type { CompletionResult } from "../services/completion.js";
import { createStyler, divider, type Styler } from "./ansi.js";

export type PromptEvent =
  | { type: "submit"; text: string }
  | { type: "eof" }
  | { type: "clear" }
  /** A background task finished while waiting for input: the text starts a new turn. */
  | { type: "wakeup"; text: string };

export interface PromptOptions {
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  styler?: Styler;
  placeholder?: string;
  history: string[];
  getStatusBar: () => string;
  onCycleMode: () => void;
  onCycleReasoning: () => void;
  /** Registers the wakeup source; `emit` resolves the idle prompt with `{ type: "wakeup" }`. */
  subscribeWakeup?: (emit: (text: string) => void) => () => void;
  /** Autocomplete for `@arquivo` and `/comando` (Tab accepts, ↑/↓ select, Esc closes). */
  getSuggestions?: (text: string, cursor: number) => CompletionResult | undefined;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * Interactive single/multi-line prompt with dividers and live status bar below it,
 * matching the classic Siliconflower terminal layout without fullscreen TUI flicker.
 */
export async function readPrompt(opts: PromptOptions): Promise<PromptEvent> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const s = opts.styler ?? createStyler(Boolean(output.isTTY));
  const placeholder = opts.placeholder ?? "digite para a LLM...";

  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== "function") {
    const rl = createInterface({ input, output });
    try {
      const line = await rl.question("> ");
      return { type: "submit", text: line };
    } catch {
      return { type: "eof" };
    } finally {
      rl.close();
    }
  }

  return new Promise<PromptEvent>((resolve) => {
    let text = "";
    let cursor = 0;
    let historyIndex = opts.history.length;
    let draft = "";
    let pasting = false;
    let ctrlCCount = 0;
    let renderedLines = 0;
    let cursorRowOffset = 0;
    let unsubscribeWakeup: (() => void) | undefined;
    let finished = false;
    let suggestions: CompletionResult | undefined;
    let suggestIndex = 0;
    /** Text+cursor state where Esc dismissed the popup (any edit clears the suppression). */
    let suppressedKey: string | null = null;

    const cols = () => Math.max(40, output.columns || 80);

    const computeSuggestions = () => {
      const key = `${text}\u0000${cursor}`;
      if (suppressedKey === key || !opts.getSuggestions) {
        suggestions = undefined;
        return;
      }
      const next = opts.getSuggestions(text, cursor);
      if (!next || next.items.length === 0) {
        suggestions = undefined;
        return;
      }
      if (!suggestions || suggestions.kind !== next.kind || suggestions.query !== next.query || suggestions.from !== next.from || suggestions.to !== next.to) {
        suggestIndex = 0;
      }
      suggestions = next;
      if (suggestIndex >= next.items.length) suggestIndex = 0;
    };

    const acceptSuggestion = (): boolean => {
      if (!suggestions || !suggestions.items.length) return false;
      const item = suggestions.items[Math.min(suggestIndex, suggestions.items.length - 1)]!;
      text = text.slice(0, suggestions.from) + item.insert + text.slice(suggestions.to);
      cursor = suggestions.from + item.insert.length;
      suggestions = undefined;
      suggestIndex = 0;
      return true;
    };

    const clearBox = () => {
      if (renderedLines === 0) return;
      // Move cursor to the top line of the prompt box and clear downward.
      if (cursorRowOffset > 0) output.write(`\x1b[${cursorRowOffset}A`);
      output.write("\r\x1b[J");
      renderedLines = 0;
      cursorRowOffset = 0;
    };

    const draw = () => {
      clearBox();
      const width = cols();
      const lineDiv = divider(width, s);
      const display = text.length > 0 ? text.replace(/\n/g, " ↵ ") : s.gray(placeholder);
      const promptLine = `${s.bold(s.magenta(">"))} ${display}`;
      const status = opts.getStatusBar();

      computeSuggestions();
      const suggestionLines: string[] = [];
      if (suggestions) {
        const maxLabel = Math.max(10, width - 10);
        suggestions.items.forEach((item, index) => {
          const selected = index === suggestIndex;
          const label = item.label.length > maxLabel ? `${item.label.slice(0, maxLabel - 1)}…` : item.label;
          const hint = item.hint ? s.gray(` — ${item.hint}`) : "";
          const marker = selected ? s.magenta("▸") : s.gray(" ");
          const shownLabel = selected ? s.bold(s.cyan(label)) : label;
          suggestionLines.push(`  ${marker} ${shownLabel}${hint}`);
        });
      }

      // Top divider, prompt, suggestions (optional), bottom divider, status bar.
      const lines = [lineDiv, promptLine, ...suggestionLines, lineDiv, status];
      output.write(lines.join("\n"));
      renderedLines = lines.length;

      // Position cursor on line index 1 (the prompt line) at the active character.
      const upFromBottom = lines.length - 1 - 1; // 2 lines up from status bar
      output.write(`\x1b[${upFromBottom}A\r`);
      const beforeCursor = text.slice(0, cursor).replace(/\n/g, " ↵ ");
      const colOffset = 2 + [...beforeCursor].length;
      if (colOffset > 0) output.write(`\x1b[${colOffset}C`);
      cursorRowOffset = 1;
    };

    const cleanup = () => {
      output.write("\x1b[?2004l"); // disable bracketed paste
      input.off("data", onData);
      output.off("resize", onResize);
      unsubscribeWakeup?.();
      unsubscribeWakeup = undefined;
      try {
        input.setRawMode(false);
      } catch {
        /* ignore */
      }
      input.pause();
    };

    const finish = (ev: PromptEvent) => {
      if (finished) return;
      finished = true;
      clearBox();
      cleanup();
      resolve(ev);
    };

    const onResize = () => draw();

    const insert = (str: string) => {
      text = text.slice(0, cursor) + str + text.slice(cursor);
      cursor += str.length;
      ctrlCCount = 0;
    };

    const onData = (buf: Buffer) => {
      let data = buf.toString("utf8");

      while (data.length > 0) {
        if (data.startsWith(PASTE_START)) {
          pasting = true;
          data = data.slice(PASTE_START.length);
          continue;
        }
        if (data.startsWith(PASTE_END)) {
          pasting = false;
          data = data.slice(PASTE_END.length);
          continue;
        }

        if (pasting) {
          const endIdx = data.indexOf(PASTE_END);
          const chunk = endIdx === -1 ? data : data.slice(0, endIdx);
          insert(chunk.replace(/\r\n?/g, "\n"));
          data = endIdx === -1 ? "" : data.slice(endIdx);
          continue;
        }

        // Escape sequences
        if (data[0] === "\x1b") {
          if (data === "\x1b") {
            // Bare Esc dismisses the suggestion popup without cancelling the prompt.
            if (suggestions) {
              suppressedKey = `${text}\u0000${cursor}`;
              suggestions = undefined;
              draw();
            }
            data = "";
            continue;
          }
          if (data.startsWith("\x1b[Z")) {
            // Shift+Tab -> cycle mode
            opts.onCycleMode();
            data = data.slice(3);
            continue;
          }
          if (data.startsWith("\x1b[A")) {
            // Up arrow -> suggestion previous when open, otherwise history previous
            if (suggestions && suggestions.items.length) {
              suggestIndex = (suggestIndex - 1 + suggestions.items.length) % suggestions.items.length;
              data = data.slice(3);
              draw();
              return;
            }
            if (historyIndex > 0) {
              if (historyIndex === opts.history.length) draft = text;
              historyIndex--;
              text = opts.history[historyIndex] ?? "";
              cursor = text.length;
            }
            data = data.slice(3);
            continue;
          }
          if (data.startsWith("\x1b[B")) {
            // Down arrow -> suggestion next when open, otherwise history next
            if (suggestions && suggestions.items.length) {
              suggestIndex = (suggestIndex + 1) % suggestions.items.length;
              data = data.slice(3);
              draw();
              return;
            }
            if (historyIndex < opts.history.length) {
              historyIndex++;
              text = historyIndex === opts.history.length ? draft : (opts.history[historyIndex] ?? "");
              cursor = text.length;
            }
            data = data.slice(3);
            continue;
          }
          if (data.startsWith("\x1b[C")) {
            if (cursor < text.length) cursor++;
            data = data.slice(3);
            continue;
          }
          if (data.startsWith("\x1b[D")) {
            if (cursor > 0) cursor--;
            data = data.slice(3);
            continue;
          }
          if (data.startsWith("\x1b[H") || data.startsWith("\x1bOH")) {
            cursor = 0;
            data = data.slice(3);
            continue;
          }
          if (data.startsWith("\x1b[F") || data.startsWith("\x1bOF")) {
            cursor = text.length;
            data = data.slice(3);
            continue;
          }
          if (data.startsWith("\x1b[3~")) {
            if (cursor < text.length) text = text.slice(0, cursor) + text.slice(cursor + 1);
            data = data.slice(4);
            continue;
          }
          if (data.startsWith("\x1b\r") || data.startsWith("\x1b\n")) {
            // Alt+Enter -> newline
            insert("\n");
            data = data.slice(2);
            continue;
          }
          // Skip other CSI / ESC sequences safely
          const csi = /^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(data);
          data = csi ? data.slice(csi[0].length) : data.slice(1);
          continue;
        }

        const ch = data[0]!;
        data = data.slice(1);

        if (ch === "\r" || ch === "\n") {
          finish({ type: "submit", text });
          return;
        }
        if (ch === "\x03") {
          // Ctrl+C
          if (text.length > 0) {
            text = "";
            cursor = 0;
            ctrlCCount = 0;
          } else {
            ctrlCCount++;
            if (ctrlCCount >= 2) {
              finish({ type: "eof" });
              return;
            }
            clearBox();
            output.write(s.gray("Pressione Ctrl+C novamente ou Ctrl+D para sair.\n"));
          }
          continue;
        }
        if (ch === "\x04") {
          // Ctrl+D
          if (!text.length) {
            finish({ type: "eof" });
            return;
          }
          continue;
        }
        if (ch === "\x14") {
          // Ctrl+T -> cycle reasoning
          opts.onCycleReasoning();
          continue;
        }
        if (ch === "\x0c") {
          // Ctrl+L -> clear screen
          finish({ type: "clear" });
          return;
        }
        if (ch === "\x01") {
          cursor = 0;
          continue;
        }
        if (ch === "\x05") {
          cursor = text.length;
          continue;
        }
        if (ch === "\x15") {
          text = text.slice(cursor);
          cursor = 0;
          continue;
        }
        if (ch === "\x0b") {
          text = text.slice(0, cursor);
          continue;
        }
        if (ch === "\x17") {
          // Ctrl+W -> delete previous word
          const before = text.slice(0, cursor).replace(/\S+\s*$/, "");
          text = before + text.slice(cursor);
          cursor = before.length;
          continue;
        }
        if (ch === "\x7f" || ch === "\x08") {
          // Backspace
          if (cursor > 0) {
            const chars = [...text.slice(0, cursor)];
            chars.pop();
            const prefix = chars.join("");
            text = prefix + text.slice(cursor);
            cursor = prefix.length;
          }
          continue;
        }
        if (ch === "\t") {
          // Tab accepts the highlighted completion (no-op when the popup is closed).
          if (acceptSuggestion()) draw();
          continue;
        }
        if (ch >= " ") {
          insert(ch);
        }
      }

      draw();
    };

    input.setRawMode(true);
    input.resume();
    output.write("\x1b[?2004h"); // enable bracketed paste
    input.on("data", onData);
    output.on("resize", onResize);
    draw();
    if (opts.subscribeWakeup) {
      unsubscribeWakeup = opts.subscribeWakeup((text) => finish({ type: "wakeup", text }));
    }
  });
}
