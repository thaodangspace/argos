/**
 * Phase 5 checkout recovery and cleanup-before-release tests (process-free).
 *
 * Exercises W08-W11 behavior with deterministic in-process doubles and an independent
 * launch/stop ledger: proven pre-launch refusal, ambiguous adoption retention, durable outcome
 * without verified stop across reopen, verified stop + durable outcome settlement/replay,
 * writer inspection holds for invalid output/timeout/resume, delayed stop after cancellation and
 * stale cleanup callbacks. No real process, Git, socket, network, home or external executor is
 * used.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import { PINNED_COMPILER_VERSION, PINNED_SDK_VERSION } from "../../src/v2/evaluator/compiler.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import { createHcWorkerAdapter } from "../../src/v2/adapters/hc.js";
import { encodeFramedStructuredResult } from "../../src/v2/adapters/result.js";
import { HcKindError, type HcTemplate } from "../../src/hc/port.js";
import { createFakeHcPort } from "./fakes/hc.js";
import { V2Host, type V2Clock, type V2HostOptions } from "../../src/v2/durable/host.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import type {
  ReplayConsumedEntry,
  ReplayOutcome,
} from "../../src/v2/evaluator/bridge.js";
import {
  CHECKOUT_IDENTITY_VERSION,
  type CheckoutIdentitySnapshot,
  type CheckoutResolver,
} from "../../src/v2/platform/checkout.js";
import type {
  WorkerAdapterCapabilities,
  WorkerAdoptionResult,
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
  WorkerAttemptOutcome,
  WorkerCleanupContext,
  WorkerCleanupResult,
  WorkerHandle,
  WorkerLaunchResult,
  WorkerStatusResult,
} from "../../src/v2/adapters/port.js";
import type { WorkerWriteMode } from "../../src/v2/policy.js";
import type { V2HistoryDocumentValue } from "../../src/v2/durable/documents.js";

const NOW = 1_700_000_000_000;
const SOURCE = "export default {};\n";
const INPUT_SCHEMA = { kind: "object" as const, shape: { write: { kind: "string" as const }, caught: { kind: "boolean" as const } } };
const OUTPUT_SCHEMA = { kind: "string" as const };
const VERSIONS = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: process.version,
};
const HC_TEMPLATE: HcTemplate = {
  name: "claude",
  description: "",
  command: "claude",
  error: null,
};
const HC_OK_RESULT = encodeFramedStructuredResult(JSON.stringify("ok"));

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

afterEach(async () => {
  for (const host of [...openHosts]) {
    openHosts.delete(host);
    try {
      await host.close();
    } catch {
      // Best effort cleanup after a failed assertion.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempBase(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-recovery-")));
  tempDirs.push(base);
  chmodSync(base, 0o700);
  return base;
}

function makeDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function defaultRootIdFor(key: string): string {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `2:${String(hash >>> 0)}`;
}

function gitIdentity(projectRoot: string, key: string, rootId = defaultRootIdFor(key)): CheckoutIdentitySnapshot {
  return {
    version: CHECKOUT_IDENTITY_VERSION,
    kind: "git-worktree",
    key,
    projectId: `1:${String(projectRoot.length)}`,
    rootId,
    gitDir: `${key}/.git`,
    gitDirId: "3:3",
  };
}

function resolverFor(map: ReadonlyMap<string, string>): CheckoutResolver {
  return (projectRoot) => {
    const key = map.get(projectRoot);
    if (key !== undefined) return { ok: true, identity: gitIdentity(projectRoot, key) };
    return { ok: true, identity: gitIdentity(projectRoot, projectRoot) };
  };
}

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly projectA: string;
  readonly projectB: string;
}

function makeFixture(
  write: WorkerWriteMode = "shared-checkout",
  limits: Partial<typeof V2_PROPOSED_LIMITS> = {},
): Fixture {
  const base = makeTempBase();
  const home = makeDir(join(base, "home"));
  const projectA = makeDir(join(base, "project-a"));
  const projectB = makeDir(join(base, "project-b"));
  writePolicy({ base, home, projectA, projectB }, write, limits);
  return { base, home, projectA, projectB };
}

function writePolicy(
  fixture: Fixture,
  write: WorkerWriteMode = "shared-checkout",
  limits: Partial<typeof V2_PROPOSED_LIMITS> = {},
): void {
  const policy = {
    version: 1,
    allowedProjectRoots: [fixture.base],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS, ...limits },
  };
  const path = join(fixture.home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function artifactProvider() {
  return async () =>
    createArtifactEnvelope({
      source: SOURCE,
      compiled: '"use strict";exports.default={};',
      inputSchema: INPUT_SCHEMA,
      versions: VERSIONS,
    });
}

function traceOf(entry: V2EvaluateRequest["history"][number]): ReplayConsumedEntry {
  return {
    key: entry.key,
    branchPath: entry.branchPath,
    ordinal: entry.ordinal,
    kind: entry.kind,
    args: JSON.parse(entry.argCanonical) as ReplayConsumedEntry["args"],
    schema:
      entry.schemaCanonical === null
        ? null
        : (JSON.parse(entry.schemaCanonical) as ReplayConsumedEntry["schema"]),
  };
}

function evaluateResult(request: V2EvaluateRequest, outcome: ReplayOutcome): V2EvaluateResult {
  return {
    ok: true,
    invocationId: request.invocationId,
    runId: request.runId,
    runtimeVersion: VERSIONS.runtime,
    outcome,
  };
}

/** Single-call workflow driven by frozen run input `write` and `caught`. */
function recoveryEvaluator(): V2WorkflowEvaluator {
  return async (request) => {
    const rawInput = request.input as {
      readonly write?: unknown;
      readonly caught?: unknown;
    };
    const write = rawInput.write === "read-only" ? undefined : rawInput.write;
    const caught = rawInput.caught === true;
    const entry = request.history.find(
      (candidate) => candidate.kind === "agent" && candidate.branchPath === "" && candidate.ordinal === 0,
    );
    if (entry === undefined) {
      return evaluateResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "agent",
            branchPath: "",
            ordinal: 0,
            args: {
              role: "worker",
              prompt: "Work",
              ...(write === undefined ? {} : { write }),
            } as never,
            schema: OUTPUT_SCHEMA as never,
          },
        ],
      });
    }
    const trace = traceOf(entry);
    if (entry.status === "pending") {
      return evaluateResult(request, {
        kind: "blocked",
        consumed: [trace],
        pendingKeys: [entry.key],
        commands: [],
      });
    }
    if (entry.status === "failed") {
      if (caught) {
        return evaluateResult(request, {
          kind: "complete",
          consumed: [trace],
          result: { caught: entry.failure },
        });
      }
      return evaluateResult(request, {
        kind: "operation_failure",
        consumed: [trace],
        failure: entry.failure ?? { code: "operation_failed", message: "failed" },
      });
    }
    return evaluateResult(request, { kind: "complete", consumed: [trace], result: entry.result });
  };
}

