/**
 * Phase 6 checkout acknowledgement and visibility tests (process-free).
 *
 * Exercises W09/W10 acknowledgement success and refusal paths with deterministic in-process
 * doubles, an independent launch/stop ledger and an explicit authentication gate: authenticated
 * release of one matching inspection hold, wrong checkout/generation, unverified stop, duplicate
 * and stale acknowledgement against a successor, reopen/discoverability, privacy and bounded
 * status/waiting diagnostics including queued blockers with no assigned attempt.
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
import { V2Host, type V2HostOptions } from "../../src/v2/durable/host.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import type { ReplayConsumedEntry, ReplayOutcome } from "../../src/v2/evaluator/bridge.js";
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
  WorkerCleanupResult,
  WorkerHandle,
  WorkerLaunchResult,
  WorkerStatusResult,
} from "../../src/v2/adapters/port.js";
import type { WorkerWriteMode } from "../../src/v2/policy.js";
import type {
  V2HistoryDocumentValue,
  V2WorkerAttemptState,
} from "../../src/v2/durable/documents.js";
import { validateEventEnvelope, EventEnvelopeSchema } from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { handleRunsRpc } from "../../src/v2/rpc/runs.js";
import type { RunDetail, RunSummary } from "../../src/v2/rpc/protocol.js";
import {
  handleDecisionsRpc,
  type V2GateRpcHost,
} from "../../src/v2/rpc/decisions.js";
import { buildRunDetail } from "../../src/v2/rpc/summary.js";

const SOURCE = "export default {};\n";
const INPUT_SCHEMA = {
  kind: "object" as const,
  shape: { write: { kind: "string" as const }, caught: { kind: "boolean" as const } },
};
const OUTPUT_SCHEMA = { kind: "string" as const };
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
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempBase(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-ack-")));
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
  const fixture: Fixture = { base, home, projectA, projectB };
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

function acknowledgementEvaluator(): V2WorkflowEvaluator {
  return async (request) => {
    const rawInput = request.input as { readonly write?: unknown; readonly caught?: unknown };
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
              prompt: "PROMPT_SENTINEL_ACK",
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

interface LedgerConfig {
  readonly enforcesReadOnly?: boolean;
  readonly resultOutcome?: (request: WorkerAttemptIdentity) => WorkerAttemptOutcome;
  readonly onLaunch?: (request: WorkerAttemptIdentity, projectRoot: string) => void;
}

function createLedgerAdapter(config: LedgerConfig = {}) {
  let sequence = 0;
  const records = new Map<string, TerminalRecord>();
  const launchCalls: WorkerAttemptIdentity[] = [];
  const stops: string[] = [];
  const blockedCleanups = new Set<string>();
  const capabilities: WorkerAdapterCapabilities = {
    executor: "hc",
    identity: "labels",
    adoption: "verified-unique",
    status: "poll",
    result: "structured-json",
    cleanup: "kill-then-remove",
    metering: "none",
    accessModes: ["read-only", "shared-checkout"],
    enforcesReadOnly: config.enforcesReadOnly === true,
    enforcesWorktreeIsolation: false,
  };
  const adapter: WorkerAttemptAdapter = {
    executor: "hc",
    routingIdentity: "c".repeat(64),
    capabilities,
    async adopt(request): Promise<WorkerAdoptionResult> {
      const record = records.get(request.launchId);
      if (record === undefined || record.removed) return { status: "absent" };
      return { status: "found", handle: record.handle };
    },
    async launch(request): Promise<WorkerLaunchResult> {
      launchCalls.push(request);
      sequence += 1;
      const address = `ack-term-${String(sequence)}`;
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
        resultOutcome: config.resultOutcome?.(request) ?? { status: "settled", value: "ok" },
        removed: false,
      };
      records.set(request.launchId, record);
      config.onLaunch?.(request, request.projectRoot);
      return { status: "launched", handle };
    },
    async status(_request, handle): Promise<WorkerStatusResult> {
      const record = [...records.values()].find((candidate) => candidate.address === handle.address);
      if (record === undefined) return { status: "uncertain", reason: "terminal identity is missing" };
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
    async result(_request, handle): Promise<WorkerAttemptOutcome> {
      const record = [...records.values()].find((candidate) => candidate.address === handle.address);
      if (record === undefined || !record.exited) {
        throw new Error("result read before terminal exit");
      }
      return record.resultOutcome;
    },
    async cleanup(_request, handle): Promise<WorkerCleanupResult> {
      const record = [...records.values()].find((candidate) => candidate.address === handle.address);
      if (record === undefined || record.removed) return { status: "absent" };
      if (blockedCleanups.has(record.request.launchId)) {
        return { status: "unresolved", reason: "delayed stop after cancellation" };
      }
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
  return { adapter, records, launchCalls, stops, blockedCleanups, finish };
}

async function openFixtureHost(
  fixture: Fixture,
  options: {
    readonly adapter: WorkerAttemptAdapter;
    readonly resolver: CheckoutResolver;
    readonly authenticate?: V2HostOptions["authenticate"];
  },
): Promise<V2Host> {
  return V2Host.open({
    home: fixture.home,
    authenticate: options.authenticate ?? (() => undefined),
    artifactProvider: artifactProvider(),
    adapters: { hc: options.adapter },
    workflowEvaluator: acknowledgementEvaluator(),
    workerPollMs: 1,
    checkoutResolver: options.resolver,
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

async function statusDetail(host: V2Host, runId: string): Promise<RunDetail> {
  const result = (await handleRunsRpc("run.status", { runId }, host)) as {
    readonly run: RunDetail;
  };
  return result.run;
}

async function listSummary(host: V2Host, runId: string): Promise<RunSummary | undefined> {
  const result = (await handleRunsRpc("run.list", {}, host)) as {
    readonly runs: readonly RunSummary[];
  };
  return result.runs.find((run) => run.runId === runId);
}

async function expectErrorCode(fn: () => Promise<unknown>, code: string): Promise<ArgosV2Error> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof ArgosV2Error)) {
    throw new Error(`expected ArgosV2Error ${code}, got ${String(caught)}`);
  }
  expect(caught.code, caught.message).toBe(code);
  return caught;
}

async function createHeldInvalidOutputWriter(
  fixture: Fixture,
  ledger: ReturnType<typeof createLedgerAdapter>,
  resolver: CheckoutResolver,
  options: {
    readonly authCalls?: Array<Record<string, unknown>>;
    readonly authenticate?: V2HostOptions["authenticate"];
  } = {},
) {
  const host = await openFixtureHost(fixture, {
    adapter: ledger.adapter,
    resolver,
    ...(options.authenticate === undefined ? {} : { authenticate: options.authenticate }),
  });
  const markerPath = join(fixture.projectA, "writer-marker.txt");
  const admitted = await host.admit(
    admitRequest(fixture, `ack-writer-${String(Date.now())}`, fixture.projectA, "shared-checkout"),
  );
  await waitFor(() => ledger.records.size === 1, "writer launch");
  const record = [...ledger.records.values()][0] as TerminalRecord;
  const outcome: WorkerAttemptOutcome = {
    status: "failed",
    failure: { code: "invalid_output", message: "invalid framed result" },
    confirmed: true,
    retryable: true,
  };
  ledger.finish(record.request.launchId, outcome);
  await waitState(host, admitted.runId, (value) => value.status === "completed", "writer completed");
  await waitFor(async () => {
    const history = await historyOf(host, admitted.runId);
    return history.workerAttempts[0]?.cleanup === "done";
  }, "held writer cleanup");
  const history = await historyOf(host, admitted.runId);
  const attempt = history.workerAttempts[0] as V2WorkerAttemptState;
  return {
    host,
    runId: admitted.runId,
    launchId: attempt.launchId,
    generation: attempt.generation as number,
    markerPath,
  };
}

describe("Phase 6 checkout acknowledgement and visibility", () => {
  it("W09 acknowledges one matching held writer after auth, refuses wrong/stale/duplicate/unverified state, preserves failure/marker and survives reopen", async () => {
    const fixture = makeFixture("shared-checkout", { maxWorkersPerHome: 2, maxAttemptsPerCall: 2 });
    const identityMap = new Map<string, string>();
    const resolver = resolverFor(identityMap);
    const authCalls: Array<Record<string, unknown>> = [];
    const ledger = createLedgerAdapter({
      onLaunch: (_request, projectRoot) => {
        writeFileSync(join(projectRoot, "writer-marker.txt"), "survives\n", { mode: 0o600 });
      },
    });
    const { host, runId, launchId, generation, markerPath } =
      await createHeldInvalidOutputWriter(fixture, ledger, resolver, {
        authenticate: (request) => {
          authCalls.push(JSON.parse(JSON.stringify(request)) as Record<string, unknown>);
        },
      });
    try {
      const before = await host.inspectRun(runId);
      expect(before.checkout).toBeDefined();
      const held = before.checkout?.requests.find((request) => request.state === "held");
      expect(held).toMatchObject({
        mode: "shared-checkout",
        state: "held",
        reason: "inspection_hold",
        attemptId: launchId,
        generation,
        blockingRunId: runId,
        blockingAttemptId: launchId,
        blockingGeneration: generation,
      });
      expect(held?.checkout).toMatch(/^[0-9a-f]{64}$/u);
      expect(before.checkout?.enforcesReadOnly).toBe(false);
      expect(before.checkout?.enforcesWorktreeIsolation).toBe(false);
      const checkoutRef = held?.checkout as string;
      expect(JSON.stringify(before.checkout)).not.toContain(fixture.projectA);
      const beforeDetail = buildRunDetail(
        before.run as never,
        before.state,
        before.history,
        before.gates,
        before.checkout,
      );
      expect(JSON.stringify(beforeDetail)).not.toContain(fixture.projectA);
      expect(JSON.stringify(beforeDetail)).not.toContain("PROMPT_SENTINEL_ACK");
      expect(beforeDetail.attempts?.[0]).toMatchObject({
        launchId,
        workerWriteMode: "shared-checkout",
        generation,
        checkout: checkoutRef,
        checkoutHeld: true,
        inspectionHold: true,
        stopVerified: true,
      });
      const events = await host.getEvents(runId);
      const heldEvent = events.find((event) => event.event.kind === "checkout_held");
      expect(heldEvent?.event).toMatchObject({
        kind: "checkout_held",
        operationKey: held?.operationKey,
        attemptId: launchId,
        mode: "shared-checkout",
        generation,
        checkout: checkoutRef,
        reason: "inspection_hold",
      });
      expect(JSON.stringify(events)).not.toContain(fixture.projectA);
      const historyBefore = await historyOf(host, runId);
      expect(historyBefore.workerAttempts[0]).toMatchObject({
        phase: "failed",
        cleanup: "done",
        stopVerified: true,
        inspectionHold: true,
        checkoutHeld: true,
        retryEligible: false,
        failure: { code: "invalid_output" },
        durableOutcome: null,
      });

      // Authenticated false refusals never mutate the hold or failed owner record.
      const authBefore = authCalls.length;
      for (const call of [
        () => host.acknowledgeCheckout(runId, launchId, generation, "0".repeat(64)),
        () => host.acknowledgeCheckout(runId, launchId, generation + 1, checkoutRef),
        () => host.acknowledgeCheckout(runId, `${runId}::9#1`, generation, checkoutRef),
      ]) {
        await expectErrorCode(call, "request_conflict");
      }
      await expectErrorCode(
        () => host.acknowledgeCheckout("missing-run", launchId, generation, checkoutRef),
        "run_unknown",
      );
      identityMap.set(fixture.projectA, `${fixture.projectA}-moved`);
      await expectErrorCode(
        () => host.acknowledgeCheckout(runId, launchId, generation, checkoutRef),
        "request_conflict",
      );
      identityMap.delete(fixture.projectA);
      expect(authCalls.length).toBeGreaterThan(authBefore);
      const unchanged = await historyOf(host, runId);
      expect(unchanged).toEqual(historyBefore);
      expect((await host.inspectRun(runId)).checkout?.requests).toHaveLength(1);

      // The first valid acknowledgement needs no prior auth for a rejection; valid one records
      // the bounded acknowledgement, releases only the hold and leaves failure intact.
      const acknowledged = await host.acknowledgeCheckout(runId, launchId, generation, checkoutRef);
      expect(acknowledged).toMatchObject({
        runId,
        attempt: launchId,
        generation,
        checkout: checkoutRef,
        mode: "shared-checkout",
      });
      expect(acknowledged.acknowledgedAt).toBeGreaterThanOrEqual(historyBefore.updatedAt);
      const afterHistory = await historyOf(host, runId);
      expect(afterHistory.status).toBe("completed");
      expect(afterHistory.entries[0]).toMatchObject({
        status: "failed",
        failure: { code: "invalid_output" },
        result: null,
        attempts: 1,
      });
      expect(afterHistory.workerAttempts).toHaveLength(1);
      expect(afterHistory.workerAttempts[0]).toMatchObject({
        phase: "failed",
        failure: { code: "invalid_output" },
        retryEligible: false,
        cleanup: "done",
        stopVerified: true,
        inspectionHold: false,
        checkoutHeld: false,
        checkoutAcknowledgement: {
          version: 1,
          acknowledgedAt: acknowledged.acknowledgedAt,
          generation,
          checkout: checkoutRef,
        },
        durableOutcome: null,
      });
      expect(afterHistory.reservations.activeWorkers).toBe(0);
      expect(readFileSync(markerPath, "utf8")).toBe("survives\n");
      const after = await host.inspectRun(runId);
      expect(after.checkout?.requests).toHaveLength(0);
      const afterDetail = buildRunDetail(
        after.run as never,
        after.state,
        after.history,
        after.gates,
        after.checkout,
      );
      expect(afterDetail.attempts?.[0]).toMatchObject({
        checkoutHeld: false,
        inspectionHold: false,
        acknowledgedAt: acknowledged.acknowledgedAt,
      });

      // Duplicate acknowledgement is refused without mutation.
      const beforeDuplicate = await historyOf(host, runId);
      await expectErrorCode(
        () => host.acknowledgeCheckout(runId, launchId, generation, checkoutRef),
        "request_conflict",
      );
      expect(await historyOf(host, runId)).toEqual(beforeDuplicate);

      // Terminal hold is discoverable after reopen and remains acknowledged.
      await closeFixtureHost(host);
      const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
      try {
        const reopenedInspection = await reopened.inspectRun(runId);
        expect(reopenedInspection.checkout?.requests).toHaveLength(0);
        const reopenedDetail = buildRunDetail(
          reopenedInspection.run as never,
          reopenedInspection.state,
          reopenedInspection.history,
          reopenedInspection.gates,
          reopenedInspection.checkout,
        );
        expect(reopenedDetail.attempts?.[0]).toMatchObject({
          checkoutHeld: false,
          inspectionHold: false,
          acknowledgedAt: acknowledged.acknowledgedAt,
        });
        await expectErrorCode(
          () => reopened.acknowledgeCheckout(runId, launchId, generation, checkoutRef),
          "request_conflict",
        );
        expect(ledger.launchCalls).toHaveLength(1);
      } finally {
        await closeFixtureHost(reopened);
      }
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("freezes terminal deadline status across a delayed checkout acknowledgement", async () => {
    const fixture = makeFixture("shared-checkout", {
      maxWorkersPerHome: 2,
      maxAttemptsPerCall: 2,
      runDeadlineMs: 60_000,
    });
    const resolver = resolverFor(new Map());
    const ledger = createLedgerAdapter();
    const { host, runId, launchId, generation } = await createHeldInvalidOutputWriter(
      fixture,
      ledger,
      resolver,
    );
    try {
      const historyBefore = await historyOf(host, runId);
      expect(historyBefore.status).toBe("completed");
      expect(historyBefore.terminalAt).toEqual(expect.any(Number));
      const inspection = await host.inspectRun(runId);
      const held = inspection.checkout?.requests.find((request) => request.state === "held");
      const checkoutRef = held?.checkout as string;
      expect(checkoutRef).toMatch(/^[0-9a-f]{64}$/u);
      const statusBefore = await statusDetail(host, runId);
      const listBefore = await listSummary(host, runId);
      expect(statusBefore).toMatchObject({ status: "completed", deadlinePaused: false });
      expect(statusBefore.deadlineRemainingMs).toBeGreaterThan(0);
      expect(listBefore).toMatchObject({
        status: "completed",
        deadlineAt: statusBefore.deadlineAt,
        deadlinePaused: false,
        deadlineRemainingMs: statusBefore.deadlineRemainingMs,
      });

      // Delay the acknowledgement so updatedAt advances well past the terminal transition.
      await sleep(30);
      await host.acknowledgeCheckout(runId, launchId, generation, checkoutRef);
      const historyAfter = await historyOf(host, runId);
      expect(historyAfter.updatedAt).toBeGreaterThan(historyBefore.updatedAt);
      expect(historyAfter.terminalAt).toBe(historyBefore.terminalAt);
      expect(historyAfter.updatedAt).toBeGreaterThan(historyAfter.terminalAt as number);

      const statusAfter = await statusDetail(host, runId);
      const listAfter = await listSummary(host, runId);
      expect(statusAfter.updatedAt).toBeGreaterThan(statusBefore.updatedAt);
      for (const after of [statusAfter, listAfter]) {
        expect(after).toMatchObject({
          status: "completed",
          deadlineAt: statusBefore.deadlineAt,
          deadlinePaused: false,
          deadlineRemainingMs: statusBefore.deadlineRemainingMs,
        });
      }
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("R2 keeps an alias inspection hold exact and refuses acknowledgement on alias or root change", async () => {
    const fixture = makeFixture("shared-checkout", { maxWorkersPerHome: 2 });
    const aliasA = fixture.projectA;
    const aliasB = fixture.projectB;
    const sharedRootId = "77:9007199254740993";
    let currentA = gitIdentity(aliasA, aliasA, sharedRootId);
    const currentB = gitIdentity(aliasB, aliasB, sharedRootId);
    const resolver: CheckoutResolver = (projectRoot) => {
      if (projectRoot === aliasA) return { ok: true, identity: currentA };
      if (projectRoot === aliasB) return { ok: true, identity: currentB };
      return { ok: true, identity: gitIdentity(projectRoot, projectRoot) };
    };
    const ledger = createLedgerAdapter({
      onLaunch: (_request, projectRoot) => {
        writeFileSync(join(projectRoot, "writer-marker.txt"), "survives\n", { mode: 0o600 });
      },
    });
    const { host, runId, launchId, generation, markerPath } =
      await createHeldInvalidOutputWriter(fixture, ledger, resolver);
    try {
      const heldInspection = await host.inspectRun(runId);
      const held = heldInspection.checkout?.requests.find((request) => request.state === "held");
      const heldRef = held?.checkout as string;
      expect(heldRef).toMatch(/^[0-9a-f]{64}$/u);

      const successor = await host.admit(
        admitRequest(fixture, "r2-alias-hold-successor", aliasB, "shared-checkout"),
      );
      await waitFor(async () => {
        const events = await host.getEvents(successor.runId);
        return events.some((event) => event.event.kind === "checkout_waiting");
      }, "alias successor waiting");
      expect(ledger.records.size).toBe(1);
      const waitingInspection = await host.inspectRun(successor.runId);
      const waiting = waitingInspection.checkout?.requests.find(
        (request) => request.state === "waiting",
      );
      expect(waiting?.checkout).toMatch(/^[0-9a-f]{64}$/u);
      expect(waiting?.checkout).not.toBe(heldRef);
      expect(waiting).toMatchObject({
        blockingRunId: runId,
        blockingAttemptId: launchId,
        blockingGeneration: generation,
      });

      const before = await historyOf(host, runId);
      // An alias checkout reference cannot acknowledge the held owner.
      await expectErrorCode(
        () =>
          host.acknowledgeCheckout(
            runId,
            launchId,
            generation,
            waiting?.checkout as string,
          ),
        "request_conflict",
      );
      // The same path with a replaced root inode is a different checkout.
      currentA = gitIdentity(aliasA, aliasA, "78:9007199254740994");
      await expectErrorCode(
        () => host.acknowledgeCheckout(runId, launchId, generation, heldRef),
        "request_conflict",
      );
      // A changed canonical checkout key (same stable root) is also refused.
      currentA = gitIdentity(aliasA, fixture.base, sharedRootId);
      await expectErrorCode(
        () => host.acknowledgeCheckout(runId, launchId, generation, heldRef),
        "request_conflict",
      );
      currentA = gitIdentity(aliasA, aliasA, sharedRootId);
      expect(await historyOf(host, runId)).toEqual(before);
      expect((await host.getHistory(successor.runId))?.workerAttempts).toHaveLength(0);
      expect(ledger.records.size).toBe(1);

      const acknowledged = await host.acknowledgeCheckout(runId, launchId, generation, heldRef);
      expect(acknowledged.checkout).toBe(heldRef);
      expect((await historyOf(host, runId)).workerAttempts[0]).toMatchObject({
        phase: "failed",
        failure: { code: "invalid_output" },
        inspectionHold: false,
        checkoutHeld: false,
      });
      await waitFor(() => ledger.launchCalls.length === 2, "alias successor launch after ack");
      expect(ledger.launchCalls[1]?.runId).toBe(successor.runId);
      expect(ledger.launchCalls[1]?.projectRoot).toBe(aliasB);
      ledger.finish(ledger.launchCalls[1]?.launchId as string);
      expect((await waitState(host, successor.runId, (state) => state.status === "completed", "alias successor completed")).status).toBe("completed");
      expect(readFileSync(markerPath, "utf8")).toBe("survives\n");
    } finally {
      await closeFixtureHost(host);
    }
  });

  it("W09 refuses acknowledgement for an unverified stop and rejects auth failure without mutation", async () => {
    // Auth failure happens before any durable read/mutation.
    const authFixture = makeFixture("shared-checkout");
    let rejectAuth = false;
    const authLedger = createLedgerAdapter();
    const authHost = await openFixtureHost(authFixture, {
      adapter: authLedger.adapter,
      resolver: resolverFor(new Map()),
      authenticate: () => {
        if (rejectAuth) throw new Error("denied");
      },
    });
    try {
      const admitted = await authHost.admit(
        admitRequest(authFixture, "ack-auth-denied", authFixture.projectA, "shared-checkout"),
      );
      await waitFor(() => authLedger.records.size === 1, "auth writer launch");
      const record = [...authLedger.records.values()][0] as TerminalRecord;
      authLedger.finish(record.request.launchId, {
        status: "failed",
        failure: { code: "invalid_output", message: "bad output" },
        confirmed: true,
        retryable: true,
      });
      await waitState(authHost, admitted.runId, (state) => state.status === "completed", "completed");
      await waitFor(async () => {
        const history = await historyOf(authHost, admitted.runId);
        return history.workerAttempts[0]?.cleanup === "done";
      }, "cleanup");
      const inspection = await authHost.inspectRun(admitted.runId);
      const held = inspection.checkout?.requests[0];
      expect(held?.state).toBe("held");
      rejectAuth = true;
      const before = await historyOf(authHost, admitted.runId);
      await expectErrorCode(
        () =>
          authHost.acknowledgeCheckout(
            admitted.runId,
            held?.attemptId as string,
            held?.generation as number,
            held?.checkout as string,
          ),
        "unauthorized",
      );
      expect(await historyOf(authHost, admitted.runId)).toEqual(before);
    } finally {
      await closeFixtureHost(authHost);
    }

    // Cancel a writer whose stop cannot be verified: ack refuses without release, then after
    // verified cleanup and reopen it releases only the hold and wakes the queued successor.
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createLedgerAdapter();
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let cancelledRunId = "";
    let successorId = "";
    try {
      const admitted = await host.admit(
        admitRequest(fixture, "ack-unverified-stop", fixture.projectA, "shared-checkout"),
      );
      cancelledRunId = admitted.runId;
      await waitFor(() => ledger.records.size === 1, "cancel writer launch");
      const record = [...ledger.records.values()][0] as TerminalRecord;
      ledger.blockedCleanups.add(record.request.launchId);
      expect((await host.cancel(admitted.runId)).status).toBe("cancelled");
      const heldHistory = await historyOf(host, admitted.runId);
      expect(heldHistory.workerAttempts[0]).toMatchObject({
        cleanup: "unresolved",
        stopVerified: false,
        inspectionHold: true,
        checkoutHeld: true,
      });
      const heldInspection = await host.inspectRun(admitted.runId);
      const held = heldInspection.checkout?.requests[0];
      expect(held).toMatchObject({
        state: "held",
        reason: "inspection_hold",
        mode: "shared-checkout",
        attemptId: record.request.launchId,
      });
      expect(held?.checkout).toMatch(/^[0-9a-f]{64}$/u);
      const checkoutRef = held?.checkout as string;
      const generation = held?.generation as number;
      await expectErrorCode(
        () =>
          host.acknowledgeCheckout(
            cancelledRunId,
            record.request.launchId,
            generation,
            checkoutRef,
          ),
        "request_conflict",
      );
      expect((await historyOf(host, admitted.runId)).workerAttempts[0]?.checkoutHeld).toBe(true);

      const successor = await host.admit(
        admitRequest(fixture, "ack-unverified-successor", fixture.projectA, "shared-checkout"),
      );
      successorId = successor.runId;
      await waitFor(async () => (await historyOf(host, successor.runId)).entries.length === 1, "successor queued");
      await waitFor(async () => {
        const events = await host.getEvents(successor.runId);
        return events.some((event) => event.event.kind === "checkout_waiting");
      }, "waiting event");
      await sleep(30);
      expect(ledger.launchCalls).toHaveLength(1);

      // Verified stop/cleanup leaves the hold; acknowledgement then releases it and wakes work.
      ledger.blockedCleanups.delete(record.request.launchId);
      await host.cleanupWorkerAttempts(admitted.runId);
      await waitFor(async () => {
        const history = await historyOf(host, admitted.runId);
        return history.workerAttempts[0]?.cleanup === "done";
      }, "verified stop cleanup");
      const verified = await host.inspectRun(admitted.runId);
      expect(verified.checkout?.requests[0]).toMatchObject({ state: "held", generation });
      const ack = await host.acknowledgeCheckout(
        cancelledRunId,
        record.request.launchId,
        generation,
        checkoutRef,
      );
      expect(ack.mode).toBe("shared-checkout");
      await waitFor(() => ledger.launchCalls.length === 2, "successor launch after ack");
      const successorLaunch = ledger.launchCalls[1] as WorkerAttemptIdentity;
      expect(successorLaunch.runId).toBe(successor.runId);
      // Stale acknowledgement cannot release the successor owner.
      const successorHistory = await historyOf(host, successor.runId);
      expect(successorHistory.workerAttempts[0]?.checkoutHeld).toBe(true);
      await expectErrorCode(
        () =>
          host.acknowledgeCheckout(
            cancelledRunId,
            record.request.launchId,
            generation,
            checkoutRef,
          ),
        "request_conflict",
      );
      expect((await historyOf(host, successor.runId)).workerAttempts[0]?.checkoutHeld).toBe(true);
      ledger.finish(successorLaunch.launchId);
      expect((await waitState(host, successor.runId, (state) => state.status === "completed", "successor completed")).status).toBe("completed");
    } finally {
      await closeFixtureHost(host);
      void successorId;
    }
  });

  it("shows waiting mode/reason and a queued blocker with no assigned attempt, and keeps terminal holds discoverable after reopen", async () => {
    const fixture = makeFixture("shared-checkout");
    const resolver = resolverFor(new Map());
    const ledger = createLedgerAdapter({ enforcesReadOnly: true });
    const host = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    let heldRunId = "";
    try {
      const heldAdmitted = await host.admit(
        admitRequest(fixture, "ack-reopen-hold", fixture.projectA, "shared-checkout"),
      );
      heldRunId = heldAdmitted.runId;
      await waitFor(() => ledger.records.size === 1, "held launch");
      const heldRecord = [...ledger.records.values()][0] as TerminalRecord;
      ledger.finish(heldRecord.request.launchId, {
        status: "failed",
        failure: { code: "invalid_output", message: "invalid output" },
        confirmed: true,
        retryable: true,
      });
      await waitState(host, heldAdmitted.runId, (state) => state.status === "completed", "held complete");
      await waitFor(async () => {
        const history = await historyOf(host, heldAdmitted.runId);
        return history.workerAttempts[0]?.cleanup === "done";
      }, "held cleanup");
    } finally {
      await closeFixtureHost(host);
    }
    // Reopen first to prove the terminal hold is durable before creating waiting diagnostics.
    const reopened = await openFixtureHost(fixture, { adapter: ledger.adapter, resolver });
    try {
      const terminalInspection = await reopened.inspectRun(heldRunId);
      const terminalHeld = terminalInspection.checkout?.requests[0];
      expect(terminalHeld).toMatchObject({
        state: "held",
        reason: "inspection_hold",
        mode: "shared-checkout",
        blockingRunId: heldRunId,
      });
      expect(terminalHeld?.generation).toBeGreaterThan(0);
      expect(terminalHeld?.checkout).toMatch(/^[0-9a-f]{64}$/u);
      expect(terminalInspection.checkout?.enforcesReadOnly).toBe(false);
      expect(terminalInspection.checkout?.enforcesWorktreeIsolation).toBe(false);

      // A reader holds a distinct checkout non-exclusively; writer queues; late reader sees the
      // queued writer as blocker without any assigned attempt on that queued blocker.
      const reader = await reopened.admit(
        admitRequest(fixture, "ack-reader-owner", fixture.projectB, "read-only", false),
      );
      await waitFor(() => ledger.launchCalls.length === 2, "reader launch");
      const readerLaunch = ledger.launchCalls[1] as WorkerAttemptIdentity;
      const writer = await reopened.admit(
        admitRequest(fixture, "ack-waiting-writer", fixture.projectB, "shared-checkout"),
      );
      await waitFor(async () => {
        const events = await reopened.getEvents(writer.runId);
        return events.some((event) => event.event.kind === "checkout_waiting");
      }, "writer waiting event");
      const lateReader = await reopened.admit(
        admitRequest(fixture, "ack-late-reader", fixture.projectB, "read-only", false),
      );
      await waitFor(async () => {
        const events = await reopened.getEvents(lateReader.runId);
        return events.some((event) => event.event.kind === "checkout_waiting");
      }, "late reader waiting event");
      await sleep(20);
      expect(ledger.launchCalls).toHaveLength(2);

      const writerInspection = await reopened.inspectRun(writer.runId);
      const writerDetail = buildRunDetail(
        writerInspection.run as never,
        writerInspection.state,
        writerInspection.history,
        writerInspection.gates,
        writerInspection.checkout,
      );
      const waitingWriter = writerInspection.checkout?.requests.find((request) => request.state === "waiting");
      expect(waitingWriter).toMatchObject({
        mode: "shared-checkout",
        state: "waiting",
        reason: "queue",
        blockingRunId: reader.runId,
        blockingAttemptId: readerLaunch.launchId,
      });
      expect(waitingWriter?.attemptId).toBeUndefined();
      expect(writerDetail.operations?.[0]?.workerWriteMode).toBe("shared-checkout");
      const writerWaitingEvent = (await reopened.getEvents(writer.runId)).find(
        (event) => event.event.kind === "checkout_waiting",
      );
      expect(writerWaitingEvent?.event).toMatchObject({
        kind: "checkout_waiting",
        operationKey: waitingWriter?.operationKey,
        mode: "shared-checkout",
        reason: "queue",
        checkout: waitingWriter?.checkout,
      });

      const lateInspection = await reopened.inspectRun(lateReader.runId);
      const waitingLate = lateInspection.checkout?.requests.find((request) => request.state === "waiting");
      expect(waitingLate).toMatchObject({
        mode: "read-only",
        state: "waiting",
        reason: "queue",
        blockingRunId: writer.runId,
      });
      // A queued blocker has no assigned attempt yet.
      expect(waitingLate?.blockingAttemptId).toBeUndefined();
      expect(waitingLate?.blockingGeneration).toBeUndefined();
      expect(waitingLate?.checkout).toBe(waitingWriter?.checkout);
      expect(JSON.stringify(lateInspection.checkout)).not.toContain(fixture.projectB);

      // Clean up all queued/active runs.
      for (const run of [reader.runId, writer.runId, lateReader.runId]) {
        await reopened.cancel(run).catch(() => undefined);
      }
    } finally {
      await closeFixtureHost(reopened);
    }
  });

  it("validates the authenticated checkout.acknowledge RPC strictly and rejects malformed params or events", async () => {
    const calls: Array<{ readonly runId: string; readonly attempt: string; readonly generation: number; readonly checkout: string }> = [];
    const host: V2GateRpcHost = {
      acknowledgeCheckout: async (runId, attempt, generation, checkout) => {
        calls.push({ runId, attempt, generation, checkout });
        return {
          runId,
          attempt,
          generation,
          checkout,
          acknowledgedAt: 123,
          mode: "shared-checkout",
        };
      },
    };
    const checkoutRef = "a".repeat(64);
    const result = await handleDecisionsRpc(
      "checkout.acknowledge",
      { runId: "run-1", attempt: "run-1::0#1", generation: 2, checkout: checkoutRef },
      host,
    );
    expect(result).toEqual({
      runId: "run-1",
      attempt: "run-1::0#1",
      generation: 2,
      checkout: checkoutRef,
      acknowledgedAt: 123,
      mode: "shared-checkout",
    });
    expect(calls).toHaveLength(1);
    for (const bad of [
      { runId: "run-1", attempt: "run-1::0#1", generation: 0, checkout: checkoutRef },
      { runId: "run-1", attempt: "run-1::0#1", generation: 1, checkout: "not-a-ref" },
      { runId: "run-1", attempt: "", generation: 1, checkout: checkoutRef },
      { runId: "run-1", attempt: "run-1::0#1", generation: 1, checkout: checkoutRef, extra: true },
    ]) {
      await expectErrorCode(
        () => handleDecisionsRpc("checkout.acknowledge", bad, host),
        "invalid_params",
      );
    }
    expect(calls).toHaveLength(1);
    await expectErrorCode(
      () => handleDecisionsRpc("checkout.acknowledge", {
        runId: "run-1",
        attempt: "run-1::0#1",
        generation: 1,
        checkout: checkoutRef,
      }, {}),
      "method_not_allowed",
    );

    const baseEvent = {
      protocol: 1,
      version: 1,
      type: "event",
      runId: "run-1",
      cursor: 1,
      at: 1_700_000_000_000,
    };
    const validated = validateEventEnvelope({
      ...baseEvent,
      event: {
        kind: "checkout_waiting",
        operationKey: "run-1::0",
        branchPath: "",
        mode: "shared-checkout",
        reason: "queue",
        checkout: checkoutRef,
      },
    });
    expect(validated.event.kind).toBe("checkout_waiting");
    expect(
      EventEnvelopeSchema.safeParse({
        ...baseEvent,
        event: {
          kind: "checkout_held",
          operationKey: "run-1::0",
          attemptId: "run-1::0#1",
          mode: "shared-checkout",
          generation: 1,
          checkout: checkoutRef,
          reason: "inspection_hold",
        },
      }).success,
    ).toBe(true);
    expect(
      EventEnvelopeSchema.safeParse({
        ...baseEvent,
        event: {
          kind: "checkout_acknowledged",
          operationKey: "run-1::0",
          attemptId: "run-1::0#1",
          mode: "shared-checkout",
          generation: 1,
          checkout: checkoutRef,
        },
      }).success,
    ).toBe(true);
  });
});
