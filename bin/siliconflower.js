#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const __dirname = dirname(fileURLToPath(import.meta.url));
const entry = join(__dirname, "..", "src", "index.tsx");

const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const result = spawnSync(process.execPath, ["--import", loader, entry, ...process.argv.slice(2)], {
  stdio: "inherit",
  shell: false,
  env: process.env,
});

if (result.error) {
  process.stderr.write(`${result.error}\n`);
  process.exit(1);
}
// No status: a signal ended it (out of memory, a crash), which is not a success.
process.exit(result.status ?? 1);
