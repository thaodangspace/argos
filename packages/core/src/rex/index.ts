/**
 * Rex adapter surface (`@thaodangspace/argos-core/rex`).
 *
 * Like `@thaodangspace/argos-core/paseo` and `@thaodangspace/argos-core/hc`, this is a separate
 * subpath so a process opts in explicitly: only `argos serve` may import it (the CLI, the web UI,
 * and the plugin may not — `packages/cli/test/import-graph.test.ts` keeps that closed). The port
 * types are pure data; `client.ts` is the only module that opens a socket, and nothing here spawns
 * a process.
 *
 * Phase 2 adds `catalog.ts` (`$ARGOS_HOME/rex/agents/*.json` → `rex/<name>` targets, FR9) and
 * `agent-step.ts` (the `StepExecutor` over detached Rex terminals, FR13–FR19); Phase 6 adds
 * `fake.ts`, the deterministic port `argos serve` selects with the test-only
 * `ARGOS_FAKE_EXECUTOR=rex`. Both re-export from here when they land, so today's list is exactly
 * what the transport phase owns.
 */

export * from "./port.js";
export * from "./client.js";
