import { defineConfig } from "vitest/config";

/**
 * Phase 19 installed-distribution release suite: packs the built SDK, core and CLI tarballs,
 * installs the candidate distribution into one disposable fixture (global setup) and exercises
 * the installed `argos` executable and SDK against disposable homes, including a fake v1 sentinel
 * home. Kept separate from `npm test` and `npm run test:e2e` so automatic unit/E2E suites never
 * pack or install packages; run it explicitly with `npm run test:v2:release`.
 */
export default defineConfig({
  test: {
    name: "v2-release",
    environment: "node",
    include: [
      "packages/core/test/e2e/v2/installed.test.ts",
      "packages/core/test/e2e/v2/cold-start.test.ts",
      "packages/core/test/e2e/v2/coexistence.test.ts",
    ],
    globalSetup: ["packages/core/test/e2e/v2/fixtures/release-global-setup.ts"],
    fileParallelism: false,
    testTimeout: 240_000,
    hookTimeout: 120_000,
  },
});
