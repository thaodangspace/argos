/**
 * Phase 9 process-free lifecycle tests: all seven run statuses, explicit suspension and resume
 * revalidation, absolute run deadline on dispatch/wake/resume, cancellation fencing and fatal
 * policy failures kept outside workflow exception handling.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ArtifactVersions } from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import {
  PINNED_COMPILER_VERSION,
  PINNED_SDK_VERSION,
} from "../../src/v2/evaluator/compiler.js";
import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import type { ArtifactProvider } from "../../src/v2/durable/admission.js";
import { V2Host, type V2Clock, type V2HostOptions } from "../../src/v2/durable/host.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import type { ReplayConsumedEntry, ReplayOutcome } from "../../src/v2/evaluator/bridge.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import { createTestWorkerPort, type TestWorkerPort } from "./fakes/worker.js";
import type { CheckoutResolution } from "../../src/v2/platform/checkout.js";

const NOW = 1_700_000_000_000;
const SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: z.object({ areas: z.array(z.string()).max(12) }) });",
  "    const review = await ctx.agent({ role: 'reviewer', prompt: `Review ${plan.areas.join(',')} for ${goal}`, output: z.object({ blocked: z.boolean(), summary: z.string() }) });",
  "    return { plan, review };",
  "  },",
  "});",
  "",
].join("\n");
const INPUT_SCHEMA = { kind: "object", shape: { goal: { kind: "string" } } } as const;
const PLAN_SCHEMA = {
  kind: "object",
  shape: { areas: { kind: "array", item: { kind: "string" }, max: 12 } },
} as const;
const REVIEW_SCHEMA = {
  kind: "object",
  shape: { blocked: { kind: "boolean" }, summary: { kind: "string" } },
} as const;
const VERSIONS: ArtifactVersions = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: process.version,
};
const PLANNER = { executor: "hc", target: "hc/planner" } as const;
const REVIEWER = { executor: "paseo", target: "paseo/reviewer" } as const;

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
}

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "argos-v2-phase9-life-"));
  tempDirs.push(base);
  const home = join(base, "v2home");
  const project = join(base, "project");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  chmodSync(base, 0o700);
  writePolicy({ base, home, project });
  return { base, home, project };
}

function writePolicy(
  fixture: Fixture,
  overrides: {
    readonly roles?: Record<string, { readonly executor: string; readonly target: string }>;
    readonly limits?: Record<string, unknown>;
    readonly workers?: { readonly trust: string; readonly write: string };
  } = {},
): void {
  const limits: Record<string, unknown> = { ...V2_PROPOSED_LIMITS };
  for (const key of Object.keys(overrides.limits ?? {})) limits[key] = overrides.limits?.[key];
  const policy = {
    version: 1,
    allowedProjectRoots: [fixture.project],
    roles: overrides.roles ?? { planner: PLANNER, reviewer: REVIEWER },
    workers: overrides.workers ?? { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits,
  };
  const path = join(fixture.home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function artifactProvider(calls: string[] = []): ArtifactProvider {
  return async (source: string) => {
    calls.push(source);
    return createArtifactEnvelope({
      source,
      compiled: '"use strict";exports.default={};',
      inputSchema: INPUT_SCHEMA,
      versions: VERSIONS,
    });
  };
}

function lifecycleGitCheckoutResolver(projectRoot: string): CheckoutResolution {
  return {
    ok: true,
    identity: {
      version: 1,
      kind: "git-worktree",
      key: projectRoot,
      projectId: "1:1",
      rootId: "1:1",
      gitDir: `${projectRoot}/.git`,
      gitDirId: "1:1",
    },
  };
}

async function openHost(
  fixture: Fixture,
  options: {
    readonly adapters?: V2HostOptions["adapters"];
    readonly evaluator: V2WorkflowEvaluator;
    readonly clock?: V2Clock;
    readonly provider?: ArtifactProvider;
    readonly hooks?: V2HostOptions["workflowHooks"];
    readonly engineVersions?: V2HostOptions["engineVersions"];
    readonly checkoutResolver?: V2HostOptions["checkoutResolver"];
  },
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    clock: options.clock ?? { now: () => NOW },
    authenticate: () => undefined,
    artifactProvider: options.provider ?? artifactProvider(),
    adapters: options.adapters ?? {},
    internalTestPolicyExecutors: ["hc", "paseo"],
    workflowEvaluator: options.evaluator,
    ...(options.hooks === undefined ? {} : { workflowHooks: options.hooks }),
    ...(options.engineVersions === undefined ? {} : { engineVersions: options.engineVersions }),
    ...(options.checkoutResolver === undefined
      ? {}
      : { checkoutResolver: options.checkoutResolver }),
  });
  openHosts.add(host);
  return host;
}

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

async function flushUntil(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 4_000; attempt += 1) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForState(
  host: V2Host,
  runId: string,
  predicate: (state: { readonly status: string }) => boolean,
): Promise<NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>> {
  let found: NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>> | undefined;
  await flushUntil(async () => {
    const state = await host.getRunState(runId);
    if (state !== undefined && predicate(state)) {
      found = state;
      return true;
    }
    return false;
  }, "run state");
  if (found === undefined) throw new Error("run state missing");
  return found;
}

async function expectReject(promise: Promise<unknown>, code: string): Promise<ArgosV2Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ArgosV2Error);
    const v2 = error as ArgosV2Error;
    expect(v2.code, v2.message).toBe(code);
    return v2;
  }
  throw new Error(`expected an ArgosV2Error with code ${code}`);
}

function traceOf(
  entry: V2EvaluateRequest["history"][number],
  overrides: {
    readonly key?: string;
    readonly branchPath?: string;
    readonly ordinal?: number;
    readonly kind?: "agent" | "gate" | "parallel" | "sleep";
    readonly args?: unknown;
    readonly schema?: unknown;
  } = {},
): ReplayConsumedEntry {
  const args = Object.prototype.hasOwnProperty.call(overrides, "args")
    ? overrides.args
    : (JSON.parse(entry.argCanonical) as unknown);
  const schema = Object.prototype.hasOwnProperty.call(overrides, "schema")
    ? overrides.schema
    : entry.schemaCanonical === null
      ? null
      : (JSON.parse(entry.schemaCanonical) as unknown);
  return {
    key: overrides.key ?? entry.key,
    branchPath: overrides.branchPath ?? entry.branchPath,
    ordinal: overrides.ordinal ?? entry.ordinal,
    kind: overrides.kind ?? entry.kind,
    args: args as ReplayConsumedEntry["args"],
    schema: schema as ReplayConsumedEntry["schema"],
  };
}

function outcomeResult(request: V2EvaluateRequest, outcome: ReplayOutcome): V2EvaluateResult {
  return {
    ok: true,
    invocationId: request.invocationId,
    runId: request.runId,
    runtimeVersion: VERSIONS.runtime,
    outcome,
  };
}

function command(ordinal: number, role: string, prompt: string, schema: unknown) {
  return {
    kind: "agent" as const,
    branchPath: "",
    ordinal,
    args: { role, prompt },
    schema,
  };
}

function sequentialEvaluator(): V2WorkflowEvaluator {
  return async (request) => {
    const goal = (request.input as { goal: string }).goal;
    const first = request.history.find((entry) => entry.ordinal === 0 && entry.branchPath === "");
    if (first === undefined) {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [command(0, "planner", `Plan ${goal}`, PLAN_SCHEMA)],
      });
    }
    if (first.status === "pending") {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [traceOf(first)],
        pendingKeys: [first.key],
        commands: [],
      });
    }
    if (first.status === "failed") {
      return outcomeResult(request, {
        kind: "operation_failure",
        failure: first.failure ?? { code: "operation_failed", message: "first failed" },
        consumed: [traceOf(first)],
      });
    }
    const plan = first.result as unknown as { readonly areas: readonly string[] };
    const second = request.history.find((entry) => entry.ordinal === 1 && entry.branchPath === "");
    if (second === undefined) {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [traceOf(first)],
        pendingKeys: [],
        commands: [
          command(1, "reviewer", `Review ${plan.areas.join(",")} for ${goal}`, REVIEW_SCHEMA),
        ],
      });
    }
    if (second.status === "pending") {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [traceOf(first), traceOf(second)],
        pendingKeys: [second.key],
        commands: [],
      });
    }
    if (second.status === "failed") {
      return outcomeResult(request, {
        kind: "operation_failure",
        failure: second.failure ?? { code: "operation_failed", message: "second failed" },
        consumed: [traceOf(first), traceOf(second)],
      });
    }
    return outcomeResult(request, {
      kind: "complete",
      consumed: [traceOf(first), traceOf(second)],
      result: { plan: first.result, review: second.result },
    });
  };
}

function makePorts(options: {
  readonly planner?: (index: number) => Promise<import("../../src/v2/adapters/port.js").WorkerPortResult> | import("../../src/v2/adapters/port.js").WorkerPortResult;
  readonly reviewer?: (index: number) => Promise<import("../../src/v2/adapters/port.js").WorkerPortResult> | import("../../src/v2/adapters/port.js").WorkerPortResult;
} = {}): { readonly planner: TestWorkerPort; readonly reviewer: TestWorkerPort } {
  const planner = createTestWorkerPort({
    executor: "hc",
    respond: async (_request, index) =>
      options.planner?.(index) ?? { status: "settled", value: { areas: ["auth"] } },
  });
  const reviewer = createTestWorkerPort({
    executor: "paseo",
    respond: async (_request, index) =>
      options.reviewer?.(index) ?? {
        status: "settled",
        value: { blocked: false, summary: "ok" },
      },
  });
  return { planner, reviewer };
}

function request(fixture: Fixture, requestId: string) {
  return {
    requestId,
    source: SOURCE,
    cwd: fixture.project,
    input: { goal: "login flow" },
  };
}

afterEach(async () => {
  for (const host of [...openHosts]) {
    openHosts.delete(host);
    try {
      await host.close();
    } catch {
      // A failed session may already be closed.
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});


interface ManualClock extends V2Clock {
  advanceTo(target: number): Promise<void>;
  pendingTimers(): number;
}

function makeManualClock(start: number): ManualClock {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { readonly at: number; readonly callback: () => void; readonly background: boolean }>();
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
    pendingTimers: () => [...timers.values()].filter((timer) => !timer.background).length,
  };
}

function singleOperationEvaluator(): V2WorkflowEvaluator {
  return async (request) => {
    const first = request.history.find((entry) => entry.ordinal === 0 && entry.branchPath === "");
    if (first === undefined) {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [command(0, "planner", "Plan", PLAN_SCHEMA)],
      });
    }
    if (first.status === "pending") {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [traceOf(first)],
        pendingKeys: [first.key],
        commands: [],
      });
    }
    if (first.status === "failed") {
      return outcomeResult(request, {
        kind: "operation_failure",
        failure: first.failure ?? { code: "operation_failed", message: "failed" },
        consumed: [traceOf(first)],
      });
    }
    return outcomeResult(request, {
      kind: "complete",
      consumed: [traceOf(first)],
      result: { plan: first.result },
    });
  };
}

describe("v2 Phase 9 lifecycle", () => {
  it("moves queued -> running while an agent branch is runnable -> completed with a versioned root checkpoint", async () => {
    const fixture = makeFixture();
    const ports = makePorts();
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const deferredPlanner = createTestWorkerPort({
      executor: "hc",
      beforeEffect: async () => {
        await firstGate;
      },
      respond: async () => ({ status: "settled", value: { areas: ["auth"] } }),
    });
    let releaseSettlement: (() => void) | undefined;
    const settlementGate = new Promise<void>((resolve) => {
      releaseSettlement = resolve;
    });
    let settlementHookReached = false;
    let settlementHookCount = 0;
    const host = await openHost(fixture, {
      adapters: { hc: deferredPlanner, paseo: ports.reviewer },
      evaluator: sequentialEvaluator(),
      hooks: {
        afterSettlement: async () => {
          settlementHookCount += 1;
          if (settlementHookCount === 1) {
            settlementHookReached = true;
            await settlementGate;
          }
        },
      },
    });
    const admitted = await host.admit(request(fixture, "req-lifecycle"));
    expect(admitted.status).toBe("queued");
    const active = await waitForState(host, admitted.runId, (state) => state.status === "running");
    expect(active.status).toBe("running");
    const waitingHistory = await host.getHistory(admitted.runId);
    expect(waitingHistory?.entries).toHaveLength(1);
    expect(waitingHistory?.entries[0]?.status).toBe("pending");
    expect(waitingHistory?.reservations.activeWorkers).toBe(1);
    const rootTask = await host.getTaskRecord(
      (await host.getRun(admitted.runId))?.rootTaskId ?? "",
    );
    expect(rootTask?.state.status).toBe("waiting");
    if (rootTask !== undefined && "checkpoint" in rootTask.state) {
      expect(rootTask.state.checkpoint).toEqual({ version: 1, phase: "settle", step: 1 });
    }
    releaseFirst?.();
    await flushUntil(() => settlementHookReached, "settlement hook");
    const running = await host.getRunState(admitted.runId);
    expect(running?.status).toBe("running");
    expect((await host.getHistory(admitted.runId))?.entries[0]?.status).toBe("settled");
    releaseSettlement?.();
    const completed = await waitForState(host, admitted.runId, (state) =>
      state.status === "completed" || state.status === "failed",
    );
    expect(completed.status).toBe("completed");
    expect(ports.reviewer.calls).toHaveLength(1);
    expect(deferredPlanner.calls).toHaveLength(1);
  });

  it("suspends on a revoked role, refuses an unpaired resume, keeps budgets/artifact and recovers after repair", async () => {
    const fixture = makeFixture();
    const compiled: string[] = [];
    const ports = makePorts({
      planner: async () => {
        // Revoke the reviewer role while the first effect is running.
        writePolicy(fixture, { roles: { planner: PLANNER } });
        return { status: "settled", value: { areas: ["auth", "session"] } };
      },
    });
    const reviewer = ports.reviewer;
    const host = await openHost(fixture, {
      adapters: { hc: ports.planner, paseo: reviewer },
      evaluator: sequentialEvaluator(),
      provider: artifactProvider(compiled),
    });
    const admitted = await host.admit(request(fixture, "req-revoked-role"));
    const suspended = await waitForState(host, admitted.runId, (state) => state.status === "suspended");
    expect(suspended.suspensionReason).toContain("policy_denied");
    expect(suspended.failure).toBeNull();
    expect(suspended.result).toBeNull();
    expect(compiled).toEqual([SOURCE]);
    expect(ports.planner.calls).toHaveLength(1);
    expect(reviewer.calls).toHaveLength(0);
    expect((await host.inspectCounts()).tasks).toMatchObject({ total: 2, root: 1 });
    const suspendedHistory = await host.getHistory(admitted.runId);
    expect(suspendedHistory?.entries).toHaveLength(1);
    expect(suspendedHistory?.entries[0]?.status).toBe("settled");
    expect(suspendedHistory?.reservations).toEqual({
      operations: 1,
      workers: 1,
      attempts: 1,
      activeWorkers: 0,
    });
    // Editing project source while parked must not change the frozen artifact or recompile.
    writeFileSync(join(fixture.project, "workflow.ts"), "// edited while parked\n", { mode: 0o600 });
    await expectReject(host.resume(admitted.runId), "policy_denied");
    expect((await host.getRunState(admitted.runId))?.status).toBe("suspended");
    expect((await host.getHistory(admitted.runId))?.entries).toHaveLength(1);
    expect((await host.inspectCounts()).tasks).toMatchObject({ total: 2, root: 1 });
    writePolicy(fixture);
    expect((await host.resume(admitted.runId)).status).toBe("running");
    const completed = await waitForState(host, admitted.runId, (state) =>
      state.status === "completed" || state.status === "failed",
    );
    expect(completed.status).toBe("completed");
    expect(compiled).toEqual([SOURCE]);
    expect(ports.planner.calls).toHaveLength(1);
    expect(reviewer.calls).toHaveLength(1);
    const finalHistory = await host.getHistory(admitted.runId);
    expect(finalHistory?.entries.map((entry) => entry.status)).toEqual(["settled", "settled"]);
    expect(finalHistory?.reservations).toEqual({
      operations: 2,
      workers: 2,
      attempts: 2,
      activeWorkers: 0,
    });
    expect(finalHistory?.suspension).toBeNull();
    const events = await host.getEvents(admitted.runId);
    expect(events.map((event) => event.event.kind)).toEqual(
      expect.arrayContaining(["run_suspended", "run_resumed", "run_completed"]),
    );
    const run = await host.getRun(admitted.runId);
    const artifact = await host.getArtifact(run?.artifactDigest ?? "");
    expect(artifact?.source.content).toBe(SOURCE);
    // The repo edit never reaches the isolated artifact; admission never recompiled.
    expect(artifact?.source.content).not.toContain("edited while parked");
  });

  it("suspends on a missing adapter and incompatible runtime, failing resume until both are repaired", async () => {
    const fixture = makeFixture();
    const compiled: string[] = [];
    const ports = makePorts();
    const host = await openHost(fixture, {
      adapters: { hc: ports.planner },
      evaluator: sequentialEvaluator(),
      provider: artifactProvider(compiled),
    });
    const admitted = await host.admit(request(fixture, "req-missing-adapter"));
    const suspended = await waitForState(host, admitted.runId, (state) => state.status === "suspended");
    expect(suspended.suspensionReason).toContain("adapter_missing");
    expect(ports.planner.calls).toHaveLength(1);
    expect(ports.reviewer.calls).toHaveLength(0);
    expect((await host.inspectCounts()).tasks).toMatchObject({ total: 2, root: 1 });
    await expectReject(host.resume(admitted.runId), "version_incompatible");
    expect((await host.getRunState(admitted.runId))?.status).toBe("suspended");
    await closeHost(host);

    // Reopen without the missing adapter repaired, and with an incompatible runtime.
    const incompatibleHost = await openHost(fixture, {
      adapters: { hc: ports.planner, paseo: ports.reviewer },
      evaluator: sequentialEvaluator(),
      provider: artifactProvider(compiled),
      engineVersions: { ...VERSIONS, runtime: "v0.0.0-incompatible" },
    });
    await expectReject(incompatibleHost.resume(admitted.runId), "version_incompatible");
    expect((await incompatibleHost.getRunState(admitted.runId))?.status).toBe("suspended");
    expect(compiled).toEqual([SOURCE]);
    expect(ports.reviewer.calls).toHaveLength(0);
    await closeHost(incompatibleHost);

    // Repair runtime and adapter: the original frozen history resumes without relaunching op 0.
    const repaired = await openHost(fixture, {
      adapters: { hc: ports.planner, paseo: ports.reviewer },
      evaluator: sequentialEvaluator(),
      provider: artifactProvider(compiled),
      engineVersions: VERSIONS,
    });
    expect((await repaired.resume(admitted.runId)).status).toBe("running");
    const completed = await waitForState(repaired, admitted.runId, (state) =>
      state.status === "completed" || state.status === "failed",
    );
    expect(completed.status).toBe("completed");
    expect(compiled).toEqual([SOURCE]);
    expect(ports.planner.calls).toHaveLength(1);
    expect(ports.reviewer.calls).toHaveLength(1);
    const history = await repaired.getHistory(admitted.runId);
    expect(history?.entries.map((entry) => entry.status)).toEqual(["settled", "settled"]);
    expect(history?.reservations).toEqual({
      operations: 2,
      workers: 2,
      attempts: 2,
      activeWorkers: 0,
    });
  });

  it("enforces the absolute run deadline at dispatch and resume without resetting or catching it", async () => {
    const fixture = makeFixture();
    let now = NOW;
    const clock: V2Clock = { now: () => now };
    writePolicy(fixture, { limits: { runDeadlineMs: 1_000 } });
    const ports = makePorts();
    let releaseEvaluator: (() => void) | undefined;
    const evaluatorGate = new Promise<void>((resolve) => {
      releaseEvaluator = resolve;
    });
    let evaluatorEntered = false;
    const evaluator: V2WorkflowEvaluator = async (request) => {
      evaluatorEntered = true;
      await evaluatorGate;
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [command(0, "planner", "Plan", PLAN_SCHEMA)],
      });
    };
    const host = await openHost(fixture, {
      adapters: { hc: ports.planner, paseo: ports.reviewer },
      evaluator,
      clock,
    });
    const admitted = await host.admit(request(fixture, "req-deadline-dispatch"));
    await flushUntil(() => evaluatorEntered, "evaluator entry");
    now = NOW + 5_000;
    releaseEvaluator?.();
    const failed = await waitForState(host, admitted.runId, (state) =>
      state.status === "completed" || state.status === "failed",
    );
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("run_deadline_exceeded");
    expect(ports.planner.calls).toHaveLength(0);
    expect((await host.getHistory(admitted.runId))?.entries).toHaveLength(0);
    expect((await host.inspectCounts()).tasks).toMatchObject({ total: 1, root: 1 });
    await expectReject(host.resume(admitted.runId), "run_terminal");
    await expectReject(host.cancel(admitted.runId), "run_terminal");
    await closeHost(host);

    // Suspended run whose deadline elapses before explicit resume becomes terminal failed.
    const fixture2 = makeFixture();
    let now2 = NOW;
    writePolicy(fixture2, { limits: { runDeadlineMs: 1_000 } });
    const ports2 = makePorts();
    const host2 = await openHost(fixture2, {
      adapters: { hc: ports2.planner },
      evaluator: sequentialEvaluator(),
      clock: { now: () => now2 },
    });
    const admitted2 = await host2.admit(request(fixture2, "req-deadline-resume"));
    await waitForState(host2, admitted2.runId, (state) => state.status === "suspended");
    now2 = NOW + 5_000;
    await expectReject(host2.resume(admitted2.runId), "run_deadline_exceeded");
    const expired = await host2.getRunState(admitted2.runId);
    expect(expired?.status).toBe("failed");
    expect(expired?.failure?.code).toBe("run_deadline_exceeded");
    expect(ports2.reviewer.calls).toHaveLength(0);
    await expectReject(host2.resume(admitted2.runId), "run_terminal");
  });

  it("fails on a frozen role policy violation before any child or catch path can dispatch", async () => {
    const fixture = makeFixture();
    const ports = makePorts();
    let calls = 0;
    const evaluator: V2WorkflowEvaluator = async (request) => {
      calls += 1;
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [command(0, "forbidden", "should not run", PLAN_SCHEMA)],
      });
    };
    const host = await openHost(fixture, {
      adapters: { hc: ports.planner, paseo: ports.reviewer },
      evaluator,
    });
    const admitted = await host.admit(request(fixture, "req-fatal-policy"));
    const state = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("policy_denied");
    expect(calls).toBe(1);
    expect(ports.planner.calls).toHaveLength(0);
    expect((await host.getHistory(admitted.runId))?.entries).toHaveLength(0);
    expect((await host.inspectCounts()).tasks).toMatchObject({ total: 1, root: 1 });
    const events = await host.getEvents(admitted.runId);
    expect(events.some((event) => event.event.kind === "operation_intent")).toBe(false);
    expect(events[events.length - 1]?.event).toMatchObject({
      kind: "run_failed",
      code: "policy_denied",
    });
  });

  it("durably fences cancellation before dispatch and never changes terminal status", async () => {
    const fixture = makeFixture();
    const ports = makePorts();
    let releaseEvaluator: (() => void) | undefined;
    const evaluatorGate = new Promise<void>((resolve) => {
      releaseEvaluator = resolve;
    });
    let evaluatorEntered = false;
    const evaluator: V2WorkflowEvaluator = async (request) => {
      evaluatorEntered = true;
      await evaluatorGate;
      if (request.history.length > 0) {
        return outcomeResult(request, {
          kind: "complete",
          consumed: request.history[0] === undefined ? [] : [traceOf(request.history[0])],
          result: { late: true },
        });
      }
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [command(0, "planner", "Plan", PLAN_SCHEMA)],
      });
    };
    const host = await openHost(fixture, {
      adapters: { hc: ports.planner, paseo: ports.reviewer },
      evaluator,
    });
    const admitted = await host.admit(request(fixture, "req-cancel-fence"));
    await flushUntil(() => evaluatorEntered, "evaluator entry");
    const cancelled = await host.cancel(admitted.runId);
    expect(cancelled).toEqual({ runId: admitted.runId, status: "cancelled" });
    releaseEvaluator?.();
    await flushUntil(async () => (await host.getHistory(admitted.runId)) !== undefined, "history");
    for (let round = 0; round < 8; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const state = await host.getRunState(admitted.runId);
    expect(state?.status).toBe("cancelled");
    expect(state?.failure).toBeNull();
    expect(state?.result).toBeNull();
    const history = await host.getHistory(admitted.runId);
    expect(history?.status).toBe("cancelled");
    expect(history?.fence.cancelled).toBe(true);
    expect(history?.fence.at).toBe(NOW);
    expect(history?.entries).toHaveLength(0);
    expect(ports.planner.calls).toHaveLength(0);
    expect((await host.inspectCounts()).tasks).toMatchObject({ total: 1, root: 1 });
    await expectReject(host.cancel(admitted.runId), "run_terminal");
    await expectReject(host.resume(admitted.runId), "run_terminal");
  });

  it("suspends at operation execution when the adapter becomes incompatible, then resumes once without duplicate work", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { roles: { planner: PLANNER } });
    let compatibilityChecks = 0;
    const planner = createTestWorkerPort({
      executor: "hc",
      compatible: () => {
        compatibilityChecks += 1;
        // Dispatch authorization sees compatibility; the child execution boundary does not.
        return compatibilityChecks !== 2;
      },
      respond: async () => ({ status: "settled", value: { areas: ["auth"] } }),
    });
    const host = await openHost(fixture, {
      adapters: { hc: planner },
      evaluator: singleOperationEvaluator(),
    });
    const admitted = await host.admit(request(fixture, "req-child-incompatible"));
    const suspended = await waitForState(host, admitted.runId, (state) => state.status === "suspended");
    expect(suspended.suspensionReason).toContain("adapter_incompatible");
    expect(planner.calls).toHaveLength(0);
    expect((await host.inspectCounts()).tasks).toMatchObject({ total: 2, root: 1 });
    expect((await host.resume(admitted.runId)).status).toBe("running");
    const completed = await waitForState(host, admitted.runId, (state) =>
      state.status === "completed" || state.status === "failed",
    );
    expect(completed.status).toBe("completed");
    expect(completed.result).toEqual({ value: { plan: { areas: ["auth"] } } });
    expect(planner.calls).toHaveLength(1);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries.map((entry) => entry.status)).toEqual(["settled"]);
  });

  it("classifies policy, resource, cancellation and nondeterminism worker failures as fatal outside workflow catch", async () => {
    const cases: Array<{
      readonly requestId: string;
      readonly code: "policy_denied" | "operation_limit" | "run_terminal" | "nondeterministic_workflow";
      readonly thrown: boolean;
    }> = [
      { requestId: "req-fatal-worker-policy", code: "policy_denied", thrown: false },
      { requestId: "req-fatal-worker-resource", code: "operation_limit", thrown: true },
      { requestId: "req-fatal-worker-cancel", code: "run_terminal", thrown: false },
      { requestId: "req-fatal-worker-replay", code: "nondeterministic_workflow", thrown: true },
    ];
    for (const testCase of cases) {
      const fixture = makeFixture();
      let evaluatorCalls = 0;
      const evaluator: V2WorkflowEvaluator = async (request) => {
        evaluatorCalls += 1;
        const first = request.history.find((entry) => entry.ordinal === 0 && entry.branchPath === "");
        if (first === undefined) {
          return outcomeResult(request, {
            kind: "blocked",
            consumed: [],
            pendingKeys: [],
            commands: [command(0, "planner", "Plan", PLAN_SCHEMA)],
          });
        }
        if (first.status === "failed") {
          // If the failure were catchable this followup would be dispatched.
          return outcomeResult(request, {
            kind: "blocked",
            consumed: [traceOf(first)],
            pendingKeys: [],
            commands: [command(1, "planner", "Followup", PLAN_SCHEMA)],
          });
        }
        return outcomeResult(request, {
          kind: "blocked",
          consumed: [traceOf(first)],
          pendingKeys: [first.key],
          commands: [],
        });
      };
      const planner = createTestWorkerPort({
        executor: "hc",
        respond: async () => {
          if (testCase.thrown) {
            throw new ArgosV2Error(testCase.code, "worker fatal failure");
          }
          return {
            status: "failed",
            failure: { code: testCase.code, message: "worker fatal failure" },
          };
        },
      });
      const reviewer = createTestWorkerPort({
        executor: "paseo",
        respond: async () => ({ status: "settled", value: { blocked: false, summary: "ok" } }),
      });
      const host = await openHost(fixture, {
        adapters: { hc: planner, paseo: reviewer },
        evaluator,
      });
      const admitted = await host.admit(request(fixture, testCase.requestId));
      const state = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(state.status, testCase.requestId).toBe("failed");
      expect(state.failure?.code, testCase.requestId).toBe(testCase.code);
      expect(state.result).toBeNull();
      expect(evaluatorCalls, testCase.requestId).toBe(1);
      expect(planner.calls, testCase.requestId).toHaveLength(1);
      expect(reviewer.calls, testCase.requestId).toHaveLength(0);
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries, testCase.requestId).toHaveLength(1);
      expect(history?.entries[0]?.status, testCase.requestId).toBe("pending");
      const events = await host.getEvents(admitted.runId);
      expect(events.filter((event) => event.event.kind === "operation_failed")).toHaveLength(0);
      expect(events[events.length - 1]?.event).toMatchObject({
        kind: "run_failed",
        code: testCase.code,
      });
      expect(events.filter((event) => event.event.kind === "operation_intent")).toHaveLength(1);
      await closeHost(host);
    }
  });

  it("clamps evaluation to the remaining run deadline and rechecks it before terminal completion", async () => {
    const fixture = makeFixture();
    const clock = makeManualClock(NOW);
    writePolicy(fixture, { limits: { runDeadlineMs: 1_000 } });
    const ports = makePorts();
    let releaseEvaluator: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseEvaluator = resolve;
    });
    const observedWallMs: number[] = [];
    let entered = false;
    const evaluator: V2WorkflowEvaluator = async (request) => {
      entered = true;
      observedWallMs.push(request.wallMs);
      await gate;
      return outcomeResult(request, {
        kind: "complete",
        consumed: [],
        result: { late: true },
      });
    };
    const host = await openHost(fixture, {
      adapters: { hc: ports.planner, paseo: ports.reviewer },
      evaluator,
      clock,
    });
    const admitted = await host.admit(request(fixture, "req-final-eval-crossing"));
    await flushUntil(() => entered, "evaluator entry");
    expect(observedWallMs[0]).toBe(1_000);
    await clock.advanceTo(NOW + 5_000);
    releaseEvaluator?.();
    const state = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("run_deadline_exceeded");
    expect(state.result).toBeNull();
    const history = await host.getHistory(admitted.runId);
    expect(history?.status).toBe("failed");
    expect(history?.result).toBeNull();
    expect(history?.failure?.code).toBe("run_deadline_exceeded");
  });

  it("wakes independently at the run deadline for a never-resolving worker and ignores its late settlement", async () => {
    const fixture = makeFixture();
    const clock = makeManualClock(NOW);
    writePolicy(fixture, { limits: { runDeadlineMs: 1_000 } });
    let resolveLate: ((result: import("../../src/v2/adapters/port.js").WorkerPortResult) => void) | undefined;
    const lateWorker = createTestWorkerPort({
      executor: "hc",
      respond: () => new Promise((resolve) => {
        resolveLate = resolve;
      }),
    });
    const reviewer = createTestWorkerPort({
      executor: "paseo",
      respond: async () => ({ status: "settled", value: { blocked: false, summary: "ok" } }),
    });
    const host = await openHost(fixture, {
      adapters: { hc: lateWorker, paseo: reviewer },
      evaluator: sequentialEvaluator(),
      clock,
    });
    const admitted = await host.admit(request(fixture, "req-hung-deadline"));
    await flushUntil(() => lateWorker.calls.length === 1 && clock.pendingTimers() > 0, "hung worker and deadline timer");
    await clock.advanceTo(NOW + 1_000);
    const failed = await waitForState(host, admitted.runId, (state) =>
      state.status === "completed" || state.status === "failed",
    );
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("run_deadline_exceeded");
    expect(failed.result).toBeNull();
    expect(lateWorker.calls).toHaveLength(1);
    expect(reviewer.calls).toHaveLength(0);
    expect(clock.pendingTimers()).toBe(0);
    resolveLate?.({ status: "settled", value: { areas: ["late"] } });
    for (let round = 0; round < 8; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const afterLate = await host.getRunState(admitted.runId);
    expect(afterLate?.status).toBe("failed");
    expect(afterLate?.failure?.code).toBe("run_deadline_exceeded");
    expect(afterLate?.result).toBeNull();
    expect(clock.pendingTimers()).toBe(0);
  });

  it("cancels a hung worker without timer leaks or terminal reversal", async () => {
    const fixture = makeFixture();
    const clock = makeManualClock(NOW);
    writePolicy(fixture, { limits: { runDeadlineMs: 5_000 } });
    let resolveLate: ((result: import("../../src/v2/adapters/port.js").WorkerPortResult) => void) | undefined;
    const lateWorker = createTestWorkerPort({
      executor: "hc",
      respond: () => new Promise((resolve) => {
        resolveLate = resolve;
      }),
    });
    const reviewer = createTestWorkerPort({
      executor: "paseo",
      respond: async () => ({ status: "settled", value: { blocked: false, summary: "ok" } }),
    });
    const host = await openHost(fixture, {
      adapters: { hc: lateWorker, paseo: reviewer },
      evaluator: sequentialEvaluator(),
      clock,
    });
    const admitted = await host.admit(request(fixture, "req-hung-cancel"));
    await flushUntil(() => lateWorker.calls.length === 1 && clock.pendingTimers() > 0, "hung worker and deadline timer");
    const cancelled = await host.cancel(admitted.runId);
    expect(cancelled).toEqual({ runId: admitted.runId, status: "cancelled" });
    await flushUntil(() => clock.pendingTimers() === 0, "deadline timer cleanup");
    const state = await host.getRunState(admitted.runId);
    expect(state?.status).toBe("cancelled");
    expect(state?.failure).toBeNull();
    expect(state?.result).toBeNull();
    resolveLate?.({ status: "settled", value: { areas: ["late"] } });
    await clock.advanceTo(NOW + 10_000);
    for (let round = 0; round < 8; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const afterLate = await host.getRunState(admitted.runId);
    expect(afterLate?.status).toBe("cancelled");
    expect(afterLate?.result).toBeNull();
    expect(afterLate?.failure).toBeNull();
    expect(reviewer.calls).toHaveLength(0);
    expect(clock.pendingTimers()).toBe(0);
    await expectReject(host.resume(admitted.runId), "run_terminal");
  });

  it("fails completion with replay_limit when the terminal result would consume the failure reserve", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { limits: { maxReplayBytesPerRun: 5_000 } });
    const ports = makePorts();
    const evaluator: V2WorkflowEvaluator = async (request) =>
      outcomeResult(request, {
        kind: "complete",
        consumed: [],
        result: { blob: "x".repeat(1_000) },
      });
    const host = await openHost(fixture, {
      adapters: { hc: ports.planner, paseo: ports.reviewer },
      evaluator,
    });
    const admitted = await host.admit(request(fixture, "req-terminal-result-cap"));
    const state = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("replay_limit");
    expect(state.result).toBeNull();
    const history = await host.getHistory(admitted.runId);
    expect(history?.status).toBe("failed");
    expect(history?.result).toBeNull();
    expect(history?.failure?.code).toBe("replay_limit");
    expect(ports.planner.calls).toHaveLength(0);
  });

  it("uses daemon-owned public diagnostics instead of helper-supplied compatibility reasons", async () => {
    const sentinel = "PRIVATE_HELPER_COMPAT_SENTINEL";
    const cases: Array<{
      readonly requestId: string;
      readonly evaluator: V2WorkflowEvaluator;
    }> = [
      {
        requestId: "req-sentinel-helper-error",
        evaluator: async () => ({
          ok: false,
          failure: { code: "version_incompatible", message: sentinel },
        }),
      },
      {
        requestId: "req-sentinel-runtime-version",
        evaluator: async (request) => ({
          ok: true,
          invocationId: request.invocationId,
          runId: request.runId,
          runtimeVersion: sentinel,
          outcome: {
            kind: "blocked",
            consumed: [],
            pendingKeys: [],
            commands: [command(0, "planner", "Plan", PLAN_SCHEMA)],
          },
        }),
      },
    ];
    for (const testCase of cases) {
      const fixture = makeFixture();
      const ports = makePorts();
      const host = await openHost(fixture, {
        adapters: { hc: ports.planner, paseo: ports.reviewer },
        evaluator: testCase.evaluator,
      });
      const admitted = await host.admit(request(fixture, testCase.requestId));
      const suspended = await waitForState(host, admitted.runId, (state) => state.status === "suspended");
      expect(suspended.suspensionReason, testCase.requestId).toContain("version_incompatible");
      expect(suspended.suspensionReason ?? "", testCase.requestId).not.toContain(sentinel);
      const events = await host.getEvents(admitted.runId);
      expect(JSON.stringify(events), testCase.requestId).not.toContain(sentinel);
      const history = await host.getHistory(admitted.runId);
      expect(history?.suspension?.reason ?? "", testCase.requestId).not.toContain(sentinel);
      expect(history?.suspension?.code, testCase.requestId).toBe("version_incompatible");
      expect(ports.planner.calls, testCase.requestId).toHaveLength(0);
      await closeHost(host);
    }
  });


  it("passes the intersected write mode and tightened limits to the worker at the execution boundary", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, {
      workers: { trust: "trusted", write: "isolated-worktree" },
      limits: { maxResultBytes: 4_096 },
    });
    let compatibilityChecks = 0;
    const planner = createTestWorkerPort({
      executor: "hc",
      compatible: () => {
        compatibilityChecks += 1;
        if (compatibilityChecks === 2) {
          writePolicy(fixture, {
            workers: { trust: "trusted", write: "read-only" },
            limits: { maxResultBytes: 512 },
          });
        }
        return true;
      },
      respond: async () => ({ status: "settled", value: { areas: ["auth"] } }),
    });
    const reviewer = createTestWorkerPort({
      executor: "paseo",
      respond: async () => ({ status: "settled", value: { blocked: false, summary: "ok" } }),
    });
    const host = await openHost(fixture, {
      adapters: { hc: planner, paseo: reviewer },
      evaluator: sequentialEvaluator(),
      checkoutResolver: lifecycleGitCheckoutResolver,
    });
    const admitted = await host.admit(request(fixture, "req-effective-constraints"));
    const state = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(state.status).toBe("completed");
    expect(planner.calls).toHaveLength(1);
    expect(planner.calls[0]).toMatchObject({ workerWriteMode: "isolated-worktree" });
    expect(planner.calls[0]?.limits.maxResultBytes).toBe(4_096);
    expect(reviewer.calls).toHaveLength(1);
    expect(reviewer.calls[0]).toMatchObject({ workerWriteMode: "read-only" });
    expect(reviewer.calls[0]?.limits.maxResultBytes).toBe(512);
  });

});
