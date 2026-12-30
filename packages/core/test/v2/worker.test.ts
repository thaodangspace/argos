/**
 * Phase 10 process-free worker-attempt tests: stable bounded labels, unique verified adoption
 * after a lost reply (0/1/2 matches, target mismatch, unreadable scan), confirmed failure retry
 * with two total attempts and budget exhaustion, attempt timeout, cancellation races with
 * dispatch/delayed launch reply/late result, durable-settlement-before-cleanup ordering and
 * explicit unresolved cleanup. Homes are temporary private directories; the executor is a
 * deterministic in-process fake hc port. No process, socket, CLI or v1 state is touched.
 */

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ArtifactVersions, SchemaDescriptor } from "../../src/v2/contracts.js";
import { PINNED_COMPILER_VERSION, PINNED_SDK_VERSION } from "../../src/v2/evaluator/compiler.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import { V2Host, type V2Clock, type V2HostOptions } from "../../src/v2/durable/host.js";
import type { V2HistoryDocumentValue, V2WorkerAttemptState } from "../../src/v2/durable/documents.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import type { AdmitWorkflowRequest, ArtifactProvider } from "../../src/v2/durable/admission.js";
import type { ReplayConsumedEntry, ReplayOutcome } from "../../src/v2/evaluator/bridge.js";
import type { WorkerAttemptAdapter } from "../../src/v2/adapters/port.js";
import { createHcWorkerAdapter } from "../../src/v2/adapters/hc.js";
import { WORKER_LABELS } from "../../src/v2/adapters/registry.js";
import { encodeFramedStructuredResult } from "../../src/v2/adapters/result.js";
import { createFakeHcPort, type FakeHc } from "./fakes/hc.js";

const NOW = 1_700_000_000_000;
const SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: z.object({ areas: z.array(z.string()).max(4), meta: z.object({ ok: z.boolean(), counts: z.array(z.number()).max(3) }), summary: z.string() }) });",
  "    return { plan };",
  "  },",
  "});",
  "",
].join("\n");
const INPUT_SCHEMA: SchemaDescriptor = {
  kind: "object",
  shape: { goal: { kind: "string" } },
};
const PLAN_SCHEMA: SchemaDescriptor = {
  kind: "object",
  shape: {
    areas: { kind: "array", item: { kind: "string" }, max: 4 },
    meta: {
      kind: "object",
      shape: { ok: { kind: "boolean" }, counts: { kind: "array", item: { kind: "number" }, max: 3 } },
    },
    summary: { kind: "string" },
  },
};
const VERSIONS: ArtifactVersions = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: process.version,
};
const SUCCESS_JSON = {
  areas: ["auth", "session"],
  meta: { ok: true, counts: [1, 2] },
  summary: "clear",
};
const ROLE_GRANT = { executor: "hc", target: "hc/claude" };

