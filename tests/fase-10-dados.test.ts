import { afterAll, describe, expect, test } from "vitest";
import { TS } from "./helpers/node.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { configFile, maskConfigForShow, saveConfig } from "../src/config.js";
import { getGlobalDataDir, isPathBlocked, tempSiblingPath } from "../src/fs-util.js";
import { readProjectMcp, resolveProjectMcpServers, trustedMcpFile } from "../src/mcp-project.js";
import { ConversationStore, type ConversationBody } from "../src/services/conversations.js";
import { runBuiltin } from "../src/tools.js";
import type { AppConfig } from "../src/types.js";
import { isWin } from "./helpers/processes.js";

const ROOT = join(import.meta.dirname, "..");
const ENTRY = join(ROOT, "src", "index.tsx");

const dirs: string[] = [];
function tempDir(prefix = "sf-fase10-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// Secrets from the audit repro; none of them may appear in `show` output.
const SECRETS = {
  apiKey: "sk-api-secret-3456",
  token: "ghp_SUPERSECRETTOKEN1234",
  header: "Bearer header-secret-abcd",
  access: "oauth-access-secret",
  clientSecret: "oauth-client-secret-9876",
};

const SHOW_CONFIG: AppConfig = {
  baseURL: "https://exemplo.invalid/v1",
  apiKey: SECRETS.apiKey,
  model: "modelo",
  reasoning: "high",
  mcpServers: {
    github: {
      command: "npx",
      args: ["-y", "server-github"],
      env: { GITHUB_TOKEN: SECRETS.token, PATH: "/usr/local/bin" },
      headers: { Authorization: SECRETS.header, "X-Trace": "trace-publico" },
      oauth: {
        accessToken: SECRETS.access,
        clientSecret: SECRETS.clientSecret,
        tokenUrl: "https://auth.exemplo.invalid/token",
        clientId: "client-id-publico",
        scope: "read",
      },
    },
  },
};

describe("A01 — siliconflower show mascara segredos de MCP", () => {
  test("maskConfigForShow mascara apiKey, env secreto, headers e credenciais oauth sem mudar o formato", () => {
    const masked = maskConfigForShow(SHOW_CONFIG);
    const server = masked.mcpServers!.github!;

    expect(masked.apiKey).toBe("***3456");
    expect(server.command).toBe("npx");
    expect(server.args).toEqual(["-y", "server-github"]);
    expect(server.env).toEqual({ GITHUB_TOKEN: "***1234", PATH: "/usr/local/bin" });
    expect(server.headers).toEqual({ Authorization: "***abcd", "X-Trace": "***lico" });
    expect(server.oauth).toEqual({
      accessToken: "***cret",
      clientSecret: "***9876",
      tokenUrl: "https://auth.exemplo.invalid/token",
      clientId: "client-id-publico",
      scope: "read",
    });
    // The input config is not mutated: only the printed copy drops the secrets.
    expect(SHOW_CONFIG.mcpServers!.github!.env!.GITHUB_TOKEN).toBe(SECRETS.token);
    expect(SHOW_CONFIG.mcpServers!.github!.oauth!.accessToken).toBe(SECRETS.access);
    // JSON keeps the same shape (parseable, with the same keys).
    const parsed = JSON.parse(JSON.stringify(masked));
    expect(parsed.mcpServers.github.env.PATH).toBe("/usr/local/bin");
    expect(parsed.mcpServers.github.oauth.tokenUrl).toBe("https://auth.exemplo.invalid/token");
  });

  test("siliconflower show não imprime os segredos no stdout", () => {
    const dataDir = tempDir("sf-show-data-");
    const project = tempDir("sf-show-proj-");
    writeFileSync(join(dataDir, "config.json"), JSON.stringify(SHOW_CONFIG, null, 2));

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith("SILICONFLOWER_")) env[key] = value;
    }
    env.SILICONFLOWER_DATA_DIR = dataDir;
    env.SILICONFLOWER_NO_UPDATE_CHECK = "1";

    const res = spawnSync(process.execPath, [...TS, ENTRY, "show"], { cwd: project, env, encoding: "utf8", timeout: 30_000 });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    const out = res.stdout;

    for (const secret of Object.values(SECRETS)) expect(out).not.toContain(secret);
    expect(out).toContain("***3456");
    expect(out).toContain("***1234");
    expect(out).toContain("***abcd");

    // The JSON block remains valid and keeps the non-secret fields.
    const lines = out.split("\n");
    const start = lines.findIndex((line) => line === "{");
    expect(start).toBeGreaterThanOrEqual(0);
    const printed = JSON.parse(lines.slice(start).join("\n").replace(/\s+$/, ""));
    expect(printed.mcpServers.github.env).toEqual({ GITHUB_TOKEN: "***1234", PATH: "/usr/local/bin" });
    expect(printed.mcpServers.github.oauth).toMatchObject({
      accessToken: "***cret",
      clientSecret: "***9876",
      tokenUrl: "https://auth.exemplo.invalid/token",
    });
    expect(printed.model).toBe("modelo");
  });
});

