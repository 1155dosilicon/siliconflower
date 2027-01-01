import { afterAll, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getWorkspaceDataDir } from "../src/fs-util.js";
import { buildMessages } from "../src/providers/anthropic-messages.js";
import {
  MAX_MEDIA_BYTES,
  loadMedia,
  mediaKindsFor,
  mediaTransportFor,
  userContent,
} from "../src/services/media.js";
import { samplingMessagesToChat } from "../src/services/sampling.js";
import { AgentSession } from "../src/session.js";
import { runBuiltin } from "../src/tools.js";
import type { AppConfig, ChatMessage, MediaAttachment } from "../src/types.js";

const dir = mkdtempSync(join(tmpdir(), "sf-chineses-midia-"));
const sessionDirs: string[] = [];
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const cwd of sessionDirs) {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(getWorkspaceDataDir(cwd), { recursive: true, force: true });
  }
});

const PDF_BYTES = Buffer.from("%PDF-1.4 conteudo de teste");
const AUDIO_REFUSAL = "áudio não é suportado; envie apenas imagens";
const VIDEO_REFUSAL = "este modelo não recebe vídeo";
const PDF_REFUSAL = "PDF não é suportado; envie apenas imagens";

let fileCounter = 0;
function file(name: string, content: string | Uint8Array = "conteudo"): string {
  const path = join(dir, `${++fileCounter}-${name}`);
  writeFileSync(path, content);
  return path;
}
const pdfFile = () => file("contrato.pdf", PDF_BYTES);

const DEEPSEEK: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/apps/anthropic",
  apiKey: "k-ds",
  model: "deepseek-v4.1-flash",
  reasoning: "high",
};
const QWEN: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/apps/anthropic",
  apiKey: "k-qwen",
  model: "qwen4-max",
  reasoning: "high",
};
const GLM: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/apps/anthropic",
  apiKey: "k-glm",
  model: "glm-5.4",
  reasoning: "high",
};
const QWEN_OMNI_ALI: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/apps/anthropic",
  apiKey: "k-qwen",
  model: "qwen3.5-omni",
  reasoning: "high",
};
const GENERIC: AppConfig = { baseURL: "https://exemplo.test", apiKey: "k", model: "modelo", reasoning: "high" };

const AUTO: AppConfig = { ...QWEN, model: "auto" };
const DEEPSEEK_TEXT: AppConfig = { ...DEEPSEEK, model: "deepseek-v4-flash-0731" };

const FAMILIES = [
  { name: "DeepSeek", config: DEEPSEEK },
  { name: "Qwen", config: QWEN },
  { name: "GLM", config: GLM },
];

/** Só imagem. */
const IMAGE_ONLY = [
  { name: "DeepSeek V4.1", config: DEEPSEEK },
  { name: "modelo desconhecido", config: GENERIC },
];

/** Imagem e vídeo; áudio, nenhum modelo recebe. */
const VIDEO_CAPABLE = [
  { name: "Qwen-Omni", config: QWEN_OMNI_ALI },
  { name: "Qwen4-Max", config: QWEN },
  { name: "GLM-5.4", config: GLM },
  { name: "auto", config: AUTO },
];

const ALL_CONFIGS = [...IMAGE_ONLY, ...VIDEO_CAPABLE];

const imageAttachment = (extra: Partial<MediaAttachment> = {}): MediaAttachment => ({
  kind: "image",
  path: "/tmp/print.png",
  mime: "image/png",
  data: "iVBORw0KGgo=",
  ...extra,
});
const audioAttachment = (extra: Partial<MediaAttachment> = {}): MediaAttachment => ({
  kind: "audio",
  path: "/tmp/gravacao.mp3",
  mime: "audio/mpeg",
  data: "SUQz",
  ...extra,
});
const videoAttachment = (extra: Partial<MediaAttachment> = {}): MediaAttachment => ({
  kind: "video",
  path: "/tmp/clipe.mp4",
  mime: "video/mp4",
  data: "AAAA",
  ...extra,
});
const block = (kind: "image" | "video", mime: string, data: string, extra: { fps?: number } = {}) => ({
  type: kind,
  source: { type: "base64", media_type: mime, data },
  ...extra,
});
/** Os blocos da única mensagem do pedido. */
function blocksFor(config: AppConfig, messages: ChatMessage[]): unknown[] {
  const built = buildMessages(config, messages).messages;
  expect(built.map((m) => m.role)).toEqual(["user"]);
  return built[0]!.content as unknown[];
}
const AUDIO_NOTE = "[Áudio não é suportado e o modelo não recebeu o conteúdo dele: /tmp/gravacao.mp3.]";