interface TerminalRecord {
  readonly request: WorkerAttemptIdentity;
  readonly address: string;
  readonly handle: WorkerHandle;
  exited: boolean;
  exitOk: boolean;
  resultOutcome: WorkerAttemptOutcome;
  removed: boolean;
}

interface RecoveryAdapterConfig {
  readonly launchMode?: (request: WorkerAttemptIdentity) => "normal" | "uncertain-created" | "uncertain-absent" | "confirmed-failed";
  readonly adoptMode?: (request: WorkerAttemptIdentity, record: TerminalRecord | undefined) => WorkerAdoptionResult;
  readonly resultOutcome?: (request: WorkerAttemptIdentity) => WorkerAttemptOutcome;
  readonly cleanupOutcome?: (record: TerminalRecord) => WorkerCleanupResult | undefined;
  readonly cleanupAsync?: (
    record: TerminalRecord,
    context: WorkerCleanupContext | undefined,
  ) => Promise<WorkerCleanupResult | undefined>;
  readonly launchGate?: (request: WorkerAttemptIdentity) => Promise<void> | undefined;
  readonly onLaunch?: (request: WorkerAttemptIdentity, projectRoot: string) => void;
  readonly onCleanup?: (record: TerminalRecord) => void;
  readonly statusMode?: (record: TerminalRecord) => WorkerStatusResult | undefined;
}

function createRecoveryAdapter(config: RecoveryAdapterConfig = {}) {
  let sequence = 0;
  const records = new Map<string, TerminalRecord>();
  const launchCalls: WorkerAttemptIdentity[] = [];
  const stops: string[] = [];
  const cleanupCalls: string[] = [];
  const blockedCleanups = new Set<string>();
  let statusCalls = 0;
  let resultCallsBeforeTerminal = 0;
  const capabilities: WorkerAdapterCapabilities = {
    executor: "hc",
    identity: "labels",
    adoption: "verified-unique",
    status: "poll",
    result: "structured-json",
    cleanup: "kill-then-remove",
    metering: "none",
    accessModes: ["read-only", "shared-checkout"],
    enforcesReadOnly: false,
    enforcesWorktreeIsolation: false,
  };
  const adapter: WorkerAttemptAdapter = {
    executor: "hc",
    routingIdentity: "c".repeat(64),
    capabilities,
    async adopt(request): Promise<WorkerAdoptionResult> {
      const record = records.get(request.launchId);
      if (config.adoptMode !== undefined) return config.adoptMode(request, record);
      if (record === undefined || record.removed) return { status: "absent" };
      return { status: "found", handle: record.handle };
    },
    async launch(request): Promise<WorkerLaunchResult> {
      launchCalls.push(request);
      const gate = config.launchGate?.(request);
      if (gate !== undefined) await gate;
      const mode = config.launchMode?.(request) ?? "normal";
      if (mode === "uncertain-absent") return { status: "uncertain", reason: "launch reply was lost" };
      sequence += 1;
      const address = `rec-term-${String(sequence)}`;
      const handle: WorkerHandle = {
        address,
        name: request.name,
        target: request.target,
        projectRoot: request.projectRoot,
      };
      const record: TerminalRecord = {
        request,
        address,
        handle,
        exited: false,
        exitOk: true,
        resultOutcome:
          config.resultOutcome?.(request) ?? { status: "settled", value: "ok" },
        removed: false,
      };
      records.set(request.launchId, record);
      config.onLaunch?.(request, request.projectRoot);
      if (mode === "confirmed-failed") {
        records.delete(request.launchId);
        return {
          status: "failed",
          failure: { code: "operation_failed", message: "confirmed pre-creation refusal" },
          confirmed: true,
          retryable: true,
        };
      }
      if (mode === "uncertain-created") {
        return { status: "uncertain", reason: "launch reply was lost after creation" };
      }
      return { status: "launched", handle };
    },
    async status(_request, handle): Promise<WorkerStatusResult> {
      statusCalls += 1;
      const record = [...records.values()].find((candidate) => candidate.address === handle.address);
      if (record === undefined) return { status: "uncertain", reason: "terminal identity is missing" };
      const override = config.statusMode?.(record);
      if (override !== undefined) return override;
      if (!record.exited) return { status: "running" };
      return {
        status: "terminal",
        exitCode: record.exitOk ? 0 : 1,
        signal: null,
        reason: record.exitOk ? "exited" : "exited_nonzero",
        protocolState: null,
        ok: record.exitOk,
      };
    },
    async result(request, handle): Promise<WorkerAttemptOutcome> {
      resultCallsBeforeTerminal += 1;
      const record = [...records.values()].find((candidate) => candidate.address === handle.address);
      if (record === undefined || !record.exited) {
        throw new Error("result read before terminal exit");
      }
      return record.resultOutcome ?? config.resultOutcome?.(request) ?? { status: "settled", value: "ok" };
    },
    async cleanup(_request, handle, context): Promise<WorkerCleanupResult> {
      const record = [...records.values()].find((candidate) => candidate.address === handle.address);
      if (record === undefined || record.removed) return { status: "absent" };
      cleanupCalls.push(record.request.launchId);
      config.onCleanup?.(record);
      if (blockedCleanups.has(record.request.launchId)) {
        return { status: "unresolved", reason: "delayed stop after cancellation" };
      }
      if (config.cleanupAsync !== undefined) {
        const asyncResult = await config.cleanupAsync(record, context);
        if (asyncResult !== undefined) return asyncResult;
      }
      const override = config.cleanupOutcome?.(record);
      if (override !== undefined) return override;
      record.removed = true;
      stops.push(record.address);
      return { status: "cleaned" };
    },
  };
  const finish = (
    launchId: string,
    outcome: WorkerAttemptOutcome = { status: "settled", value: "ok" },
    exitOk = true,
  ): void => {
    const record = records.get(launchId);
    if (record === undefined) throw new Error(`missing terminal record ${launchId}`);
    record.exited = true;
    record.exitOk = exitOk;
    record.resultOutcome = outcome;
  };
  return {
    adapter,
    records,
    launchCalls,
    stops,
    cleanupCalls,
    blockedCleanups,
    finish,
    statusCalls: () => statusCalls,
    resultCallsBeforeTerminal: () => resultCallsBeforeTerminal,
  };
}

