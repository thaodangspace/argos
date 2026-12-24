import { defineConfig } from "vitest/config";

/**
 * Argos v2 end-to-end suite: spawns the built public CLI and isolated helpers against fresh private
 * homes, deterministic fakes and named barriers. It also runs the publication/entry suites that
 * spawn subprocesses and the hc client suite that opens a real Unix socket, so `npm test` stays
 * fast and process-free; `npm run test:e2e` builds first and then runs only this project.
 */
export default defineConfig({
  test: {
    name: "e2e",
    environment: "node",
    include: [
      "packages/core/test/e2e/**/*.test.ts",
      "packages/core/test/hc/client.test.ts",
      "packages/cli/test/publish.test.ts",
      "packages/cli/test/entry.test.ts",
    ],
    // Real processes and SQLite: never run files in parallel, and give each scenario a bounded but
    // generous budget.
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 30_000,
  },
});