describe("imagem em todas as famílias", () => {
  for (const f of ALL_CONFIGS) {
    test(`${f.name}: read_media + buildMessages viram um bloco image com Base64`, async () => {
      const png = file("tela.png", "png-bytes");
      const bytes = Buffer.from("png-bytes").toString("base64");

      const res = await runBuiltin("read_media", { path: png }, { config: f.config });
      expect(res.isError).toBe(false);
      expect(res.media?.[0]).toMatchObject({ kind: "image", mime: "image/png", data: bytes });
      // O Base64 não vai no texto do resultado da ferramenta.
      expect(res.result).not.toContain(bytes);

      const content = blocksFor(f.config, [{ role: "user", content: "olhe", media: res.media }]);
      expect(content).toEqual([{ type: "text", text: "olhe" }, block("image", "image/png", bytes)]);
      // userContent direto produz os mesmos blocos, com o transporte do provedor.
      expect(userContent({ role: "user", content: "olhe", media: res.media }, mediaTransportFor(f.config))).toEqual(
        content
      );
    });
  }

  test("o bloco usa o mime real de cada formato de imagem", async () => {
    const bytes = Buffer.from("bytes-de-imagem");
    const b64 = bytes.toString("base64");
    const formats: [string, string][] = [
      ["jpg", "image/jpeg"],
      ["jpeg", "image/jpeg"],
      ["png", "image/png"],
      ["gif", "image/gif"],
      ["webp", "image/webp"],
      ["bmp", "image/bmp"],
    ];
    for (const [ext, mime] of formats) {
      const path = file(`foto.${ext}`, bytes);
      const attachment = await loadMedia(path, { allowVideo: false, allowDocument: false });
      expect(attachment).toMatchObject({ kind: "image", mime, data: b64 });
      const content = blocksFor(DEEPSEEK, [{ role: "user", content: "veja", media: [attachment] }]);
      expect(content[1]).toEqual(block("image", mime, b64));
    }
  });

  test("mensagem só com imagem (sem texto) leva só o bloco da imagem, sem texto vazio", () => {
    const content = blocksFor(QWEN, [{ role: "user", content: "", media: [imageAttachment()] }]);
    expect(content).toEqual([block("image", "image/png", "iVBORw0KGgo=")]);
  });
});

describe("transporte de mídia, tipos aceitos e limites por arquivo", () => {
  test("mediaTransportFor segue o que cada modelo respondeu na API da Alibaba", () => {
    const expected = {
      video: ["qwen3.5-omni", "qwen3-omni-flash", "qwen4-max", "qwen4-35b-a3b", "qwen3.8-max", "qwen3.8-flash", "qwen3.7-plus", "qwen3.6-flash", "qwen3-vl-plus", "glm-5.4", "auto"],
      image: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-1017", "modelo"],
      "text-only": ["qwen3.7-max", "glm-5.3", "glm-5.2", "deepseek-v4-pro", "deepseek-v4-pro-0813", "deepseek-v4-flash-0731"],
    } as const;
    for (const [transport, models] of Object.entries(expected)) {
      for (const model of models) expect([model, mediaTransportFor({ model })]).toEqual([model, transport]);
    }
  });

  test("deepseek-v4-flash-0731 ignora a imagem sem erro: ela é recusada antes de enviar", async () => {
    const res = await runBuiltin("read_media", { path: file("tela.png", "png") }, { config: DEEPSEEK_TEXT });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("o modelo atual só lê texto");
  });


  test("mediaKindsFor libera vídeo conforme o modelo; PDF nunca, e áudio nem é opção", () => {
    for (const f of IMAGE_ONLY) {
      expect(mediaKindsFor(f.config)).toEqual({ allowVideo: false, allowDocument: false });
    }
    for (const f of VIDEO_CAPABLE) {
      expect(mediaKindsFor(f.config)).toEqual({ allowVideo: true, allowDocument: false });
    }
  });
});

