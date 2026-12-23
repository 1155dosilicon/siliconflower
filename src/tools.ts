import { readFile, writeFile, readdir, stat, rename, rm, access, readlink, realpath, cp, lstat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { resolve, isAbsolute, dirname, basename, join, parse, relative } from "node:path";
import { homedir } from "node:os";
import { ensureDir, isPathBlocked, realpathOrSelf, withEditLock, withFileLock } from "./fs-util.js";
import { elevationAdvice, PKEXEC_RUN_TIMEOUT_MS, pkexecExtension, pkexecFailureNote, pkexecStoppedNote, usesPkexec, usesTerminalElevation } from "./command-risk.js";
import { runShell, describeFailure } from "./shell.js";
import { search } from "./glob-util.js";
import { GREP_MAX_MATCHES, searchContent } from "./grep.js";
import { defaultTodos } from "./todo.js";
import { runSubagentTask, sendSubagentMessage, type SubagentRegistry } from "./services/subagent.js";
import { defaultBackgroundTasks, type BackgroundTasks } from "./services/background-tasks.js";
import { createArtifact, readArtifact, listArtifacts, deleteArtifact } from "./services/artifact.js";
import { webFetch, webSearch } from "./services/web.js";
import { ambiguousSpacingMessage, currentExcerpt, dominantEol, editIgnoringSpacing, eolOf, readUtf8, smartEditFile, withEol, unifiedDiff, FileStateStore, fingerprintFile, staleFileMessage } from "./services/smart-edit.js";
import {
  defaultDiagnosticsStore,
  diagnosticsFeedback,
  diagnosticsStoreFor,
  type DiagnosticsStore,
} from "./services/diagnostics.js";
import type { LspManager } from "./services/lsp.js";
import { generateRepoMap, findSymbolInRepo } from "./services/repomap.js";
import { saveMemory, recallMemories, forgetMemory } from "./services/memory.js";
import { BLIND_ADVICE, loadMedia, mediaKindsFor } from "./services/media.js";

import { enterWorktree, exitWorktree, listWorktrees } from "./services/worktree.js";
import { runHook, resolveHooks, ignoredRepoHooksFile, workspaceHooksFile, hookBlockReason } from "./core/hooks.js";
import { missingPathHint } from "./services/path-hint.js";
import { knownSecrets, redactKnownSecrets } from "./config.js";
import { MAX_TOOL_OUTPUT_CHARS, processToolOutput } from "./context.js";
import { tailLogs } from "./logger.js";
import { getShellLabel, isWindows } from "./platform.js";
import { resolveMcpToolName, toolNotFoundMessage, type McpManager } from "./mcp.js";
import { isElevationAllowed, isReadOnlyMcpTool } from "./tool-policy.js";
import type { AppConfig, McpTool, Mode, ReasoningLevel, TodoItem, ToolResult } from "./types.js";
import { log } from "./logger.js";

// Builtins that honor the abort signal and are raced against TOOL_TIMEOUT_MS.
const CANCELLABLE_BUILTINS = new Set(["execute_command", "web_fetch", "web_search"]);
// Subagents run their own multi-step LLM loop (each request already has its own connect
// timeout), so a fixed tool timeout would kill any task longer than a minute. They are
// still cancelled through the parent abort signal (the interface's cancel).

/**
 * processToolOutput for a tool that cuts its own output. llm.ts takes the known keys out of every
 * result, but by then a cut may have split one in half, and the saved file would hold it whole.
 */
async function boundOutput(output: string, ctx: ToolContext | undefined, maxChars = MAX_TOOL_OUTPUT_CHARS): Promise<string> {
  if (output.length <= maxChars) return output;
  return processToolOutput((await redactorOf(ctx))(output), maxChars);
}

/** Takes the known keys out of a text. Use it before any cut: half a key is no longer recognized. */
async function redactorOf(ctx: ToolContext | undefined): Promise<(text: string) => string> {
  const secrets = await knownSecrets(ctx?.config ?? ({} as AppConfig));
  return (text) => redactKnownSecrets(text, secrets);
}

/** Time to type the password; once accepted, PKEXEC_RUN_TIMEOUT_MS applies. */
const PKEXEC_TIMEOUT_MS = 120_000;
const MAX_HOOK_OUTPUT_CHARS = 8000;
const LIST_RESULT_PREVIEW_CHARS = 300;
const DEFAULT_TASK_WAIT_MS = 300_000;
const MAX_TASK_WAIT_MS = 600_000;

/** An id from a previous process (a conversation continued by another `run`) is the usual case. */
const taskNotFound = (id: string) =>
  `Tarefa em background '${id}' não encontrada. As tarefas não passam de uma execução do siliconflower para outra: ` +
  "se ela é de antes, já terminou ou foi encerrada. Não espere por ela; se ainda precisar do resultado, rode o comando de novo.";
// Tools whose "file not found" error gets the similar paths of the project.
const PATH_HINT_TOOLS = new Set(["read_file", "read_media", "list_directory", "edit_file", "apply_patch", "file_info"]);
// Tools whose result gets post-edit diagnostics appended.
const DIAGNOSTIC_TOOLS = new Set(["edit_file", "write_file", "apply_patch"]);

export interface ToolContext {
  config?: AppConfig;
  mode?: Mode;
  reasoning?: ReasoningLevel;
  mcp?: McpManager | null;
  signal?: AbortSignal;
  /** Interactive prompt provided by the interface; absent in subagents and tests. */
  askUser?: (question: string, options: string[] | undefined, signal?: AbortSignal) => Promise<string>;
  /** Working directory of the session/subagent (default: process.cwd()). */
  cwd?: string;
  /** Live output of a running tool (e.g. stdout/stderr of execute_command). */
  onToolOutput?: (text: string) => void;
  /** Session-scoped state: todos, background tasks and subagent sessions. */
  todos?: import("./todo.js").TodoStore;
  backgroundTasks?: BackgroundTasks;
  subagents?: SubagentRegistry;
  /** Id of the subagent making the call; absent in the main turn. */
  subagentId?: string;
  /** Fingerprints of files read/written by the model, for the stale-file check. */
  fileStates?: FileStateStore;
  /** Post-edit diagnostics already reported in this session (new errors per file). */
  diagnostics?: DiagnosticsStore;
  /** Native LSP client (lazy) for post-edit diagnostics. */
  lsp?: LspManager;
  /** Calls back when a message for the model is queued mid-turn, so a long wait can end. Returns the unsubscribe function. */
  onSteering?: (listener: () => void) => () => void;
  /** Nobody starts a new turn when a background task ends (`run`, `ask`): it dies with the answer. */
  tasksEndWithTurn?: boolean;
}

export interface BuiltinTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  destructive?: boolean;
  /** Safe to run at the same time as other read-only tool calls (llm.ts batches them). */
  concurrencySafe?: boolean;
  run: (args: Record<string, unknown>, ctx?: ToolContext) => Promise<ToolResult>;
}

/** Working directory of the tool call (session cwd, subagent cwd or process cwd). */
function cwdOf(ctx?: ToolContext): string {
  return ctx?.cwd ?? process.cwd();
}

/** Todos store of the call: the session's own, or the default one when there is no context. */
function todoStoreOf(ctx?: ToolContext) {
  return ctx?.todos ?? defaultTodos;
}

const defaultFileStates = new FileStateStore();

/** File-state store of the call: the session's own, or the process default (tests/direct calls). */
function fileStatesOf(ctx?: ToolContext): FileStateStore {
  return ctx?.fileStates ?? defaultFileStates;
}

/**
 * Diagnostics store of the call: the session's own (its subagents use the same one), the store
 * mapped to its file-state owner, or the bounded process default.
 */
function diagnosticsStoreOf(ctx?: ToolContext): DiagnosticsStore {
  if (ctx?.diagnostics) return ctx.diagnostics;
  if (ctx?.fileStates) return diagnosticsStoreFor(ctx.fileStates);
  return defaultDiagnosticsStore;
}

/** Result of a tool stopped by the turn's cancel: the turn is ending, nothing more to say. */
function cancelled(what: string): ToolResult {
  return { result: `${what} cancelada pelo usuário.`, isError: true };
}

/** Checks, reads and changes files with no other edit in between (see withEditLock). */
function editAlone(paths: string[], ctx: ToolContext | undefined, edit: () => Promise<ToolResult>): Promise<ToolResult> {
  return withEditLock(paths, async () => (ctx?.signal?.aborted ? cancelled("Edição") : edit()));
}

/** Tools that group several actions have optional fields in the schema: each action checks its own. */
function missingFields(args: Record<string, unknown>, fields: string[]): string {
  return fields.filter((field) => args[field] === undefined || args[field] === null || args[field] === "").join(", ");
}

function toAbs(p: string, cwd: string = process.cwd()): string {
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/** Where a write to `p` really lands, even when nothing is there yet: a link may point to nothing. */
async function writeTarget(p: string, hops = 0): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    const parent = dirname(p);
    if (parent === p || hops > 40) return p;
    const folder = await writeTarget(parent, hops + 1);
    const link = await readlink(p).catch(() => undefined);
    return link === undefined ? join(folder, basename(p)) : writeTarget(resolve(folder, link), hops + 1);
  }
}

