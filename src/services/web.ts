import { log } from "../logger.js";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { pinnedDispatcher } from "../network.js";
import { setupFailureReason } from "../providers/errors.js";

export type DnsResolver = (hostname: string, options: { all: true }) => Promise<{ address: string }[]>;

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  mdash: "—",
  ndash: "–",
  copy: "©",
  reg: "®",
  hellip: "…",
};

/** Lowercases ASCII only, so every index still points to the same character of the original. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]+/g, (s) => s.toLowerCase());
}

/** Index of the next `<tag` (or `</tag`) that really is that tag, not `<tagname`; -1 if none. */
function findTag(lower: string, tag: string, from: number): number {
  for (let i = lower.indexOf(tag, from); i !== -1; i = lower.indexOf(tag, i + 1)) {
    const next = lower[i + tag.length];
    if (next === undefined || !/[a-z0-9-]/.test(next)) return i;
  }
  return -1;
}

/**
 * Replaces each `<tag ...>inner</tag>` with `render(inner, openingTag)` in one pass over the
 * page; `undefined` keeps the element as it is. Lazy regexes such as `<li>(.*?)</li>` rescan
 * the rest of the page for every element left unclosed, which is quadratic: a 0.3 MB page
 * froze the whole agent for seconds, and web_fetch reads up to 3 MB. An unclosed element is
 * left for the generic tag removal, as the regexes did.
 */
function replaceElements(html: string, tag: string, render: (inner: string, open: string) => string | undefined): string {
  const lower = asciiLower(html);
  let out = "";
  let pos = 0;
  while (pos < html.length) {
    const start = findTag(lower, `<${tag}`, pos);
    if (start === -1) break;
    const openEnd = lower.indexOf(">", start);
    if (openEnd === -1) break;
    const close = findTag(lower, `</${tag}`, openEnd + 1);
    if (close === -1) break; // no closing tag anywhere after: nothing else can match
    const closeEnd = lower.indexOf(">", close);
    const after = closeEnd === -1 ? html.length : closeEnd + 1;
    out += html.slice(pos, start) + (render(html.slice(openEnd + 1, close), html.slice(start, openEnd + 1)) ?? html.slice(start, after));
    pos = after;
  }
  return out + html.slice(pos);
}

function removeComments(html: string): string {
  let out = "";
  let pos = 0;
  for (let start = html.indexOf("<!--"); start !== -1; start = html.indexOf("<!--", pos)) {
    out += html.slice(pos, start);
    const end = html.indexOf("-->", start + 4);
    if (end === -1) return out; // an unclosed comment runs to the end, as in a browser
    pos = end + 3;
  }
  return out + html.slice(pos);
}

// Inner tags are removed with [^<>]: with [^>]+, every "<" without a ">" after it made the
// regex rescan the rest of the page (quadratic as well).
const stripTags = (html: string, by = "") => html.replace(/<[^<>]+>/g, by);
const MAX_LINK_TEXT_CHARS = 2_000;

/**
 * Converts raw HTML into clean readable Markdown/text, in time linear in the size of the page.
 */