describe("formatos de áudio e vídeo", () => {

  test("reconhece os formatos de áudio, para recusar, e os mimes de vídeo", async () => {
    for (const ext of ["mp3", "wav", "flac", "m4a", "ogg"]) {
      const path = file(`som.${ext}`, "x");
      await expect(loadMedia(path, { allowVideo: true })).rejects.toThrow(`${AUDIO_REFUSAL} ou vídeo`);
      await expect(loadMedia(path, { allowVideo: false })).rejects.toThrow(new RegExp(`^${AUDIO_REFUSAL}$`));
    }
    const videoFormats: [string, string][] = [
      ["mp4", "video/mp4"],
      ["mov", "video/quicktime"],
      ["avi", "video/x-msvideo"],
      ["wmv", "video/x-ms-wmv"],
    ];
    for (const [ext, mime] of videoFormats) {
      const attachment = await loadMedia(file(`filme.${ext}`, "x"), { allowVideo: true });
      expect(attachment).toMatchObject({ kind: "video", mime, data: Buffer.from("x").toString("base64") });
    }
  });

  test("fps é limitado a 0.1–10", async () => {
    const videoPath = file("quadros.mp4", "video");
    const read = (opts: { allowVideo: boolean; fps?: unknown }) => loadMedia(videoPath, opts);

    const av = { allowVideo: true };
    expect((await read({ ...av, fps: 99 })).fps).toBe(10);
    expect((await read({ ...av, fps: 10.1 })).fps).toBe(10);
    expect((await read({ ...av, fps: 10 })).fps).toBe(10);
    expect((await read({ ...av, fps: 0.5 })).fps).toBe(0.5);
    expect((await read({ ...av, fps: 0.1 })).fps).toBe(0.1);
    expect((await read({ ...av, fps: 0.05 })).fps).toBe(0.1);
    expect((await read({ ...av, fps: 0 })).fps).toBe(0.1);
    expect((await read({ ...av, fps: -5 })).fps).toBe(0.1);
    // Valores inválidos são ignorados (o provedor usa o padrão dele: 2 fps).
    expect((await read({ ...av, fps: "x" })).fps).toBeUndefined();
    expect((await read({ ...av, fps: Number.NaN })).fps).toBeUndefined();
    expect((await read({ ...av, fps: Number.POSITIVE_INFINITY })).fps).toBeUndefined();
    expect((await read({ ...av })).fps).toBeUndefined();

    const invalid = await runBuiltin(
      "read_media",
      { path: videoPath, fps: "x" },
      { config: QWEN_OMNI_ALI }
    );
    expect(invalid.isError).toBe(false);
    expect(invalid.media?.[0]).toMatchObject({ kind: "video" });
    expect(invalid.media?.[0]?.fps).toBeUndefined();

    // fps é só de vídeo.
    const image = await loadMedia(file("quadro.png", "imagem"), { ...av, fps: 5 });
    expect(image).toMatchObject({ kind: "image", mime: "image/png" });
    expect(image.fps).toBeUndefined();
  });
});

