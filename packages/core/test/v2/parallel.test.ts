/**
 * Phase 12 process-free parallel execution tests: ordered fan-out, frozen inputs/concurrency,
 * atomic per-run/home reservations, declared-reader vs exclusive-writer access, enforced
 * read-only concurrency, refused isolation, fan-out refusal and typed ordered aggregate failures.
 * Every executor is a deterministic in-process fake hc port (no process or socket) writing an
 * independent launch ledger; every home is a temporary private directory.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import type { ArtifactVersions, SchemaDescriptor } from "../../src/v2/contracts.js";
import { V2_HISTORY_DOC_KIND } from "../../src/v2/durable/documents.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { PINNED_COMPILER_VERSION, PINNED_SDK_VERSION } from "../../src/v2/evaluator/compiler.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import { V2Host, type V2Clock, type V2HostOptions } from "../../src/v2/durable/host.js";
import {
  CHECKOUT_IDENTITY_VERSION,
  type CheckoutResolution,
  type CheckoutResolver,
} from "../../src/v2/platform/checkout.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import type { AdmitWorkflowRequest, ArtifactProvider } from "../../src/v2/durable/admission.js";
import {
  validateReplayOutcome,
  type ReplayConsumedEntry,
  type ReplayOutcome,
} from "../../src/v2/evaluator/bridge.js";
import type { WorkerAttemptAdapter, WorkerAttemptIdentity } from "../../src/v2/adapters/port.js";
import { createHcWorkerAdapter } from "../../src/v2/adapters/hc.js";
import { decideSharedWorkerAccess } from "../../src/v2/adapters/access.js";
import { encodeFramedStructuredResult } from "../../src/v2/adapters/result.js";
import { createFakeHcPort } from "./fakes/hc.js";

const NOW = 1_700_000_000_000;
const SOURCE = "import { workflow, z } from '@thaodangspace/argos-sdk';\nexport default workflow({ input: z.object({}), async run() { return {}; } });\n";
const INPUT_SCHEMA: SchemaDescriptor = { kind: "object", shape: {} };
const BRANCH_SCHEMA: SchemaDescriptor = {
  kind: "object",
  shape: { tag: { kind: "string" } },
};
const VERSIONS: ArtifactVersions = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: process.version,
};
const ROLE_GRANT = { executor: "hc", target: "hc/claude" };

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
}

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "argos-v2-phase12-parallel-"));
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
    roles: overrides.roles ?? { worker: ROLE_GRANT },
    workers: overrides.workers ?? { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits,
  };
  const path = join(fixture.home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function gitResolver(projectRoot: string): CheckoutResolution {
  return {
    ok: true,
    identity: {
      version: CHECKOUT_IDENTITY_VERSION,
      kind: "git-worktree",
      key: projectRoot,
      projectId: "1:1",
      rootId: "1:1",
      gitDir: `${projectRoot}/.git`,
      gitDirId: "3:3",
    },
  };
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

function frame(value: unknown): string {
  return encodeFramedStructuredResult(JSON.stringify(value));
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

interface ParallelScenario {
  readonly items: readonly unknown[];
  readonly concurrency: number;
  readonly role?: string;
  readonly roles?: readonly string[];
  readonly writes?: readonly ("read-only" | "shared-checkout" | "isolated-worktree" | undefined)[];
  readonly schema?: SchemaDescriptor;
  readonly catchAggregate?: boolean;
  readonly omitBranch?: number;
}

function parallelEvaluator(scenario: ParallelScenario): V2WorkflowEvaluator {
  const schema = scenario.schema ?? BRANCH_SCHEMA;
  return async (request) => {
    const result = (outcome: ReplayOutcome): V2EvaluateResult => ({
      ok: true,
      invocationId: request.invocationId,
      runId: request.runId,
      runtimeVersion: VERSIONS.runtime,
      outcome,
    });
    const traces = request.history.map(traceOf);
    const containerKey = `${request.runId}::0`;
    const container = request.history.find((entry) => entry.key === containerKey);
    if (container === undefined) {
      const args = { items: scenario.items, concurrency: scenario.concurrency };
      return result({
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "parallel",
            branchPath: "",
            ordinal: 0,
            args: args as never,
            schema: null,
          },
        ],
      });
    }
    void container;
    const branches = scenario.items.map((_, index) =>
      request.history.find(
        (entry) => entry.branchPath === `0.${String(index)}` && entry.ordinal === 0,
      ),
    );
    const pendingKeys = request.history
      .filter((entry) => entry.kind === "agent" && entry.status === "pending")
      .map((entry) => entry.key);
    const commands: Extract<ReplayOutcome, { kind: "blocked" }>["commands"] = [];
    for (let index = 0; index < scenario.items.length; index += 1) {
      if (branches[index] !== undefined || scenario.omitBranch === index) continue;
      commands.push({
        kind: "agent",
        branchPath: `0.${String(index)}`,
        ordinal: 0,
        args: {
          role: scenario.roles?.[index] ?? scenario.role ?? "worker",
          prompt: `Work ${String(index)}`,
          ...(scenario.writes?.[index] === undefined ? {} : { write: scenario.writes[index] }),
        } as never,
        schema: schema as never,
      });
    }
    const allPresent = branches.every((entry) => entry !== undefined);
    if (!allPresent || pendingKeys.length > 0) {
      return result({
        kind: "blocked",
        consumed: traces,
        pendingKeys,
        commands,
      });
    }
    const failed = branches.filter(
      (entry): entry is NonNullable<typeof entry> => entry !== undefined && entry.status === "failed",
    );
    if (failed.length > 0) {
      if (scenario.catchAggregate === true) {
        return result({
          kind: "complete",
          consumed: traces,
          result: {
            caught: branches.map((entry) =>
              entry?.status === "failed" && entry.failure !== null
                ? `${entry.failure.code}:${entry.failure.message}`
                : "ok",
            ),
          },
        });
      }
      const ordered = branches
        .filter(
          (entry): entry is NonNullable<typeof entry> =>
            entry !== undefined && entry.status === "failed",
        )
        .map((entry) => `${entry.failure?.code ?? "unknown"}: ${entry.failure?.message ?? "failed"}`);
      return result({
        kind: "operation_failure",
        consumed: traces,
        failure: { code: "parallel_failed", message: ordered.join("; ").slice(0, 500) },
      });
    }
    const rows = branches.map((entry) => (entry === undefined ? null : entry.result));
    return result({ kind: "complete", consumed: traces, result: { rows } });
  };
}

function promptOf(request: { readonly args: unknown }): unknown {
  const args = request.args;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
  return (args as Record<string, unknown>)["prompt"];
}

function singleAgentEvaluator(
  prompt = "Work",
  write?: "read-only" | "shared-checkout" | "isolated-worktree",
): V2WorkflowEvaluator {
  return async (request) => {
    const result = (outcome: ReplayOutcome): V2EvaluateResult => ({
      ok: true,
      invocationId: request.invocationId,
      runId: request.runId,
      runtimeVersion: VERSIONS.runtime,
      outcome,
    });
    const first = request.history.find(
      (entry) => entry.branchPath === "" && entry.ordinal === 0,
    );
    if (first === undefined) {
      return result({
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "agent",
            branchPath: "",
            ordinal: 0,
            args: { role: "worker", prompt, ...(write === undefined ? {} : { write }) },
            schema: BRANCH_SCHEMA as never,
          },
        ],
      });
    }
    const trace = traceOf(first);
    if (first.status === "pending") {
      return result({ kind: "blocked", consumed: [trace], pendingKeys: [first.key], commands: [] });
    }
    if (first.status === "failed") {
      return result({
        kind: "operation_failure",
        consumed: [trace],
        failure: first.failure ?? { code: "operation_failed", message: "failed" },
      });
    }
    return result({ kind: "complete", consumed: [trace], result: { first: first.result } });
  };
}

function aliasedHcAdapter(
  fake: ReturnType<typeof createFakeHcPort>,
  executor: "paseo" | "rex",
  enforceReadOnly: boolean,
): WorkerAttemptAdapter {
  const base = createHcWorkerAdapter({ port: fake, templates: templates() });
  const transform = (request: WorkerAttemptIdentity): WorkerAttemptIdentity => ({
    ...request,
    executor: "hc",
    target: "hc/claude",
    labels: { ...request.labels, "argos/v2/executor": "hc" },
  });
  return {
    ...base,
    executor,
    capabilities: {
      ...base.capabilities,
      executor,
      enforcesReadOnly: enforceReadOnly,
    },
    ...(base.prepare === undefined
      ? {}
      : { prepare: async (request: WorkerAttemptIdentity) => base.prepare!(transform(request)) }),
    adopt: async (request: WorkerAttemptIdentity) => base.adopt(transform(request)),
    launch: async (request: WorkerAttemptIdentity) => base.launch(transform(request)),
    status: async (request: WorkerAttemptIdentity, handle) => base.status(transform(request), handle),
    result: async (request: WorkerAttemptIdentity, handle) => base.result(transform(request), handle),
    cleanup: async (request: WorkerAttemptIdentity, handle) => base.cleanup(transform(request), handle),
  };
}

function templates() {
  return [{ name: "claude", description: "claude", command: "claude", error: null as string | null }];
}

function adapterFor(
  fake: ReturnType<typeof createFakeHcPort>,
  options: { readonly enforceReadOnly: boolean },
): WorkerAttemptAdapter {
  const base = createHcWorkerAdapter({ port: fake, templates: templates() });
  return options.enforceReadOnly
    ? {
        ...base,
        capabilities: { ...base.capabilities, enforcesReadOnly: true },
      }
    : base;
}

async function openHost(
  fixture: Fixture,
  options: {
    readonly adapter: V2HostOptions["adapters"];
    readonly evaluator: V2WorkflowEvaluator;
    readonly clock?: V2Clock;
    readonly hooks?: V2HostOptions["workflowHooks"];
    readonly workerPollMs?: number;
    readonly checkoutResolver?: CheckoutResolver;
  },
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    clock: options.clock ?? { now: () => NOW },
    authenticate: () => undefined,
    artifactProvider: artifactProvider(),
    ...(options.adapter === undefined ? {} : { adapters: options.adapter }),
    ...(options.checkoutResolver === undefined ? {} : { checkoutResolver: options.checkoutResolver }),
    internalTestPolicyExecutors: ["hc", "paseo"],
    workflowEvaluator: options.evaluator,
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
  return { requestId, source: SOURCE, cwd: fixture.project, input: {} };
}

async function flushUntil(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 8_000; attempt += 1) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function historyOf(host: V2Host, runId: string) {
  const history = await host.getHistory(runId);
  if (history === undefined) throw new Error("history missing");
  return history;
}

async function waitForTerminal(host: V2Host, runId: string) {
  let found: NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>> | undefined;
  await flushUntil(async () => {
    const state = await host.getRunState(runId);
    if (
      state !== undefined &&
      (state.status === "completed" || state.status === "failed" || state.status === "suspended" || state.status === "cancelled")
    ) {
      found = state;
      return true;
    }
    return false;
  }, "terminal run state");
  return found as NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>;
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
  throw new Error(`expected ArgosV2Error ${code}`);
}

afterEach(async () => {
  for (const host of [...openHosts]) {
    try {
      await host.close();
    } catch {
      // Best effort cleanup.
    }
    openHosts.delete(host);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2 Phase 12 shared access decisions", () => {
  it("schedules declared readers concurrently, holds writers exclusive and refuses isolation", () => {
    const enforced = decideSharedWorkerAccess({
      workerWriteMode: "read-only",
      capabilities: {
        accessModes: ["read-only"],
        enforcesReadOnly: true,
        enforcesWorktreeIsolation: false,
      },
      branchConcurrent: true,
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: 3,
    });
    expect(enforced).toEqual({
      ok: true,
      mode: "enforced-read-only",
      maxConcurrentWorkers: 3,
    });
    const unsafe = decideSharedWorkerAccess({
      workerWriteMode: "read-only",
      capabilities: {
        accessModes: ["read-only"],
        enforcesReadOnly: false,
        enforcesWorktreeIsolation: false,
      },
      branchConcurrent: true,
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: 3,
    });
    expect(unsafe).toEqual({
      ok: true,
      mode: "declared-read-only",
      maxConcurrentWorkers: 3,
    });
    const legacy = decideSharedWorkerAccess({
      workerWriteMode: "read-only",
      branchConcurrent: true,
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: 3,
    });
    expect(legacy).toEqual({
      ok: true,
      mode: "declared-read-only",
      maxConcurrentWorkers: 3,
    });
    const isolatedShared = decideSharedWorkerAccess({
      workerWriteMode: "isolated-worktree",
      capabilities: {
        accessModes: ["read-only", "isolated-worktree"],
        enforcesReadOnly: false,
        enforcesWorktreeIsolation: true,
      },
      branchConcurrent: true,
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: 3,
    });
    expect(isolatedShared.ok).toBe(false);
    if (!isolatedShared.ok) expect(isolatedShared.code).toBe("write_mode_unsupported");
    const isolatedUnenforced = decideSharedWorkerAccess({
      workerWriteMode: "isolated-worktree",
      capabilities: {
        accessModes: ["isolated-worktree"],
        enforcesReadOnly: false,
        enforcesWorktreeIsolation: false,
      },
      branchConcurrent: true,
      verifiedCheckout: true,
      maxConcurrentWorkersPerRun: 3,
    });
    expect(isolatedUnenforced.ok).toBe(false);
    const isolatedVerified = decideSharedWorkerAccess({
      workerWriteMode: "isolated-worktree",
      capabilities: {
        accessModes: ["isolated-worktree"],
        enforcesReadOnly: false,
        enforcesWorktreeIsolation: true,
      },
      branchConcurrent: true,
      verifiedCheckout: true,
      maxConcurrentWorkersPerRun: 3,
    });
    expect(isolatedVerified).toEqual({
      ok: true,
      mode: "isolated-worktree",
      maxConcurrentWorkers: 3,
    });
  });
});

describe("v2 Phase 12 parallel scheduling, budgets and failures", () => {
  it("runs an enforced read-only fan-out at bounded concurrency and returns results in input order", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ outcomes: ["running"] });
    const adapter = adapterFor(fake, { enforceReadOnly: true });
    const items = ["a", "b", "c", "d"];
    const host = await openHost(fixture, {
      adapter: { hc: adapter },
      evaluator: parallelEvaluator({ items, concurrency: 3 }),
    });
    const admitted = await host.admit(request(fixture, "req-concurrency"));
    await flushUntil(() => fake.launches.length === 3, "three active launches");
    let history = await historyOf(host, admitted.runId);
    expect(history.reservations).toEqual({
      operations: 4,
      workers: 3,
      attempts: 3,
      activeWorkers: 3,
    });
    // Release the three active terminals in reverse order.
    const launched = fake.launches.slice(0, 3);
    fake.releaseTerminal(launched[2]!.address, { text: frame({ tag: "2" }) });
    await flushUntil(() => fake.launches.length === 4, "fourth branch launch after slot release");
    fake.releaseTerminal(launched[1]!.address, { text: frame({ tag: "1" }) });
    fake.releaseTerminal(launched[0]!.address, { text: frame({ tag: "0" }) });
    fake.releaseTerminal(fake.launches[3]!.address, { text: frame({ tag: "3" }) });
    const state = await waitForTerminal(host, admitted.runId);
    expect(state.status).toBe("completed");
    expect(state.result?.value).toEqual({
      rows: [{ tag: "0" }, { tag: "1" }, { tag: "2" }, { tag: "3" }],
    });
    expect(fake.launches).toHaveLength(4);
    history = await historyOf(host, admitted.runId);
    expect(history.entries.map((entry) => entry.kind)).toEqual(["parallel", "agent", "agent", "agent", "agent"]);
    expect(history.entries.map((entry) => entry.branchPath)).toEqual(["", "0.0", "0.1", "0.2", "0.3"]);
    expect(history.reservations).toEqual({
      operations: 5,
      workers: 4,
      attempts: 4,
      activeWorkers: 0,
    });
    await closeHost(host);
  });

  it("overlaps declared trusted hc read-only branches at bounded concurrency without claiming enforcement", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ outcomes: ["running"] });
    const adapter = adapterFor(fake, { enforceReadOnly: false });
    expect(adapter.capabilities.enforcesReadOnly).toBe(false);
    const host = await openHost(fixture, {
      adapter: { hc: adapter },
      evaluator: parallelEvaluator({ items: ["a", "b", "c"], concurrency: 3 }),
    });
    const admitted = await host.admit(request(fixture, "req-declared-readers"));
    await flushUntil(() => fake.launches.length === 3, "three overlapping declared reader launches");
    for (let round = 0; round < 20; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(fake.launches).toHaveLength(3);
    const history = await historyOf(host, admitted.runId);
    expect(history.reservations.activeWorkers).toBe(3);
    expect(history.workerAttempts.every((attempt) => attempt.exclusiveCheckout === false)).toBe(true);
    for (let index = 0; index < 3; index += 1) {
      const terminal = fake.launches[index];
      expect(terminal).toBeDefined();
      fake.releaseTerminal(terminal!.address, { text: frame({ tag: String(index) }) });
    }
    const state = await waitForTerminal(host, admitted.runId);
    expect(state.status).toBe("completed");
    expect(state.result?.value).toEqual({
      rows: [{ tag: "0" }, { tag: "1" }, { tag: "2" }],
    });
    expect(fake.launches).toHaveLength(3);
    await closeHost(host);
  });

  it("freezes effective concurrency, bounds 12 items to 3 active workers and refuses 13 items before work", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ outcomes: ["running"] });
    const adapter = adapterFor(fake, { enforceReadOnly: true });
    const host = await openHost(fixture, {
      adapter: { hc: adapter },
      evaluator: parallelEvaluator({ items: Array.from({ length: 12 }, (_, i) => `i${String(i)}`), concurrency: 3 }),
    });
    const admitted = await host.admit(request(fixture, "req-twelve"));
    await flushUntil(() => fake.launches.length === 3, "twelve-item active cap");
    for (let round = 0; round < 20; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(fake.launches).toHaveLength(3);
    const history = await historyOf(host, admitted.runId);
    const container = history.entries.find((entry) => entry.kind === "parallel");
    expect(container).toMatchObject({ branchCount: 12, concurrency: 3 });
    expect(history.reservations.activeWorkers).toBe(3);
    await closeHost(host);

    const refusalFixture = makeFixture();
    const refusalFake = createFakeHcPort({ outcomes: ["success"] });
    const refusalHost = await openHost(refusalFixture, {
      adapter: { hc: adapterFor(refusalFake, { enforceReadOnly: true }) },
      evaluator: parallelEvaluator({
        items: Array.from({ length: 13 }, (_, i) => `i${String(i)}`),
        concurrency: 3,
      }),
    });
    const refused = await refusalHost.admit(request(refusalFixture, "req-thirteen"));
    const failed = await waitForTerminal(refusalHost, refused.runId);
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("fanout_limit");
    expect(refusalFake.launches).toHaveLength(0);
    expect((await refusalHost.getHistory(refused.runId))?.entries).toHaveLength(0);
    await closeHost(refusalHost);
  });

  it("settles two branch failures into one ordered aggregate without a clean result", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ outcomes: ["exit-nonzero"] });
    const host = await openHost(fixture, {
      adapter: { hc: adapterFor(fake, { enforceReadOnly: true }) },
      evaluator: parallelEvaluator({ items: ["a", "b", "c"], concurrency: 3 }),
    });
    const admitted = await host.admit(request(fixture, "req-two-failures"));
    const state = await waitForTerminal(host, admitted.runId);
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("parallel_failed");
    expect(state.failure?.message).toContain("operation_failed");
    const first = state.failure?.message.indexOf("operation_failed") ?? -1;
    const second = state.failure?.message.lastIndexOf("operation_failed") ?? -1;
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThan(first);
    const history = await historyOf(host, admitted.runId);
    expect(history.entries.filter((entry) => entry.kind === "agent").map((entry) => entry.status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    expect(history.entries.filter((entry) => entry.kind === "agent").map((entry) => entry.branchPath)).toEqual([
      "0.0",
      "0.1",
      "0.2",
    ]);
    expect(history.reservations.activeWorkers).toBe(0);
    await closeHost(host);
  });

  it("refuses excess home workers atomically without leaking reservations from the refused run", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { limits: { maxWorkersPerHome: 4 } });
    const fake = createFakeHcPort({ outcomes: ["running"] });
    const adapter = adapterFor(fake, { enforceReadOnly: true });
    const host = await openHost(fixture, {
      adapter: { hc: adapter },
      evaluator: parallelEvaluator({ items: ["a", "b", "c"], concurrency: 3 }),
    });
    const first = await host.admit(request(fixture, "req-home-a"));
    await flushUntil(() => fake.launches.length === 3, "first run active workers");
    const second = await host.admit(request(fixture, "req-home-b"));
    const failed = await waitForTerminal(host, second.runId);
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("home_worker_limit");
    expect(fake.launches).toHaveLength(3);
    const secondHistory = await historyOf(host, second.runId);
    expect(secondHistory.entries).toHaveLength(1);
    expect(secondHistory.entries[0]?.kind).toBe("parallel");
    expect(secondHistory.reservations).toEqual({
      operations: 1,
      workers: 0,
      attempts: 0,
      activeWorkers: 0,
    });
    expect((await historyOf(host, first.runId)).reservations.activeWorkers).toBe(3);
    await closeHost(host);
  });

  it("rejects insufficient role grants across a parallel frontier before issuing any branch worker", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ outcomes: ["success"] });
    const host = await openHost(fixture, {
      adapter: { hc: adapterFor(fake, { enforceReadOnly: true }) },
      evaluator: parallelEvaluator({ items: ["a", "b"], concurrency: 2, role: "missing-role" }),
    });
    const admitted = await host.admit(request(fixture, "req-missing-grant"));
    const state = await waitForTerminal(host, admitted.runId);
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("policy_denied");
    expect(fake.launches).toHaveLength(0);
    const history = await historyOf(host, admitted.runId);
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]?.kind).toBe("parallel");
    await closeHost(host);
  });

  it("refuses isolated-worktree parallel shared checkout before issuing any worker", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { workers: { trust: "trusted", write: "isolated-worktree" } });
    const fake = createFakeHcPort({ outcomes: ["success"] });
    const host = await openHost(fixture, {
      adapter: { hc: adapterFor(fake, { enforceReadOnly: true }) },
      evaluator: parallelEvaluator({ items: ["a", "b"], concurrency: 2 }),
    });
    const admitted = await host.admit(request(fixture, "req-isolated-parallel"));
    const state = await waitForTerminal(host, admitted.runId);
    expect(state.status).toBe("suspended");
    expect(state.suspensionReason).toContain("write_mode_unsupported");
    expect(fake.launches).toHaveLength(0);
    expect((await host.getHistory(admitted.runId))?.entries).toHaveLength(0);
    await closeHost(host);
  });

  it("re-verifies a fan-out consumed trace independently and rejects changed history before dispatch", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ outcomes: [], successText: frame({ tag: "ok" }) });
    const evaluator: V2WorkflowEvaluator = async (request) => {
      const result = (outcome: ReplayOutcome): V2EvaluateResult => ({
        ok: true,
        invocationId: request.invocationId,
        runId: request.runId,
        runtimeVersion: VERSIONS.runtime,
        outcome,
      });
      const container = request.history.find((entry) => entry.kind === "parallel");
      if (container === undefined) {
        return result({
          kind: "blocked",
          consumed: [],
          pendingKeys: [],
          commands: [
            {
              kind: "parallel",
              branchPath: "",
              ordinal: 0,
              args: { items: ["a", "b"], concurrency: 2 } as never,
              schema: null,
            },
          ],
        });
      }
      const mutated = traceOf(container);
      return result({
        kind: "blocked",
        consumed: [{ ...mutated, args: { items: ["changed"], concurrency: 1 } as never }],
        pendingKeys: [],
        commands: [
          {
            kind: "agent",
            branchPath: "0.0",
            ordinal: 0,
            args: { role: "worker", prompt: "Work a" } as never,
            schema: BRANCH_SCHEMA as never,
          },
        ],
      });
    };
    const host = await openHost(fixture, {
      adapter: { hc: adapterFor(fake, { enforceReadOnly: true }) },
      evaluator,
    });
    const admitted = await host.admit(request(fixture, "req-trace-fanout"));
    const state = await waitForTerminal(host, admitted.runId);
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("nondeterministic_workflow");
    expect(fake.launches).toHaveLength(0);
    const history = await historyOf(host, admitted.runId);
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]?.kind).toBe("parallel");
    await closeHost(host);
  });

  it("zero-input parallel returns [] without a worker or attempt reservation", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort();
    const host = await openHost(fixture, {
      adapter: { hc: adapterFor(fake, { enforceReadOnly: true }) },
      evaluator: parallelEvaluator({ items: [], concurrency: 0 }),
    });
    const admitted = await host.admit(request(fixture, "req-zero"));
    const state = await waitForTerminal(host, admitted.runId);
    expect(state.status).toBe("completed");
    expect(state.result?.value).toEqual({ rows: [] });
    expect(fake.launches).toHaveLength(0);
    const history = await historyOf(host, admitted.runId);
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]).toMatchObject({
      kind: "parallel",
      branchCount: 0,
      concurrency: 0,
      status: "settled",
    });
    expect(history.reservations).toEqual({
      operations: 1,
      workers: 0,
      attempts: 0,
      activeWorkers: 0,
    });
    await closeHost(host);
  });
});

describe("v2 Phase 12 fix-round regressions", () => {
  it("allows declared trusted hc readers across simultaneous runs without claiming enforcement", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ outcomes: ["running"] });
    const adapter = adapterFor(fake, { enforceReadOnly: false });
    expect(adapter.capabilities.enforcesReadOnly).toBe(false);
    const host = await openHost(fixture, {
      adapter: { hc: adapter },
      evaluator: singleAgentEvaluator(),
    });
    const first = await host.admit(request(fixture, "declared-reader-a"));
    const second = await host.admit(request(fixture, "declared-reader-b"));
    await flushUntil(() => fake.launches.length === 2, "two overlapping declared reader launches");
    for (let round = 0; round < 20; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(fake.launches).toHaveLength(2);
    expect(
      (await historyOf(host, first.runId)).workerAttempts[0]?.exclusiveCheckout,
    ).toBe(false);
    expect(
      (await historyOf(host, second.runId)).workerAttempts[0]?.exclusiveCheckout,
    ).toBe(false);
    fake.releaseTerminal(fake.launches[0]!.address, { text: frame({ tag: "first" }) });
    fake.releaseTerminal(fake.launches[1]!.address, { text: frame({ tag: "second" }) });
    const firstState = await waitForTerminal(host, first.runId);
    const secondState = await waitForTerminal(host, second.runId);
    expect(firstState.status).toBe("completed");
    expect(secondState.status).toBe("completed");
    expect(fake.launches).toHaveLength(2);
    await closeHost(host);
  });

  it("retains capacity and checkout protection across cancellation, unresolved cleanup and restart until confirmed removal", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { limits: { maxWorkersPerHome: 1 } });
    const stateDir = join(fixture.base, "fake-state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const fake1 = createFakeHcPort({
      statePath: stateDir,
      outcomes: ["running"],
      cleanupFailure: "remove",
    });
    const host1 = await openHost(fixture, {
      adapter: { hc: adapterFor(fake1, { enforceReadOnly: false }) },
      evaluator: singleAgentEvaluator(),
    });
    const run1 = await host1.admit(request(fixture, "cancel-cap-1"));
    await flushUntil(() => fake1.launches.length === 1, "cancelled run launch");
    await host1.cancel(run1.runId);
    let history = await historyOf(host1, run1.runId);
    expect(history.reservations.activeWorkers).toBe(1);
    expect(history.workerAttempts[0]).toMatchObject({ cleanup: "unresolved", checkoutHeld: true });
    await closeHost(host1);

    const fake2 = createFakeHcPort({
      statePath: stateDir,
      outcomes: ["running"],
      cleanupFailure: "remove",
    });
    const host2 = await openHost(fixture, {
      adapter: { hc: adapterFor(fake2, { enforceReadOnly: false }) },
      evaluator: singleAgentEvaluator(),
    });
    history = await historyOf(host2, run1.runId);
    expect(history.reservations.activeWorkers).toBe(1);
    const launchesBefore = fake2.launches.length;
    const blocked = await host2.admit(request(fixture, "cancel-cap-2-blocked"));
    const blockedState = await waitForTerminal(host2, blocked.runId);
    expect(blockedState.status).toBe("failed");
    expect(blockedState.failure?.code).toBe("home_worker_limit");
    expect(fake2.launches).toHaveLength(launchesBefore);

    fake2.cleanupFailure = "none";
    await host2.recover();
    history = await historyOf(host2, run1.runId);
    expect(history.reservations.activeWorkers).toBe(0);
    expect(history.workerAttempts[0]).toMatchObject({ cleanup: "done", checkoutHeld: false });
    const next = await host2.admit(request(fixture, "cancel-cap-3-ok"));
    await flushUntil(() => fake2.launches.length === launchesBefore + 1, "second run after confirmed removal");
    const launched = fake2.launches[fake2.launches.length - 1]!;
    fake2.releaseTerminal(launched.address, { text: frame({ tag: "ok" }) });
    const nextState = await waitForTerminal(host2, next.runId);
    expect(nextState.status).toBe("completed");
    await closeHost(host2);
  });

  it("orders mixed declared-reader/declared-writer siblings in both orders and never overtakes a blocked index", async () => {
    const runOrder = async (roles: readonly string[]): Promise<void> => {
      const fixture = makeFixture();
      writePolicy(fixture, {
        roles: {
          reader: { executor: "hc", target: "hc/claude" },
          unsafe: { executor: "paseo", target: "paseo/worker" },
        },
        workers: { trust: "trusted", write: "shared-checkout" },
      });
      const readerFake = createFakeHcPort({ outcomes: ["running"] });
      const unsafeFake = createFakeHcPort({ outcomes: ["running"] });
      const host = await openHost(fixture, {
        adapter: {
          hc: adapterFor(readerFake, { enforceReadOnly: true }),
          paseo: aliasedHcAdapter(unsafeFake, "paseo", false),
        },
        evaluator: parallelEvaluator({
          items: roles.map((_, index) => `i${String(index)}`),
          roles,
          writes: roles.map((role) => (role === "unsafe" ? "shared-checkout" : "read-only")),
          concurrency: roles.length,
        }),
        checkoutResolver: gitResolver,
      });
      const admitted = await host.admit(request(fixture, `mixed-${roles.join("-")}`));
      const total = (): number => readerFake.launches.length + unsafeFake.launches.length;
      await flushUntil(() => total() === 1, "first mixed sibling launch");
      if (roles[0] === "reader") {
        expect(readerFake.launches).toHaveLength(1);
        expect(unsafeFake.launches).toHaveLength(0);
      } else {
        expect(unsafeFake.launches).toHaveLength(1);
        expect(readerFake.launches).toHaveLength(0);
      }
      for (let round = 0; round < 20; round += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(total()).toBe(1);
      if (roles[0] === "reader") {
        readerFake.releaseTerminal(readerFake.launches[0]!.address, { text: frame({ tag: "0" }) });
      } else {
        unsafeFake.releaseTerminal(unsafeFake.launches[0]!.address, { text: frame({ tag: "0" }) });
      }
      await flushUntil(() => total() === 2, "second mixed sibling launch");
      if (roles.length === 3) {
        expect(unsafeFake.launches).toHaveLength(1);
        expect(readerFake.launches).toHaveLength(1);
        unsafeFake.releaseTerminal(unsafeFake.launches[0]!.address, { text: frame({ tag: "1" }) });
        await flushUntil(() => total() === 3, "third mixed sibling after blocked index");
        expect(readerFake.launches).toHaveLength(2);
        readerFake.releaseTerminal(readerFake.launches[1]!.address, { text: frame({ tag: "2" }) });
      } else if (roles[0] === "reader") {
        unsafeFake.releaseTerminal(unsafeFake.launches[0]!.address, { text: frame({ tag: "1" }) });
      } else {
        readerFake.releaseTerminal(readerFake.launches[0]!.address, { text: frame({ tag: "1" }) });
      }
      const state = await waitForTerminal(host, admitted.runId);
      expect(state.status).toBe("completed");
      await closeHost(host);
    };
    await runOrder(["reader", "unsafe"]);
    await runOrder(["unsafe", "reader"]);
    await runOrder(["reader", "unsafe", "reader"]);
  });

  it("fences a sibling at the launch boundary on a fatal child commit while the parent is paused before settlement", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({ outcomes: [], successText: frame({ tag: "ok" }) });
    const base = createHcWorkerAdapter({ port: fake, templates: templates() });
    let releaseSlow: (() => void) | undefined;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let releaseParent: (() => void) | undefined;
    const parentGate = new Promise<void>((resolve) => {
      releaseParent = resolve;
    });
    let slowEntered = false;
    let resolveSlowEntered: (() => void) | undefined;
    const slowEnteredPromise = new Promise<void>((resolve) => {
      resolveSlowEntered = resolve;
    });
    let hookEntered = false;
    const launchPrompts: unknown[] = [];
    const adapter: WorkerAttemptAdapter = {
      ...base,
      capabilities: { ...base.capabilities, enforcesReadOnly: true },
      ...(base.prepare === undefined
        ? {}
        : {
            async prepare(request: WorkerAttemptIdentity) {
              if (promptOf(request) === "Work 1") {
                slowEntered = true;
                resolveSlowEntered?.();
                await slowGate;
              }
              return base.prepare!(request);
            },
          }),
      async launch(request) {
        launchPrompts.push(promptOf(request));
        return await base.launch(request);
      },
      async result(request, handle) {
        if (promptOf(request) === "Work 0") {
          await slowEnteredPromise;
          return {
            status: "failed",
            failure: { code: "step_failed", message: "fatal branch" },
            confirmed: true,
            retryable: false,
          } as never;
        }
        return await base.result(request, handle);
      },
    };
    const host = await openHost(fixture, {
      adapter: { hc: adapter },
      evaluator: parallelEvaluator({ items: ["fatal", "slow"], concurrency: 2 }),
      hooks: {
        beforeSettlement: async () => {
          if (hookEntered) return;
          hookEntered = true;
          await parentGate;
        },
      },
    });
    const admitted = await host.admit(request(fixture, "fatal-fence"));
    await flushUntil(() => slowEntered, "slow sibling at launch boundary");
    await flushUntil(() => hookEntered, "parent settlement paused");
    releaseSlow?.();
    await flushUntil(() => launchPrompts.length === 1, "fatal branch launch only");
    for (let round = 0; round < 50; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(launchPrompts).toEqual(["Work 0"]);
    releaseParent?.();
    const state = await waitForTerminal(host, admitted.runId);
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("step_failed");
    expect(fake.launches).toHaveLength(1);
    await closeHost(host);
  });

  it("rejects malformed replay traces out of causal order before any dispatch", () => {
    const container: ReplayConsumedEntry = {
      key: "run::0",
      branchPath: "",
      ordinal: 0,
      kind: "parallel",
      args: { items: ["a"], concurrency: 1 } as never,
      schema: null,
    };
    const child: ReplayConsumedEntry = {
      key: "run:0.0:0",
      branchPath: "0.0",
      ordinal: 0,
      kind: "agent",
      args: { role: "worker", prompt: "Work a" } as never,
      schema: BRANCH_SCHEMA as never,
    };
    const outcome = (consumed: ReplayConsumedEntry[]): ReplayOutcome => ({
      kind: "blocked",
      commands: [],
      pendingKeys: [],
      consumed,
    });
    for (const malformed of [
      [child, container],
      [container, { ...child, ordinal: 1 }, { ...child, key: "run:0.0:1", ordinal: 0 }],
    ]) {
      try {
        validateReplayOutcome(outcome(malformed));
        throw new Error("expected nondeterministic_workflow");
      } catch (error) {
        expect(error).toBeInstanceOf(ArgosV2Error);
        expect((error as ArgosV2Error).code).toBe("nondeterministic_workflow");
      }
    }
    const independent: ReplayConsumedEntry[] = [
      container,
      child,
      {
        key: "run:0.1:0",
        branchPath: "0.1",
        ordinal: 0,
        kind: "agent",
        args: { role: "worker", prompt: "Work b" } as never,
        schema: BRANCH_SCHEMA as never,
      },
      { ...child, key: "run:0.0:1", ordinal: 1 },
    ];
    expect(() => validateReplayOutcome(outcome(independent))).not.toThrow();
  });

  it("retains exclusive writer checkout protection across restart until the original worker is released", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { workers: { trust: "trusted", write: "shared-checkout" } });
    const stateDir = join(fixture.base, "fake-lock-state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const fake1 = createFakeHcPort({ statePath: stateDir, outcomes: ["running"] });
    const host1 = await openHost(fixture, {
      adapter: { hc: adapterFor(fake1, { enforceReadOnly: false }) },
      evaluator: singleAgentEvaluator("Work", "shared-checkout"),
      checkoutResolver: gitResolver,
    });
    const first = await host1.admit(request(fixture, "lock-restart-1"));
    await flushUntil(() => fake1.launches.length === 1, "initial exclusive writer launch");
    const address = fake1.launches[0]!.address;
    await closeHost(host1);

    const fake2 = createFakeHcPort({ statePath: stateDir, outcomes: ["running"] });
    const host2 = await openHost(fixture, {
      adapter: { hc: adapterFor(fake2, { enforceReadOnly: false }) },
      evaluator: singleAgentEvaluator("Work", "shared-checkout"),
      checkoutResolver: gitResolver,
    });
    fake2.terminals();
    const before = fake2.launches.length;
    const second = await host2.admit(request(fixture, "lock-restart-2"));
    for (let round = 0; round < 80; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(fake2.launches).toHaveLength(before);
    fake2.releaseTerminal(address, { text: frame({ tag: "first" }) });
    const firstState = await waitForTerminal(host2, first.runId);
    expect(firstState.status).toBe("completed");
    await flushUntil(() => fake2.launches.length === before + 1, "second run after restart lock release");
    const launched = fake2.launches[fake2.launches.length - 1]!;
    fake2.releaseTerminal(launched.address, { text: frame({ tag: "second" }) });
    const secondState = await waitForTerminal(host2, second.runId);
    expect(secondState.status).toBe("completed");
    await closeHost(host2);
  });

  it("rebuilds home capacity transactionally during concurrent dispatch and fails closed when history cannot be read", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { limits: { maxWorkersPerHome: 2 } });
    const fake = createFakeHcPort({ outcomes: ["running"] });
    const host = await openHost(fixture, {
      adapter: { hc: adapterFor(fake, { enforceReadOnly: true }) },
      evaluator: singleAgentEvaluator(),
    });
    const first = await host.admit(request(fixture, "capacity-race-1"));
    await flushUntil(() => fake.launches.length === 1, "first capacity worker");
    const [, second] = await Promise.all([
      host.recover(),
      host.admit(request(fixture, "capacity-race-2")),
    ]);
    await flushUntil(() => fake.launches.length === 2, "two capacity workers");
    const third = await host.admit(request(fixture, "capacity-race-3"));
    const thirdState = await waitForTerminal(host, third.runId);
    expect(thirdState.status).toBe("failed");
    expect(thirdState.failure?.code).toBe("home_worker_limit");
    expect(fake.launches).toHaveLength(2);
    for (const record of fake.launches) {
      fake.releaseTerminal(record.address, { text: frame({ tag: "ok" }) });
    }
    expect((await waitForTerminal(host, first.runId)).status).toBe("completed");
    expect((await waitForTerminal(host, second.runId)).status).toBe("completed");
    await closeHost(host);

    const baseStorage = await openNodeSqliteStorage(join(fixture.home, "argos.sqlite"));
    const failingStorage = new Proxy(baseStorage, {
      get(target, property) {
        if (property === "findDocument") {
          return async (
            address: { readonly kind: string },
            at: unknown,
            context: unknown,
          ) => {
            if (address.kind === V2_HISTORY_DOC_KIND) {
              throw new Error("history snapshot failed");
            }
            return await (target.findDocument as (...args: unknown[]) => Promise<unknown>)(
              address,
              at,
              context,
            );
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    await expectReject(
      V2Host.open({
        home: fixture.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        artifactProvider: artifactProvider(),
        storage: failingStorage,
        adapters: { hc: adapterFor(fake, { enforceReadOnly: true }) },
        workflowEvaluator: singleAgentEvaluator(),
        workerPollMs: 1,
      }),
      "invalid_run_state",
    );
  });

  it("retries two simultaneous recoverable branch failures with fresh second attempt IDs under budget", async () => {
    const fixture = makeFixture();
    const fake = createFakeHcPort({
      outcomes: ["exit-nonzero", "exit-nonzero", "success", "success"],
      successText: frame({ tag: "retried" }),
    });
    const host = await openHost(fixture, {
      adapter: { hc: adapterFor(fake, { enforceReadOnly: true }) },
      evaluator: parallelEvaluator({ items: ["a", "b"], concurrency: 2 }),
    });
    const admitted = await host.admit(request(fixture, "batch-retry"));
    const state = await waitForTerminal(host, admitted.runId);
    expect(state.status).toBe("completed");
    expect(state.result?.value).toEqual({ rows: [{ tag: "retried" }, { tag: "retried" }] });
    expect(fake.launches).toHaveLength(4);
    const history = await historyOf(host, admitted.runId);
    const agents = history.entries.filter((entry) => entry.kind === "agent");
    expect(agents).toHaveLength(2);
    for (const entry of agents) {
      expect(entry.attempt).toBe(2);
      expect(entry.attempts).toBe(2);
      expect(entry.launchIds[0]).toBe(`${entry.key}#1`);
      expect(entry.launchIds[1]).toBe(`${entry.key}#2`);
      expect(entry.attemptFailures).toHaveLength(1);
    }
    expect(history.reservations).toEqual({
      operations: 3,
      workers: 2,
      attempts: 4,
      activeWorkers: 0,
    });
    await closeHost(host);
  });
});
