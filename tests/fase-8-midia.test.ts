import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMedia, mediaKindsFor } from "../src/services/media.js";
import { runBuiltin } from "../src/tools.js";
import { AgentSession } from "../src/session.js";
import type { AppConfig } from "../src/types.js";

const dir = mkdtempSync(join(tmpdir(), "sf-fase8-midia-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PDF_BYTES = Buffer.from("%PDF-1.4 conteudo de teste");
function pdfFile(name = "doc.pdf"): string {
  const path = join(dir, name);
  writeFileSync(path, PDF_BYTES);
  return path;
}

const CHAT: AppConfig = { baseURL: "https://api.siliconflow.cn/v1", apiKey: "k", model: "Qwen/Qwen3-Max", reasoning: "none" };
const MIMO: AppConfig = { baseURL: "https://api.xiaomimimo.com/v1", apiKey: "k", model: "mimo-v2.6-pro", reasoning: "none" };

describe("Fase 8 — mídia no caminho OpenAI-compatible", () => {
  test("mediaKindsFor aceita imagens em todos e áudio/vídeo só onde o modelo aceita; PDF não tem parte comum", () => {
    expect(mediaKindsFor(CHAT)).toEqual({ allowAudio: false, allowVideo: false, allowDocument: false });
    expect(mediaKindsFor(MIMO)).toEqual({ allowAudio: true, allowVideo: true, allowDocument: false });
    // A removed native endpoint is treated as the same OpenAI-compatible protocol.
    const old = { baseURL: "https://api.anthropic.com", apiKey: "k", model: "claude-sonnet-4", reasoning: "none" } as AppConfig;
    expect(mediaKindsFor(old)).toEqual({ allowAudio: false, allowVideo: false, allowDocument: false });
  });

  test("loadMedia aceita PDF quando permitido e recusa com mensagem clara quando não", async () => {
    const path = pdfFile();
    const attachment = await loadMedia(path, { allowAudio: false, allowVideo: false, allowDocument: true });
    expect(attachment).toMatchObject({
      kind: "document",
      mime: "application/pdf",
      path,
      data: PDF_BYTES.toString("base64"),
    });
    await expect(loadMedia(path, { allowAudio: false, allowVideo: false })).rejects.toThrow(
      "PDF não é suportado por esta API OpenAI-compatible"
    );
    const audio = join(dir, "a.mp3");
    writeFileSync(audio, "conteudo");
    await expect(loadMedia(audio, { allowAudio: false, allowVideo: false, allowDocument: true })).rejects.toThrow(
      "áudio só está disponível nos modelos Xiaomi MiMo e Qwen-Omni"
    );
  });

  test("read_media aceita imagem em todos e áudio/vídeo só no MiMo; PDF é recusado", async () => {
    const image = join(dir, "read.png");
    writeFileSync(image, "png");
    expect((await runBuiltin("read_media", { path: image }, { config: CHAT })).isError).toBe(false);
    expect((await runBuiltin("read_media", { path: image }, { config: MIMO })).isError).toBe(false);

    const audio = join(dir, "b.wav");
    writeFileSync(audio, "x");
    expect((await runBuiltin("read_media", { path: audio }, { config: CHAT })).isError).toBe(true);
    expect((await runBuiltin("read_media", { path: audio }, { config: MIMO })).isError).toBe(false);

    const path = pdfFile("read.pdf");
    const refused = await runBuiltin("read_media", { path }, { config: CHAT });
    expect(refused.isError).toBe(true);
    expect(refused.result).toContain("PDF não é suportado");
  });

  test("anexo PDF recusado não gasta turno e explica o motivo", async () => {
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
      expect(session.getState().error).toContain("PDF não é suportado");
    } finally {
      await session.close();
    }
  });
});