describe("vídeo no Alibaba Model Studio (transporte video)", () => {
  for (const { name, config } of [
    { name: "Qwen-Omni", config: QWEN_OMNI_ALI },
    { name: "Qwen4-Max", config: QWEN },
  ]) {
    test(`${name}: vídeo e imagem com o MIME e o Base64 separados, fps no topo do bloco`, async () => {
      const b64 = Buffer.from("video-bytes").toString("base64");
      const path = file("clipe.mp4", "video-bytes");
      const attachment = await loadMedia(path, { ...mediaKindsFor(config), fps: 99 });
      expect(attachment).toMatchObject({ kind: "video", mime: "video/mp4", fps: 10 });
      const parts = blocksFor(config, [{ role: "user", content: "veja", media: [imageAttachment(), attachment] }]) as any[];
      expect(parts).toEqual([
        { type: "text", text: "veja" },
        block("image", "image/png", "iVBORw0KGgo="),
        block("video", "video/mp4", b64, { fps: 10 }),
      ]);
      expect(Object.keys(parts[2]!.source)).not.toContain("fps");

      // Sem fps: o campo não vai.
      const plain = await loadMedia(path, mediaKindsFor(config));
      const plainParts = blocksFor(config, [{ role: "user", content: "veja", media: [plain] }]);
      expect(plainParts[1]).toStrictEqual(block("video", "video/mp4", b64));
    });

    test(`${name}: read_media aceita vídeo e o pedido sai com o bloco dele`, async () => {
      const videoPath = file("read.mp4", "video-read");
      const b64 = Buffer.from("video-read").toString("base64");
      const video = await runBuiltin("read_media", { path: videoPath, fps: 99 }, { config });
      expect(video.isError).toBe(false);
      expect(video.media?.[0]).toMatchObject({ kind: "video", mime: "video/mp4", fps: 10 });
      expect(blocksFor(config, [{ role: "user", content: "veja", media: video.media! }])).toEqual([
        { type: "text", text: "veja" },
        block("video", "video/mp4", b64, { fps: 10 }),
      ]);
    });
  }

  test("áudio é recusado antes de enviar também no Qwen-Omni, e vira nota no histórico", async () => {
    const audioPath = file("qwen-voz.mp3", "audio-qwen");
    for (const { config } of VIDEO_CAPABLE) {
      await expect(loadMedia(audioPath, mediaKindsFor(config))).rejects.toThrow(`${AUDIO_REFUSAL} ou vídeo`);
      const res = await runBuiltin("read_media", { path: audioPath }, { config });
      expect(res.isError).toBe(true);
      expect(res.media).toBeUndefined();
      expect(res.result).toContain(AUDIO_REFUSAL);

      // O histórico (ex.: conversa salva com áudio) manda o vídeo e omite o áudio com nota.
      expect(blocksFor(config, [
        { role: "user", content: "veja", media: [audioAttachment(), videoAttachment({ fps: 2 })] },
      ])).toEqual([
        { type: "text", text: `veja\n${AUDIO_NOTE}` },
        block("video", "video/mp4", "AAAA", { fps: 2 }),
      ]);
    }
  });
});

describe("userContent segue o transporte", () => {
  const message: ChatMessage = {
    role: "user",
    content: "nota",
    media: [audioAttachment(), videoAttachment({ fps: 2 })],
  };

  test("video manda o vídeo e troca o áudio por nota; image troca os dois", () => {
    expect(userContent(message, "video")).toEqual([
      { type: "text", text: `nota\n${AUDIO_NOTE}` },
      block("video", "video/mp4", "AAAA", { fps: 2 }),
    ]);
    expect(userContent(message, "image")).toEqual([
      {
        type: "text",
        text: `nota\n${AUDIO_NOTE}\n[Mídia lida antes e não reenviada: /tmp/clipe.mp4. Use read_media de novo se ainda precisar dela.]`,
      },
    ]);
  });
});

