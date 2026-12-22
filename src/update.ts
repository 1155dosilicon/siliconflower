import { createHash } from "node:crypto";
import { access, chmod, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ensureDir, getGlobalDataDir } from "./fs-util.js";
import { log } from "./logger.js";
import { isWindows } from "./platform.js";
import { APP_VERSION, compareVersions } from "./version.js";

export const RELEASES_API_URL = "https://api.github.com/repos/1155dosilicon/siliconflower/releases/latest";
export const BINARY_ASSET = isWindows() ? "siliconflower-windows-x64.exe" : "siliconflower-linux-x64";
export const CHECKSUM_ASSET = "SHA256SUMS";
/** The passive check asks GitHub at most once a day. */
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;

const CHECK_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const USER_AGENT = `siliconflower/${APP_VERSION}`;
const SEMVER = /^\d+\.\d+\.\d+$/;

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface ReleaseAsset {
  name: string;
  url: string;
}

export interface ReleaseInfo {
  version: string;
  tag: string;
  assets: ReleaseAsset[];
}

export interface UpdateCache {
  latest: string;
  checkedAt: string;
}

export interface UpdateCheckOptions {
  fetchImpl?: typeof fetch;
  apiUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface UpgradeOptions extends UpdateCheckOptions {
  /** Only report whether a newer version exists; never downloads or swaps anything. */
  check?: boolean;
  /** Skip the confirmation prompt. */
  yes?: boolean;
  /** True when there is a terminal to ask for confirmation. Without it and without `yes`, only prints the plan. */
  interactive?: boolean;
  /** Confirmation used when `interactive` is true and `yes` is false (tests and the CLI). */
  confirm?: (current: string, latest: string) => Promise<boolean>;
  /** Executable being replaced (default: the running one). */
  execPath?: string;
  /** Current version (default: APP_VERSION). */
  currentVersion?: string;
  downloadTimeoutMs?: number;
}

export interface UpgradeResult {
  ok: boolean;
  exitCode: number;
  messages: string[];
  updateAvailable?: boolean;
  dryRun?: boolean;
  updated?: boolean;
  latest?: string;
}

/** `SILICONFLOWER_NO_UPDATE_CHECK=1` turns off the passive check and the doctor's update check. */
export function isUpdateCheckDisabled(): boolean {
  const value = process.env.SILICONFLOWER_NO_UPDATE_CHECK?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

/**
 * The upgrade is only allowed over HTTPS (and loopback HTTP for tests): a release URL pointing
 * somewhere else is refused before any download.
 */
function allowedUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`URL inválida: ${raw}`);
  }
  if (url.protocol === "https:") return url;
  const host = url.hostname.toLowerCase();
  if (url.protocol === "http:" && (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]")) return url;
  throw new Error(`URL recusada (só HTTPS): ${raw}`);
}

function timeoutSignal(timeoutMs: number, extra?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!extra) return timeout;
  const AnySignal = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  return AnySignal ? AnySignal([timeout, extra]) : timeout;
}

function failureText(e: unknown, what: string): string {
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return `${what} não respondeu a tempo`;
  return `${what}: ${reason(e)}`;
}

/** Fetches the latest published release from the GitHub API (or a test server). */
export async function fetchLatestRelease(opts: UpdateCheckOptions = {}): Promise<ReleaseInfo> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = allowedUrl(opts.apiUrl ?? RELEASES_API_URL);
  const timeoutMs = opts.timeoutMs ?? CHECK_TIMEOUT_MS;
  let res: Response;
  try {
    res = await fetchImpl(url.toString(), {
      headers: { Accept: "application/vnd.github+json", "User-Agent": USER_AGENT },
      signal: timeoutSignal(timeoutMs, opts.signal),
    });
  } catch (e) {
    throw new Error(failureText(e, "a API do GitHub"));
  }
  if (!res.ok) throw new Error(`a API do GitHub respondeu ${res.status}`);
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new Error("a resposta da API do GitHub não é JSON");
  }
  const body = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const tag = typeof body.tag_name === "string" ? body.tag_name.trim() : "";
  const version = tag.replace(/^v/i, "");
  if (!SEMVER.test(version)) throw new Error(`tag de release inválida: "${tag || "(vazia)"}"`);
  const rawAssets = Array.isArray(body.assets) ? body.assets : [];
  const assets: ReleaseAsset[] = [];
  for (const entry of rawAssets) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.name === "string" && typeof item.browser_download_url === "string") {
      assets.push({ name: item.name, url: item.browser_download_url });
    }
  }
  return { version, tag, assets };
}

