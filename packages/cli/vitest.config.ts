import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "cli",
    environment: "node",
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    // Publication/entry suites spawn subprocesses and run only through `npm run test:e2e`.
    exclude: ["**/node_modules/**", "**/dist/**", "test/publish.test.ts", "test/entry.test.ts"],
    testTimeout: 30_000,
  },
});