describe("áudio e vídeo fora dos modelos que os aceitam", () => {
  test("loadMedia e read_media recusam áudio e vídeo com a mensagem clara nos provedores só-imagem", async () => {
    const audioPath = file("fora.mp3", "audio");
    const videoPath = file("fora.mp4", "video");
    for (const f of IMAGE_ONLY) {
      const opts = mediaKindsFor(f.config);
      await expect(loadMedia(audioPath, opts)).rejects.toThrow(AUDIO_REFUSAL);
      await expect(loadMedia(audioPath, opts)).rejects.toThrow("envie apenas imagens");
      await expect(loadMedia(videoPath, opts)).rejects.toThrow(VIDEO_REFUSAL);
      await expect(loadMedia(videoPath, opts)).rejects.toThrow("envie apenas imagens");
      for (const [path, expected] of [
        [audioPath, AUDIO_REFUSAL],
        [videoPath, VIDEO_REFUSAL],
      ] as const) {
        const res = await runBuiltin("read_media", { path }, { config: f.config });
        expect(res.isError).toBe(true);
        expect(res.media).toBeUndefined();
        expect(res.result).toContain(expected);
        expect(res.result).toContain("envie apenas imagens");
      }
    }
  });

  test("no histórico, viram nota de texto em userContent/buildMessages (a imagem continua sendo enviada)", () => {
    const messages: ChatMessage[] = [
      {
        role: "user",
        content: "ouça e veja",
        media: [imageAttachment(), audioAttachment(), videoAttachment()],
      },
    ];
    const expectedText = [
      "ouça e veja",
      AUDIO_NOTE,
      "[Mídia lida antes e não reenviada: /tmp/clipe.mp4. Use read_media de novo se ainda precisar dela.]",
    ].join("\n");

    for (const f of IMAGE_ONLY) {
      expect(mediaKindsFor(f.config).allowVideo).toBe(false);
      const content = blocksFor(f.config, messages);
      expect(content).toEqual([
        { type: "text", text: expectedText },
        block("image", "image/png", "iVBORw0KGgo="),
      ]);
      const json = JSON.stringify(content);
      // O Base64 do áudio e o do vídeo.
      expect(json).not.toContain("SUQz");
      expect(json).not.toContain("AAAA");
    }

    // Só áudio/vídeo no histórico: vira só texto, sem blocos multimídia.
    const onlyNotes = userContent(
      { role: "user", content: "ouça", media: [audioAttachment(), videoAttachment()] },
      "image"
    );
    expect(onlyNotes).toEqual([{ type: "text", text: expectedText.replace("ouça e veja", "ouça") }]);
  });

  test("mídia recusada pelo provedor vira nota própria, e arquivo já podado vira nota de reenvio", () => {
    const rejected: MediaAttachment = { kind: "image", path: "/tmp/print.png", mime: "image/png", rejected: true };
    const { data: _data, ...saved } = videoAttachment();
    const content = userContent({ role: "user", content: "nota", media: [rejected, saved] }, "image");
    expect(content).toHaveLength(1);
    expect(content[0]!.text).toContain(
      "O provedor recusou esta mídia e o modelo não recebeu o conteúdo dela: /tmp/print.png"
    );
    expect(content[0]!.text).toContain("Mídia lida antes e não reenviada: /tmp/clipe.mp4");
  });
});