/** Parses `sha256sum` output (`<hex>  <arquivo>` or `<hex> *<arquivo>`) into name → hex. */
export function parseChecksums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const name = match[2]!.trim().replace(/^\.\//, "");
    if (name) out.set(name, match[1]!.toLowerCase());
  }
  return out;
}

async function download(url: string, fetchImpl: typeof fetch, timeoutMs: number, signal?: AbortSignal): Promise<Buffer> {
  const safe = allowedUrl(url);
  let res: Response;
  try {
    res = await fetchImpl(safe.toString(), {
      headers: { "User-Agent": USER_AGENT },
      redirect: "follow",
      signal: timeoutSignal(timeoutMs, signal),
    });
  } catch (e) {
    throw new Error(failureText(e, `o download de ${safe.pathname}`));
  }
  if (!res.ok) throw new Error(`o download de ${safe.pathname} respondeu ${res.status}`);
  try {
    return Buffer.from(await res.arrayBuffer());
  } catch (e) {
    throw new Error(failureText(e, `o download de ${safe.pathname}`));
  }
}

/** `~/.siliconflower/update-check.json` (under SILICONFLOWER_DATA_DIR when set). */
export function updateCacheFile(): string {
  return join(getGlobalDataDir(), "update-check.json");
}

export async function readUpdateCache(): Promise<UpdateCache | undefined> {
  let raw: string;
  try {
    raw = await readFile(updateCacheFile(), "utf8");
  } catch {
    return undefined;
  }
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    const latest = typeof data.latest === "string" ? data.latest.trim().replace(/^v/i, "") : "";
    const checkedAt = typeof data.checkedAt === "string" ? data.checkedAt : "";
    if (!SEMVER.test(latest) || !Number.isFinite(Date.parse(checkedAt))) return undefined;
    return { latest, checkedAt };
  } catch {
    return undefined;
  }
}

export async function saveUpdateCache(latest: string, now: number = Date.now()): Promise<void> {
  try {
    await ensureDir(getGlobalDataDir());
    const body: UpdateCache = { latest, checkedAt: new Date(now).toISOString() };
    await writeFile(updateCacheFile(), `${JSON.stringify(body, null, 2)}\n`, "utf8");
  } catch (e) {
    await log("warn", `Não consegui gravar o cache de atualização: ${reason(e)}`);
  }
}

/**
 * Latest known version: the cache when it is less than 24 hours old, otherwise a request to the
 * GitHub API (which also refreshes the cache).
 */
export async function latestKnownVersion(opts: UpdateCheckOptions & { now?: number } = {}): Promise<{ latest: string; source: "cache" | "network" }> {
  const now = opts.now ?? Date.now();
  const cache = await readUpdateCache();
  if (cache && now - Date.parse(cache.checkedAt) < UPDATE_CHECK_TTL_MS) {
    return { latest: cache.latest, source: "cache" };
  }
  const release = await fetchLatestRelease(opts);
  await saveUpdateCache(release.version, now);
  return { latest: release.version, source: "network" };
}

/** The discreet line shown in the CLI when a newer version exists. */
export function updateNoticeFor(latest: string, current: string = APP_VERSION): string | undefined {
  return compareVersions(latest, current) > 0 ? `nova versão ${latest} — siliconflower upgrade` : undefined;
}

/**
 * Passive check for the interactive CLI: uses the 24-hour cache, swallows every failure (offline,
 * timeout, bad answer) and respects `SILICONFLOWER_NO_UPDATE_CHECK=1`.
 */