function makeManualClock(start: number): V2Clock & { advanceTo(target: number): Promise<void> } {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void; background: boolean }>();
  return {
    now: () => now,
    setTimer(callback, delayMs, options) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: now + Math.max(0, delayMs), callback, background: options.background });
      return () => {
        timers.delete(id);
      };
    },
    async advanceTo(target: number): Promise<void> {
      now = Math.max(now, target);
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((left, right) => left[1].at - right[1].at);
        if (due.length === 0) break;
        for (const [id, timer] of due) {
          timers.delete(id);
          timer.callback();
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

function openFixtureHost(
  fixture: Fixture,
  options: {
    readonly adapter: WorkerAttemptAdapter;
    readonly resolver: CheckoutResolver;
    readonly clock?: V2Clock;
    readonly hooks?: V2HostOptions["workflowHooks"];
  },
): Promise<V2Host> {
  return V2Host.open({
    home: fixture.home,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    authenticate: () => undefined,
    artifactProvider: artifactProvider(),
    adapters: { hc: options.adapter },
    workflowEvaluator: recoveryEvaluator(),
    workerPollMs: 1,
    checkoutResolver: options.resolver,
    ...(options.hooks === undefined ? {} : { workflowHooks: options.hooks }),
  }).then((host) => {
    openHosts.add(host);
    return host;
  });
}

async function closeFixtureHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(2);
  }
}

async function waitState(
  host: V2Host,
  runId: string,
  predicate: (state: NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>) => boolean,
  label: string,
) {
  let found: NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>> | undefined;
  await waitFor(async () => {
    const state = await host.getRunState(runId);
    if (state !== undefined && predicate(state)) {
      found = state;
      return true;
    }
    return false;
  }, label);
  return found as NonNullable<typeof found>;
}

function admitRequest(
  fixture: Fixture,
  requestId: string,
  cwd: string,
  write: "read-only" | "shared-checkout",
  caught = true,
) {
  return { requestId, source: SOURCE, cwd, input: { write, caught } };
}

async function historyOf(host: V2Host, runId: string): Promise<V2HistoryDocumentValue> {
  const history = await host.getHistory(runId);
  if (history === undefined) throw new Error("history missing");
  return history;
}

