import { afterAll, afterEach, beforeEach, describe, expect, test } from "vitest";
import { sleep, start } from "./helpers/node.js";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BINARY_ASSET,
  CHECKSUM_ASSET,
  fetchLatestRelease,
  isUpdateCheckDisabled,
  parseChecksums,
  passiveUpdateNotice,
  readUpdateCache,
  runUpgrade,
  runningFromSource,
  saveUpdateCache,
  updateCacheFile,
  updateNoticeFor,
} from "../src/update.js";
import { compareVersions } from "../src/version.js";

const NEW_BINARY = Buffer.from("#!/bin/sh\necho binario novo\n");
const OLD_BINARY = "#!/bin/sh\necho binario antigo\n";
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

const dirs: string[] = [];
const servers: Server[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-upgrade-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function send(res: ServerResponse, status: number, body: string | Buffer): void {
  res.writeHead(status, { "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/octet-stream" });
  res.end(body);
}

interface ServerOptions {
  version?: string;
  binary?: Buffer;
  /** `null`: SHASUMS has no line for the binary; absent: the real hash. */
  checksum?: string | null;
  includeChecksumsAsset?: boolean;
  includeBinaryAsset?: boolean;
}

async function startReleaseServer(opts: ServerOptions = {}) {
  const binary = opts.binary ?? NEW_BINARY;
  const hits = { release: 0, binary: 0, sums: 0, userAgent: "" };
  let base = "";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/api/latest") {
      hits.release++;
      hits.userAgent = String(req.headers["user-agent"] ?? "");
      const assets: { name: string; browser_download_url: string }[] = [];
      if (opts.includeBinaryAsset !== false) assets.push({ name: BINARY_ASSET, browser_download_url: `${base}/download/${BINARY_ASSET}` });
      if (opts.includeChecksumsAsset !== false) assets.push({ name: CHECKSUM_ASSET, browser_download_url: `${base}/download/${CHECKSUM_ASSET}` });
      send(res, 200, JSON.stringify({ tag_name: `v${opts.version ?? "9.9.9"}`, assets }));
      return;
    }
    if (path === `/download/${BINARY_ASSET}`) {
      hits.binary++;
      send(res, 200, binary);
      return;
    }
    if (path === `/download/${CHECKSUM_ASSET}`) {
      hits.sums++;
      const line = opts.checksum === null ? "" : (opts.checksum ?? `${sha256(binary)}  ${BINARY_ASSET}\n`);
      send(res, 200, line);
      return;
    }
    send(res, 404, "not found");
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
  return { apiUrl: `${base}/api/latest`, hits };
}

function closeServers(): void {
  while (servers.length) {
    const server = servers.pop()!;
    server.close();
  }
}

function fakeBinary(dir: string, content = OLD_BINARY): string {
  const path = join(dir, "siliconflower");
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
}

const savedNoUpdate = process.env.SILICONFLOWER_NO_UPDATE_CHECK;

beforeEach(() => {
  rmSync(updateCacheFile(), { force: true });
  delete process.env.SILICONFLOWER_NO_UPDATE_CHECK;
});

afterEach(() => {
  closeServers();
  rmSync(updateCacheFile(), { force: true });
  if (savedNoUpdate === undefined) delete process.env.SILICONFLOWER_NO_UPDATE_CHECK;
  else process.env.SILICONFLOWER_NO_UPDATE_CHECK = savedNoUpdate;
});

describe("Fase 7 — versão e checksums", () => {
  test("compara versões semanticamente, numericamente", () => {
    expect(compareVersions("0.20.0", "0.19.0")).toBeGreaterThan(0);
    expect(compareVersions("0.19.10", "0.19.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.9.9", "0.10.0")).toBeLessThan(0);
  });

  test("parseChecksums lê o formato do sha256sum (inclusive * e ./) e ignora lixo", () => {
    const hash = "a".repeat(64);
    const map = parseChecksums(`${hash}  ${BINARY_ASSET}\n${"b".repeat(64)} *./outro.bin\nlinha inválida\n`);
    expect(map.get(BINARY_ASSET)).toBe(hash);
    expect(map.get("outro.bin")).toBe("b".repeat(64));
    expect(map.size).toBe(2);
  });

  test("fetchLatestRelease lê a tag, lista assets e envia User-Agent", async () => {
    const server = await startReleaseServer({ version: "0.20.0" });
    const release = await fetchLatestRelease({ apiUrl: server.apiUrl });
    expect(release.version).toBe("0.20.0");
    expect(release.tag).toBe("v0.20.0");
    expect(release.assets.map((a) => a.name)).toEqual([BINARY_ASSET, CHECKSUM_ASSET]);
    expect(server.hits.userAgent).toMatch(/^siliconflower\/\d+\.\d+\.\d+$/);
  });

  test("recusa URL que não é HTTPS (fora do loopback)", async () => {
    await expect(fetchLatestRelease({ apiUrl: "http://exemplo.com/releases/latest" })).rejects.toThrow(/só HTTPS/);
  });

  test("--check informa a versão nova e não baixa nada", async () => {
    const server = await startReleaseServer({ version: "0.20.0" });
    const res = await runUpgrade({ check: true, apiUrl: server.apiUrl, currentVersion: "0.19.0" });
    expect(res).toMatchObject({ ok: true, exitCode: 0, updateAvailable: true, latest: "0.20.0" });
    expect(res.messages.join("\n")).toContain("0.20.0");
    expect(server.hits.binary).toBe(0);
    expect(server.hits.sums).toBe(0);
  });

  test("--check diz quando já está atualizado", async () => {
    const server = await startReleaseServer({ version: "0.19.0" });
    const res = await runUpgrade({ check: true, apiUrl: server.apiUrl, currentVersion: "0.19.0" });
    expect(res).toMatchObject({ ok: true, exitCode: 0, updateAvailable: false });
    expect(res.messages[0]).toContain("mais recente");
  });
});