async function isPathBlockedSafe(p: string): Promise<boolean> {
  return isPathBlocked(p) || isPathBlocked(await writeTarget(p));
}

function isDangerousDeleteTarget(path: string, cwd: string = process.cwd()): boolean {
  const target = resolve(path);
  const root = parse(target).root;
  if (target.toLowerCase() === root.toLowerCase()) return true;
  const protectedDirs = [resolve(homedir()), resolve(process.cwd()), resolve(cwd)];
  return protectedDirs.some((protectedDir) => {
    const rel = relative(target, protectedDir);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

/**
 * Moves a file or directory. `rename` fails with EXDEV between filesystems (e.g. /tmp and
 * /home on different disks); in that case copy recursively and then remove the source.
 */
async function movePath(src: string, dst: string): Promise<void> {
  try {
    await rename(src, dst);
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
  }
  const [srcInfo, dstInfo] = await Promise.all([lstat(src), lstat(dst).catch(() => null)]);
  let cleanDestinationOnError = !dstInfo;
  if (dstInfo) {
    if (srcInfo.isDirectory()) {
      if (!dstInfo.isDirectory()) {
        throw Object.assign(new Error(`destino não é um diretório: ${dst}`), { code: "ENOTDIR" });
      }
      const existing = await readdir(dst);
      if (existing.length > 0) {
        throw Object.assign(new Error(`destino não está vazio: ${dst}`), { code: "ENOTEMPTY" });
      }
      await rm(dst, { recursive: true, force: true });
      cleanDestinationOnError = true;
    } else if (dstInfo.isDirectory()) {
      throw Object.assign(new Error(`destino é um diretório: ${dst}`), { code: "EISDIR" });
    }
  }
  try {
    await cp(src, dst, { recursive: true, force: true, verbatimSymlinks: true, preserveTimestamps: true });
  } catch (e) {
    if (cleanDestinationOnError) await rm(dst, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  await rm(src, { recursive: true, force: true });
}

// Below the general cut of tool outputs (context.ts): a page of whole lines and where to go
// on is worth more to the model than the start and the end of 2000 lines with the middle gone.
const READ_FILE_MAX_CHARS = 28_000;
const READ_FILE_MAX_LINE_CHARS = 4_000;

export async function readLineRange(path: string, offset: number, limit: number, redact: (text: string) => string = (text) => text): Promise<string> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  const lines: string[] = [];
  let lineNumber = 0;
  let size = 0;
  let note = "";
  try {
    for await (const raw of reader) {
      lineNumber++;
      if (lineNumber < offset) continue;
      const line = raw.length > READ_FILE_MAX_LINE_CHARS ? redact(raw) : raw;
      const shown = line.length > READ_FILE_MAX_LINE_CHARS
        ? `${line.slice(0, READ_FILE_MAX_LINE_CHARS)}... [linha com ${line.length} caracteres, cortada]`
        : line;
      const entry = `${lineNumber}: ${shown}`;
      if (lines.length > 0 && size + entry.length > READ_FILE_MAX_CHARS) {
        note = `\n... [parou antes da linha ${lineNumber} por tamanho. Para continuar, chame read_file com offset=${lineNumber}]`;
        break;
      }
      lines.push(entry);
      size += entry.length + 1;
      if (lines.length >= limit) break;
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  return lines.join("\n") + note;
}

export const BUILTIN_TOOLS: BuiltinTool[] = [
  {
    name: "read_file",
    description:
      "Lê um arquivo de texto. Retorna as linhas no formato 'N: texto'; o número e os dois-pontos não fazem parte do arquivo. Devolve até cerca de 28 mil caracteres por chamada e diz em que linha continuar com offset.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Caminho do arquivo" },
        offset: { type: "number", description: "Linha inicial (base 1)" },
        limit: { type: "number", description: "Máximo de linhas (padrão: 2000; limite: 10000)" },
      },
      required: ["path"],
    },
    run: async (a, ctx) => {
      const path = toAbs(String(a.path), cwdOf(ctx));
      if (await isPathBlockedSafe(path)) return { result: `Acesso bloqueado: ${path}`, isError: true };
      try {
        const rawOffset = Number(a.offset);
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 1;
        const rawLimit = Number(a.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 10000) : 2000;
        const redact = await redactorOf(ctx);
        const formatted = await withFileLock([path], async () => {
          // Taken before reading: a change in the middle then counts as unseen, not as read.
          const state = await fingerprintFile(path);
          const text = await readLineRange(path, offset, limit, redact);
          await fileStatesOf(ctx).record(path, state);
          return text;
        });
        return { result: await boundOutput(formatted, ctx), isError: false };
      } catch (e) {
        return { result: `Erro ao ler ${path}: ${String(e)}`, isError: true };
      }
    },
  },
  {
    name: "read_media",
    description:
      "Envia um arquivo local de imagem, áudio ou vídeo para você ver ou ouvir, como um print de erro ou uma gravação. Imagem: JPEG, PNG, GIF, WebP, BMP. Áudio: MP3, WAV, FLAC, M4A, OGG. Vídeo: MP4, MOV, AVI, WMV. Até 7 MB por arquivo. Imagem funciona nos modelos com visão; vídeo, nos Qwen (Qwen4/Qwen3.5+, menos o qwen3.7-max) e no GLM-5.4; áudio, só no Qwen-Omni. PDF não é suportado. Para arquivos de texto, use read_file.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Caminho do arquivo" },
        fps: { type: "number", description: "Vídeo: quadros analisados por segundo, de 0.1 a 10 (padrão do provedor: 2)" },
      },
      required: ["path"],
    },
    run: async (a, ctx) => {
      const path = toAbs(String(a.path), cwdOf(ctx));
      if (await isPathBlockedSafe(path)) return { result: `Acesso bloqueado: ${path}`, isError: true };
      const mediaOptions: ReturnType<typeof mediaKindsFor> = ctx?.config
        ? mediaKindsFor(ctx.config)
        : { allowAudio: false, allowVideo: false, allowDocument: false };
      try {
        const attachment = await loadMedia(path, {
          ...mediaOptions,
          fps: a.fps,
        });
        await log("info", `read_media: ${path} (${attachment.mime})`);
        return { result: `Arquivo anexado para o modelo: ${path} (${attachment.mime}).`, isError: false, media: [attachment] };
      } catch (e) {
        const advice = mediaOptions.allowImage === false ? `. ${BLIND_ADVICE}` : "";
        return { result: `Erro ao ler ${path}: ${e instanceof Error ? e.message : String(e)}${advice}`, isError: true };
      }
    },
  },
  {
    name: "grep_content",
    description:
      `Busca recursiva por regex no conteúdo dos arquivos de um diretório (sem distinguir maiúsculas por padrão). Usa ripgrep (rg) quando instalado, respeitando .gitignore; sem rg, o fallback em JS também respeita .gitignore. Retorna arquivo, número da linha e a linha (até 300 caracteres); para em ${GREP_MAX_MATCHES} ocorrências e avisa. Ignora pastas ocultas e de dependências, binários e arquivos acima de 2 MB.`,
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Diretório base (padrão: diretório atual)" },
        pattern: { type: "string", description: "Padrão de busca (texto ou regex)" },
        include: { type: "string", description: "Filtro de arquivos por extensão/glob (ex: '*.ts' ou 'src/**/*.tsx')" },
        contextLines: { type: "number", description: "Linhas de contexto antes e depois de cada ocorrência (padrão: 0; máximo: 20)" },
        caseSensitive: { type: "boolean", description: "Diferenciar maiúsculas de minúsculas (padrão: false)" },
        filesOnly: { type: "boolean", description: "Devolver apenas os caminhos dos arquivos com ocorrência, sem o conteúdo das linhas (padrão: false)" },
      },
      required: ["pattern"],
    },
    run: async (a, ctx) => {
      const basePath = toAbs(String(a.path ?? "."), cwdOf(ctx));
      const pattern = String(a.pattern);
      const include = a.include ? String(a.include) : undefined;
      const contextLines = a.contextLines !== undefined ? Number(a.contextLines) : 0;
      const caseSensitive = Boolean(a.caseSensitive);
      const filesOnly = Boolean(a.filesOnly);

      if (await isPathBlockedSafe(basePath)) return { result: `Acesso bloqueado: ${basePath}`, isError: true };
      try {
        const matches = await searchContent({
          basePath,
          pattern,
          ...(include !== undefined ? { includePattern: include } : {}),
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
          contextLines: Number.isFinite(contextLines) ? contextLines : 0,
          caseSensitive,
          filesOnly,
          redact: await redactorOf(ctx),
        });
        if (ctx?.signal?.aborted) return cancelled("Busca");
        if (matches.length === 0) {
          return { result: "Nenhuma ocorrência encontrada.", isError: false };
        }
        let output: string;
        if (filesOnly) {
          output = matches.map((m) => m.file).join("\n");
        } else {
          output = matches
            .map((m) => {
              const lines: string[] = [];
              for (const line of m.before ?? []) lines.push(`${m.file}-${line.line}- ${line.content}`);
              lines.push(`${m.file}:${m.line}: ${m.content}`);
              for (const line of m.after ?? []) lines.push(`${m.file}-${line.line}- ${line.content}`);
              return lines.join("\n");
            })
            .join("\n");
        }
        const note = matches.length >= GREP_MAX_MATCHES
          ? `\n... (busca interrompida em ${GREP_MAX_MATCHES} ocorrências, pode haver mais; refine o padrão, o diretório ou o include)`
          : "";
        const processed = await boundOutput(output + note, ctx);
        return { result: processed, isError: false };
      } catch (e) {
        return { result: `Erro na busca por conteúdo: ${String(e)}`, isError: true };
      }
    },
  },
  {
    name: "write_file",
    description:
      "Cria ou sobrescreve um arquivo de texto. Cria diretórios pai se necessário. CUIDADO: sobrescreve arquivos existentes sem aviso (retorna diff quando sobrescreve). Quando há LSP/MCP ativo e surgem novos erros no arquivo, diagnósticos pós-edição são anexados automaticamente ao retorno.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string", description: "Conteúdo completo do arquivo" },
      },
      required: ["path", "content"],
    },
    run: async (a, ctx) => {
      // Otherwise a missing path becomes a file named "undefined" and missing content empties the file.
      if (typeof a.path !== "string" || !a.path || typeof a.content !== "string") {
        return { result: "Nada foi escrito: write_file exige path e content como texto.", isError: true };
      }
      const { content } = a;
      const path = toAbs(a.path, cwdOf(ctx));
      if (await isPathBlockedSafe(path)) return { result: `Acesso bloqueado: ${path}`, isError: true };
      return editAlone([path], ctx, async () => {
        const store = fileStatesOf(ctx);
        const stale = await store.check(path);
        if (stale.stale && stale.detail !== "arquivo removido") {
          return { result: staleFileMessage(path, stale.detail), isError: true };
        }
        try {
          await ensureDir(dirname(path));
          let previous: string | undefined;
          try {
            previous = await readFile(path, "utf8");
          } catch {
            previous = undefined;
          }
          await writeFile(path, content, "utf8");
          await store.remember(path, content).catch(() => {});
          const bytes = Buffer.byteLength(content, "utf8");
          await log("info", `write_file: ${path} (${bytes} bytes)`);
          // Overwrites carry a compact diff (new files are already the whole content in the call).
          const diff = previous !== undefined ? unifiedDiff(previous, content, path) : "";
          const label = previous !== undefined ? `sobrescrito, ${bytes} bytes` : `${bytes} bytes`;
          return { result: `Arquivo escrito: ${path} (${label})${diff ? `\n\nDiff:\n${diff}` : ""}`, isError: false };
        } catch (e) {
          return { result: `Erro ao escrever ${path}: ${String(e)}`, isError: true };
        }
      });
    },
  },
  {
    name: "edit_file",
    description:
      "Substitui a primeira ocorrência de oldText por newText; com replaceAll=true, todas. Sem correspondência exata, tenta ignorar diferenças de quebra de linha e de espaços, e dá erro se isso deixar o trecho ambíguo. Quando há LSP/MCP ativo e surgem novos erros no arquivo, diagnósticos pós-edição são anexados automaticamente ao retorno.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        oldText: { type: "string", description: "Texto a localizar, sem os números de linha de read_file" },
        newText: { type: "string", description: "Texto substituto" },
        replaceAll: { type: "boolean", default: false },
      },
      required: ["path", "oldText", "newText"],
    },
    run: async (a, ctx) => {
      const path = toAbs(String(a.path), cwdOf(ctx));
      if (await isPathBlockedSafe(path)) return { result: `Acesso bloqueado: ${path}`, isError: true };
      // Otherwise a misspelled field erases the stretch and looks like a success.
      const { newText } = a;
      if (typeof newText !== "string") {
        return { result: "Nada foi alterado: edit_file exige newText como texto (use \"\" para remover o trecho).", isError: true };
      }
      return editAlone([path], ctx, async () => {
        const res = await smartEditFile({
          path,
          oldText: String(a.oldText ?? ""),
          newText,
          replaceAll: Boolean(a.replaceAll),
          fileStates: fileStatesOf(ctx),
          redact: await redactorOf(ctx),
        });
        let result = res.result;
        if (!res.isError && res.diff) result = `${result}\n\nDiff:\n${res.diff}`;
        return { result, isError: res.isError };
      });
    },
  },
  {
    name: "apply_patch",
    description:
      "Aplica vários blocos oldText/newText a um arquivo, em ordem. Cada bloco troca a primeira ocorrência exata; sem ela, ignora diferenças de quebra de linha e de espaços, e dá erro se isso deixar o trecho ambíguo. Se um bloco falhar, nada é gravado. Não aceita formato diff. Quando há LSP/MCP ativo e surgem novos erros no arquivo, diagnósticos pós-edição são anexados automaticamente ao retorno.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        changes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              oldText: { type: "string" },
              newText: { type: "string" },
            },
            required: ["oldText", "newText"],
          },
        },
      },
      required: ["path", "changes"],
    },
    run: async (a, ctx) => {
      const path = toAbs(String(a.path), cwdOf(ctx));
      if (await isPathBlockedSafe(path)) return { result: `Acesso bloqueado: ${path}`, isError: true };
      const changes = (a.changes as { oldText: string; newText: string }[]) ?? [];
      if (!Array.isArray(changes) || changes.length === 0) {
        return { result: "Nenhuma alteração fornecida.", isError: true };
      }
      const incomplete = changes.findIndex((change) => typeof change?.newText !== "string");
      if (incomplete !== -1) {
        return { result: `Erro no bloco ${incomplete + 1}: newText é obrigatório e deve ser texto (use "" para remover o trecho). Nada foi gravado.`, isError: true };
      }

      return editAlone([path], ctx, async () => {
        const store = fileStatesOf(ctx);
        try {
          const stale = await store.check(path);
          if (stale.stale && stale.detail !== "arquivo removido") {
            return { result: staleFileMessage(path, stale.detail), isError: true };
          }
          const original = await readUtf8(path);
          let content = original;
          const useCRLF = content.includes("\r\n");
          // Match against the file's own line-ending style.
          const toFileEol = (s: string) => (useCRLF ? s.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n") : s);
          const spaced: number[] = [];
          for (let i = 0; i < changes.length; i++) {
            const { oldText, newText } = changes[i];
            const rawOld = String(oldText ?? "");
            const oldTextStr = content.includes(rawOld) ? rawOld : toFileEol(rawOld);
            if (!oldTextStr) {
              return { result: `Erro no bloco ${i + 1}: oldText não pode ser vazio`, isError: true };
            }
            if (!content.includes(oldTextStr)) {
              // Only when the file never had it as written: otherwise an earlier block changed that
              // stretch, and the same words elsewhere are another place.
              const flexible = original.includes(oldTextStr) ? { lines: [] } : editIgnoringSpacing(content, rawOld, newText);
              if (flexible.content !== undefined) {
                content = flexible.content;
                spaced.push(i + 1);
                continue;
              }
              if (flexible.lines.length > 1) {
                return { result: `Erro no bloco ${i + 1}: ${ambiguousSpacingMessage(path, flexible.lines)}. Nada foi gravado.`, isError: true };
              }
              // Nothing was written: the excerpt is of the file on disk, not of the blocks applied so far.
              const hint = original.includes(oldTextStr)
                ? "\nO trecho existe no arquivo, mas um bloco anterior desta chamada já o mudou. Junte os dois blocos ou ajuste o oldText. Nada foi gravado."
                : currentExcerpt((await redactorOf(ctx))(original), rawOld);
              return { result: `Erro no bloco ${i + 1}: oldText não encontrado em ${path}${hint}`, isError: true };
            }
            const idx = content.indexOf(oldTextStr);
            const newTextStr = withEol(newText, eolOf(oldTextStr, dominantEol(content)));
            content = content.slice(0, idx) + newTextStr + content.slice(idx + oldTextStr.length);
          }
          await writeFile(path, content, "utf8");
          await store.remember(path, content).catch(() => {});
          await log("info", `apply_patch: ${path} (${changes.length} alterações)`);
          const diff = unifiedDiff(original, content, path);
          const base = `Patch aplicado com sucesso em ${path} (${changes.length} alterações).${
            spaced.length ? ` No oldText ${spaced.length > 1 ? "dos blocos" : "do bloco"} ${spaced.join(", ")}, o espaçamento estava diferente do arquivo: confira a indentação no diff.` : ""
          }`;
          return { result: diff ? `${base}\n\nDiff:\n${diff}` : base, isError: false };
        } catch (e) {
          return { result: `Erro ao aplicar patch em ${path}: ${String(e)}`, isError: true };
        }
      });
    },
  },
  {
    name: "todowrite",
    description:
      "Cria e atualiza a lista de tarefas da sessão atual. Use para planejar e acompanhar o progresso de tarefas complexas de múltiplos passos.",
    inputSchema: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "Descrição da tarefa" },
              status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
              priority: { type: "string", enum: ["high", "medium", "low"] },
            },
            required: ["content", "status", "priority"],
          },
        },
      },
      required: ["todos"],
    },
    run: async (a, ctx) => {
      const rawTodos = (a.todos as { content: string; status: any; priority: any }[]) ?? [];
      const formatted: TodoItem[] = rawTodos.map((t, i) => {
        let status: TodoItem["status"] = "pending";
        const st = String(t.status ?? "").toLowerCase();
        if (["completed", "done", "finished"].includes(st)) status = "completed";
        else if (["in_progress", "in-progress", "doing"].includes(st)) status = "in_progress";
        else if (["cancelled", "canceled"].includes(st)) status = "cancelled";
        else if (st === "pending" || st === "todo") status = "pending";

        let priority: TodoItem["priority"] = "medium";
        const pr = String(t.priority ?? "").toLowerCase();
        if (["high", "medium", "low"].includes(pr)) priority = pr as TodoItem["priority"];

        return {
          id: `todo_${i + 1}`,
          content: String(t.content ?? ""),
          status,
          priority,
        };
      });
      todoStoreOf(ctx).set(formatted);
      return { result: `Lista de To-Dos atualizada (${formatted.length} itens).`, isError: false };
    },
  },
  {
    name: "run_task",
    description:
      "Lança um subagente autônomo para pesquisa, implementação ou verificação. Ele não vê esta conversa, mas herda os servidores MCP conectados (papéis research e plan acessam apenas ferramentas MCP somente leitura). Use o campo `agent` para delegar a um agente customizado (~/.siliconflower/agents/<nome>.md ou .siliconflower/agents/<nome>.md), que aplica o próprio prompt, modelo, permissões e filtro de MCP; os agentes disponíveis aparecem na seção \"Agentes customizados\" do prompt de sistema. Sem runInBackground, o agente espera o fim, e chamadas da mesma resposta rodam uma após a outra. Para trabalho em paralelo, use runInBackground e acompanhe pelo ID com manage_background_task.",
    inputSchema: {
      type: "object",
      properties: {
        description: { type: "string", description: "Resumo curto (3-5 palavras) da tarefa" },
        prompt: { type: "string", description: "Instruções completas, com todo o contexto necessário" },
        role: {
          type: "string",
          enum: ["general", "research", "verification", "plan", "coder", "custom"],
          description: "research e plan são somente leitura; verification relata sem corrigir; coder implementa; custom usa customPrompt. Padrão: general. Mutuamente exclusivo com agent",
        },
        agent: {
          type: "string",
          description: "Nome de um agente customizado (veja a seção Agentes customizados do prompt). Aplica o prompt, o modelo, o raciocínio, as permissões e o filtro de MCP do agente. Mutuamente exclusivo com role",
        },
        customPrompt: { type: "string", description: "Instrução de persona personalizada quando role='custom'" },
        runInBackground: { type: "boolean", description: "Executar em background sem bloquear o agente principal" },
        cwd: { type: "string", description: "Diretório de trabalho do subagente (ex.: o caminho de um worktree criado com enter_worktree). Padrão: o diretório da sessão" },
      },
      required: ["description", "prompt"],
    },
    run: async (a, ctx) => {
      if (!ctx?.config) {
        return { result: "Configuração indisponível para executar subagente.", isError: true };
      }
      const desc = String(a.description);
      const prompt = String(a.prompt);
      const agent = a.agent !== undefined ? String(a.agent).trim() : undefined;
      if (agent && a.role) return { result: "Informe role ou agent, não os dois: o agente customizado já define o papel.", isError: true };
      // With an agent the role comes from the agent's definition (the two are mutually exclusive).
      const role = agent !== undefined ? undefined : (a.role as any) || "general";
      const customPrompt = a.customPrompt ? String(a.customPrompt) : undefined;
      const runInBackground = Boolean(a.runInBackground);
      const baseCwd = cwdOf(ctx);
      const subCwd = a.cwd ? toAbs(String(a.cwd), baseCwd) : baseCwd;
      if (a.cwd && (await isPathBlockedSafe(subCwd))) {
        return { result: `Acesso bloqueado: ${subCwd}`, isError: true };
      }
      try {
        const result = await runSubagentTask({
          config: ctx.config,
          description: desc,
          prompt,
          role,
          customPrompt,
          ...(agent !== undefined ? { agent } : {}),
          runInBackground,
          mcp: ctx.mcp,
          reasoning: ctx.reasoning,
          signal: ctx.signal,
          cwd: subCwd,
          backgroundTasks: ctx.backgroundTasks,
          subagents: ctx.subagents,
          ...(ctx.lsp ? { lsp: ctx.lsp } : {}),
          // Not fileStates: what the subagent read or wrote, this agent has not seen.
          diagnostics: diagnosticsStoreOf(ctx),
        });
        return { result, isError: false };
      } catch (e) {
        return { result: `Erro no subagente: ${e instanceof Error ? e.message : String(e)}`, isError: true };
      }
    },
  },
  {
    name: "send_subagent_message",
    description: "Envia uma instrução de acompanhamento a uma sessão ativa de subagente criada anteriormente.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "ID da sessão do subagente (ex: sub_12345)" },
        message: { type: "string", description: "Nova mensagem ou instrução para o subagente" },
      },
      required: ["sessionId", "message"],
    },
    run: async (a, ctx) => {
      if (!ctx?.config) return { result: "Configuração indisponível.", isError: true };
      const sessionId = String(a.sessionId);
      const message = String(a.message);
      const res = await sendSubagentMessage(sessionId, message, ctx.config, ctx.signal, {
        mcp: ctx.mcp,
        reasoning: ctx.reasoning,
        // Not cwd: the subagent stays where it was started (its worktree), not in this session's folder.
        backgroundTasks: ctx.backgroundTasks,
        subagents: ctx.subagents,
        ...(ctx.lsp ? { lsp: ctx.lsp } : {}),
        diagnostics: diagnosticsStoreOf(ctx),
      });
      return { result: res.result, isError: res.isError };
    },
  },
  {
    name: "manage_background_task",
    description: "Gerencia tarefas rodando em background (subagentes ou comandos). Permite listar, verificar status e detalhes, esperar o término ou encerrar um processo. Para esperar, use 'wait' em vez de sleep com consultas repetidas: ele volta assim que a tarefa termina, já com o resultado. O status de uma tarefa ainda em execução traz em partialOutput o progresso/saída acumulada até o momento (os últimos 16 mil caracteres).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "status", "wait", "kill"],
          description: "Ação a realizar: 'list' (todas as tarefas), 'status' (detalhes por ID), 'wait' (espera terminar e devolve os detalhes) ou 'kill' (encerrar por ID)",
        },
        taskId: { type: "string", description: "ID da tarefa em background (necessário para 'status', 'wait' e 'kill')" },
        timeout: { type: "number", description: "Só para 'wait': espera máxima em ms (padrão: 300000; máximo: 600000). Se acabar antes da tarefa, ela continua rodando" },
      },
      required: ["action"],
    },
    run: async (a, ctx) => {
      const action = String(a.action);
      const taskId = a.taskId ? String(a.taskId) : undefined;
      const tasks = ctx?.backgroundTasks ?? defaultBackgroundTasks;

      if (action === "list") {
        const list = tasks.list();
        if (list.length === 0) return { result: "Nenhuma tarefa em background registrada.", isError: false };
        // Only the start of each output: one task with megabytes would hide all the others.
        const summary = list.map((task) => ({
          ...task,
          ...(task.result && task.result.length > LIST_RESULT_PREVIEW_CHARS
            ? { result: `${task.result.slice(0, LIST_RESULT_PREVIEW_CHARS)}... [saída completa com action='status']` }
            : {}),
        }));
        return { result: JSON.stringify(summary, null, 2), isError: false };
      }

      if (action === "status" || action === "wait") {
        if (!taskId) return { result: `Parâmetro 'taskId' obrigatório para ação '${action}'.`, isError: true };
        if (action === "wait" && taskId === ctx?.subagentId) {
          return { result: `'${taskId}' é a sua própria tarefa: ela só termina quando você der a resposta final.`, isError: true };
        }
        const rawTimeout = Number(a.timeout);
        const timeout = Number.isFinite(rawTimeout) && rawTimeout > 0
          ? Math.min(Math.max(1_000, rawTimeout), MAX_TASK_WAIT_MS)
          : DEFAULT_TASK_WAIT_MS;
        const task = action === "wait"
          ? await tasks.wait(taskId, timeout, ctx?.signal, ctx?.onSteering)
          : tasks.get(taskId);
        if (!task) return { result: taskNotFound(taskId), isError: true };
        if (action === "wait" && ctx?.signal?.aborted) return cancelled("Espera da tarefa em background");
        // While it runs, `result` is what the command has printed so far (its newest part).
        // The elapsed time makes each check differ: waiting on a silent build is not a loop.
        const shown = task.status === "running"
          ? {
              ...task,
              runningForSeconds: Math.max(0, Math.round((Date.now() - Date.parse(task.startedAt)) / 1000)),
              ...(task.result !== undefined ? { result: undefined, partialOutput: task.result } : {}),
            }
          : task;
        return { result: JSON.stringify(shown, null, 2), isError: false };
      }

      if (action === "kill") {
        if (!taskId) return { result: "Parâmetro 'taskId' obrigatório para ação 'kill'.", isError: true };
        const res = tasks.kill(taskId);
        return { result: res.message, isError: !res.success };
      }

      return { result: `Ação '${action}' desconhecida.`, isError: true };
    },
  },
  {
    name: "repo_map",
    description:
      "Gera um mapa estrutural do repositório exibindo arquivos relevantes e suas assinaturas de funções, classes e tipos.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        focusPath: { type: "string", description: "Subdiretório para focar a geração do mapa" },
        maxFiles: { type: "number", description: "Limite máximo de arquivos no mapa (padrão: 50)" },
      },
    },
    run: async (a, ctx) => {
      const focusPath = a.focusPath ? String(a.focusPath) : undefined;
      const maxFiles = a.maxFiles ? Number(a.maxFiles) : 50;
      const res = await generateRepoMap(cwdOf(ctx), { focusPath, maxFiles, signal: ctx?.signal });
      if (ctx?.signal?.aborted) return cancelled("Geração do mapa");
      return { result: res.mapText, isError: false };
    },
  },
  {
    name: "find_symbol",
    description: "Busca um símbolo (função, classe, interface ou variável) através de todo o código do repositório.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        symbolName: { type: "string", description: "Nome do símbolo a buscar" },
      },
      required: ["symbolName"],
    },
    run: async (a, ctx) => {
      const name = typeof a.symbolName === "string" ? a.symbolName.trim() : "";
      // An empty name matches every symbol of the repository.
      if (!name) return { result: "find_symbol exige symbolName com pelo menos um caractere.", isError: true };
      const matches = await findSymbolInRepo(name, cwdOf(ctx), ctx?.signal);
      if (ctx?.signal?.aborted) return cancelled("Busca de símbolo");
      if (matches.length === 0) {
        return { result: `Nenhum símbolo encontrado para '${name}'.`, isError: false };
      }
      return { result: JSON.stringify(matches, null, 2), isError: false };
    },
  },
  {
    name: "memory",
    description:
      "Gerencia memórias persistentes (regras de projeto, preferências do usuário, instruções) entre sessões. action='save' salva: só nome e descrição entram no prompt, então escreva uma descrição clara de uma linha; escopo 'project' só funciona dentro de um projeto ativo (pasta com SILICONFLOWER.md ou AGENTS.md) e 'global' vale em qualquer pasta. action='recall' lê o conteúdo completo: use o nome do índice do prompt como query, ou deixe vazio para todas. action='forget' remove uma memória antiga ou desatualizada.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["save", "recall", "forget"], description: "Operação a executar" },
        name: { type: "string", description: "Identificador curto da memória (save, forget)" },
        type: {
          type: "string",
          enum: ["user", "feedback", "project", "reference"],
          description: "Tipo de memória (save)",
        },
        description: { type: "string", description: "Descrição em uma linha do objetivo da memória (save)" },
        content: { type: "string", description: "Conteúdo detalhado da regra ou aprendizado (save)" },
        query: { type: "string", description: "Nome da memória ou termo de busca (recall)" },
        scope: {
          type: "string",
          enum: ["project", "global", "all"],
          default: "project",
          description: "'project' (este repositório) ou 'global' (todos os projetos). 'all' só em forget, quando explicitamente necessário",
        },
      },
      required: ["action"],
    },
    run: async (a, ctx) => {
      const cwd = cwdOf(ctx);
      if (a.action === "save") {
        const missing = missingFields(a, ["name", "type", "description", "content"]);
        if (missing) return { result: `memory save exige: ${missing}`, isError: true };
        try {
          const res = await saveMemory({
            name: String(a.name),
            type: a.type as any,
            description: String(a.description),
            content: String(a.content),
            scope: a.scope === "global" ? "global" : "project",
          }, cwd);
          return { result: res.message, isError: false };
        } catch (e) {
          return { result: `Erro ao salvar memória: ${e instanceof Error ? e.message : String(e)}`, isError: true };
        }
      }
      if (a.action === "recall") {
        const query = a.query ? String(a.query) : undefined;
        const mems = await recallMemories(query, cwd);
        if (mems.length === 0) return { result: "Nenhuma memória encontrada.", isError: false };
        return { result: JSON.stringify(mems, null, 2), isError: false };
      }
      if (a.action === "forget") {
        const missing = missingFields(a, ["name"]);
        if (missing) return { result: `memory forget exige: ${missing}`, isError: true };
        const scope = a.scope === "global" || a.scope === "all" ? a.scope : "project";
        const res = await forgetMemory(String(a.name), cwd, scope);
        return { result: res.message, isError: res.isError };
      }
      return { result: "action inválida. Use: save, recall ou forget.", isError: true };
    },
  },
  {
    name: "enter_worktree",
    description:
      "Cria um Git Worktree isolado em <repo>/.worktrees/<branch> numa branch nova. NÃO muda o diretório de trabalho: passe o caminho retornado (ou caminhos dentro dele) nas ferramentas de arquivo e no 'cwd' de execute_command.",
    inputSchema: {
      type: "object",
      properties: {
        branchName: { type: "string", description: "Nome da nova branch de trabalho isolado" },
      },
      required: ["branchName"],
    },
    run: async (a, ctx) => {
      const res = await enterWorktree(String(a.branchName), cwdOf(ctx));
      return { result: res.result, isError: res.isError };
    },
  },
  {
    name: "exit_worktree",
    description: "Remove um Git Worktree e, opcionalmente, a branch criada para ele. Recusa, mesmo com force, se uma tarefa em background trabalha nele ou se há outro worktree dentro.",
    inputSchema: {
      type: "object",
      properties: {
        worktreePath: { type: "string", description: "Caminho do worktree a remover" },
        force: { type: "boolean", description: "Forçar remoção mesmo se houver alterações não salvas" },
        deleteBranch: {
          type: "boolean",
          default: false,
          description: "Também apagar a branch do worktree (git branch -d; -D quando force=true)",
        },
      },
      required: ["worktreePath"],
    },
    run: async (a, ctx) => {
      const res = await exitWorktree(String(a.worktreePath), Boolean(a.force), cwdOf(ctx), Boolean(a.deleteBranch), () =>
        (ctx?.backgroundTasks ?? defaultBackgroundTasks).list().filter((task) => task.status === "running")
      );
      return { result: res.result, isError: res.isError };
    },
  },
  {
    name: "list_worktrees",
    description: "Lista todos os Git Worktrees ativos no repositório.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {},
    },
    run: async (_a, ctx) => {
      const trees = await listWorktrees(cwdOf(ctx));
      if (trees.length === 0) {
        return { result: "Nenhum worktree ativo encontrado.", isError: false };
      }
      return { result: JSON.stringify(trees, null, 2), isError: false };
    },
  },
  {
    name: "ask_question",
    description:
      "Faz uma pergunta direta ao usuário e aguarda a resposta digitada (ou o número de uma das opções) antes de continuar. Use para esclarecer dúvidas ou decisões durante a execução.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Pergunta para o usuário" },
        options: {
          type: "array",
          items: { type: "string" },
          description: "Opções de escolha sugeridas (opcional)",
        },
      },
      required: ["question"],
    },
    run: async (a, ctx) => {
      const q = String(a.question);
      const opts = Array.isArray(a.options) ? a.options.map(String) : undefined;
      if (ctx?.askUser) {
        try {
          const answer = await ctx.askUser(q, opts, ctx.signal);
          return { result: `Resposta do usuário: ${answer}`, isError: false };
        } catch (e) {
          return { result: `Pergunta não respondida: ${e instanceof Error ? e.message : String(e)}`, isError: true };
        }
      }
      // No interactive UI (e.g. inside a subagent): the caller must relay the question.
      const optsStr = opts && opts.length ? ` [Opções: ${opts.join(" | ")}]` : "";
      return {
        result: `[SEM INTERFACE INTERATIVA] Não foi possível perguntar ao usuário agora. Inclua esta pergunta na sua resposta final: ${q}${optsStr}`,
        isError: false,
      };
    },
  },
  {
    name: "read_logs",
    description:
      "Lê as últimas linhas do log do agente. Permite filtrar por nível de log ('error', 'warn', 'info', 'tool') ou termo de busca para diagnosticar problemas rapidamente.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        lines: { type: "number", description: "Número de linhas a retornar (padrão: 50, máx: 200)" },
        level: { type: "string", description: "Filtro de nível: error | warn | info | tool | ok" },
        search: { type: "string", description: "Termo de busca/filtro nos logs" },
      },
    },
    run: async (a) => {
      const rawLines = Number(a.lines);
      const lines = Number.isFinite(rawLines) && rawLines > 0 ? Math.min(Math.floor(rawLines), 200) : 50;
      const level = a.level ? String(a.level) : undefined;
      const search = a.search ? String(a.search) : undefined;

      const logs = await tailLogs({ lines, level, search });
      return { result: logs, isError: false };
    },
  },
  {
    name: "list_directory",
    description: "Lista arquivos e pastas de um diretório.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Diretório (padrão: cwd)" } },
      required: [],
    },
    run: async (a, ctx) => {
      const path = toAbs(String(a.path ?? "."), cwdOf(ctx));
      if (await isPathBlockedSafe(path)) return { result: `Acesso bloqueado: ${path}`, isError: true };
      try {
        const entries = await readdir(path, { withFileTypes: true });
        const lines = entries.map((e) => `${e.isDirectory() ? "[DIR] " : "[FILE] "}${e.name}`).sort();
        return { result: lines.length ? lines.join("\n") : "(diretório vazio)", isError: false };
      } catch (e) {
        return { result: `Erro ao listar ${path}: ${String(e)}`, isError: true };
      }
    },
  },
  {
    name: "create_directory",
    description: "Cria um diretório (e subdiretórios) se não existir.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    run: async (a, ctx) => {
      const path = toAbs(String(a.path), cwdOf(ctx));
      if (await isPathBlockedSafe(path)) return { result: `Acesso bloqueado: ${path}`, isError: true };
      try {
        await ensureDir(path);
        return { result: `Diretório criado/confirmado: ${path}`, isError: false };
      } catch (e) {
        return { result: `Erro ao criar diretório ${path}: ${String(e)}`, isError: true };
      }
    },
  },
  {
    name: "move_path",
    description: "Move ou renomeia um arquivo/diretório.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" }, destination: { type: "string" } },
      required: ["source", "destination"],
    },
    run: async (a, ctx) => {
      const cwd = cwdOf(ctx);
      const src = toAbs(String(a.source), cwd);
      const dst = toAbs(String(a.destination), cwd);
      if (await isPathBlockedSafe(src) || await isPathBlockedSafe(dst)) return { result: `Acesso bloqueado`, isError: true };
      try {
        return await editAlone([src, dst], ctx, async () => {
          await ensureDir(dirname(dst));
          const from = await realpathOrSelf(src);
          await movePath(src, dst);
          fileStatesOf(ctx).moved(from, await realpathOrSelf(dst));
          await log("info", `move_path: ${src} -> ${dst}`);
          return { result: `Movido: ${src} -> ${dst}`, isError: false };
        });
      } catch (e) {
        return { result: `Erro ao mover: ${String(e)}`, isError: true };
      }
    },
  },
  {
    name: "file_info",
    description: "Retorna metadados de um arquivo/diretório (tamanho, datas, tipo).",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    run: async (a, ctx) => {
      const path = toAbs(String(a.path), cwdOf(ctx));
      if (await isPathBlockedSafe(path)) return { result: `Acesso bloqueado: ${path}`, isError: true };
      try {
        const s = await stat(path);
        return {
          result: JSON.stringify(
            {
              path,
              type: s.isDirectory() ? "directory" : "file",
              size: s.size,
              created: s.birthtime.toISOString(),
              modified: s.mtime.toISOString(),
            },
            null,
            2
          ),
          isError: false,
        };
      } catch (e) {
        return { result: `Erro: ${String(e)}`, isError: true };
      }
    },
  },
  {
    name: "search_files",
    description: "Busca arquivos por padrão glob (ex: '**/*.ts', '**/*.{ts,tsx}'). Retorna caminhos absolutos.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Diretório base da busca" },
        pattern: { type: "string", description: "Padrão glob, ex: **/*.md" },
        includeHidden: { type: "boolean", default: false, description: "Incluir arquivos e diretórios ocultos (começados com .)" },
      },
      required: ["path", "pattern"],
    },
    run: async (a, ctx) => {
      const path = toAbs(String(a.path), cwdOf(ctx));
      const includeHidden = Boolean(a.includeHidden);
      if (await isPathBlockedSafe(path)) return { result: `Acesso bloqueado: ${path}`, isError: true };
      try {
        const matches = await search(path, String(a.pattern), includeHidden, ctx?.signal);
        if (ctx?.signal?.aborted) return cancelled("Busca");
        if (!matches.length) return { result: "(nenhum arquivo encontrado)", isError: false };
        const shown = matches.slice(0, 200).join("\n");
        const note = matches.length > 200
          ? `\n... (mostrando 200 de ${matches.length}${matches.length >= 1000 ? "+" : ""} resultados; refine o padrão)`
          : "";
        return { result: shown + note, isError: false };
      } catch (e) {
        return { result: `Erro na busca: ${String(e)}`, isError: true };
      }
    },
  },
  {
    name: "delete_path",
    description:
      "DESTRUTIVO: exclui um arquivo ou diretório. Use recursive=true para diretórios não vazios. Requer confirm=true para qualquer exclusão. Confirme a necessidade antes de usar.",
    destructive: true,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        recursive: { type: "boolean", default: false, description: "Necessário para diretórios não vazios" },
        confirm: { type: "boolean", default: false, description: "Obrigatório para confirmar exclusão" },
      },
      required: ["path"],
    },
    run: async (a, ctx) => {
      const cwd = cwdOf(ctx);
      const path = toAbs(String(a.path), cwd);
      if (await isPathBlockedSafe(path)) return { result: `Acesso bloqueado: ${path}`, isError: true };
      if (isDangerousDeleteTarget(path, cwd)) {
        return { result: `Exclusão bloqueada para caminho crítico: ${path}`, isError: true };
      }
      const recursive = Boolean(a.recursive);
      const confirm = Boolean(a.confirm);
      if (!confirm) {
        return {
          result: "Operação destrutiva requer confirmação. Rechame com confirm=true após confirmar com o usuário.",
          isError: true,
        };
      }
      try {
        await access(path);
      } catch {
        return { result: `Caminho não existe: ${path}`, isError: true };
      }
      try {
        return await editAlone([path], ctx, async () => {
          await log("warn", `delete_path: ${path} (recursive=${recursive})`);
          await rm(path, { recursive, force: false });
          return { result: `Excluído: ${path}`, isError: false };
        });
      } catch (e) {
        return { result: `Erro ao excluir ${path}: ${String(e)}`, isError: true };
      }
    },
  },
  {
    name: "web_fetch",
    description:
      "Busca o conteúdo de uma página web via HTTP/HTTPS e o converte automaticamente em Markdown limpo e legível. Não requer servidores MCP externos.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL da página web a buscar (ex: https://exemplo.com)" },
        maxChars: { type: "number", description: "Limite máximo de caracteres no retorno (padrão: 15000)" },
        timeoutMs: { type: "number", description: "Tempo limite em milissegundos (padrão: 15000ms)" },
      },
      required: ["url"],
    },
    run: async (a, ctx) => {
      const url = String(a.url);
      const maxChars = a.maxChars ? Number(a.maxChars) : 15000;
      const timeoutMs = a.timeoutMs ? Number(a.timeoutMs) : 15000;
      const res = await webFetch(url, { maxChars, timeoutMs, signal: ctx?.signal });
      const processed = await boundOutput(res.content, ctx);
      return { result: processed, isError: res.isError };
    },
  },
  {
    name: "web_search",
    description: "Pesquisa na web por um termo ou dúvida e retorna uma lista de resultados com títulos, URLs e trechos (snippets).",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Termo de busca na web" },
        maxResults: { type: "number", description: "Número máximo de resultados (padrão: 8)" },
      },
      required: ["query"],
    },
    run: async (a, ctx) => {
      const query = String(a.query);
      const maxResults = a.maxResults ? Number(a.maxResults) : 8;
      const res = await webSearch(query, maxResults, ctx?.signal);
      if (res.isError) {
        return {
          result: `Erro ao realizar busca web para '${query}': ${res.error || "falha no motor de busca"}`,
          isError: true,
        };
      }
      if (res.results.length === 0) {
        return { result: `Nenhum resultado encontrado na web para '${query}'.`, isError: false };
      }
      return { result: JSON.stringify(res.results, null, 2), isError: false };
    },
  },
  {
    name: "artifact",
    description:
      "Gerencia artefatos estruturados persistentes (relatório, diagrama Mermaid, documento HTML, especificação de arquitetura ou código), salvos no diretório isolado do Siliconflower (~/.siliconflower/workspaces/<workspace-id>/artifacts/ ou ~/.siliconflower/artifacts/). action='create' cria ou atualiza; 'read' lê pelo id; 'list' lista os do repositório atual e do escopo global; 'delete' remove pelo id.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "read", "list", "delete"], description: "Operação a executar" },
        id: { type: "string", description: "Identificador único do artefato, ex: plano_arquitetura (create, read, delete)" },
        title: { type: "string", description: "Título legível do artefato (create)" },
        type: {
          type: "string",
          enum: ["markdown", "code", "mermaid", "html", "json"],
          description: "Tipo de artefato (create)",
        },
        content: { type: "string", description: "Conteúdo completo do artefato (create)" },
        summary: { type: "string", description: "Resumo explicativo do objetivo do artefato (create)" },
        scope: {
          type: "string",
          enum: ["project", "global", "all"],
          default: "project",
          description: "'project' (repositório atual) ou 'global' (pasta do usuário). 'all' só em delete, quando explicitamente necessário",
        },
      },
      required: ["action"],
    },
    run: async (a, ctx) => {
      const cwd = cwdOf(ctx);
      if (a.action === "create") {
        const missing = missingFields(a, ["id", "title", "type", "content", "summary"]);
        if (missing) return { result: `artifact create exige: ${missing}`, isError: true };
        try {
          const res = await createArtifact({
            id: String(a.id),
            title: String(a.title),
            type: a.type as any,
            content: String(a.content),
            summary: String(a.summary ?? ""),
            scope: a.scope === "global" ? "global" : "project",
            cwd,
          });
          return { result: res.message, isError: false };
        } catch (e) {
          return { result: `Erro ao criar artefato: ${String(e)}`, isError: true };
        }
      }
      if (a.action === "read") {
        const missing = missingFields(a, ["id"]);
        if (missing) return { result: `artifact read exige: ${missing}`, isError: true };
        const res = await readArtifact(String(a.id), cwd);
        if (!res) return { result: `Artefato '${a.id}' não encontrado.`, isError: true };
        return { result: await boundOutput(res.content, ctx), isError: false };
      }
      if (a.action === "list") {
        const list = await listArtifacts(cwd);
        if (list.length === 0) return { result: "Nenhum artefato encontrado.", isError: false };
        return { result: JSON.stringify(list, null, 2), isError: false };
      }
      if (a.action === "delete") {
        const missing = missingFields(a, ["id"]);
        if (missing) return { result: `artifact delete exige: ${missing}`, isError: true };
        const scope = a.scope === "global" || a.scope === "all" ? a.scope : "project";
        const res = await deleteArtifact(String(a.id), cwd, scope);
        return { result: res.message, isError: !res.success };
      }
      return { result: "action inválida. Use: create, read, list ou delete.", isError: true };
    },
  },
  {
    name: "show_hooks",
    description: "Exibe a configuração atual de hooks ativados no workspace ou no ambiente global.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {},
    },
    run: async (_, ctx) => {
      const cwd = cwdOf(ctx);
      const cfg = await resolveHooks(ctx?.config?.hooks, cwd);
      const ignored = await ignoredRepoHooksFile(cwd);
      const note = ignored
        ? `\n\nAviso: ${ignored} fica dentro do repositório e não roda (um projeto clonado poderia executar comandos assim). Para usar esses hooks, mova o arquivo para ${workspaceHooksFile(cwd)}.`
        : "";
      if (!cfg || Object.keys(cfg).length === 0) {
        return { result: `Nenhum hook configurado em ~/.siliconflower/workspaces/<workspace-id>/hooks.json ou ~/.siliconflower/hooks.json.${note}`, isError: false };
      }
      return { result: JSON.stringify(cfg, null, 2) + note, isError: false };
    },
  },
  {
    name: "mcp_list_resources",
    description:
      "Lista os recursos MCP (resources) dos servidores conectados, como `anvil://skills/*`. Somente leitura. Use mcp_read_resource para ler um deles.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Servidor MCP específico (opcional; padrão: todos)" },
      },
    },
    run: async (a, ctx) => {
      if (!ctx?.mcp) return { result: "Nenhum servidor MCP conectado.", isError: true };
      const server = typeof a.server === "string" && a.server.trim() ? a.server.trim() : undefined;
      const resources = ctx.mcp.allResources(server);
      if (!resources.length) {
        return {
          result: server
            ? `Nenhum recurso MCP disponível no servidor "${server}".`
            : "Nenhum recurso MCP disponível nos servidores conectados.",
          isError: false,
        };
      }
      const lines = resources.map((r) => {
        const mime = r.mimeType ? ` (${r.mimeType})` : "";
        const name = r.name ? ` — ${r.name}` : "";
        const desc = r.description ? `: ${r.description}` : "";
        return `- ${r.uri} [${r.server}]${name}${mime}${desc}`;
      });
      return { result: lines.join("\n"), isError: false };
    },
  },
  {
    name: "mcp_read_resource",
    description:
      "Lê um recurso MCP pelo URI (ex.: `anvil://skills/rust`) e retorna o texto ou anexa imagens. Informe `server` quando o URI existir em mais de um servidor.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string", description: "URI do recurso MCP" },
        server: { type: "string", description: "Servidor MCP dono do recurso (opcional se o URI for único)" },
      },
      required: ["uri"],
    },
    run: async (a, ctx) => {
      if (!ctx?.mcp) return { result: "Nenhum servidor MCP conectado.", isError: true };
      const uri = String(a.uri ?? "").trim();
      if (!uri) return { result: "Informe o uri do recurso MCP.", isError: true };
      try {
        const server = typeof a.server === "string" && a.server.trim() ? a.server.trim() : undefined;
        return await ctx.mcp.readResource({ ...(server ? { server } : {}), uri, signal: ctx.signal });
      } catch (e) {
        return { result: `Erro ao ler o recurso MCP ${uri}: ${e instanceof Error ? e.message : String(e)}`, isError: true };
      }
    },
  },
  {
    name: "mcp_describe_tool",
    description:
      "Mostra a descrição e o schema completo de uma ferramenta MCP adiada (carregamento sob demanda). Chame antes de usar uma ferramenta que aparece só no índice compacto do prompt; para ativá-la, use mcp_activate_tool.",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Nome da ferramenta MCP (original ou qualificado)" },
        server: { type: "string", description: "Restringe a busca a este servidor MCP (opcional)" },
      },
      required: ["name"],
    },
    run: async (a, ctx) => {
      if (!ctx?.mcp) return { result: "Nenhum servidor MCP conectado.", isError: true };
      const name = String(a.name ?? "").trim();
      if (!name) return { result: "Informe o name da ferramenta MCP.", isError: true };
      const server = typeof a.server === "string" && a.server.trim() ? a.server.trim() : undefined;
      const all = ctx.mcp.allTools();
      const scoped = server ? all.filter((t) => t.server === server) : all;
      const tool = resolveMcpToolName(name, scoped);
      if (!tool) return { result: toolNotFoundMessage(name, scoped.map((t) => t.name)), isError: true };
      const annotations = tool.annotations ? `Annotations: ${JSON.stringify(tool.annotations)}\n` : "";
      const description = tool.description ? `Descrição: ${tool.description}\n` : "";
      return {
        result: `Ferramenta MCP: ${tool.name} (original: ${tool.originalName ?? tool.name}) — servidor: ${tool.server}\n${description}${annotations}Schema (JSON):\n${JSON.stringify(tool.inputSchema, null, 2)}`,
        isError: false,
      };
    },
  },
  {
    name: "mcp_activate_tool",
    description:
      "Ativa uma ferramenta MCP adiada (ou todas de um servidor) para que o schema completo dela seja enviado no próximo passo. Informe `name` (ferramenta) ou `server` (todas as ferramentas do servidor).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Nome da ferramenta MCP (original ou qualificado)" },
        server: { type: "string", description: "Servidor MCP: ativa todas as ferramentas dele" },
      },
    },
    run: async (a, ctx) => {
      if (!ctx?.mcp) return { result: "Nenhum servidor MCP conectado.", isError: true };
      const name = typeof a.name === "string" ? a.name.trim() : "";
      const server = typeof a.server === "string" ? a.server.trim() : "";
      if (!name && !server) return { result: "Informe name (ferramenta) ou server.", isError: true };
      const mcp = ctx.mcp;
      // The schemas stay known while a server is down: say so, instead of promising it works.
      const downNote = (owner: string) => {
        const error = mcp.serverError(owner);
        return error ? ` Atenção: o servidor "${owner}" está sem conexão (${error}); a próxima chamada tenta reconectar.` : "";
      };
      try {
        if (server && !name) {
          const tools = ctx.mcp.activateServer(server);
          const available = ctx.mode === "plano" ? tools.filter((t) => isReadOnlyMcpTool(t)) : tools;
          return {
            result: `Servidor MCP "${server}" ativado: ${available.length} ferramenta(s) com schema completo no próximo passo${ctx.mode === "plano" ? " (somente leitura no modo plano)" : ""}.${downNote(server)}`,
            isError: false,
          };
        }
        const scoped = server ? ctx.mcp.allTools().filter((t) => t.server === server) : ctx.mcp.allTools();
        const tool = resolveMcpToolName(name, scoped);
        if (!tool) return { result: toolNotFoundMessage(name, scoped.map((t) => t.name)), isError: true };
        if (ctx.mode === "plano" && !isReadOnlyMcpTool(tool)) {
          return { result: `[MODO PLANO ATIVO] A ferramenta "${tool.name}" não é somente leitura; ela continua bloqueada neste modo.`, isError: true };
        }
        ctx.mcp.activateTool(tool.name);
        return {
          result: `Ferramenta MCP "${tool.name}" ativada; o schema completo dela segue no próximo passo.${downNote(tool.server)}`,
          isError: false,
        };
      } catch (e) {
        return { result: `Erro ao ativar ferramenta MCP: ${e instanceof Error ? e.message : String(e)}`, isError: true };
      }
    },
  },
  {
    name: "execute_command",
    description: isWindows()
      ? `Executa um comando no ${getShellLabel()}, sem perfil e sem interação (não existem &&, ||, ?: nem ??; use ';' ou if ($?) { ... }). Retorna o código de saída, stdout e stderr. Use runInBackground=true para o que pode passar de 2 minutos. Roda com as permissões do usuário: se for preciso administrador, mostre o comando para ele mesmo rodar.`
      : `Executa um comando em ${getShellLabel()}, com -c, sem carregar .bashrc/.zshrc/.profile e sem interação. Retorna o código de saída, stdout e stderr. Use runInBackground=true para o que pode passar de 2 minutos. sudo não funciona: para administrador, use pkexec, que pede a senha ao usuário em uma janela (2 min para digitá-la; depois, até 30 min para terminar).`,
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Comando de shell a ser executado",
        },
        cwd: { type: "string", description: "Diretório de execução (padrão: diretório atual)" },
        timeout: { type: "number", description: "Tempo limite em ms. Padrão: 30000; máximo: 120000. Em background, padrão: 300000; máximo: 3600000" },
        runInBackground: { type: "boolean", description: "Não aguarda o término; acompanhe com manage_background_task" },
      },
      required: ["command"],
    },
    run: async (a, ctx) => {
      const cmd = String(a.command ?? "").trim();
      if (!cmd) return { result: "Nenhum comando fornecido.", isError: true };
      // An allow rule that names sudo is how a user with passwordless sudo opts back in, only
      // for the commands the rule covers.
      const sudoAllowed = () => process.getuid?.() === 0 || isElevationAllowed(ctx?.config?.permissions?.allow, cmd);
      if (usesTerminalElevation(cmd) && !sudoAllowed()) return { result: elevationAdvice(), isError: true };
      const baseCwd = cwdOf(ctx);
      const workDir = a.cwd ? toAbs(String(a.cwd), baseCwd) : baseCwd;
      if (await isPathBlockedSafe(workDir)) return { result: `Acesso bloqueado: ${workDir}`, isError: true };

      // config.json first, then hooks.json (workspace -> global; never one inside the
      // repository, see core/hooks.ts).
      const hooks = await resolveHooks(ctx?.config?.hooks, baseCwd);
      if (hooks) {
        const hook = await runHook("onCommand", hooks, { command: cmd, cwd: workDir }, ctx?.signal);
        const blocked = hookBlockReason(hook);
        if (blocked) return { result: `[BLOQUEADO PELO HOOK onCommand] ${blocked}`, isError: true };
      }
      const redact = await redactorOf(ctx);
      // Cancelled while the hook ran: a background command would otherwise still start.
      if (ctx?.signal?.aborted) return cancelled("Execução do comando");

      if (a.runInBackground) {
        const tasks = ctx?.backgroundTasks ?? defaultBackgroundTasks;
        const taskId = tasks.startCommand(cmd, workDir, a.timeout ? Number(a.timeout) : 300000, ctx?.subagentId, redact);
        const begun = tasks.get(taskId);
        // It did not even start: no notice comes later.
        if (begun?.status === "failed") return { result: begun.result ?? "Erro ao iniciar processo", isError: true };
        return {
          result: `Comando iniciado em background! [Task ID: ${taskId}]\nComando: ${cmd}\nUse 'manage_background_task' com action='status' e taskId='${taskId}' para verificar resultados, ou action='wait' para esperar o término.${
            ctx?.tasksEndWithTurn ? "\nNesta execução, a tarefa é encerrada quando você der a resposta final: se precisa do resultado, espere antes de responder." : ""
          }`,
          isError: false,
        };
      }

      const rawTimeout = Number(a.timeout);
      const timeout = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, 120000) : 30000;
      await log("info", `execute_command: ${cmd} (cwd=${workDir})`);
      const res = await runShell(cmd, {
        cwd: workDir,
        timeout,
        extend: pkexecExtension(cmd),
        signal: ctx?.signal,
        ...(ctx?.onToolOutput ? { onOutput: (_stream, chunk) => ctx.onToolOutput!(chunk) } : {}),
      });
      const outStr = res.stdout.trim();
      const errStr = res.stderr.trim();
      const failure = describeFailure(res, res.timeoutMs ?? timeout);
      if (!failure) {
        let output = "Código de saída: 0";
        if (outStr) output += `\n${outStr}`;
        if (errStr) output += `\n--- STDERR ---\n${errStr}`;
        if (!outStr && !errStr) output += "\n(comando executado com sucesso sem saída de texto)";
        return { result: await boundOutput(output, ctx), isError: false };
      }
      let errMsg = `Erro ao executar comando (${failure})`;
      if (outStr) errMsg += `\n--- STDOUT ---\n${outStr}`;
      if (errStr) errMsg += `\n--- STDERR ---\n${errStr}`;
      const note = pkexecStoppedNote(cmd, res) ?? pkexecFailureNote(cmd, res.exitCode);
      if (note) errMsg += `\n${note}`;
      return { result: await boundOutput(errMsg, ctx), isError: true };
    },
  },
];

