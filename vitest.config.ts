import { defineConfig } from "vitest/config";

// On Windows, opening PowerShell takes a second or more.
const timeout = process.platform === "win32" ? 30_000 : 10_000;

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/setup.ts"],
    pool: "forks", // tests change the folder, the environment and the signals of the process
    maxWorkers: "50%",
    testTimeout: timeout,
    hookTimeout: timeout,
  },
});
