import { createStyler, stripControls, type Styler } from "./ansi.js";

/**
 * Renders inline Markdown spans (`code`, **bold**, *italic*, ~~strike~~, [label](url)) to ANSI.
 */
export function renderInlineMarkdown(text: string, s: Styler): string {
  // Split around inline code spans first so formatting inside backticks is never touched.
  const segments = text.split(/(`[^`\n]+`)/g);
  return segments
    .map((seg, i) => {
      if (i % 2 === 1) {
        return s.yellow(seg.slice(1, -1));
      }
      return seg
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, url: string) => `${s.cyan(label)} ${s.gray(`(${url})`)}`)
        .replace(/\*\*(?!\s)([^*\n]*[^*\s])\*\*/g, (_, inner: string) => s.bold(inner))
        .replace(/(?<!\w)__(?!\s)([^_\n]*[^_\s])__(?!\w)/g, (_, inner: string) => s.bold(inner))
        // Without colors there is no strikethrough: keep the markers so the meaning survives.
        .replace(/~~(?![\s~])([^~\n]*[^~\s])~~/g, (raw: string, inner: string) => (s.enabled ? s.strike(inner) : raw))
        .replace(/(^|[\s(])\*(?!\s)([^*\n]*[^*\s])\*(?=[\s).,!?:;]|$)/g, (_, pre: string, inner: string) => `${pre}${s.italic(inner)}`)
        .replace(/(^|[\s(])_(?!\s)([^_\n]*[^_\s])_(?=[\s).,!?:;]|$)/g, (_, pre: string, inner: string) => `${pre}${s.italic(inner)}`);
    })
    .join("");
}

/**
 * Stateful line-by-line Markdown renderer for streaming terminal output.
 * Lines complete immediately with ANSI styling; fenced code blocks keep their state across lines.
 */
export class StreamingMarkdownRenderer {
  private buffer = "";
  /** Marker that opened the current code block (``` or ~~~); empty outside a block. */
  private fence = "";
  private fenceLang = "";
  private readonly s: Styler;

  constructor(styler: Styler = createStyler()) {
    this.s = styler;
  }

  /** Feeds a streaming chunk and returns the ANSI output ready to print. */
  push(chunk: string): string {
    this.buffer += chunk.replace(/\r\n/g, "\n");
    let out = "";
    let nl = this.buffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      out += `${this.renderLine(line)}\n`;
      nl = this.buffer.indexOf("\n");
    }
    return out;
  }

  /** Flushes any trailing partial line at the end of a message. */
  flush(): string {
    if (!this.buffer) return "";
    const line = this.buffer;
    this.buffer = "";
    return `${this.renderLine(line)}\n`;
  }

  /** Renders the incomplete last line without consuming it (live preview while streaming). */
  preview(): string {
    if (!this.buffer) return "";
    const { fence, fenceLang } = this;
    const rendered = this.renderLine(this.buffer);
    this.fence = fence;
    this.fenceLang = fenceLang;
    return rendered;
  }

  private renderLine(raw: string): string {
    const s = this.s;
    const line = stripControls(raw);
    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    const closes = fence && this.fence && fence[1]!.startsWith(this.fence) && !fence[2]!.trim();
    const opens = fence && !this.fence && !(fence[1]![0] === "`" && fence[2]!.includes("`"));
    if (closes || opens) {
      if (opens) {
        this.fence = fence[1]!;
        this.fenceLang = fence[2]!.trim().toLowerCase();
        const label = this.fenceLang ? ` ${this.fenceLang} ` : "";
        return s.gray(`┌──${label}────────────────────────`);
      }
      this.fence = "";
      this.fenceLang = "";
      return s.gray("└──────────────────────────────");
    }

    if (this.fence) {
      if (this.fenceLang === "diff") {
        if (line.startsWith("+") && !line.startsWith("+++")) return `${s.gray("│ ")}${s.green(line)}`;
        if (line.startsWith("-") && !line.startsWith("---")) return `${s.gray("│ ")}${s.red(line)}`;
        if (line.startsWith("@@")) return `${s.gray("│ ")}${s.cyan(line)}`;
      }
      return `${s.gray("│ ")}${s.cyan(line)}`;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      return s.gray("────────────────────────────────");
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      return s.bold(s.blue(renderInlineMarkdown(heading[2]!.trim(), s)));
    }

    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      return `${s.gray("│")} ${s.italic(s.gray(renderInlineMarkdown(quote[1]!, s)))}`;
    }

    const bullet = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (bullet) {
      return `${bullet[1]}${s.cyan("•")} ${renderInlineMarkdown(bullet[2]!, s)}`;
    }

    const ordered = /^(\s*)(\d+)\.\s+(.+)$/.exec(line);
    if (ordered) {
      return `${ordered[1]}${s.cyan(`${ordered[2]}.`)} ${renderInlineMarkdown(ordered[3]!, s)}`;
    }

    return renderInlineMarkdown(line, s);
  }
}

/** Convenience helper for rendering a full Markdown string to ANSI. */
export function renderMarkdown(text: string, styler: Styler = createStyler()): string {
  const renderer = new StreamingMarkdownRenderer(styler);
  return renderer.push(text) + renderer.flush();
}
