import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { log } from "../logger.js";

/**
 * `elicitation/create` (MCP): the form fields requested by the server are asked one by one on the
 * terminal, and the answers go back as `accept` / `cancel` / `decline`. Without an interactive
 * terminal the answer is `decline`, with the reason in the log.
 */

export const ELICITATION_TIMEOUT_MS = 300_000;

export type ElicitFieldKind = "string" | "boolean" | "enum" | "number" | "array";

export interface ElicitField {
  name: string;
  title: string;
  description?: string;
  kind: ElicitFieldKind;
  /** For `enum` and `array`: the allowed values. */
  enumValues?: string[];
  /** For `enum`: labels shown instead of the raw values (enumNames or oneOf titles). */
  enumLabels?: string[];
  required?: boolean;
}

export interface ElicitAsk {
  (
    question: string,
    options: string[] | undefined,
    signal: AbortSignal,
    shortcuts?: { key: string; value: string }[]
  ): Promise<string>;
}

export interface ElicitationOptions {
  server: string;
  message: string;
  requestedSchema: unknown;
  /** Present only when someone can answer (interactive CLI). */
  ask?: ElicitAsk;
  /** Turn signal / request cancellation. */
  signal?: AbortSignal;
  timeoutMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function parseField(name: string, raw: unknown, required: boolean): ElicitField {
  const data = asRecord(raw) ?? {};
  const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : name;
  const description = typeof data.description === "string" && data.description.trim() ? data.description.trim() : undefined;
  const type = typeof data.type === "string" ? data.type.toLowerCase() : "string";
  const base = { name, title, ...(description ? { description } : {}), ...(required ? { required: true } : {}) };

  if (type === "boolean") return { ...base, kind: "boolean" };
  if (type === "number" || type === "integer") return { ...base, kind: "number" };
  if (type === "array") {
    const items = asRecord(data.items);
    const values = Array.isArray(items?.enum)
      ? items.enum.filter((v): v is string => typeof v === "string")
      : Array.isArray(items?.anyOf)
        ? items.anyOf
            .map((entry) => {
              const option = asRecord(entry);
              return typeof option?.const === "string" ? option.const : undefined;
            })
            .filter((v): v is string => Boolean(v))
        : undefined;
    return {
      ...base,
      kind: "array",
      ...(values?.length ? { enumValues: values, enumLabels: values } : {}),
    };
  }
  if (Array.isArray(data.enum)) {
    const values = data.enum.filter((v): v is string => typeof v === "string");
    const names = Array.isArray(data.enumNames) ? data.enumNames.filter((v): v is string => typeof v === "string") : undefined;
    return {
      ...base,
      kind: "enum",
      enumValues: values,
      enumLabels: names && names.length === values.length ? names : values,
    };
  }
  if (Array.isArray(data.oneOf)) {
    const entries = data.oneOf.map(asRecord).filter((v): v is Record<string, unknown> => Boolean(v));
    const values = entries.map((entry) => (typeof entry.const === "string" ? entry.const : "")).filter(Boolean);
    const labels = entries.map((entry) => (typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : ""));
    if (values.length) {
      return { ...base, kind: "enum", enumValues: values, enumLabels: labels.length === values.length ? labels : values };
    }
  }
  return { ...base, kind: "string" };
}

/** Parses `requestedSchema.properties` of an elicitation request into the fields to ask. */
export function parseElicitSchema(schema: unknown): ElicitField[] {
  const data = asRecord(schema);
  const properties = asRecord(data?.properties);
  if (!properties) return [];
  const required = new Set(Array.isArray(data?.required) ? data!.required.filter((v): v is string => typeof v === "string") : []);
  return Object.entries(properties).map(([name, raw]) => parseField(name, raw, required.has(name)));
}

function questionFor(server: string, message: string, field: ElicitField): string {
  const extra = field.description ? ` — ${field.description}` : "";
  return `[MCP ${server}] ${message.trim()}\n${field.title}${extra}`;
}

/**
 * Asks the server's requested form and returns the MCP `ElicitResult`. Without `ask` (no
 * interactive terminal), answers `decline` and logs why; a cancelled/timed-out prompt is `cancel`.
 */
export async function handleElicitation(opts: ElicitationOptions): Promise<ElicitResult> {
  const fields = parseElicitSchema(opts.requestedSchema);
  if (!opts.ask) {
    await log(
      "warn",
      `Elicitação do servidor MCP "${opts.server}" recusada (sem terminal interativo para responder): ${opts.message.slice(0, 160)}`
    );
    return { action: "decline" };
  }
  if (opts.signal?.aborted) return { action: "cancel" };

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? ELICITATION_TIMEOUT_MS);
  try {
    const content: Record<string, string | number | boolean | string[]> = {};
    for (const field of fields) {
      const question = questionFor(opts.server, opts.message, field);
      try {
        if (field.kind === "boolean") {
          const answer = await opts.ask(question, ["Sim", "Não"], controller.signal, [
            { key: "S", value: "Sim" },
            { key: "N", value: "Não" },
          ]);
          content[field.name] = /^(s|sim|yes|y|true|1)$/i.test(answer.trim());
        } else if (field.kind === "enum") {
          const labels = field.enumLabels ?? field.enumValues ?? [];
          const picked = (await opts.ask(question, labels, controller.signal)).trim();
          const index = labels.findIndex((label) => label.toLowerCase() === picked.toLowerCase());
          const value =
            index >= 0
              ? (field.enumValues?.[index] ?? picked)
              : field.enumValues?.find((v) => v.toLowerCase() === picked.toLowerCase()) ?? picked;
          content[field.name] = value;
        } else if (field.kind === "number") {
          const answer = (await opts.ask(question, undefined, controller.signal)).trim().replace(",", ".");
          if (!answer) {
            // Number("") is 0: an empty answer must not be sent to the server as the number zero.
            if (field.required) {
              await log("warn", `Elicitação do servidor MCP "${opts.server}": campo numérico obrigatório "${field.name}" ficou vazio; respondendo decline`);
              return { action: "decline" };
            }
          } else {
            const number = Number(answer);
            if (!Number.isFinite(number)) {
              await log("warn", `Elicitação do servidor MCP "${opts.server}": valor não numérico para "${field.name}"; respondendo decline`);
              return { action: "decline" };
            }
            content[field.name] = number;
          }
        } else if (field.kind === "array") {
          const answer = await opts.ask(question, undefined, controller.signal);
          content[field.name] = answer
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
        } else {
          const answer = await opts.ask(question, undefined, controller.signal);
          content[field.name] = answer.trim();
        }
      } catch {
        // Cancelled by the user, the turn or the timeout.
        await log("warn", `Elicitação do servidor MCP "${opts.server}" cancelada antes de responder`);
        return { action: "cancel" };
      }
      if (controller.signal.aborted) return { action: "cancel" };
    }
    return { action: "accept", content };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