describe("limite de 7 MB por arquivo", () => {
  test("read_media recusa acima de 7 MB em qualquer modelo e aceita exatamente 7 MB", async () => {
    const over = file("grande.png", Buffer.alloc(MAX_MEDIA_BYTES + 1));
    for (const f of ALL_CONFIGS) {
      const res = await runBuiltin("read_media", { path: over }, { config: f.config });
      expect(res.isError).toBe(true);
      expect(res.result).toContain("o arquivo tem 7000001 bytes; o limite é 7000000");
    }
    const exact = await loadMedia(file("sete-mb.mp4", Buffer.alloc(MAX_MEDIA_BYTES)), mediaKindsFor(QWEN_OMNI_ALI));
    expect(exact).toMatchObject({ kind: "video", mime: "video/mp4" });
  }, 30_000);


  test("anexo acima de 7 MB na sessão Qwen-Omni não gasta turno", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-chineses-limite-"));
    sessionDirs.push(cwd);
    let called = 0;
    const session = new AgentSession(QWEN_OMNI_ALI, {}, {
      cwd,
      stream: async function* () {
        called++;
        yield { type: "done", content: "nunca", reasoning: "", messages: [] };
      },
    });
    try {
      const data = Buffer.alloc(MAX_MEDIA_BYTES + 1).toString("base64");
      await session.send("veja", [{ name: "grande.mp4", data }]);
      expect(called).toBe(0);
      const state = session.getState();
      expect(state.error).toContain("Anexo não enviado");
      expect(state.error).toContain("grande.mp4 tem 7000001 bytes; o limite é 7000000");
      expect(state.streaming).toBe(false);
      expect(state.messages).toHaveLength(0);
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("PDF é recusado em todas as famílias", () => {
  test("mediaKindsFor nunca permite document (allowDocument false)", () => {
    for (const f of ALL_CONFIGS) expect(mediaKindsFor(f.config).allowDocument).toBe(false);
  });

  test("loadMedia recusa PDF com mensagem clara (inclusive com allowVideo)", async () => {
    const path = pdfFile();
    for (const opts of [
      { allowVideo: false, allowDocument: false },
      { allowVideo: true, allowDocument: false },
      { allowVideo: false },
      mediaKindsFor(QWEN_OMNI_ALI),
    ]) {
      await expect(loadMedia(path, opts)).rejects.toThrow(PDF_REFUSAL);
    }
  });

  test("read_media recusa PDF em todos os modelos", async () => {
    const path = pdfFile();
    for (const f of ALL_CONFIGS) {
      const res = await runBuiltin("read_media", { path }, { config: f.config });
      expect(res.isError).toBe(true);
      expect(res.media).toBeUndefined();
      expect(res.result).toContain("Erro ao ler");
      expect(res.result).toContain(PDF_REFUSAL);
    }
  });
});

describe("mídia na sessão", () => {
  for (const f of FAMILIES) {
    test(`PDF anexado: a sessão não chama o modelo (${f.name})`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "sf-chineses-pdf-"));
      sessionDirs.push(cwd);
      let called = 0;
      const session = new AgentSession(f.config, {}, {
        cwd,
        stream: async function* () {
          called++;
          yield { type: "done", content: "nunca", reasoning: "", messages: [] };
        },
      });
      try {
        await session.send("leia o contrato", [{ name: "contrato.pdf", data: PDF_BYTES.toString("base64") }]);
        expect(called).toBe(0);
        const state = session.getState();
        expect(state.error).toContain("Anexo não enviado");
        expect(state.error).toContain("contrato.pdf");
        expect(state.error).toContain(PDF_REFUSAL);
        expect(state.streaming).toBe(false);
        expect(state.messages).toHaveLength(0);
      } finally {
        await session.close();
      }
    }, 30_000);
  }

  test("áudio ou vídeo anexado em provedor sem mídia não gasta turno e explica o motivo", async () => {
    const audio = { name: "voz.mp3", data: Buffer.from("audio").toString("base64"), refusal: AUDIO_REFUSAL };
    const video = { name: "clipe.mp4", data: Buffer.from("video").toString("base64"), refusal: VIDEO_REFUSAL };
    for (const f of IMAGE_ONLY) {
      for (const upload of [audio, video]) {
        const cwd = mkdtempSync(join(tmpdir(), "sf-chineses-av-"));
        sessionDirs.push(cwd);
        let called = 0;
        const session = new AgentSession(f.config, {}, {
          cwd,
          stream: async function* () {
            called++;
            yield { type: "done", content: "nunca", reasoning: "", messages: [] };
          },
        });
        try {
          await session.send("ouça", [{ name: upload.name, data: upload.data }]);
          expect(called).toBe(0);
          const state = session.getState();
          expect(state.error).toContain("Anexo não enviado");
          expect(state.error).toContain(upload.name);
          expect(state.error).toContain(upload.refusal);
          expect(state.streaming).toBe(false);
          expect(state.messages).toHaveLength(0);
        } finally {
          await session.close();
        }
      }
    }
    // Nos modelos que recebem vídeo, só o áudio é recusado.
    for (const f of VIDEO_CAPABLE) {
      for (const upload of [audio]) {
        const cwd = mkdtempSync(join(tmpdir(), "sf-chineses-audio-"));
        sessionDirs.push(cwd);
        let called = 0;
        const session = new AgentSession(f.config, {}, {
          cwd,
          stream: async function* () {
            called++;
            yield { type: "done", content: "nunca", reasoning: "", messages: [] };
          },
        });
        try {
          await session.send("ouça", [{ name: upload.name, data: upload.data }]);
          expect(called).toBe(0);
          const state = session.getState();
          expect(state.error).toContain("Anexo não enviado");
          expect(state.error).toContain(`${AUDIO_REFUSAL} ou vídeo`);
        } finally {
          await session.close();
        }
      }
    }
  }, 30_000);

  for (const { name, config } of VIDEO_CAPABLE) {
    test(`sessão ${name} aceita anexo de vídeo e entrega a mídia ao modelo`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "sf-chineses-video-sessao-"));
      sessionDirs.push(cwd);
      let called = 0;
      let seen: ChatMessage[] = [];
      const session = new AgentSession(config, {}, {
        cwd,
        stream: (async function* (opts: { messages: ChatMessage[] }) {
          called++;
          seen = opts.messages;
          yield { type: "done", content: "vi", reasoning: "", messages: [{ role: "assistant", content: "vi" }] };
        }) as any,
      });
      try {
        await session.send("veja", [{ name: "clipe.mp4", data: Buffer.from("video-sessao").toString("base64") }]);
        expect(called).toBe(1);
        expect(session.getState().error).toBeNull();
        const userTurn = seen.find((m) => m.media);
        expect(userTurn?.media?.[0]).toMatchObject({
          kind: "video",
          mime: "video/mp4",
          data: Buffer.from("video-sessao").toString("base64"),
        });
      } finally {
        await session.close();
      }
    }, 30_000);
  }
});