export function htmlToMarkdown(html: string): string {
  let text = html;

  // Remove scripts, styles, head, noscript, svg, canvas, iframe, and comments
  for (const tag of ["script", "style", "noscript", "svg", "canvas", "iframe", "head"]) {
    text = replaceElements(text, tag, () => "");
  }
  text = removeComments(text);

  // Convert code blocks: <pre>, with or without <code> inside, then inline <code>
  text = replaceElements(text, "pre", (code) => `\n\`\`\`\n${stripTags(code).trim()}\n\`\`\`\n`);
  text = replaceElements(text, "code", (code) => {
    if (code.includes("\n")) return undefined; // not inline code
    const clean = stripTags(code).trim();
    return clean ? `\`${clean}\`` : "";
  });

  // Convert headers (one line each, so links inside them still convert below)
  for (let level = 1; level <= 6; level++) {
    const marks = "#".repeat(Math.min(level, 4));
    text = replaceElements(text, `h${level}`, (inner) => `\n\n${marks} ${inner.replace(/\s*\n\s*/g, " ").trim()}\n`);
  }

  // Convert blockquotes
  text = replaceElements(text, "blockquote", (bq) => `\n> ${stripTags(bq, " ").trim()}\n`);

  // Convert bold and italic: opening and closing tags separately, which is linear
  text = text.replace(/<\/?(?:strong|b)\b[^<>]*>/gi, "**");
  text = text.replace(/<\/?(?:em|i)\b[^<>]*>/gi, "*");

  // Convert paragraph and break tags
  text = text.replace(/<p\b[^<>]*>/gi, "\n\n");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<hr\s*\/?>/gi, "\n---\n");

  // Convert links: <a href="url">text</a> -> [text](url)
  text = replaceElements(text, "a", (content, open) => {
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(open)?.[1];
    if (!href || content.length > MAX_LINK_TEXT_CHARS) return undefined;
    const cleanContent = stripTags(content).replace(/\s+/g, " ").trim();
    if (!cleanContent || href.startsWith("javascript:") || href.startsWith("#")) return cleanContent;
    return `[${cleanContent}](${href})`;
  });

  // Convert list items (</li> is optional in HTML)
  text = text.replace(/<li\b[^<>]*>/gi, "\n* ");
  text = text.replace(/<\/li\s*>/gi, "");

  // Remove remaining HTML tags
  text = stripTags(text, " ");

  // Decode common HTML entities
  // Single pass so "&amp;lt;" becomes the literal "&lt;" instead of being decoded twice.
  text = text.replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/g, (entity, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : Number(body.slice(1));
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
  });

  // Clean up excess whitespace and blank lines
  const lines = text.split("\n").map((line) => line.trim());
  const cleanLines: string[] = [];
  let blankCount = 0;

  for (const line of lines) {
    if (!line) {
      blankCount++;
      if (blankCount <= 2) cleanLines.push("");
    } else {
      blankCount = 0;
      cleanLines.push(line);
    }
  }

  return cleanLines.join("\n").trim();
}

const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  "Upgrade-Insecure-Requests": "1",
};

const USER_CANCELLED_MSG = "cancelado pelo usuário";

/**
 * Fetches content from a URL and converts HTML to clean markdown.
 */