describe("Phase 5 checkout recovery", () => {
  it("releases a proven pre-creation failed launch and follows normal writer retry rules", async () => {
    const fixture = makeFixture("shared-checkout", { maxAttemptsPerCall: 2 });
    const resolver = resolverFor(new Map());
    const ledger = createRecoveryAdapter({
      launchMode: (request) => (request.attempt === 1 ? "confirmed-failed" : "normal"),
    });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const admitted = await host.admit(
        admitRequest(fixture, "p5-confirmed-failed", fixture.projectA, "shared-checkout"),
      );
      await waitFor(() => ledger.records.size === 1, "second attempt launch");
      const second = [...ledger.records.values()][0] as TerminalRecord;
      expect(second.request.attempt).toBe(2);
      ledger.finish(second.request.launchId);
      const state = await waitState(host, admitted.runId, (value) => value.status === "completed", "completed");
      expect(state.result).toEqual({ value: "ok" });
      expect(ledger.launchCalls).toHaveLength(2);
      expect(ledger.stops).toHaveLength(1);
      const history = await historyOf(host, admitted.runId);
      expect(history.entries[0]).toMatchObject({ status: "settled", attempt: 2 });
      const firstAttempt = history.workerAttempts.find((attempt) => attempt.attempt === 1);
      expect(firstAttempt).toMatchObject({
        launchProvenImpossible: true,
        inspectionHold: false,
        cleanup: "done",
        checkoutHeld: false,
      });
      const secondAttempt = history.workerAttempts.find((attempt) => attempt.attempt === 2);
      expect(secondAttempt).toMatchObject({ cleanup: "done", checkoutHeld: false, stopVerified: true });
      expect(history.workerAttempts.some((attempt) => attempt.inspectionHold === true)).toBe(false);
      expect(history.reservations.activeWorkers).toBe(0);
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("retains an ambiguous writer launch as unresolved, suspends without replacement and blocks successors across reopen", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createRecoveryAdapter({
      launchMode: () => "uncertain-created",
      adoptMode: () => ({ status: "uncertain", reason: "multiple hc terminals match the frozen launch labels" }),
    });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let runId: string;
    try {
      const admitted = await host.admit(admitRequest(fixture, "p5-ambiguous", fixture.projectA, "shared-checkout"));
      runId = admitted.runId;
      const suspended = await waitState(host, admitted.runId, (value) => value.status === "suspended", "suspended");
      expect(suspended.suspensionReason).toContain("launch_uncertain");
      const history = await historyOf(host, admitted.runId);
      expect(history.workerAttempts).toHaveLength(1);
      expect(history.workerAttempts[0]).toMatchObject({
        phase: "suspended",
        cleanup: "unresolved",
        checkoutHeld: true,
        stopVerified: false,
        inspectionHold: false,
      });
      expect(history.unresolvedWorkers).toHaveLength(1);
      expect(ledger.records.size).toBe(1);

      const successor = await host.admit(
        admitRequest(fixture, "p5-ambiguous-successor", fixture.projectA, "shared-checkout"),
      );
      await waitFor(async () => (await historyOf(host, successor.runId)).entries.length === 1, "successor queued");
      await sleep(30);
      expect(ledger.launchCalls).toHaveLength(1);
      expect((await historyOf(host, successor.runId)).entries[0]).toMatchObject({
        status: "pending",
        workerReserved: false,
      });
      await closeFixtureHost(host);

      const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        await sleep(30);
        expect(ledger.launchCalls).toHaveLength(1);
        const reopenedHistory = await historyOf(reopened, runId);
        expect(reopenedHistory.workerAttempts[0]?.checkoutHeld).toBe(true);
        expect((await historyOf(reopened, successor.runId)).entries[0]).toMatchObject({
          status: "pending",
          workerReserved: false,
        });
      } finally {
        await closeFixtureHost(reopened);
      }
    } finally {
      await closeFixtureHost(host).catch(() => undefined);
    }
  });

  it("keeps ownership when a valid result exists without verified stop, then settles/replays after restart cleanup", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createRecoveryAdapter({});
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let admittedRunId = "";
    try {
      const admitted = await host.admit(admitRequest(fixture, "p5-result-no-stop", fixture.projectA, "shared-checkout"));
      admittedRunId = admitted.runId;
      await waitFor(() => ledger.records.size === 1, "launch");
      const record = [...ledger.records.values()][0] as TerminalRecord;
      ledger.blockedCleanups.add(record.request.launchId);
      ledger.finish(record.request.launchId, { status: "settled", value: "saved" });

      const completed = await waitState(host, admitted.runId, (value) => value.status === "completed", "completed");
      expect(completed.result).toEqual({ value: "saved" });
      let history = await historyOf(host, admitted.runId);
      expect(history.entries[0]).toMatchObject({ status: "settled", result: "saved" });
      expect(history.workerAttempts[0]).toMatchObject({
        phase: "settled",
        cleanup: "unresolved",
        stopVerified: false,
        checkoutHeld: true,
        durableOutcome: { status: "settled", value: "saved" },
      });
      expect(history.reservations.activeWorkers).toBe(1);
      expect(ledger.launchCalls).toHaveLength(1);
      expect(ledger.resultCallsBeforeTerminal()).toBe(1);
      await closeFixtureHost(host);

      ledger.blockedCleanups.delete(record.request.launchId);
      const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        await waitFor(async () => {
          const value = await historyOf(reopened, admittedRunId);
          return value.workerAttempts[0]?.cleanup === "done";
        }, "reconciled cleanup");
        history = await historyOf(reopened, admittedRunId);
        expect(history.workerAttempts[0]).toMatchObject({
          phase: "settled",
          cleanup: "done",
          stopVerified: true,
          checkoutHeld: false,
          durableOutcome: { status: "settled", value: "saved" },
        });
        expect(history.reservations.activeWorkers).toBe(0);
        expect(history.unresolvedWorkers).toHaveLength(0);
        expect(ledger.stops).toEqual([record.address]);
        expect(ledger.launchCalls).toHaveLength(1);
        const state = await reopened.getRunState(admittedRunId);
        expect(state).toMatchObject({ status: "completed", result: { value: "saved" } });
        expect(ledger.launchCalls).toHaveLength(1);
      } finally {
        await closeFixtureHost(reopened);
      }
    } finally {
      await closeFixtureHost(host).catch(() => undefined);
      expect(admittedRunId.length).toBeGreaterThan(0);
    }
  });

  it("holds an invalid-output writer for inspection, frees its slot, suppresses retry and preserves its marker across restart", async () => {
    const fixture = makeFixture("shared-checkout", { maxWorkersPerHome: 2, maxAttemptsPerCall: 2 });
    const resolver = resolverFor(new Map());
    const markerPath = join(fixture.projectA, "writer-marker.txt");
    const ledger = createRecoveryAdapter({
      onLaunch: (_request, projectRoot) => {
        writeFileSync(join(projectRoot, "writer-marker.txt"), "survives\n", { mode: 0o600 });
      },
    });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let runId: string;
    try {
      const admitted = await host.admit(admitRequest(fixture, "p5-invalid-output", fixture.projectA, "shared-checkout"));
      runId = admitted.runId;
      await waitFor(() => ledger.records.size === 1, "launch");
      const record = [...ledger.records.values()][0] as TerminalRecord;
      ledger.finish(record.request.launchId, {
        status: "failed",
        failure: { code: "invalid_output", message: "invalid framed result" },
        confirmed: true,
        retryable: true,
      });

      const completed = await waitState(host, admitted.runId, (value) => value.status === "completed", "completed");
      expect(completed.result).toEqual({ value: { caught: expect.objectContaining({ code: "invalid_output" }) } });
      const history = await historyOf(host, admitted.runId);
      expect(history.entries[0]).toMatchObject({ status: "failed", attempt: 1, attempts: 1 });
      expect(history.workerAttempts).toHaveLength(1);
      expect(history.workerAttempts[0]).toMatchObject({
        phase: "failed",
        cleanup: "done",
        stopVerified: true,
        inspectionHold: true,
        retryEligible: false,
        checkoutHeld: true,
        durableOutcome: null,
        failure: { code: "invalid_output" },
      });
      expect(history.reservations.activeWorkers).toBe(0);
      expect(ledger.launchCalls).toHaveLength(1);
      expect(readFileSync(markerPath, "utf8")).toBe("survives\n");

      // Freed execution capacity is usable on a distinct checkout, but the held checkout blocks successors.
      const other = await host.admit(admitRequest(fixture, "p5-other-checkout", fixture.projectB, "shared-checkout"));
      await waitFor(() => ledger.records.size === 2, "distinct checkout launch");
      const otherRecord = [...ledger.records.values()].find(
        (candidate) => candidate.request.runId === other.runId,
      ) as TerminalRecord;
      ledger.finish(otherRecord.request.launchId);
      await waitState(host, other.runId, (value) => value.status === "completed", "other completed");

      const successor = await host.admit(
        admitRequest(fixture, "p5-invalid-output-successor", fixture.projectA, "shared-checkout"),
      );
      await waitFor(async () => (await historyOf(host, successor.runId)).entries.length === 1, "successor queued");
      await sleep(30);
      expect(ledger.launchCalls).toHaveLength(2);
      await closeFixtureHost(host);

      const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        await sleep(30);
        expect(ledger.launchCalls).toHaveLength(2);
        const reopenedHistory = await historyOf(reopened, runId);
        expect(reopenedHistory.workerAttempts[0]).toMatchObject({
          cleanup: "done",
          stopVerified: true,
          inspectionHold: true,
          checkoutHeld: true,
        });
        expect(readFileSync(markerPath, "utf8")).toBe("survives\n");
        expect((await historyOf(reopened, successor.runId)).entries[0]).toMatchObject({
          status: "pending",
          workerReserved: false,
        });
      } finally {
        await closeFixtureHost(reopened);
      }
    } finally {
      await closeFixtureHost(host).catch(() => undefined);
      expect(runId!.length).toBeGreaterThan(0);
    }
  });

  it("holds a timed-out writer without retry, and resume of an uncertain writer adopts/stops once without replacement", async () => {
    // Attempt-deadline timeout with a live worker holds the checkout and frees the slot.
    {
      const fixture = makeFixture("shared-checkout", { maxAttemptsPerCall: 2 });
      writePolicy(fixture, "shared-checkout", { maxAttemptsPerCall: 2, attemptMs: 1_000 });
      const resolver = resolverFor(new Map());
      const clock = makeManualClock(NOW);
      const ledger = createRecoveryAdapter({});
      const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver, clock });
      try {
        const admitted = await host.admit(
          admitRequest(fixture, "p5-timeout-writer", fixture.projectA, "shared-checkout"),
        );
        await waitFor(() => ledger.records.size === 1, "timeout launch");
        await clock.advanceTo(NOW + 1_001);
        const completed = await waitState(host, admitted.runId, (value) => value.status === "completed", "completed");
        expect(completed.result).toEqual({ value: { caught: expect.objectContaining({ code: "attempt_timeout" }) } });
        const history = await historyOf(host, admitted.runId);
        expect(history.entries[0]).toMatchObject({ status: "failed", attempts: 1, failure: { code: "attempt_timeout" } });
        expect(history.workerAttempts).toHaveLength(1);
        expect(history.workerAttempts[0]).toMatchObject({
          inspectionHold: true,
          retryEligible: false,
          cleanup: "done",
          stopVerified: true,
          checkoutHeld: true,
          durableOutcome: null,
        });
        expect(history.reservations.activeWorkers).toBe(0);
        expect(ledger.launchCalls).toHaveLength(1);
        expect(ledger.stops).toHaveLength(1);
      } finally {
        await closeFixtureHost(host);
      }
    }

    // Suspended uncertain writer: resume adopts the single verified terminal, reads no valid
    // outcome and holds the checkout with zero replacement launches.
    {
      const fixture = makeFixture("shared-checkout");
      const resolver = resolverFor(new Map());
      let adoptState: "uncertain" | "found" = "uncertain";
      const ledger = createRecoveryAdapter({
        launchMode: () => "uncertain-created",
        adoptMode: (_request, record) => {
          if (adoptState === "uncertain") {
            return { status: "uncertain", reason: "listing unavailable before resume" };
          }
          if (record === undefined) return { status: "absent" };
          return { status: "found", handle: record.handle };
        },
      });
      const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        const admitted = await host.admit(
          admitRequest(fixture, "p5-resume-writer", fixture.projectA, "shared-checkout"),
        );
        await waitState(host, admitted.runId, (value) => value.status === "suspended", "suspended");
        const record = [...ledger.records.values()][0] as TerminalRecord;
        ledger.finish(record.request.launchId, { status: "settled", value: "ignored" }, false);
        adoptState = "found";
        await host.resume(admitted.runId);
        const completed = await waitState(host, admitted.runId, (value) => value.status === "completed", "completed");
        expect(completed.result).toEqual({ value: { caught: expect.objectContaining({ code: "operation_failed" }) } });
        const history = await historyOf(host, admitted.runId);
        expect(history.workerAttempts).toHaveLength(1);
        expect(history.workerAttempts[0]).toMatchObject({
          inspectionHold: true,
          retryEligible: false,
          cleanup: "done",
          stopVerified: true,
          checkoutHeld: true,
          durableOutcome: null,
        });
        expect(history.reservations.activeWorkers).toBe(0);
        expect(ledger.records.size).toBe(1);
        expect(ledger.stops).toEqual([record.address]);
      } finally {
        await closeFixtureHost(host);
      }
    }
  });

  it("serializes a successor behind a cancelled writer's delayed stop and keeps the hold after verified cleanup", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createRecoveryAdapter({});
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let cancelledRunId: string;
    try {
      const admitted = await host.admit(admitRequest(fixture, "p5-cancel-delayed", fixture.projectA, "shared-checkout"));
      cancelledRunId = admitted.runId;
      await waitFor(() => ledger.records.size === 1, "launch");
      const record = [...ledger.records.values()][0] as TerminalRecord;
      ledger.blockedCleanups.add(record.request.launchId);
      expect((await host.cancel(admitted.runId)).status).toBe("cancelled");
      let history = await historyOf(host, admitted.runId);
      expect(history.workerAttempts[0]).toMatchObject({
        phase: "adopted",
        cleanup: "unresolved",
        stopVerified: false,
        inspectionHold: true,
        checkoutHeld: true,
      });
      expect(history.reservations.activeWorkers).toBe(1);
      expect(ledger.stops).toEqual([]);

      const successor = await host.admit(
        admitRequest(fixture, "p5-cancel-delayed-successor", fixture.projectA, "shared-checkout"),
      );
      await waitFor(async () => (await historyOf(host, successor.runId)).entries.length === 1, "successor queued");
      await sleep(30);
      expect(ledger.launchCalls).toHaveLength(1);
      await closeFixtureHost(host);

      ledger.blockedCleanups.delete(record.request.launchId);
      const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        await waitFor(async () => {
          const value = await historyOf(reopened, cancelledRunId);
          return value.workerAttempts[0]?.cleanup === "done";
        }, "cancelled cleanup reconciled");
        history = await historyOf(reopened, cancelledRunId);
        expect(history.workerAttempts[0]).toMatchObject({
          cleanup: "done",
          stopVerified: true,
          inspectionHold: true,
          checkoutHeld: true,
        });
        expect(history.reservations.activeWorkers).toBe(0);
        expect(ledger.stops).toEqual([record.address]);
        // Phase 5 keeps the hold; only Phase 6 acknowledgement may release this owner.
        await sleep(40);
        expect(ledger.launchCalls).toHaveLength(1);
        expect((await historyOf(reopened, successor.runId)).entries[0]).toMatchObject({
          status: "pending",
          workerReserved: false,
        });
      } finally {
        await closeFixtureHost(reopened);
      }
    } finally {
      await closeFixtureHost(host).catch(() => undefined);
      expect(cancelledRunId!.length).toBeGreaterThan(0);
    }
  });

  it("reconciles a late launch reply after cancellation and ignores stale cleanup callbacks", async () => {
    const fixture = makeFixture("read-only");
    const resolver = resolverFor(new Map());
    let releaseLaunch: (() => void) | undefined;
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve;
    });
    let firstLaunchGate: Promise<void> | undefined = launchGate;
    const ledger = createRecoveryAdapter({
      launchGate: () => {
        const gate = firstLaunchGate;
        firstLaunchGate = undefined;
        return gate;
      },
    });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const cancelled = await host.admit(admitRequest(fixture, "p5-late-reply", fixture.projectA, "read-only", false));
      await waitFor(() => ledger.launchCalls.length === 1, "launch call in flight");
      await host.cancel(cancelled.runId);
      let history = await historyOf(host, cancelled.runId);
      expect(history.workerAttempts[0]).toMatchObject({ cleanup: "unresolved", crossed: true });
      expect(history.reservations.activeWorkers).toBe(1);
      releaseLaunch?.();
      await waitFor(async () => {
        const value = await historyOf(host, cancelled.runId);
        return value.workerAttempts[0]?.cleanup === "done";
      }, "late reply cleanup");
      history = await historyOf(host, cancelled.runId);
      expect(history.workerAttempts[0]).toMatchObject({
        cleanup: "done",
        stopVerified: true,
        checkoutHeld: false,
      });
      expect(history.reservations.activeWorkers).toBe(0);
      expect(ledger.launchCalls).toHaveLength(1);
      expect(ledger.stops).toHaveLength(1);

      const successor = await host.admit(
        admitRequest(fixture, "p5-late-reply-successor", fixture.projectA, "read-only", false),
      );
      await waitFor(() => ledger.records.size === 2, "successor launch");
      const successorRecord = [...ledger.records.values()].find(
        (candidate) => candidate.request.runId === successor.runId,
      ) as TerminalRecord;
      ledger.finish(successorRecord.request.launchId);
      await waitState(host, successor.runId, (value) => value.status === "completed", "successor completed");
      const successorHistory = await historyOf(host, successor.runId);
      expect(successorHistory.entries[0]).toMatchObject({ status: "settled" });
      expect(successorHistory.workerAttempts[0]?.checkoutHeld).toBe(false);

      // A stale cleanup pass for the cancelled run must not touch the successor owner.
      await host.cleanupWorkerAttempts(cancelled.runId, [`${cancelled.runId}::0#1`]);
      await sleep(20);
      const afterStale = await historyOf(host, successor.runId);
      expect(afterStale.workerAttempts[0]?.checkoutHeld).toBe(false);
      expect(afterStale.entries[0]).toMatchObject({ status: "settled" });
      expect(ledger.launchCalls).toHaveLength(2);
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("keeps a delayed writer stop after result readable across cancellation without release until stop verification", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createRecoveryAdapter({});
    let holdSettlement: (() => void) | undefined;
    const settlementGate = new Promise<void>((resolve) => {
      holdSettlement = resolve;
    });
    let gateUsed = false;
    const host = await openFixtureHost(fixture, {
      adapter: ledger.adapter,
      resolver,
      hooks: {
        async afterSettlement() {
          if (gateUsed) return;
          gateUsed = true;
          await settlementGate;
        },
      },
    });
    try {
      const admitted = await host.admit(
        admitRequest(fixture, "p5-result-cancel-race", fixture.projectA, "shared-checkout"),
      );
      await waitFor(() => ledger.records.size === 1, "launch");
      const record = [...ledger.records.values()][0] as TerminalRecord;
      ledger.blockedCleanups.add(record.request.launchId);
      ledger.finish(record.request.launchId, { status: "settled", value: "race" });
      await waitFor(async () => {
        const value = await historyOf(host, admitted.runId);
        return value.entries[0]?.status === "settled";
      }, "settlement commit before cleanup");
      const cancelled = await host.cancel(admitted.runId);
      expect(cancelled.status).toBe("cancelled");
      holdSettlement?.();
      await waitFor(async () => {
        const value = await historyOf(host, admitted.runId);
        return value.workerAttempts[0]?.cleanup === "unresolved";
      }, "cleanup blocked after cancellation");
      let history = await historyOf(host, admitted.runId);
      expect(history.status).toBe("cancelled");
      expect(history.workerAttempts[0]).toMatchObject({
        cleanup: "unresolved",
        stopVerified: false,
        checkoutHeld: true,
        durableOutcome: { status: "settled", value: "race" },
      });
      expect(history.reservations.activeWorkers).toBe(1);
      expect(ledger.launchCalls).toHaveLength(1);

      ledger.blockedCleanups.delete(record.request.launchId);
      await host.cleanupWorkerAttempts(admitted.runId);
      history = await historyOf(host, admitted.runId);
      expect(history.workerAttempts[0]).toMatchObject({
        cleanup: "done",
        stopVerified: true,
        checkoutHeld: false,
      });
      expect(history.reservations.activeWorkers).toBe(0);
      expect(ledger.launchCalls).toHaveLength(1);
      expect(ledger.stops).toEqual([record.address]);
    } finally {
      holdSettlement?.();
      await closeFixtureHost(host);
    }
  });
  it("treats a lost launch with an empty label scan after restart as unresolved and never relaunches", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createRecoveryAdapter({
      launchMode: () => "uncertain-absent",
      adoptMode: () => ({ status: "absent" }),
    });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let runId = "";
    let successorRunId = "";
    try {
      const admitted = await host.admit(
        admitRequest(fixture, "p5-lost-empty-restart", fixture.projectA, "shared-checkout"),
      );
      runId = admitted.runId;
      await waitState(host, admitted.runId, (value) => value.status === "suspended", "suspended");
      let history = await historyOf(host, admitted.runId);
      expect(history.workerAttempts[0]).toMatchObject({
        phase: "suspended",
        cleanup: "unresolved",
        crossed: true,
        handle: null,
        checkoutHeld: true,
        stopVerified: false,
      });
      expect(history.unresolvedWorkers).toHaveLength(1);
      expect(history.reservations.activeWorkers).toBe(1);
      expect(ledger.launchCalls).toHaveLength(1);

      const successor = await host.admit(
        admitRequest(fixture, "p5-lost-empty-successor", fixture.projectA, "shared-checkout"),
      );
      successorRunId = successor.runId;
      await waitFor(async () => (await historyOf(host, successor.runId)).entries.length === 1, "successor queued");
      await sleep(30);
      expect(ledger.launchCalls).toHaveLength(1);
      await closeFixtureHost(host);

      const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        const beforeResume = await historyOf(reopened, runId);
        const cursorBefore = beforeResume.cursor;
        await reopened.resume(runId);
        await waitFor(async () => {
          const value = await historyOf(reopened, runId);
          return value.cursor > cursorBefore && value.status === "suspended";
        }, "resumed suspension with empty scan");
        history = await historyOf(reopened, runId);
        expect(ledger.launchCalls).toHaveLength(1);
        expect(ledger.records.size).toBe(0);
        expect(history.workerAttempts[0]).toMatchObject({
          phase: "suspended",
          cleanup: "unresolved",
          crossed: true,
          handle: null,
          checkoutHeld: true,
          stopVerified: false,
        });
        expect(history.unresolvedWorkers).toHaveLength(1);
        expect((await historyOf(reopened, successorRunId)).entries[0]).toMatchObject({
          status: "pending",
          workerReserved: false,
        });
        expect(ledger.launchCalls).toHaveLength(1);
      } finally {
        await closeFixtureHost(reopened);
      }
    } finally {
      await closeFixtureHost(host).catch(() => undefined);
      expect(runId.length).toBeGreaterThan(0);
      expect(successorRunId.length).toBeGreaterThan(0);
    }
  });

  it("keeps a known-handle absent cleanup unresolved with no release or successor launch", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    let cleanupMode: WorkerCleanupResult = { status: "absent" };
    const ledger = createRecoveryAdapter({
      cleanupOutcome: () => cleanupMode,
    });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let runId = "";
    try {
      const admitted = await host.admit(
        admitRequest(fixture, "p5-known-handle-absent", fixture.projectA, "shared-checkout"),
      );
      runId = admitted.runId;
      await waitFor(() => ledger.records.size === 1, "launch");
      expect((await host.cancel(admitted.runId)).status).toBe("cancelled");
      let history = await historyOf(host, admitted.runId);
      expect(history.workerAttempts[0]).toMatchObject({
        cleanup: "unresolved",
        stopVerified: false,
        checkoutHeld: true,
        inspectionHold: true,
      });
      expect(history.unresolvedWorkers).toHaveLength(1);
      expect(history.reservations.activeWorkers).toBe(1);
      expect(ledger.cleanupCalls).toHaveLength(1);

      const successor = await host.admit(
        admitRequest(fixture, "p5-known-handle-absent-successor", fixture.projectA, "shared-checkout"),
      );
      await waitFor(async () => (await historyOf(host, successor.runId)).entries.length === 1, "successor queued");
      await sleep(30);
      expect(ledger.launchCalls).toHaveLength(1);
      await closeFixtureHost(host);

      const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        await sleep(40);
        history = await historyOf(reopened, runId);
        expect(history.workerAttempts[0]).toMatchObject({
          cleanup: "unresolved",
          stopVerified: false,
          checkoutHeld: true,
        });
        expect(history.reservations.activeWorkers).toBe(1);
        expect(ledger.launchCalls).toHaveLength(1);
        expect((await historyOf(reopened, successor.runId)).entries[0]).toMatchObject({
          status: "pending",
          workerReserved: false,
        });
      } finally {
        await closeFixtureHost(reopened);
      }
    } finally {
      await closeFixtureHost(host).catch(() => undefined);
      expect(runId.length).toBeGreaterThan(0);
    }
  });

  it("waits for delayed kill confirmation before verified stop, preserving the lease and blocking successors", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    let signalCleanupStarted: (() => void) | undefined;
    let releaseCleanup: (() => void) | undefined;
    const cleanupStarted = new Promise<void>((resolve) => {
      signalCleanupStarted = resolve;
    });
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const ledger = createRecoveryAdapter({
      cleanupAsync: async () => {
        signalCleanupStarted?.();
        await cleanupGate;
        return undefined;
      },
    });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let runId = "";
    try {
      const admitted = await host.admit(
        admitRequest(fixture, "p5-delayed-kill", fixture.projectA, "shared-checkout"),
      );
      runId = admitted.runId;
      await waitFor(() => ledger.records.size === 1, "launch");
      const cancelPromise = host.cancel(admitted.runId);
      await cleanupStarted;
      let history = await historyOf(host, admitted.runId);
      expect(history.status).toBe("cancelled");
      expect(history.workerAttempts[0]).toMatchObject({
        cleanup: "pending",
        stopVerified: false,
        checkoutHeld: true,
        inspectionHold: true,
      });
      expect(history.reservations.activeWorkers).toBe(1);
      expect(ledger.stops).toEqual([]);

      const successor = await host.admit(
        admitRequest(fixture, "p5-delayed-kill-successor", fixture.projectA, "shared-checkout"),
      );
      await waitFor(async () => (await historyOf(host, successor.runId)).entries.length === 1, "successor queued");
      await sleep(30);
      expect(ledger.launchCalls).toHaveLength(1);
      expect(ledger.stops).toEqual([]);
      releaseCleanup?.();
      expect((await cancelPromise).status).toBe("cancelled");
      history = await historyOf(host, admitted.runId);
      expect(history.workerAttempts[0]).toMatchObject({
        cleanup: "done",
        stopVerified: true,
        checkoutHeld: true,
        inspectionHold: true,
      });
      expect(history.reservations.activeWorkers).toBe(0);
      expect(ledger.stops).toEqual([[...ledger.records.values()][0]?.address]);
      await sleep(40);
      expect(ledger.launchCalls).toHaveLength(1);
      expect((await historyOf(host, successor.runId)).entries[0]).toMatchObject({
        status: "pending",
        workerReserved: false,
      });
    } finally {
      releaseCleanup?.();
      await closeFixtureHost(host).catch(() => undefined);
      expect(runId.length).toBeGreaterThan(0);
    }
  });

  it("preserves previously recorded verified stop evidence when a later cleanup reply is unresolved", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    let unresolvedFirst = true;
    const ledger = createRecoveryAdapter({
      cleanupAsync: async (_record, context) => {
        await context?.recordStopVerified();
        if (unresolvedFirst) {
          unresolvedFirst = false;
          return { status: "unresolved", reason: "terminal removal reply was lost" };
        }
        return undefined;
      },
    });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let runId = "";
    try {
      const admitted = await host.admit(
        admitRequest(fixture, "p5-preserve-stop-proof", fixture.projectA, "read-only", false),
      );
      runId = admitted.runId;
      await waitFor(() => ledger.records.size === 1, "launch");
      expect((await host.cancel(admitted.runId)).status).toBe("cancelled");
      let history = await historyOf(host, admitted.runId);
      expect(history.workerAttempts[0]).toMatchObject({
        cleanup: "unresolved",
        stopVerified: true,
        checkoutHeld: true,
      });
      expect(history.unresolvedWorkers).toHaveLength(1);
      expect(history.reservations.activeWorkers).toBe(1);
      expect(ledger.launchCalls).toHaveLength(1);

      await host.cleanupWorkerAttempts(admitted.runId);
      history = await historyOf(host, admitted.runId);
      expect(history.workerAttempts[0]).toMatchObject({
        cleanup: "done",
        stopVerified: true,
        checkoutHeld: false,
      });
      expect(history.unresolvedWorkers).toHaveLength(0);
      expect(history.reservations.activeWorkers).toBe(0);
      expect(ledger.launchCalls).toHaveLength(1);
    } finally {
      await closeFixtureHost(host).catch(() => undefined);
      expect(runId.length).toBeGreaterThan(0);
    }
  });

  it("adopts a unique hc terminal after an unfamiliar or unknown writer launch error without a second launch", async () => {
    for (const errorFactory of [
      () =>
        Object.assign(new Error("hc terminal.run failed"), {
          name: "HcKindError",
          kind: "brand_new_kind",
          method: "terminal.run",
        }),
      () =>
        Object.assign(new Error("hc terminal.run failed"), {
          name: "HcKindError",
          method: "terminal.run",
        }),
    ]) {
      const fixture = makeFixture("shared-checkout", { maxAttemptsPerCall: 2 });
      const resolver = resolverFor(new Map());
      const fake = createFakeHcPort({ templates: [HC_TEMPLATE], successText: HC_OK_RESULT });
      const port = {
        ...fake,
        async runTerminal(input: Parameters<typeof fake.runTerminal>[0]) {
          await fake.runTerminal(input);
          throw errorFactory();
        },
      };
      const adapter = createHcWorkerAdapter({ port, templates: [HC_TEMPLATE] });
      const host = await openFixtureHost(fixture, { adapter, resolver });
      try {
        const admitted = await host.admit(
          admitRequest(fixture, "r1-hc-unknown-adopt", fixture.projectA, "shared-checkout"),
        );
        const state = await waitState(host, admitted.runId, (value) => value.status === "completed", "completed");
        expect(state.result).toEqual({ value: "ok" });
        expect(fake.launches).toHaveLength(1);
        const history = await historyOf(host, admitted.runId);
        expect(history.workerAttempts).toHaveLength(1);
        expect(history.workerAttempts[0]).toMatchObject({
          phase: "settled",
          attempt: 1,
          handle: { address: fake.launches[0]?.address },
          launchProvenImpossible: false,
          cleanup: "done",
          stopVerified: true,
          checkoutHeld: false,
          durableOutcome: { status: "settled", value: "ok" },
        });
        expect(history.unresolvedWorkers).toHaveLength(0);
        expect(history.reservations.activeWorkers).toBe(0);
      } finally {
        await closeFixtureHost(host);
      }
    }
  });

  it("retains an unknown-error writer as unresolved across restart when hc adoption is ambiguous or absent and blocks successors", async () => {
    for (const mode of ["ambiguous", "absent"] as const) {
      const fixture = makeFixture("shared-checkout");
      const resolver = resolverFor(new Map());
      const fake = createFakeHcPort({ templates: [HC_TEMPLATE], successText: HC_OK_RESULT });
      const port = {
        ...fake,
        async runTerminal(input: Parameters<typeof fake.runTerminal>[0]) {
          const terminal = await fake.runTerminal(input);
          if (mode === "ambiguous") {
            fake.seedTerminal({
              name: "duplicate-worker",
              labels: input.labels ?? {},
              argv: [...input.argv],
              cwd: input.cwd ?? fixture.projectA,
              template: terminal.template,
              state: "live",
              completion: "running",
            });
          }
          throw Object.assign(new Error("hc terminal.run failed"), {
            name: "HcKindError",
            kind: "unfamiliar_kind",
            method: "terminal.run",
          });
        },
        async listTerminals(listOptions?: Parameters<typeof fake.listTerminals>[0]) {
          if (mode === "absent") return [];
          return await fake.listTerminals(listOptions);
        },
      };
      const adapter = createHcWorkerAdapter({ port, templates: [HC_TEMPLATE] });
      const host = await openFixtureHost(fixture, { adapter, resolver });
      let runId = "";
      let successorRunId = "";
      try {
        const admitted = await host.admit(
          admitRequest(fixture, `r1-hc-${mode}`, fixture.projectA, "shared-checkout"),
        );
        runId = admitted.runId;
        const suspended = await waitState(host, admitted.runId, (value) => value.status === "suspended", "suspended");
        expect(suspended.suspensionReason).toContain("launch_uncertain");
        let history = await historyOf(host, admitted.runId);
        expect(history.workerAttempts).toHaveLength(1);
        expect(history.workerAttempts[0]).toMatchObject({
          phase: "suspended",
          cleanup: "unresolved",
          checkoutHeld: true,
          stopVerified: false,
          inspectionHold: false,
          launchProvenImpossible: false,
          handle: null,
        });
        expect(history.unresolvedWorkers).toHaveLength(1);
        expect(fake.launches).toHaveLength(1);

        const successor = await host.admit(
          admitRequest(fixture, `r1-hc-${mode}-successor`, fixture.projectA, "shared-checkout"),
        );
        successorRunId = successor.runId;
        await waitFor(async () => (await historyOf(host, successor.runId)).entries.length === 1, "successor queued");
        await sleep(30);
        expect(fake.launches).toHaveLength(1);
        expect((await historyOf(host, successor.runId)).entries[0]).toMatchObject({
          status: "pending",
          workerReserved: false,
        });
        await closeFixtureHost(host);

        const reopened = await openFixtureHost(fixture, { adapter, resolver });
        try {
          await sleep(30);
          expect(fake.launches).toHaveLength(1);
          history = await historyOf(reopened, runId);
          expect(history.workerAttempts[0]).toMatchObject({
            phase: "suspended",
            cleanup: "unresolved",
            checkoutHeld: true,
            launchProvenImpossible: false,
          });
          expect(history.unresolvedWorkers).toHaveLength(1);
          expect((await historyOf(reopened, successorRunId)).entries[0]).toMatchObject({
            status: "pending",
            workerReserved: false,
          });
        } finally {
          await closeFixtureHost(reopened);
        }
      } finally {
        await closeFixtureHost(host).catch(() => undefined);
        expect(runId.length).toBeGreaterThan(0);
        expect(successorRunId.length).toBeGreaterThan(0);
      }
    }
  });

  it("retries a writer after an explicit hc pre-creation refusal and marks only that launch impossible", async () => {
    const fixture = makeFixture("shared-checkout", { maxAttemptsPerCall: 2 });
    const resolver = resolverFor(new Map());
    const fake = createFakeHcPort({ templates: [HC_TEMPLATE], successText: HC_OK_RESULT });
    let launchCalls = 0;
    const port = {
      ...fake,
      async runTerminal(input: Parameters<typeof fake.runTerminal>[0]) {
        launchCalls += 1;
        if (launchCalls === 1) throw new HcKindError("invalid_params", "terminal.run");
        return await fake.runTerminal(input);
      },
    };
    const adapter = createHcWorkerAdapter({ port, templates: [HC_TEMPLATE] });
    const host = await openFixtureHost(fixture, { adapter, resolver });
    try {
      const admitted = await host.admit(
        admitRequest(fixture, "r1-hc-precreate-refusal", fixture.projectA, "shared-checkout"),
      );
      const state = await waitState(host, admitted.runId, (value) => value.status === "completed", "completed");
      expect(state.result).toEqual({ value: "ok" });
      expect(launchCalls).toBe(2);
      expect(fake.launches).toHaveLength(1);
      const history = await historyOf(host, admitted.runId);
      expect(history.entries[0]).toMatchObject({ status: "settled", attempt: 2 });
      expect(history.workerAttempts).toHaveLength(2);
      const firstAttempt = history.workerAttempts.find((attempt) => attempt.attempt === 1);
      expect(firstAttempt).toMatchObject({
        launchProvenImpossible: true,
        inspectionHold: false,
        cleanup: "done",
        checkoutHeld: false,
      });
      const secondAttempt = history.workerAttempts.find((attempt) => attempt.attempt === 2);
      expect(secondAttempt).toMatchObject({
        cleanup: "done",
        checkoutHeld: false,
        stopVerified: true,
        launchProvenImpossible: false,
      });
      expect(history.workerAttempts.some((attempt) => attempt.inspectionHold === true)).toBe(false);
      expect(history.reservations.activeWorkers).toBe(0);
      expect(history.unresolvedWorkers).toHaveLength(0);
    } finally {
      await closeFixtureHost(host);
    }
  });
});
