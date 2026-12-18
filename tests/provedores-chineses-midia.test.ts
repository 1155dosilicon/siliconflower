import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getWorkspaceDataDir } from "../src/fs-util.js";
import { buildOpenAIMessages } from "../src/providers/openai-chat.js";
import {
  MAX_MEDIA_BYTES,
  audioFormatOf,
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
const AUDIO_REFUSAL = "áudio só está disponível nos modelos Qwen-Omni";
const VIDEO_REFUSAL = "este modelo não recebe vídeo";
const PDF_REFUSAL = "PDF não é suportado pela API da Alibaba; envie apenas imagens";

let fileCounter = 0;
function file(name: string, content: string | Uint8Array = "conteudo"): string {
  const path = join(dir, `${++fileCounter}-${name}`);
  writeFileSync(path, content);
  return path;
}
const pdfFile = () => file("contrato.pdf", PDF_BYTES);

const DEEPSEEK: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: "k-ds",
  model: "deepseek-v4.1-flash",
  reasoning: "high",
};
const QWEN: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: "k-qwen",
  model: "qwen4-max",
  reasoning: "high",
};
const GLM: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: "k-glm",
  model: "glm-5.4",
  reasoning: "high",
};
const QWEN_OMNI_ALI: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: "k-qwen",
  model: "qwen3.5-omni",
  reasoning: "high",
};
const GENERIC: AppConfig = { baseURL: "https://exemplo.test/v1", apiKey: "k", model: "modelo", reasoning: "high" };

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

/** Áudio e vídeo. */
const AUDIO_VIDEO_CAPABLE = [{ name: "Qwen-Omni", config: QWEN_OMNI_ALI }];

/** Vídeo sem áudio. */
const VIDEO_ONLY_CAPABLE = [
  { name: "Qwen4-Max", config: QWEN },
  { name: "GLM-5.4", config: GLM },
  { name: "auto", config: AUTO },
];

const ALL_CONFIGS = [...IMAGE_ONLY, ...AUDIO_VIDEO_CAPABLE, ...VIDEO_ONLY_CAPABLE];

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