function frame(value: unknown): string {
  return encodeFramedStructuredResult(JSON.stringify(value));
}

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
}

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "argos-v2-phase10-worker-"));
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
  const limits: Record<string, unknown> = { ...V2_PROPOSED_LIMITS, ...(overrides.limits ?? {}) };
  const policy = {
    version: 1,
    allowedProjectRoots: [fixture.project],
    roles: overrides.roles ?? { planner: ROLE_GRANT },
    workers: overrides.workers ?? { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits,
  };
  const path = join(fixture.home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function artifactProvider(): ArtifactProvider {
  return async (source: string) =>
    createArtifactEnvelope({
      source,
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

function singleEvaluator(): V2WorkflowEvaluator {
  return async (request) => {
    const outcome = (value: ReplayOutcome): V2EvaluateResult => ({
      ok: true,
      invocationId: request.invocationId,
      runId: request.runId,
      runtimeVersion: VERSIONS.runtime,
      outcome: value,
    });
    const first = request.history.find((entry) => entry.ordinal === 0 && entry.branchPath === "");
    if (first === undefined) {
      return outcome({
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "agent",
            branchPath: "",
            ordinal: 0,
            args: { role: "planner", prompt: "Plan login flow" },
            schema: PLAN_SCHEMA,
          },
        ],
      });
    }
    if (first.status === "pending") {
      return outcome({
        kind: "blocked",
        consumed: [traceOf(first)],
        pendingKeys: [first.key],
        commands: [],
      });
    }
    if (first.status === "failed") {
      return outcome({
        kind: "operation_failure",
        failure: first.failure ?? { code: "operation_failed", message: "failed" },
        consumed: [traceOf(first)],
      });
    }
    return outcome({
      kind: "complete",
      consumed: [traceOf(first)],
      result: { plan: first.result },
    });
  };
}

function templates() {
  return [{ name: "claude", description: "claude", command: "claude", error: null as string | null }];
}

function hcAdapter(port: Parameters<typeof createHcWorkerAdapter>[0]["port"]): WorkerAttemptAdapter {
  return createHcWorkerAdapter({ port, templates: templates() });
}

async function openHost(
  fixture: Fixture,
  options: {
    readonly adapter: V2HostOptions["adapters"];
    readonly clock?: V2Clock;
    readonly hooks?: V2HostOptions["workflowHooks"];
    readonly workerPollMs?: number;
  },
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    clock: options.clock ?? { now: () => NOW },
    authenticate: () => undefined,
    artifactProvider: artifactProvider(),
    ...(options.adapter === undefined ? {} : { adapters: options.adapter }),
    workflowEvaluator: singleEvaluator(),
    workerPollMs: options.workerPollMs ?? 1,
    ...(options.hooks === undefined ? {} : { workflowHooks: options.hooks }),
  });
  openHosts.add(host);
  return host;
}

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

function request(fixture: Fixture, requestId: string): AdmitWorkflowRequest {
  return {
    requestId,
    source: SOURCE,
    cwd: fixture.project,
    input: { goal: "login flow" },
  };
}

async function flushUntil(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 12_000; attempt += 1) {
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

function attemptsOf(history: V2HistoryDocumentValue | undefined): readonly V2WorkerAttemptState[] {
  return history?.workerAttempts ?? [];
}

function transportError(message = "lost launch reply before creation"): Error {
  const error = new Error(message);
  error.name = "HcTransportError";
  return error;
}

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

afterEach(async () => {
  for (const host of [...openHosts]) {
    openHosts.delete(host);
    try {
      await host.close();
    } catch {
      // Already closed by a failed test.
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2 Phase 10 fenced worker attempts", () => {
  it("launches with stable bounded labels once, settles before cleanup and preserves nested output", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ successText: frame(SUCCESS_JSON) });
    const baseAdapter = hcAdapter(fake);
    let settledHookSeen = false;
    let removedAfterSettlement: boolean | undefined;
    const adapter: WorkerAttemptAdapter = {
      ...baseAdapter,
      async cleanup(req, handle) {
        removedAfterSettlement = settledHookSeen;
        return await baseAdapter.cleanup(req, handle);
      },
    };
    const host = await openHost(fixture, {
      adapter: { hc: adapter },
      hooks: {
        afterSettlement: () => {
          settledHookSeen = true;
        },
      },
    });
    const admitted = await host.admit(request(fixture, "req-success"));
    const state = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(state.status).toBe("completed");
    expect(state.result).toEqual({ value: { plan: SUCCESS_JSON } });
    expect(fake.launches).toHaveLength(1);
    const record = fake.launches[0];
    expect(record?.labels[WORKER_LABELS.launch]).toMatch(/^[0-9a-f]{64}$/u);
    expect(record?.labels[WORKER_LABELS.attempt]).toBe("1");
    expect(record?.labels[WORKER_LABELS.executor]).toBe("hc");
    expect(record?.name).toMatch(/^argos-[0-9a-f]{16}$/u);
    expect(record?.cwd).toBe(realpathSync(fixture.project));
    expect(JSON.stringify(record)).not.toContain("Plan login flow");
    expect(removedAfterSettlement).toBe(true);
    expect(fake.kills).toHaveLength(0);
    expect(fake.removes).toEqual([record?.address]);
    expect(fake.terminals()).toHaveLength(0);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries[0]).toMatchObject({
      status: "settled",
      attempt: 1,
      attempts: 1,
      launchIds: [`${admitted.runId}::0#1`],
    });
    expect(attemptsOf(history)).toHaveLength(1);
    expect(attemptsOf(history)[0]).toMatchObject({
      phase: "settled",
      crossed: true,
      cleanup: "done",
      name: record?.name,
      labels: record?.labels,
    });
    expect(history?.unresolvedWorkers).toHaveLength(0);
    expect(history?.reservations).toEqual({
      operations: 1,
      workers: 1,
      attempts: 1,
      activeWorkers: 0,
    });
    await closeHost(host);
  });

  it("retries a confirmed failure with a fresh attempt ID once and exhausts after two total attempts", async () => {
    {
      const fixture = makeFixture();
      const fake = createFakeHcPort({
        outcomes: ["exit-nonzero", "success"],
        successText: frame(SUCCESS_JSON),
      });
      const base = hcAdapter(fake);
      let firstCleanupSeen = false;
      let cleanedBeforeSecondLaunch = false;
      const adapter: WorkerAttemptAdapter = {
        ...base,
        async launch(req) {
          if (req.attempt === 2) cleanedBeforeSecondLaunch = firstCleanupSeen;
          return await base.launch(req);
        },
        async cleanup(req, handle) {
          const result = await base.cleanup(req, handle);
          if (req.attempt === 1 && result.status === "cleaned") firstCleanupSeen = true;
          return result;
        },
      };
      const host = await openHost(fixture, { adapter: { hc: adapter } });
      const admitted = await host.admit(request(fixture, "req-retry"));
      const state = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(state.status).toBe("completed");
      expect(fake.launches).toHaveLength(2);
      const [first, second] = fake.launches;
      expect(first?.name).not.toBe(second?.name);
      expect(first?.labels[WORKER_LABELS.attempt]).toBe("1");
      expect(second?.labels[WORKER_LABELS.attempt]).toBe("2");
      expect(first?.labels[WORKER_LABELS.launch]).not.toBe(second?.labels[WORKER_LABELS.launch]);
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]).toMatchObject({
        status: "settled",
        attempt: 2,
        attempts: 2,
        launchIds: [`${admitted.runId}::0#1`, `${admitted.runId}::0#2`],
      });
      expect(history?.entries[0]?.attemptFailures).toEqual([
        {
          attempt: 1,
          launchId: `${admitted.runId}::0#1`,
          failure: { code: "operation_failed", message: "worker exited with code 1" },
        },
      ]);
      expect(history?.reservations).toEqual({
        operations: 1,
        workers: 1,
        attempts: 2,
        activeWorkers: 0,
      });
      expect(attemptsOf(history).map((attempt) => attempt.attempt)).toEqual([1, 2]);
      expect(attemptsOf(history).every((attempt) => attempt.cleanup === "done")).toBe(true);
      expect(cleanedBeforeSecondLaunch).toBe(true);
      const events = await host.getEvents(admitted.runId);
      expect(events.filter((event) => event.event.kind === "operation_failed")).toHaveLength(1);
      expect(
        events.filter((event) => event.event.kind === "operation_settled").map((event) => event.event),
      ).toEqual([
        expect.objectContaining({ operationKey: `${admitted.runId}::0`, attempt: 2 }),
      ]);
      expect((await host.inspectCounts()).tasks).toMatchObject({ total: 3, root: 1, live: 0 });
      expect(fake.removes).toHaveLength(2);
      await closeHost(host);
    }
    {
      const fixture = makeFixture();
      const fake = createFakeHcPort({ outcomes: ["invalid-output", "invalid-output"] });
      const host = await openHost(fixture, { adapter: { hc: hcAdapter(fake) } });
      const admitted = await host.admit(request(fixture, "req-exhaust"));
      const failed = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(failed.status).toBe("failed");
      expect(failed.failure?.code).toBe("invalid_output");
      expect(fake.launches).toHaveLength(2);
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]).toMatchObject({
        status: "failed",
        attempt: 2,
        attempts: 2,
        failure: { code: "invalid_output" },
      });
      expect(history?.reservations.attempts).toBe(2);
      expect(attemptsOf(history).map((attempt) => attempt.attempt)).toEqual([1, 2]);
      expect(attemptsOf(history).every((attempt) => attempt.cleanup === "done")).toBe(true);
      await closeHost(host);
    }
  });

  it("adopts a unique lost-reply match without a replacement launch and retains an empty scan as unresolved", async () => {
    {
      const fixture = makeFixture();
      const fake = createFakeHcPort({
        launchBehaviour: "create-then-lost-reply",
        successText: frame(SUCCESS_JSON),
      });
      const host = await openHost(fixture, { adapter: { hc: hcAdapter(fake) } });
      const admitted = await host.admit(request(fixture, "req-lost-one"));
      const state = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(state.status).toBe("completed");
      expect(fake.launches).toHaveLength(1);
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]?.launchIds).toEqual([`${admitted.runId}::0#1`]);
      expect(attemptsOf(history)).toHaveLength(1);
      expect(attemptsOf(history)[0]).toMatchObject({ phase: "settled", cleanup: "done", crossed: true });
      expect(fake.removes).toHaveLength(1);
      await closeHost(host);
    }
    {
      const fixture = makeFixture();
      const fake = createFakeHcPort({ successText: frame(SUCCESS_JSON) });
      let invocations = 0;
      const port = {
        ...fake,
        async runTerminal(input: Parameters<FakeHc["runTerminal"]>[0]) {
          invocations += 1;
          if (invocations === 1) throw transportError();
          return await fake.runTerminal(input);
        },
      } as FakeHc;
      const adapter = createHcWorkerAdapter({ port, templates: templates() });
      const host = await openHost(fixture, { adapter: { hc: adapter } });
      const admitted = await host.admit(request(fixture, "req-lost-zero"));
      const suspended = await waitForState(host, admitted.runId, (value) =>
        value.status === "suspended",
      );
      expect(suspended.suspensionReason).toContain("launch_uncertain");
      expect(invocations).toBe(1);
      expect(fake.launches).toHaveLength(0);
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]?.launchIds).toEqual([`${admitted.runId}::0#1`]);
      expect(attemptsOf(history)).toHaveLength(1);
      expect(attemptsOf(history)[0]).toMatchObject({
        phase: "suspended",
        cleanup: "unresolved",
        crossed: true,
        handle: null,
        checkoutHeld: true,
        stopVerified: false,
      });
      expect(history?.unresolvedWorkers).toHaveLength(1);
      expect(history?.reservations.activeWorkers).toBe(1);
      expect(fake.removes).toHaveLength(0);
      await closeHost(host);
    }
  });

  it("suspends launch_uncertain on two matches, target mismatch or an unreadable scan and resumes the same attempt only after resolution", async () => {
    // Two unique-label matches: ambiguous, no replacement launch, unresolved recorded separately.
    {
      const fixture = makeFixture();
      const fake = createFakeHcPort({ launchBehaviour: "create-then-lost-reply", successText: frame(SUCCESS_JSON) });
      const base = hcAdapter(fake);
      let seededAddress = "";
      const adapter: WorkerAttemptAdapter = {
        ...base,
        async launch(req) {
          const result = await base.launch(req);
          const seeded = fake.seedTerminal({
            name: req.name,
            labels: req.labels,
            cwd: req.projectRoot,
            template: "claude",
          });
          seededAddress = seeded.address;
          return result;
        },
      };
      const host = await openHost(fixture, { adapter: { hc: adapter } });
      const admitted = await host.admit(request(fixture, "req-two-matches"));
      const suspended = await waitForState(host, admitted.runId, (value) => value.status === "suspended");
      expect(suspended.status).toBe("suspended");
      expect(suspended.suspensionReason).toContain("launch_uncertain");
      expect(suspended.suspensionReason).toContain("multiple");
      expect(fake.launches).toHaveLength(1);
      let history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]).toMatchObject({ status: "pending", attempts: 1 });
      expect(attemptsOf(history)[0]).toMatchObject({ phase: "suspended", cleanup: "unresolved" });
      expect(history?.unresolvedWorkers).toHaveLength(1);
      expect(history?.unresolvedWorkers[0]?.launchId).toBe(`${admitted.runId}::0#1`);
      // Resolve the ambiguity by removing the duplicate, then resume the same attempt without a new ID.
      await fake.removeTerminal(seededAddress);
      expect(fake.launches).toHaveLength(1);
      expect((await host.resume(admitted.runId)).status).toBe("running");
      const completed = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(completed.status).toBe("completed");
      expect(fake.launches).toHaveLength(1);
      history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]).toMatchObject({
        status: "settled",
        attempts: 1,
        launchIds: [`${admitted.runId}::0#1`],
      });
      expect(attemptsOf(history)).toHaveLength(1);
      await closeHost(host);
    }
    // Target mismatch on the only matching-label terminal: never adopt, never launch.
    {
      const fixture = makeFixture();
      const fake = createFakeHcPort();
      const base = hcAdapter(fake);
      const adapter: WorkerAttemptAdapter = {
        ...base,
        async launch(req) {
          fake.seedTerminal({
            name: req.name,
            labels: req.labels,
            cwd: req.projectRoot,
            template: "codex",
            argv: ["codex", "prompt"],
          });
          return { status: "uncertain", reason: "lost reply; inspecting mismatched terminal" };
        },
      };
      const host = await openHost(fixture, { adapter: { hc: adapter } });
      const admitted = await host.admit(request(fixture, "req-target-mismatch"));
      const suspended = await waitForState(host, admitted.runId, (value) => value.status === "suspended");
      expect(suspended.status).toBe("suspended");
      expect(suspended.suspensionReason).toContain("launch_uncertain");
      expect(fake.launches).toHaveLength(0);
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]?.attempts).toBe(1);
      expect(history?.unresolvedWorkers).toHaveLength(1);
      await closeHost(host);
    }
    // Unreadable label scan has no safe absence proof.
    {
      const fixture = makeFixture();
      const fake = createFakeHcPort({ launchBehaviour: "create-then-lost-reply", labelScanFailure: "transport" });
      const host = await openHost(fixture, { adapter: { hc: hcAdapter(fake) } });
      const admitted = await host.admit(request(fixture, "req-unreadable-scan"));
      const suspended = await waitForState(host, admitted.runId, (value) => value.status === "suspended");
      expect(suspended.status).toBe("suspended");
      expect(suspended.suspensionReason).toContain("launch_uncertain");
      expect(fake.launches).toHaveLength(1);
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]?.attempts).toBe(1);
      expect(history?.unresolvedWorkers).toHaveLength(1);
      await closeHost(host);
    }
  });

  it("does not retry an attempt deadline while the worker may still be live and cleans it up after durable settlement", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { limits: { attemptMs: 1_000 } });
    const clock = makeManualClock(NOW);
    const fake = createFakeHcPort({ outcomes: ["running"] });
    const base = hcAdapter(fake);
    let cleanupAfterDurableSettlement: boolean | undefined;
    const adapter: WorkerAttemptAdapter = {
      ...base,
      async cleanup(req, handle) {
        const history = await host.getHistory(admitted.runId);
        cleanupAfterDurableSettlement = history?.entries[0]?.status === "failed";
        return await base.cleanup(req, handle);
      },
    };
    const host = await openHost(fixture, {
      adapter: { hc: adapter },
      clock,
      workerPollMs: 5_000,
    });
    const admitted = await host.admit(request(fixture, "req-attempt-timeout"));
    await flushUntil(() => fake.launches.length === 1, "first launch");
    await clock.advanceTo(NOW + 1_001);
    const failed = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("attempt_timeout");
    expect(fake.launches).toHaveLength(1);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries[0]).toMatchObject({
      status: "failed",
      attempts: 1,
      attempt: 1,
      failure: { code: "attempt_timeout" },
    });
    expect(history?.entries[0]?.attemptFailures).toEqual([]);
    expect(attemptsOf(history)).toHaveLength(1);
    expect(attemptsOf(history)[0]).toMatchObject({ phase: "failed", cleanup: "done" });
    expect(history?.unresolvedWorkers).toHaveLength(0);
    expect(cleanupAfterDurableSettlement).toBe(true);
    expect(fake.kills).toEqual([fake.launches[0]?.address]);
    expect(fake.removes).toEqual([fake.launches[0]?.address]);
    await closeHost(host);
    expect(clock.pendingTimers()).toBe(0);
  });

  it("settles completion between the last poll and the deadline and enforces timeout for late completion", async () => {
    // The command completes between the last poll and the deadline; the deadline poll is late.
    {
      const fixture = makeFixture();
      writePolicy(fixture, { limits: { attemptMs: 1_000 } });
      const clock = makeManualClock(NOW);
      const fake = createFakeHcPort({ outcomes: ["running"] });
      const base = hcAdapter(fake);
      const completedAt = NOW + 950;
      let statusPolls = 0;
      let resultReads = 0;
      let released = false;
      const adapter: WorkerAttemptAdapter = {
        ...base,
        async status(_req, handle) {
          statusPolls += 1;
          if (clock.now() < completedAt) return { status: "running" };
          if (!released) {
            released = true;
            fake.releaseTerminal(handle.address);
          }
          return {
            status: "terminal",
            exitCode: 0,
            signal: null,
            reason: "exited",
            protocolState: "exited",
            ok: true,
            completedAt,
          };
        },
        async result() {
          resultReads += 1;
          return { status: "settled", value: SUCCESS_JSON };
        },
      };
      const host = await openHost(fixture, { adapter: { hc: adapter }, clock, workerPollMs: 100 });
      const admitted = await host.admit(request(fixture, "req-completed-between-polls"));
      await flushUntil(() => statusPolls >= 1, "first status poll");
      await clock.advanceTo(NOW + 900);
      await clock.advanceTo(NOW + 1_000);
      const state = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(state.status).toBe("completed");
      expect(state.result).toEqual({ value: { plan: SUCCESS_JSON } });
      expect(resultReads).toBe(1);
      expect(statusPolls).toBeGreaterThanOrEqual(3);
      expect(fake.kills).toHaveLength(0);
      expect(fake.removes).toHaveLength(1);
      await closeHost(host);
      expect(clock.pendingTimers()).toBe(0);
    }
    // A late poll reports terminal state, but the recorded completion is after the deadline.
    {
      const fixture = makeFixture();
      writePolicy(fixture, { limits: { attemptMs: 1_000 } });
      const clock = makeManualClock(NOW);
      const fake = createFakeHcPort({ outcomes: ["running"] });
      const base = hcAdapter(fake);
      const completedAt = NOW + 1_050;
      let resultReads = 0;
      const adapter: WorkerAttemptAdapter = {
        ...base,
        async status() {
          if (clock.now() < NOW + 1_100) return { status: "running" };
          return {
            status: "terminal",
            exitCode: 0,
            signal: null,
            reason: "exited",
            protocolState: "exited",
            ok: true,
            completedAt,
          };
        },
        async result() {
          resultReads += 1;
          return { status: "settled", value: SUCCESS_JSON };
        },
      };
      const host = await openHost(fixture, { adapter: { hc: adapter }, clock, workerPollMs: 100 });
      const admitted = await host.admit(request(fixture, "req-late-completion"));
      await flushUntil(() => fake.launches.length === 1, "launch");
      await clock.advanceTo(NOW + 900);
      await clock.advanceTo(NOW + 1_500);
      const failed = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(failed.status).toBe("failed");
      expect(failed.failure?.code).toBe("attempt_timeout");
      expect(resultReads).toBe(0);
      await closeHost(host);
      expect(clock.pendingTimers()).toBe(0);
    }
  });

  it("suspends without retrying when worker status is uncertain", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ outcomes: ["running"] });
    const base = hcAdapter(fake);
    const adapter: WorkerAttemptAdapter = {
      ...base,
      async status() {
        return { status: "uncertain", reason: "status endpoint did not confirm worker state" };
      },
    };
    const host = await openHost(fixture, { adapter: { hc: adapter } });
    const admitted = await host.admit(request(fixture, "req-uncertain-status"));
    const suspended = await waitForState(host, admitted.runId, (value) => value.status === "suspended");
    expect(suspended.status).toBe("suspended");
    expect(suspended.suspensionReason).toContain("launch_uncertain");
    expect(fake.launches).toHaveLength(1);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries[0]).toMatchObject({ status: "pending", attempts: 1, attempt: 1 });
    expect(attemptsOf(history)).toHaveLength(1);
    expect(attemptsOf(history)[0]).toMatchObject({ phase: "suspended", cleanup: "unresolved" });
    expect(history?.unresolvedWorkers).toHaveLength(1);
    await closeHost(host);
  });

  it("does not create a retry attempt when cleanup of the confirmed failed worker is unresolved", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({
      outcomes: ["exit-nonzero", "success"],
      successText: frame(SUCCESS_JSON),
      cleanupFailure: "remove",
    });
    const host = await openHost(fixture, { adapter: { hc: hcAdapter(fake) } });
    const admitted = await host.admit(request(fixture, "req-unresolved-cleanup-retry"));
    const failed = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("operation_failed");
    expect(fake.launches).toHaveLength(1);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries[0]).toMatchObject({
      status: "failed",
      attempts: 1,
      attempt: 1,
      failure: { code: "operation_failed" },
    });
    expect(history?.entries[0]?.attemptFailures).toEqual([]);
    expect(attemptsOf(history)).toHaveLength(1);
    expect(attemptsOf(history)[0]).toMatchObject({ phase: "failed", cleanup: "unresolved" });
    expect(history?.unresolvedWorkers).toHaveLength(1);
    expect(fake.removes).toHaveLength(0);
    expect(fake.terminals()).toHaveLength(1);
    await closeHost(host);
  });

  it("preserves an explicit retryable:false confirmed failure without starting a second attempt", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort();
    const adapter = createHcWorkerAdapter({ port: fake, templates: [] });
    const host = await openHost(fixture, { adapter: { hc: adapter } });
    const admitted = await host.admit(request(fixture, "req-nonretryable"));
    const failed = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("operation_failed");
    expect(fake.launches).toHaveLength(0);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries[0]).toMatchObject({
      status: "failed",
      attempts: 1,
      attempt: 1,
      failure: { code: "operation_failed" },
    });
    expect(history?.entries[0]?.attemptFailures).toEqual([]);
    expect(attemptsOf(history)).toHaveLength(1);
    expect(attemptsOf(history)[0]).toMatchObject({ retryEligible: false, cleanup: "done" });
    await closeHost(host);
  });

  it("refuses isolated-worktree capability before dispatch with zero launches", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { workers: { trust: "trusted", write: "isolated-worktree" } });
    const fake = createFakeHcPort();
    const host = await openHost(fixture, { adapter: { hc: hcAdapter(fake) } });
    const admitted = await host.admit(request(fixture, "req-isolated-worktree-refusal"));
    const suspended = await waitForState(host, admitted.runId, (value) => value.status === "suspended");
    expect(suspended.status).toBe("suspended");
    expect(suspended.suspensionReason).toContain("write_mode_unsupported");
    expect(fake.launches).toHaveLength(0);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries).toHaveLength(0);
    expect(attemptsOf(history)).toHaveLength(0);
    await closeHost(host);
  });

  it("finishes preparation before crossing so cancellation or deadline during hello or catalog awaits launches nothing", async () => {
    // Cancellation while the protocol hello await is pending.
    {
      const fixture = makeFixture();
      const fake = createFakeHcPort();
      let release: (() => void) | undefined;
      let entered = false;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const port = {
        ...fake,
        async hello() {
          entered = true;
          await gate;
          return await fake.hello();
        },
      } as FakeHc;
      const host = await openHost(fixture, {
        adapter: { hc: createHcWorkerAdapter({ port, templates: templates() }) },
      });
      const admitted = await host.admit(request(fixture, "req-cancel-hello"));
      await flushUntil(() => entered, "hello await barrier");
      expect((await host.cancel(admitted.runId)).status).toBe("cancelled");
      release?.();
      for (let round = 0; round < 32; round += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(fake.launches).toHaveLength(0);
      expect((await host.getRunState(admitted.runId))?.status).toBe("cancelled");
      await closeHost(host);
    }
    // Cancellation while the template catalog await is pending.
    {
      const fixture = makeFixture();
      const fake = createFakeHcPort();
      let release: (() => void) | undefined;
      let entered = false;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const port = {
        ...fake,
        async templatesList() {
          entered = true;
          await gate;
          return await fake.templatesList();
        },
      } as FakeHc;
      const host = await openHost(fixture, {
        adapter: { hc: createHcWorkerAdapter({ port }) },
      });
      const admitted = await host.admit(request(fixture, "req-cancel-catalog"));
      await flushUntil(() => entered, "catalog await barrier");
      expect((await host.cancel(admitted.runId)).status).toBe("cancelled");
      release?.();
      for (let round = 0; round < 32; round += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(fake.launches).toHaveLength(0);
      expect((await host.getRunState(admitted.runId))?.status).toBe("cancelled");
      await closeHost(host);
    }
    // Attempt deadline while the protocol hello await is pending.
    {
      const fixture = makeFixture();
      writePolicy(fixture, { limits: { attemptMs: 1_000 } });
      const clock = makeManualClock(NOW);
      const fake = createFakeHcPort();
      let release: (() => void) | undefined;
      let entered = false;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const port = {
        ...fake,
        async hello() {
          entered = true;
          await gate;
          return await fake.hello();
        },
      } as FakeHc;
      const host = await openHost(fixture, {
        adapter: { hc: createHcWorkerAdapter({ port, templates: templates() }) },
        clock,
      });
      const admitted = await host.admit(request(fixture, "req-deadline-hello"));
      await flushUntil(() => entered, "hello deadline barrier");
      await clock.advanceTo(NOW + 1_001);
      const failed = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(failed.status).toBe("failed");
      expect(failed.failure?.code).toBe("attempt_timeout");
      release?.();
      for (let round = 0; round < 32; round += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(fake.launches).toHaveLength(0);
      await closeHost(host);
    }
    // Attempt deadline while the template catalog await is pending.
    {
      const fixture = makeFixture();
      writePolicy(fixture, { limits: { attemptMs: 1_000 } });
      const clock = makeManualClock(NOW);
      const fake = createFakeHcPort();
      let release: (() => void) | undefined;
      let entered = false;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const port = {
        ...fake,
        async templatesList() {
          entered = true;
          await gate;
          return await fake.templatesList();
        },
      } as FakeHc;
      const host = await openHost(fixture, {
        adapter: { hc: createHcWorkerAdapter({ port }) },
        clock,
      });
      const admitted = await host.admit(request(fixture, "req-deadline-catalog"));
      await flushUntil(() => entered, "catalog deadline barrier");
      await clock.advanceTo(NOW + 1_001);
      const failed = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(failed.status).toBe("failed");
      expect(failed.failure?.code).toBe("attempt_timeout");
      release?.();
      for (let round = 0; round < 32; round += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(fake.launches).toHaveLength(0);
      await closeHost(host);
    }
  });

  it("fences cancellation before dispatch with zero launches and no entries", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort();
    let releaseIntent: (() => void) | undefined;
    let enteredIntent = false;
    const intentBarrier = new Promise<void>((resolve) => {
      releaseIntent = resolve;
    });
    const host = await openHost(fixture, {
      adapter: { hc: hcAdapter(fake) },
      hooks: {
        beforeIntent: async () => {
          enteredIntent = true;
          await intentBarrier;
        },
      },
    });
    const admitted = await host.admit(request(fixture, "req-cancel-dispatch"));
    await flushUntil(() => enteredIntent, "dispatch intent barrier");
    const cancelled = await host.cancel(admitted.runId);
    expect(cancelled).toEqual({ runId: admitted.runId, status: "cancelled" });
    releaseIntent?.();
    for (let round = 0; round < 32; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(fake.launches).toHaveLength(0);
    expect((await host.getRunState(admitted.runId))?.status).toBe("cancelled");
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries).toHaveLength(0);
    expect(history?.fence.cancelled).toBe(true);
    expect(fake.terminals()).toHaveLength(0);
    await closeHost(host);
  });

  it("races cancellation with a delayed launch reply, reconciles the in-flight terminal and never launches after the fence", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ launchBehaviour: "hold-reply", outcomes: ["running"] });
    const host = await openHost(fixture, { adapter: { hc: hcAdapter(fake) } });
    const admitted = await host.admit(request(fixture, "req-cancel-delayed"));
    await flushUntil(() => fake.pendingLaunchReplies() === 1 && fake.launches.length === 1, "delayed launch reply");
    expect(fake.launches).toHaveLength(1);
    const cancelled = await host.cancel(admitted.runId);
    expect(cancelled).toEqual({ runId: admitted.runId, status: "cancelled" });
    expect(fake.launches).toHaveLength(1);
    expect(fake.kills).toEqual([fake.launches[0]?.address]);
    expect(fake.removes).toEqual([fake.launches[0]?.address]);
    expect(fake.terminals()).toHaveLength(0);
    const history = await host.getHistory(admitted.runId);
    expect(history?.status).toBe("cancelled");
    expect(history?.entries[0]?.status).toBe("pending");
    expect(attemptsOf(history)[0]).toMatchObject({ cleanup: "done", crossed: true });
    expect(history?.unresolvedWorkers).toHaveLength(0);
    fake.releaseLaunchReply();
    for (let round = 0; round < 32; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(fake.launches).toHaveLength(1);
    expect((await host.getRunState(admitted.runId))?.status).toBe("cancelled");
    expect(fake.removes).toHaveLength(1);
    await closeHost(host);
  });

  it("ignores a late result after cancellation and keeps the cancelled terminal state", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ successText: frame(SUCCESS_JSON) });
    let releaseRead: (() => void) | undefined;
    let readEntered = false;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const base = hcAdapter(fake);
    const adapter: WorkerAttemptAdapter = {
      ...base,
      async result(_req, _handle) {
        readEntered = true;
        await readGate;
        return { status: "settled", value: SUCCESS_JSON };
      },
    };
    const host = await openHost(fixture, { adapter: { hc: adapter } });
    const admitted = await host.admit(request(fixture, "req-cancel-late-result"));
    await flushUntil(() => readEntered, "result read barrier");
    const cancelled = await host.cancel(admitted.runId);
    expect(cancelled).toEqual({ runId: admitted.runId, status: "cancelled" });
    releaseRead?.();
    for (let round = 0; round < 32; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const state = await host.getRunState(admitted.runId);
    expect(state?.status).toBe("cancelled");
    expect(state?.result).toBeNull();
    expect(fake.launches).toHaveLength(1);
    expect(fake.removes).toHaveLength(1);
    const history = await host.getHistory(admitted.runId);
    expect(history?.status).toBe("cancelled");
    expect(history?.result).toBeNull();
    expect(attemptsOf(history)[0]).toMatchObject({ cleanup: "done" });
    await closeHost(host);
  });

  it("records unresolved while a launch call is in flight at the cancellation scan and cleans up its late terminal", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ successText: frame(SUCCESS_JSON) });
    const base = hcAdapter(fake);
    let releaseLaunch: (() => void) | undefined;
    let launchEntered = false;
    const adapter: WorkerAttemptAdapter = {
      ...base,
      async launch(req) {
        launchEntered = true;
        await new Promise<void>((resolve) => {
          releaseLaunch = resolve;
        });
        return await base.launch(req);
      },
    };
    const host = await openHost(fixture, { adapter: { hc: adapter } });
    const admitted = await host.admit(request(fixture, "req-inflight-cancel"));
    await flushUntil(() => launchEntered, "launch call held in flight");
    const cancelled = await host.cancel(admitted.runId);
    expect(cancelled.status).toBe("cancelled");
    let history = await host.getHistory(admitted.runId);
    expect(history?.status).toBe("cancelled");
    expect(fake.launches).toHaveLength(0);
    expect(attemptsOf(history)[0]).toMatchObject({ cleanup: "unresolved", crossed: true });
    expect(history?.unresolvedWorkers).toHaveLength(1);
    expect(history?.unresolvedWorkers[0]?.reason).toContain("in flight");
    releaseLaunch?.();
    await flushUntil(async () => {
      history = await host.getHistory(admitted.runId);
      return attemptsOf(history)[0]?.cleanup === "done";
    }, "late terminal cleanup");
    expect(fake.launches).toHaveLength(1);
    expect(fake.terminals()).toHaveLength(0);
    expect(fake.removes).toEqual([fake.launches[0]?.address]);
    history = await host.getHistory(admitted.runId);
    expect(history?.status).toBe("cancelled");
    expect(history?.result).toBeNull();
    expect(attemptsOf(history)[0]).toMatchObject({ cleanup: "done", crossed: true });
    expect(history?.unresolvedWorkers).toHaveLength(0);
    await closeHost(host);
  });

  it("records unresolved cleanup explicitly when cancellation cleanup is refused", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ outcomes: ["running"], cleanupFailure: "remove" });
    const host = await openHost(fixture, { adapter: { hc: hcAdapter(fake) } });
    const admitted = await host.admit(request(fixture, "req-unresolved-cleanup"));
    await flushUntil(() => fake.launches.length === 1, "launch");
    await flushUntil(async () => {
      const history = await host.getHistory(admitted.runId);
      const attempt = attemptsOf(history)[0];
      return attempt !== undefined && attempt.handle !== null;
    }, "adopted handle");
    const cancelled = await host.cancel(admitted.runId);
    expect(cancelled.status).toBe("cancelled");
    expect(fake.launches).toHaveLength(1);
    const history = await host.getHistory(admitted.runId);
    expect(history?.status).toBe("cancelled");
    expect(history?.failure).toBeNull();
    expect(attemptsOf(history)[0]).toMatchObject({ cleanup: "unresolved", crossed: true });
    expect(history?.unresolvedWorkers).toHaveLength(1);
    expect(history?.unresolvedWorkers[0]).toMatchObject({
      launchId: `${admitted.runId}::0#1`,
      operationKey: `${admitted.runId}::0`,
      attempt: 1,
      executor: "hc",
      target: "hc/claude",
      name: fake.launches[0]?.name,
      handle: { address: fake.launches[0]?.address },
    });
    expect(fake.kills).toEqual([fake.launches[0]?.address]);
    expect(fake.removes).toHaveLength(0);
    expect(fake.terminals()).toHaveLength(1);
    const unresolved = await host.getUnresolvedWorkers(admitted.runId);
    expect(unresolved).toHaveLength(1);
    await closeHost(host);
  });

  it("clears the current unresolved record after transient cleanup failure is reconciled across reopen without double release", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { limits: { maxWorkersPerHome: 1 } });
    const stateDir = join(fixture.base, "cleanup-state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const fake1 = createFakeHcPort({
      statePath: stateDir,
      routingIdentity: "route-cleanup",
      outcomes: ["running"],
      cleanupFailure: "remove",
    });
    const host1 = await openHost(fixture, { adapter: { hc: hcAdapter(fake1) } });
    const admitted = await host1.admit(request(fixture, "req-transient-cleanup"));
    await flushUntil(() => fake1.launches.length === 1, "launch");
    await host1.cancel(admitted.runId);
    let history = await host1.getHistory(admitted.runId);
    expect(attemptsOf(history)[0]).toMatchObject({ cleanup: "unresolved", crossed: true });
    expect(history?.unresolvedWorkers).toHaveLength(1);
    expect(await host1.getUnresolvedWorkers(admitted.runId)).toHaveLength(1);
    expect(history?.reservations.activeWorkers).toBe(1);
    await closeHost(host1);

    const fake2 = createFakeHcPort({
      statePath: stateDir,
      routingIdentity: "route-cleanup",
      outcomes: ["running"],
      cleanupFailure: "none",
    });
    const host2 = await openHost(fixture, { adapter: { hc: hcAdapter(fake2) } });
    history = await host2.getHistory(admitted.runId);
    expect(attemptsOf(history)[0]).toMatchObject({ cleanup: "done", crossed: true, checkoutHeld: false });
    expect(history?.unresolvedWorkers).toHaveLength(0);
    expect(await host2.getUnresolvedWorkers(admitted.runId)).toHaveLength(0);
    expect((await host2.getRunState(admitted.runId))?.status).toBe("cancelled");
    expect(history?.entries[0]).toMatchObject({ reservationReleased: true });
    expect(history?.reservations.activeWorkers).toBe(0);
    expect(fake2.removes).toHaveLength(1);
    await closeHost(host2);

    const fake3 = createFakeHcPort({
      statePath: stateDir,
      routingIdentity: "route-cleanup",
      outcomes: ["running"],
      cleanupFailure: "none",
    });
    const host3 = await openHost(fixture, { adapter: { hc: hcAdapter(fake3) } });
    await host3.recover();
    history = await host3.getHistory(admitted.runId);
    expect(attemptsOf(history)[0]).toMatchObject({ cleanup: "done", crossed: true, checkoutHeld: false });
    expect(history?.unresolvedWorkers).toHaveLength(0);
    expect(history?.reservations.activeWorkers).toBe(0);
    expect(history?.entries[0]?.reservationReleased).toBe(true);
    expect(fake3.kills).toHaveLength(0);
    expect(fake3.removes).toHaveLength(0);
    await closeHost(host3);
  });

  it("binds reopen adoption/poll/relaunch and destructive cleanup to the original verified route", async () => {
    const fixture = makeFixture();
    const routeADir = join(fixture.base, "route-a");
    const routeBDir = join(fixture.base, "route-b");
    mkdirSync(routeADir, { recursive: true, mode: 0o700 });
    mkdirSync(routeBDir, { recursive: true, mode: 0o700 });
    const routeAConfig = {
      statePath: routeADir,
      routingIdentity: "route-a",
      templates: ["claude"],
      successText: frame({ ...SUCCESS_JSON, summary: "route-a" }),
    } as const;
    const fakeA = createFakeHcPort({
      ...routeAConfig,
      launchBehaviour: "create-then-lost-reply",
      labelScanFailure: "transport",
    });
    const hostA = await openHost(fixture, { adapter: { hc: hcAdapter(fakeA) } });
    const admitted = await hostA.admit(request(fixture, "req-route-adoption"));
    const suspended = await waitForState(hostA, admitted.runId, (value) => value.status === "suspended");
    expect(suspended.suspensionReason).toContain("launch_uncertain");
    let history = await hostA.getHistory(admitted.runId);
    const originalAttempt = attemptsOf(history)[0];
    if (originalAttempt === undefined) throw new Error("missing original route attempt");
    expect(originalAttempt).toMatchObject({ crossed: true, handle: null, cleanup: "unresolved" });
    expect(originalAttempt.routingDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(history?.unresolvedWorkers).toHaveLength(1);
    expect(history?.reservations.activeWorkers).toBe(1);
    expect(fakeA.launches).toHaveLength(1);
    expect(fakeA.terminals()).toHaveLength(1);
    await closeHost(hostA);

    // Route B has a distinct inventory but an identical-looking terminal at the same address.
    const fakeB = createFakeHcPort({
      statePath: routeBDir,
      routingIdentity: "route-b",
      templates: ["claude"],
      successText: frame({ ...SUCCESS_JSON, summary: "route-b" }),
    });
    const seededB = fakeB.seedTerminal({
      name: originalAttempt.name,
      labels: originalAttempt.labels,
      cwd: originalAttempt.projectRoot,
      template: "claude",
      argv: ["claude", "Plan login flow"],
      state: "finished",
      exitCode: 0,
      reason: "exited",
      text: frame({ ...SUCCESS_JSON, summary: "route-b" }),
      readComplete: true,
    });
    let routeBCalls = 0;
    const portB = {
      ...fakeB,
      async hello() {
        routeBCalls += 1;
        return await fakeB.hello();
      },
      async serverStatus() {
        routeBCalls += 1;
        return await fakeB.serverStatus();
      },
      async templatesList() {
        routeBCalls += 1;
        return await fakeB.templatesList();
      },
      async runTerminal(input: Parameters<typeof fakeB.runTerminal>[0]) {
        routeBCalls += 1;
        return await fakeB.runTerminal(input);
      },
      async getTerminal(address: string) {
        routeBCalls += 1;
        return await fakeB.getTerminal(address);
      },
      async listTerminals(options?: Parameters<typeof fakeB.listTerminals>[0]) {
        routeBCalls += 1;
        return await fakeB.listTerminals(options);
      },
      async sendText(input: Parameters<typeof fakeB.sendText>[0]) {
        routeBCalls += 1;
        return await fakeB.sendText(input);
      },
      async readTerminal(address: string, options?: Parameters<typeof fakeB.readTerminal>[1]) {
        routeBCalls += 1;
        return await fakeB.readTerminal(address, options);
      },
      async killTerminal(address: string) {
        routeBCalls += 1;
        return await fakeB.killTerminal(address);
      },
      async removeTerminal(address: string) {
        routeBCalls += 1;
        return await fakeB.removeTerminal(address);
      },
    };
    const adapterB = createHcWorkerAdapter({ port: portB, templates: templates() });
    expect(adapterB.routingIdentity).not.toBe(originalAttempt.routingDigest);
    const hostB = await openHost(fixture, { adapter: { hc: adapterB } });
    await hostB.resume(admitted.runId);
    await flushUntil(async () => {
      const state = await hostB.getRunState(admitted.runId);
      return (
        state?.status === "suspended" &&
        (state.suspensionReason ?? "").includes("routing")
      );
    }, "changed route suspension");
    const wrongRoute = await hostB.getRunState(admitted.runId);
    expect(wrongRoute?.suspensionReason).toContain("launch_uncertain");
    expect(routeBCalls).toBe(0);
    expect(fakeB.launches).toHaveLength(0);
    expect(fakeB.kills).toHaveLength(0);
    expect(fakeB.removes).toHaveLength(0);
    expect(fakeB.terminals().map((terminal) => terminal.address)).toEqual([seededB.address]);
    history = await hostB.getHistory(admitted.runId);
    expect(attemptsOf(history)[0]).toMatchObject({
      crossed: true,
      handle: null,
      cleanup: "unresolved",
      routingDigest: originalAttempt?.routingDigest,
    });
    expect(history?.unresolvedWorkers).toHaveLength(1);
    expect(history?.unresolvedWorkers[0]?.reason).toContain("routing");
    expect(history?.reservations.activeWorkers).toBe(1);
    expect(history?.entries[0]).toMatchObject({ status: "pending", attempts: 1 });
    await closeHost(hostB);

    // Reopening the original route adopts the original terminal and completes with route A's result.
    fakeA.labelScanFailure = "none";
    const hostA2 = await openHost(fixture, { adapter: { hc: hcAdapter(fakeA) } });
    await hostA2.resume(admitted.runId);
    const completed = await waitForState(hostA2, admitted.runId, (value) => value.status === "completed");
    expect((completed.result?.value as { plan?: { summary?: string } } | undefined)?.plan?.summary).toBe("route-a");
    history = await hostA2.getHistory(admitted.runId);
    expect(attemptsOf(history)[0]).toMatchObject({
      crossed: true,
      routingDigest: originalAttempt?.routingDigest,
      cleanup: "done",
      phase: "settled",
    });
    expect(history?.unresolvedWorkers).toHaveLength(0);
    expect(history?.reservations.activeWorkers).toBe(0);
    expect(fakeA.launches).toHaveLength(1);
    expect(fakeB.launches).toHaveLength(0);
    expect(fakeB.terminals().map((terminal) => terminal.address)).toEqual([seededB.address]);
    expect(routeBCalls).toBe(0);
    await closeHost(hostA2);

    // Destructive cleanup also refuses a changed route and never kills/removes route B's terminal.
    const fixture2 = makeFixture();
    const cleanupA = join(fixture2.base, "cleanup-a");
    const cleanupB = join(fixture2.base, "cleanup-b");
    mkdirSync(cleanupA, { recursive: true, mode: 0o700 });
    mkdirSync(cleanupB, { recursive: true, mode: 0o700 });
    const fakeCleanupA = createFakeHcPort({
      statePath: cleanupA,
      routingIdentity: "route-cleanup-a",
      templates: ["claude"],
      outcomes: ["running"],
      cleanupFailure: "remove",
      successText: frame({ ...SUCCESS_JSON, summary: "route-a" }),
    });
    const cleanupHostA = await openHost(fixture2, { adapter: { hc: hcAdapter(fakeCleanupA) } });
    const cancelledRun = await cleanupHostA.admit(request(fixture2, "req-route-cleanup"));
    await flushUntil(() => fakeCleanupA.launches.length === 1, "route A launch");
    await cleanupHostA.cancel(cancelledRun.runId);
    history = await cleanupHostA.getHistory(cancelledRun.runId);
    const cleanupAttempt = attemptsOf(history)[0];
    if (cleanupAttempt === undefined) throw new Error("missing cleanup route attempt");
    expect(cleanupAttempt).toMatchObject({ cleanup: "unresolved", crossed: true });
    expect(cleanupAttempt.handle).not.toBeNull();
    expect(history?.reservations.activeWorkers).toBe(1);
    expect(history?.unresolvedWorkers).toHaveLength(1);
    expect(fakeCleanupA.terminals()).toHaveLength(1);
    await closeHost(cleanupHostA);

    const fakeCleanupB = createFakeHcPort({
      statePath: cleanupB,
      routingIdentity: "route-cleanup-b",
      templates: ["claude"],
      successText: frame({ ...SUCCESS_JSON, summary: "route-b" }),
    });
    const seededCleanupB = fakeCleanupB.seedTerminal({
      name: cleanupAttempt.name,
      labels: cleanupAttempt.labels,
      cwd: cleanupAttempt.projectRoot,
      template: "claude",
      argv: ["claude", "Plan login flow"],
      state: "finished",
      exitCode: 0,
      reason: "exited",
      text: frame({ ...SUCCESS_JSON, summary: "route-b" }),
      readComplete: true,
    });
    expect(seededCleanupB.address).toBe(cleanupAttempt.handle?.address);
    let cleanupBCalls = 0;
    const cleanupPortB = {
      ...fakeCleanupB,
      async hello() {
        cleanupBCalls += 1;
        return await fakeCleanupB.hello();
      },
      async serverStatus() {
        cleanupBCalls += 1;
        return await fakeCleanupB.serverStatus();
      },
      async templatesList() {
        cleanupBCalls += 1;
        return await fakeCleanupB.templatesList();
      },
      async runTerminal(input: Parameters<typeof fakeCleanupB.runTerminal>[0]) {
        cleanupBCalls += 1;
        return await fakeCleanupB.runTerminal(input);
      },
      async getTerminal(address: string) {
        cleanupBCalls += 1;
        return await fakeCleanupB.getTerminal(address);
      },
      async listTerminals(options?: Parameters<typeof fakeCleanupB.listTerminals>[0]) {
        cleanupBCalls += 1;
        return await fakeCleanupB.listTerminals(options);
      },
      async sendText(input: Parameters<typeof fakeCleanupB.sendText>[0]) {
        cleanupBCalls += 1;
        return await fakeCleanupB.sendText(input);
      },
      async readTerminal(address: string, options?: Parameters<typeof fakeCleanupB.readTerminal>[1]) {
        cleanupBCalls += 1;
        return await fakeCleanupB.readTerminal(address, options);
      },
      async killTerminal(address: string) {
        cleanupBCalls += 1;
        return await fakeCleanupB.killTerminal(address);
      },
      async removeTerminal(address: string) {
        cleanupBCalls += 1;
        return await fakeCleanupB.removeTerminal(address);
      },
    };
    const cleanupAdapterB = createHcWorkerAdapter({
      port: cleanupPortB,
      templates: templates(),
    });
    const cleanupHostB = await openHost(fixture2, { adapter: { hc: cleanupAdapterB } });
    await cleanupHostB.recover();
    expect(cleanupBCalls).toBe(0);
    expect(fakeCleanupB.kills).toHaveLength(0);
    expect(fakeCleanupB.removes).toHaveLength(0);
    expect(fakeCleanupB.terminals().map((terminal) => terminal.address)).toEqual([seededCleanupB.address]);
    history = await cleanupHostB.getHistory(cancelledRun.runId);
    expect(attemptsOf(history)[0]).toMatchObject({
      cleanup: "unresolved",
      routingDigest: cleanupAttempt.routingDigest,
    });
    expect(history?.unresolvedWorkers).toHaveLength(1);
    expect(history?.unresolvedWorkers[0]?.reason).toContain("routing");
    expect(history?.reservations.activeWorkers).toBe(1);
    await closeHost(cleanupHostB);

    const fakeCleanupA2 = createFakeHcPort({
      statePath: cleanupA,
      routingIdentity: "route-cleanup-a",
      templates: ["claude"],
      outcomes: ["running"],
      cleanupFailure: "none",
      successText: frame({ ...SUCCESS_JSON, summary: "route-a" }),
    });
    const cleanupHostA2 = await openHost(fixture2, { adapter: { hc: hcAdapter(fakeCleanupA2) } });
    history = await cleanupHostA2.getHistory(cancelledRun.runId);
    expect(attemptsOf(history)[0]).toMatchObject({ cleanup: "done", crossed: true, checkoutHeld: false });
    expect(history?.unresolvedWorkers).toHaveLength(0);
    expect(history?.reservations.activeWorkers).toBe(0);
    expect(history?.entries[0]?.reservationReleased).toBe(true);
    expect(fakeCleanupA2.terminals()).toHaveLength(0);
    expect(fakeCleanupA2.removes).toEqual([cleanupAttempt.handle?.address]);
    expect(fakeCleanupB.terminals().map((terminal) => terminal.address)).toEqual([seededCleanupB.address]);
    await closeHost(cleanupHostA2);
  });
});
