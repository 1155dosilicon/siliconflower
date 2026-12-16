import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMedia, mediaKindsFor } from "../src/services/media.js";
import { toAnthropicMessages, buildAnthropicRequest } from "../src/providers/anthropic.js";
import { toGeminiContents, buildGeminiRequest } from "../src/providers/gemini.js";
import { toResponsesInput, buildResponsesRequest } from "../src/providers/openai-responses.js";
import { runBuiltin } from "../src/tools.js";
import { AgentSession } from "../src/session.js";
import type { AppConfig, ChatMessage, MediaAttachment } from "../src/types.js";

const dir = mkdtempSync(join(tmpdir(), "sf-fase8-midia-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PDF_BYTES = Buffer.from("%PDF-1.4 conteudo de teste");
function pdfFile(name = "doc.pdf"): string {
  const path = join(dir, name);
  writeFileSync(path, PDF_BYTES);
  return path;
}

const ANTHROPIC: AppConfig = { baseURL: "https://api.anthropic.com", apiKey: "k", model: "claude-sonnet-4", reasoning: "none" };
const GEMINI: AppConfig = { baseURL: "https://generativelanguage.googleapis.com", apiKey: "k", model: "gemini-2.5-pro", reasoning: "none" };
const RESPONSES: AppConfig = { baseURL: "https://api.openai.com/v1", apiKey: "k", model: "gpt-5", provider: "openai-responses", reasoning: "none" };
const CHAT: AppConfig = { baseURL: "https://api.openai.com/v1", apiKey: "k", model: "gpt-4o", reasoning: "none" };
const MIMO: AppConfig = { baseURL: "https://api.xiaomimimo.com/v1", apiKey: "k", model: "mimo-v2.6-pro", reasoning: "none" };

describe("Fase 8 — mídia nativa (PDF, áudio e vídeo)", () => {
  test("mediaKindsFor decide o que cada provedor aceita", () => {
    expect(mediaKindsFor(ANTHROPIC)).toEqual({ allowAudioVideo: false, allowDocument: true });
    expect(mediaKindsFor(GEMINI)).toEqual({ allowAudioVideo: true, allowDocument: true });
    expect(mediaKindsFor(RESPONSES)).toEqual({ allowAudioVideo: false, allowDocument: true });
    expect(mediaKindsFor(CHAT)).toEqual({ allowAudioVideo: false, allowDocument: false });
    expect(mediaKindsFor(MIMO)).toEqual({ allowAudioVideo: true, allowDocument: false });
  });

  test("loadMedia aceita PDF quando permitido e recusa com mensagem clara quando não", async () => {
    const path = pdfFile();
    const attachment = await loadMedia(path, { allowAudioVideo: false, allowDocument: true });
    expect(attachment).toMatchObject({
      kind: "document",
      mime: "application/pdf",
      path,
      data: PDF_BYTES.toString("base64"),
    });
    await expect(loadMedia(path, { allowAudioVideo: false })).rejects.toThrow(
      "PDF só está disponível nos provedores Anthropic, Gemini e Responses"
    );
    const audio = join(dir, "a.mp3");
    writeFileSync(audio, "conteudo");
    await expect(loadMedia(audio, { allowAudioVideo: false, allowDocument: true })).rejects.toThrow(
      "áudio e vídeo só estão disponíveis na API Xiaomi MiMo e na Gemini"
    );
  });

  test("read_media aceita PDF na Anthropic/Gemini/Responses e recusa no openai-chat", async () => {
    const path = pdfFile("read.pdf");
    for (const config of [ANTHROPIC, GEMINI, RESPONSES]) {
      const res = await runBuiltin("read_media", { path }, { config });
      expect(res.isError).toBe(false);
      expect(res.media?.[0]).toMatchObject({ kind: "document", mime: "application/pdf" });
    }
    const refused = await runBuiltin("read_media", { path }, { config: CHAT });
    expect(refused.isError).toBe(true);
    expect(refused.result).toContain("PDF só está disponível");
    const audio = join(dir, "b.wav");
    writeFileSync(audio, "x");
    expect((await runBuiltin("read_media", { path: audio }, { config: GEMINI })).isError).toBe(false);
  });

  const media: MediaAttachment[] = [
    { kind: "document", path: "/tmp/doc.pdf", mime: "application/pdf", data: "UERG" },
    { kind: "image", path: "/tmp/a.png", mime: "image/png", data: "UE5H" },
    { kind: "audio", path: "/tmp/a.mp3", mime: "audio/mpeg", data: "TVAz" },
    { kind: "video", path: "/tmp/a.mp4", mime: "video/mp4", data: "TVA0" },
  ];

  test("builder da Anthropic: bloco document para PDF, nota para áudio/vídeo não suportados", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "veja", media }];
    const converted = toAnthropicMessages(messages);
    const blocks = converted[0]!.content;
    expect(blocks).toContainEqual({
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "UERG" },
    });
    expect(blocks).toContainEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "UE5H" } });
    const texts = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "");
    expect(texts.some((t) => t.includes("não suportada pela API Anthropic (audio)"))).toBe(true);
    expect(texts.some((t) => t.includes("não suportada pela API Anthropic (video)"))).toBe(true);
    const req = buildAnthropicRequest(
      { config: ANTHROPIC, model: ANTHROPIC.model, messages, tools: [], reasoning: "none", outputLimit: 1024 },
      { outputLimit: 1024 } as never
    );
    expect(JSON.stringify(req.messages)).toContain('"type":"document"');
  });

  test("builder da Gemini: inlineData com o mimeType real para imagem, áudio, vídeo e PDF", () => {
    const contents = toGeminiContents([{ role: "user", content: "veja", media }]);
    const parts = contents[0]!.parts;
    expect(parts).toContainEqual({ inlineData: { mimeType: "application/pdf", data: "UERG" } });
    expect(parts).toContainEqual({ inlineData: { mimeType: "audio/mpeg", data: "TVAz" } });
    expect(parts).toContainEqual({ inlineData: { mimeType: "video/mp4", data: "TVA0" } });
    expect(parts).toContainEqual({ inlineData: { mimeType: "image/png", data: "UE5H" } });
    const req = buildGeminiRequest(
      { config: GEMINI, model: GEMINI.model, messages: [{ role: "user", content: "veja", media }], tools: [], reasoning: "none", outputLimit: 1024 },
      { outputLimit: 1024 } as never
    );
    expect(JSON.stringify(req.contents)).toContain("application/pdf");
  });

  test("builder da Responses: input_file para PDF, input_image para imagem e nota para áudio/vídeo", () => {
    const input = toResponsesInput([{ role: "user", content: "veja", media }]);
    const parts = input[0]!.content as Record<string, unknown>[];
    expect(parts).toContainEqual({
      type: "input_file",
      filename: "doc.pdf",
      file_data: "data:application/pdf;base64,UERG",
    });
    expect(parts).toContainEqual({ type: "input_image", image_url: "data:image/png;base64,UE5H" });
    const texts = parts.filter((p) => p.type === "input_text").map((p) => String(p.text));
    expect(texts.some((t) => t.includes("não suportada pela API Responses (audio)"))).toBe(true);
    expect(texts.some((t) => t.includes("não suportada pela API Responses (video)"))).toBe(true);
    const req = buildResponsesRequest(
      { config: RESPONSES, model: RESPONSES.model, messages: [{ role: "user", content: "veja", media }], tools: [], reasoning: "none", outputLimit: 1024 },
      { outputLimit: 1024 } as never
    );
    expect(JSON.stringify(req.input)).toContain("input_file");
  });

  test("anexo PDF pela sessão chega ao modelo no formato do provedor (Anthropic)", async () => {
    let seen: ChatMessage[] = [];
    const session = new AgentSession(ANTHROPIC, {}, {
      cwd: dir,
      stream: async function* (opts) {
        seen = opts.messages;
        yield { type: "done", content: "li", reasoning: "", messages: [{ role: "assistant", content: "li" }] };
      },
    });
    try {
      await session.send("leia o anexo", [{ name: "contrato.pdf", data: PDF_BYTES.toString("base64") }]);
      const user = seen.find((m) => m.role === "user" && m.media?.length);
      expect(user?.media?.[0]).toMatchObject({ kind: "document", mime: "application/pdf" });
      expect(toAnthropicMessages(seen)[0]!.content).toContainEqual({
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: PDF_BYTES.toString("base64") },
      });
      // The saved message keeps only the path (no Base64 in the UI state).
      expect(JSON.stringify(session.getState().messages)).not.toContain(PDF_BYTES.toString("base64"));
    } finally {
      await session.close();
    }
  });

  test("anexo PDF recusado no openai-chat não gasta turno e explica o motivo", async () => {
    let called = 0;
    const session = new AgentSession(CHAT, {}, {
      cwd: dir,
      stream: async function* () {
        called++;
        yield { type: "done", content: "nunca", reasoning: "", messages: [] };
      },
    });
    try {
      await session.send("leia", [{ name: "contrato.pdf", data: PDF_BYTES.toString("base64") }]);
      expect(called).toBe(0);
      expect(session.getState().error).toContain("PDF só está disponível");
    } finally {
      await session.close();
    }
  });
});
