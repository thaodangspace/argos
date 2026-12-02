/**
 * Rex adapter surface (`@thaodangspace/argos-core/rex`).
 *
 * Like `@thaodangspace/argos-core/paseo` and `@thaodangspace/argos-core/hc`, this is a separate
 * subpath so a process opts in explicitly: only `argos serve` may import it (the CLI, the web UI,
 * and the plugin may not — `packages/cli/test/import-graph.test.ts` keeps that closed). The port
 * types are pure data; `client.ts` is the only module that opens a socket, `catalog.ts` is the only
 * one that reads the agent directory, and nothing here spawns a process.
 *
 * The four modules are the adapter's whole surface:
 *
 * - `port.ts` — the typed control surface and the one error table (FR4–FR8).
 * - `client.ts` — the WebSocket transport over the control endpoint (FR4–FR6).
 * - `catalog.ts` — `$ARGOS_HOME/rex/agents/*.json` → `rex/<name>` targets (FR9, FR12).
 * - `agent-step.ts` — the `StepExecutor` over detached Rex terminals (FR13–FR19).
 * - `fake.ts` — the deterministic port `argos serve` selects with the test-only
 *   `ARGOS_FAKE_EXECUTOR=rex`; it creates no session, opens no socket, and spawns no program.
 */

export * from "./port.js";
export * from "./client.js";
export * from "./catalog.js";
export * from "./agent-step.js";
export * from "./fake.js";
