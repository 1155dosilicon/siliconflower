import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rm, access, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { ensureDir, getWorkspaceId, getWorkspaceDataDir, getGlobalDataDir, isPathBlocked } from "../src/fs-util.js";
import { resetRipgrepCache } from "../src/grep.js";
import { runBuiltin } from "../src/tools.js";
import { isWin } from "./helpers/processes.js";

describe("fs-util", () => {
  test("getWorkspaceId generates consistent hash and slug", () => {
    const sample = "/home/user/Projects/MyApp";
    const id1 = getWorkspaceId(sample);
    const id2 = getWorkspaceId(sample);
    expect(id1).toBe(id2);
    expect(id1).toContain("myapp-");
  });

  test.skipIf(isWin)("getWorkspaceId preserves path case on Linux (no collision)", () => {
    const a = getWorkspaceId("/home/user/Projects/MyApp");
    const b = getWorkspaceId("/home/user/Projects/myapp");
    expect(a).not.toBe(b);
  });

  test.skipIf(!isWin)("getWorkspaceId is the same however a Windows path is written", () => {
    expect(getWorkspaceId("C:\\Projects\\MyApp")).toBe(getWorkspaceId("c:/projects/myapp"));
  });

  test("getWorkspaceDataDir returns path in ~/.siliconflower/workspaces", () => {
    const sample = "/home/user/Projects/SampleApp";
    const wsDir = getWorkspaceDataDir(sample);
    expect(wsDir).toContain(".siliconflower");
    expect(wsDir).toContain("workspaces");
    expect(wsDir).toContain("sampleapp-");
  });

  test("getGlobalDataDir returns ~/.siliconflower", () => {
    const globalDir = getGlobalDataDir();
    expect(globalDir).toContain(".siliconflower");
  });

  test("ensureDir creates directory and does not throw", async () => {
    const testDir = join(tmpdir(), `.siliconflower_test_${Date.now()}`);
    await ensureDir(testDir);

    let exists = false;
    try {
      await access(testDir);
      exists = true;
    } catch {
      exists = false;
    }
    expect(exists).toBe(true);

    await rm(testDir, { recursive: true, force: true });
  });

  test("isPathBlocked covers the sensitive folders and what is inside them", () => {
    for (const path of ["/etc", "/etc/passwd", "/root/.bashrc", "/boot/grub", "/home/u/.ssh", "/home/u/.ssh/id_rsa", "/home/u/.aws/credentials"]) {
      expect(isPathBlocked(path)).toBe(true);
    }
    for (const path of ["/etc2", "/home/u/projeto", "/home/u/.sshx"]) {
      expect(isPathBlocked(path)).toBe(false);
    }
  });

  test.skipIf(!isWin)("isPathBlocked on Windows: any slash and any case", () => {
    for (const path of ["C:\\Windows\\System32\\drivers", "c:/windows/syswow64", "C:\\Users\\u\\.SSH\\id_rsa", join(getGlobalDataDir(), "CONFIG.json"), "\\\\?\\C:\\Windows\\System32\\x", "//./c:/windows/system32", "\\\\localhost\\C$\\Windows\\System32\\x", "C:\\Windows\\System32.\\x", join(getGlobalDataDir(), "config.json") + "::$DATA"]) {
      expect([path, isPathBlocked(path)]).toEqual([path, true]);
    }
    for (const path of ["C:\\Windows\\Temp", "C:\\Users\\u\\projeto", "C:\\projeto\\config.json"]) {
      expect([path, isPathBlocked(path)]).toEqual([path, false]);
    }
  });

  for (const engine of ["rg", "busca própria"]) {
    test("a search that starts at another spelling of a blocked folder shows nothing of it: " + engine, async () => {
      const { PATH: path, SILICONFLOWER_DATA_DIR: dataDir } = process.env;
      const dir = await mkdtemp(join(tmpdir(), "sf-bloqueio-"));
      process.env.SILICONFLOWER_DATA_DIR = join(dir, "dados"); // the shared one has files of other tests
      const config = join(getGlobalDataDir(), "config.json");
      try {
        if (engine !== "rg") process.env.PATH = "";
        resetRipgrepCache();
        await mkdir(getGlobalDataDir(), { recursive: true });
        await writeFile(config, '{"model":"marca-do-config"}');
        await symlink(getGlobalDataDir(), join(dir, "link"), "junction");
        for (const start of [join(dir, "link"), ...(isWin ? ["\\\\?\\", "\\\\.\\"].map((prefix) => prefix + getGlobalDataDir()) : [])]) {
          const found = await runBuiltin("grep_content", { path: start, pattern: "marca-do-config" });
          const names = await runBuiltin("search_files", { path: start, pattern: "**/*.json" });
          expect([start, found.result]).toEqual([start, expect.not.stringContaining("marca-do-config")]);
          expect([start, names.result]).toEqual([start, expect.not.stringContaining("config.json")]);
        }
      } finally {
        process.env.PATH = path;
        process.env.SILICONFLOWER_DATA_DIR = dataDir;
        resetRipgrepCache();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  test("isPathBlocked covers only the global config.json, not other config.json files", () => {
    const dir = getGlobalDataDir();
    expect(isPathBlocked(join(dir, "config.json"))).toBe(true);
    expect(isPathBlocked(join(dir, "config.json.4321.tmp"))).toBe(true);
    expect(isPathBlocked(join(dir, "config.jsonx"))).toBe(false);
    expect(isPathBlocked(join(dir, "workspaces", "config.json"))).toBe(false);
    expect(isPathBlocked(join(tmpdir(), "projeto", "config.json"))).toBe(false);
  });
});
