import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "core",
    environment: "node",
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    // Real helper, process, socket and kill/restart suites live under E2E and run only through
    // `npm run test:e2e`; `npm test` stays fast and process-free.
    exclude: ["**/node_modules/**", "**/dist/**", "test/e2e/**", "test/hc/client.test.ts"],
    testTimeout: 15_000,
  },
});