export async function passiveUpdateNotice(opts: UpdateCheckOptions & { now?: number } = {}): Promise<string | undefined> {
  if (isUpdateCheckDisabled()) return undefined;
  try {
    const { latest } = await latestKnownVersion({ ...opts, timeoutMs: opts.timeoutMs ?? 3_000 });
    return updateNoticeFor(latest);
  } catch {
    return undefined;
  }
}

/** True when the executable is Bun/Node itself (`bun start`, `bun run src/index.tsx`). */
export function runningFromSource(execPath: string = process.execPath): boolean {
  const base = basename(execPath).toLowerCase();
  return base === "bun" || base === "bun.exe" || base === "bun-debug" || base === "node" || base === "node.exe";
}

/**
 * Replaces `target` with `bytes` atomically: a temporary file in the same folder gets mode 755,
 * the old binary is kept as `<target>.old`, and the swap is a rename. On failure the old binary
 * stays in place. On Windows a window opened before the last upgrade still runs from the `.old`,
 * which then cannot be replaced: this one gets another name, removed by a later upgrade.
 */
export async function installBinary(target: string, bytes: Uint8Array): Promise<{ target: string; backup: string }> {
  let backup = `${target}.old`;
  const temp = `${target}.${process.pid}.tmp`;
  try {
    await writeFile(temp, bytes, { mode: 0o755 });
    await chmod(temp, 0o755);
  } catch (e) {
    await rm(temp, { force: true }).catch(() => {});
    throw e;
  }
  let movedOld = false;
  if (isWindows()) {
    const previous = (await readdir(dirname(target)).catch(() => [])).filter((name) => name.startsWith(`${basename(target)}.old`));
    for (const name of previous) await rm(join(dirname(target), name), { force: true }).catch(() => {});
    if (await access(backup).then(() => true, () => false)) backup = `${target}.old-${process.pid}`;
  }
  try {
    await rename(target, backup);
    movedOld = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      await rm(temp, { force: true }).catch(() => {});
      throw e;
    }
  }
  try {
    await rename(temp, target);
  } catch (e) {
    await rm(temp, { force: true }).catch(() => {});
    if (movedOld) await rename(backup, target).catch(() => {});
    throw e;
  }
  return { target, backup };
}

function installErrorMessage(target: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  const dir = dirname(target);
  if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "EBUSY") {
    return (
      `Não consegui trocar o binário em ${target}: o diretório ${dir} não é gravável (${code}). ` +
      (isWindows()
        ? `Nada foi alterado. Feche as outras janelas do siliconflower e tente de novo, em um terminal de administrador se a pasta exigir, ou baixe ${BINARY_ASSET} e ${CHECKSUM_ASSET} ` +
          "da release e troque o arquivo à mão (confira com `Get-FileHash`)."
        : `Nada foi alterado. Rode com sudo (\`sudo siliconflower upgrade\`) ou baixe ${BINARY_ASSET} e ${CHECKSUM_ASSET} ` +
          "da release e troque o arquivo à mão (confira com `sha256sum -c`).")
    );
  }
  return `Não consegui trocar o binário em ${target}: ${reason(error)}. O binário anterior continua valendo.`;
}

async function askConfirm(current: string, latest: string): Promise<boolean> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`Atualizar de ${current} para ${latest}? [s/N] `)).trim();
    return /^s(i[m]?)?$/i.test(answer);
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

/**
 * `siliconflower upgrade [--check] [--yes]`: checks the latest release, downloads the asset and
 * its `SHA256SUMS` from the same release, verifies the SHA-256 and swaps the binary atomically.
 */
