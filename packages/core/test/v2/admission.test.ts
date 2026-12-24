/**
 * Process-free unit tests for Phase 7 Argos v2 authorization and atomic admission.
 *
 * The isolated compiler boundary is represented by a deterministic in-process artifact provider;
 * real helper processes and the real compiler live in the separate E2E admission suite. Every
 * host still uses the real file-backed pi-durable SQLite storage inside isolated temporary v2
 * homes, so commit atomicity, rollback, reopen, receipts, index and SQLite side-file modes are
 * exercised without spawning any process.
 */

import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import type { ArtifactEnvelope } from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import {
  PINNED_COMPILER_VERSION,
  PINNED_SDK_VERSION,
} from "../../src/v2/evaluator/compiler.js";
import { V2_STORAGE_IDENTITY_FILE_NAME } from "../../src/v2/home.js";
import { canonicalJsonByteLength } from "../../src/v2/json.js";
import { V2_POLICY_LIMIT_CEILINGS, V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import {
  artifactDigestOf,
} from "../../src/v2/durable/artifacts.js";
import type {
  AdmissionAuthenticator,
  ArtifactProvider,
} from "../../src/v2/durable/admission.js";
import {
  V2Host,
  type V2Clock,
  type V2HostOptions,
} from "../../src/v2/durable/host.js";
import { validateEventSequence } from "../../src/v2/contracts.js";

const NOW = 1_700_000_000_000;
const SOURCE = "export default workflow({ input: 1 });";
const BOM_SOURCE = `\uFEFF${SOURCE}`;
const SCHEMA_GOAL = {
  kind: "object",
  shape: { goal: { kind: "string" } },
} as const;
const SCHEMA_GOAL_ARRAY = {
  kind: "object",
  shape: {
    items: { kind: "array", item: { kind: "string" }, max: 2 },
  },
} as const;
const VERSIONS = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: "v26.12.1",
} as const;

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

function makeTempDir(prefix = "argos-v2-admission-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePrivateDir(prefix = "argos-v2-admission-"): string {
  const dir = makeTempDir(prefix);
  chmodSync(dir, 0o700);
  return dir;
}

function makeProjectDir(): string {
  const dir = makeTempDir("argos-v2-admission-project-");
  chmodSync(dir, 0o700);
  return dir;
}

function makeArtifact(source: string, schema: unknown = SCHEMA_GOAL): ArtifactEnvelope {
  const compiled = `"use strict";exports.default=${JSON.stringify({ sourceLength: source.length })};`;
  return createArtifactEnvelope({ source, compiled, inputSchema: schema, versions: VERSIONS });
}

function providerWithCalls(
  calls: string[] = [],
  schema: () => unknown = () => SCHEMA_GOAL,
): ArtifactProvider {
  return async (source: string) => {
    calls.push(source);
    return makeArtifact(source, schema());
  };
}

interface Fixture {
  readonly base: string;
  readonly homeDir: string;
  readonly projectsRoot: string;
  readonly projectA: string;
  readonly projectB: string;
  readonly outside: string;
}

function makeFixture(): Fixture {
  const base = makeTempDir("argos-v2-admission-fixture-");
  const homeDir = join(base, "v2home");
  mkdirSync(homeDir, { mode: 0o700 });
  chmodSync(homeDir, 0o700);
  const projectsRoot = join(base, "projects");
  const projectA = join(projectsRoot, "project-a");
  const projectB = join(projectsRoot, "project-b");
  mkdirSync(projectA, { recursive: true, mode: 0o700 });
  mkdirSync(projectB, { recursive: true, mode: 0o700 });
  chmodSync(projectsRoot, 0o700);
  const outside = makeProjectDir();
  const fx: Fixture = { base, homeDir, projectsRoot, projectA, projectB, outside };
  writeFixturePolicy(fx);
  return fx;
}

interface FixturePolicyOverrides {
  readonly roots?: readonly string[];
  readonly roles?: Record<string, { readonly executor: string; readonly target: string }>;
  readonly workers?: { readonly trust: string; readonly write: string };
  readonly approvals?: { readonly mode: string };
  readonly limits?: Record<string, unknown>;
}

const DEFAULT_ROLES = {
  planner: { executor: "hc", target: "hc/claude-opus-high" },
  reviewer: { executor: "hc", target: "hc/reviewer" },
};

