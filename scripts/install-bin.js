#!/usr/bin/env node
/**
 * Install launcher: Linux -> scripts/install.sh; Windows -> scripts/install.ps1
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const installers = {
  linux: ["bash", join(here, "install.sh")],
  win32: ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(here, "install.ps1")],
};
const installer = installers[process.platform];
if (!installer) {
  console.error("O Siliconflower suporta apenas Linux e Windows em x86_64.");
  process.exit(1);
}

const result = spawnSync(installer[0], installer.slice(1), {
  stdio: "inherit",
  shell: false,
});
process.exit(result.status ?? 1);