export async function runUpgrade(opts: UpgradeOptions = {}): Promise<UpgradeResult> {
  const current = opts.currentVersion ?? APP_VERSION;
  const execPath = opts.execPath ?? process.execPath;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const fail = (message: string): UpgradeResult => ({ ok: false, exitCode: 1, messages: [message] });

  let release: ReleaseInfo;
  try {
    release = await fetchLatestRelease({ fetchImpl, apiUrl: opts.apiUrl, timeoutMs: opts.timeoutMs, signal: opts.signal });
  } catch (e) {
    return fail(`Não consegui consultar a última release: ${reason(e)}.`);
  }
  const latest = release.version;
  await saveUpdateCache(latest);
  const updateAvailable = compareVersions(latest, current) > 0;

  if (!updateAvailable) {
    return {
      ok: true,
      exitCode: 0,
      updateAvailable: false,
      latest,
      messages: [`Você já está na versão mais recente (${current}).`],
    };
  }
  if (opts.check) {
    return {
      ok: true,
      exitCode: 0,
      updateAvailable: true,
      latest,
      messages: [`Nova versão disponível: ${latest} (atual ${current}).`, "Rode `siliconflower upgrade` para atualizar."],
    };
  }
  if (runningFromSource(execPath)) {
    return fail(
      `O siliconflower está rodando a partir do código-fonte (${execPath}); o upgrade só troca o binário standalone. ` +
        "Atualize o código com `git pull && bun install && bun run build && npm run install:bin`."
    );
  }

  const binaryAsset = release.assets.find((asset) => asset.name === BINARY_ASSET);
  if (!binaryAsset) return fail(`A release ${latest} não tem o arquivo ${BINARY_ASSET}; nada foi alterado.`);
  const checksumAsset = release.assets.find((asset) => asset.name === CHECKSUM_ASSET);
  if (!checksumAsset) {
    return fail(`A release ${latest} não publica ${CHECKSUM_ASSET}; atualização recusada por segurança (nada foi alterado).`);
  }

  if (!opts.yes) {
    if (!opts.interactive) {
      return {
        ok: true,
        exitCode: 0,
        updateAvailable: true,
        dryRun: true,
        latest,
        messages: [
          `Nova versão disponível: ${latest} (atual ${current}).`,
          `Atualizaria ${execPath} baixando ${BINARY_ASSET} da release ${latest} e conferindo o SHA-256 publicado em ${CHECKSUM_ASSET}.`,
          "Sem terminal interativo: nada foi baixado nem alterado. Rode `siliconflower upgrade --yes` para atualizar.",
        ],
      };
    }
    const confirm = opts.confirm ?? askConfirm;
    if (!(await confirm(current, latest))) {
      return { ok: true, exitCode: 0, updateAvailable: true, latest, messages: ["Atualização cancelada."] };
    }
  }

  const downloadTimeout = opts.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  let binary: Buffer;
  let checksumsText: string;
  try {
    binary = await download(binaryAsset.url, fetchImpl, downloadTimeout, opts.signal);
    const checksumBytes = await download(checksumAsset.url, fetchImpl, downloadTimeout, opts.signal);
    checksumsText = checksumBytes.toString("utf8");
  } catch (e) {
    return fail(`Falha no download: ${reason(e)}. O binário não foi alterado.`);
  }

  const expected = parseChecksums(checksumsText).get(BINARY_ASSET);
  if (!expected) {
    return fail(`${CHECKSUM_ASSET} não tem uma linha para ${BINARY_ASSET}; atualização recusada por segurança (nada foi alterado).`);
  }
  const actual = createHash("sha256").update(binary).digest("hex");
  if (actual !== expected) {
    return fail(
      `SHA-256 divergente para ${BINARY_ASSET}: esperado ${expected}, baixado ${actual}. ` +
        "Atualização abortada; o binário não foi alterado."
    );
  }

  try {
    const target = await realpath(execPath).catch(() => resolve(execPath));
    const installed = await installBinary(target, binary);
    await log("info", `Binário atualizado: ${current} -> ${latest} (${installed.target})`);
    return {
      ok: true,
      exitCode: 0,
      updateAvailable: true,
      updated: true,
      latest,
      messages: [
        `Atualizado para ${latest}: ${installed.target}`,
        `O binário anterior ficou em ${installed.backup}. Reinicie o siliconflower para usar a nova versão.`,
      ],
    };
  } catch (e) {
    await log("error", `Falha ao trocar o binário: ${reason(e)}`);
    return fail(installErrorMessage(execPath, e));
  }
}
