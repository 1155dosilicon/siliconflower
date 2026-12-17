import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getWorkspaceDataDir } from "../src/fs-util.js";
import { buildOpenAIMessages } from "../src/providers/openai-chat.js";
import {
  MAX_MEDIA_BYTES,
  MAX_OMNI_MEDIA_BYTES,
  audioFormatOf,
  loadMedia,
  maxMediaBytesFor,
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
const AUDIO_REFUSAL = "áudio só está disponível nos modelos Xiaomi MiMo e Qwen-Omni";
const VIDEO_REFUSAL =
  "vídeo só está disponível nos modelos Xiaomi MiMo, Qwen-Omni, Qwen3-VL e nos Qwen com vídeo (Qwen4/Qwen3.5+)";
const PDF_REFUSAL = "PDF não é suportado por esta API OpenAI-compatible; envie apenas imagens";
const SF_HOST = "https://api.siliconflow.cn/v1";

let fileCounter = 0;
function file(name: string, content: string | Uint8Array = "conteudo"): string {
  const path = join(dir, `${++fileCounter}-${name}`);
  writeFileSync(path, content);
  return path;
}
const pdfFile = () => file("contrato.pdf", PDF_BYTES);

const DEEPSEEK: AppConfig = {
  baseURL: "https://api.deepseek.com/v1",
  apiKey: "k-ds",
  model: "deepseek-v4.1-flash",
  reasoning: "high",
};
const MIMO: AppConfig = {
  baseURL: "https://api.xiaomimimo.com/v1",
  apiKey: "k-mimo",
  model: "mimo-v2.6-pro",
  reasoning: "high",
};
const QWEN: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: "k-qwen",
  model: "qwen4-max",
  reasoning: "high",
};
const GLM: AppConfig = {
  baseURL: "https://open.bigmodel.cn/api/paas/v4",
  apiKey: "k-glm",
  model: "glm-5.4",
  reasoning: "high",
};
const SILICONFLOW_QWEN: AppConfig = {
  baseURL: "https://api.siliconflow.cn/v1",
  apiKey: "k-sf",
  model: "Qwen/Qwen3.8-Max",
  reasoning: "high",
};
const DASHSCOPE_GLM: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: "k-qwen",
  model: "glm-5.4",
  reasoning: "high",
};
const QWEN_OMNI_ALI: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: "k-qwen",
  model: "qwen3.5-omni",
  reasoning: "high",
};
const QWEN_OMNI_SF: AppConfig = {
  baseURL: "https://api.siliconflow.cn/v1",
  apiKey: "k-sf",
  model: "Qwen/Qwen3.5-Omni",
  reasoning: "high",
};
const MIMO_ALI: AppConfig = {
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: "k-ali",
  model: "xiaomi/mimo-v2.6-pro-ultraspeed",
  reasoning: "high",
};
const QWEN3VL_SF: AppConfig = {
  baseURL: "https://api.siliconflow.cn/v1",
  apiKey: "k-sf",
  model: "Qwen/Qwen3-VL-32B-Instruct",
  reasoning: "high",
};
const GENERIC: AppConfig = { baseURL: "https://exemplo.test/v1", apiKey: "k", model: "modelo", reasoning: "high" };

/** As quatro famílias oficiais. */
const FAMILIES = [
  { name: "DeepSeek oficial", config: DEEPSEEK },
  { name: "Xiaomi MiMo oficial", config: MIMO },
  { name: "Qwen no Alibaba Model Studio", config: QWEN },
  { name: "GLM no Zhipu BigModel", config: GLM },
];

/** Casos que só aceitam imagem (DeepSeek, GLM, Qwen3.8 no SiliconFlow, genérico). */
const IMAGE_ONLY = [
  { name: "DeepSeek oficial", config: DEEPSEEK },
  { name: "GLM no Zhipu BigModel", config: GLM },
  { name: "SiliconFlow com Qwen3.8 (sem omni/vl)", config: SILICONFLOW_QWEN },
  { name: "Alibaba Model Studio com GLM", config: DASHSCOPE_GLM },
  { name: "endpoint genérico", config: GENERIC },
];

/** Provedores que aceitam áudio e vídeo: Xiaomi MiMo (nativo ou no Alibaba) e os Qwen-Omni. */
const AUDIO_VIDEO_CAPABLE = [
  { name: "Xiaomi MiMo oficial", config: MIMO },
  { name: "Xiaomi MiMo hospedado no Alibaba Model Studio", config: MIMO_ALI },
  { name: "Qwen-Omni no Alibaba Model Studio", config: QWEN_OMNI_ALI },
  { name: "Qwen-Omni no SiliconFlow", config: QWEN_OMNI_SF },
];