export function builtinToolsAsMcp(): McpTool[] {
  return BUILTIN_TOOLS.map((t) => ({
    server: "builtin",
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    ...(t.concurrencySafe ? { concurrencySafe: true } : {}),
  }));
}

export function isBuiltin(name: string): boolean {
  return BUILTIN_TOOLS.some((t) => t.name === name);
}

export async function runBuiltin(
  name: string,
  args: Record<string, unknown>,
  ctx?: ToolContext
): Promise<ToolResult> {
  const tool = BUILTIN_TOOLS.find((t) => t.name === name);
  if (!tool) return { result: `ferramenta nativa desconhecida: ${name}`, isError: true };

  // Typing the password takes longer than the default limit of a command.
  if (name === "execute_command" && !args.runInBackground && usesPkexec(String(args.command ?? ""))) {
    args = { ...args, timeout: PKEXEC_TIMEOUT_MS };
  }

  const cwd = cwdOf(ctx);
  const filePath = typeof args.path === "string"
    ? toAbs(args.path, cwd)
    : typeof args.destination === "string"
      ? toAbs(args.destination, cwd)
      : undefined;
  const hookCtx = { toolName: name, toolArgs: args, cwd, filePath };
  // Tool hooks are off in the "plano" mode. Without a config (tests, internal calls) there are none.
  const hooks = ctx?.config && ctx.mode !== "plano" ? await resolveHooks(ctx.config.hooks, cwd) : undefined;
  // Hooks get the turn's signal: cancelling stops a hook that is still running.
  const turnSignal = ctx?.signal;

  // Pre-tool hook
  if (hooks) {
    const preHook = await runHook("preTool", hooks, hookCtx, turnSignal);
    const blocked = hookBlockReason(preHook);
    if (blocked) return { result: `[BLOQUEADO PELO HOOK preTool] ${blocked}`, isError: true };
    // Cancelled during the hook: the tool must not run after it (a write would still happen).
    if (turnSignal?.aborted) return cancelled(`Execução de ${name}`);
  }

  // web_fetch names its limit timeoutMs: without it here, the fixed minute cut a longer one short.
  const rawTimeout = Number(args?.timeout ?? args?.timeoutMs);
  const toolTimeoutArg = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout + 5000, 125000) : 60000;
  const waitsForRoot = name === "execute_command" && !args.runInBackground && usesPkexec(String(args.command ?? ""));
  const TOOL_TIMEOUT_MS = waitsForRoot ? PKEXEC_RUN_TIMEOUT_MS + 5000 : Math.max(60000, toolTimeoutArg);
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (ctx?.signal?.aborted) controller.abort();
  ctx?.signal?.addEventListener("abort", onParentAbort, { once: true });
  let timedOut = false;
  const cancellable = CANCELLABLE_BUILTINS.has(name);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<ToolResult>((resolve) => {
    if (!cancellable) return;
    timer = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
        resolve({ result: `Tempo limite excedido na execução da ferramenta: ${name}`, isError: true });
      },
      TOOL_TIMEOUT_MS
    );
  });
  try {
    const toolPromise = tool.run(args, { ...ctx, signal: controller.signal });
    let res = cancellable ? await Promise.race([toolPromise, timeoutPromise]) : await toolPromise;

    if (res.isError && filePath && PATH_HINT_TOOLS.has(name) && !turnSignal?.aborted) {
      const hint = await missingPathHint(filePath, cwd, { directory: name === "list_directory", signal: turnSignal });
      if (hint) res = { ...res, result: `${res.result}\n${hint}` };
    }

    // On-edit and Post-tool hooks
    if (!timedOut && hooks) {
      if (!res.isError && ["edit_file", "write_file", "apply_patch", "move_path", "delete_path"].includes(name)) {
        // A formatter rewrites the file: an edit in the middle of it would be lost.
        const hook = await withFileLock(filePath ? [filePath] : [], () => runHook("onEdit", hooks, hookCtx, turnSignal));
        // The edit itself worked, so isError stays false; the model reads what the check found.
        if (hook.error || hook.output) {
          const title = hook.error ? `Hook onEdit falhou (${hook.error})` : "Hook onEdit";
          const output = hook.output ? await boundOutput(hook.output, ctx, MAX_HOOK_OUTPUT_CHARS) : "";
          res = { ...res, result: `${res.result}\n\n--- ${title} ---\n${output}`.trimEnd() };
        }
      }
      await runHook("postTool", hooks, hookCtx, turnSignal);
    }

    // Post-edit diagnostics: new errors from the connected MCP lsp_diagnostics or the native
    // LSP client, appended to the edit answer so the model can fix them right away.
    if (!timedOut && !res.isError && DIAGNOSTIC_TOOLS.has(name) && filePath) {
      const feedback = await diagnosticsFeedback(filePath, {
        mcp: ctx?.mcp,
        lsp: ctx?.lsp,
        signal: turnSignal,
        store: diagnosticsStoreOf(ctx),
      });
      if (feedback) res = { ...res, result: `${res.result}\n\n${feedback}` };
    }

    return res;
  } finally {
    if (timer) clearTimeout(timer);
    ctx?.signal?.removeEventListener("abort", onParentAbort);
  }
}