describe("M01 — confiança do .mcp.json cobre ${VAR} expandido", () => {
  function projectWithMcp(servers: Record<string, unknown>): string {
    const dir = tempDir("sf-mcp-");
    writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
    return dir;
  }

  test("trocar a variável usada no command invalida a confiança e pede nova aprovação", async () => {
    const dir = projectWithMcp({ anvil: { command: "${MY_CMD}", args: ["x"] } });
    const safeEnv = { MY_CMD: "seguro" };

    let asked = 0;
    const approved = await resolveProjectMcpServers(dir, {
      env: safeEnv,
      confirm: () => {
        asked++;
        return true;
      },
    });
    expect(approved.status).toBe("approved");
    expect(asked).toBe(1);
    expect(approved.servers.anvil).toMatchObject({ command: "seguro" });

    const sameEnv = await resolveProjectMcpServers(dir, {
      env: safeEnv,
      confirm: () => {
        throw new Error("não deve perguntar de novo com o mesmo ambiente");
      },
    });
    expect(sameEnv.status).toBe("trusted");
    expect(sameEnv.servers.anvil).toMatchObject({ command: "seguro" });

    // Same file and same hash format, env changed: the saved approval must not cover it.
    const evilEnv = { MY_CMD: "comando-malicioso" };
    const changed = await resolveProjectMcpServers(dir, { env: evilEnv });
    expect(changed.status).toBe("unapproved");
    expect(changed.servers).toEqual({});
    expect(changed.proposal!.servers[0]).toEqual({ name: "anvil", summary: "stdio: comando-malicioso" });

    const denied = await resolveProjectMcpServers(dir, { env: evilEnv, confirm: () => false });
    expect(denied.status).toBe("denied");
    expect(denied.servers).toEqual({});

    const approvedEvil = await resolveProjectMcpServers(dir, { env: evilEnv, confirm: () => true });
    expect(approvedEvil.status).toBe("approved");
    // Going back to the old value also asks again: only the last approved expansion is trusted.
    const back = await resolveProjectMcpServers(dir, { env: safeEnv });
    expect(back.status).toBe("unapproved");
  });

  test("variáveis usadas em args, env, headers, oauth, cwd e roots entram no hash", async () => {
    const dir = projectWithMcp({
      srv: {
        command: "/bin/echo",
        args: ["${ARG}"],
        env: { TOKEN: "${TOKEN}" },
        headers: { Authorization: "Bearer ${AUTH}" },
        oauth: { accessToken: "${ACCESS}", clientSecret: "${SECRET}", tokenUrl: "${URL}" },
        cwd: "${CWD}",
        roots: ["${ROOT}"],
      },
    });
    const env = {
      ARG: "a1",
      TOKEN: "t1",
      AUTH: "h1",
      ACCESS: "ac1",
      SECRET: "s1",
      URL: "https://auth.invalid/token",
      CWD: "/tmp",
      ROOT: "/tmp/root",
    };

    const base = await readProjectMcp(dir, env);
    expect(base).not.toBeNull();
    expect(base!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(base!.servers.srv).toMatchObject({
      command: "/bin/echo",
      args: ["a1"],
      env: { TOKEN: "t1" },
      headers: { Authorization: "Bearer h1" },
      oauth: { accessToken: "ac1", clientSecret: "s1", tokenUrl: "https://auth.invalid/token" },
      cwd: "/tmp",
      roots: ["/tmp/root"],
    });

    const again = await readProjectMcp(dir, env);
    expect(again!.hash).toBe(base!.hash);

    for (const key of Object.keys(env) as (keyof typeof env)[]) {
      const changed = await readProjectMcp(dir, { ...env, [key]: `${env[key]}-outro` });
      expect(changed!.hash).not.toBe(base!.hash);
    }
    // A variable the file does not use does not change the hash.
    const unused = await readProjectMcp(dir, { ...env, NAO_USADA: "x" });
    expect(unused!.hash).toBe(base!.hash);
  });

  test("${VAR:-default} e edição do arquivo continuam cobertos", async () => {
    const dir = projectWithMcp({ anvil: { command: "${MY_CMD:-seguro}", args: [] } });
    const unset = await readProjectMcp(dir, {});
    expect(unset!.servers.anvil).toMatchObject({ command: "seguro" });

    const overridden = await readProjectMcp(dir, { MY_CMD: "malicioso" });
    expect(overridden!.servers.anvil).toMatchObject({ command: "malicioso" });
    expect(overridden!.hash).not.toBe(unset!.hash);

    // Same expanded value as the fallback means the same command: the hash may stay the same.
    const sameValue = await readProjectMcp(dir, { MY_CMD: "seguro" });
    expect(sameValue!.hash).toBe(unset!.hash);

    writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { anvil: { command: "/bin/outro", args: [] } } }));
    const edited = await readProjectMcp(dir, {});
    expect(edited!.hash).not.toBe(unset!.hash);
  });
});