describe("imagem em todas as famílias", () => {
  for (const f of ALL_CONFIGS) {
    test(`${f.name}: read_media + buildOpenAIMessages viram image_url com data URL`, async () => {
      const png = file("tela.png", "png-bytes");
      const bytes = Buffer.from("png-bytes").toString("base64");

      const res = await runBuiltin("read_media", { path: png }, { config: f.config });
      expect(res.isError).toBe(false);
      expect(res.media?.[0]).toMatchObject({ kind: "image", mime: "image/png", data: bytes });
      // O Base64 não vai no texto do resultado da ferramenta.
      expect(res.result).not.toContain(bytes);

      const out = buildOpenAIMessages(f.config, [{ role: "user", content: "olhe", media: res.media }]);
      expect(out).toHaveLength(1);
      expect(out[0]!.role).toBe("user");
      const content = out[0]!.content as { type: string; text?: string; image_url?: { url: string } }[];
      expect(content).toEqual([
        { type: "text", text: "olhe" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${bytes}` } },
      ]);
      // userContent direto produz as mesmas partes, com o transporte do provedor.
      expect(userContent({ role: "user", content: "olhe", media: res.media }, mediaTransportFor(f.config))).toEqual(
        content
      );
    });
  }

  test("a data URL usa o mime real de cada formato de imagem", async () => {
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
      const attachment = await loadMedia(path, { allowAudio: false, allowVideo: false, allowDocument: false });
      expect(attachment).toMatchObject({ kind: "image", mime, data: b64 });
      const content = buildOpenAIMessages(DEEPSEEK, [{ role: "user", content: "veja", media: [attachment] }])[0]!
        .content as unknown[];
      expect(content[1]).toEqual({ type: "image_url", image_url: { url: `data:${mime};base64,${b64}` } });
    }
  });

  test("mensagem só com imagem (sem texto) ainda vira partes [texto, image_url]", () => {
    const content = buildOpenAIMessages(QWEN, [{ role: "user", content: "", media: [imageAttachment()] }])[0]!
      .content as unknown[];
    expect(content).toEqual([
      { type: "text", text: "" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
    ]);
  });
});

describe("transporte de mídia, tipos aceitos e limites por arquivo", () => {
  test("mediaTransportFor segue o que cada modelo respondeu na API da Alibaba", () => {
    const expected = {
      omni: ["qwen3.5-omni", "qwen3-omni-flash"],
      video: ["qwen4-max", "qwen4-35b-a3b", "qwen3.8-max", "qwen3.8-flash", "qwen3.7-plus", "qwen3.6-flash", "qwen3-vl-plus", "glm-5.4", "auto"],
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


  test("mediaKindsFor libera áudio/vídeo conforme o modelo; PDF nunca", () => {
    for (const f of IMAGE_ONLY) {
      expect(mediaKindsFor(f.config)).toEqual({ allowAudio: false, allowVideo: false, allowDocument: false });
    }
    for (const f of AUDIO_VIDEO_CAPABLE) {
      expect(mediaKindsFor(f.config)).toEqual({ allowAudio: true, allowVideo: true, allowDocument: false });
    }
    for (const f of VIDEO_ONLY_CAPABLE) {
      expect(mediaKindsFor(f.config)).toEqual({ allowAudio: false, allowVideo: true, allowDocument: false });
    }
  });
});

describe("formatos de áudio e vídeo", () => {

  test("reconhece os mimes de áudio e vídeo", async () => {
    const audioFormats: [string, string][] = [
      ["mp3", "audio/mpeg"],
      ["wav", "audio/wav"],
      ["flac", "audio/flac"],
      ["m4a", "audio/mp4"],
      ["ogg", "audio/ogg"],
    ];
    for (const [ext, mime] of audioFormats) {
      const attachment = await loadMedia(file(`som.${ext}`, "x"), { allowAudio: true, allowVideo: true });
      expect(attachment).toMatchObject({ kind: "audio", mime, data: Buffer.from("x").toString("base64") });
    }
    const videoFormats: [string, string][] = [
      ["mp4", "video/mp4"],
      ["mov", "video/quicktime"],
      ["avi", "video/x-msvideo"],
      ["wmv", "video/x-ms-wmv"],
    ];
    for (const [ext, mime] of videoFormats) {
      const attachment = await loadMedia(file(`filme.${ext}`, "x"), { allowAudio: true, allowVideo: true });
      expect(attachment).toMatchObject({ kind: "video", mime, data: Buffer.from("x").toString("base64") });
    }
  });

  test("fps é limitado a 0.1–10", async () => {
    const videoPath = file("quadros.mp4", "video");
    const read = (opts: {
      allowAudio: boolean;
      allowVideo: boolean;
      allowDocument?: boolean;
      fps?: unknown;
    }) =>
      loadMedia(videoPath, opts);

    const av = { allowAudio: true, allowVideo: true };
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
    const audio = await loadMedia(file("som.wav", "audio"), { ...av, fps: 5 });
    expect(audio).toMatchObject({ kind: "audio", mime: "audio/wav" });
    expect(audio.fps).toBeUndefined();
  });
});

describe("Qwen-Omni no Alibaba Model Studio (transporte omni)", () => {
  test("imagem continua image_url com MIME", () => {
    const content = buildOpenAIMessages(QWEN_OMNI_ALI, [
      { role: "user", content: "veja", media: [imageAttachment()] },
    ])[0]!.content as unknown[];
    expect(content).toEqual([
      { type: "text", text: "veja" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
    ]);
  });

  test("áudio: input_audio com data:;base64 (sem MIME) e format por extensão", async () => {
    const formats: [string, string][] = [
      ["mp3", "mp3"],
      ["wav", "wav"],
      ["flac", "flac"],
      ["m4a", "m4a"],
      ["ogg", "ogg"],
    ];
    for (const [ext, format] of formats) {
      const content = `audio-${ext}`;
      const path = file(`voz.${ext}`, content);
      const attachment = await loadMedia(path, mediaKindsFor(QWEN_OMNI_ALI));
      expect(attachment).toMatchObject({ kind: "audio" });
      const parts = buildOpenAIMessages(QWEN_OMNI_ALI, [
        { role: "user", content: "ouça", media: [attachment] },
      ])[0]!.content as unknown[];
      expect(parts).toEqual([
        { type: "text", text: "ouça" },
        {
          type: "input_audio",
          input_audio: { data: `data:;base64,${Buffer.from(content).toString("base64")}`, format },
        },
      ]);
    }
  });

  test("audioFormatOf resolve pela extensão e cai para o MIME quando preciso", () => {
    expect(audioFormatOf({ path: "/tmp/voz.mp3", mime: "audio/mpeg" })).toBe("mp3");
    expect(audioFormatOf({ path: "/tmp/voz.wav", mime: "audio/wav" })).toBe("wav");
    expect(audioFormatOf({ path: "/tmp/voz.flac", mime: "audio/flac" })).toBe("flac");
    expect(audioFormatOf({ path: "/tmp/voz.m4a", mime: "audio/mp4" })).toBe("m4a");
    expect(audioFormatOf({ path: "/tmp/voz.ogg", mime: "audio/ogg" })).toBe("ogg");
    // MIME sem extensão reconhecida.
    expect(audioFormatOf({ path: "/tmp/gravacao.bin", mime: "audio/x-wav" })).toBe("wav");
    expect(audioFormatOf({ path: "/tmp/gravacao.bin", mime: "audio/mpeg" })).toBe("mp3");
    expect(audioFormatOf({ path: "/tmp/gravacao.bin", mime: "audio/mp4" })).toBe("m4a");
    // A extensão conhecida ganha do MIME divergente.
    expect(audioFormatOf({ path: "/tmp/voz.mp3", mime: "audio/ogg" })).toBe("mp3");
  });

  test("vídeo: video_url com data:;base64 sem MIME, fps no topo", async () => {
    const content = "video-bytes";
    const b64 = Buffer.from(content).toString("base64");
    const path = file("clipe.mp4", content);
    const attachment = await loadMedia(path, { ...mediaKindsFor(QWEN_OMNI_ALI), fps: 99 });
    expect(attachment).toMatchObject({ kind: "video", mime: "video/mp4", fps: 10 });
    const parts = buildOpenAIMessages(QWEN_OMNI_ALI, [
      { role: "user", content: "veja", media: [attachment] },
    ])[0]!.content as any[];
    expect(parts).toEqual([
      { type: "text", text: "veja" },
      { type: "video_url", video_url: { url: `data:;base64,${b64}` }, fps: 10 },
    ]);
    expect(Object.keys(parts[1]!.video_url)).not.toContain("fps");

    // Sem fps: só a URL data:;base64.
    const plain = await loadMedia(path, mediaKindsFor(QWEN_OMNI_ALI));
    const plainParts = buildOpenAIMessages(QWEN_OMNI_ALI, [
      { role: "user", content: "veja", media: [plain] },
    ])[0]!.content as unknown[];
    expect(plainParts[1]).toEqual({ type: "video_url", video_url: { url: `data:;base64,${b64}` } });
  });

  test("read_media aceita áudio e vídeo no Alibaba Omni e o pedido sai no formato omni", async () => {
    const audioPath = file("ali-voz.mp3", "audio-ali");
    const videoPath = file("ali-clipe.mp4", "video-ali");
    const audioB64 = Buffer.from("audio-ali").toString("base64");
    const videoB64 = Buffer.from("video-ali").toString("base64");

    const audio = await runBuiltin("read_media", { path: audioPath }, { config: QWEN_OMNI_ALI });
    expect(audio.isError).toBe(false);
    expect(audio.media?.[0]).toMatchObject({ kind: "audio", mime: "audio/mpeg" });

    const video = await runBuiltin("read_media", { path: videoPath, fps: 99 }, { config: QWEN_OMNI_ALI });
    expect(video.isError).toBe(false);
    expect(video.media?.[0]).toMatchObject({ kind: "video", mime: "video/mp4", fps: 10 });

    const parts = buildOpenAIMessages(QWEN_OMNI_ALI, [
      { role: "user", content: "ouça e veja", media: [...audio.media!, ...video.media!] },
    ])[0]!.content as unknown[];
    expect(parts).toEqual([
      { type: "text", text: "ouça e veja" },
      { type: "input_audio", input_audio: { data: `data:;base64,${audioB64}`, format: "mp3" } },
      { type: "video_url", video_url: { url: `data:;base64,${videoB64}` }, fps: 10 },
    ]);
  });
});

describe("vídeo em Qwen não-Omni no Alibaba Model Studio (transporte video)", () => {
  test("vídeo: video_url com data:;base64, fps no topo; imagem com MIME", async () => {
    const b64 = Buffer.from("video-qwen").toString("base64");
    const path = file("qwen-clipe.mp4", "video-qwen");
    const attachment = await loadMedia(path, { ...mediaKindsFor(QWEN), fps: 99 });
    expect(attachment).toMatchObject({ kind: "video", mime: "video/mp4", fps: 10 });

    const parts = buildOpenAIMessages(QWEN, [
      { role: "user", content: "veja", media: [imageAttachment(), attachment] },
    ])[0]!.content as any[];
    expect(parts).toEqual([
      { type: "text", text: "veja" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      { type: "video_url", video_url: { url: `data:;base64,${b64}` }, fps: 10 },
    ]);
    expect(Object.keys(parts[2]!.video_url)).not.toContain("fps");

    // Sem fps: só a URL data:;base64.
    const plain = await loadMedia(path, mediaKindsFor(QWEN));
    const plainParts = buildOpenAIMessages(QWEN, [
      { role: "user", content: "veja", media: [plain] },
    ])[0]!.content as unknown[];
    expect(plainParts[1]).toEqual({ type: "video_url", video_url: { url: `data:;base64,${b64}` } });
  });

  test("read_media aceita vídeo no Qwen4-Max e o pedido sai no formato video", async () => {
    const videoPath = file("qwen-read.mp4", "video-read");
    const b64 = Buffer.from("video-read").toString("base64");
    const video = await runBuiltin("read_media", { path: videoPath, fps: 99 }, { config: QWEN });
    expect(video.isError).toBe(false);
    expect(video.media?.[0]).toMatchObject({ kind: "video", mime: "video/mp4", fps: 10 });
    const parts = buildOpenAIMessages(QWEN, [
      { role: "user", content: "veja", media: video.media! },
    ])[0]!.content as unknown[];
    expect(parts).toEqual([
      { type: "text", text: "veja" },
      { type: "video_url", video_url: { url: `data:;base64,${b64}` }, fps: 10 },
    ]);
  });

  test("áudio no Qwen de texto é recusado antes de enviar e vira nota no histórico", async () => {
    const audioPath = file("qwen-voz.mp3", "audio-qwen");
    await expect(loadMedia(audioPath, mediaKindsFor(QWEN))).rejects.toThrow(AUDIO_REFUSAL);
    await expect(loadMedia(audioPath, mediaKindsFor(QWEN))).rejects.toThrow("envie apenas imagens ou vídeo");
    const res = await runBuiltin("read_media", { path: audioPath }, { config: QWEN });
    expect(res.isError).toBe(true);
    expect(res.result).toContain(AUDIO_REFUSAL);

    // O histórico (ex.: conversa salva com áudio) manda o vídeo e omite o áudio com nota.
    const content = buildOpenAIMessages(QWEN, [
      { role: "user", content: "veja", media: [audioAttachment(), videoAttachment({ fps: 2 })] },
    ])[0]!.content as unknown[];
    expect(content).toEqual([
      {
        type: "text",
        text: "veja\n[Mídia lida antes e não reenviada: /tmp/gravacao.mp3. Use read_media de novo se ainda precisar dela.]",
      },
      { type: "video_url", video_url: { url: "data:;base64,AAAA" }, fps: 2 },
    ]);
  });
});

describe("userContent segue o transporte", () => {
  const message: ChatMessage = {
    role: "user",
    content: "nota",
    media: [audioAttachment(), videoAttachment({ fps: 2 })],
  };

  test("omni manda tudo; image troca áudio e vídeo por notas", () => {
    expect(userContent(message, "omni")).toEqual([
      { type: "text", text: "nota" },
      { type: "input_audio", input_audio: { data: "data:;base64,SUQz", format: "mp3" } },
      { type: "video_url", video_url: { url: "data:;base64,AAAA" }, fps: 2 },
    ]);
    const none = userContent(message, "image");
    expect(typeof none).toBe("string");
    expect(none).toContain("não reenviada");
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

  test("no histórico, viram nota de texto em userContent/buildOpenAIMessages (a imagem continua sendo enviada)", () => {
    const messages: ChatMessage[] = [
      {
        role: "user",
        content: "ouça e veja",
        media: [imageAttachment(), audioAttachment(), videoAttachment()],
      },
    ];
    const expectedText = [
      "ouça e veja",
      "[Mídia lida antes e não reenviada: /tmp/gravacao.mp3. Use read_media de novo se ainda precisar dela.]",
      "[Mídia lida antes e não reenviada: /tmp/clipe.mp4. Use read_media de novo se ainda precisar dela.]",
    ].join("\n");

    for (const f of IMAGE_ONLY) {
      expect(mediaKindsFor(f.config).allowAudio).toBe(false);
      expect(mediaKindsFor(f.config).allowVideo).toBe(false);
      const content = buildOpenAIMessages(f.config, messages)[0]!.content as unknown[];
      expect(content).toEqual([
        { type: "text", text: expectedText },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      ]);
      const json = JSON.stringify(content);
      expect(json).not.toContain("input_audio");
      expect(json).not.toContain("video_url");
      expect(json).not.toContain("audio_url");
    }

    // Só áudio/vídeo no histórico: vira texto puro, sem partes multimídia.
    const onlyAudio = userContent(
      { role: "user", content: "ouça", media: [audioAttachment(), videoAttachment()] },
      "image"
    );
    expect(typeof onlyAudio).toBe("string");
    expect(onlyAudio).toContain("ouça");
    expect(onlyAudio).toContain("não reenviada");
    expect(onlyAudio).not.toContain("input_audio");
  });

  test("mídia recusada pelo provedor vira nota própria, e arquivo já podado vira nota de reenvio", () => {
    const rejected: MediaAttachment = { kind: "audio", path: "/tmp/gravacao.mp3", mime: "audio/mpeg", rejected: true };
    const { data: _data, ...saved } = videoAttachment();
    const content = userContent({ role: "user", content: "nota", media: [rejected, saved] }, "image") as string;
    expect(content).toContain(
      "O provedor recusou esta mídia e o modelo não recebeu o conteúdo dela: /tmp/gravacao.mp3"
    );
    expect(content).toContain("Mídia lida antes e não reenviada: /tmp/clipe.mp4");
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
    const exact = await loadMedia(file("sete-mb.mp3", Buffer.alloc(MAX_MEDIA_BYTES)), mediaKindsFor(QWEN_OMNI_ALI));
    expect(exact).toMatchObject({ kind: "audio", mime: "audio/mpeg" });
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
      await session.send("ouça", [{ name: "grande.mp3", data }]);
      expect(called).toBe(0);
      const state = session.getState();
      expect(state.error).toContain("Anexo não enviado");
      expect(state.error).toContain("grande.mp3 tem 7000001 bytes; o limite é 7000000");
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

  test("loadMedia recusa PDF com mensagem clara (inclusive com allowAudio/allowVideo)", async () => {
    const path = pdfFile();
    for (const opts of [
      { allowAudio: false, allowVideo: false, allowDocument: false },
      { allowAudio: true, allowVideo: true, allowDocument: false },
      { allowAudio: false, allowVideo: false },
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
    // Nos modelos só-vídeo , só o áudio é recusado.
    for (const f of VIDEO_ONLY_CAPABLE) {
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
          expect(state.error).toContain(AUDIO_REFUSAL);
          expect(state.error).toContain("envie apenas imagens ou vídeo");
        } finally {
          await session.close();
        }
      }
    }
  }, 30_000);

  test("sessão Qwen4-Max no Alibaba aceita anexo de vídeo e entrega a mídia ao modelo", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-chineses-video-sessao-"));
    sessionDirs.push(cwd);
    let called = 0;
    let seen: ChatMessage[] = [];
    const session = new AgentSession(QWEN, {}, {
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

  test("sessão Qwen-Omni aceita anexo de áudio e entrega a mídia ao modelo", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-chineses-omni-sessao-"));
    sessionDirs.push(cwd);
    let called = 0;
    let seen: ChatMessage[] = [];
    const session = new AgentSession(QWEN_OMNI_ALI, {}, {
      cwd,
      stream: (async function* (opts: { messages: ChatMessage[] }) {
        called++;
        seen = opts.messages;
        yield { type: "done", content: "ouvi", reasoning: "", messages: [{ role: "assistant", content: "ouvi" }] };
      }) as any,
    });
    try {
      await session.send("ouça", [{ name: "voz.mp3", data: Buffer.from("audio-sessao").toString("base64") }]);
      expect(called).toBe(1);
      expect(session.getState().error).toBeNull();
      const userTurn = seen.find((m) => m.media);
      expect(userTurn?.media?.[0]).toMatchObject({
        kind: "audio",
        mime: "audio/mpeg",
        data: Buffer.from("audio-sessao").toString("base64"),
      });
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("samplingMessagesToChat: imagem vira mídia e áudio vira aviso ou mídia conforme o provedor", () => {
  test("sem mídia de áudio (padrão): imagem vira media e áudio vira aviso de texto", () => {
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
      const content = buildOpenAIMessages(f.config, chat)[0]!.content as unknown[];
      // A imagem continua sendo anexada em todos; o áudio virou texto.
      expect(content).toEqual([
        { type: "text", text: "olhe\n[áudio do pedido de sampling omitido (audio/mpeg): não é suportado]" },
        { type: "image_url", image_url: { url: "data:image/png;base64,UE5H" } },
      ]);
    }
  });

  test("com allowAudio=true, áudio vira mídia (tipo, caminho e MIME)", () => {
    const chat = samplingMessagesToChat(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "ouça" },
            { type: "audio", data: "TVAz", mimeType: "audio/mpeg" },
          ],
        },
        { role: "user", content: [{ type: "audio", data: "UklG" }] },
      ],
      true
    );
    expect(chat).toHaveLength(2);
    expect(chat[0]).toEqual({
      role: "user",
      content: "ouça",
      media: [{ kind: "audio", path: "mcp-sampling-1.mp3", mime: "audio/mpeg", data: "TVAz" }],
    });
    // Sem mimeType: padrão audio/mpeg, extensão .mp3.
    expect(chat[1]).toEqual({
      role: "user",
      content: "",
      media: [{ kind: "audio", path: "mcp-sampling-2.mp3", mime: "audio/mpeg", data: "UklG" }],
    });

    const extTable: [string, string][] = [
      ["audio/mpeg", "mp3"],
      ["audio/wav", "wav"],
      ["audio/x-wav", "wav"],
      ["audio/flac", "flac"],
      ["audio/mp4", "m4a"],
      ["audio/ogg", "ogg"],
    ];
    for (const [mime, ext] of extTable) {
      const converted = samplingMessagesToChat(
        [{ role: "user", content: [{ type: "audio", data: "QUJD", mimeType: mime }] }],
        true
      );
      expect(converted[0]?.media?.[0]).toMatchObject({
        kind: "audio",
        path: `mcp-sampling-1.${ext}`,
        mime,
        data: "QUJD",
      });
    }
  });

  test("áudio convertido em mídia só sai onde o transporte aceita; nos demais vira nota de reenvio", () => {
    const chat = samplingMessagesToChat(
      [{ role: "user", content: [{ type: "text", text: "ouça" }, { type: "audio", data: "TVAz", mimeType: "audio/mpeg" }] }],
      true
    );

    // Alibaba Model Studio (qwen-omni).
    expect(buildOpenAIMessages(QWEN_OMNI_ALI, chat)[0]!.content).toEqual([
      { type: "text", text: "ouça" },
      { type: "input_audio", input_audio: { data: "data:;base64,TVAz", format: "mp3" } },
    ]);
    // Qwen de texto (sem omni): a mídia vira nota de reenvio.
    const qwenText = buildOpenAIMessages(QWEN, chat)[0]!.content;
    expect(typeof qwenText).toBe("string");
    expect(qwenText).toContain("ouça");
    expect(qwenText).toContain("não reenviada");
    expect(qwenText).not.toContain("input_audio");
  });

  test("áudio sem mimeType usa audio/x no aviso quando não é mídia, e partes desconhecidas viram JSON", () => {
    const chat = samplingMessagesToChat([
      { role: "user", content: [{ type: "audio", data: "TVAz" }, { type: "resource", uri: "file:///x" }] },
    ]);
    expect(chat[0]!.content).toContain("[áudio do pedido de sampling omitido (audio/x): não é suportado]");
    expect(chat[0]!.content).toContain('{"type":"resource","uri":"file:///x"}');
  });

  test("imagem do pedido de sampling continua image_url em todas as famílias", () => {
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
      expect(buildOpenAIMessages(f.config, chat)[0]!.content).toEqual([
        { type: "text", text: "olhe" },
        { type: "image_url", image_url: { url: "data:image/png;base64,UE5H" } },
      ]);
    }
  });
});
