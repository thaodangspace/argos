/**
 * Argos v2 Phase 3 E2E feasibility probe: deterministic TypeScript replay.
 *
 * Runs only through the separate E2E project:
 *   npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/replay-probe.test.ts
 *
 * Every run uses an isolated temporary home. The workflow is really compiled by the Phase 1 pinned
 * TypeScript compiler and really evaluated inside the Phase 1 supervised helper from frozen bytes
 * at every durable wait; no simulated operation trace substitutes for that evaluation. No v1 state,
 * real credential or external executor is used, and every owner/helper/tree and temp home is cleaned.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { REVIEW_INPUT, TEST_SDK_TYPES } from "./probes/fixtures.js";
import {
  CAUGHT_FAILURE_SOURCE,
  DIRECT_ASYNC_API_SOURCE,
  FLOATING_PROMISE_SOURCE,
  FRONTIER_MISMATCH_SOURCE,
  FRONTIER_ORIGINAL_SOURCE,
  MUTATED_SOURCES,
  NATIVE_RACE_SOURCE,
  NESTED_FANOUT_SOURCE,
  PARALLEL_FAILURE_SOURCE,
  opKey,
  POLICY_UNCAUGHT_SOURCE,
  REPLAY_SDK_RUNTIME_SOURCE,
  RETRY_SOURCE,
  REVIEW_WORKFLOW_SOURCE,
  SHARED_MUTATION_SOURCE,
  UNCAUGHT_MISMATCH_SOURCE,
  UNSUPPORTED_CLOSURE_SOURCE,
  caughtFailureScript,
  floatingScript,
  frontierOriginalScript,
  nestedScript,
  parallelFailureScript,
  policyScript,
  retryScript,
  reviewScript,
  validateReplaySource,
} from "./probes/branch-cases.js";
import { runIsolatedProbe, type CompileValue, type EvalValue } from "./probes/supervised.js";
import {
  type ReplayAdmitInput,
  type ReplayEvaluator,
  type ReplayHistoryEntry,
  type ReplayHost,
  type ReplayScript,
  openReplayHost,
  readReplayLedger,
} from "./probes/replay.js";
import { createNamedBarriers, spawnOwnerProcess, type OwnerProcess } from "./probes/barrier.js";

const tempHomes: string[] = [];
const openHosts = new Set<ReplayHost>();
const owners = new Set<OwnerProcess>();
const compiledSources = new Map<string, string>();
const probesDir = dirname(fileURLToPath(import.meta.url)) + "/probes";
const repoRoot = resolve(probesDir, "../../../../../..");

function makeTempHome(prefix = "argos-v2-replay-"): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  tempHomes.push(directory);
  return directory;
}

async function compileSource(source: string): Promise<string> {
  const cached = compiledSources.get(source);
  if (cached !== undefined) return cached;
  const result = await runIsolatedProbe<CompileValue>("compile", {
    source,
    sdkTypes: TEST_SDK_TYPES,
  });
  if (!result.ok || result.value === undefined) {
    throw new Error(
      `compile failed: ${String(result.error?.code)}: ${String(result.error?.message)} ` +
        `${(result.error?.diagnostics ?? []).join("; ")}`,
    );
  }
  compiledSources.set(source, result.value.compiled);
  return result.value.compiled;
}

function makeEvaluator(): { readonly evaluator: ReplayEvaluator; readonly requests: string[] } {
  const requests: string[] = [];
  const evaluator: ReplayEvaluator = async (request) => {
    requests.push(request.compiled);
    const result = await runIsolatedProbe<EvalValue>("eval", {
      compiled: request.compiled,
      sdkRuntime: request.sdkRuntime,
      input: request.input,
      scripted: request.scripted as Record<string, unknown>,
      limits: { timeoutMs: 1_000 },
    });
    if (!result.ok) {
      return { ok: false, error: { code: result.error?.code ?? "evaluation_failed", message: result.error?.message ?? "eval failed" } };
    }
    const value = result.value;
    return {
      ok: true,
      value: value !== null && typeof value === "object" && "value" in value ? value.value : undefined,
    };
  };
  return { evaluator, requests };
}

async function openHost(
  home: string,
  evaluator: ReplayEvaluator,
  hooks?: Parameters<typeof openReplayHost>[0]["hooks"],
): Promise<ReplayHost> {
  const host = await openReplayHost({ home, evaluator, ...(hooks === undefined ? {} : { hooks }) });
  openHosts.add(host);
  return host;
}

async function closeHost(host: ReplayHost): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

function makeArtifact(compiled: string, input: unknown) {
  return {
    compiled,
    sdkRuntime: REPLAY_SDK_RUNTIME_SOURCE,
    input: input as never,
  };
}

function makeAdmit(
  runId: string,
  compiled: string,
  script: ReplayScript,
  input: unknown = REVIEW_INPUT,
  seedHistory?: readonly ReplayHistoryEntry[],
): ReplayAdmitInput {
  return {
    runId,
    requestId: `req-${runId}`,
    artifact: makeArtifact(compiled, input),
    script,
    ...(seedHistory === undefined ? {} : { seedHistory }),
  };
}

function normalizedHistory(history: readonly ReplayHistoryEntry[]): unknown[] {
  return [...history]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((entry) => ({
      key: entry.key,
      branchPath: entry.branchPath,
      ordinal: entry.ordinal,
      kind: entry.kind,
      schemaCanonical: entry.schemaCanonical,
      schemaDigest: entry.schemaDigest,
      argCanonical: entry.argCanonical,
      argDigest: entry.argDigest,
      branchCount: entry.branchCount,
      concurrency: entry.concurrency,
      status: entry.status,
      attempt: entry.attempt,
      attempts: entry.attempts,
      launchIds: entry.launchIds,
      result: entry.result,
      failure: entry.failure,
      attemptFailures: entry.attemptFailures,
    }));
}

function ownerEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    TMPDIR: tmpdir(),
    PATH: process.env["PATH"] ?? "",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    NODE_NO_WARNINGS: "1",
  };
}

function writeOwnerBootstrap(home: string): string {
  const bootstrapPath = join(home, "owner-bootstrap.mjs");
  const replayUrl = pathToFileURL(join(probesDir, "replay.ts")).href;
  const supervisedUrl = pathToFileURL(join(probesDir, "supervised.ts")).href;
  writeFileSync(
    bootstrapPath,
    [
      `import { runReplayOwnerMain } from ${JSON.stringify(replayUrl)};`,
      `import { runIsolatedProbe } from ${JSON.stringify(supervisedUrl)};`,
      "const evaluator = async (request) => {",
      '  const result = await runIsolatedProbe("eval", request);',
      "  if (!result.ok) return { ok: false, error: result.error };",
      "  const value = result.value;",
      "  return {",
      "    ok: true,",
      "    value: value && typeof value === \"object\" ? value.value : undefined,",
      "    calls: value && value.calls,",
      "  };",
      "};",
      "await runReplayOwnerMain(process.argv.slice(2), { evaluator });",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return bootstrapPath;
}

afterEach(async () => {
  for (const host of [...openHosts]) {
    try {
      await host.close();
    } catch {
      // A failed assertion can leave a host open; the temp tree is removed below.
    }
  }
  openHosts.clear();
  for (const owner of [...owners]) {
    try {
      await owner.killOwner();
    } catch {
      // Already exited.
    }
  }
  owners.clear();
  while (tempHomes.length > 0) {
    const directory = tempHomes.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("v2 Phase 3 deterministic TypeScript replay", () => {
  it(
    "replays the §2 goal capture, nested review fan-out and gate with canonical identity and digests",
    async () => {
      const validation = validateReplaySource(REVIEW_WORKFLOW_SOURCE);
      expect(validation).toEqual({ ok: true });
      const compiled = await compileSource(REVIEW_WORKFLOW_SOURCE);
      const home = makeTempHome();
      const { evaluator, requests } = makeEvaluator();
      const host = await openHost(home, evaluator);
      const runId = "run-review";
      const script = reviewScript(runId, "blocked");
      await host.admit(makeAdmit(runId, compiled, script));
      host.resume();
      const terminal = await host.waitForTerminal(runId);
      const expected = {
        result: "accept",
        reviews: [
          { blocked: false, summary: "auth checks look sound" },
          { blocked: true, summary: "session fixation risk" },
          { blocked: false, summary: "errors are surfaced" },
        ],
      };
      expect(terminal.outcomeStatus).toBe("completed");
      expect(terminal.outcomeResult).toEqual(expected);
      expect(terminal.terminal).toEqual({ kind: "completed", result: expected, failure: null });

      const doc = await host.snapshotDoc(runId);
      expect(doc).toBeDefined();
      if (doc === undefined) return;
      expect(doc.artifact.compiled).toBe(compiled);
      expect(doc.artifact.compiled).toContain("workflow");
      expect(doc.history.map((entry) => entry.key)).toEqual([
        opKey(runId, "", 0),
        opKey(runId, "", 1),
        opKey(runId, "1.0", 0),
        opKey(runId, "1.1", 0),
        opKey(runId, "1.2", 0),
        opKey(runId, "", 2),
      ]);
      const planner = doc.history[0]!;
      const parallel = doc.history[1]!;
      const reviewer = doc.history[2]!;
      const gate = doc.history[5]!;
      expect(planner.kind).toBe("agent");
      expect(planner.argCanonical).toBe('{"prompt":"Review the login flow","role":"planner"}');
      expect(planner.schemaDigest).toMatch(/^[0-9a-f]{64}$/u);
      expect(planner.argDigest).toMatch(/^[0-9a-f]{64}$/u);
      expect(parallel.kind).toBe("parallel");
      expect(parallel.branchCount).toBe(3);
      expect(parallel.concurrency).toBe(3);
      expect(reviewer.branchPath).toBe("1.0");
      expect(reviewer.ordinal).toBe(0);
      expect(reviewer.argCanonical).toContain("Review auth for: Review the login flow");
      expect(gate.kind).toBe("gate");
      expect(gate.branchPath).toBe("");
      expect(gate.ordinal).toBe(2);
      expect(gate.argCanonical).toContain('"choices":["accept","reject"]');
      expect(doc.history.every((entry) => entry.status === "settled")).toBe(true);
      expect(doc.reservations.activeWorkers).toBe(0);

      // Every evaluation received the frozen compiled bytes (a fresh isolated process per wait).
      expect(requests.length).toBeGreaterThan(1);
      expect(requests.every((entry) => entry === compiled)).toBe(true);

      const ledger = readReplayLedger(home);
      expect(ledger.launches.map((entry) => entry.launchId).sort()).toEqual(
        [
          `${opKey(runId, "", 0)}#1`,
          `${opKey(runId, "1.0", 0)}#1`,
          `${opKey(runId, "1.1", 0)}#1`,
          `${opKey(runId, "1.2", 0)}#1`,
          `${opKey(runId, "", 2)}#1`,
        ].sort(),
      );
      expect(new Set(ledger.launches.map((entry) => entry.launchId)).size).toBe(5);
      const inspected = await host.inspect(runId);
      expect(inspected.rootTasks).toBe(1);
      expect(inspected.childTasks).toBe(5);
      expect(inspected.totalTasks).toBe(6);
      expect(inspected.liveTasks).toBe(0);
      await closeHost(host);
    },
    90_000,
  );

  it(
    "replays nested fan-out branch paths and empty fan-out with zero worker launches",
    async () => {
      expect(validateReplaySource(NESTED_FANOUT_SOURCE)).toEqual({ ok: true });
      const nestedCompiled = await compileSource(NESTED_FANOUT_SOURCE);
      const home = makeTempHome();
      const { evaluator } = makeEvaluator();
      const host = await openHost(home, evaluator);
      const runId = "run-nested";
      await host.admit(makeAdmit(runId, nestedCompiled, nestedScript(runId), { goal: "Review the login flow" }));
      host.resume();
      const terminal = await host.waitForTerminal(runId);
      const expected = {
        rows: [
          { area: "auth", checks: [{ ok: true }, { ok: false }] },
          { area: "session", checks: [{ ok: true }, { ok: true }] },
        ],
      };
      expect(terminal.outcomeStatus).toBe("completed");
      expect(terminal.outcomeResult).toEqual(expected);
      const doc = await host.snapshotDoc(runId);
      expect(doc).toBeDefined();
      if (doc === undefined) return;
      const keys = doc.history.map((entry) => entry.key);
      expect(keys).toContain(opKey(runId, "1.0/0.0", 0));
      expect(keys).toContain(opKey(runId, "1.0/0.1", 0));
      expect(keys).toContain(opKey(runId, "1.1/0.0", 0));
      expect(keys).toContain(opKey(runId, "1.1/0.1", 0));
      expect(doc.history.find((entry) => entry.key === opKey(runId, "1.0/0.0", 0))?.branchPath).toBe("1.0/0.0");
      const ledger = readReplayLedger(home);
      expect(ledger.launches).toHaveLength(5);
      expect(new Set(ledger.launches.map((entry) => entry.launchId)).size).toBe(5);
      const inspected = await host.inspect(runId);
      expect(inspected.childTasks).toBe(5);
      await closeHost(host);

      const reviewCompiled = await compileSource(REVIEW_WORKFLOW_SOURCE);
      const emptyHome = makeTempHome();
      const emptyEvaluator = makeEvaluator();
      const emptyHost = await openHost(emptyHome, emptyEvaluator.evaluator);
      const emptyRunId = "run-empty";
      const emptyScript = reviewScript(emptyRunId, "empty");
      await emptyHost.admit(makeAdmit(emptyRunId, reviewCompiled, emptyScript));
      emptyHost.resume();
      const emptyTerminal = await emptyHost.waitForTerminal(emptyRunId);
      expect(emptyTerminal.outcomeStatus).toBe("completed");
      expect(emptyTerminal.outcomeResult).toEqual({ result: "clear", reviews: [] });
      const emptyDoc = await emptyHost.snapshotDoc(emptyRunId);
      expect(emptyDoc?.history.map((entry) => entry.key)).toEqual([
        opKey(emptyRunId, "", 0),
        opKey(emptyRunId, "", 1),
      ]);
      expect(emptyDoc?.history[1]?.branchCount).toBe(0);
      expect(emptyDoc?.history[1]?.concurrency).toBe(0);
      const emptyLedger = readReplayLedger(emptyHome);
      expect(emptyLedger.launches.map((entry) => entry.launchId)).toEqual([`${opKey(emptyRunId, "", 0)}#1`]);
      expect((await emptyHost.inspect(emptyRunId)).childTasks).toBe(1);
      await closeHost(emptyHost);
    },
    90_000,
  );

  it(
    "replays caught typed failures and retries a confirmed failure with a fresh stable launch id",
    async () => {
      expect(validateReplaySource(CAUGHT_FAILURE_SOURCE)).toEqual({ ok: true });
      const caughtCompiled = await compileSource(CAUGHT_FAILURE_SOURCE);
      const home = makeTempHome();
      const { evaluator } = makeEvaluator();
      const host = await openHost(home, evaluator);
      const runId = "run-caught";
      await host.admit(makeAdmit(runId, caughtCompiled, caughtFailureScript(runId), {}));
      host.resume();
      const terminal = await host.waitForTerminal(runId);
      expect(terminal.outcomeStatus).toBe("completed");
      expect(terminal.outcomeResult).toEqual({ recovered: true, code: "step_failed", value: 7 });
      const doc = await host.snapshotDoc(runId);
      expect(doc).toBeDefined();
      if (doc === undefined) return;
      expect(doc.history[0]?.status).toBe("failed");
      expect(doc.history[0]?.failure).toEqual({ code: "step_failed", message: "boom" });
      expect(doc.history[1]?.status).toBe("settled");
      expect(doc.history[1]?.result).toEqual({ value: 7 });
      expect(readReplayLedger(home).launches).toHaveLength(2);
      await closeHost(host);

      expect(validateReplaySource(RETRY_SOURCE)).toEqual({ ok: true });
      const retryCompiled = await compileSource(RETRY_SOURCE);
      const retryHome = makeTempHome();
      const retryEvaluator = makeEvaluator();
      const retryHost = await openHost(retryHome, retryEvaluator.evaluator);
      const retryRunId = "run-retry";
      await retryHost.admit(makeAdmit(retryRunId, retryCompiled, retryScript(retryRunId), { target: "retry-target" }));
      retryHost.resume();
      const retryTerminal = await retryHost.waitForTerminal(retryRunId);
      expect(retryTerminal.outcomeStatus).toBe("completed");
      expect(retryTerminal.outcomeResult).toEqual({ value: 9 });
      const retryDoc = await retryHost.snapshotDoc(retryRunId);
      expect(retryDoc).toBeDefined();
      if (retryDoc === undefined) return;
      expect(retryDoc.history).toHaveLength(1);
      const retried = retryDoc.history[0]!;
      expect(retried.status).toBe("settled");
      expect(retried.attempts).toBe(2);
      expect(retried.launchIds).toEqual([`${opKey(retryRunId, "", 0)}#1`, `${opKey(retryRunId, "", 0)}#2`]);
      expect(retried.attemptFailures).toEqual([
        {
          attempt: 1,
          failure: { code: "step_failed", message: "first attempt failed" },
          launchId: `${opKey(retryRunId, "", 0)}#1`,
        },
      ]);
      expect(readReplayLedger(retryHome).launches.map((entry) => entry.launchId).sort()).toEqual(
        [`${opKey(retryRunId, "", 0)}#1`, `${opKey(retryRunId, "", 0)}#2`].sort(),
      );
      expect((await retryHost.inspect(retryRunId)).childTasks).toBe(2);
      await closeHost(retryHost);

      // Reopen: a settled retry replays without another launch.
      const launchesBefore = readReplayLedger(retryHome).launches.length;
      const reopened = await openHost(retryHome, makeEvaluator().evaluator);
      reopened.resume();
      const reopenedTerminal = await reopened.waitForTerminal(retryRunId);
      expect(reopenedTerminal.outcomeResult).toEqual({ value: 9 });
      expect(readReplayLedger(retryHome).launches).toHaveLength(launchesBefore);
      await closeHost(reopened);
    },
    90_000,
  );

  it(
    "rejects shared mutation, unsupported closures, floating promises, direct async APIs and native races",
    async () => {
      expect(validateReplaySource(REVIEW_WORKFLOW_SOURCE)).toEqual({ ok: true });
      expect(validateReplaySource(NESTED_FANOUT_SOURCE)).toEqual({ ok: true });
      expect(validateReplaySource(CAUGHT_FAILURE_SOURCE)).toEqual({ ok: true });
      expect(validateReplaySource(SHARED_MUTATION_SOURCE).code).toBe("shared_mutation");
      expect(validateReplaySource(UNSUPPORTED_CLOSURE_SOURCE).code).toBe("unsupported_closure");
      expect(validateReplaySource(DIRECT_ASYNC_API_SOURCE).code).toBe("direct_async_api");
      expect(validateReplaySource(NATIVE_RACE_SOURCE).code).toBe("native_race");

      // Each refused fixture is valid TypeScript against the SDK; the refusal is policy, not a compile error.
      for (const source of [SHARED_MUTATION_SOURCE, UNSUPPORTED_CLOSURE_SOURCE, DIRECT_ASYNC_API_SOURCE, NATIVE_RACE_SOURCE]) {
        const compiled = await compileSource(source);
        expect(compiled.length).toBeGreaterThan(0);
      }

      expect(validateReplaySource(FLOATING_PROMISE_SOURCE)).toEqual({ ok: true });
      const floatingCompiled = await compileSource(FLOATING_PROMISE_SOURCE);
      const home = makeTempHome();
      const host = await openHost(home, makeEvaluator().evaluator);
      const runId = "run-floating";
      await host.admit(makeAdmit(runId, floatingCompiled, floatingScript(runId), {}));
      host.resume();
      const terminal = await host.waitForTerminal(runId);
      expect(terminal.outcomeStatus).toBe("failed");
      expect(terminal.outcomeResult).toBeNull();
      expect(terminal.terminal?.kind).toBe("failed");
      expect(terminal.terminal?.failure?.code).toBe("policy_violation");
      expect(terminal.terminal?.failure?.reason).toBe("floating_promise");
      expect(readReplayLedger(home).launches).toHaveLength(0);
      const doc = await host.snapshotDoc(runId);
      expect(doc?.history).toEqual([]);
      expect((await host.inspect(runId)).childTasks).toBe(0);
      await closeHost(host);
    },
    90_000,
  );

  it(
    "proves a policy failure is uncatchable and produces zero divergent launches",
    async () => {
      expect(validateReplaySource(POLICY_UNCAUGHT_SOURCE)).toEqual({ ok: true });
      const compiled = await compileSource(POLICY_UNCAUGHT_SOURCE);
      const home = makeTempHome();
      const host = await openHost(home, makeEvaluator().evaluator);
      const runId = "run-policy";
      await host.admit(makeAdmit(runId, compiled, policyScript(runId), {}));
      host.resume();
      const terminal = await host.waitForTerminal(runId);
      expect(terminal.outcomeStatus).toBe("failed");
      expect(terminal.outcomeResult).toBeNull();
      expect(terminal.terminal?.kind).toBe("failed");
      expect(terminal.terminal?.failure?.code).toBe("policy_violation");
      expect(terminal.terminal?.failure?.reason).toBe("role_denied");
      // The workflow's try/catch did not produce `{ caught: true }`; the run never completed.
      expect(terminal.terminal?.result).toBeNull();
      expect(readReplayLedger(home).launches).toHaveLength(0);
      const doc = await host.snapshotDoc(runId);
      expect(doc?.history).toEqual([]);
      expect((await host.inspect(runId)).childTasks).toBe(0);
      await closeHost(host);
    },
    90_000,
  );

  it(
    "detects kind, schema, argument, branch count, branch history and return-point changes before any dispatch",
    async () => {
      const originalCompiled = await compileSource(REVIEW_WORKFLOW_SOURCE);
      const originalHome = makeTempHome();
      const originalHost = await openHost(originalHome, makeEvaluator().evaluator);
      const runId = "run-mutation";
      await originalHost.admit(makeAdmit(runId, originalCompiled, reviewScript(runId, "blocked")));
      originalHost.resume();
      await originalHost.waitForTerminal(runId);
      const originalHistory = await originalHost.snapshotHistory(runId);
      expect(originalHistory).toHaveLength(6);
      await closeHost(originalHost);

      const expectedReasons: Readonly<Record<keyof typeof MUTATED_SOURCES, string>> = {
        kind: "kind",
        schema: "output_schema",
        argument: "argument",
        branchCount: "branch_count",
        branchHistory: "branch_history",
        returnPoint: "return",
      };
      for (const mutation of Object.keys(MUTATED_SOURCES) as Array<keyof typeof MUTATED_SOURCES>) {
        const source = MUTATED_SOURCES[mutation];
        expect(validateReplaySource(source), mutation).toEqual({ ok: true });
        const compiled = await compileSource(source);
        const home = makeTempHome();
        const host = await openHost(home, makeEvaluator().evaluator);
        await host.admit(makeAdmit(runId, compiled, reviewScript(runId, "blocked"), REVIEW_INPUT, originalHistory));
        host.resume();
        const terminal = await host.waitForTerminal(runId);
        expect(terminal.outcomeStatus, mutation).toBe("failed");
        expect(terminal.terminal?.kind, mutation).toBe("failed");
        expect(terminal.terminal?.failure?.code, mutation).toBe("nondeterministic_workflow");
        expect(terminal.terminal?.failure?.reason, mutation).toBe(expectedReasons[mutation]);
        expect(readReplayLedger(home).launches, mutation).toHaveLength(0);
        const doc = await host.snapshotDoc(runId);
        expect(doc?.history, mutation).toEqual(originalHistory);
        const inspected = await host.inspect(runId);
        expect(inspected.childTasks, mutation).toBe(0);
        expect(inspected.totalTasks, mutation).toBe(1);
        await closeHost(host);
      }

      // A replay mismatch inside try/catch is still uncatchable: the workflow never returns `caught`.
      expect(validateReplaySource(UNCAUGHT_MISMATCH_SOURCE)).toEqual({ ok: true });
      const uncatchableCompiled = await compileSource(UNCAUGHT_MISMATCH_SOURCE);
      const uncatchableHome = makeTempHome();
      const uncatchableHost = await openHost(uncatchableHome, makeEvaluator().evaluator);
      await uncatchableHost.admit(
        makeAdmit(runId, uncatchableCompiled, reviewScript(runId, "blocked"), REVIEW_INPUT, originalHistory),
      );
      uncatchableHost.resume();
      const uncatchableTerminal = await uncatchableHost.waitForTerminal(runId);
      expect(uncatchableTerminal.outcomeStatus).toBe("failed");
      expect(uncatchableTerminal.terminal?.failure?.code).toBe("nondeterministic_workflow");
      expect(uncatchableTerminal.terminal?.failure?.reason).toBe("argument");
      expect(uncatchableTerminal.terminal?.result).toBeNull();
      expect(readReplayLedger(uncatchableHome).launches).toHaveLength(0);
      await closeHost(uncatchableHost);

      // A mismatch in one branch must suppress a new command already discovered in another branch.
      const frontierRunId = "run-frontier";
      const originalFrontierCompiled = await compileSource(FRONTIER_ORIGINAL_SOURCE);
      const frontierOriginalHome = makeTempHome();
      const frontierOriginalHost = await openHost(frontierOriginalHome, makeEvaluator().evaluator);
      await frontierOriginalHost.admit(
        makeAdmit(frontierRunId, originalFrontierCompiled, frontierOriginalScript(frontierRunId), { items: ["a", "b"] }),
      );
      frontierOriginalHost.resume();
      const frontierOriginalTerminal = await frontierOriginalHost.waitForTerminal(frontierRunId);
      expect(frontierOriginalTerminal.outcomeResult).toEqual({
        results: [{ blocked: false }, { blocked: true }],
      });
      const frontierHistory = await frontierOriginalHost.snapshotHistory(frontierRunId);
      await closeHost(frontierOriginalHost);

      const frontierMismatchCompiled = await compileSource(FRONTIER_MISMATCH_SOURCE);
      const frontierHome = makeTempHome();
      const frontierHost = await openHost(frontierHome, makeEvaluator().evaluator);
      await frontierHost.admit(
        makeAdmit(frontierRunId, frontierMismatchCompiled, frontierOriginalScript(frontierRunId), { items: ["a", "b"] }, frontierHistory),
      );
      frontierHost.resume();
      const frontierTerminal = await frontierHost.waitForTerminal(frontierRunId);
      expect(frontierTerminal.outcomeStatus).toBe("failed");
      expect(frontierTerminal.terminal?.failure?.code).toBe("nondeterministic_workflow");
      expect(frontierTerminal.terminal?.failure?.reason).toBe("argument");
      expect(readReplayLedger(frontierHome).launches).toHaveLength(0);
      const frontierDoc = await frontierHost.snapshotDoc(frontierRunId);
      expect(frontierDoc?.history).toEqual(frontierHistory);
      expect((await frontierHost.inspect(frontierRunId)).childTasks).toBe(0);
      await closeHost(frontierHost);
    },
    120_000,
  );

  it(
    "replays typed failures identically for uninterrupted index order and reverse order across real process death",
    async () => {
      const compiled = await compileSource(PARALLEL_FAILURE_SOURCE);
      expect(validateReplaySource(PARALLEL_FAILURE_SOURCE)).toEqual({ ok: true });
      const runId = "run-reverse-failure";
      const input = { items: ["one", "two"] };
      const keys = [opKey(runId, "0.0", 0), opKey(runId, "0.1", 0)];

      const baselineHome = makeTempHome();
      const baselineBarrier = createNamedBarriers();
      const baselineHost = await openHost(baselineHome, makeEvaluator().evaluator, {
        beforeChildCommit: async (child) => {
          if (keys.includes(child.key)) await baselineBarrier.arrive(`before:${child.key}`);
        },
        afterChildCommit: async (child) => {
          if (keys.includes(child.key)) await baselineBarrier.arrive(`after:${child.key}`);
        },
      });
      await baselineHost.admit(makeAdmit(runId, compiled, parallelFailureScript(runId, false), input));
      baselineHost.resume();
      for (const key of keys) {
        await baselineBarrier.waitFor(`before:${key}`);
        baselineBarrier.release(`before:${key}`);
        await baselineBarrier.waitFor(`after:${key}`);
        baselineBarrier.release(`after:${key}`);
      }
      const baselineTerminal = await baselineHost.waitForTerminal(runId);
      expect(baselineTerminal.outcomeStatus).toBe("failed");
      expect(baselineTerminal.terminal?.kind).toBe("failed");
      expect(baselineTerminal.terminal?.failure).toEqual({
        code: "step_failed",
        message: "worker failed",
        reason: null,
      });
      const baselineDoc = await baselineHost.snapshotDoc(runId);
      expect(baselineDoc).toBeDefined();
      if (baselineDoc === undefined) return;
      const baselineHistory = normalizedHistory(baselineDoc.history);
      const baselineLedger = readReplayLedger(baselineHome);
      await closeHost(baselineHost);

      const reverseHome = makeTempHome();
      const reverseAdmit = makeAdmit(runId, compiled, parallelFailureScript(runId, true), input);
      writeFileSync(join(reverseHome, "replay-config.json"), JSON.stringify({ admit: reverseAdmit }), { mode: 0o600 });
      const bootstrapPath = writeOwnerBootstrap(reverseHome);
      const owner = spawnOwnerProcess({
        entryPath: bootstrapPath,
        args: ["--home", reverseHome],
        env: ownerEnvironment(reverseHome),
        cwd: repoRoot,
      });
      owners.add(owner);
      await owner.waitForBarrier("after-dispatch");
      const exited = await owner.killOwner();
      expect(exited.signal).toBe("SIGKILL");

      const reverseBarrier = createNamedBarriers();
      const reverseKeys = [...keys].reverse();
      const reverseHost = await openHost(reverseHome, makeEvaluator().evaluator, {
        beforeChildCommit: async (child) => {
          if (reverseKeys.includes(child.key)) await reverseBarrier.arrive(`before:${child.key}`);
        },
        afterChildCommit: async (child) => {
          if (reverseKeys.includes(child.key)) await reverseBarrier.arrive(`after:${child.key}`);
        },
      });
      reverseHost.resume();
      for (const key of reverseKeys) {
        await reverseBarrier.waitFor(`before:${key}`);
        reverseBarrier.release(`before:${key}`);
        await reverseBarrier.waitFor(`after:${key}`);
        reverseBarrier.release(`after:${key}`);
      }
      const reverseTerminal = await reverseHost.waitForTerminal(runId);
      expect(reverseTerminal.outcomeStatus).toBe("failed");
      expect(reverseTerminal.terminal?.failure).toEqual(baselineTerminal.terminal?.failure);
      const reverseDoc = await reverseHost.snapshotDoc(runId);
      expect(reverseDoc).toBeDefined();
      if (reverseDoc === undefined) return;
      expect(normalizedHistory(reverseDoc.history)).toEqual(baselineHistory);
      const reverseLedger = readReplayLedger(reverseHome);
      expect(reverseLedger.launches.map((entry) => entry.launchId).sort()).toEqual(
        baselineLedger.launches.map((entry) => entry.launchId).sort(),
      );
      expect(reverseLedger.launches).toHaveLength(2);
      expect(
        reverseLedger.completions
          .filter((entry) => keys.includes(entry.key))
          .map((entry) => entry.key),
      ).toEqual(reverseKeys);
      await closeHost(reverseHost);
    },
    120_000,
  );

  it(
    "matches uninterrupted history and launch counts with reverse completion order across real process death",
    async () => {
      const compiled = await compileSource(REVIEW_WORKFLOW_SOURCE);
      const runId = "run-reverse";
      const baselineHome = makeTempHome();
      const baselineBarrier = createNamedBarriers();
      const baselineBranchKeys = [
        opKey(runId, "1.0", 0),
        opKey(runId, "1.1", 0),
        opKey(runId, "1.2", 0),
      ];
      const baselineEvents: Array<{ kind: string; commandCount: number; pendingCount: number }> = [];
      const baselineEvaluator = makeEvaluator();
      const baselineHost = await openHost(baselineHome, baselineEvaluator.evaluator, {
        afterEvaluate: (info) => {
          baselineEvents.push({ kind: info.kind, commandCount: info.commandCount, pendingCount: info.pendingCount });
        },
        beforeChildCommit: async (input) => {
          if (input.attempt === 1 && baselineBranchKeys.includes(input.key)) {
            await baselineBarrier.arrive(`before:${input.key}`);
          }
        },
        afterChildCommit: async (input) => {
          if (input.attempt === 1 && baselineBranchKeys.includes(input.key)) {
            await baselineBarrier.arrive(`after:${input.key}`);
          }
        },
      });
      await baselineHost.admit(makeAdmit(runId, compiled, reviewScript(runId, "blocked", false)));
      baselineHost.resume();
      for (const key of baselineBranchKeys) {
        await baselineBarrier.waitFor(`before:${key}`);
        baselineBarrier.release(`before:${key}`);
        await baselineBarrier.waitFor(`after:${key}`);
        baselineBarrier.release(`after:${key}`);
      }
      const baselineTerminal = await baselineHost.waitForTerminal(runId);
      expect(baselineTerminal.outcomeStatus).toBe("completed");
      const expectedResult = {
        result: "accept",
        reviews: [
          { blocked: false, summary: "auth checks look sound" },
          { blocked: true, summary: "session fixation risk" },
          { blocked: false, summary: "errors are surfaced" },
        ],
      };
      expect(baselineTerminal.outcomeResult).toEqual(expectedResult);
      const baselineDoc = await baselineHost.snapshotDoc(runId);
      expect(baselineDoc).toBeDefined();
      if (baselineDoc === undefined) return;
      const baselineHistory = normalizedHistory(baselineDoc.history);
      const baselineLedger = readReplayLedger(baselineHome);
      const baselineInspected = await baselineHost.inspect(runId);
      await closeHost(baselineHost);

      // Reverse-order run: a separate owner process admits and dispatches all branches, then is
      // SIGKILLed at a named barrier before any branch commit. The reopened host completes the
      // branches in reverse index order across that real process death.
      const reverseHome = makeTempHome();
      const reverseScript = reviewScript(runId, "blocked", true);
      const reverseAdmit = makeAdmit(runId, compiled, reverseScript);
      writeFileSync(join(reverseHome, "replay-config.json"), JSON.stringify({ admit: reverseAdmit }), { mode: 0o600 });
      const bootstrapPath = writeOwnerBootstrap(reverseHome);
      const owner = spawnOwnerProcess({
        entryPath: bootstrapPath,
        args: ["--home", reverseHome],
        env: ownerEnvironment(reverseHome),
        cwd: repoRoot,
      });
      owners.add(owner);
      await owner.waitForBarrier("after-dispatch");
      const exited = await owner.killOwner();
      expect(exited.signal).toBe("SIGKILL");
      expect(owner.stderr()).not.toContain("[v2-replay-owner]");

      const reverseBarrier = createNamedBarriers();
      const reverseBranchKeys = [
        opKey(runId, "1.2", 0),
        opKey(runId, "1.1", 0),
        opKey(runId, "1.0", 0),
      ];
      const reverseEvents: Array<{ kind: string; commandCount: number; pendingCount: number }> = [];
      const reverseEvaluator = makeEvaluator();
      const reverseHost = await openHost(reverseHome, reverseEvaluator.evaluator, {
        afterEvaluate: (info) => {
          reverseEvents.push({ kind: info.kind, commandCount: info.commandCount, pendingCount: info.pendingCount });
        },
        beforeChildCommit: async (input) => {
          if (input.attempt === 1 && reverseBranchKeys.includes(input.key)) {
            await reverseBarrier.arrive(`before:${input.key}`);
          }
        },
        afterChildCommit: async (input) => {
          if (input.attempt === 1 && reverseBranchKeys.includes(input.key)) {
            await reverseBarrier.arrive(`after:${input.key}`);
          }
        },
      });
      reverseHost.resume();
      for (const key of reverseBranchKeys) {
        await reverseBarrier.waitFor(`before:${key}`);
        reverseBarrier.release(`before:${key}`);
        await reverseBarrier.waitFor(`after:${key}`);
        reverseBarrier.release(`after:${key}`);
      }
      const reverseTerminal = await reverseHost.waitForTerminal(runId);
      expect(reverseTerminal.outcomeStatus).toBe("completed");
      expect(reverseTerminal.outcomeResult).toEqual(expectedResult);
      const reverseDoc = await reverseHost.snapshotDoc(runId);
      expect(reverseDoc).toBeDefined();
      if (reverseDoc === undefined) return;
      // Every replay evaluation used the same frozen compiled bytes.
      expect(reverseEvaluator.requests.length).toBeGreaterThan(0);
      expect(reverseEvaluator.requests.every((entry) => entry === compiled)).toBe(true);
      expect(reverseDoc.artifact.compiled).toBe(compiled);

      // Rejoin-pending replay frontier (no new commands) was exercised while branches stayed pending.
      expect(
        reverseEvents.some((event) => event.kind === "blocked" && event.commandCount === 0 && event.pendingCount > 0),
      ).toBe(true);

      // Same logical history (IDs, digests, results, failures) and same launch identities/count.
      expect(normalizedHistory(reverseDoc.history)).toEqual(baselineHistory);
      const reverseLedger = readReplayLedger(reverseHome);
      expect(reverseLedger.launches.map((entry) => entry.launchId).sort()).toEqual(
        baselineLedger.launches.map((entry) => entry.launchId).sort(),
      );
      expect(new Set(reverseLedger.launches.map((entry) => entry.launchId)).size).toBe(5);
      expect(reverseLedger.launches).toHaveLength(5);
      const reverseInspected = await reverseHost.inspect(runId);
      expect(reverseInspected.totalTasks).toBe(baselineInspected.totalTasks);
      expect(reverseInspected.childTasks).toBe(baselineInspected.childTasks);
      expect(reverseInspected.rootTasks).toBe(1);

      // Branch completion order was really reversed (index order baseline, reverse order across death).
      const baselineCompletions = baselineLedger.completions
        .filter((entry) => baselineBranchKeys.includes(entry.key))
        .map((entry) => entry.key);
      const reverseCompletions = reverseLedger.completions
        .filter((entry) => baselineBranchKeys.includes(entry.key))
        .map((entry) => entry.key);
      expect(baselineCompletions).toEqual(baselineBranchKeys);
      expect(reverseCompletions).toEqual(reverseBranchKeys);
      await closeHost(reverseHost);

      // Reopen once more: settled history replays without another launch or changed history.
      const preReopenLaunches = readReplayLedger(reverseHome).launches.length;
      const reopened = await openHost(reverseHome, makeEvaluator().evaluator);
      reopened.resume();
      const reopenedTerminal = await reopened.waitForTerminal(runId);
      expect(reopenedTerminal.outcomeResult).toEqual(expectedResult);
      expect(readReplayLedger(reverseHome).launches).toHaveLength(preReopenLaunches);
      const reopenedDoc = await reopened.snapshotDoc(runId);
      expect(normalizedHistory(reopenedDoc?.history ?? [])).toEqual(baselineHistory);
      await closeHost(reopened);
    },
    120_000,
  );
});