/** Modelos que aceitam vídeo sem áudio: Qwen de texto no Alibaba e Qwen3-VL no SiliconFlow. */
const VIDEO_ONLY_CAPABLE = [
  { name: "Qwen4-Max no Alibaba Model Studio", config: QWEN },
  { name: "Qwen3-VL no SiliconFlow", config: QWEN3VL_SF },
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

describe("imagem nas quatro famílias e gateways", () => {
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
  test("mediaTransportFor escolhe pelo endpoint e pelo modelo (Omni, vídeo Qwen, MiMo no Alibaba)", () => {
    expect(mediaTransportFor(MIMO)).toBe("mimo");
    expect(mediaTransportFor({ baseURL: "https://mimo.mi.com/v1", model: "mimo-v2.6-pro" })).toBe("mimo");

    expect(mediaTransportFor(QWEN_OMNI_ALI)).toBe("qwen-omni");
    expect(mediaTransportFor({ baseURL: "https://exemplo.test/v1", model: "qwen3.5-omni" })).toBe("qwen-omni");
    expect(mediaTransportFor({ baseURL: QWEN.baseURL, model: "qwen3-omni" })).toBe("qwen-omni");
    // MiMo hospedado no Alibaba usa o formato de mídia do gateway.
    expect(mediaTransportFor(MIMO_ALI)).toBe("alibaba-mimo");

    expect(mediaTransportFor(QWEN_OMNI_SF)).toBe("siliconflow-omni");
    expect(mediaTransportFor({ baseURL: "https://api.siliconflow.com/v1", model: "Qwen/Qwen3-Omni" })).toBe(
      "siliconflow-omni"
    );

    // Vídeo em Qwen não-Omni: Alibaba aceita video_url em Qwen4/3.8/3.7/3.6/3.5/Qwen3-VL;
    // no SiliconFlow só o Qwen3-VL tem vídeo (Qwen3.8 de texto continua sem).
    expect(mediaTransportFor(QWEN)).toBe("qwen-video");
    expect(mediaTransportFor({ baseURL: QWEN.baseURL, model: "qwen3.7-plus" })).toBe("qwen-video");
    expect(mediaTransportFor({ baseURL: QWEN.baseURL, model: "qwen3-vl-plus" })).toBe("qwen-video");
    expect(mediaTransportFor(QWEN3VL_SF)).toBe("siliconflow-video");

    for (const config of [DEEPSEEK, GLM, SILICONFLOW_QWEN, DASHSCOPE_GLM, GENERIC]) {
      expect(mediaTransportFor(config)).toBe("none");
    }
    // Qwen de texto fora do Alibaba/SiliconFlow não recebe vídeo automaticamente.
    expect(mediaTransportFor({ baseURL: "https://exemplo.test/v1", model: "qwen3.7-plus" })).toBe("none");
    // Modelo MiMo num gateway não vira transporte MiMo; no endpoint MiMo o endpoint tem prioridade.
    expect(mediaTransportFor({ baseURL: SF_HOST, model: "mimo-v2.6-pro" })).toBe("none");
    expect(mediaTransportFor({ baseURL: MIMO.baseURL, model: "qwen3.5-omni" })).toBe("mimo");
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
    // MiMo num gateway não-Alibaba continua sem áudio/vídeo (o endpoint decide).
    expect(mediaKindsFor({ baseURL: SF_HOST, model: "mimo-v2.6-pro" })).toEqual({
      allowAudio: false,
      allowVideo: false,
      allowDocument: false,
    });
  });

  test("maxMediaBytesFor: 7 MB nos caminhos multimídia de gateway; 37 MB no MiMo nativo e demais", () => {
    expect(MAX_MEDIA_BYTES).toBe(37_000_000);
    expect(MAX_OMNI_MEDIA_BYTES).toBe(7_000_000);
    expect(maxMediaBytesFor(MIMO)).toBe(MAX_MEDIA_BYTES);
    for (const config of [DEEPSEEK, GLM, SILICONFLOW_QWEN, GENERIC]) {
      expect(maxMediaBytesFor(config)).toBe(MAX_MEDIA_BYTES);
    }
    expect(maxMediaBytesFor(QWEN_OMNI_ALI)).toBe(MAX_OMNI_MEDIA_BYTES);
    expect(maxMediaBytesFor(QWEN_OMNI_SF)).toBe(MAX_OMNI_MEDIA_BYTES);
    expect(maxMediaBytesFor(QWEN)).toBe(MAX_OMNI_MEDIA_BYTES);
    expect(maxMediaBytesFor(MIMO_ALI)).toBe(MAX_OMNI_MEDIA_BYTES);
    expect(maxMediaBytesFor(QWEN3VL_SF)).toBe(MAX_OMNI_MEDIA_BYTES);
  });
});

describe("áudio e vídeo no Xiaomi MiMo (formato inalterado)", () => {
  test("input_audio com data URL (sem format) e video_url com fps/media_resolution no topo da parte", () => {
    const messages: ChatMessage[] = [
      {
        role: "user",
        content: "nota",
        media: [imageAttachment(), audioAttachment(), videoAttachment({ fps: 1, mediaResolution: "max" })],
      },
    ];
    const parts = buildOpenAIMessages(MIMO, messages)[0]!.content as unknown[];
    expect(parts).toEqual([
      { type: "text", text: "nota" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      { type: "input_audio", input_audio: { data: "data:audio/mpeg;base64,SUQz" } },
      { type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA" }, fps: 1, media_resolution: "max" },
    ]);

    // Sem fps/mediaResolution, as chaves nem aparecem na parte de vídeo.
    const plain = buildOpenAIMessages(MIMO, [{ role: "user", content: "nota", media: [videoAttachment()] }])[0]!
      .content as any[];
    expect(plain[1]).toEqual({ type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA" } });
    expect(Object.keys(plain[1])).not.toContain("fps");
    expect(Object.keys(plain[1])).not.toContain("media_resolution");
  });

  test("read_media carrega áudio e vídeo no MiMo e o pedido sai nos formatos do provedor", async () => {
    const audioPath = file("voz.mp3", "audio-bytes");
    const videoPath = file("clipe.mp4", "video-bytes");
    const audioB64 = Buffer.from("audio-bytes").toString("base64");
    const videoB64 = Buffer.from("video-bytes").toString("base64");

    const audio = await runBuiltin("read_media", { path: audioPath }, { config: MIMO });
    expect(audio.isError).toBe(false);
    expect(audio.media?.[0]).toMatchObject({ kind: "audio", mime: "audio/mpeg", data: audioB64 });

    const video = await runBuiltin("read_media", { path: videoPath, fps: 99, mediaResolution: "max" }, { config: MIMO });
    expect(video.isError).toBe(false);
    expect(video.media?.[0]).toMatchObject({
      kind: "video",
      mime: "video/mp4",
      data: videoB64,
      fps: 10,
      mediaResolution: "max",
    });

    const parts = buildOpenAIMessages(MIMO, [
      { role: "user", content: "ouça e veja", media: [...audio.media!, ...video.media!] },
    ])[0]!.content as unknown[];
    expect(parts).toEqual([
      { type: "text", text: "ouça e veja" },
      { type: "input_audio", input_audio: { data: `data:audio/mpeg;base64,${audioB64}` } },
      { type: "video_url", video_url: { url: `data:video/mp4;base64,${videoB64}` }, fps: 10, media_resolution: "max" },
    ]);
  });

  test("reconhece os mimes de áudio e vídeo do MiMo", async () => {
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

  test("fps é limitado a 0.1–10 e mediaResolution aceita default/max", async () => {
    const videoPath = file("quadros.mp4", "video");
    const read = (opts: {
      allowAudio: boolean;
      allowVideo: boolean;
      allowDocument?: boolean;
      fps?: unknown;
      mediaResolution?: unknown;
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

    expect((await read({ ...av, mediaResolution: "default" })).mediaResolution).toBe("default");
    expect((await read({ ...av, mediaResolution: "max" })).mediaResolution).toBe("max");
    expect((await read({ ...av, mediaResolution: "enorme" })).mediaResolution).toBeUndefined();
    expect((await read({ ...av })).mediaResolution).toBeUndefined();

    // Via read_media (schema): mesmos limites.
    expect((await runBuiltin("read_media", { path: videoPath, fps: 99 }, { config: MIMO })).media?.[0]?.fps).toBe(10);
    expect((await runBuiltin("read_media", { path: videoPath, fps: 0 }, { config: MIMO })).media?.[0]?.fps).toBe(0.1);
    const invalid = await runBuiltin(
      "read_media",
      { path: videoPath, fps: "x", mediaResolution: "enorme" },
      { config: MIMO }
    );
    expect(invalid.isError).toBe(false);
    expect(invalid.media?.[0]).toMatchObject({ kind: "video" });
    expect(invalid.media?.[0]?.fps).toBeUndefined();
    expect(invalid.media?.[0]?.mediaResolution).toBeUndefined();

    // fps e mediaResolution são só de vídeo: áudio não recebe esses campos.
    const audio = await loadMedia(file("som.wav", "audio"), { ...av, fps: 5, mediaResolution: "max" });
    expect(audio).toMatchObject({ kind: "audio", mime: "audio/wav" });
    expect(audio.fps).toBeUndefined();
    expect(audio.mediaResolution).toBeUndefined();
  });
});

describe("Qwen-Omni no Alibaba Model Studio (transporte qwen-omni)", () => {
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

  test("vídeo: video_url com data:;base64 sem MIME, fps no topo e media_resolution ignorado", async () => {
    const content = "video-bytes";
    const b64 = Buffer.from(content).toString("base64");
    const path = file("clipe.mp4", content);
    const attachment = await loadMedia(path, { ...mediaKindsFor(QWEN_OMNI_ALI), fps: 99, mediaResolution: "max" });
    // O attachment guarda o pedido, mas o transporte qwen-omni não manda media_resolution.
    expect(attachment).toMatchObject({ kind: "video", mime: "video/mp4", fps: 10, mediaResolution: "max" });
    const parts = buildOpenAIMessages(QWEN_OMNI_ALI, [
      { role: "user", content: "veja", media: [attachment] },
    ])[0]!.content as any[];
    expect(parts).toEqual([
      { type: "text", text: "veja" },
      { type: "video_url", video_url: { url: `data:;base64,${b64}` }, fps: 10 },
    ]);
    expect(Object.keys(parts[1])).not.toContain("media_resolution");
    expect(Object.keys(parts[1]!.video_url)).not.toContain("fps");

    // Sem fps/mediaResolution: só a URL data:;base64.
    const plain = await loadMedia(path, mediaKindsFor(QWEN_OMNI_ALI));
    const plainParts = buildOpenAIMessages(QWEN_OMNI_ALI, [
      { role: "user", content: "veja", media: [plain] },
    ])[0]!.content as unknown[];
    expect(plainParts[1]).toEqual({ type: "video_url", video_url: { url: `data:;base64,${b64}` } });
  });

  test("read_media aceita áudio e vídeo no Alibaba Omni e o pedido sai no formato qwen-omni", async () => {
    const audioPath = file("ali-voz.mp3", "audio-ali");
    const videoPath = file("ali-clipe.mp4", "video-ali");
    const audioB64 = Buffer.from("audio-ali").toString("base64");
    const videoB64 = Buffer.from("video-ali").toString("base64");

    const audio = await runBuiltin("read_media", { path: audioPath }, { config: QWEN_OMNI_ALI });
    expect(audio.isError).toBe(false);
    expect(audio.media?.[0]).toMatchObject({ kind: "audio", mime: "audio/mpeg" });

    const video = await runBuiltin("read_media", { path: videoPath, fps: 99, mediaResolution: "max" }, { config: QWEN_OMNI_ALI });
    expect(video.isError).toBe(false);
    expect(video.media?.[0]).toMatchObject({ kind: "video", mime: "video/mp4", fps: 10, mediaResolution: "max" });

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

describe("Qwen-Omni no SiliconFlow (transporte siliconflow-omni)", () => {
  test("áudio: audio_url com data URL e MIME (sem format)", async () => {
    const formats: [string, string][] = [
      ["mp3", "audio/mpeg"],
      ["wav", "audio/wav"],
      ["flac", "audio/flac"],
      ["m4a", "audio/mp4"],
      ["ogg", "audio/ogg"],
    ];
    for (const [ext, mime] of formats) {
      const content = `sf-audio-${ext}`;
      const path = file(`sf-voz.${ext}`, content);
      const attachment = await loadMedia(path, mediaKindsFor(QWEN_OMNI_SF));
      const parts = buildOpenAIMessages(QWEN_OMNI_SF, [
        { role: "user", content: "ouça", media: [attachment] },
      ])[0]!.content as unknown[];
      expect(parts).toEqual([
        { type: "text", text: "ouça" },
        { type: "audio_url", audio_url: { url: `data:${mime};base64,${Buffer.from(content).toString("base64")}` } },
      ]);
      expect(JSON.stringify(parts)).not.toContain("format");
    }
  });

  test("vídeo: video_url com data URL/MIME e fps DENTRO de video_url; media_resolution ignorado", async () => {
    const content = "sf-video";
    const b64 = Buffer.from(content).toString("base64");
    const path = file("sf-clipe.mp4", content);
    const attachment = await loadMedia(path, { ...mediaKindsFor(QWEN_OMNI_SF), fps: 0.05, mediaResolution: "max" });
    expect(attachment).toMatchObject({ kind: "video", mime: "video/mp4", fps: 0.1, mediaResolution: "max" });
    const parts = buildOpenAIMessages(QWEN_OMNI_SF, [
      { role: "user", content: "veja", media: [attachment] },
    ])[0]!.content as any[];
    expect(parts).toEqual([
      { type: "text", text: "veja" },
      { type: "video_url", video_url: { url: `data:video/mp4;base64,${b64}`, fps: 0.1 } },
    ]);
    expect(Object.keys(parts[1])).not.toContain("fps");
    expect(Object.keys(parts[1])).not.toContain("media_resolution");
    expect(Object.keys(parts[1]!.video_url)).not.toContain("media_resolution");

    // Sem fps/mediaResolution: URL com MIME e sem chaves extras.
    const plain = await loadMedia(path, mediaKindsFor(QWEN_OMNI_SF));
    const plainParts = buildOpenAIMessages(QWEN_OMNI_SF, [
      { role: "user", content: "veja", media: [plain] },
    ])[0]!.content as unknown[];
    expect(plainParts[1]).toEqual({ type: "video_url", video_url: { url: `data:video/mp4;base64,${b64}` } });
  });

  test("read_media aceita áudio e vídeo no SiliconFlow Omni e o pedido sai no formato siliconflow-omni", async () => {
    const audioPath = file("sf-voz.wav", "wav-bytes");
    const videoPath = file("sf-clipe.mp4", "mp4-bytes");
    const audioB64 = Buffer.from("wav-bytes").toString("base64");
    const videoB64 = Buffer.from("mp4-bytes").toString("base64");

    const audio = await runBuiltin("read_media", { path: audioPath }, { config: QWEN_OMNI_SF });
    expect(audio.isError).toBe(false);
    expect(audio.media?.[0]).toMatchObject({ kind: "audio", mime: "audio/wav" });

    const video = await runBuiltin("read_media", { path: videoPath, fps: 5, mediaResolution: "max" }, { config: QWEN_OMNI_SF });
    expect(video.isError).toBe(false);
    expect(video.media?.[0]).toMatchObject({ kind: "video", mime: "video/mp4", fps: 5, mediaResolution: "max" });

    const parts = buildOpenAIMessages(QWEN_OMNI_SF, [
      { role: "user", content: "ouça e veja", media: [...audio.media!, ...video.media!] },
    ])[0]!.content as unknown[];
    expect(parts).toEqual([
      { type: "text", text: "ouça e veja" },
      { type: "audio_url", audio_url: { url: `data:audio/wav;base64,${audioB64}` } },
      { type: "video_url", video_url: { url: `data:video/mp4;base64,${videoB64}`, fps: 5 } },
    ]);
  });
});

describe("vídeo em Qwen não-Omni no Alibaba Model Studio (transporte qwen-video)", () => {
  test("vídeo: video_url com data:;base64, fps no topo e media_resolution ignorado; imagem com MIME", async () => {
    const b64 = Buffer.from("video-qwen").toString("base64");
    const path = file("qwen-clipe.mp4", "video-qwen");
    const attachment = await loadMedia(path, { ...mediaKindsFor(QWEN), fps: 99, mediaResolution: "max" });
    expect(attachment).toMatchObject({ kind: "video", mime: "video/mp4", fps: 10, mediaResolution: "max" });

    const parts = buildOpenAIMessages(QWEN, [
      { role: "user", content: "veja", media: [imageAttachment(), attachment] },
    ])[0]!.content as any[];
    expect(parts).toEqual([
      { type: "text", text: "veja" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      { type: "video_url", video_url: { url: `data:;base64,${b64}` }, fps: 10 },
    ]);
    expect(Object.keys(parts[2])).not.toContain("media_resolution");
    expect(Object.keys(parts[2]!.video_url)).not.toContain("fps");

    // Sem fps/mediaResolution: só a URL data:;base64.
    const plain = await loadMedia(path, mediaKindsFor(QWEN));
    const plainParts = buildOpenAIMessages(QWEN, [
      { role: "user", content: "veja", media: [plain] },
    ])[0]!.content as unknown[];
    expect(plainParts[1]).toEqual({ type: "video_url", video_url: { url: `data:;base64,${b64}` } });
  });

  test("read_media aceita vídeo no Qwen4-Max e o pedido sai no formato qwen-video", async () => {
    const videoPath = file("qwen-read.mp4", "video-read");
    const b64 = Buffer.from("video-read").toString("base64");
    const video = await runBuiltin("read_media", { path: videoPath, fps: 99, mediaResolution: "max" }, { config: QWEN });
    expect(video.isError).toBe(false);
    expect(video.media?.[0]).toMatchObject({ kind: "video", mime: "video/mp4", fps: 10, mediaResolution: "max" });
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

describe("Qwen3-VL no SiliconFlow (transporte siliconflow-video)", () => {
  test("vídeo: video_url com data URL/MIME e fps dentro de video_url; media_resolution ignorado", async () => {
    const b64 = Buffer.from("vl-video").toString("base64");
    const path = file("vl-clipe.mp4", "vl-video");
    const attachment = await loadMedia(path, { ...mediaKindsFor(QWEN3VL_SF), fps: 0.05, mediaResolution: "max" });
    expect(attachment).toMatchObject({ kind: "video", mime: "video/mp4", fps: 0.1, mediaResolution: "max" });

    const parts = buildOpenAIMessages(QWEN3VL_SF, [
      { role: "user", content: "veja", media: [imageAttachment(), attachment] },
    ])[0]!.content as any[];
    expect(parts).toEqual([
      { type: "text", text: "veja" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      { type: "video_url", video_url: { url: `data:video/mp4;base64,${b64}`, fps: 0.1 } },
    ]);
    expect(Object.keys(parts[2])).not.toContain("fps");
    expect(Object.keys(parts[2])).not.toContain("media_resolution");
    expect(Object.keys(parts[2]!.video_url)).not.toContain("media_resolution");
  });

  test("read_media aceita vídeo no Qwen3-VL e recusa áudio com a mensagem de vídeo permitido", async () => {
    const videoPath = file("vl-read.mp4", "vl-read");
    const b64 = Buffer.from("vl-read").toString("base64");
    const video = await runBuiltin("read_media", { path: videoPath, fps: 5 }, { config: QWEN3VL_SF });
    expect(video.isError).toBe(false);
    expect(video.media?.[0]).toMatchObject({ kind: "video", mime: "video/mp4", fps: 5 });
    const parts = buildOpenAIMessages(QWEN3VL_SF, [
      { role: "user", content: "veja", media: video.media! },
    ])[0]!.content as unknown[];
    expect(parts).toEqual([
      { type: "text", text: "veja" },
      { type: "video_url", video_url: { url: `data:video/mp4;base64,${b64}`, fps: 5 } },
    ]);

    const audioPath = file("vl-voz.mp3", "vl-audio");
    await expect(loadMedia(audioPath, mediaKindsFor(QWEN3VL_SF))).rejects.toThrow(AUDIO_REFUSAL);
    await expect(loadMedia(audioPath, mediaKindsFor(QWEN3VL_SF))).rejects.toThrow("envie apenas imagens ou vídeo");
    const audio = await runBuiltin("read_media", { path: audioPath }, { config: QWEN3VL_SF });
    expect(audio.isError).toBe(true);
    expect(audio.result).toContain(AUDIO_REFUSAL);
  });
});

describe("Xiaomi MiMo hospedado no Alibaba Model Studio (transporte alibaba-mimo)", () => {
  test("áudio/vídeo usam o formato do gateway (input_audio com format; video_url sem fps/media_resolution)", () => {
    const messages: ChatMessage[] = [
      {
        role: "user",
        content: "ouça e veja",
        media: [imageAttachment(), audioAttachment(), videoAttachment({ fps: 2, mediaResolution: "max" })],
      },
    ];
    const parts = buildOpenAIMessages(MIMO_ALI, messages)[0]!.content as any[];
    expect(parts).toEqual([
      { type: "text", text: "ouça e veja" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      { type: "input_audio", input_audio: { data: "data:;base64,SUQz", format: "mp3" } },
      { type: "video_url", video_url: { url: "data:;base64,AAAA" } },
    ]);
    // fps, media_resolution e o data URL com MIME são do MiMo nativo, não do gateway Alibaba.
    expect(Object.keys(parts[3])).not.toContain("media_resolution");
    expect(Object.keys(parts[3])).not.toContain("fps");
    expect(JSON.stringify(parts[3])).not.toContain("data:video/mp4");
  });

  test("read_media aceita áudio e vídeo no MiMo do Alibaba e o limite é 7 MB (gateway)", async () => {
    const audioPath = file("ali-mimo-voz.wav", "mimo-audio");
    const videoPath = file("ali-mimo-clipe.mp4", "mimo-video");
    const audio = await runBuiltin("read_media", { path: audioPath }, { config: MIMO_ALI });
    expect(audio.isError).toBe(false);
    const video = await runBuiltin("read_media", { path: videoPath, fps: 2, mediaResolution: "max" }, { config: MIMO_ALI });
    expect(video.isError).toBe(false);

    const parts = buildOpenAIMessages(MIMO_ALI, [
      { role: "user", content: "ouça e veja", media: [...audio.media!, ...video.media!] },
    ])[0]!.content as unknown[];
    expect(parts).toEqual([
      { type: "text", text: "ouça e veja" },
      { type: "input_audio", input_audio: { data: "data:;base64,bWltby1hdWRpbw==", format: "wav" } },
      { type: "video_url", video_url: { url: "data:;base64,bWltby12aWRlbw==" } },
    ]);
    expect(maxMediaBytesFor(MIMO_ALI)).toBe(MAX_OMNI_MEDIA_BYTES);
  });
});

describe("userContent aceita MediaTransport e mantém o booleano compatível", () => {
  const message: ChatMessage = {
    role: "user",
    content: "nota",
    media: [audioAttachment(), videoAttachment({ fps: 2, mediaResolution: "max" })],
  };

  test("qwen-omni e siliconflow-omni seguem os formatos de cada gateway", () => {
    expect(userContent(message, "qwen-omni")).toEqual([
      { type: "text", text: "nota" },
      { type: "input_audio", input_audio: { data: "data:;base64,SUQz", format: "mp3" } },
      { type: "video_url", video_url: { url: "data:;base64,AAAA" }, fps: 2 },
    ]);
    expect(userContent(message, "siliconflow-omni")).toEqual([
      { type: "text", text: "nota" },
      { type: "audio_url", audio_url: { url: "data:audio/mpeg;base64,SUQz" } },
      { type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA", fps: 2 } },
    ]);
  });

  test("booleanos antigos: true = MiMo; false = somente texto com notas", () => {
    expect(userContent(message, true)).toEqual(userContent(message, "mimo"));
    expect(userContent(message, true)).toEqual([
      { type: "text", text: "nota" },
      { type: "input_audio", input_audio: { data: "data:audio/mpeg;base64,SUQz" } },
      { type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA" }, fps: 2, media_resolution: "max" },
    ]);
    const none = userContent(message, false);
    expect(typeof none).toBe("string");
    expect(none).toContain("nota");
    expect(none).toContain("não reenviada");
    expect(userContent(message, "none")).toBe(none);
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
      false
    );
    expect(typeof onlyAudio).toBe("string");
    expect(onlyAudio).toContain("ouça");
    expect(onlyAudio).toContain("não reenviada");
    expect(onlyAudio).not.toContain("input_audio");
  });

  test("mídia recusada pelo provedor vira nota própria, e arquivo já podado vira nota de reenvio", () => {
    const rejected: MediaAttachment = { kind: "audio", path: "/tmp/gravacao.mp3", mime: "audio/mpeg", rejected: true };
    const { data: _data, ...saved } = videoAttachment();
    const content = userContent({ role: "user", content: "nota", media: [rejected, saved] }, false) as string;
    expect(content).toContain(
      "O provedor recusou esta mídia e o modelo não recebeu o conteúdo dela: /tmp/gravacao.mp3"
    );
    expect(content).toContain("Mídia lida antes e não reenviada: /tmp/clipe.mp4");
  });

  test("um modelo MiMo num gateway não-Alibaba não recebe áudio/vídeo (o endpoint decide)", () => {
    const gateway: AppConfig = { baseURL: SF_HOST, apiKey: "k-sf", model: "mimo-v2.6-pro", reasoning: "high" };
    expect(mediaKindsFor(gateway)).toEqual({ allowAudio: false, allowVideo: false, allowDocument: false });
    const content = buildOpenAIMessages(gateway, [{ role: "user", content: "ouça", media: [audioAttachment()] }])[0]!
      .content;
    expect(typeof content).toBe("string");
    expect(content).toContain("não reenviada");
    expect(JSON.stringify(content)).not.toContain("input_audio");
  });

  test("Qwen-Omni em endpoint de terceiros usa o transporte qwen-omni; Qwen de texto no Alibaba só aceita vídeo", () => {
    const otherOmni: AppConfig = { baseURL: "https://exemplo.test/v1", apiKey: "k", model: "qwen3.5-omni", reasoning: "high" };
    expect(mediaTransportFor(otherOmni)).toBe("qwen-omni");
    expect(mediaKindsFor(otherOmni)).toEqual({ allowAudio: true, allowVideo: true, allowDocument: false });
    const parts = buildOpenAIMessages(otherOmni, [
      { role: "user", content: "ouça", media: [audioAttachment()] },
    ])[0]!.content as any[];
    expect(parts[1]).toEqual({ type: "input_audio", input_audio: { data: "data:;base64,SUQz", format: "mp3" } });

    expect(mediaKindsFor(QWEN)).toEqual({ allowAudio: false, allowVideo: true, allowDocument: false });
    expect(mediaKindsFor(SILICONFLOW_QWEN)).toEqual({ allowAudio: false, allowVideo: false, allowDocument: false });
    expect(mediaKindsFor({ baseURL: QWEN.baseURL, model: "qwen3-omni", reasoning: "high" })).toEqual({
      allowAudio: true,
      allowVideo: true,
      allowDocument: false,
    });
    expect(mediaKindsFor({ baseURL: QWEN.baseURL, model: "Qwen/Qwen3.8-Max", reasoning: "high" })).toEqual({
      allowAudio: false,
      allowVideo: true,
      allowDocument: false,
    });
  });
});

describe("limite de 7 MB por arquivo no Qwen-Omni", () => {
  test("loadMedia respeita maxBytes; o limite de 37 MB continua para MiMo", async () => {
    const over = file("sete-mb-mais-um.mp3", Buffer.alloc(MAX_OMNI_MEDIA_BYTES + 1));
    await expect(
      loadMedia(over, { ...mediaKindsFor(QWEN_OMNI_ALI), maxBytes: MAX_OMNI_MEDIA_BYTES })
    ).rejects.toThrow("o limite é 7000000");
    await expect(
      loadMedia(over, { ...mediaKindsFor(QWEN_OMNI_SF), maxBytes: MAX_OMNI_MEDIA_BYTES })
    ).rejects.toThrow("o limite é 7000000");
    const accepted = await loadMedia(over, { ...mediaKindsFor(MIMO), maxBytes: MAX_MEDIA_BYTES });
    expect(accepted).toMatchObject({ kind: "audio", mime: "audio/mpeg" });
    const exact = await loadMedia(file("sete-mb.mp3", Buffer.alloc(MAX_OMNI_MEDIA_BYTES)), {
      ...mediaKindsFor(QWEN_OMNI_ALI),
      maxBytes: MAX_OMNI_MEDIA_BYTES,
    });
    expect(exact).toMatchObject({ kind: "audio", mime: "audio/mpeg" });
  });

  test("read_media usa o limite do config: Qwen-Omni recusa >7 MB; MiMo aceita >7 MB", async () => {
    const over = file("limite-omni.mp3", Buffer.alloc(MAX_OMNI_MEDIA_BYTES + 1));
    for (const config of [QWEN_OMNI_ALI, QWEN_OMNI_SF]) {
      const res = await runBuiltin("read_media", { path: over }, { config });
      expect(res.isError).toBe(true);
      expect(res.media).toBeUndefined();
      expect(res.result).toContain("o arquivo tem 7000001 bytes; o limite é 7000000");
    }
    const mimo = await runBuiltin("read_media", { path: over }, { config: MIMO });
    expect(mimo.isError).toBe(false);
    expect(mimo.media?.[0]).toMatchObject({ kind: "audio", mime: "audio/mpeg" });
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
      const data = Buffer.alloc(MAX_OMNI_MEDIA_BYTES + 1).toString("base64");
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

  test("loadMedia recusa PDF com mensagem clara (inclusive com allowAudio/allowVideo do MiMo/Omni)", async () => {
    const path = pdfFile();
    for (const opts of [
      { allowAudio: false, allowVideo: false, allowDocument: false },
      { allowAudio: true, allowVideo: true, allowDocument: false },
      { allowAudio: false, allowVideo: false },
      mediaKindsFor(MIMO),
      mediaKindsFor(QWEN_OMNI_ALI),
      mediaKindsFor(QWEN_OMNI_SF),
    ]) {
      await expect(loadMedia(path, opts)).rejects.toThrow(PDF_REFUSAL);
    }
  });

  test("read_media recusa PDF nas quatro famílias, gateways e Qwen-Omni", async () => {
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
    // Nos modelos só-vídeo (Qwen de texto no Alibaba e Qwen3-VL no SiliconFlow), só o áudio é recusado.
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
    // SiliconFlow (siliconflow-omni).
    expect(buildOpenAIMessages(QWEN_OMNI_SF, chat)[0]!.content).toEqual([
      { type: "text", text: "ouça" },
      { type: "audio_url", audio_url: { url: "data:audio/mpeg;base64,TVAz" } },
    ]);
    // MiMo (data URL sem format).
    expect(buildOpenAIMessages(MIMO, chat)[0]!.content).toEqual([
      { type: "text", text: "ouça" },
      { type: "input_audio", input_audio: { data: "data:audio/mpeg;base64,TVAz" } },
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

  test("imagem do pedido de sampling continua image_url nas quatro famílias", () => {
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