function writeFixturePolicy(fx: Fixture, overrides: FixturePolicyOverrides = {}): string {
  const limitsObject: Record<string, unknown> = { ...V2_PROPOSED_LIMITS };
  for (const key of Object.keys(overrides.limits ?? {})) {
    limitsObject[key] = overrides.limits?.[key];
  }
  const policy = {
    version: 1,
    allowedProjectRoots: [...(overrides.roots ?? [fx.projectsRoot])],
    roles: overrides.roles ?? DEFAULT_ROLES,
    workers: overrides.workers ?? { trust: "trusted", write: "read-only" },
    approvals: overrides.approvals ?? { mode: "voluntary" },
    limits: limitsObject,
  };
  const path = join(fx.homeDir, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

async function openHost(
  fx: Fixture,
  options: {
    readonly clock?: V2Clock;
    readonly authenticate?: AdmissionAuthenticator;
    readonly artifactProvider?: ArtifactProvider;
    readonly home?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<V2Host> {
  const host = await V2Host.open({
    home: options.home ?? fx.homeDir,
    ...(options.env === undefined ? {} : { env: options.env }),
    clock: options.clock ?? { now: () => NOW },
    authenticate: options.authenticate ?? (() => undefined),
    artifactProvider: options.artifactProvider ?? providerWithCalls(),
  });
  openHosts.add(host);
  return host;
}

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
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

function request(
  requestId: string,
  overrides: {
    readonly source?: string;
    readonly cwd?: string;
    readonly input?: unknown;
    readonly options?: unknown;
  } = {},
) {
  return {
    requestId,
    source: overrides.source ?? SOURCE,
    cwd: overrides.cwd ?? "",
    input: overrides.input ?? { goal: "login-flow" },
    ...(overrides.options === undefined ? {} : { options: overrides.options }),
  };
}

interface RequestOverrides {
  readonly source?: string;
  readonly cwd?: string;
  readonly input?: unknown;
  readonly options?: unknown;
}

function requestFor(fx: Fixture, requestId: string, overrides: RequestOverrides = {}) {
  return request(requestId, { cwd: fx.projectA, ...overrides });
}

afterEach(async () => {
  for (const host of [...openHosts]) {
    openHosts.delete(host);
    try {
      await host.close();
    } catch {
      // A failed Session may already be closed.
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Argos v2 atomic admission", () => {
  it("admits one frozen root atomically, returns only {runId,status}, and replays one run after reopen", async () => {
    const fx = makeFixture();
    const calls: string[] = [];
    const host = await openHost(fx, { artifactProvider: providerWithCalls(calls) });
    const before = await host.inspectCounts();
    expect(before.tasks.total).toBe(0);
    expect(before.documents).toEqual({ runs: 0, artifacts: 0, receipts: 0, events: 0, indexes: 0 });

    const baseReq = requestFor(fx, "req-1");
    const admitted = await host.admit(baseReq);
    expect(Object.keys(admitted).sort()).toEqual(["runId", "status"]);
    expect(admitted.status).toBe("queued");
    expect(admitted.runId.length).toBeGreaterThan(0);
    expect(calls).toEqual([SOURCE]);

    const counts = await host.inspectCounts();
    expect(counts.tasks.total).toBe(1);
    expect(counts.tasks.live).toBe(1);
    expect(counts.tasks.root).toBe(1);
    expect(counts.tasks.byKind).toEqual([
      { kind: "argos.v2.root", total: 1, live: 1 },
    ]);
    expect(counts.documents).toEqual({
      runs: 1,
      artifacts: 1,
      receipts: 1,
      events: 1,
      indexes: 1,
    });
    expect(counts.indexRunIds).toEqual([admitted.runId]);

    const run = await host.getRun(admitted.runId);
    expect(run).toBeDefined();
    if (run === undefined) return;
    expect(run.runId).toBe(admitted.runId);
    expect(run.status).toBe("queued");
    expect(run.cursor).toBe(1);
    expect(run.createdAt).toBe(NOW);
    expect(run.updatedAt).toBe(NOW);
    expect(run.requestId).toBe("req-1");
    expect(run.requestDigest).toHaveLength(64);
    expect(run.homeIdentity).toBe(host.home.identity);
    expect(run.projectRoot).toBe(realpathSync(fx.projectA));
    expect(run.projectMatchedRoot).toBe(realpathSync(fx.projectsRoot));
    expect(run.input).toEqual({ goal: "login-flow" });
    expect(run.submittedOptions).toEqual({ limits: {}, requireCostCap: false });
    expect(run.policy.version).toBe(1);
    expect(run.policy.roles).toEqual(DEFAULT_ROLES);
    expect(run.policy.limits).toEqual(V2_PROPOSED_LIMITS);
    expect(run.versions).toEqual(VERSIONS);
    expect(run.rootTaskId).not.toBe("");

    const artifact = await host.getArtifact(run.artifactDigest);
    expect(artifact).toBeDefined();
    if (artifact === undefined) return;
    expect(artifact.source.content).toBe(SOURCE);
    expect(artifact.source.bytes).toBe(Buffer.byteLength(SOURCE, "utf8"));
    expect(artifact.compiled.bytes).toBeGreaterThan(0);
    expect(artifact.inputSchema).toEqual(SCHEMA_GOAL);
    expect(artifact.versions).toEqual(VERSIONS);
    expect(artifactDigestOf(artifact)).toBe(run.artifactDigest);

    const events = await host.getEvents(admitted.runId);
    expect(validateEventSequence(events)).toHaveLength(1);
    expect(events[0]).toMatchObject({
      runId: admitted.runId,
      cursor: 1,
      at: NOW,
      event: { kind: "run_admitted" },
    });
    const eventText = JSON.stringify(events);
    expect(eventText).not.toContain(SOURCE);
    expect(eventText).not.toContain("login-flow");

    const receipt = await host.getReceipt("req-1");
    expect(receipt).toBeDefined();
    expect(receipt).toMatchObject({
      requestId: "req-1",
      homeIdentity: host.home.identity,
      requestDigest: run.requestDigest,
      runId: admitted.runId,
      rootTaskId: run.rootTaskId,
      artifactDigest: run.artifactDigest,
      createdAt: NOW,
    });
    expect(JSON.stringify(receipt)).not.toContain(SOURCE);
    expect(JSON.stringify(receipt)).not.toContain("login-flow");

    const task = await host.getTaskRecord(run.rootTaskId);
    expect(task).toBeDefined();
    if (task === undefined) return;
    expect(task.kind).toBe("argos.v2.root");
    expect(task.state.status).toBe("pending");
    if ("checkpoint" in task.state) {
      expect(task.state.checkpoint).toEqual({ phase: "hold", admittedAt: NOW });
    }
    expect(task.input).toMatchObject({
      runId: admitted.runId,
      requestId: "req-1",
      artifactDigest: run.artifactDigest,
      requestDigest: run.requestDigest,
      createdAt: NOW,
    });
    if ("outcome" in task.state) expect(task.state.outcome).toBeUndefined();

    // Sequential duplicate returns the original run without recompiling or adding documents.
    const repeat = await host.admit(baseReq);
    expect(repeat).toEqual(admitted);
    expect(calls).toEqual([SOURCE]);
    expect(await host.inspectCounts()).toEqual(counts);

    // A different request id with identical source/input/project reuses the artifact document.
    const second = await host.admit(requestFor(fx, "req-2"));
    expect(second.runId).not.toBe(admitted.runId);
    expect(calls).toEqual([SOURCE, SOURCE]);
    const afterSecond = await host.inspectCounts();
    expect(afterSecond.tasks.total).toBe(2);
    expect(afterSecond.documents).toEqual({
      runs: 2,
      artifacts: 1,
      receipts: 2,
      events: 2,
      indexes: 1,
    });
    expect(afterSecond.indexRunIds).toEqual([admitted.runId, second.runId]);

    // Exact BOM bytes are preserved in the artifact and source digest.
    const bom = await host.admit(requestFor(fx, "req-bom", { source: BOM_SOURCE }));
    expect(calls).toEqual([SOURCE, SOURCE, BOM_SOURCE]);
    const bomRun = await host.getRun(bom.runId);
    expect(bomRun?.artifactDigest).not.toBe(run.artifactDigest);
    const bomArtifact = await host.getArtifact(bomRun?.artifactDigest ?? "");
    expect(bomArtifact?.source.content).toBe(BOM_SOURCE);
    expect(bomArtifact?.source.bytes).toBe(Buffer.byteLength(BOM_SOURCE, "utf8"));
    expect(bomArtifact?.source.sha256).not.toBe(artifact.source.sha256);
    const afterBom = await host.inspectCounts();
    expect(afterBom.tasks.total).toBe(3);
    expect(afterBom.documents.artifacts).toBe(2);
    expect(afterBom.documents.runs).toBe(3);

    // Close refuses further work; reopen keeps one run and replays the same request id.
    await closeHost(host);
    await expectReject(host.admit(baseReq), "lock_unavailable");
    const callsAfterReopen: string[] = [];
    const reopened = await openHost(fx, {
      clock: { now: () => NOW + 100_000 },
      artifactProvider: providerWithCalls(callsAfterReopen),
    });
    const replayed = await reopened.admit(baseReq);
    expect(replayed).toEqual(admitted);
    expect(callsAfterReopen).toEqual([]);
    const afterReopen = await reopened.inspectCounts();
    expect(afterReopen.tasks.total).toBe(3);
    expect(afterReopen.documents).toEqual({
      runs: 3,
      artifacts: 2,
      receipts: 3,
      events: 3,
      indexes: 1,
    });
    expect(afterReopen.indexRunIds).toEqual([
      admitted.runId,
      second.runId,
      bom.runId,
    ]);
    expect((await reopened.getRun(admitted.runId))?.requestDigest).toBe(run.requestDigest);
    expect((await reopened.getEvents(admitted.runId)).length).toBe(1);
    expect((await reopened.getReceipt("req-1"))?.runId).toBe(admitted.runId);
  });

  it("serializes concurrent duplicate requests to one run and rejects source/input/project/options changes", async () => {
    const fx = makeFixture();
    let calls = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const provider: ArtifactProvider = async (source: string) => {
      calls += 1;
      if (calls === 2) releaseGate();
      await gate;
      return makeArtifact(source);
    };
    const host = await openHost(fx, { artifactProvider: provider });
    const req = requestFor(fx, "req-dup");
    const left = host.admit(req);
    const right = host.admit(req);
    const [first, second] = await Promise.all([left, right]);
    expect(first.runId).toBe(second.runId);
    expect(first.status).toBe("queued");
    expect(second.status).toBe("queued");
    expect(calls).toBe(2);
    const admittedCounts = await host.inspectCounts();
    expect(admittedCounts.tasks.total).toBe(1);
    expect(admittedCounts.documents).toEqual({
      runs: 1,
      artifacts: 1,
      receipts: 1,
      events: 1,
      indexes: 1,
    });

    const conflicts = [
      requestFor(fx, "req-dup", { source: `${SOURCE} /* edited */` }),
      requestFor(fx, "req-dup", { input: { goal: "different" } }),
      requestFor(fx, "req-dup", { cwd: fx.projectB }),
      requestFor(fx, "req-dup", { source: BOM_SOURCE }),
      requestFor(fx, "req-dup", { options: { limits: { maxOperations: 50 } } }),
    ];
    for (const conflict of conflicts) {
      await expectReject(host.admit(conflict), "request_conflict");
    }
    // Conflicts are decided from the home-scoped receipt digest, never recompiled.
    expect(calls).toBe(2);
    expect(await host.inspectCounts()).toEqual(admittedCounts);

    // Canonical submitted options: key order does not change the digest.
    const optionRequest = { limits: { maxOperations: 50, maxFanout: 4 }, requireCostCap: false };
    const optionReq = requestFor(fx, "req-options", { options: optionRequest });
    const optionRun = await host.admit(optionReq);
    expect(calls).toBe(3);
    const reordered = await host.admit(
      requestFor(fx, "req-options", {
        options: { requireCostCap: false, limits: { maxFanout: 4, maxOperations: 50 } },
      }),
    );
    expect(reordered).toEqual(optionRun);
    expect(calls).toBe(3);
    const optionStored = await host.getRun(optionRun.runId);
    expect(optionStored?.submittedOptions).toEqual({
      limits: { maxOperations: 50, maxFanout: 4 },
      requireCostCap: false,
    });
    expect(optionStored?.policy.limits["maxOperations"]).toBe(50);
    expect(optionStored?.policy.limits["maxFanout"]).toBe(4);
    expect((await host.inspectCounts()).documents.artifacts).toBe(1);
  });

  it("serializes concurrent conflicting admissions to one run with no orphan artifact", async () => {
    const fx = makeFixture();
    let calls = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const provider: ArtifactProvider = async (source: string) => {
      calls += 1;
      if (calls === 2) releaseGate();
      await gate;
      return makeArtifact(source);
    };
    const host = await openHost(fx, { artifactProvider: provider });
    const left = requestFor(fx, "req-race", { source: `${SOURCE} /* A */` });
    const right = requestFor(fx, "req-race", { source: `${SOURCE} /* B */` });
    const settled = await Promise.allSettled([host.admit(left), host.admit(right)]);
    const fulfilled = settled.filter((entry) => entry.status === "fulfilled");
    const rejected = settled.filter((entry) => entry.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rejection = rejected[0];
    if (rejection?.status === "rejected") {
      expect(rejection.reason).toBeInstanceOf(ArgosV2Error);
      expect((rejection.reason as ArgosV2Error).code).toBe("request_conflict");
    }
    expect(calls).toBe(2);
    const counts = await host.inspectCounts();
    expect(counts.tasks.total).toBe(1);
    expect(counts.documents).toEqual({
      runs: 1,
      artifacts: 1,
      receipts: 1,
      events: 1,
      indexes: 1,
    });
    if (fulfilled[0]?.status === "fulfilled") {
      const run = await host.getRun(fulfilled[0].value.runId);
      expect(run?.artifactDigest).toBeDefined();
      expect(await host.getArtifact(run?.artifactDigest ?? "")).toBeDefined();
    }
  });

  it("returns prior receipts only after authentication and retains them for the run lifetime", async () => {
    const fx = makeFixture();
    let allow = true;
    let authCalls = 0;
    const calls: string[] = [];
    const authenticate: AdmissionAuthenticator = () => {
      authCalls += 1;
      if (!allow) throw new ArgosV2Error("unauthorized", "blocked by test auth");
    };
    const host = await openHost(fx, { authenticate, artifactProvider: providerWithCalls(calls) });
    const req = requestFor(fx, "req-auth");
    allow = false;
    await expectReject(host.admit(req), "unauthorized");
    expect(calls).toEqual([]);
    expect((await host.inspectCounts()).tasks.total).toBe(0);
    expect(authCalls).toBeGreaterThan(0);

    allow = true;
    const admitted = await host.admit(req);
    expect(admitted.status).toBe("queued");
    expect(calls).toEqual([SOURCE]);
    const afterAdmit = await host.inspectCounts();
    expect(afterAdmit.tasks.total).toBe(1);

    const authCallsBeforeReplay = authCalls;
    allow = false;
    await expectReject(host.admit(req), "unauthorized");
    expect(calls).toEqual([SOURCE]);
    expect(authCalls).toBeGreaterThan(authCallsBeforeReplay);
    expect(await host.inspectCounts()).toEqual(afterAdmit);

    allow = true;
    expect(await host.admit(req)).toEqual(admitted);
    expect(calls).toEqual([SOURCE]);
    expect(authCalls).toBeGreaterThan(authCallsBeforeReplay + 1);
    expect(await host.inspectCounts()).toEqual(afterAdmit);

    // A later clock/reopen does not expire the receipt (retained for the run lifetime).
    await closeHost(host);
    const reopened = await openHost(fx, {
      clock: { now: () => NOW + 10 * 86_400_000 },
      authenticate: () => undefined,
      artifactProvider: providerWithCalls([]),
    });
    expect(await reopened.admit(req)).toEqual(admitted);
    expect((await reopened.inspectCounts()).tasks.total).toBe(1);

    // Authentication fails closed even before a missing policy could be read.
    const noPolicyFx = makeFixture();
    rmSync(join(noPolicyFx.homeDir, "policy.json"), { force: true });
    const noPolicyHost = await openHost(noPolicyFx, {
      authenticate: () => {
        throw new ArgosV2Error("unauthorized", "blocked");
      },
    });
    await expectReject(noPolicyHost.admit(requestFor(noPolicyFx, "req-no-policy")), "unauthorized");
    expect((await noPolicyHost.inspectCounts()).tasks.total).toBe(0);
  });

  it("rechecks current restrictions before dispatch and refuses missing grants, approvals and symlink escapes", async () => {
    const fx = makeFixture();
    const calls: string[] = [];
    const host = await openHost(fx, { artifactProvider: providerWithCalls(calls) });
    const admitted = await host.admit(
      requestFor(fx, "req-policy", { options: { limits: { maxOperations: 40 } } }),
    );
    const countsAfterAdmit = await host.inspectCounts();
    expect(countsAfterAdmit.tasks.total).toBe(1);

    const allowed = await host.recheckDispatch(admitted.runId, "planner");
    expect(allowed.grant).toEqual({ executor: "hc", target: "hc/claude-opus-high" });
    expect(allowed.projectRoot).toBe(realpathSync(fx.projectA));
    expect(allowed.limits.maxOperations).toBe(40);
    expect(allowed.workerWriteMode).toBe("read-only");

    await expectReject(host.recheckDispatch(admitted.runId, "missing-role"), "policy_denied");
    // A later grant cannot broaden an already-frozen run.
    writeFixturePolicy(fx, {
      roles: {
        ...DEFAULT_ROLES,
        "missing-role": { executor: "hc", target: "hc/claude" },
      },
    });
    await expectReject(host.recheckDispatch(admitted.runId, "missing-role"), "policy_denied");
    expect((await host.recheckDispatch(admitted.runId, "planner")).grant.executor).toBe("hc");

    // Removing or changing a frozen role denies further dispatch.
    writeFixturePolicy(fx, {
      roles: { planner: DEFAULT_ROLES.planner },
    });
    await expectReject(host.recheckDispatch(admitted.runId, "reviewer"), "policy_denied");
    writeFixturePolicy(fx, {
      roles: {
        planner: DEFAULT_ROLES.planner,
        reviewer: { executor: "hc", target: "hc/reviewer-other" },
      },
    });
    await expectReject(host.recheckDispatch(admitted.runId, "reviewer"), "policy_denied");
    writeFixturePolicy(fx);
    expect((await host.recheckDispatch(admitted.runId, "reviewer")).grant).toEqual(
      DEFAULT_ROLES.reviewer,
    );

    // Current limits can only tighten the frozen effective limits, never broaden them.
    writeFixturePolicy(fx, { limits: { maxOperations: 80 } });
    expect((await host.recheckDispatch(admitted.runId, "planner")).limits.maxOperations).toBe(40);
    writeFixturePolicy(fx, { limits: { maxOperations: 20 } });
    expect((await host.recheckDispatch(admitted.runId, "planner")).limits.maxOperations).toBe(20);
    writeFixturePolicy(fx);
    expect((await host.recheckDispatch(admitted.runId, "planner")).limits.maxOperations).toBe(40);

    // Revoking the project root denies dispatch.
    writeFixturePolicy(fx, { roots: [fx.projectB] });
    await expectReject(host.recheckDispatch(admitted.runId, "planner"), "project_not_allowed");
    // Invalid configuration fails closed instead of using the stale snapshot.
    writeFileSync(join(fx.homeDir, "policy.json"), "{ invalid", { mode: 0o600 });
    chmodSync(join(fx.homeDir, "policy.json"), 0o600);
    await expectReject(host.recheckDispatch(admitted.runId, "planner"), "policy_invalid");
    writeFixturePolicy(fx);
    expect((await host.recheckDispatch(admitted.runId, "planner")).grant.executor).toBe("hc");
    expect((await host.getRun(admitted.runId))?.policy.limits["maxOperations"]).toBe(40);

    // Mandatory approval policy is refused before any new compile/task.
    writeFixturePolicy(fx, { approvals: { mode: "mandatory" } });
    const callsBeforeMandatory = calls.length;
    await expectReject(host.admit(requestFor(fx, "req-mandatory")), "mandatory_approval_unsupported");
    expect(calls.length).toBe(callsBeforeMandatory);
    writeFixturePolicy(fx);

    // A symlink inside an allowed root that escapes outside is not authorized.
    const escapeLink = join(fx.projectA, "escape");
    symlinkSync(fx.outside, escapeLink);
    await expectReject(host.admit(requestFor(fx, "req-escape", { cwd: escapeLink })), "project_not_allowed");
    const outside = makeProjectDir();
    await expectReject(
      host.admit(requestFor(fx, "req-outside", { cwd: outside })),
      "project_not_allowed",
    );
    await expectReject(
      host.admit({ ...requestFor(fx, "req-relative"), cwd: "relative/path" }),
      "invalid_request",
    );

    // A missing policy denies everything.
    rmSync(join(fx.homeDir, "policy.json"));
    await expectReject(host.admit(requestFor(fx, "req-no-policy")), "policy_missing");
    writeFixturePolicy(fx);

    expect(await host.inspectCounts()).toEqual(countsAfterAdmit);
  });

  it("validates input against the frozen schema and rejects options, cost cap and byte exhaustion without durable trace", async () => {
    const fx = makeFixture();
    let currentSchema: unknown = SCHEMA_GOAL;
    const calls: string[] = [];
    const host = await openHost(fx, {
      artifactProvider: providerWithCalls(calls, () => currentSchema),
    });

    // Invalid input shapes and values (schema validation happens after the artifact is produced).
    for (const [name, input] of [
      ["missing", {}],
      ["type", { goal: 7 }],
      ["extra", { goal: "ok", extra: true }],
      ["undefined", { goal: undefined }],
    ] as const) {
      await expectReject(
        host.admit(requestFor(fx, `req-input-${name}`, { input })),
        "invalid_request",
      );
    }
    currentSchema = SCHEMA_GOAL_ARRAY;
    await expectReject(
      host.admit(requestFor(fx, "req-input-array-over", { input: { items: ["a", "b", "c"] } })),
      "invalid_request",
    );
    expect((await host.inspectCounts()).tasks.total).toBe(0);
    expect((await host.inspectCounts()).documents).toEqual({
      runs: 0,
      artifacts: 0,
      receipts: 0,
      events: 0,
      indexes: 0,
    });

    // Admission options are strict; a required unsupported cost cap fails closed.
    const callsBeforeOptions = calls.length;
    await expectReject(
      host.admit(
        requestFor(fx, "req-opt-authority", {
          options: { roles: { attacker: { executor: "hc", target: "hc/claude" } } },
        }),
      ),
      "invalid_request",
    );
    await expectReject(
      host.admit(requestFor(fx, "req-opt-cost", { options: { requireCostCap: true } })),
      "resource_limit_unavailable",
    );
    await expectReject(
      host.admit(requestFor(fx, "req-opt-cost-type", { options: { requireCostCap: "yes" } })),
      "invalid_request",
    );
    await expectReject(
      host.admit(
        requestFor(fx, "req-opt-broaden", { options: { limits: { maxOperations: 101 } } }),
      ),
      "limit_broadening",
    );
    await expectReject(
      host.admit(
        requestFor(fx, "req-opt-unknown", { options: { limits: { maxOps: 1 } } }),
      ),
      "policy_invalid",
    );
    const sentinelKey = `secret-sentinel-${"k".repeat(512)}`;
    const sentinelError = await expectReject(
      host.admit(
        requestFor(fx, "req-opt-unknown-sentinel", {
          options: { limits: { [sentinelKey]: 1 } },
        }),
      ),
      "policy_invalid",
    );
    expect(sentinelError.message).not.toContain("secret-sentinel");
    expect(sentinelError.message.length).toBeLessThanOrEqual(200);
    await expectReject(
      host.admit(requestFor(fx, "req-opt-type", { options: "not-an-object" })),
      "invalid_request",
    );
    expect(calls.length).toBe(callsBeforeOptions);

    // A valid boundary array input (max=2) succeeds and advances counts by one.
    currentSchema = SCHEMA_GOAL_ARRAY;
    const arrayAdmitted = await host.admit(
      requestFor(fx, "req-input-array-ok", { input: { items: ["a", "b"] } }),
    );
    expect(arrayAdmitted.status).toBe("queued");
    expect((await host.inspectCounts()).tasks.total).toBe(1);
    currentSchema = SCHEMA_GOAL;

    // Source byte cap: one under refuses before compile; exact boundary succeeds.
    writeFixturePolicy(fx, { limits: { maxSourceBytes: Buffer.byteLength(SOURCE, "utf8") - 1 } });
    const callsBeforeSource = calls.length;
    await expectReject(
      host.admit(requestFor(fx, "req-source-too-big")),
      "source_too_large",
    );
    expect(calls.length).toBe(callsBeforeSource);
    writeFixturePolicy(fx, { limits: { maxSourceBytes: Buffer.byteLength(SOURCE, "utf8") } });
    await host.admit(requestFor(fx, "req-source-exact"));
    expect((await host.inspectCounts()).tasks.total).toBe(2);

    // Input JSON byte cap: one under refuses before compile; exact boundary succeeds.
    const goalInput = { goal: "hello" };
    const inputBytes = canonicalJsonByteLength(goalInput);
    writeFixturePolicy(fx, { limits: { maxJsonValueBytes: inputBytes - 1 } });
    const callsBeforeInput = calls.length;
    await expectReject(
      host.admit(requestFor(fx, "req-input-too-big", { input: goalInput })),
      "json_too_large",
    );
    expect(calls.length).toBe(callsBeforeInput);
    writeFixturePolicy(fx, { limits: { maxJsonValueBytes: inputBytes } });
    await host.admit(requestFor(fx, "req-input-exact", { input: goalInput }));
    expect((await host.inspectCounts()).tasks.total).toBe(3);
    expect((await host.inspectCounts()).documents.artifacts).toBe(2);

    // Compiled artifact cap and schema cap refuse after compile but before any durable write.
    const compiledBytes = makeArtifact(SOURCE).compiled.bytes;
    writeFixturePolicy(fx, { limits: { maxFrameBytes: compiledBytes - 1 } });
    await expectReject(host.admit(requestFor(fx, "req-artifact-too-big")), "artifact_too_large");
    expect((await host.inspectCounts()).tasks.total).toBe(3);
    expect((await host.inspectCounts()).documents.artifacts).toBe(2);

    const schemaBytes = canonicalJsonByteLength(SCHEMA_GOAL);
    writeFixturePolicy(fx, { limits: { schemaBytes: schemaBytes - 1 } });
    await expectReject(host.admit(requestFor(fx, "req-schema-too-big")), "schema_limit");
    expect((await host.inspectCounts()).tasks.total).toBe(3);

    // Event queue must leave room for the terminal failure reserve.
    writeFixturePolicy(fx, { limits: { queuedEvents: 1 } });
    await expectReject(host.admit(requestFor(fx, "req-event-queue")), "event_queue_limit");
    expect((await host.inspectCounts()).tasks.total).toBe(3);

    // Event byte cap on the initial event.
    writeFixturePolicy(fx, { limits: { eventBytes: 1 } });
    await expectReject(host.admit(requestFor(fx, "req-event-bytes")), "event_too_large");
    expect((await host.inspectCounts()).tasks.total).toBe(3);

    writeFixturePolicy(fx);
    expect(await host.inspectCounts()).toMatchObject({
      tasks: { total: 3, live: 3, root: 3 },
      documents: { runs: 3, artifacts: 2, receipts: 3, events: 3, indexes: 1 },
    });
  });

  it("rolls back the entire admission commit when storage rejects the task write", async () => {
    const fx = makeFixture();
    const calls: string[] = [];
    const host = await openHost(fx, { artifactProvider: providerWithCalls(calls) });
    const dbPath = join(fx.homeDir, "argos.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(
        "CREATE TRIGGER argos_v2_test_fail_task BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'argos v2 rollback test'); END;",
      );
    } finally {
      db.close();
    }

    await expect(host.admit(requestFor(fx, "req-rollback"))).rejects.toMatchObject({
      code: "internal_error",
    });
    expect(calls).toEqual([SOURCE]);
    openHosts.delete(host);
    try {
      await host.close();
    } catch {
      // A failed Session may already be closed.
    }

    const cleanupDb = new DatabaseSync(dbPath);
    try {
      cleanupDb.exec("DROP TRIGGER IF EXISTS argos_v2_test_fail_task;");
    } finally {
      cleanupDb.close();
    }
    const reopened = await openHost(fx, { artifactProvider: providerWithCalls([]) });
    const counts = await reopened.inspectCounts();
    expect(counts.tasks.total).toBe(0);
    expect(counts.documents).toEqual({
      runs: 0,
      artifacts: 0,
      receipts: 0,
      events: 0,
      indexes: 0,
    });
    expect(counts.indexRunIds).toEqual([]);
    expect(await reopened.getReceipt("req-rollback")).toBeUndefined();
    expect(await reopened.getArtifact(artifactDigestOf(makeArtifact(SOURCE)))).toBeUndefined();
    expect(await reopened.listRunIds()).toEqual([]);
  });

  it("rejects symlinked SQLite paths and keeps the default v1 parent directory untouched", async () => {
    const symlinkFixture = makeFixture();
    const dbPath = join(symlinkFixture.homeDir, "argos.sqlite");
    const outside = join(symlinkFixture.base, "outside-target");
    writeFileSync(outside, "outside bytes\n", { mode: 0o600 });
    symlinkSync(outside, dbPath);
    await expect(openHost(symlinkFixture)).rejects.toMatchObject({ code: "home_invalid" });
    expect(readFileSync(outside, "utf8")).toBe("outside bytes\n");

    const base = makeTempDir();
    const userHome = join(base, "userhome");
    const v1Dir = join(userHome, ".argos");
    const v2Dir = join(v1Dir, "v2");
    mkdirSync(v2Dir, { recursive: true, mode: 0o700 });
    chmodSync(userHome, 0o700);
    chmodSync(v1Dir, 0o755);
    chmodSync(v2Dir, 0o700);
    const v1Token = join(v1Dir, "token");
    const v1Db = join(v1Dir, "argos.sqlite");
    const v1Pid = join(v1Dir, "serve.pid");
    writeFileSync(v1Token, "v1 token\n", { mode: 0o600 });
    writeFileSync(v1Db, "v1 database sentinel\n", { mode: 0o640 });
    writeFileSync(v1Pid, "4242\n", { mode: 0o644 });
    chmodSync(v1Db, 0o640);
    chmodSync(v1Pid, 0o644);

    const projectsRoot = join(base, "projects");
    const project = join(projectsRoot, "p");
    mkdirSync(project, { recursive: true, mode: 0o700 });
    chmodSync(projectsRoot, 0o700);
    const policyPath = join(v2Dir, "policy.json");
    const policy = {
      version: 1,
      allowedProjectRoots: [projectsRoot],
      roles: DEFAULT_ROLES,
      workers: { trust: "trusted", write: "read-only" },
      approvals: { mode: "voluntary" },
      limits: { ...V2_PROPOSED_LIMITS },
    };
    writeFileSync(policyPath, `${JSON.stringify(policy)}\n`, { mode: 0o600 });
    chmodSync(policyPath, 0o600);

    const env: NodeJS.ProcessEnv = { HOME: userHome };
    const calls: string[] = [];
    const defaultHost = await V2Host.open({
      env,
      clock: { now: () => NOW },
      authenticate: () => undefined,
      artifactProvider: providerWithCalls(calls),
    });
    openHosts.add(defaultHost);
    expect(defaultHost.home.path).toBe(v2Dir);
    expect(statSync(v1Dir).mode & 0o777).toBe(0o755);
    expect(readFileSync(v1Token, "utf8")).toBe("v1 token\n");
    expect(readFileSync(v1Db, "utf8")).toBe("v1 database sentinel\n");
    expect(readFileSync(v1Pid, "utf8")).toBe("4242\n");
    expect(statSync(v1Db).mode & 0o777).toBe(0o640);
    expect(statSync(v1Pid).mode & 0o777).toBe(0o644);

    const admitted = await defaultHost.admit({
      requestId: "req-default-home",
      source: SOURCE,
      cwd: project,
      input: { goal: "login-flow" },
    });
    expect(admitted.status).toBe("queued");
    const defaultDb = join(v2Dir, "argos.sqlite");
    expect(statSync(v2Dir).mode & 0o777).toBe(0o700);
    expect(statSync(defaultDb).mode & 0o777).toBe(0o600);
    for (const side of [`${defaultDb}-wal`, `${defaultDb}-shm`]) {
      if (existsSync(side)) expect(statSync(side).mode & 0o777).toBe(0o600);
    }
    expect(statSync(v1Dir).mode & 0o777).toBe(0o755);
    expect(readFileSync(v1Token, "utf8")).toBe("v1 token\n");
    expect(readFileSync(v1Db, "utf8")).toBe("v1 database sentinel\n");
    expect(readFileSync(v1Pid, "utf8")).toBe("4242\n");
    expect(statSync(v1Db).mode & 0o777).toBe(0o640);
    expect(statSync(v1Pid).mode & 0o777).toBe(0o644);

    // An existing over-permissive v2 database file is restricted to 0600 on reopen.
    await closeHost(defaultHost);
    chmodSync(defaultDb, 0o644);
    const reopened = await openHost(
      { base, homeDir: v2Dir, projectsRoot, projectA: project, projectB: project, outside: base },
      { home: v2Dir, env, artifactProvider: providerWithCalls([]) },
    );
    expect(statSync(defaultDb).mode & 0o777).toBe(0o600);
    expect((await reopened.inspectCounts()).tasks.total).toBe(1);
  });

  it("reauthenticates and revalidates policy, project identity and limits at creation after async compile", async () => {
    const makeDeferred = () => {
      let release!: () => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const calls: string[] = [];
      const provider: ArtifactProvider = async (source: string) => {
        calls.push(source);
        markStarted();
        await gate;
        return makeArtifact(source);
      };
      return { provider, calls, started, release };
    };
    const expectZeroEffects = async (host: V2Host, requestId: string): Promise<void> => {
      const counts = await host.inspectCounts();
      expect(counts.tasks.total).toBe(0);
      expect(counts.documents).toEqual({
        runs: 0,
        artifacts: 0,
        receipts: 0,
        events: 0,
        indexes: 0,
      });
      expect(counts.indexRunIds).toEqual([]);
      expect(await host.getReceipt(requestId)).toBeUndefined();
    };

    // Authentication is rechecked after compile; a revoked client creates nothing.
    {
      const fx = makeFixture();
      const deferred = makeDeferred();
      let allow = true;
      const host = await openHost(fx, {
        artifactProvider: deferred.provider,
        authenticate: () => {
          if (!allow) throw new ArgosV2Error("unauthorized", "revoked during compile");
        },
      });
      const pending = host.admit(requestFor(fx, "req-reauth"));
      await deferred.started;
      allow = false;
      deferred.release();
      await expectReject(pending, "unauthorized");
      expect(deferred.calls).toEqual([SOURCE]);
      await expectZeroEffects(host, "req-reauth");
    }

    // A revoked project root, invalid policy and tighter limits at creation create nothing.
    for (const scenario of [
      {
        name: "root",
        apply: (fx: Fixture) => writeFixturePolicy(fx, { roots: [fx.projectB] }),
        code: "project_not_allowed",
        requestFor: (fx: Fixture) => requestFor(fx, "req-root-during-compile"),
      },
      {
        name: "invalid",
        apply: (fx: Fixture) => {
          const path = join(fx.homeDir, "policy.json");
          writeFileSync(path, "{ not json", { mode: 0o600 });
          chmodSync(path, 0o600);
        },
        code: "policy_invalid",
        requestFor: (fx: Fixture) => requestFor(fx, "req-invalid-during-compile"),
      },
      {
        name: "source-limit",
        apply: (fx: Fixture) => writeFixturePolicy(fx, { limits: { maxSourceBytes: 4 } }),
        code: "source_too_large",
        requestFor: (fx: Fixture) => requestFor(fx, "req-source-limit-during-compile"),
      },
      {
        name: "requested-limit",
        apply: (fx: Fixture) => writeFixturePolicy(fx, { limits: { maxOperations: 10 } }),
        code: "limit_broadening",
        requestFor: (fx: Fixture) =>
          requestFor(fx, "req-option-limit-during-compile", {
            options: { limits: { maxOperations: 40 } },
          }),
      },
    ] as const) {
      const fx = makeFixture();
      const deferred = makeDeferred();
      const host = await openHost(fx, { artifactProvider: deferred.provider });
      const req = scenario.requestFor(fx);
      const pending = host.admit(req);
      await deferred.started;
      scenario.apply(fx);
      deferred.release();
      await expectReject(pending, scenario.code);
      expect(deferred.calls, scenario.name).toEqual([SOURCE]);
      await expectZeroEffects(host, req.requestId);
    }

    // Redirecting the project directory during compile changes its canonical identity and refuses.
    {
      const fx = makeFixture();
      const deferred = makeDeferred();
      const host = await openHost(fx, { artifactProvider: deferred.provider });
      const pending = host.admit(requestFor(fx, "req-project-redirect"));
      await deferred.started;
      renameSync(fx.projectA, join(fx.projectsRoot, "project-a-old"));
      symlinkSync(fx.projectB, fx.projectA);
      deferred.release();
      await expectReject(pending, "project_not_allowed");
      await expectZeroEffects(host, "req-project-redirect");
    }

    // Changed role grants during compile are refreshed from the current policy, never stale.
    {
      const fx = makeFixture();
      const deferred = makeDeferred();
      const host = await openHost(fx, { artifactProvider: deferred.provider });
      const pending = host.admit(requestFor(fx, "req-grant-refresh"));
      await deferred.started;
      writeFixturePolicy(fx, { roles: { planner: DEFAULT_ROLES.planner } });
      deferred.release();
      const admitted = await pending;
      const run = await host.getRun(admitted.runId);
      expect(run?.policy.roles).toEqual({ planner: DEFAULT_ROLES.planner });
    }
  });

  it("keeps the submitted payload digest stable when current policy limits tighten and checks conflicts/auth/reopen", async () => {
    const fx = makeFixture();
    const calls: string[] = [];
    let allow = true;
    const host = await openHost(fx, {
      artifactProvider: providerWithCalls(calls),
      authenticate: () => {
        if (!allow) throw new ArgosV2Error("unauthorized", "blocked");
      },
    });
    const req = requestFor(fx, "req-tightened", {
      options: { limits: { maxOperations: 50 } },
    });
    const admitted = await host.admit(req);
    const counts = await host.inspectCounts();
    expect(calls).toEqual([SOURCE]);

    // Tighten every relevant limit below the already-submitted source/input/options.
    writeFixturePolicy(fx, {
      limits: { maxSourceBytes: 1, maxJsonValueBytes: 1, maxOperations: 10 },
    });

    // Authentication still runs before the prior receipt is returned.
    allow = false;
    await expectReject(host.admit(req), "unauthorized");
    expect(await host.inspectCounts()).toEqual(counts);
    allow = true;

    // The unchanged authenticated repeat returns the original run without compiling.
    expect(await host.admit(req)).toEqual(admitted);
    expect(
      await host.admit(
        requestFor(fx, "req-tightened", {
          options: { requireCostCap: false, limits: { maxOperations: 50 } },
        }),
      ),
    ).toEqual(admitted);
    expect(calls).toEqual([SOURCE]);
    expect(await host.inspectCounts()).toEqual(counts);

    // Conflicts are still detected against the canonical submitted payload, not current limits.
    await expectReject(
      host.admit(requestFor(fx, "req-tightened", { input: { goal: "different" } })),
      "request_conflict",
    );
    await expectReject(
      host.admit(requestFor(fx, "req-tightened", { source: `${SOURCE} /* edited */` })),
      "request_conflict",
    );
    await expectReject(
      host.admit(
        requestFor(fx, "req-tightened", { options: { limits: { maxOperations: 40 } } }),
      ),
      "request_conflict",
    );
    expect(calls).toEqual([SOURCE]);
    expect(await host.inspectCounts()).toEqual(counts);

    // Absolute protocol caps remain enforced even for a repeated request id.
    const hugeSource = `${SOURCE}${"x".repeat(V2_POLICY_LIMIT_CEILINGS.maxSourceBytes)}`;
    await expectReject(
      host.admit(requestFor(fx, "req-tightened", { source: hugeSource })),
      "source_too_large",
    );
    const hugeInput = { goal: "x".repeat(V2_POLICY_LIMIT_CEILINGS.maxJsonValueBytes) };
    await expectReject(
      host.admit(requestFor(fx, "req-tightened", { input: hugeInput })),
      "json_too_large",
    );

    // A new request id under the tightened policy still fails before compiling.
    await expectReject(
      host.admit(requestFor(fx, "req-new-tightened")),
      "source_too_large",
    );
    expect(calls).toEqual([SOURCE]);
    expect(await host.inspectCounts()).toEqual(counts);

    // Reopen keeps the prior receipt and replay; revoked roots and invalid policy fail closed.
    writeFixturePolicy(fx);
    await closeHost(host);
    const reopened = await openHost(fx, { artifactProvider: providerWithCalls([]) });
    expect(await reopened.admit(req)).toEqual(admitted);
    writeFixturePolicy(fx, { roots: [fx.projectB] });
    await expectReject(reopened.admit(req), "project_not_allowed");
    const invalidPath = join(fx.homeDir, "policy.json");
    writeFileSync(invalidPath, "{ invalid", { mode: 0o600 });
    chmodSync(invalidPath, 0o600);
    await expectReject(reopened.admit(req), "policy_invalid");
  });

  it("refuses redirected frozen projects and intersects frozen/current worker write modes", async () => {
    const fx = makeFixture();
    const calls: string[] = [];
    writeFixturePolicy(fx, { workers: { trust: "trusted", write: "isolated-worktree" } });
    const host = await openHost(fx, { artifactProvider: providerWithCalls(calls) });
    const isolated = await host.admit(requestFor(fx, "req-isolated-write"));
    expect((await host.recheckDispatch(isolated.runId, "planner")).workerWriteMode).toBe(
      "isolated-worktree",
    );

    // Current read-only narrows the frozen isolated-worktree grant.
    writeFixturePolicy(fx, { workers: { trust: "trusted", write: "read-only" } });
    expect((await host.recheckDispatch(isolated.runId, "planner")).workerWriteMode).toBe(
      "read-only",
    );

    // Current isolated-worktree cannot widen a frozen read-only grant.
    const readOnly = await host.admit(requestFor(fx, "req-readonly-write"));
    writeFixturePolicy(fx, { workers: { trust: "trusted", write: "isolated-worktree" } });
    expect((await host.recheckDispatch(readOnly.runId, "planner")).workerWriteMode).toBe(
      "read-only",
    );

    // Redirecting the frozen project path to another allowed project is refused.
    renameSync(fx.projectA, join(fx.projectsRoot, "project-a-old"));
    symlinkSync(fx.projectB, fx.projectA);
    await expectReject(host.recheckDispatch(isolated.runId, "planner"), "project_not_allowed");
    await expectReject(host.recheckDispatch(readOnly.runId, "planner"), "project_not_allowed");
  });

  it("refuses unmarked existing databases and hardlinked storage before opening SQLite", async () => {
    // Database-only state without token/serve.pid and no v2 identity marker is refused untouched.
    const unmarkedFx = makeFixture();
    const unmarkedDb = join(unmarkedFx.homeDir, "argos.sqlite");
    writeFileSync(unmarkedDb, "database-only-v1-sentinel\n", { mode: 0o640 });
    chmodSync(unmarkedDb, 0o640);
    await expect(openHost(unmarkedFx)).rejects.toMatchObject({ code: "home_invalid" });
    expect(readFileSync(unmarkedDb, "utf8")).toBe("database-only-v1-sentinel\n");
    expect(statSync(unmarkedDb).mode & 0o777).toBe(0o640);
    expect(existsSync(`${unmarkedDb}-wal`)).toBe(false);
    expect(existsSync(`${unmarkedDb}-shm`)).toBe(false);
    expect(existsSync(join(unmarkedFx.homeDir, V2_STORAGE_IDENTITY_FILE_NAME))).toBe(false);

    // Hardlinked database and sidecar files are refused before SQLite opens or chmods them.
    const hardlinkFixture = makeFixture();
    const host = await openHost(hardlinkFixture);
    await host.admit(requestFor(hardlinkFixture, "req-hardlink"));
    await closeHost(host);
    const dbPath = join(hardlinkFixture.homeDir, "argos.sqlite");
    const outsideDb = join(hardlinkFixture.base, "hardlink-db-target");
    writeFileSync(outsideDb, "outside-db\n", { mode: 0o600 });
    unlinkSync(dbPath);
    linkSync(outsideDb, dbPath);
    await expect(openHost(hardlinkFixture)).rejects.toMatchObject({ code: "home_invalid" });
    expect(readFileSync(outsideDb, "utf8")).toBe("outside-db\n");
    expect(statSync(outsideDb).mode & 0o777).toBe(0o600);

    const sidecarFixture = makeFixture();
    const sidecarHost = await openHost(sidecarFixture);
    await sidecarHost.admit(requestFor(sidecarFixture, "req-hardlink-sidecar"));
    await closeHost(sidecarHost);
    const sidecarDb = join(sidecarFixture.homeDir, "argos.sqlite");
    const walPath = `${sidecarDb}-wal`;
    if (existsSync(walPath)) unlinkSync(walPath);
    const outsideWal = join(sidecarFixture.base, "hardlink-wal-target");
    writeFileSync(outsideWal, "outside-wal\n", { mode: 0o600 });
    linkSync(outsideWal, walPath);
    await expect(openHost(sidecarFixture)).rejects.toMatchObject({ code: "home_invalid" });
    expect(readFileSync(outsideWal, "utf8")).toBe("outside-wal\n");
    expect(statSync(outsideWal).mode & 0o777).toBe(0o600);
  });
});