export async function webFetch(
  url: string,
  options: { timeoutMs?: number; maxChars?: number; signal?: AbortSignal; resolver?: DnsResolver } = {}
): Promise<{ url: string; title?: string; content: string; isError: boolean }> {
  const timeoutMs = clampNumber(options.timeoutMs, 1000, 120000, 15000);
  const maxChars = clampNumber(options.maxChars, 100, 200000, 15000);

  let targetUrl = url;
  if (!/^https?:\/\//i.test(targetUrl)) {
    targetUrl = `https://${targetUrl}`;
  }

  if (options.signal?.aborted) {
    await log("error", `[web_fetch erro] ${targetUrl}: ${USER_CANCELLED_MSG}`);
    return {
      url: targetUrl,
      content: `Erro ao buscar URL '${targetUrl}': ${USER_CANCELLED_MSG}`,
      isError: true,
    };
  }

  const controller = new AbortController();
  try {
    await log("info", `[web_fetch] Requisitando URL: ${targetUrl}`);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (options.signal?.aborted) controller.abort();
    try {
      const { response, url: finalUrl } = await fetchPublicWithRedirects(
        targetUrl,
        controller.signal,
        BROWSER_HEADERS,
        options.resolver
      );

      targetUrl = finalUrl || targetUrl;
      if (!response.ok) {
        return {
          url: targetUrl,
          content: `Erro HTTP ${response.status}: ${response.statusText}${githubLimitHint(targetUrl, response)}`,
          isError: true,
        };
      }

      const contentType = response.headers.get("content-type") || "";
      const isHtml = contentType.includes("html");
      // maxChars bounds the *converted* output. Raw HTML is mostly <head>, scripts and
      // navigation, so cutting it at maxChars would drop the actual page content.
      const rawLimit = isHtml ? Math.max(RAW_HTML_LIMIT, maxChars) : maxChars;
      const { text: rawText, truncated } = await readResponseTextLimited(response, rawLimit, controller.signal);

      let extractedTitle = "";
      replaceElements(rawText.slice(0, 200_000), "title", (inner) => {
        extractedTitle ||= stripTags(inner).trim();
        return undefined;
      });

      let markdown = isHtml ? htmlToMarkdown(rawText) : rawText;

      if ((truncated && !isHtml) || markdown.length > maxChars) {
        markdown = markdown.slice(0, maxChars) + `\n\n... (conteúdo truncado para ${maxChars} caracteres)`;
      }

      return {
        url: targetUrl,
        title: extractedTitle,
        content: markdown,
        isError: false,
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  } catch (err: any) {
    const aborted = err?.name === "AbortError" || controller.signal.aborted;
    const errorMsg = !aborted
      ? setupFailureReason(err) ?? (err?.message || String(err))
      : options.signal?.aborted
        ? USER_CANCELLED_MSG
        : `Tempo limite de ${timeoutMs}ms excedido`;
    await log("error", `[web_fetch erro] ${targetUrl}: ${errorMsg}`);
    return {
      url: targetUrl,
      content: `Erro ao buscar URL '${targetUrl}': ${errorMsg}`,
      isError: true,
    };
  }
}

/**
 * web_fetch reads the GitHub API without an account (60 requests an hour per IP). The token of
 * `gh` is never sent from here: the model chooses the URL, and a page could make it misuse it.
 */
export function githubLimitHint(url: string, response: Pick<Response, "status" | "headers">): string {
  if (new URL(url).hostname !== "api.github.com") return "";
  if (![403, 429].includes(response.status) || response.headers.get("x-ratelimit-remaining") !== "0") return "";
  return ". A cota da API do GitHub sem login acabou: use `gh api <caminho>` com execute_command (usa o login do gh) ou leia a página em github.com";
}

const RAW_HTML_LIMIT = 3_000_000;

function clampNumber(value: number | undefined, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value!))) : fallback;
}

async function fetchPublicWithRedirects(
  initialUrl: string,
  signal: AbortSignal,
  headers: Record<string, string>,
  resolver?: DnsResolver
): Promise<{ response: Response; url: string }> {
  let current = new URL(initialUrl);
  for (let redirect = 0; redirect <= 5; redirect++) {
    // Resolve and validate once, then connect to the validated IP: fetch never resolves the
    // hostname again, so a DNS-rebinding answer between the check and the connection cannot
    // redirect the request to a private address.
    const addresses = await assertPublicUrl(current, signal, resolver);
    const response = await fetchPinnedRequest(current, addresses, signal, headers);
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url: current.href };
    const location = response.headers.get("location");
    if (!location) return { response, url: current.href };
    if (redirect === 5) throw new Error("Limite de redirecionamentos excedido");
    current = new URL(location, current);
  }
  throw new Error("Limite de redirecionamentos excedido");
}

/**
 * Fetches a URL that has already been validated. IP literals need no pinning; a hostname is
 * connected through the validated addresses (`pinnedDispatcher`: Host header and TLS server name
 * kept) so the DNS answer cannot change between validation and connection.
 */