describe("Fase 7 — upgrade do binário", () => {
  test("recusa quando roda pelo código-fonte (executável é o node)", async () => {
    const server = await startReleaseServer({ version: "0.20.0" });
    expect(runningFromSource("/usr/local/bin/node")).toBe(true);
    expect(runningFromSource("/usr/local/bin/siliconflower")).toBe(false);
    const res = await runUpgrade({
      apiUrl: server.apiUrl,
      yes: true,
      currentVersion: "0.19.0",
      execPath: "/usr/local/bin/node",
    });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.messages.join("\n")).toContain("código-fonte");
    expect(res.messages.join("\n")).toContain("git pull && npm ci && npm run build");
    expect(server.hits.binary).toBe(0);
  });

  test("sem TTY e sem --yes só imprime o que faria e não altera o binário", async () => {
    const server = await startReleaseServer({ version: "0.20.0" });
    const dir = tempDir();
    const binary = fakeBinary(dir);
    const res = await runUpgrade({
      apiUrl: server.apiUrl,
      interactive: false,
      currentVersion: "0.19.0",
      execPath: binary,
    });
    expect(res).toMatchObject({ ok: true, exitCode: 0, dryRun: true, updateAvailable: true });
    expect(res.messages.join("\n")).toContain("--yes");
    expect(server.hits.binary).toBe(0);
    expect(readFileSync(binary, "utf8")).toBe(OLD_BINARY);
  });

  test("com confirmação interativa, responder não cancela", async () => {
    const server = await startReleaseServer({ version: "0.20.0" });
    const dir = tempDir();
    const binary = fakeBinary(dir);
    const res = await runUpgrade({
      apiUrl: server.apiUrl,
      interactive: true,
      confirm: async () => false,
      currentVersion: "0.19.0",
      execPath: binary,
    });
    expect(res.messages.join("\n")).toContain("cancelada");
    expect(server.hits.binary).toBe(0);
    expect(readFileSync(binary, "utf8")).toBe(OLD_BINARY);
  });

  test("checksum divergente aborta sem tocar no binário", async () => {
    const server = await startReleaseServer({ version: "0.20.0", checksum: `${"0".repeat(64)}  ${BINARY_ASSET}\n` });
    const dir = tempDir();
    const binary = fakeBinary(dir);
    const res = await runUpgrade({ apiUrl: server.apiUrl, yes: true, currentVersion: "0.19.0", execPath: binary });
    expect(res.ok).toBe(false);
    expect(res.messages.join("\n")).toContain("SHA-256 divergente");
    expect(readFileSync(binary, "utf8")).toBe(OLD_BINARY);
    expect(existsSync(`${binary}.old`)).toBe(false);
    expect(readdirSync(dir)).toEqual(["siliconflower"]);
  });

  test("SHA256SUMS ausente ou sem a linha do binário aborta sem tocar no binário", async () => {
    const withoutAsset = await startReleaseServer({ version: "0.20.0", includeChecksumsAsset: false });
    const dir = tempDir();
    const binary = fakeBinary(dir);
    const first = await runUpgrade({ apiUrl: withoutAsset.apiUrl, yes: true, currentVersion: "0.19.0", execPath: binary });
    expect(first.ok).toBe(false);
    expect(first.messages.join("\n")).toContain(SHA256SUMS_MISSING);
    expect(withoutAsset.hits.binary).toBe(0);
    expect(readFileSync(binary, "utf8")).toBe(OLD_BINARY);

    const withoutLine = await startReleaseServer({ version: "0.20.0", checksum: null });
    const second = await runUpgrade({ apiUrl: withoutLine.apiUrl, yes: true, currentVersion: "0.19.0", execPath: binary });
    expect(second.ok).toBe(false);
    expect(second.messages.join("\n")).toContain("não tem uma linha");
    expect(readFileSync(binary, "utf8")).toBe(OLD_BINARY);
  });

  test("troca atômica: binário novo com 755, antigo em .old, nenhum temporário sobrando", async () => {
    const server = await startReleaseServer({ version: "0.20.0" });
    const dir = tempDir();
    const binary = fakeBinary(dir);
    const res = await runUpgrade({ apiUrl: server.apiUrl, yes: true, currentVersion: "0.19.0", execPath: binary });
    expect(res).toMatchObject({ ok: true, exitCode: 0, updated: true, latest: "0.20.0" });
    expect(readFileSync(binary)).toEqual(NEW_BINARY);
    if (process.platform !== "win32") expect(statSync(binary).mode & 0o777).toBe(0o755);
    expect(readFileSync(`${binary}.old`, "utf8")).toBe(OLD_BINARY);
    expect(readdirSync(dir).sort()).toEqual(["siliconflower", "siliconflower.old"]);
  });

  test.skipIf(process.platform !== "win32")("atualiza mesmo com janelas abertas da versão atual e da anterior", async () => {
    const server = await startReleaseServer({ version: "0.20.0" });
    const dir = tempDir();
    const binary = join(dir, "siliconflower.exe");
    const ping = join(process.env.SystemRoot!, "System32", "PING.EXE");
    const open = [binary, `${binary}.old`].map((path) => {
      copyFileSync(ping, path);
      return start([path, "-n", "60", "127.0.0.1"], { stdio: "ignore" });
    });
    const upgrade = () => runUpgrade({ apiUrl: server.apiUrl, yes: true, currentVersion: "0.19.0", execPath: binary });
    try {
      expect(await upgrade()).toMatchObject({ ok: true, updated: true });
      expect(readFileSync(binary)).toEqual(NEW_BINARY);
      expect(readdirSync(dir)).toHaveLength(3);
    } finally {
      for (const child of open) child.kill();
      await Promise.all(open.map((child) => child.exited));
    }
    await sleep(300);
    expect(await upgrade()).toMatchObject({ ok: true });
    expect(readdirSync(dir).sort()).toEqual(["siliconflower.exe", "siliconflower.exe.old"]);
  }, 30_000);

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("diretório sem permissão de escrita dá erro claro e não altera nada", async () => {
    const server = await startReleaseServer({ version: "0.20.0" });
    const dir = tempDir();
    const binary = fakeBinary(dir);
    chmodSync(dir, 0o555);
    try {
      const res = await runUpgrade({ apiUrl: server.apiUrl, yes: true, currentVersion: "0.19.0", execPath: binary });
      expect(res.ok).toBe(false);
      expect(res.messages.join("\n")).toContain("não é gravável");
      expect(readFileSync(binary, "utf8")).toBe(OLD_BINARY);
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});

const SHA256SUMS_MISSING = "não publica SHA256SUMS";

describe("Fase 7 — cache e aviso passivo", () => {
  test("o cache de 24 h evita novas consultas e é renovado quando vence", async () => {
    const server = await startReleaseServer({ version: "9.9.9" });
    const first = await passiveUpdateNotice({ apiUrl: server.apiUrl });
    expect(first).toBe("nova versão 9.9.9 — siliconflower upgrade");
    expect(server.hits.release).toBe(1);
    const cache = await readUpdateCache();
    expect(cache?.latest).toBe("9.9.9");

    const second = await passiveUpdateNotice({ apiUrl: server.apiUrl });
    expect(second).toContain("9.9.9");
    expect(server.hits.release).toBe(1);

    // 25 horas atrás: fora do TTL, a API é consultada de novo.
    await saveUpdateCache("9.9.9", Date.now() - 25 * 60 * 60 * 1000);
    await passiveUpdateNotice({ apiUrl: server.apiUrl });
    expect(server.hits.release).toBe(2);
  });

  test("só avisa quando a release é mais nova que a versão atual", async () => {
    expect(updateNoticeFor("0.19.0", "0.19.0")).toBeUndefined();
    expect(updateNoticeFor("0.18.0", "0.19.0")).toBeUndefined();
    expect(updateNoticeFor("0.20.0", "0.19.0")).toContain("siliconflower upgrade");
  });

  test("SILICONFLOWER_NO_UPDATE_CHECK=1 desliga o aviso passivo sem consultar a API", async () => {
    const server = await startReleaseServer({ version: "9.9.9" });
    process.env.SILICONFLOWER_NO_UPDATE_CHECK = "1";
    expect(isUpdateCheckDisabled()).toBe(true);
    expect(await passiveUpdateNotice({ apiUrl: server.apiUrl })).toBeUndefined();
    expect(server.hits.release).toBe(0);
  });

  test("falha de rede no aviso passivo é silenciosa", async () => {
    // Porta fechada em loopback: conexão recusada, sem rede externa.
    expect(await passiveUpdateNotice({ apiUrl: "http://127.0.0.1:1/api/latest", timeoutMs: 500 })).toBeUndefined();
    expect(await readUpdateCache()).toBeUndefined();
  });
});
