import { createInterface } from "node:readline/promises";
import type { CompletionResult } from "../services/completion.js";
import { createStyler, divider, graphemes, wrapItems, wrappedLength, type Styler } from "./ansi.js";

export type PromptEvent =
  | { type: "submit"; text: string }
  | { type: "eof" }
  /** `draft` is the text typed and not submitted yet; give it back through `initialText`. */
  | { type: "clear"; draft?: string }
  /** A background task finished while waiting for input: the text starts a new turn. */
  | { type: "wakeup"; text: string; draft?: string };

export interface PromptOptions {
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  styler?: Styler;
  placeholder?: string;
  history: string[];
  /** Unsent text that the prompt starts with. */
  initialText?: string;
  getStatusBar: () => string;
  onCycleMode: () => void;
  onCycleReasoning: () => void;
  /** Registers the wakeup source; `emit` resolves the idle prompt with `{ type: "wakeup" }`. */
  subscribeWakeup?: (emit: (text: string) => void) => () => void;
  /** Autocomplete for `@arquivo` and `/comando` (Tab accepts, ↑/↓ select, Esc closes). */
  getSuggestions?: (text: string, cursor: number) => CompletionResult | undefined;
  /** Called on terminal resize after the prompt box is erased, before it is redrawn. */
  redrawHeader?: (columns: number) => void;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * Text pasted into the prompt is untrusted terminal input: ESC/control characters would be
 * written back by `draw()` and could inject terminal sequences (e.g. OSC 52 clipboard writes).
 * Keep newlines as line breaks, turn tabs into spaces and drop C0/C1 controls (including DEL).
 */
export function sanitizePastedText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

/** Number of physical terminal rows a single logical line occupies at `columns` width. */
export function visualRowCount(line: string, columns: number): number {
  const width = Math.max(1, columns);
  return Math.max(1, Math.ceil(wrappedLength(line, width) / width));
}

export interface PromptCursorLayout {
  totalRows: number;
  /** Visual rows from the top of the prompt box (0-indexed) to the cursor row. */
  cursorRowOffset: number;
  /** Visual rows to move up from the last rendered row to reach the cursor row. */
  upFromBottom: number;
  /** 0-based column offset from the start of the cursor's visual row. */
  cursorCol: number;
}

/**
 * Computes exact visual row offsets for a prompt box (`[topDiv, promptLine, ...rest]`)
 * so redraws and `clearBox()` erase every wrapped line cleanly without leaving orphan dividers.
 */
export function computePromptLayout(
  lines: readonly string[],
  promptLineIndex: number,
  cursorCharPos: number,
  columns: number
): PromptCursorLayout {
  const width = Math.max(1, columns);
  const rowCounts = lines.map((line) => visualRowCount(line, width));
  const totalRows = rowCounts.reduce((sum, rows) => sum + rows, 0);
  const promptStartRow = rowCounts.slice(0, promptLineIndex).reduce((sum, rows) => sum + rows, 0);
  const promptRows = rowCounts[promptLineIndex] ?? 1;

  const rawSubRow = Math.floor(cursorCharPos / width);
  const clamped = rawSubRow >= promptRows;
  const cursorSubRow = clamped ? promptRows - 1 : rawSubRow;
  const cursorCol = clamped ? width - 1 : cursorCharPos % width;

  const cursorRowOffset = promptStartRow + cursorSubRow;
  const bottomRow = Math.max(0, totalRows - 1);
  const upFromBottom = Math.max(0, bottomRow - cursorRowOffset);
  return { totalRows, cursorRowOffset, upFromBottom, cursorCol };
}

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
    let text = opts.initialText ?? "";
    let cursor = text.length;
    let historyIndex = opts.history.length;
    let draft = "";
    let pasting = false;
    let ctrlCCount = 0;
    let renderedLines = 0;
    /** Box lines and cursor position of the last draw, to recompute row offsets after a resize. */
    let drawnLines: string[] = [];
    let drawnBeforeCursor = "";
    let unsubscribeWakeup: (() => void) | undefined;
    let finished = false;
    let suggestions: CompletionResult | undefined;
    let suggestIndex = 0;
    /** Text+cursor state where Esc dismissed the popup (any edit clears the suppression). */
    let suppressedKey: string | null = null;

    const cols = () => Math.max(1, output.columns || 80);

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
      computeSuggestions(); // keys that arrived together were not drawn yet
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
      // Rows from the top of the box to the cursor, recomputed at the current width: after a
      // resize the terminal reflowed the drawn lines, so any offset saved at the old width is
      // stale and would leave orphan divider lines above the redrawn box.
      const { cursorRowOffset } = computePromptLayout(drawnLines, 1, wrappedLength(drawnBeforeCursor, cols()), cols());
      if (cursorRowOffset > 0) output.write(`\x1b[${cursorRowOffset}A`);
      output.write("\r\x1b[J");
      renderedLines = 0;
    };

    const draw = () => {
      clearBox();
      const width = cols();
      const lineDiv = divider(width, s);
      const display = text.length > 0 ? text.replace(/\n/g, " ↵ ") : s.gray(placeholder);
      const promptLine = `${s.bold(s.magenta(">"))} ${display}`;
      // Breaks between items, never in the middle of a word.
      const status = wrapItems(opts.getStatusBar().split("  "), "  ", width);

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
      const lines = [lineDiv, promptLine, ...suggestionLines, lineDiv, ...status];
      output.write(lines.join("\n"));

      // Position cursor on the active character inside the (possibly wrapped) prompt line.
      const beforeCursor = `> ${text.slice(0, cursor).replace(/\n/g, " ↵ ")}`;
      const layout = computePromptLayout(lines, 1, wrappedLength(beforeCursor, width), width);
      renderedLines = layout.totalRows;
      drawnLines = lines;
      drawnBeforeCursor = beforeCursor;

      if (layout.upFromBottom > 0) output.write(`\x1b[${layout.upFromBottom}A`);
      output.write("\r");
      if (layout.cursorCol > 0) output.write(`\x1b[${layout.cursorCol}C`);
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

    const onResize = () => {
      clearBox();
      opts.redrawHeader?.(cols());
      draw();
    };

    /** Whole characters next to the cursor, so emoji are never split in half. */
    const charBefore = () => graphemes(text.slice(0, cursor)).pop() ?? "";
    const charAfter = () => graphemes(text.slice(cursor))[0] ?? "";
    const withDraft = () => (text ? { draft: text } : {});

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
          insert(sanitizePastedText(chunk));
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
            cursor += charAfter().length;
            data = data.slice(3);
            continue;
          }
          if (data.startsWith("\x1b[D")) {
            cursor -= charBefore().length;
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
            text = text.slice(0, cursor) + text.slice(cursor + charAfter().length);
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
          computeSuggestions();
          if (suggestions?.kind === "command" && suggestions.items.length) {
            acceptSuggestion();
          }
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
          finish({ type: "clear", ...withDraft() });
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
          const prefix = text.slice(0, cursor - charBefore().length);
          text = prefix + text.slice(cursor);
          cursor = prefix.length;
          continue;
        }
        if (ch === "\t") {
          // Tab accepts the highlighted completion (no-op when the popup is closed).
          if (acceptSuggestion()) draw();
          continue;
        }
        // Control characters that are not handled above (including 8-bit C1 controls) are
        // dropped instead of being echoed into the terminal and sent to the model.
        if (ch >= " " && !(ch >= "\u007f" && ch <= "\u009f")) {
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
      unsubscribeWakeup = opts.subscribeWakeup((wakeup) => finish({ type: "wakeup", text: wakeup, ...withDraft() }));
    }
  });
}