async function fetchPinnedRequest(
  url: URL,
  addresses: string[],
  signal: AbortSignal,
  headers: Record<string, string>
): Promise<Response> {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(hostname)) {
    return fetch(url, { signal, headers, redirect: "manual" });
  }

  // IPv4 first: a host with both families stays reachable even when IPv6 is blackholed, and
  // the remaining validated addresses are still tried if the first connection fails.
  const ordered = [...addresses].sort((a, b) => (isIP(a) === 4 ? 0 : 1) - (isIP(b) === 4 ? 0 : 1));
  let lastError: unknown;
  for (const address of ordered) {
    if (signal.aborted) throw new DOMException("Abortado", "AbortError");
    try {
      return await fetch(url, { signal, headers, redirect: "manual", dispatcher: pinnedDispatcher(address) } as RequestInit);
    } catch (err) {
      if (signal.aborted || (err as { name?: string })?.name === "AbortError") throw err;
      lastError = err;
    }
  }
  throw lastError ?? new Error(`Não foi possível conectar a nenhum endereço público de ${hostname}`);
}

/**
 * dns.lookup takes no signal: without this race a slow resolver (offline machine, captive
 * portal) outlived both the timeout of web_fetch and the cancel of the turn.
 */
export function lookupAll(
  hostname: string,
  signal: AbortSignal,
  resolver: DnsResolver = lookup
): Promise<{ address: string }[]> {
  if (signal.aborted) return Promise.reject(new DOMException("Abortado", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Abortado", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    resolver(hostname, { all: true })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function assertPublicUrl(url: URL, signal: AbortSignal, resolver?: DnsResolver): Promise<string[]> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Protocolo não permitido: ${url.protocol}`);
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("Acesso a localhost não é permitido");
  }
  const addresses = isIP(hostname) ? [{ address: hostname }] : await lookupAll(hostname, signal, resolver);
  if (addresses.length === 0 || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error("Acesso a endereço de rede privado ou reservado não é permitido");
  }
  return addresses.map(({ address }) => address);
}

/** Splits an IPv6 literal into its eight 16-bit groups (`undefined` when malformed). */
function ipv6ToHextets(ipv6: string): number[] | undefined {
  let text = ipv6.toLowerCase();
  // A dotted IPv4 suffix counts as two groups (e.g. ::ffff:127.0.0.1).
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const parts = dotted[1]!.split(".").map(Number);
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return undefined;
    const hi = ((parts[0]! << 8) | parts[1]!).toString(16);
    const lo = ((parts[2]! << 8) | parts[3]!).toString(16);
    text = `${text.slice(0, dotted.index)}${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string): number[] =>
    part === "" ? [] : part.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  const left = parse(halves[0]!);
  const right = halves.length === 2 ? parse(halves[1]!) : [];
  if ([...left, ...right].some((n) => Number.isNaN(n))) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const zeros = 8 - left.length - right.length;
  if (zeros < 1) return undefined;
  return [...left, ...Array<number>(zeros).fill(0), ...right];
}

function ipv4FromHextets(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

function ipv4FromObfuscatedHextets(hi: number, lo: number): string {
  return ipv4FromHextets((~hi) & 0xffff, (~lo) & 0xffff);
}

/**
 * Embedded IPv4 addresses of an IPv6 literal, for every transition mechanism that can carry one:
 * IPv4-mapped (::ffff:a.b.c.d / ::ffff:7f00:1), IPv4-compatible (::a.b.c.d), NAT64
 * (64:ff9b::/96), 6to4 (2002:AABB:CCDD::/48) and Teredo (2001:0000::/32; the server is plain
 * IPv4 and the client is XORed with 0xffffffff). WHATWG URL serializes `[::ffff:127.0.0.1]`
 * as `[::ffff:7f00:1]`, so the hex forms must be handled too.
 */
function embeddedIPv4s(ipv6: string): string[] {
  const h = ipv6ToHextets(ipv6);
  if (!h) return [];
  const zeroes = (from: number, to: number) => h.slice(from, to).every((n) => n === 0);
  const out: string[] = [];
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96).
  if (zeroes(0, 5) && (h[5] === 0 || h[5] === 0xffff)) {
    out.push(ipv4FromHextets(h[6]!, h[7]!));
  }
  // IPv4-translated (::ffff:0:0:0/96).
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    out.push(ipv4FromHextets(h[6]!, h[7]!));
  }
  // NAT64 well-known prefix (64:ff9b::/96).
  if (h[0] === 0x0064 && h[1] === 0xff9b && zeroes(2, 6)) {
    out.push(ipv4FromHextets(h[6]!, h[7]!));
  }
  // 6to4 (2002::/16): the IPv4 address sits in the 32 bits right after the prefix.
  if (h[0] === 0x2002) {
    out.push(ipv4FromHextets(h[1]!, h[2]!));
  }
  // Teredo (2001:0000::/32): server IPv4 in the next 32 bits, client IPv4 XORed in the last 32.
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    out.push(ipv4FromHextets(h[2]!, h[3]!));
    out.push(ipv4FromObfuscatedHextets(h[6]!, h[7]!));
  }
  return out;
}

export function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, "");
  const version = isIP(normalized);
  if (version === 6) {
    const h = ipv6ToHextets(normalized);
    if (!h) return false;
    if (h.every((n) => n === 0) || (h.slice(0, 7).every((n) => n === 0) && h[7] === 1)) return true; // :: and ::1
    if ((h[0]! & 0xfe00) === 0xfc00) return true; // Unique local (RFC 4193)
    if ((h[0]! & 0xffc0) === 0xfe80) return true; // Link-local
    if ((h[0]! & 0xff00) === 0xff00) return true; // Multicast
    const embedded = embeddedIPv4s(normalized);
    if (embedded.length > 0) return embedded.some((ipv4) => isPrivateAddress(ipv4));
    return false;
  }
  if (version !== 4) return false;
  const [a, b, c] = normalized.split(".").map(Number);
  return (
    a === 0 || // Current network (RFC 1122)
    a === 10 || // Private network RFC 1918
    a === 127 || // Loopback (RFC 1122)
    (a === 100 && b >= 64 && b <= 127) || // Shared Address Space CGNAT (RFC 6598)
    (a === 169 && b === 254) || // Link-Local (RFC 3927)
    (a === 172 && b >= 16 && b <= 31) || // Private network RFC 1918
    (a === 192 && b === 168) || // Private network RFC 1918
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // Protocol Assignments / TEST-NET-1 (RFC 6890, RFC 5737)
    (a === 198 && (b === 18 || b === 19)) || // Benchmarking (RFC 2544)
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2 (RFC 5737)
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3 (RFC 5737)
    (a >= 224) // Multicast & Reserved (Class D/E, RFC 1112 / RFC 5771)
  );
}

async function readResponseTextLimited(
  response: Response,
  maxChars: number,
  signal: AbortSignal
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let truncated = false;
  try {
    while (true) {
      if (signal.aborted) throw new DOMException("Abortado", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > maxChars) {
        text = text.slice(0, maxChars);
        truncated = true;
        await reader.cancel();
        break;
      }
    }
    if (!truncated) text += decoder.decode();
    return { text, truncated };
  } finally {
    reader.releaseLock();
  }
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export function parseDuckDuckGoHtml(html: string, maxResults = 8): SearchResult[] {
  const results: SearchResult[] = [];
  const resultBlocks = html.split(/<div\s+[^>]*class=["'][^"']*\bresult\b[^"']*["'][^>]*>/gi).slice(1);

  for (const block of resultBlocks) {
    if (results.length >= maxResults) break;

    const titleMatch =
      /<a\s+[^>]*\bclass=["'][^"']*\bresult__a\b[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(block) ||
      /<a\s+[^>]*href=["']([^"']+)["'][^>]*\bclass=["'][^"']*\bresult__a\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i.exec(block);

    const snippetMatch =
      /<a\s+[^>]*\bclass=["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i.exec(block) ||
      /<[^>]*\bclass=["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i.exec(block);

    if (titleMatch) {
      let rawUrl = titleMatch[1];
      const uddgMatch = /uddg=([^&]+)/i.exec(rawUrl);
      if (uddgMatch) {
        try {
          rawUrl = decodeURIComponent(uddgMatch[1]);
        } catch {
          // Malformed percent-encoding in one result must not break the whole search.
          continue;
        }
      } else if (rawUrl.startsWith("//")) {
        rawUrl = "https:" + rawUrl;
      }

      const title = titleMatch[2].replace(/<[^>]+>/g, "").trim();
      const snippet = snippetMatch ? snippetMatch[1].replace(/<[^>]+>/g, "").trim() : "";

      if (title && rawUrl && rawUrl.startsWith("http")) {
        results.push({ title, url: rawUrl, snippet });
      }
    }
  }

  // Fallback: if blocks split didn't yield results, search all <a> tags with uddg= parameter
  if (results.length === 0) {
    const linkMatches = [...html.matchAll(/<a\s+[^>]*href=["']([^"']*uddg=[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
    const seenUrls = new Set<string>();
    for (const match of linkMatches) {
      if (results.length >= maxResults) break;
      let rawUrl = match[1];
      const uddgMatch = /uddg=([^&]+)/i.exec(rawUrl);
      if (uddgMatch) {
        try {
          rawUrl = decodeURIComponent(uddgMatch[1]);
        } catch {
          continue;
        }
      }
      if (!rawUrl.startsWith("http") || seenUrls.has(rawUrl)) continue;
      seenUrls.add(rawUrl);

      const title = match[2].replace(/<[^>]+>/g, "").trim();
      if (title && title.length > 2 && !title.startsWith("http")) {
        results.push({ title, url: rawUrl, snippet: "" });
      }
    }
  }

  return results;
}

/**
 * Performs web search using DuckDuckGo public HTML endpoint with fallback parsing.
 */
export async function webSearch(
  query: string,
  maxResults = 8,
  signal?: AbortSignal
): Promise<{ query: string; results: SearchResult[]; isError: boolean; error?: string }> {
  if (signal?.aborted) {
    await log("error", `[web_search erro] '${query}': ${USER_CANCELLED_MSG}`);
    return { query, results: [], isError: true, error: USER_CANCELLED_MSG };
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    maxResults = clampNumber(maxResults, 1, 20, 8);
    await log("info", `[web_search] Pesquisando web por: '${query}'`);
    const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;

    timer = setTimeout(() => controller.abort(), 15000);
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (signal?.aborted) controller.abort();

    try {
      const res = await fetch(searchUrl, {
        signal: controller.signal,
        headers: BROWSER_HEADERS,
      });

      if (res.status === 202) {
        // Anti-bot challenge returned by DuckDuckGo
        await log("warn", `[web_search] DuckDuckGo retornou HTTP 202 (desafio anti-bot detectado)`);
        return {
          query,
          results: [],
          isError: true,
          error: "O motor de busca retornou proteção anti-bot (HTTP 202). Tente reformular o termo de busca.",
        };
      }

      if (!res.ok) {
        return {
          query,
          results: [],
          isError: true,
          error: `Erro HTTP ${res.status}: ${res.statusText}`,
        };
      }

      const html = (await readResponseTextLimited(res, 2_000_000, controller.signal)).text;
      const results = parseDuckDuckGoHtml(html, maxResults);

      await log("info", `[web_search] Encontrados ${results.length} resultados para '${query}'`);
      return { query, results, isError: false };
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
    }
  } catch (err: any) {
    const aborted = err?.name === "AbortError" || controller.signal.aborted;
    const errorMsg = aborted
      ? signal?.aborted
        ? USER_CANCELLED_MSG
        : "Tempo limite de busca excedido"
      : err?.message || String(err);
    await log("error", `[web_search erro] '${query}': ${errorMsg}`);
    return { query, results: [], isError: true, error: errorMsg };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