describe("samplingMessagesToChat: imagem vira mídia e áudio vira aviso", () => {
  test("imagem vira media e áudio vira aviso de texto", () => {
    const chat = samplingMessagesToChat([
      {
        role: "user",
        content: [
          { type: "text", text: "olhe" },
          { type: "image", data: "UE5H", mimeType: "image/png" },
          { type: "audio", data: "TVAz", mimeType: "audio/mpeg" },
        ],
      },
    ]);
    expect(chat).toHaveLength(1);
    expect(chat[0]?.media).toEqual([{ kind: "image", path: "mcp-sampling-1.png", mime: "image/png", data: "UE5H" }]);
    expect(chat[0]!.content).toBe("olhe\n[áudio do pedido de sampling omitido (audio/mpeg): não é suportado]");
    for (const f of ALL_CONFIGS) {
      const content = blocksFor(f.config, chat);
      // A imagem continua sendo anexada em todos; o áudio virou texto.
      expect(content).toEqual([
        { type: "text", text: "olhe\n[áudio do pedido de sampling omitido (audio/mpeg): não é suportado]" },
        block("image", "image/png", "UE5H"),
      ]);
    }
  });

  test("o áudio do sampling nunca vira mídia, em nenhum formato nem modelo", () => {
    for (const mime of ["audio/mpeg", "audio/wav", "audio/x-wav", "audio/flac", "audio/mp4", "audio/ogg"]) {
      const chat = samplingMessagesToChat([
        { role: "user", content: [{ type: "text", text: "ouça" }, { type: "audio", data: "TVAz", mimeType: mime }] },
      ]);
      const text = `ouça\n[áudio do pedido de sampling omitido (${mime}): não é suportado]`;
      expect(chat).toEqual([{ role: "user", content: text }]);
      for (const f of ALL_CONFIGS) expect(blocksFor(f.config, chat)).toEqual([{ type: "text", text }]);
    }
  });

  test("áudio sem mimeType usa audio/x no aviso, e partes desconhecidas viram JSON", () => {
    const chat = samplingMessagesToChat([
      { role: "user", content: [{ type: "audio", data: "TVAz" }, { type: "resource", uri: "file:///x" }] },
    ]);
    expect(chat[0]!.content).toContain("[áudio do pedido de sampling omitido (audio/x): não é suportado]");
    expect(chat[0]!.content).toContain('{"type":"resource","uri":"file:///x"}');
  });

  test("imagem do pedido de sampling é um bloco image em todas as famílias", () => {
    const chat = samplingMessagesToChat([
      {
        role: "user",
        content: [
          { type: "text", text: "olhe" },
          { type: "image", data: "UE5H", mimeType: "image/png" },
        ],
      },
    ]);
    for (const f of ALL_CONFIGS) {
      expect(blocksFor(f.config, chat)).toEqual([
        { type: "text", text: "olhe" },
        block("image", "image/png", "UE5H"),
      ]);
    }
  });
});
