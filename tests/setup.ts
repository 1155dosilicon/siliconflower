import { afterAll, expect } from "vitest";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyNetworkSettings } from "../src/network.js";

declare module "vitest" {
  interface Matchers<T = any> {
    toStartWith(prefix: string): T;
  }
}

applyNetworkSettings();

const testDataDir = join(tmpdir(), `.siliconflower-tests-${process.pid}`);
process.env.SILICONFLOWER_DATA_DIR = testDataDir;

expect.extend({
  toStartWith: (received: unknown, prefix: string) => ({
    pass: typeof received === "string" && received.startsWith(prefix),
    message: () => `esperava um texto começando com ${JSON.stringify(prefix)}, veio ${JSON.stringify(received)}`,
  }),
});

afterAll(async () => {
  await rm(testDataDir, { recursive: true, force: true }).catch(() => {});
});