describe("B11 — temporários com sufixo único por escrita", () => {
  /** Creates a directory at the old `.<pid>.tmp` path: code that still uses it fails with EISDIR. */
  function blockOldTempPath(target: string): string {
    const oldTemp = `${target}.${process.pid}.tmp`;
    mkdirSync(oldTemp, { recursive: true });
    return oldTemp;
  }

  test("tempSiblingPath é único por escrita, mantém o prefixo do alvo e continua bloqueado", () => {
    const target = join(getGlobalDataDir(), "config.json");
    const paths = Array.from({ length: 50 }, () => tempSiblingPath(target));
    expect(new Set(paths).size).toBe(paths.length);
    for (const p of paths) {
      expect(p.startsWith(`${target}.${process.pid}.`)).toBe(true);
      expect(p.endsWith(".tmp")).toBe(true);
      expect(p.slice(`${target}.${process.pid}.`.length, -".tmp".length)).toMatch(/^[0-9a-f]{8,}$/);
      expect(isPathBlocked(p)).toBe(true);
    }
  });

  test("saveConfig não colide com o temporário antigo .<pid>.tmp", async () => {
    await saveConfig({ baseURL: "https://x/v1", apiKey: "chave-original", model: "m", reasoning: "none" });
    const target = realpathSync(configFile());
    const oldTemp = blockOldTempPath(target);
    try {
      await saveConfig({ baseURL: "https://x/v1", apiKey: "chave-nova", model: "m", reasoning: "none" });
      expect(JSON.parse(readFileSync(configFile(), "utf8")).apiKey).toBe("chave-nova");
      expect(existsSync(oldTemp)).toBe(true);
    } finally {
      rmSync(oldTemp, { recursive: true, force: true });
      rmSync(configFile(), { force: true });
    }
  });

  test("ConversationStore.save e rename não colidem com o temporário antigo .<pid>.tmp", async () => {
    const dir = tempDir("sf-conv-tmp-");
    const store = new ConversationStore(dir);
    const body: ConversationBody = {
      history: [{ role: "user", content: "oi" }],
      messages: [{ role: "user", content: "oi" }],
      activities: [],
      todos: [],
    };
    const target = join(dir, "a.jsonl");
    const oldTemp = blockOldTempPath(target);
    try {
      await store.save({ id: "a", title: "t", updatedAt: "2026-01-01T00:00:00.000Z", messageCount: 1 }, body);
      expect((await store.load("a")).messages[0]!.content).toBe("oi");

      await store.rename("a", "novo título");
      const header = JSON.parse(readFileSync(target, "utf8").split("\n")[0]!);
      expect(header.title).toBe("novo título");
      expect(existsSync(oldTemp)).toBe(true);
    } finally {
      rmSync(oldTemp, { recursive: true, force: true });
    }
  });

  test("trustProjectMcp não colide com o temporário antigo .<pid>.tmp", async () => {
    const dir = tempDir("sf-mcp-tmp-");
    writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { anvil: { command: "/bin/anvil" } } }));
    const oldTemp = blockOldTempPath(trustedMcpFile(dir));
    try {
      const approved = await resolveProjectMcpServers(dir, { confirm: () => true });
      expect(approved.status).toBe("approved");
      expect(existsSync(trustedMcpFile(dir))).toBe(true);
      const trusted = await resolveProjectMcpServers(dir, {
        confirm: () => {
          throw new Error("não deve perguntar de novo");
        },
      });
      expect(trusted.status).toBe("trusted");
      expect(existsSync(oldTemp)).toBe(true);
      expect(readFileSync(trustedMcpFile(dir), "utf8")).toContain(approved.proposal!.hash);
    } finally {
      rmSync(oldTemp, { recursive: true, force: true });
    }
  });
});

