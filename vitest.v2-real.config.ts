import { defineConfig } from "vitest/config";

/**
 * Opt-in Phase 11 real-adapter suite. Operator-provisioned `hc` 0.1.23 must exist; a missing
 * prerequisite fails the run. Kept separate from `npm test` and `npm run test:e2e` so only
 * explicit `npm run test:v2:hc` runs against a real isolated core and fresh temporary data.
 */
export default defineConfig({
  test: {
    name: "v2-real",
    environment: "node",
    include: ["packages/core/test/e2e/v2/*.real.ts"],
    fileParallelism: false,
    testTimeout: 240_000,
    hookTimeout: 30_000,
  },
});
