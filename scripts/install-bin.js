#!/usr/bin/env node
/**
 * Linux install launcher -> scripts/install.sh
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

if (process.platform !== "linux") {
  console.error("O Siliconflower suporta apenas Linux x86_64.");
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const result = spawnSync("bash", [join(here, "install.sh")], {
  stdio: "inherit",
  shell: false,
});
process.exit(result.status ?? 1);