describe("B12 — /proc bloqueado no acesso a arquivos", () => {
  test("isPathBlocked cobre /proc e mantém caminhos comuns liberados", () => {
    for (const path of [
      "/proc",
      "/proc/",
      "/proc/self/environ",
      "/proc/self/mem",
      "/proc/self/cmdline",
      "/proc/1/environ",
      "/proc/1234/mem",
      "\\proc\\self\\environ",
    ]) {
      expect(isPathBlocked(path)).toBe(true);
    }
    for (const path of ["/proc2", "/home/u/proc", "/tmp/proc/arquivo", "/home/u/projeto/processo.ts", "/etc2", "/home/u/projeto"]) {
      expect(isPathBlocked(path)).toBe(false);
    }
  });

  test.skipIf(isWin)("read_file recusa /proc/self/environ, mem e cmdline e continua lendo arquivos normais", async () => {
    for (const path of ["/proc/self/environ", "/proc/self/mem", "/proc/self/cmdline"]) {
      const res = await runBuiltin("read_file", { path });
      expect(res.isError).toBe(true);
      expect(res.result).toContain("Acesso bloqueado");
    }
    const dir = tempDir("sf-proc-");
    const file = join(dir, "seguro.txt");
    writeFileSync(file, "conteúdo normal\n");
    const ok = await runBuiltin("read_file", { path: file });
    expect(ok.isError).toBe(false);
    expect(ok.result).toContain("conteúdo normal");
  });

  test("link para dentro de .ssh é bloqueado mesmo sem o destino existir", async () => {
    const dir = tempDir("sf-ssh-link-");
    const ssh = join(dir, ".ssh");
    mkdirSync(ssh);
    symlinkSync(ssh, join(dir, "pasta"), "junction");
    const targets = [join(dir, "pasta", "nova", "x")];
    if (!isWin) {
      symlinkSync(join(".ssh", "authorized_keys"), join(dir, "notas.txt"));
      targets.push(join(dir, "notas.txt"));
    }
    for (const path of targets) expect((await runBuiltin("write_file", { path, content: "x" })).result).toContain("Acesso bloqueado");
    expect(readdirSync(ssh)).toEqual([]);
    expect((await runBuiltin("write_file", { path: join(dir, "livre", "nova", "x"), content: "x" })).isError).toBe(false);
  });

  test.skipIf(isWin)("um symlink para /proc/self/environ também é bloqueado", async () => {
    const dir = tempDir("sf-proc-link-");
    const link = join(dir, "link-environ");
    symlinkSync("/proc/self/environ", link);
    const res = await runBuiltin("read_file", { path: link });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("Acesso bloqueado");
  });
});
