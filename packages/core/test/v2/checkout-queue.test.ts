/**
 * Phase 4 durable checkout queue tests (process-free).
 *
 * Exercises W02, W05, W06 and W07 with an independent in-process launch/stop ledger and named
 * wait barriers: queued revocation, alias exclusivity, reader batches before queued writers and
 * late readers, distinct checkout overlap, restart ticket order, queue-head cancellation, run
 * deadline expiry and capacity saturation. Waiting requests must consume neither attempts nor
 * worker slots. No real process, Git, socket, network, home or external executor is used.
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import { PINNED_COMPILER_VERSION, PINNED_SDK_VERSION } from "../../src/v2/evaluator/compiler.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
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
import {
  acquireAttemptCheckout,
  attemptCheckoutOwnerMatches,
  checkoutLeaseMatchesAttempt,
  releaseAttemptCheckout,
} from "../../src/v2/durable/parallel.js";
import type {
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
  WorkerAttemptOutcome,
  WorkerHandle,
} from "../../src/v2/adapters/port.js";
import { createHcWorkerAdapter } from "../../src/v2/adapters/hc.js";
import { encodeFramedStructuredResult } from "../../src/v2/adapters/result.js";
import type {
  HcPort,
  HcRemoveResult,
  HcRunInput,
  HcRunResult,
} from "../../src/hc/port.js";
import type { WorkerWriteMode } from "../../src/v2/policy.js";
import type {
  V2CheckoutLease,
  V2HistoryDocumentValue,
  V2WorkerAttemptState,
} from "../../src/v2/durable/documents.js";
import { createFakeHcPort } from "./fakes/hc.js";

const NOW = 1_700_000_000_000;
const SOURCE = "export default {};\n";
const INPUT_SCHEMA = { kind: "object" as const, shape: { mode: { kind: "string" as const } } };
const OUTPUT_SCHEMA = { kind: "string" as const };
const BRANCH_SCHEMA = { kind: "string" as const };
const VERSIONS = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: process.version,
};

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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-queue-")));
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
  readonly projectC: string;
}

function makeFixture(
  write: WorkerWriteMode = "shared-checkout",
  limits: Partial<typeof V2_PROPOSED_LIMITS> = {},
): Fixture {
  const base = makeTempBase();
  const home = makeDir(join(base, "home"));
  const projectA = makeDir(join(base, "project-a"));
  const projectB = makeDir(join(base, "project-b"));
  const projectC = makeDir(join(base, "project-c"));
  const fixture: Fixture = { base, home, projectA, projectB, projectC };
  writePolicy(fixture, write, limits);
  return fixture;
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

interface BranchSpec {
  readonly prompt: string;
  readonly write?: WorkerWriteMode;
}

function parallelBranchEvaluator(specs: readonly BranchSpec[]): V2WorkflowEvaluator {
  return async (request) => {
    const container = request.history.find((entry) => entry.kind === "parallel");
    if (container === undefined) {
      return evaluateResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "parallel",
            branchPath: "",
            ordinal: 0,
            args: {
              items: specs.map((spec) => spec.prompt),
              concurrency: Math.min(specs.length, 3),
            } as never,
            schema: null,
          },
        ],
      });
    }
    const traces = request.history.map(traceOf);
    const branches = specs.map((_, index) =>
      request.history.find(
        (entry) => entry.branchPath === `0.${String(index)}` && entry.ordinal === 0,
      ),
    );
    const pendingKeys = request.history
      .filter((entry) => entry.kind === "agent" && entry.status === "pending")
      .map((entry) => entry.key);
    const commands: Extract<ReplayOutcome, { kind: "blocked" }>["commands"] = [];
    for (let index = 0; index < specs.length; index += 1) {
      if (branches[index] !== undefined) continue;
      const spec = specs[index] as BranchSpec;
      commands.push({
        kind: "agent",
        branchPath: `0.${String(index)}`,
        ordinal: 0,
        args: {
          role: "worker",
          prompt: spec.prompt,
          ...(spec.write === undefined ? {} : { write: spec.write }),
        } as never,
        schema: BRANCH_SCHEMA as never,
      });
    }
    const allPresent = branches.every((entry) => entry !== undefined);
    if (!allPresent || pendingKeys.length > 0) {
      return evaluateResult(request, {
        kind: "blocked",
        consumed: traces,
        pendingKeys,
        commands,
      });
    }
    return evaluateResult(request, {
      kind: "complete",
      consumed: traces,
      result: { rows: branches.map((entry) => entry?.result ?? null) },
    });
  };
}

/** Evaluation driven by the frozen run input `mode`: reader, writer or two-branch writers. */
function queueEvaluator(): V2WorkflowEvaluator {
  const branches = parallelBranchEvaluator([
    { prompt: "Write 0", write: "shared-checkout" },
    { prompt: "Write 1", write: "shared-checkout" },
  ]);
  const readerBranches = parallelBranchEvaluator([
    { prompt: "Read 0", write: "read-only" },
    { prompt: "Read 1", write: "read-only" },
  ]);
  return async (request) => {
    const raw = request.input as { readonly mode?: unknown; readonly caught?: unknown };
    const mode = typeof raw?.mode === "string" ? raw.mode : "read-only";
    const caught = raw?.caught === true || mode === "caught-shared-checkout";
    if (mode === "branch-writers") return await branches(request);
    if (mode === "branch-readers") return await readerBranches(request);
    const writeShared = mode === "shared-checkout" || mode === "caught-shared-checkout";
    const explicitReadOnly = mode === "explicit-read-only";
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
              prompt: writeShared ? "Write" : "Read",
              ...(writeShared
                ? { write: "shared-checkout" }
                : explicitReadOnly
                  ? { write: "read-only" }
                  : {}),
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

/**
 * Independent in-process launch/stop ledger. A launch records one identity and stays running
 * until the test explicitly finishes that launch id; terminal result/cleanup only occur after.
 */
function createLedgerAdapter(options: {
  readonly enforcesReadOnly: boolean;
  readonly accessModes?: readonly WorkerWriteMode[];
  readonly resultFor?: (request: WorkerAttemptIdentity) => WorkerAttemptOutcome;
}) {
  const launches: WorkerAttemptIdentity[] = [];
  const handles = new Map<string, string>();
  const running = new Map<string, string>();
  const events: Array<{ readonly kind: "launch" | "stop"; readonly launchId: string; readonly address: string }> = [];
  let sequence = 0;
  let maxActive = 0;
  const accessModes = options.accessModes ?? ["read-only", "shared-checkout"];
  const stop = (launchId: string): void => {
    const address = running.get(launchId);
    if (address === undefined) return;
    running.delete(launchId);
    events.push({ kind: "stop", launchId, address });
  };
  const adapter: WorkerAttemptAdapter = {
    executor: "hc",
    routingIdentity: "b".repeat(64),
    capabilities: {
      executor: "hc",
      identity: "labels",
      adoption: "verified-unique",
      status: "poll",
      result: "structured-json",
      cleanup: "kill-then-remove",
      metering: "none",
      accessModes,
      enforcesReadOnly: options.enforcesReadOnly,
      enforcesWorktreeIsolation: false,
    },
    async adopt() {
      return { status: "absent" };
    },
    async launch(request) {
      launches.push(request);
      sequence += 1;
      const address = `queue-term-${String(sequence)}`;
      handles.set(request.launchId, address);
      running.set(request.launchId, address);
      events.push({ kind: "launch", launchId: request.launchId, address });
      if (running.size > maxActive) maxActive = running.size;
      const handle: WorkerHandle = {
        address,
        name: request.name,
        target: request.target,
        projectRoot: request.projectRoot,
      };
      return { status: "launched", handle };
    },
    async status(_request, handle) {
      if ([...running.values()].includes(handle.address)) return { status: "running" };
      return {
        status: "terminal",
        exitCode: 0,
        signal: null,
        reason: null,
        protocolState: null,
        ok: true,
      };
    },
    async result(request) {
      return options.resultFor?.(request) ?? { status: "settled", value: "ok" };
    },
    async cleanup(_request, handle) {
      for (const [launchId, address] of [...running]) {
        if (address === handle.address) stop(launchId);
      }
      return { status: "cleaned" };
    },
  };
  return {
    adapter,
    launches,
    events,
    handles,
    running,
    launchIds: () => launches.map((launch) => launch.launchId),
    activeCount: () => running.size,
    maxActive: () => maxActive,
    finish: stop,
  };
}

interface HcLedgerLaunch {
  readonly address: string;
  readonly runId: string | undefined;
  readonly operationKey: string | undefined;
  readonly mode: string | undefined;
  readonly name: string | null;
}

/**
 * Actual hc worker adapter with its real capability flags (both enforcement flags false) over a
 * deterministic in-process port plus an independent launch/stop ledger. Terminals stay running
 * until the test releases their address through an explicit barrier; removal records the stop.
 */
function createActualHcQueueAdapter(options: {
  readonly outcomes?: readonly ("success" | "invalid-output" | "running")[];
} = {}) {
  const fake = createFakeHcPort({
    templates: ["claude"],
    outcomes: options.outcomes ?? ["running"],
  });
  const launches: HcLedgerLaunch[] = [];
  const stops: HcLedgerLaunch[] = [];
  const active = new Map<string, HcLedgerLaunch>();
  let maxActive = 0;
  let writerOverlapViolations = 0;
  const port: HcPort = {
    ...fake,
    async runTerminal(input: HcRunInput): Promise<HcRunResult> {
      const activeBefore = [...active.values()].map((entry) => entry.mode);
      const result = await fake.runTerminal(input);
      const record: HcLedgerLaunch = {
        address: result.address,
        runId: input.labels?.["argos/v2/run"],
        operationKey: input.labels?.["argos/v2/operation"],
        mode: input.labels?.["argos/v2/mode"],
        name: result.name,
      };
      if (record.mode === "shared-checkout" && active.size > 0) writerOverlapViolations += 1;
      if (activeBefore.includes("shared-checkout")) writerOverlapViolations += 1;
      launches.push(record);
      active.set(result.address, record);
      if (active.size > maxActive) maxActive = active.size;
      return result;
    },
    async removeTerminal(terminal: string): Promise<HcRemoveResult> {
      const result = await fake.removeTerminal(terminal);
      const record = active.get(terminal);
      if (record !== undefined) {
        active.delete(terminal);
        stops.push(record);
      }
      return result;
    },
  };
  const adapter = createHcWorkerAdapter({
    port,
    templates: [{ name: "claude", description: "claude", command: "claude", error: null }],
  });
  const release = (address: string): void => {
    fake.releaseTerminal(address, {
      text: encodeFramedStructuredResult(JSON.stringify("ok")),
    });
  };
  return {
    adapter,
    fake,
    launches,
    stops,
    release,
    activeRecords: () => [...active.values()],
    activeCount: () => active.size,
    activeModes: () => [...active.values()].map((entry) => entry.mode),
    maxActive: () => maxActive,
    writerOverlapViolations: () => writerOverlapViolations,
  };
}

function openFixtureHost(
  fixture: Fixture,
  options: {
    readonly adapter: WorkerAttemptAdapter;
    readonly resolver: CheckoutResolver;
    readonly clock?: V2Clock;
    readonly evaluator?: V2WorkflowEvaluator;
    readonly storage?: V2HostOptions["storage"];
  },
): Promise<V2Host> {
  return V2Host.open({
    home: fixture.home,
    clock: options.clock ?? { now: () => NOW },
    authenticate: () => undefined,
    artifactProvider: artifactProvider(),
    adapters: { hc: options.adapter },
    workflowEvaluator: options.evaluator ?? queueEvaluator(),
    workerPollMs: 1,
    checkoutResolver: options.resolver,
    ...(options.storage === undefined ? {} : { storage: options.storage }),
  }).then((host) => {
    openHosts.add(host);
    return host;
  });
}

interface StoredDocView {
  readonly kind: string;
  readonly key?: string;
  readonly value: Record<string, unknown>;
}

async function legacyHistoryStorage(
  fixture: Fixture,
  tamper: (doc: StoredDocView) => Record<string, unknown> | undefined,
): Promise<V2HostOptions["storage"]> {
  const base = await openNodeSqliteStorage(join(fixture.home, "argos.sqlite"));
  return new Proxy(base, {
    get(target, property) {
      if (property === "document") {
        return async (id: unknown, at: unknown, context: unknown) => {
          const stored = await (target.document as (...args: unknown[]) => Promise<any>)(
            id,
            at,
            context,
          );
          if (stored === undefined) return undefined;
          const record = stored.record as { readonly kind: string; readonly key?: string };
          const value = JSON.parse(JSON.stringify(stored.value)) as Record<string, unknown>;
          const changed = tamper({
            kind: record.kind,
            ...(record.key === undefined ? {} : { key: record.key }),
            value,
          });
          return changed === undefined ? stored : { ...stored, value: changed };
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as unknown as V2HostOptions["storage"];
}

async function persistedCapacity(fixture: Fixture): Promise<Record<string, unknown>> {
  const storage = await openNodeSqliteStorage(join(fixture.home, "argos.sqlite"));
  try {
    const page = await storage.scanDocuments(
      { scope: { kind: "session" }, at: "current" },
      256,
      undefined,
      BACKGROUND_CONTEXT,
    );
    for (const item of page.items) {
      if (item.kind !== "argos.v2.capacity") continue;
      const stored = await storage.document(item.id, "current", BACKGROUND_CONTEXT);
      if (stored === undefined) continue;
      return JSON.parse(JSON.stringify(stored.value)) as Record<string, unknown>;
    }
    throw new Error("capacity document was not found");
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
}

function perPathWorkersMatch(capacity: Record<string, unknown>, expected: Record<string, number>): boolean {
  const actual = capacity["checkoutWorkers"];
  if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
  const found = actual as Record<string, unknown>;
  const keys = Object.keys(found).sort();
  if (keys.length !== Object.keys(expected).length) return false;
  return keys.every((key, index) => {
    const expectedKeys = Object.keys(expected).sort();
    return key === expectedKeys[index] && found[key] === expected[key];
  });
}

function expectPerPathWorkers(capacity: Record<string, unknown>, expected: Record<string, number>): void {
  const actual = capacity["checkoutWorkers"] as Record<string, number> | undefined;
  expect(actual).toBeDefined();
  expect(perPathWorkersMatch(capacity, expected)).toBe(true);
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

async function waitTerminal(host: V2Host, runId: string) {
  let found: NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>> | undefined;
  await waitFor(async () => {
    const state = await host.getRunState(runId);
    if (
      state !== undefined &&
      (state.status === "completed" ||
        state.status === "failed" ||
        state.status === "suspended" ||
        state.status === "cancelled")
    ) {
      found = state;
      return true;
    }
    return false;
  }, "terminal run state");
  return found as NonNullable<typeof found>;
}

function admitRequest(
  fixture: Fixture,
  requestId: string,
  cwd: string,
  mode:
    | "read-only"
    | "explicit-read-only"
    | "shared-checkout"
    | "branch-writers"
    | "branch-readers" = "read-only",
) {
  return { requestId, source: SOURCE, cwd, input: { mode } };
}

async function waitingHistory(host: V2Host, runId: string): Promise<V2HistoryDocumentValue> {
  const history = await host.getHistory(runId);
  if (history === undefined) throw new Error("history missing");
  return history;
}

function expectWaitingWithoutCapacity(history: V2HistoryDocumentValue): void {
  expect(history.entries).toHaveLength(1);
  expect(history.entries[0]?.kind).toBe("agent");
  expect(history.entries[0]?.status).toBe("pending");
  expect(history.entries[0]?.workerReserved).toBe(false);
  expect(history.workerAttempts).toHaveLength(0);
  expect(history.reservations.attempts).toBe(0);
  expect(history.reservations.workers).toBe(0);
  expect(history.reservations.activeWorkers).toBe(0);
}

function retryableReaderAdapterResult(projectRoot: string) {
  return (request: WorkerAttemptIdentity): WorkerAttemptOutcome => {
    if (
      request.workerWriteMode === "read-only" &&
      request.attempt === 1 &&
      request.projectRoot === projectRoot
    ) {
      return {
        status: "failed",
        failure: { code: "operation_failed", message: "retryable reader failure" },
        confirmed: true,
        retryable: true,
      };
    }
    return { status: "settled", value: "ok" };
  };
}

async function startRetryBehindWriter() {
  const fixture = makeFixture("shared-checkout", { maxWorkersPerHome: 2 });
  const resolver = resolverFor(new Map());
  const ledger = createLedgerAdapter({
    enforcesReadOnly: true,
    resultFor: retryableReaderAdapterResult(fixture.projectA),
  });
  const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
  const reader = await host.admit(
    admitRequest(fixture, "retry-reader", fixture.projectA, "read-only"),
  );
  await waitFor(() => ledger.launches.length === 1, "retryable reader first launch");
  expect(ledger.launches[0]?.workerWriteMode).toBe("read-only");
  const writer = await host.admit(
    admitRequest(fixture, "retry-writer", fixture.projectA, "shared-checkout"),
  );
  await waitFor(
    async () => (await host.getHistory(writer.runId))?.entries.length === 1,
    "older writer queued",
  );
  expectWaitingWithoutCapacity(await waitingHistory(host, writer.runId));
  return { fixture, resolver, ledger, host, reader, writer };
}

async function failReaderAndWaitRetry(host: V2Host, ledger: ReturnType<typeof createLedgerAdapter>, readerRunId: string): Promise<V2HistoryDocumentValue> {
  ledger.finish(ledger.launches[0]?.launchId as string);
  await waitFor(async () => {
    const history = await host.getHistory(readerRunId);
    return (
      history?.entries[0]?.attempt === 2 &&
      history.workerAttempts.length === 1 &&
      history.reservations.activeWorkers === 0
    );
  }, "retry queued without slot or attempt charge");
  const waiting = await waitForRetryWaitingState(host, readerRunId);
  return waiting;
}

async function waitForRetryWaitingState(host: V2Host, readerRunId: string): Promise<V2HistoryDocumentValue> {
  const waiting = await waitingHistory(host, readerRunId);
  expect(waiting.entries).toHaveLength(1);
  expect(waiting.entries[0]).toMatchObject({
    status: "pending",
    attempt: 2,
    attempts: 2,
    workerReserved: false,
    reservationReleased: true,
  });
  expect(waiting.entries[0]?.attemptFailures).toHaveLength(1);
  expect(waiting.workerAttempts).toHaveLength(1);
  expect(waiting.workerAttempts[0]).toMatchObject({
    attempt: 1,
    phase: "failed",
    cleanup: "done",
    retryEligible: true,
  });
  expect(waiting.reservations).toEqual({
    operations: 1,
    workers: 1,
    attempts: 1,
    activeWorkers: 0,
  });
  return waiting;
}

async function startCapacityBlocker(
  fixture: Fixture,
  host: V2Host,
  ledger: ReturnType<typeof createLedgerAdapter>,
) {
  const blocker = await host.admit(
    admitRequest(fixture, "retry-capacity-blocker", fixture.projectB, "read-only"),
  );
  await waitFor(() => ledger.launches.length === 3, "capacity blocker launch");
  expect(ledger.launches[2]?.runId).toBe(blocker.runId);
  expect(ledger.activeCount()).toBe(2);
  return blocker;
}

describe("Phase 4 durable checkout queue", () => {
  it("W02 denies a queued writer after revocation before launch and removes its waiting request", async () => {
    const fixture = makeFixture("shared-checkout");
    const ledger = createLedgerAdapter({ enforcesReadOnly: false });
    const resolver = resolverFor(new Map());
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const first = await host.admit(admitRequest(fixture, "w02-first", fixture.projectA, "shared-checkout"));
      await waitFor(() => ledger.launches.length === 1, "first writer launch");
      const second = await host.admit(admitRequest(fixture, "w02-second", fixture.projectA, "shared-checkout"));
      await waitFor(async () => {
        const history = await host.getHistory(second.runId);
        return history?.entries.length === 1;
      }, "second writer waiting request");
      expectWaitingWithoutCapacity(await waitingHistory(host, second.runId));
      expect(ledger.launches).toHaveLength(1);

      writePolicy(fixture, "read-only");
      const suspended = await waitTerminal(host, second.runId);
      expect(suspended.status).toBe("suspended");
      expect(suspended.suspensionReason).toContain("policy_denied");
      expect(ledger.launches).toHaveLength(1);
      expect((await waitingHistory(host, second.runId)).workerAttempts).toHaveLength(0);

      ledger.finish(ledger.launches[0]?.launchId as string);
      expect((await waitTerminal(host, first.runId)).status).toBe("completed");
      const reader = await host.admit(admitRequest(fixture, "w02-reader", fixture.projectA, "read-only"));
      await waitFor(() => ledger.launches.length === 2, "reader launch after revoked ticket removal");
      expect(ledger.launches[1]?.workerWriteMode).toBe("read-only");
      ledger.finish(ledger.launches[1]?.launchId as string);
      expect((await waitTerminal(host, reader.runId)).status).toBe("completed");
    } finally {
      await closeFixtureHost(host);
    }

    // Requesting a writer under a read-only policy is denied before any queue/attempt/launch.
    const readOnlyFixture = makeFixture("read-only");
    const readOnlyLedger = createLedgerAdapter({ enforcesReadOnly: false });
    const readOnlyHost = await openFixtureHost(readOnlyFixture, {
      adapter: readOnlyLedger.adapter,
      resolver: resolverFor(new Map()),
    });
    try {
      const admitted = await readOnlyHost.admit(
        admitRequest(readOnlyFixture, "w02-denied", readOnlyFixture.projectA, "shared-checkout"),
      );
      const failed = await waitTerminal(readOnlyHost, admitted.runId);
      expect(failed.status).toBe("failed");
      expect(failed.failure?.code).toBe("policy_denied");
      expect(readOnlyLedger.launches).toEqual([]);
      expect((await readOnlyHost.getHistory(admitted.runId))?.entries).toEqual([]);
    } finally {
      await closeFixtureHost(readOnlyHost);
    }
  });

  it("W05 serializes writers through root, subdirectory and symlink aliases with one active owner", async () => {
    const fixture = makeFixture("shared-checkout");
    const repo = makeDir(join(fixture.base, "repo"));
    const sub = makeDir(join(repo, "sub"));
    const alias = join(fixture.base, "alias");
    symlinkSync(repo, alias, "dir");
    const resolver = resolverFor(new Map([[repo, repo], [sub, repo], [alias, repo]]));
    const ledger = createLedgerAdapter({ enforcesReadOnly: false });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const rootRun = await host.admit(admitRequest(fixture, "w05-root", repo, "shared-checkout"));
      await waitFor(() => ledger.launches.length === 1, "alias root writer launch");
      const subRun = await host.admit(admitRequest(fixture, "w05-sub", sub, "shared-checkout"));
      const aliasRun = await host.admit(admitRequest(fixture, "w05-alias", alias, "shared-checkout"));
      await waitFor(async () => {
        const subHistory = await host.getHistory(subRun.runId);
        const aliasHistory = await host.getHistory(aliasRun.runId);
        return subHistory?.entries.length === 1 && aliasHistory?.entries.length === 1;
      }, "alias queued requests");
      expectWaitingWithoutCapacity(await waitingHistory(host, subRun.runId));
      expectWaitingWithoutCapacity(await waitingHistory(host, aliasRun.runId));
      expect(ledger.launches).toHaveLength(1);
      expect(ledger.maxActive()).toBe(1);

      const runs = [rootRun, subRun, aliasRun];
      for (let index = 0; index < runs.length; index += 1) {
        const launchId = ledger.launches[index]?.launchId as string;
        ledger.finish(launchId);
        if (index < runs.length - 1) {
          await waitFor(() => ledger.launches.length === index + 2, `alias writer ${String(index + 2)} launch`);
        } else {
          expect((await waitTerminal(host, runs[index]!.runId)).status).toBe("completed");
        }
      }
      expect(ledger.launches).toHaveLength(3);
      expect(ledger.maxActive()).toBe(1);
      for (const run of runs) {
        expect((await waitTerminal(host, run.runId)).status).toBe("completed");
        expect((await waitingHistory(host, run.runId)).workerAttempts[0]?.checkout?.key).toBe(repo);
      }
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("W06 runs readers together, then the queued writer before the late reader across runs", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createLedgerAdapter({ enforcesReadOnly: true });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const readerA = await host.admit(admitRequest(fixture, "w06-reader-a", fixture.projectA, "read-only"));
      const readerB = await host.admit(admitRequest(fixture, "w06-reader-b", fixture.projectA, "read-only"));
      await waitFor(() => ledger.launches.length === 2, "two overlapping reader launches");
      expect(ledger.activeCount()).toBe(2);
      expect(ledger.maxActive()).toBe(2);

      const writer = await host.admit(admitRequest(fixture, "w06-writer", fixture.projectA, "shared-checkout"));
      await waitFor(async () => (await host.getHistory(writer.runId))?.entries.length === 1, "queued writer request");
      expectWaitingWithoutCapacity(await waitingHistory(host, writer.runId));
      const lateReader = await host.admit(admitRequest(fixture, "w06-late-reader", fixture.projectA, "read-only"));
      await waitFor(async () => (await host.getHistory(lateReader.runId))?.entries.length === 1, "late reader request");
      expectWaitingWithoutCapacity(await waitingHistory(host, lateReader.runId));
      expect(ledger.launches).toHaveLength(2);
      expect(ledger.activeCount()).toBe(2);

      ledger.finish(ledger.launches[0]?.launchId as string);
      await waitFor(() => ledger.activeCount() === 1, "first reader stop");
      await sleep(20);
      expect(ledger.launches).toHaveLength(2);
      expect(await host.getRunState(writer.runId)).toMatchObject({ status: "running" });
      expect(await host.getRunState(lateReader.runId)).toMatchObject({ status: "running" });

      ledger.finish(ledger.launches[1]?.launchId as string);
      await waitFor(() => ledger.launches.length === 3, "writer launch after reader batch");
      expect(ledger.launches[2]?.workerWriteMode).toBe("shared-checkout");
      expect(ledger.launches[2]?.runId).toBe(writer.runId);
      expect(ledger.activeCount()).toBe(1);
      await sleep(20);
      expect(ledger.launches).toHaveLength(3);

      ledger.finish(ledger.launches[2]?.launchId as string);
      await waitFor(() => ledger.launches.length === 4, "late reader launch after writer");
      expect(ledger.launches[3]?.workerWriteMode).toBe("read-only");
      expect(ledger.launches[3]?.runId).toBe(lateReader.runId);
      ledger.finish(ledger.launches[3]?.launchId as string);
      for (const run of [readerA, readerB, writer, lateReader]) {
        expect((await waitTerminal(host, run.runId)).status).toBe("completed");
      }
      expect(ledger.maxActive()).toBe(2);
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("W06 executes a reader batch, queued writer and late reader in branch order", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createLedgerAdapter({ enforcesReadOnly: true });
    const host = await openFixtureHost(fixture, {
      evaluator: parallelBranchEvaluator([
        { prompt: "Read 0", write: "read-only" },
        { prompt: "Read 1", write: "read-only" },
        { prompt: "Write 2", write: "shared-checkout" },
        { prompt: "Read 3", write: "read-only" },
      ]),
      adapter: ledger.adapter,
      resolver,
    });
    try {
      const admitted = await host.admit(admitRequest(fixture, "w06-branches", fixture.projectA, "read-only"));
      await waitFor(() => ledger.launches.length === 2, "two overlapping branch readers");
      expect(ledger.activeCount()).toBe(2);
      expect(ledger.maxActive()).toBe(2);
      const readerLaunchIds = ledger.launchIds();
      ledger.finish(readerLaunchIds[0] as string);
      ledger.finish(readerLaunchIds[1] as string);
      await waitFor(() => ledger.launches.length === 3, "writer branch launch");
      expect(ledger.launches[2]?.workerWriteMode).toBe("shared-checkout");
      expect(ledger.activeCount()).toBe(1);
      ledger.finish(ledger.launches[2]?.launchId as string);
      await waitFor(() => ledger.launches.length === 4, "late reader branch launch");
      expect(ledger.launches[3]?.workerWriteMode).toBe("read-only");
      ledger.finish(ledger.launches[3]?.launchId as string);
      expect((await waitTerminal(host, admitted.runId)).status).toBe("completed");
      expect(ledger.maxActive()).toBe(2);
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("R3 W06 overlaps actual hc declared readers, then runs queued writer before late reader under shared-checkout grant", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const hc = createActualHcQueueAdapter();
    const host = await openFixtureHost(fixture, { adapter: hc.adapter, resolver });
    try {
      expect(hc.adapter.capabilities).toMatchObject({
        enforcesReadOnly: false,
        enforcesWorktreeIsolation: false,
      });
      expect(hc.adapter.capabilities.accessModes).toEqual(["read-only", "shared-checkout"]);

      const readerA = await host.admit(
        admitRequest(fixture, "r3-w06-reader-a", fixture.projectA, "read-only"),
      );
      const readerB = await host.admit(
        admitRequest(fixture, "r3-w06-reader-b", fixture.projectA, "explicit-read-only"),
      );
      await waitFor(
        () => hc.launches.length === 2 && hc.activeCount() === 2,
        "two overlapping actual hc reader launches",
      );
      expect(hc.maxActive()).toBe(2);
      for (const runId of [readerA.runId, readerB.runId]) {
        const attempt = (await waitingHistory(host, runId)).workerAttempts[0];
        expect(attempt).toMatchObject({
          workerWriteMode: "read-only",
          exclusiveCheckout: false,
        });
      }
      expect(hc.launches.map((launch) => launch.mode)).toEqual(["read-only", "read-only"]);

      const writer = await host.admit(
        admitRequest(fixture, "r3-w06-writer", fixture.projectA, "shared-checkout"),
      );
      await waitFor(
        async () => (await host.getHistory(writer.runId))?.entries.length === 1,
        "queued hc writer request",
      );
      expectWaitingWithoutCapacity(await waitingHistory(host, writer.runId));
      const lateReader = await host.admit(
        admitRequest(fixture, "r3-w06-late-reader", fixture.projectA, "read-only"),
      );
      await waitFor(
        async () => (await host.getHistory(lateReader.runId))?.entries.length === 1,
        "late hc reader request",
      );
      expectWaitingWithoutCapacity(await waitingHistory(host, lateReader.runId));
      const lateInspection = await host.inspectRun(lateReader.runId);
      const lateWaiting = lateInspection.checkout?.requests.find(
        (request) => request.state === "waiting",
      );
      expect(lateWaiting).toMatchObject({
        mode: "read-only",
        state: "waiting",
        reason: "queue",
        blockingRunId: writer.runId,
      });
      expect(lateWaiting?.blockingAttemptId).toBeUndefined();
      expect(hc.launches).toHaveLength(2);
      expect(hc.activeModes()).toEqual(["read-only", "read-only"]);

      hc.release(hc.launches[0]!.address);
      await waitFor(() => hc.activeCount() === 1, "first actual hc reader stopped");
      await sleep(20);
      expect(hc.launches).toHaveLength(2);
      expect(hc.launches[2]).toBeUndefined();
      hc.release(hc.launches[1]!.address);
      await waitFor(() => hc.launches.length === 3, "actual hc writer launch after reader batch");
      expect(hc.launches[2]).toMatchObject({ runId: writer.runId, mode: "shared-checkout" });
      expect(hc.activeModes()).toEqual(["shared-checkout"]);
      await sleep(20);
      expect(hc.launches).toHaveLength(3);

      hc.release(hc.launches[2]!.address);
      await waitFor(() => hc.launches.length === 4, "late actual hc reader launch after writer");
      expect(hc.launches[3]).toMatchObject({ runId: lateReader.runId, mode: "read-only" });
      expect(hc.activeModes()).toEqual(["read-only"]);
      hc.release(hc.launches[3]!.address);
      for (const run of [readerA, readerB, writer, lateReader]) {
        expect((await waitTerminal(host, run.runId)).status).toBe("completed");
      }
      expect(hc.launches).toHaveLength(4);
      expect(hc.stops).toHaveLength(4);
      expect(hc.maxActive()).toBe(2);
      expect(hc.writerOverlapViolations()).toBe(0);
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("R3 W06 executes an actual hc declared reader batch, queued writer and late reader in branch order", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const hc = createActualHcQueueAdapter();
    const host = await openFixtureHost(fixture, {
      adapter: hc.adapter,
      resolver,
      evaluator: parallelBranchEvaluator([
        { prompt: "Read 0" },
        { prompt: "Read 1", write: "read-only" },
        { prompt: "Write 2", write: "shared-checkout" },
        { prompt: "Read 3" },
      ]),
    });
    try {
      const admitted = await host.admit(
        admitRequest(fixture, "r3-w06-branches", fixture.projectA, "read-only"),
      );
      await waitFor(
        () => hc.launches.length === 2 && hc.activeCount() === 2,
        "two overlapping actual hc branch readers",
      );
      expect(hc.maxActive()).toBe(2);
      const attempts = (await waitingHistory(host, admitted.runId)).workerAttempts;
      expect(attempts.map((attempt) => attempt.workerWriteMode)).toEqual(["read-only", "read-only"]);
      expect(attempts.every((attempt) => attempt.exclusiveCheckout === false)).toBe(true);
      expect(attempts.map((attempt) => attempt.branchPath)).toEqual(["0.0", "0.1"]);

      hc.release(hc.launches[0]!.address);
      await waitFor(() => hc.activeCount() === 1, "first actual hc branch reader stopped");
      await sleep(20);
      expect(hc.launches).toHaveLength(2);
      hc.release(hc.launches[1]!.address);
      await waitFor(() => hc.launches.length === 3, "actual hc branch writer launch");
      expect(hc.launches[2]?.mode).toBe("shared-checkout");
      expect(hc.activeModes()).toEqual(["shared-checkout"]);
      await sleep(20);
      expect(hc.launches).toHaveLength(3);
      hc.release(hc.launches[2]!.address);
      await waitFor(() => hc.launches.length === 4, "late actual hc branch reader launch");
      expect(hc.launches[3]?.mode).toBe("read-only");
      expect(hc.activeModes()).toEqual(["read-only"]);
      hc.release(hc.launches[3]!.address);
      expect((await waitTerminal(host, admitted.runId)).status).toBe("completed");
      expect(hc.launches).toHaveLength(4);
      expect(hc.stops).toHaveLength(4);
      expect(hc.maxActive()).toBe(2);
      expect(hc.writerOverlapViolations()).toBe(0);
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("R3 W06 overlaps actual hc declared readers under the read-only grant and denies shared writers before launch", async () => {
    const fixture = makeFixture("read-only");
    const resolver = resolverFor(new Map());
    const hc = createActualHcQueueAdapter();
    const rootEvaluator = queueEvaluator();
    const branchEvaluator = parallelBranchEvaluator([
      { prompt: "Read 0" },
      { prompt: "Read 1", write: "read-only" },
    ]);
    const evaluator: V2WorkflowEvaluator = async (request) => {
      const raw = request.input as { readonly mode?: unknown };
      return raw?.mode === "r3-branch-readers"
        ? await branchEvaluator(request)
        : await rootEvaluator(request);
    };
    const host = await openFixtureHost(fixture, { adapter: hc.adapter, resolver, evaluator });
    try {
      const readerA = await host.admit(
        admitRequest(fixture, "r3-w06-grant-reader-a", fixture.projectA, "read-only"),
      );
      const readerB = await host.admit(
        admitRequest(fixture, "r3-w06-grant-reader-b", fixture.projectA, "explicit-read-only"),
      );
      await waitFor(
        () => hc.launches.length === 2 && hc.activeCount() === 2,
        "two overlapping hc readers under read-only grant",
      );
      for (const runId of [readerA.runId, readerB.runId]) {
        expect((await waitingHistory(host, runId)).workerAttempts[0]).toMatchObject({
          workerWriteMode: "read-only",
          exclusiveCheckout: false,
        });
      }
      hc.release(hc.launches[0]!.address);
      hc.release(hc.launches[1]!.address);
      expect((await waitTerminal(host, readerA.runId)).status).toBe("completed");
      expect((await waitTerminal(host, readerB.runId)).status).toBe("completed");
      expect(hc.stops).toHaveLength(2);

      const branchRun = await host.admit({
        requestId: "r3-w06-grant-branches",
        source: SOURCE,
        cwd: fixture.projectA,
        input: { mode: "r3-branch-readers" },
      });
      await waitFor(
        () => hc.launches.length === 4 && hc.activeCount() === 2,
        "two overlapping hc branch readers under read-only grant",
      );
      const branchAttempts = (await waitingHistory(host, branchRun.runId)).workerAttempts;
      expect(branchAttempts.every((attempt) => attempt.exclusiveCheckout === false)).toBe(true);
      expect(branchAttempts.map((attempt) => attempt.branchPath)).toEqual(["0.0", "0.1"]);
      hc.release(hc.launches[2]!.address);
      hc.release(hc.launches[3]!.address);
      expect((await waitTerminal(host, branchRun.runId)).status).toBe("completed");
      expect(hc.stops).toHaveLength(4);

      const denied = await host.admit(
        admitRequest(fixture, "r3-w06-grant-denied-writer", fixture.projectA, "shared-checkout"),
      );
      const failed = await waitTerminal(host, denied.runId);
      expect(failed.status).toBe("failed");
      expect(failed.failure?.code).toBe("policy_denied");
      expect(hc.launches).toHaveLength(4);
      expect((await host.getHistory(denied.runId))?.entries).toEqual([]);
      expect(hc.maxActive()).toBe(2);
      expect(hc.writerOverlapViolations()).toBe(0);
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("R3 W06 never overlaps actual hc readers with an inspection hold until acknowledgement", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const hc = createActualHcQueueAdapter({ outcomes: ["invalid-output", "running"] });
    const host = await openFixtureHost(fixture, { adapter: hc.adapter, resolver });
    try {
      const writer = await host.admit({
        requestId: "r3-w06-hold-writer",
        source: SOURCE,
        cwd: fixture.projectA,
        input: { mode: "caught-shared-checkout" },
      });
      const completed = await waitTerminal(host, writer.runId);
      expect(completed.status).toBe("completed");
      expect(completed.result).toEqual({
        value: { caught: expect.objectContaining({ code: "invalid_output" }) },
      });
      const history = await waitingHistory(host, writer.runId);
      expect(history.workerAttempts).toHaveLength(1);
      expect(history.workerAttempts[0]).toMatchObject({
        phase: "failed",
        cleanup: "done",
        stopVerified: true,
        inspectionHold: true,
        checkoutHeld: true,
        exclusiveCheckout: true,
        workerWriteMode: "shared-checkout",
      });
      expect(hc.launches).toHaveLength(1);
      const heldInspection = await host.inspectRun(writer.runId);
      const held = heldInspection.checkout?.requests.find((request) => request.state === "held");
      expect(held).toMatchObject({
        state: "held",
        reason: "inspection_hold",
        mode: "shared-checkout",
        blockingRunId: writer.runId,
        attemptId: history.workerAttempts[0]?.launchId,
      });
      expect(held?.generation).toBeGreaterThan(0);
      expect(held?.checkout).toMatch(/^[0-9a-f]{64}$/u);

      const readerA = await host.admit(
        admitRequest(fixture, "r3-w06-hold-reader-a", fixture.projectA, "read-only"),
      );
      const readerB = await host.admit(
        admitRequest(fixture, "r3-w06-hold-reader-b", fixture.projectA, "explicit-read-only"),
      );
      await waitFor(
        async () =>
          (await waitingHistory(host, readerA.runId)).entries.length === 1 &&
          (await waitingHistory(host, readerB.runId)).entries.length === 1,
        "readers queued behind held writer",
      );
      await sleep(20);
      expect(hc.launches).toHaveLength(1);
      const readerInspection = await host.inspectRun(readerA.runId);
      expect(
        readerInspection.checkout?.requests.find((request) => request.state === "waiting"),
      ).toMatchObject({
        state: "waiting",
        reason: "queue",
        blockingRunId: writer.runId,
        blockingAttemptId: held?.attemptId,
        blockingGeneration: held?.generation,
      });

      const acknowledged = await host.acknowledgeCheckout(
        writer.runId,
        held!.attemptId!,
        held!.generation!,
        held!.checkout!,
      );
      expect(acknowledged).toMatchObject({
        runId: writer.runId,
        attempt: held!.attemptId,
        generation: held!.generation,
        checkout: held!.checkout,
        mode: "shared-checkout",
      });
      await waitFor(
        () => hc.launches.length === 3 && hc.activeCount() === 2,
        "two actual hc readers launch after acknowledgement",
      );
      expect(hc.launches.slice(1).map((launch) => launch.mode)).toEqual(["read-only", "read-only"]);
      expect(hc.maxActive()).toBe(2);
      hc.release(hc.launches[1]!.address);
      hc.release(hc.launches[2]!.address);
      expect((await waitTerminal(host, readerA.runId)).status).toBe("completed");
      expect((await waitTerminal(host, readerB.runId)).status).toBe("completed");
      expect(hc.launches).toHaveLength(3);
      expect(hc.writerOverlapViolations()).toBe(0);
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("R3 preserves an old exclusive reader reservation conservatively across startup", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createLedgerAdapter({ enforcesReadOnly: false });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const oldReader = await host.admit(
        admitRequest(fixture, "r3-old-exclusive-reader", fixture.projectA, "read-only"),
      );
      await waitFor(() => ledger.launches.length === 1, "old reader launch");
      await closeFixtureHost(host);

      const storage = await legacyHistoryStorage(fixture, (doc) => {
        if (doc.kind !== "argos.v2.history") return undefined;
        const entries = doc.value["entries"];
        if (Array.isArray(entries)) {
          for (const entry of entries) {
            if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
            const record = entry as Record<string, unknown>;
            if (record["kind"] === "agent") record["exclusiveCheckout"] = true;
          }
        }
        const attempts = doc.value["workerAttempts"];
        if (Array.isArray(attempts)) {
          for (const attempt of attempts) {
            if (typeof attempt !== "object" || attempt === null || Array.isArray(attempt)) continue;
            (attempt as Record<string, unknown>)["exclusiveCheckout"] = true;
          }
        }
        return doc.value;
      });
      const reopened = await openFixtureHost(fixture, {
        adapter: ledger.adapter,
        resolver,
        storage,
      });
      try {
        await waitFor(
          async () => (await reopened.getRunState(oldReader.runId))?.status === "running",
          "old exclusive reader recovered active",
        );
        expect(
          (await waitingHistory(reopened, oldReader.runId)).workerAttempts[0]?.exclusiveCheckout,
        ).toBe(true);
        const successor = await reopened.admit(
          admitRequest(fixture, "r3-old-exclusive-successor", fixture.projectA, "read-only"),
        );
        await waitFor(
          async () => (await waitingHistory(reopened, successor.runId)).entries.length === 1,
          "new reader queued behind old exclusive owner",
        );
        expectWaitingWithoutCapacity(await waitingHistory(reopened, successor.runId));
        await sleep(20);
        expect(ledger.launches).toHaveLength(1);
        const waiting = await reopened.inspectRun(successor.runId);
        expect(waiting.checkout?.requests.find((request) => request.state === "waiting")).toMatchObject({
          state: "waiting",
          reason: "queue",
          blockingRunId: oldReader.runId,
        });
        ledger.finish(ledger.launches[0]!.launchId);
        await waitFor(
          () => ledger.launches.length === 2,
          "successor reader launch after old exclusive release",
        );
        expect(ledger.launches[1]?.workerWriteMode).toBe("read-only");
        ledger.finish(ledger.launches[1]!.launchId);
        expect((await waitTerminal(reopened, oldReader.runId)).status).toBe("completed");
        expect((await waitTerminal(reopened, successor.runId)).status).toBe("completed");
      } finally {
        await closeFixtureHost(reopened);
      }
    } finally {
      await closeFixtureHost(host).catch(() => undefined);
    }
  });

  it("W07 overlaps writers on distinct checkouts without blocking each other", async () => {
    const fixture = makeFixture("shared-checkout");
    const linkedA = makeDir(join(fixture.base, "linked-a"));
    const linkedB = makeDir(join(fixture.base, "linked-b"));
    const resolver = resolverFor(new Map([[linkedA, linkedA], [linkedB, linkedB]]));
    const ledger = createLedgerAdapter({ enforcesReadOnly: false });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const runA = await host.admit(admitRequest(fixture, "w07-a", linkedA, "shared-checkout"));
      const runB = await host.admit(admitRequest(fixture, "w07-b", linkedB, "shared-checkout"));
      await waitFor(() => ledger.launches.length === 2, "distinct checkout writer overlap");
      expect(ledger.activeCount()).toBe(2);
      expect(new Set(ledger.launches.map((launch) => launch.projectRoot))).toEqual(
        new Set([linkedA, linkedB]),
      );
      expect(
        new Set(
          ledger.launches.map((launch) =>
            (launch as WorkerAttemptIdentity & { readonly checkout?: CheckoutIdentitySnapshot }).checkout?.key,
          ),
        ),
      ).toEqual(
        new Set([linkedA, linkedB]),
      );
      for (const launch of [...ledger.launches]) ledger.finish(launch.launchId);
      expect((await waitTerminal(host, runA.runId)).status).toBe("completed");
      expect((await waitTerminal(host, runB.runId)).status).toBe("completed");
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("R2 coordinates same-root filesystem aliases across restart with an independent launch ledger", async () => {
    const fixture = makeFixture("shared-checkout", { maxWorkersPerHome: 2 });
    const repoA = makeDir(join(fixture.base, "bind-alias-a"));
    const repoB = makeDir(join(fixture.base, "bind-alias-b"));
    const other = makeDir(join(fixture.base, "exact-root-other"));
    const sharedRootId = "9007199254740993:18446744073709551615";
    const distinctRootId = "9007199254740993:18446744073709551614";
    const resolver: CheckoutResolver = (projectRoot) => {
      if (projectRoot === repoA || projectRoot === repoB) {
        return { ok: true, identity: gitIdentity(projectRoot, projectRoot, sharedRootId) };
      }
      if (projectRoot === other) {
        return { ok: true, identity: gitIdentity(projectRoot, projectRoot, distinctRootId) };
      }
      return { ok: true, identity: gitIdentity(projectRoot, projectRoot) };
    };
    const ledger = createLedgerAdapter({ enforcesReadOnly: true });
    const firstHost = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let holder = {} as { readonly runId: string };
    let queuedWriter = {} as { readonly runId: string };
    let lateReader = {} as { readonly runId: string };
    let otherWriter = {} as { readonly runId: string };
    await (async () => {
      holder = await firstHost.admit(
        admitRequest(fixture, "r2-alias-writer-a", repoA, "shared-checkout"),
      );
      await waitFor(() => ledger.launches.length === 1, "alias writer A launch");
      expect(ledger.launches[0]?.workerWriteMode).toBe("shared-checkout");
      // Same exact rootId via a different canonical path (bind-mount style alias) must queue.
      queuedWriter = await firstHost.admit(
        admitRequest(fixture, "r2-alias-writer-b", repoB, "shared-checkout"),
      );
      await waitFor(
        async () => (await firstHost.getHistory(queuedWriter.runId))?.entries.length === 1,
        "alias writer B queued",
      );
      expectWaitingWithoutCapacity(await waitingHistory(firstHost, queuedWriter.runId));
      lateReader = await firstHost.admit(
        admitRequest(fixture, "r2-alias-late-reader", repoA, "read-only"),
      );
      await waitFor(
        async () => (await firstHost.getHistory(lateReader.runId))?.entries.length === 1,
        "alias late reader queued",
      );
      expectWaitingWithoutCapacity(await waitingHistory(firstHost, lateReader.runId));
      expect(ledger.launches).toHaveLength(1);

      // Root identities differing by one above Number.MAX_SAFE_INTEGER remain distinct, so a
      // writer on an unrelated checkout overlaps the active alias owner.
      otherWriter = await firstHost.admit(
        admitRequest(fixture, "r2-exact-root-other", other, "shared-checkout"),
      );
      await waitFor(() => ledger.launches.length === 2, "exact-root other writer launch");
      expect(ledger.activeCount()).toBe(2);
      expect(new Set(ledger.launches.map((launch) => launch.projectRoot))).toEqual(
        new Set([repoA, other]),
      );
      ledger.finish(ledger.launches[1]?.launchId as string);
      await waitFor(() => ledger.activeCount() === 1, "exact-root other writer stop");
      expect((await waitTerminal(firstHost, otherWriter.runId)).status).toBe("completed");
      expect(ledger.launches).toHaveLength(2);
      await closeFixtureHost(firstHost);

      const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        await waitFor(
          async () => (await reopened.getRunState(holder.runId))?.status === "running",
          "alias holder recovered after restart",
        );
        expectWaitingWithoutCapacity(await waitingHistory(reopened, queuedWriter.runId));
        expectWaitingWithoutCapacity(await waitingHistory(reopened, lateReader.runId));
        expect(ledger.launches).toHaveLength(2);
        expect(ledger.activeCount()).toBe(1);

        ledger.finish(ledger.launches[0]?.launchId as string);
        await waitFor(() => ledger.launches.length === 3, "alias writer B after restart release");
        expect(ledger.launches[2]?.runId).toBe(queuedWriter.runId);
        expect(ledger.launches[2]?.workerWriteMode).toBe("shared-checkout");
        await sleep(20);
        expect(ledger.launches).toHaveLength(3);
        ledger.finish(ledger.launches[2]?.launchId as string);
        await waitFor(() => ledger.launches.length === 4, "alias late reader after writer B");
        expect(ledger.launches[3]?.runId).toBe(lateReader.runId);
        expect(ledger.launches[3]?.workerWriteMode).toBe("read-only");
        ledger.finish(ledger.launches[3]?.launchId as string);
        for (const run of [holder, queuedWriter, lateReader, otherWriter]) {
          expect((await waitTerminal(reopened, run.runId)).status).toBe("completed");
        }
        expect(ledger.maxActive()).toBe(2);
      } finally {
        await closeFixtureHost(reopened);
      }
    })();
  });

  it("R2 keeps path conflicts when the same path resolves to a replaced root identity", async () => {
    const fixture = makeFixture("shared-checkout", { maxWorkersPerHome: 2 });
    const repo = makeDir(join(fixture.base, "replaced-repo"));
    let rootId = "700:800";
    const resolver: CheckoutResolver = (projectRoot) => ({
      ok: true,
      identity: gitIdentity(projectRoot, projectRoot, rootId),
    });
    const ledger = createLedgerAdapter({ enforcesReadOnly: true });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const first = await host.admit(
        admitRequest(fixture, "r2-path-holder", repo, "shared-checkout"),
      );
      await waitFor(() => ledger.launches.length === 1, "path holder launch");
      rootId = "900:1000";
      const second = await host.admit(
        admitRequest(fixture, "r2-path-replaced", repo, "shared-checkout"),
      );
      await waitFor(
        async () => (await host.getHistory(second.runId))?.entries.length === 1,
        "replaced-root writer queued",
      );
      expectWaitingWithoutCapacity(await waitingHistory(host, second.runId));
      const reader = await host.admit(
        admitRequest(fixture, "r2-path-late-reader", repo, "read-only"),
      );
      await waitFor(
        async () => (await host.getHistory(reader.runId))?.entries.length === 1,
        "replaced-root late reader queued",
      );
      expectWaitingWithoutCapacity(await waitingHistory(host, reader.runId));
      await sleep(20);
      expect(ledger.launches).toHaveLength(1);
      ledger.finish(ledger.launches[0]?.launchId as string);
      await waitFor(() => ledger.launches.length === 2, "replaced-root writer launch");
      expect(ledger.launches[1]?.runId).toBe(second.runId);
      ledger.finish(ledger.launches[1]?.launchId as string);
      await waitFor(() => ledger.launches.length === 3, "replaced-root late reader launch");
      expect(ledger.launches[2]?.runId).toBe(reader.runId);
      ledger.finish(ledger.launches[2]?.launchId as string);
      for (const run of [first, second, reader]) {
        expect((await waitTerminal(host, run.runId)).status).toBe("completed");
      }
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("R2 reconstructs old private capacity records from history before accepting alias work", async () => {
    const fixture = makeFixture("shared-checkout", { maxWorkersPerHome: 2 });
    const aliasA = makeDir(join(fixture.base, "reconstruct-a"));
    const aliasB = makeDir(join(fixture.base, "reconstruct-b"));
    const sharedRootId = "42:9007199254740993";
    const resolver: CheckoutResolver = (projectRoot) =>
      projectRoot === aliasA || projectRoot === aliasB
        ? { ok: true, identity: gitIdentity(projectRoot, projectRoot, sharedRootId) }
        : { ok: true, identity: gitIdentity(projectRoot, projectRoot) };
    const ledger = createLedgerAdapter({ enforcesReadOnly: true });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    const holder = await host.admit(
      admitRequest(fixture, "r2-reconstruct-holder", aliasA, "shared-checkout"),
    );
    await waitFor(() => ledger.launches.length === 1, "reconstruct holder launch");
    const successor = await host.admit(
      admitRequest(fixture, "r2-reconstruct-successor", aliasB, "shared-checkout"),
    );
    await waitFor(
      async () => (await host.getHistory(successor.runId))?.entries.length === 1,
      "reconstruct successor queued",
    );
    expectWaitingWithoutCapacity(await waitingHistory(host, successor.runId));
    await closeFixtureHost(host);

    const storage = await legacyHistoryStorage(fixture, (doc) => {
      if (doc.kind !== "argos.v2.capacity") return undefined;
      doc.value["version"] = 2;
      const queue = doc.value["queue"];
      if (Array.isArray(queue)) {
        for (const entry of queue) {
          if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
            delete (entry as Record<string, unknown>)["checkoutRootId"];
          }
        }
      }
      const leases = doc.value["checkoutLeases"];
      if (typeof leases === "object" && leases !== null && !Array.isArray(leases)) {
        for (const entry of Object.values(leases as Record<string, unknown>)) {
          if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
            delete (entry as Record<string, unknown>)["checkoutRootId"];
          }
        }
      }
      return doc.value;
    });
    const reopened = await openFixtureHost(fixture, {
      adapter: ledger.adapter,
      resolver,
      storage,
    });
    try {
      await waitFor(
        async () => (await reopened.getRunState(holder.runId))?.status === "running",
        "reconstructed holder running",
      );
      expectWaitingWithoutCapacity(await waitingHistory(reopened, successor.runId));
      expect(ledger.launches).toHaveLength(1);
      ledger.finish(ledger.launches[0]?.launchId as string);
      await waitFor(() => ledger.launches.length === 2, "reconstructed alias successor launch");
      expect(ledger.launches[1]?.runId).toBe(successor.runId);
      expect(ledger.launches[1]?.workerWriteMode).toBe("shared-checkout");
      ledger.finish(ledger.launches[1]?.launchId as string);
      expect((await waitTerminal(reopened, holder.runId)).status).toBe("completed");
      expect((await waitTerminal(reopened, successor.runId)).status).toBe("completed");
    } finally {
      await closeFixtureHost(reopened);
    }
  });

  it("R3 counts alias readers per path and releases without phantoms in both orders", async () => {
    for (const order of ["a-first", "b-first"] as const) {
      const fixture = makeFixture("shared-checkout", { maxWorkersPerHome: 4 });
      const repoA = makeDir(join(fixture.base, `reader-count-${order}-a`));
      const repoB = makeDir(join(fixture.base, `reader-count-${order}-b`));
      const sharedRootId = "5150:9007199254740993";
      const resolver: CheckoutResolver = (projectRoot) =>
        projectRoot === repoA || projectRoot === repoB
          ? { ok: true, identity: gitIdentity(projectRoot, projectRoot, sharedRootId) }
          : { ok: true, identity: gitIdentity(projectRoot, projectRoot) };
      const ledger = createLedgerAdapter({ enforcesReadOnly: false });
      const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        const readerA = await host.admit(
          admitRequest(fixture, `r3-reader-count-${order}-a`, repoA, "read-only"),
        );
        const readerB = await host.admit(
          admitRequest(fixture, `r3-reader-count-${order}-b`, repoB, "read-only"),
        );
        await waitFor(
          () => ledger.launches.length === 2 && ledger.activeCount() === 2,
          `${order} alias readers overlap`,
        );
        expect(ledger.launches.map((launch) => launch.projectRoot)).toEqual([repoA, repoB]);
        expect(
          ledger.launches.map(
            (launch) => (launch as WorkerAttemptIdentity & { readonly checkout?: CheckoutIdentitySnapshot }).checkout?.rootId,
          ),
        ).toEqual([sharedRootId, sharedRootId]);
        expectPerPathWorkers(await persistedCapacity(fixture), {
          [repoA]: 1,
          [repoB]: 1,
        });

        const writer = await host.admit(
          admitRequest(fixture, `r3-reader-count-${order}-writer`, repoA, "shared-checkout"),
        );
        await waitFor(
          async () => (await host.getHistory(writer.runId))?.entries.length === 1,
          `${order} writer queued behind alias readers`,
        );
        expectWaitingWithoutCapacity(await waitingHistory(host, writer.runId));
        await sleep(10);
        expect(ledger.launches).toHaveLength(2);

        const firstRun = order === "a-first" ? readerA : readerB;
        const secondRun = order === "a-first" ? readerB : readerA;
        const firstKey = order === "a-first" ? repoA : repoB;
        const secondKey = order === "a-first" ? repoB : repoA;
        const firstLaunch = ledger.launches.find((launch) => launch.runId === firstRun.runId);
        const secondLaunch = ledger.launches.find((launch) => launch.runId === secondRun.runId);
        expect(firstLaunch).toBeDefined();
        expect(secondLaunch).toBeDefined();
        ledger.finish(firstLaunch?.launchId as string);
        let firstReleaseCapacity: Record<string, unknown> | undefined;
        await waitFor(async () => {
          firstReleaseCapacity = await persistedCapacity(fixture);
          return perPathWorkersMatch(firstReleaseCapacity, { [secondKey]: 1 });
        }, `${order} exact first-release count without phantom ${firstKey}`);
        expectPerPathWorkers(firstReleaseCapacity as Record<string, unknown>, { [secondKey]: 1 });
        expect((await waitTerminal(host, firstRun.runId)).status).toBe("completed");
        expect(ledger.launches).toHaveLength(2);
        expect(ledger.activeCount()).toBe(1);

        ledger.finish(secondLaunch?.launchId as string);
        await waitFor(
          () => ledger.launches.length === 3,
          `${order} queued writer enters after both alias readers`,
        );
        expect(ledger.launches[2]?.runId).toBe(writer.runId);
        let writerCapacity: Record<string, unknown> | undefined;
        await waitFor(async () => {
          writerCapacity = await persistedCapacity(fixture);
          return perPathWorkersMatch(writerCapacity, { [repoA]: 1 });
        }, `${order} writer owns only its path count`);
        expectPerPathWorkers(writerCapacity as Record<string, unknown>, { [repoA]: 1 });
        const writerLaunch = ledger.launches[2];
        ledger.finish(writerLaunch?.launchId as string);
        let releasedCapacity: Record<string, unknown> | undefined;
        await waitFor(async () => {
          releasedCapacity = await persistedCapacity(fixture);
          return perPathWorkersMatch(releasedCapacity, {});
        }, `${order} no phantom counts after all releases`);
        expectPerPathWorkers(releasedCapacity as Record<string, unknown>, {});
        expect((await waitTerminal(host, writer.runId)).status).toBe("completed");
      } finally {
        await closeFixtureHost(host);
      }
    }
  });

  it("R3 restores exact alias reader counts across restart and releases without phantoms", async () => {
    const fixture = makeFixture("shared-checkout", { maxWorkersPerHome: 4 });
    const repoA = makeDir(join(fixture.base, "restart-reader-count-a"));
    const repoB = makeDir(join(fixture.base, "restart-reader-count-b"));
    const sharedRootId = "6140:9007199254740995";
    const resolver: CheckoutResolver = (projectRoot) =>
      projectRoot === repoA || projectRoot === repoB
        ? { ok: true, identity: gitIdentity(projectRoot, projectRoot, sharedRootId) }
        : { ok: true, identity: gitIdentity(projectRoot, projectRoot) };
    const ledger = createLedgerAdapter({ enforcesReadOnly: false });
    const firstHost = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    const readerA = await firstHost.admit(
      admitRequest(fixture, "r3-restart-reader-count-a", repoA, "read-only"),
    );
    const readerB = await firstHost.admit(
      admitRequest(fixture, "r3-restart-reader-count-b", repoB, "read-only"),
    );
    await waitFor(
      () => ledger.launches.length === 2 && ledger.activeCount() === 2,
      "restart alias readers overlap",
    );
    await closeFixtureHost(firstHost);

    const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      await waitFor(
        async () =>
          (await reopened.getRunState(readerA.runId))?.status === "running" &&
          (await reopened.getRunState(readerB.runId))?.status === "running",
        "alias readers active after restart",
      );
      expect(ledger.launches).toHaveLength(2);
      expect(ledger.activeCount()).toBe(2);
      expectPerPathWorkers(await persistedCapacity(fixture), {
        [repoA]: 1,
        [repoB]: 1,
      });

      const writer = await reopened.admit(
        admitRequest(fixture, "r3-restart-reader-count-writer", repoA, "shared-checkout"),
      );
      await waitFor(
        async () => (await reopened.getHistory(writer.runId))?.entries.length === 1,
        "restart writer queued behind alias readers",
      );
      expectWaitingWithoutCapacity(await waitingHistory(reopened, writer.runId));
      const firstLaunch = ledger.launches.find((launch) => launch.runId === readerA.runId);
      const secondLaunch = ledger.launches.find((launch) => launch.runId === readerB.runId);
      ledger.finish(firstLaunch?.launchId as string);
      let restartFirstCapacity: Record<string, unknown> | undefined;
      await waitFor(async () => {
        restartFirstCapacity = await persistedCapacity(fixture);
        return perPathWorkersMatch(restartFirstCapacity, { [repoB]: 1 });
      }, "restart exact count after first release");
      expectPerPathWorkers(restartFirstCapacity as Record<string, unknown>, { [repoB]: 1 });
      expect(ledger.launches).toHaveLength(2);

      ledger.finish(secondLaunch?.launchId as string);
      await waitFor(
        () => ledger.launches.length === 3,
        "restart writer enters after both alias readers",
      );
      expect(ledger.launches[2]?.runId).toBe(writer.runId);
      const writerLaunch = ledger.launches[2];
      ledger.finish(writerLaunch?.launchId as string);
      let restartReleasedCapacity: Record<string, unknown> | undefined;
      await waitFor(async () => {
        restartReleasedCapacity = await persistedCapacity(fixture);
        return perPathWorkersMatch(restartReleasedCapacity, {});
      }, "restart no phantom counts after all releases");
      expectPerPathWorkers(restartReleasedCapacity as Record<string, unknown>, {});
      for (const run of [readerA, readerB, writer]) {
        expect((await waitTerminal(reopened, run.runId)).status).toBe("completed");
      }
    } finally {
      await closeFixtureHost(reopened);
    }
  });

  it("preserves ticket order across restart so the queued writer precedes a late reader", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createLedgerAdapter({ enforcesReadOnly: true });
    const firstHost = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    const holder = await firstHost.admit(
      admitRequest(fixture, "restart-holder", fixture.projectA, "shared-checkout"),
    );
    await waitFor(() => ledger.launches.length === 1, "restart holder launch");
    const writer = await firstHost.admit(
      admitRequest(fixture, "restart-writer", fixture.projectA, "shared-checkout"),
    );
    await waitFor(async () => (await firstHost.getHistory(writer.runId))?.entries.length === 1, "queued writer");
    expectWaitingWithoutCapacity(await waitingHistory(firstHost, writer.runId));
    const lateReader = await firstHost.admit(
      admitRequest(fixture, "restart-late-reader", fixture.projectA, "read-only"),
    );
    await waitFor(async () => (await firstHost.getHistory(lateReader.runId))?.entries.length === 1, "late reader");
    expectWaitingWithoutCapacity(await waitingHistory(firstHost, lateReader.runId));
    await closeFixtureHost(firstHost);

    const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      await waitFor(async () => (await reopened.getRunState(holder.runId))?.status === "running", "recovered holder running");
      expectWaitingWithoutCapacity(await waitingHistory(reopened, writer.runId));
      expectWaitingWithoutCapacity(await waitingHistory(reopened, lateReader.runId));
      expect(ledger.launches).toHaveLength(1);
      ledger.finish(ledger.launches[0]?.launchId as string);
      await waitFor(() => ledger.launches.length === 2, "writer launch after restart release");
      expect(ledger.launches[1]?.runId).toBe(writer.runId);
      expect(ledger.launches[1]?.workerWriteMode).toBe("shared-checkout");
      await sleep(20);
      expect(ledger.launches).toHaveLength(2);
      ledger.finish(ledger.launches[1]?.launchId as string);
      await waitFor(() => ledger.launches.length === 3, "late reader launch after restart writer");
      expect(ledger.launches[2]?.runId).toBe(lateReader.runId);
      ledger.finish(ledger.launches[2]?.launchId as string);
      for (const run of [holder, writer, lateReader]) {
        expect((await waitTerminal(reopened, run.runId)).status).toBe("completed");
      }
    } finally {
      await closeFixtureHost(reopened);
    }
  });

  it("atomically removes a cancelled queue head and cancelled queued branches", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createLedgerAdapter({ enforcesReadOnly: true });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const holder = await host.admit(admitRequest(fixture, "cancel-holder", fixture.projectA, "shared-checkout"));
      await waitFor(() => ledger.launches.length === 1, "cancellation holder launch");
      const cancelled = await host.admit(admitRequest(fixture, "cancel-head", fixture.projectA, "shared-checkout"));
      await waitFor(async () => (await host.getHistory(cancelled.runId))?.entries.length === 1, "cancel queue head request");
      const successor = await host.admit(admitRequest(fixture, "cancel-successor", fixture.projectA, "shared-checkout"));
      await waitFor(async () => (await host.getHistory(successor.runId))?.entries.length === 1, "successor request");
      expectWaitingWithoutCapacity(await waitingHistory(host, cancelled.runId));
      expectWaitingWithoutCapacity(await waitingHistory(host, successor.runId));

      const cancelledResult = await host.cancel(cancelled.runId);
      expect(cancelledResult.status).toBe("cancelled");
      const cancelledHistory = await waitingHistory(host, cancelled.runId);
      expect(cancelledHistory.workerAttempts).toHaveLength(0);
      expect(cancelledHistory.entries[0]?.workerReserved).toBe(false);
      ledger.finish(ledger.launches[0]?.launchId as string);
      await waitFor(() => ledger.launches.length === 2, "successor launch after cancelled head");
      expect(ledger.launches[1]?.runId).toBe(successor.runId);
      expect((await waitTerminal(host, holder.runId)).status).toBe("completed");
      ledger.finish(ledger.launches[1]?.launchId as string);
      expect((await waitTerminal(host, successor.runId)).status).toBe("completed");
      expect(ledger.launches).toHaveLength(2);

      // Cancelling a run with two queued writer branches removes both tickets atomically.
      const holder2 = await host.admit(admitRequest(fixture, "cancel-branch-holder", fixture.projectA, "shared-checkout"));
      await waitFor(() => ledger.launches.length === 3, "second cancellation holder launch");
      const branchRun = await host.admit(
        admitRequest(fixture, "cancel-branches", fixture.projectA, "branch-readers"),
      );
      await waitFor(async () => {
        const history = await host.getHistory(branchRun.runId);
        return history?.entries.filter((entry) => entry.kind === "agent").length === 2;
      }, "two queued branch requests");
      const branchHistory = await waitingHistory(host, branchRun.runId);
      expect(branchHistory.workerAttempts).toHaveLength(0);
      expect(branchHistory.reservations.activeWorkers).toBe(0);
      const branchCancel = await host.cancel(branchRun.runId);
      expect(branchCancel.status).toBe("cancelled");
      expect((await waitingHistory(host, branchRun.runId)).workerAttempts).toHaveLength(0);
      const next = await host.admit(admitRequest(fixture, "cancel-next", fixture.projectA, "shared-checkout"));
      await waitFor(async () => (await host.getHistory(next.runId))?.entries.length === 1, "next queued writer");
      ledger.finish(ledger.launches[2]?.launchId as string);
      await waitFor(() => ledger.launches.length === 4, "next writer launch after cancelled branches");
      expect(ledger.launches[3]?.runId).toBe(next.runId);
      expect(ledger.launches.some((launch) => launch.runId === branchRun.runId)).toBe(false);
      ledger.finish(ledger.launches[3]?.launchId as string);
      expect((await waitTerminal(host, holder2.runId)).status).toBe("completed");
      expect((await waitTerminal(host, next.runId)).status).toBe("completed");
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("removes an expired queued waiter and wakes later work without launching it", async () => {
    const fixture = makeFixture("shared-checkout", { runDeadlineMs: 60_000 });
    let now = NOW;
    const clock: V2Clock = { now: () => now };
    const resolver = resolverFor(new Map());
    const ledger = createLedgerAdapter({ enforcesReadOnly: false });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver, clock });
    try {
      const holder = await host.admit(admitRequest(fixture, "deadline-holder", fixture.projectA, "shared-checkout"));
      await waitFor(() => ledger.launches.length === 1, "deadline holder launch");
      writePolicy(fixture, "shared-checkout", { runDeadlineMs: 100 });
      const expired = await host.admit(admitRequest(fixture, "deadline-expired", fixture.projectA, "shared-checkout"));
      await waitFor(async () => (await host.getHistory(expired.runId))?.entries.length === 1, "expired queued request");
      expectWaitingWithoutCapacity(await waitingHistory(host, expired.runId));
      now += 200;
      const failed = await waitTerminal(host, expired.runId);
      expect(failed.status).toBe("failed");
      expect(failed.failure?.code).toBe("run_deadline_exceeded");
      expect(ledger.launches).toHaveLength(1);
      expect((await waitingHistory(host, expired.runId)).workerAttempts).toHaveLength(0);
      ledger.finish(ledger.launches[0]?.launchId as string);
      expect((await waitTerminal(host, holder.runId)).status).toBe("completed");
      writePolicy(fixture, "shared-checkout", { runDeadlineMs: 60_000 });
      const next = await host.admit(admitRequest(fixture, "deadline-next", fixture.projectA, "shared-checkout"));
      await waitFor(() => ledger.launches.length === 2, "next launch after expired waiter");
      expect(ledger.launches[1]?.runId).toBe(next.runId);
      ledger.finish(ledger.launches[1]?.launchId as string);
      expect((await waitTerminal(host, next.runId)).status).toBe("completed");
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("saturates home capacity without charging waiting slots and wakes the oldest request", async () => {
    const fixture = makeFixture("shared-checkout", { maxWorkersPerHome: 2 });
    const resolver = resolverFor(new Map());
    const ledger = createLedgerAdapter({ enforcesReadOnly: false });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const holderA = await host.admit(admitRequest(fixture, "cap-holder-a", fixture.projectA, "shared-checkout"));
      await waitFor(() => ledger.launches.length === 1, "capacity holder A launch");
      const queuedA = await host.admit(admitRequest(fixture, "cap-queued-a", fixture.projectA, "shared-checkout"));
      await waitFor(async () => (await host.getHistory(queuedA.runId))?.entries.length === 1, "queued A request");
      expectWaitingWithoutCapacity(await waitingHistory(host, queuedA.runId));
      const activeB = await host.admit(admitRequest(fixture, "cap-active-b", fixture.projectB, "shared-checkout"));
      await waitFor(() => ledger.launches.length === 2, "second checkout active launch");
      expect(ledger.activeCount()).toBe(2);

      const over = await host.admit(admitRequest(fixture, "cap-over-c", fixture.projectC, "shared-checkout"));
      const failed = await waitTerminal(host, over.runId);
      expect(failed.status).toBe("failed");
      expect(failed.failure?.code).toBe("home_worker_limit");
      expect(ledger.launches).toHaveLength(2);
      expect((await waitingHistory(host, over.runId)).workerAttempts).toHaveLength(0);
      expectWaitingWithoutCapacity(await waitingHistory(host, queuedA.runId));

      ledger.finish(ledger.launches[0]?.launchId as string);
      await waitFor(() => ledger.launches.length === 3, "queued request wake on released capacity");
      expect(ledger.launches[2]?.runId).toBe(queuedA.runId);
      expect(ledger.activeCount()).toBe(2);
      for (const launch of [...ledger.launches.slice(1)]) ledger.finish(launch.launchId);
      expect((await waitTerminal(host, holderA.runId)).status).toBe("completed");
      expect((await waitTerminal(host, queuedA.runId)).status).toBe("completed");
      expect((await waitTerminal(host, activeB.runId)).status).toBe("completed");
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("regression: retry waits with no slot or extra attempt behind an older writer under saturated capacity", async () => {
    const { fixture, ledger, host, reader, writer } = await startRetryBehindWriter();
    try {
      const waiting = await failReaderAndWaitRetry(host, ledger, reader.runId);
      expect(waiting).toEqual(await waitForRetryWaitingState(host, reader.runId));
      await waitFor(() => ledger.launches.length === 2, "older writer proceeds");
      expect(ledger.launches[1]?.runId).toBe(writer.runId);
      expect(ledger.launches[1]?.workerWriteMode).toBe("shared-checkout");
      const blocker = await startCapacityBlocker(fixture, host, ledger);
      await sleep(20);
      expect(ledger.launches).toHaveLength(3);
      expect((await waitForRetryWaitingState(host, reader.runId)).reservations.activeWorkers).toBe(0);

      ledger.finish(ledger.launches[1]?.launchId as string);
      expect((await waitTerminal(host, writer.runId)).status).toBe("completed");
      await waitFor(() => ledger.launches.length === 4, "retry admits after writer release");
      expect(ledger.launches[3]?.runId).toBe(reader.runId);
      expect(ledger.launches[3]?.attempt).toBe(2);
      expect(ledger.launches[3]?.workerWriteMode).toBe("read-only");
      expect(ledger.activeCount()).toBe(2);
      await sleep(20);
      expect(ledger.launches.filter((launch) => launch.runId === reader.runId)).toHaveLength(2);
      const admitted = await waitingHistory(host, reader.runId);
      expect(admitted.workerAttempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
      expect(admitted.workerAttempts[1]?.generation).toBeGreaterThan(
        admitted.workerAttempts[0]?.generation ?? 0,
      );
      expect(admitted.reservations).toEqual({
        operations: 1,
        workers: 1,
        attempts: 2,
        activeWorkers: 1,
      });
      ledger.finish(ledger.launches[3]?.launchId as string);
      ledger.finish(ledger.launches[2]?.launchId as string);
      expect((await waitTerminal(host, reader.runId)).status).toBe("completed");
      expect((await waitTerminal(host, blocker.runId)).status).toBe("completed");
      const finalHistory = await waitingHistory(host, reader.runId);
      expect(finalHistory.reservations).toEqual({
        operations: 1,
        workers: 1,
        attempts: 2,
        activeWorkers: 0,
      });
      expect(finalHistory.workerAttempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
      expect(
        ledger.launches.filter((launch) => launch.runId === reader.runId),
      ).toHaveLength(2);
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("regression: retry waiting state survives restart and still admits the retry exactly once", async () => {
    const { fixture, resolver, ledger, host, reader, writer } = await startRetryBehindWriter();
    try {
      await failReaderAndWaitRetry(host, ledger, reader.runId);
      await waitFor(() => ledger.launches.length === 2, "older writer active before restart");
      expect(ledger.launches[1]?.runId).toBe(writer.runId);
      const blocker = await startCapacityBlocker(fixture, host, ledger);
      await waitForRetryWaitingState(host, reader.runId);
      await closeFixtureHost(host);

      const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        await waitFor(
          async () => (await reopened.getRunState(writer.runId))?.status === "running",
          "writer running after restart",
        );
        await waitForRetryWaitingState(reopened, reader.runId);
        expect(ledger.launches).toHaveLength(3);
        expect(ledger.activeCount()).toBe(2);

        ledger.finish(ledger.launches[1]?.launchId as string);
        await waitFor(() => ledger.launches.length === 4, "retry launch after restart release");
        expect(ledger.launches[3]?.runId).toBe(reader.runId);
        expect(ledger.launches[3]?.attempt).toBe(2);
        await sleep(20);
        expect(ledger.launches.filter((launch) => launch.runId === reader.runId)).toHaveLength(2);
        ledger.finish(ledger.launches[3]?.launchId as string);
        ledger.finish(ledger.launches[2]?.launchId as string);
        expect((await waitTerminal(reopened, reader.runId)).status).toBe("completed");
        expect((await waitTerminal(reopened, blocker.runId)).status).toBe("completed");
        const finalHistory = await waitingHistory(reopened, reader.runId);
        expect(finalHistory.workerAttempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
        expect(finalHistory.reservations).toEqual({
          operations: 1,
          workers: 1,
          attempts: 2,
          activeWorkers: 0,
        });
      } finally {
        await closeFixtureHost(reopened);
      }
    } finally {
      await closeFixtureHost(host).catch(() => undefined);
    }
  });

  it("regression: cancelling a waiting retry removes its ticket without charging a second attempt", async () => {
    const { fixture, ledger, host, reader, writer } = await startRetryBehindWriter();
    try {
      await failReaderAndWaitRetry(host, ledger, reader.runId);
      await waitFor(() => ledger.launches.length === 2, "older writer active before cancellation");
      expect(ledger.launches[1]?.runId).toBe(writer.runId);
      await startCapacityBlocker(fixture, host, ledger);
      await waitForRetryWaitingState(host, reader.runId);

      const cancelled = await host.cancel(reader.runId);
      expect(cancelled.status).toBe("cancelled");
      const cancelledHistory = await waitingHistory(host, reader.runId);
      expect(cancelledHistory.status).toBe("cancelled");
      expect(cancelledHistory.workerAttempts).toHaveLength(1);
      expect(cancelledHistory.workerAttempts[0]?.attempt).toBe(1);
      expect(cancelledHistory.reservations).toEqual({
        operations: 1,
        workers: 1,
        attempts: 1,
        activeWorkers: 0,
      });
      expect(ledger.launches.filter((launch) => launch.runId === reader.runId)).toHaveLength(1);

      ledger.finish(ledger.launches[1]?.launchId as string);
      expect((await waitTerminal(host, writer.runId)).status).toBe("completed");
      const successor = await host.admit(
        admitRequest(fixture, "retry-cancel-successor", fixture.projectC, "shared-checkout"),
      );
      await waitFor(() => ledger.launches.length === 4, "successor launch after cancelled retry");
      expect(ledger.launches[3]?.runId).toBe(successor.runId);
      expect(ledger.launches.some((launch) => launch.runId === reader.runId && launch.attempt === 2)).toBe(
        false,
      );
      ledger.finish(ledger.launches[3]?.launchId as string);
      ledger.finish(ledger.launches[2]?.launchId as string);
      expect((await waitTerminal(host, successor.runId)).status).toBe("completed");
    } finally {
      await closeFixtureHost(host);
    }
  });
  it("regression: legacy history without a frozen entry write mode retries as a reader", async () => {
    const { fixture, resolver, ledger, host, reader, writer } = await startRetryBehindWriter();
    try {
      await failReaderAndWaitRetry(host, ledger, reader.runId);
      await waitFor(() => ledger.launches.length === 2, "older writer active before legacy reopen");
      expect(ledger.launches[1]?.runId).toBe(writer.runId);
      await closeFixtureHost(host);
      const storage = await legacyHistoryStorage(fixture, (doc) => {
        if (doc.kind !== "argos.v2.history") return undefined;
        const entries = doc.value["entries"];
        if (!Array.isArray(entries)) return undefined;
        for (const entry of entries) {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
          const record = entry as Record<string, unknown>;
          if (record["kind"] === "agent" && record["workerWriteMode"] === "read-only") {
            delete record["workerWriteMode"];
          }
        }
        return doc.value;
      });
      const reopened = await openFixtureHost(fixture, {
        adapter: ledger.adapter,
        resolver,
        storage,
      });
      try {
        await waitFor(
          async () => (await reopened.getRunState(writer.runId))?.status === "running",
          "writer running after legacy reopen",
        );
        const waiting = await waitForRetryWaitingState(reopened, reader.runId);
        expect(waiting.entries[0]?.workerWriteMode).toBeUndefined();
        ledger.finish(ledger.launches[1]?.launchId as string);
        await waitFor(() => ledger.launches.length === 3, "legacy retry launch");
        expect(ledger.launches[2]?.runId).toBe(reader.runId);
        expect(ledger.launches[2]?.attempt).toBe(2);
        expect(ledger.launches[2]?.workerWriteMode).toBe("read-only");
        ledger.finish(ledger.launches[2]?.launchId as string);
        expect((await waitTerminal(reopened, reader.runId)).status).toBe("completed");
        const history = await waitingHistory(reopened, reader.runId);
        expect(history.entries[0]?.workerWriteMode).toBeUndefined();
        expect(history.workerAttempts.map((attempt) => attempt.workerWriteMode)).toEqual([
          "read-only",
          "read-only",
        ]);
        expect(history.workerAttempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
        expect(history.reservations).toEqual({
          operations: 1,
          workers: 1,
          attempts: 2,
          activeWorkers: 0,
        });
      } finally {
        await closeFixtureHost(reopened);
      }
    } finally {
      await closeFixtureHost(host).catch(() => undefined);
    }
  });
});

// ------------------------------------------------------------------ queue lease fencing

describe("Phase 4 checkout lease fence", () => {
  function attempt(overrides: Partial<V2WorkerAttemptState> = {}): V2WorkerAttemptState {
    return {
      launchId: "run::0#1",
      operationKey: "run::0",
      invocationId: "inv",
      branchPath: "",
      ordinal: 0,
      attempt: 1,
      executor: "hc",
      target: "hc/claude",
      role: "worker",
      projectRoot: "/tmp/project",
      projectMatchedRoot: "/tmp",
      checkout: {
        version: CHECKOUT_IDENTITY_VERSION,
        kind: "git-worktree",
        key: "/tmp/project",
        projectId: "1:1",
        rootId: "2:2",
        gitDir: "/tmp/project/.git",
        gitDirId: "3:3",
      },
      generation: 2,
      workerWriteMode: "shared-checkout",
      exclusiveCheckout: true,
      checkoutHeld: true,
      name: "argos-0123456789abcdef",
      labels: { "argos/v2/mode": "shared-checkout" },
      phase: "intended",
      crossed: false,
      routingDigest: null,
      handle: null,
      failure: null,
      retryEligible: false,
      cleanup: "none",
      cleanupReason: null,
      startedAt: NOW,
      updatedAt: NOW,
      ...overrides,
    };
  }
  function lease(overrides: Partial<V2CheckoutLease> = {}): V2CheckoutLease {
    return {
      checkoutKey: "/tmp/project",
      checkoutRootId: "2:2",
      runId: "run",
      operationKey: "run::0",
      branchPath: "",
      ordinal: 0,
      attempt: 1,
      launchId: "run::0#1",
      generation: 2,
      mode: "shared-checkout",
      exclusive: true,
      route: null,
      name: "argos-0123456789abcdef",
      labels: { "argos/v2/mode": "shared-checkout" },
      terminal: null,
      ...overrides,
    };
  }

  it("matches only the exact checkout, operation, attempt and generation fence", () => {
    expect(checkoutLeaseMatchesAttempt(lease(), attempt())).toBe(true);
    expect(checkoutLeaseMatchesAttempt(lease({ generation: 1 }), attempt())).toBe(false);
    expect(
      checkoutLeaseMatchesAttempt(
        lease({ attempt: 2, launchId: "run::0#2" }),
        attempt({ attempt: 2, launchId: "run::0#2" }),
      ),
    ).toBe(true);
    expect(
      checkoutLeaseMatchesAttempt(
        lease({ attempt: 1 }),
        attempt({ attempt: 2, launchId: "run::0#2" }),
      ),
    ).toBe(false);
    expect(checkoutLeaseMatchesAttempt(lease({ operationKey: "run::1" }), attempt())).toBe(false);
    expect(
      checkoutLeaseMatchesAttempt(
        lease(),
        attempt({
          projectRoot: "/tmp/other",
          projectMatchedRoot: "/tmp",
          checkout: {
            version: CHECKOUT_IDENTITY_VERSION,
            kind: "git-worktree",
            key: "/tmp/other",
            projectId: "4:4",
            rootId: "5:5",
            gitDir: "/tmp/other/.git",
            gitDirId: "6:6",
          },
        }),
      ),
    ).toBe(false);
    expect(checkoutLeaseMatchesAttempt(lease(), attempt())).toBe(true);
    expect(checkoutLeaseMatchesAttempt(lease({ checkoutRootId: "9:9" }), attempt())).toBe(false);
    const legacyLease = lease();
    delete legacyLease.checkoutRootId;
    expect(checkoutLeaseMatchesAttempt(legacyLease, attempt())).toBe(false);
    expect(checkoutLeaseMatchesAttempt(lease({ branchPath: "0.1" }), attempt())).toBe(false);
    expect(checkoutLeaseMatchesAttempt(lease({ ordinal: 1 }), attempt())).toBe(false);
  });

  it("matches and releases a recovered legacy lease with a root id only on exact matching stop and generation", async () => {
    const legacyAttempt = attempt({ workerWriteMode: "read-only", exclusiveCheckout: false, labels: { "argos/v2/mode": "read-only" }, generation: 2 });
    delete (legacyAttempt as Partial<V2WorkerAttemptState>).checkout;
    const recoveredLease = lease({
      checkoutRootId: "9:9",
      generation: 2,
      mode: "read-only",
      exclusive: false,
      labels: { "argos/v2/mode": "read-only" },
    });
    expect(checkoutLeaseMatchesAttempt(recoveredLease, legacyAttempt)).toBe(true);
    expect(checkoutLeaseMatchesAttempt({ ...recoveredLease, generation: 3 }, legacyAttempt)).toBe(false);
    expect(checkoutLeaseMatchesAttempt({ ...recoveredLease, checkoutKey: "/tmp/other" }, legacyAttempt)).toBe(false);
    const noGeneration = attempt({ workerWriteMode: "read-only", exclusiveCheckout: false, labels: { "argos/v2/mode": "read-only" } });
    delete (noGeneration as Partial<V2WorkerAttemptState>).checkout;
    delete (noGeneration as Partial<V2WorkerAttemptState>).generation;
    expect(checkoutLeaseMatchesAttempt({ ...recoveredLease, generation: 0 }, noGeneration)).toBe(true);
    expect(checkoutLeaseMatchesAttempt({ ...recoveredLease, generation: 1 }, noGeneration)).toBe(false);

    const buildDoc = (leaseGeneration: number) => ({
      activeWorkers: 1,
      checkoutWorkers: { "/tmp/project": 1 },
      exclusiveCheckouts: {},
      checkoutOwners: { "run::0#1": "/tmp/project" },
      checkoutLeases: {
        "run::0#1": { ...recoveredLease, generation: leaseGeneration },
      },
      queue: [],
      nextTicket: 1,
      nextGeneration: Math.max(2, leaseGeneration),
      writerBarrier: {
        version: 1,
        launches: ["run::0#1", "other-legacy-launch"],
        reason: "unverified legacy checkout owners remain",
      },
    });
    const txFor = (doc: ReturnType<typeof buildDoc>) =>
      ({ doc: async () => doc }) as unknown as Parameters<typeof releaseAttemptCheckout>[0];

    // A stale callback for an older generation must not clear the newer lease, owner or barrier.
    const newerDoc = buildDoc(3);
    await releaseAttemptCheckout(txFor(newerDoc), legacyAttempt, NOW);
    expect(newerDoc.checkoutLeases["run::0#1"]?.generation).toBe(3);
    expect(newerDoc.checkoutOwners["run::0#1"]).toBe("/tmp/project");
    expect(newerDoc.checkoutWorkers["/tmp/project"]).toBe(1);
    expect(newerDoc.writerBarrier.launches).toEqual(["other-legacy-launch", "run::0#1"]);
    expect(legacyAttempt.checkoutHeld).toBe(true);

    // Exact matching verified stop clears only this legacy lease/barrier launch and path count.
    const matchingDoc = buildDoc(2);
    await releaseAttemptCheckout(txFor(matchingDoc), legacyAttempt, NOW);
    expect(matchingDoc.checkoutLeases["run::0#1"]).toBeUndefined();
    expect(matchingDoc.checkoutOwners["run::0#1"]).toBeUndefined();
    expect(matchingDoc.checkoutWorkers).toEqual({});
    expect(matchingDoc.writerBarrier.launches).toEqual(["other-legacy-launch"]);
    expect(legacyAttempt.checkoutHeld).toBe(false);
  });

  it("requires the exact admitted owner lease, identity and generation at launch", async () => {
    const key = "/tmp/project";
    const launchId = "run::0#1";
    const capacity = (overrides: {
      readonly lease?: Partial<V2CheckoutLease> | null;
      readonly owners?: Record<string, string>;
      readonly exclusive?: Record<string, string>;
      readonly workers?: Record<string, number>;
    } = {}) => {
      const built =
        overrides.lease === null
          ? {}
          : {
              [launchId]: {
                ...lease(overrides.lease ?? {}),
                ...(overrides.lease?.labels === undefined
                  ? { labels: { ...attempt().labels } }
                  : {}),
              },
            };
      return {
        activeWorkers: 1,
        checkoutWorkers: overrides.workers ?? { [key]: 1 },
        exclusiveCheckouts: overrides.exclusive ?? { [key]: launchId },
        checkoutOwners: overrides.owners ?? { [launchId]: key },
        checkoutLeases: built,
        queue: [],
        nextTicket: 1,
        nextGeneration: 2,
        writerBarrier: null,
      };
    };
    const txFor = (doc: ReturnType<typeof capacity>) =>
      ({ doc: async () => doc }) as unknown as Parameters<typeof acquireAttemptCheckout>[0];
    const held = attempt();
    const heldWith = (overrides: Partial<V2WorkerAttemptState>) => attempt(overrides);

    expect(await acquireAttemptCheckout(txFor(capacity()), held, true, NOW, "run")).toBe(true);
    expect(await attemptCheckoutOwnerMatches(txFor(capacity()), held, true, "run")).toBe(true);
    expect(await acquireAttemptCheckout(txFor(capacity()), heldWith({ generation: 3 }), true, NOW, "run")).toBe(false);
    const withoutGeneration = heldWith({});
    delete (withoutGeneration as Partial<V2WorkerAttemptState>).generation;
    expect(await acquireAttemptCheckout(txFor(capacity()), withoutGeneration, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity()), heldWith({ exclusiveCheckout: false }), true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ lease: null })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ lease: { generation: 1 } })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ lease: { mode: "read-only" } })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ lease: { exclusive: false } })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ lease: { name: "argos-ffffffffffffffff" } })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ lease: { labels: { "argos/v2/mode": "read-only" } } })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ lease: { runId: "other-run" } })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ lease: { branchPath: "0.1" } })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ lease: { ordinal: 1 } })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ owners: {} })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ exclusive: {} })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ exclusive: { [key]: "run::0#2" } })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity({ workers: { [key]: 2 } })), held, true, NOW, "run")).toBe(false);
    expect(await acquireAttemptCheckout(txFor(capacity()), heldWith({ checkoutHeld: false }), true, NOW, "run")).toBe(false);
    const missingCheckout = heldWith({});
    delete (missingCheckout as Partial<V2WorkerAttemptState>).checkout;
    expect(await acquireAttemptCheckout(txFor(capacity()), missingCheckout, true, NOW, "run")).toBe(false);
    expect(await attemptCheckoutOwnerMatches(txFor(capacity({ lease: { generation: 1 } })), held, true, "run")).toBe(false);

    // Frozen route identity: non-null route assertions must agree across attempt, lease and the
    // currently verified adapter route; pre-binding nulls assert nothing and remain safe.
    const routeA = "d".repeat(64);
    const routeB = "e".repeat(64);
    const routedAttempt = heldWith({ routingDigest: routeA });
    const routedLease: Partial<V2CheckoutLease> = { route: routeA };
    expect(
      await acquireAttemptCheckout(
        txFor(capacity({ lease: routedLease })),
        routedAttempt,
        true,
        NOW,
        "run",
        routeA,
      ),
    ).toBe(true);
    expect(
      await attemptCheckoutOwnerMatches(
        txFor(capacity({ lease: routedLease })),
        routedAttempt,
        true,
        "run",
        routeA,
      ),
    ).toBe(true);
    // Negative: mutate only the lease route; every other identity field still matches.
    expect(
      await acquireAttemptCheckout(
        txFor(capacity({ lease: { route: routeB } })),
        routedAttempt,
        true,
        NOW,
        "run",
        routeA,
      ),
    ).toBe(false);
    expect(
      await attemptCheckoutOwnerMatches(
        txFor(capacity({ lease: { route: routeB } })),
        routedAttempt,
        true,
        "run",
        routeA,
      ),
    ).toBe(false);
    expect(
      await acquireAttemptCheckout(
        txFor(capacity({ lease: { route: routeB } })),
        routedAttempt,
        true,
        NOW,
        "run",
      ),
    ).toBe(false);
    // Mutating only the attempt route also fails closed.
    expect(
      await attemptCheckoutOwnerMatches(
        txFor(capacity({ lease: routedLease })),
        heldWith({ routingDigest: routeB }),
        true,
        "run",
        routeA,
      ),
    ).toBe(false);
    // A frozen lease route must match the verified current adapter route even while the attempt
    // record is still pre-binding (null); the inverse pre-binding attempt with no lease route is
    // allowed and the lease route is bound when the crossing acquires it.
    expect(
      await attemptCheckoutOwnerMatches(
        txFor(capacity({ lease: routedLease })),
        held,
        true,
        "run",
        routeA,
      ),
    ).toBe(true);
    expect(
      await attemptCheckoutOwnerMatches(
        txFor(capacity({ lease: routedLease })),
        held,
        true,
        "run",
        routeB,
      ),
    ).toBe(false);
    expect(
      await attemptCheckoutOwnerMatches(txFor(capacity()), held, true, "run", routeA),
    ).toBe(true);
    expect(
      await attemptCheckoutOwnerMatches(
        txFor(capacity({ lease: { route: routeB } })),
        routedAttempt,
        true,
        "run",
        routeA,
      ),
    ).toBe(false);
    const bindDoc = capacity();
    const bindTx = { doc: async () => bindDoc } as unknown as Parameters<typeof acquireAttemptCheckout>[0];
    expect(
      await acquireAttemptCheckout(bindTx, routedAttempt, true, NOW, "run", routeA),
    ).toBe(true);
    expect(bindDoc.checkoutLeases[launchId]?.route).toBe(routeA);

    // Non-exclusive held readers match only with no exclusive holder for the checkout.
    const reader = attempt({
      workerWriteMode: "read-only",
      exclusiveCheckout: false,
      labels: { "argos/v2/mode": "read-only" },
    });
    const readerLease: Partial<V2CheckoutLease> = {
      mode: "read-only",
      exclusive: false,
      labels: { "argos/v2/mode": "read-only" },
    };
    expect(
      await acquireAttemptCheckout(
        txFor(capacity({ lease: readerLease, exclusive: {}, workers: { [key]: 2 } })),
        reader,
        false,
        NOW,
        "run",
      ),
    ).toBe(true);
    expect(
      await acquireAttemptCheckout(
        txFor(
          capacity({
            lease: readerLease,
            exclusive: { [key]: "run::0#2" },
            workers: { [key]: 2 },
          }),
        ),
        reader,
        false,
        NOW,
        "run",
      ),
    ).toBe(false);
  });
});
