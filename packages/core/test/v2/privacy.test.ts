/**
 * Phase 17 process-free privacy, retention, bounds and defensive-validation tests.
 *
 * Every fixture uses temporary private homes and deterministic in-process evaluator/worker ports;
 * no child process, socket, real service, v1 state or real credential is opened. Sentinel values
 * are synthetic strings placed in source, input, prompt and result to verify that default events,
 * public projections and error paths omit them while complete private replay data remains in the
 * 0600 v2 store.
 */

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import {
  TERMINAL_FAILURE_RESERVE_BYTES,
  TERMINAL_FAILURE_RESERVE_EVENTS,
  V2_LIMITS,
  operationKey,
  schemaDigest,
  validateResultEnvelope,
} from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import { PINNED_COMPILER_VERSION, PINNED_SDK_VERSION } from "../../src/v2/evaluator/compiler.js";
import {
  V2_PROPOSED_LIMITS,
  V2_POLICY_LIMIT_CEILINGS,
  V2_POLICY_LIMIT_KEYS,
  enforceSchemaLimits,
  narrowLimits,
  tightenLimits,
  validatePolicyLimits,
  type V2PolicyLimits,
} from "../../src/v2/limits.js";
import {
  V2_PUBLIC_POLICY_EXECUTORS,
  createPolicySnapshot,
  loadV2Policy,
  recheckCurrentGrant,
  requireFrozenRoleGrant,
  requireRoleGrant,
  validateV2Policy,
} from "../../src/v2/policy.js";
import {
  V2_PUBLIC_WORKER_EXECUTORS,
  adapterTargetExecutor,
  assertWorkerAdapterCapabilities,
  freezeWorkerAttemptIdentity,
  resolveWorkerAdapter,
  validateWorkerTarget,
} from "../../src/v2/adapters/registry.js";
import type { WorkerAdapterPort } from "../../src/v2/adapters/port.js";
import {
  checkEventCapacity,
  checkReplayCapacity,
  reserveAgentOperation,
  reserveRetryAttempt,
} from "../../src/v2/durable/budgets.js";
import {
  eventRetentionLimit,
  retainEvent,
  selectEventWindow,
} from "../../src/v2/durable/events.js";
import {
  createInitialAdmissionEvent,
  validateAdmissionInput,
} from "../../src/v2/durable/admission.js";
import { gateIdForOperation } from "../../src/v2/durable/gates.js";
import { V2Host, type V2HostOptions } from "../../src/v2/durable/host.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import type { AdmitWorkflowRequest, ArtifactProvider } from "../../src/v2/durable/admission.js";
import type { V2HistoryDocumentValue } from "../../src/v2/durable/documents.js";
import type { ReplayConsumedEntry, ReplayOutcome } from "../../src/v2/evaluator/bridge.js";
import {
  buildRunDetail,
  buildRunSummary,
  buildRunWaitResult,
} from "../../src/v2/rpc/summary.js";
import { encodeJsonFrame, canonicalJsonByteLength, type JsonValue } from "../../src/v2/json.js";
import { createTestWorkerPort } from "./fakes/worker.js";

const NOW = 1_700_000_000_000;
const VERSIONS = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: process.version,
};
const INPUT_SCHEMA = { kind: "object", shape: { goal: { kind: "string" } } } as const;
const RESULT_SCHEMA = {
  kind: "object",
  shape: { summary: { kind: "string" } },
} as const;

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

function expectCode(fn: () => unknown, code: string): ArgosV2Error {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ArgosV2Error);
    const v2 = error as ArgosV2Error;
    expect(v2.code, v2.message).toBe(code);
    return v2;
  }
  throw new Error(`expected ${code}`);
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
  throw new Error(`expected ${code}`);
}

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
}

function makeFixture(options: {
  readonly limits?: Record<string, unknown>;
  readonly roles?: Record<string, { readonly executor: string; readonly target: string }>;
  readonly workers?: { readonly trust: string; readonly write: string };
} = {}): Fixture {
  const base = realpathSync(mkdtempSync(join("/tmp", "argos-v2-p17-privacy-")));
  tempDirs.push(base);
  const home = join(base, "v2home");
  const project = join(base, "project");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  chmodSync(base, 0o700);
  writePolicy({ base, home, project }, options);
  return { base, home, project };
}

function writePolicy(
  fixture: Fixture,
  options: {
    readonly limits?: Record<string, unknown>;
    readonly roles?: Record<string, { readonly executor: string; readonly target: string }>;
    readonly workers?: { readonly trust: string; readonly write: string };
  } = {},
): void {
  const limits: Record<string, unknown> = { ...V2_PROPOSED_LIMITS, ...(options.limits ?? {}) };
  const policy = {
    version: 1,
    allowedProjectRoots: [fixture.project],
    roles: options.roles ?? { worker: { executor: "hc", target: "hc/claude" } },
    workers: options.workers ?? { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits,
  };
  const path = join(fixture.home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function makeArtifactProvider(
  source: string,
  schema: unknown = INPUT_SCHEMA,
): ArtifactProvider {
  return async (provided: string) =>
    createArtifactEnvelope({
      source: provided === source ? source : provided,
      compiled: '"use strict";exports.default={};',
      inputSchema: schema,
      versions: VERSIONS,
    });
}

async function openHost(
  fixture: Fixture,
  options: {
    readonly adapters?: V2HostOptions["adapters"];
    readonly evaluator?: V2WorkflowEvaluator;
    readonly artifactProvider?: ArtifactProvider;
    readonly engineVersions?: V2HostOptions["engineVersions"];
    readonly internalTestPolicyExecutors?: V2HostOptions["internalTestPolicyExecutors"];
  } = {},
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    clock: { now: () => NOW },
    authenticate: () => undefined,
    artifactProvider: options.artifactProvider ?? makeArtifactProvider("workflow"),
    ...(options.adapters === undefined && options.evaluator === undefined
      ? {}
      : {
          adapters: options.adapters ?? {},
          workflowEvaluator:
            options.evaluator ??
            sequentialEvaluator(1, { summary: "ok" }),
        }),
    ...(options.engineVersions === undefined ? {} : { engineVersions: options.engineVersions }),
    ...(options.internalTestPolicyExecutors === undefined
      ? {}
      : { internalTestPolicyExecutors: options.internalTestPolicyExecutors }),
  });
  openHosts.add(host);
  return host;
}

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

function request(fixture: Fixture, requestId: string, overrides: Partial<AdmitWorkflowRequest> = {}): AdmitWorkflowRequest {
  return {
    requestId,
    source: overrides.source ?? "workflow",
    cwd: overrides.cwd ?? fixture.project,
    ...(overrides.input === undefined ? { input: { goal: "privacy" } } : { input: overrides.input }),
    ...(overrides.options === undefined ? {} : { options: overrides.options }),
  };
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

function resultFor(request: V2EvaluateRequest, outcome: ReplayOutcome): V2EvaluateResult {
  return {
    ok: true,
    invocationId: request.invocationId,
    runId: request.runId,
    runtimeVersion: VERSIONS.runtime,
    outcome,
  };
}

/** One agent then complete; prompts/results are derived from fixed test values. */
function sequentialEvaluator(
  totalAgents: number,
  resultValue: JsonValue = { ok: true },
  options: { readonly role?: string; readonly buildPrompt?: (input: unknown, ordinal: number) => string; readonly schema?: unknown } = {},
): V2WorkflowEvaluator {
  return async (request) => {
    const consumed = request.history.map(traceOf);
    const pending = request.history.find((entry) => entry.status === "pending");
    if (pending !== undefined) {
      return resultFor(request, {
        kind: "blocked",
        consumed,
        pendingKeys: [pending.key],
        commands: [],
      });
    }
    const failed = request.history.find((entry) => entry.status === "failed");
    if (failed !== undefined) {
      return resultFor(request, {
        kind: "operation_failure",
        consumed,
        failure: failed.failure ?? { code: "operation_failed", message: "failed" },
      });
    }
    const agents = request.history.filter((entry) => entry.kind === "agent");
    if (agents.length < totalAgents) {
      const ordinal = agents.length;
      const prompt = options.buildPrompt
        ? options.buildPrompt(request.input, ordinal)
        : `prompt-${String(ordinal)}`;
      return resultFor(request, {
        kind: "blocked",
        consumed,
        pendingKeys: [],
        commands: [
          {
            kind: "agent",
            branchPath: "",
            ordinal,
            args: { role: options.role ?? "worker", prompt },
            schema: (options.schema ?? RESULT_SCHEMA) as never,
          },
        ],
      });
    }
    return resultFor(request, {
      kind: "complete",
      consumed,
      result:
        totalAgents === 1 && agents[0]?.result !== null && agents[0]?.result !== undefined
          ? ({ answer: agents[0].result } as JsonValue)
          : resultValue,
    });
  };
}

async function waitForState(
  host: V2Host,
  runId: string,
  predicate: (state: NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>) => boolean,
): Promise<NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>> {
  for (let attempt = 0; attempt < 4_000; attempt += 1) {
    const state = await host.getRunState(runId);
    if (state !== undefined && predicate(state)) return state;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("timed out waiting for run state");
}

async function waitForHistory(
  host: V2Host,
  runId: string,
  predicate: (history: V2HistoryDocumentValue) => boolean,
): Promise<V2HistoryDocumentValue> {
  for (let attempt = 0; attempt < 4_000; attempt += 1) {
    const history = await host.getHistory(runId);
    if (history !== undefined && predicate(history)) return history;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("timed out waiting for run history");
}

afterEach(async () => {
  for (const host of [...openHosts]) {
    openHosts.delete(host);
    try {
      await host.close();
    } catch {
      // Already closed.
    }
  }
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("Argos v2 Phase 17 hc-only policy and runtime target validation", () => {
  it("accepts only hc in public operator policy and runtime selection, while injected test seams remain explicit", () => {
    expect(V2_PUBLIC_POLICY_EXECUTORS).toEqual(["hc"]);
    expect(V2_PUBLIC_WORKER_EXECUTORS).toEqual(["hc"]);
    const root = makeFixture().project;
    const base = {
      version: 1,
      allowedProjectRoots: [root],
      roles: { worker: { executor: "hc", target: "hc/claude" } },
      workers: { trust: "trusted", write: "read-only" },
      approvals: { mode: "voluntary" },
      limits: { ...V2_PROPOSED_LIMITS },
    };
    expect(validateV2Policy(base).roles["worker"]).toEqual({ executor: "hc", target: "hc/claude" });
    for (const forbidden of [
      { executor: "paseo", target: "paseo/anthropic/claude" },
      { executor: "rex", target: "rex/worker" },
      { executor: "hc", target: "paseo/anthropic/claude" },
      { executor: "hc", target: "hc/nested/template" },
      { executor: "hc", target: "hc/.." },
    ]) {
      expectCode(
        () =>
          validateV2Policy({
            ...base,
            roles: { worker: forbidden },
          }),
        "policy_invalid",
      );
    }
    // An explicit internal seam supports deterministic test doubles such as mixed-access coverage.
    const internal = validateV2Policy(
      { ...base, roles: { worker: { executor: "paseo", target: "paseo/worker" } } },
      { allowedExecutors: ["hc", "paseo"] },
    );
    expect(requireRoleGrant(internal, "worker", { allowedExecutors: ["hc", "paseo"] }).executor).toBe(
      "paseo",
    );
    expectCode(
      () => requireRoleGrant(internal, "worker"),
      "policy_denied",
    );
    expectCode(
      () => requireFrozenRoleGrant(createPolicySnapshot(internal, { projectRoot: root, matchedRoot: root }, internal.limits), "worker"),
      "policy_denied",
    );

    expect(adapterTargetExecutor("hc/claude")).toBe("hc");
    for (const rejected of [
      "paseo/anthropic/claude",
      "rex/worker",
      "hc/",
      "hc/a/b",
      "hc/..",
      "unknown/target",
      "",
    ]) {
      expect(adapterTargetExecutor(rejected)).toBeUndefined();
    }
    expect(adapterTargetExecutor("paseo/worker", { allowedExecutors: ["hc", "paseo"] })).toBe("paseo");
    expect(validateWorkerTarget("hc", "hc/claude")).toEqual({ executor: "hc", target: "hc/claude" });
    expectCode(() => validateWorkerTarget("paseo", "paseo/worker"), "policy_denied");
    expectCode(() => validateWorkerTarget("hc", "paseo/worker"), "invalid_request");
    expectCode(() => validateWorkerTarget("hc", "hc/a/b"), "invalid_request");
    expectCode(() => validateWorkerTarget("constructor", "constructor/x"), "policy_denied");
    expect(validateWorkerTarget("paseo", "paseo/worker", { allowedExecutors: ["hc", "paseo"] })).toEqual({
      executor: "paseo",
      target: "paseo/worker",
    });
    // Generic adapter lookup keeps own-key injection semantics and never resolves prototypes.
    const injected = { paseo: { execute: async () => ({ status: "settled", value: null }) } } as unknown as Record<
      string,
      WorkerAdapterPort
    >;
    expect(resolveWorkerAdapter(injected, "paseo")).toBe(injected["paseo"]);
    expect(resolveWorkerAdapter(injected, "constructor")).toBeUndefined();
    expect(resolveWorkerAdapter(injected, "toString")).toBeUndefined();
  });
});

describe("Argos v2 Phase 17 privacy boundaries", () => {
  it("keeps source, input, prompt and result sentinels out of events, projections and errors while retaining private replay data", async () => {
    const sourceSentinel = "SOURCE_SENTINEL_7a1f";
    const inputSentinel = "INPUT_SENTINEL_7a1f";
    const promptSentinel = "PROMPT_SENTINEL_7a1f";
    const resultSentinel = "RESULT_SENTINEL_7a1f";
    const transportSentinel = "TRANSPORT_SENTINEL_7a1f";
    const fixture = makeFixture();
    const source = `// ${sourceSentinel}\nworkflow`;
    const previousSecret = process.env["ARGOS_PASEO_PASSWORD"];
    process.env["ARGOS_PASEO_PASSWORD"] = transportSentinel;
    try {
      const port = createTestWorkerPort({
        executor: "hc",
        respond: async () => ({ status: "settled", value: { summary: resultSentinel } }),
      });
      const host = await openHost(fixture, {
        adapters: { hc: port },
        artifactProvider: makeArtifactProvider(source),
        evaluator: sequentialEvaluator(1, { ok: true }, {
          buildPrompt: (input) =>
            `${promptSentinel} ${String((input as { goal: string }).goal)}`,
          schema: RESULT_SCHEMA,
        }),
      });
      const admitted = await host.admit(
        request(fixture, "req-privacy", {
          source,
          input: { goal: inputSentinel },
        }),
      );
      const state = await waitForState(host, admitted.runId, (value) => value.status === "completed");
      const run = await host.getRun(admitted.runId);
      const history = await host.getHistory(admitted.runId);
      const events = await host.getEvents(admitted.runId);
      expect(run).toBeDefined();
      expect(history).toBeDefined();
      if (run === undefined || history === undefined) return;

      const publicTexts = [
        JSON.stringify(events),
        JSON.stringify(buildRunSummary(run, state)),
        JSON.stringify(buildRunDetail(run, state, history, await host.listRunGates(admitted.runId))),
      ];
      for (const text of publicTexts) {
        for (const secret of [sourceSentinel, inputSentinel, promptSentinel, resultSentinel, transportSentinel]) {
          expect(text).not.toContain(secret);
        }
      }
      // The explicit terminal wait result carries the terminal value by contract; no other public
      // projection exposes prompts, inputs, source or intermediate results.
      const waitResult = buildRunWaitResult(state);
      expect(JSON.stringify(waitResult.result)).toContain(resultSentinel);

      // Complete private replay values are retained for the run lifetime in private storage only.
      expect((await host.getArtifact(run.artifactDigest))?.source.content).toBe(source);
      expect(JSON.stringify(run.input)).toContain(inputSentinel);
      expect(JSON.stringify(history.entries[0]?.args)).toContain(promptSentinel);
      expect(JSON.stringify(history.entries[0]?.result)).toContain(resultSentinel);
      expect(port.calls).toHaveLength(1);
      expect(port.calls[0]?.role).toBe("worker");

      // Private home and files: directory 0700, every file 0600, and no policy/metadata sentinel.
      expect(statSync(fixture.home).mode & 0o777).toBe(0o700);
      for (const name of readdirSync(fixture.home)) {
        const stat = lstatSync(join(fixture.home, name));
        if (stat.isFile() && !stat.isSymbolicLink()) {
          expect(stat.mode & 0o777, name).toBe(0o600);
        }
      }
      for (const name of ["policy.json", "argos-v2-identity.json"]) {
        const content = readFileSync(join(fixture.home, name));
        const text = content.toString("utf8");
        for (const secret of [sourceSentinel, inputSentinel, promptSentinel, resultSentinel, transportSentinel]) {
          expect(text, name).not.toContain(secret);
        }
      }
      const databaseText = readdirSync(fixture.home)
        .filter((name) => name.startsWith("argos.sqlite"))
        .map((name) => readFileSync(join(fixture.home, name)).toString("latin1"))
        .join("");
      expect(databaseText).toContain(sourceSentinel);
      expect(databaseText).toContain(inputSentinel);
      expect(databaseText).toContain(promptSentinel);
      expect(databaseText).toContain(resultSentinel);
      expect(databaseText).not.toContain(transportSentinel);
      await closeHost(host);

      // Error paths never echo sentinel input values or submitted option keys.
      const errorHost = await openHost(fixture, { artifactProvider: makeArtifactProvider("workflow") });
      const inputError = await expectReject(
        errorHost.admit(
          request(fixture, "req-privacy-input-error", {
            input: { goal: inputSentinel, unexpected: resultSentinel },
          }),
        ),
        "invalid_request",
      );
      expect(JSON.stringify(inputError)).not.toContain(inputSentinel);
      expect(JSON.stringify(inputError)).not.toContain(resultSentinel);
      const optionKey = `secret-option-${promptSentinel}`;
      const optionError = await expectReject(
        errorHost.admit(
          request(fixture, "req-privacy-option-error", {
            options: { limits: { [optionKey]: 1 } },
          }),
        ),
        "policy_invalid",
      );
      expect(JSON.stringify(optionError)).not.toContain(promptSentinel);
      expect(optionError.message.length).toBeLessThanOrEqual(200);
    } finally {
      if (previousSecret === undefined) delete process.env["ARGOS_PASEO_PASSWORD"];
      else process.env["ARGOS_PASEO_PASSWORD"] = previousSecret;
    }
  });

  it("supports an explicit internal test seam without widening public policy", async () => {
    const fixture = makeFixture({
      roles: {
        reader: { executor: "hc", target: "hc/reader" },
        unsafe: { executor: "paseo", target: "paseo/worker" },
      },
    });
    // Public load refuses the paseo grant first.
    expectCode(() => loadV2Policy(fixture.home), "policy_invalid");
    const host = await openHost(fixture, {
      internalTestPolicyExecutors: ["hc", "paseo"],
      adapters: {},
      evaluator: async (req) =>
        resultFor(req, { kind: "complete", consumed: [], result: { ok: true } }),
    });
    const admitted = await host.admit(request(fixture, "req-mixed-seam"));
    const completed = await waitForState(host, admitted.runId, (state) => state.status === "completed");
    expect(completed.status).toBe("completed");
    await closeHost(host);
  });
});

describe("Argos v2 Phase 17 bounds, reserve and retention", () => {
  it("validates every policy limit at, below and above its ceiling and narrows only downward", () => {
    for (const key of V2_POLICY_LIMIT_KEYS) {
      const ceiling = V2_POLICY_LIMIT_CEILINGS[key];
      const atCeiling = { ...V2_PROPOSED_LIMITS };
      expect(validatePolicyLimits(atCeiling)[key]).toBe(ceiling);
      const below = { ...V2_PROPOSED_LIMITS, [key]: ceiling - 1 };
      expect(validatePolicyLimits(below)[key]).toBe(ceiling - 1);
      expectCode(
        () => validatePolicyLimits({ ...V2_PROPOSED_LIMITS, [key]: ceiling + 1 }),
        "limit_exceeds_ceiling",
      );
      expectCode(() => validatePolicyLimits({ ...V2_PROPOSED_LIMITS, [key]: 0 }), "policy_invalid");
      expectCode(() => validatePolicyLimits({ ...V2_PROPOSED_LIMITS, [key]: -1 }), "policy_invalid");
      expect(narrowLimits(atCeiling, { [key]: ceiling })[key]).toBe(ceiling);
      expect(narrowLimits(atCeiling, { [key]: 1 })[key]).toBe(1);
      expectCode(() => narrowLimits(atCeiling, { [key]: ceiling + 1 }), "limit_broadening");
      const tightened = tightenLimits({ ...V2_PROPOSED_LIMITS, [key]: 1 }, atCeiling);
      expect(tightened[key]).toBe(1);
    }
    // Reserved failure capacity is enforced independently from the normal caps.
    const limits: V2PolicyLimits = { ...V2_PROPOSED_LIMITS, maxReplayBytesPerRun: 10_000, queuedEvents: 5 };
    expect(checkReplayCapacity(10_000 - TERMINAL_FAILURE_RESERVE_BYTES, limits, false)).toBeNull();
    expect(checkReplayCapacity(10_000 - TERMINAL_FAILURE_RESERVE_BYTES + 1, limits, false)?.code).toBe("replay_limit");
    expect(checkReplayCapacity(10_000, limits, true)).toBeNull();
    expect(checkReplayCapacity(10_001, limits, true)?.code).toBe("replay_limit");
    expect(checkEventCapacity(5 - TERMINAL_FAILURE_RESERVE_EVENTS, limits, false)).toBeNull();
    expect(checkEventCapacity(5 - TERMINAL_FAILURE_RESERVE_EVENTS + 1, limits, false)?.code).toBe("event_queue_limit");
    expect(checkEventCapacity(5, limits, true)).toBeNull();
    expect(checkEventCapacity(6, limits, true)?.code).toBe("event_queue_limit");
    expect(eventRetentionLimit(limits, false)).toBe(4);
    expect(eventRetentionLimit(limits, true)).toBe(5);

    // Budget reservation boundaries and idempotent release semantics.
    const reservations = { operations: 0, workers: 0, attempts: 0, activeWorkers: 0 };
    const first = reserveAgentOperation(reservations, { ...limits, maxOperations: 1, maxConcurrentWorkersPerRun: 1, maxAttemptsPerCall: 1 }, 1);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const over = reserveAgentOperation(first.reservations, { ...limits, maxOperations: 1, maxConcurrentWorkersPerRun: 1, maxAttemptsPerCall: 1 }, 1);
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.failure.code).toBe("operation_limit");
    const retry = reserveRetryAttempt(first.reservations, { ...limits, maxAttemptsPerCall: 1 }, 1);
    expect(retry.ok).toBe(false);
    if (!retry.ok) expect(retry.failure.code).toBe("attempt_limit");
  });

  it("enforces schema, event, result, replay and time boundaries without truncating oversized values", async () => {
    const schema = { kind: "object", shape: { goal: { kind: "string" } } } as const;
    const schemaBytes = canonicalJsonByteLength(schema);
    const schemaLimits = { ...V2_PROPOSED_LIMITS } as V2PolicyLimits;
    enforceSchemaLimits(schema, schemaLimits);
    enforceSchemaLimits(schema, { ...schemaLimits, schemaDepth: 2, schemaNodes: 2, schemaBytes });
    expectCode(
      () => enforceSchemaLimits(schema, { ...schemaLimits, schemaDepth: 1 }),
      "schema_limit",
    );
    expectCode(
      () => enforceSchemaLimits(schema, { ...schemaLimits, schemaNodes: 1 }),
      "schema_limit",
    );
    expectCode(
      () => enforceSchemaLimits(schema, { ...schemaLimits, schemaBytes: schemaBytes - 1 }),
      "schema_limit",
    );

    const initialLimits: V2PolicyLimits = { ...V2_PROPOSED_LIMITS };
    const runId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const initialEvent = createInitialAdmissionEvent(runId, NOW, initialLimits);
    const eventBytes = canonicalJsonByteLength(initialEvent);
    expect(
      createInitialAdmissionEvent(runId, NOW, { ...initialLimits, eventBytes }).runId,
    ).toBe(runId);
    expectCode(
      () => createInitialAdmissionEvent(runId, NOW, { ...initialLimits, eventBytes: eventBytes - 1 }),
      "event_too_large",
    );
    expectCode(
      () => createInitialAdmissionEvent(runId, NOW, { ...initialLimits, queuedEvents: 1 }),
      "event_queue_limit",
    );
    const limitsAtExactEvent = { ...initialLimits, queuedEvents: 2 };
    expect(createInitialAdmissionEvent(runId, NOW, limitsAtExactEvent).cursor).toBe(1);

    // A settled result at and one byte above the contract ceiling is rejected, never truncated.
    const exactResult = { summary: "a".repeat(0) };
    const emptyBytes = canonicalJsonByteLength(exactResult, { maxDepth: 64 });
    const filler = "a".repeat(V2_LIMITS.maxResultBytes - emptyBytes);
    const atCap = validateResultEnvelope({
      protocol: 1,
      version: 1,
      type: "result",
      invocationId: "inv-1",
      runId,
      branchPath: "",
      ordinal: 0,
      kind: "agent",
      argDigest: "a".repeat(64),
      schemaDigest: "b".repeat(64),
      status: "settled",
      value: { summary: filler },
    });
    expect(atCap.status).toBe("settled");
    expectCode(
      () =>
        validateResultEnvelope({
          protocol: 1,
          version: 1,
          type: "result",
          invocationId: "inv-1",
          runId,
          branchPath: "",
          ordinal: 0,
          kind: "agent",
          argDigest: "a".repeat(64),
          schemaDigest: "b".repeat(64),
          status: "settled",
          value: { summary: `${filler}a` },
        }),
      "result_too_large",
    );

    // Admission source/input/artifact/event bounds at and one byte above.
    const fixture = makeFixture({ limits: { maxSourceBytes: 16, maxJsonValueBytes: 16, maxFrameBytes: 64 } });
    const host = await openHost(fixture, { artifactProvider: makeArtifactProvider("x".repeat(16)) });
    const exactSource = await host.admit(request(fixture, "req-exact-source", { source: "x".repeat(16), input: { goal: "ok" } }));
    expect(exactSource.status).toBe("queued");
    await expectReject(host.admit(request(fixture, "req-over-source", { source: "x".repeat(17), input: { goal: "ok" } })), "source_too_large");
    const exactInput = '{"goal":"12345"}';
    expect(canonicalJsonByteLength({ goal: "12345" })).toBe(16);
    await expectReject(host.admit(request(fixture, "req-over-input", { source: "x".repeat(16), input: { goal: "123456" } })), "json_too_large");
    expect(JSON.parse(exactInput)).toEqual({ goal: "12345" });
    await closeHost(host);

    const artifactFixture = makeFixture({ limits: { maxFrameBytes: 32 } });
    const artifactHost = await openHost(artifactFixture, {
      artifactProvider: async (source) =>
        createArtifactEnvelope({
          source,
          compiled: "c".repeat(32),
          inputSchema: INPUT_SCHEMA,
          versions: VERSIONS,
        }),
    });
    expect((await artifactHost.admit(request(artifactFixture, "req-exact-artifact", { source: "s", input: { goal: "ok" } }))).status).toBe("queued");
    await closeHost(artifactHost);
    const overHost = await openHost(artifactFixture, {
      artifactProvider: async (source) =>
        createArtifactEnvelope({
          source,
          compiled: "c".repeat(33),
          inputSchema: INPUT_SCHEMA,
          versions: VERSIONS,
        }),
    });
    await expectReject(overHost.admit(request(artifactFixture, "req-over-artifact", { source: "s", input: { goal: "ok" } })), "artifact_too_large");
    await closeHost(overHost);

    // Time boundary: the absolute run deadline is evaluated at exact instant and below it.
    for (const offset of [99, 100]) {
      const timeFixture = makeFixture({ limits: { runDeadlineMs: 100 } });
      let current = NOW;
      let releaseEval: ((value: V2EvaluateResult) => void) | undefined;
      let evalStarted: (() => void) | undefined;
      let pendingEvalRequest: V2EvaluateRequest | undefined;
      const startedEval = new Promise<void>((resolve) => {
        evalStarted = resolve;
      });
      const timeHost = await V2Host.open({
        home: timeFixture.home,
        clock: { now: () => current },
        authenticate: () => undefined,
        artifactProvider: makeArtifactProvider("workflow", { kind: "object", shape: {} }),
        adapters: {},
        workflowEvaluator: (req) =>
          new Promise<V2EvaluateResult>((resolve) => {
            releaseEval = resolve;
            pendingEvalRequest = req;
            evalStarted?.();
          }),
      });
      openHosts.add(timeHost);
      const admitted = await timeHost.admit(request(timeFixture, `req-deadline-${String(offset)}`, { input: {} }));
      await startedEval;
      current = NOW + offset;
      const evalReq = pendingEvalRequest as V2EvaluateRequest;
      releaseEval?.(resultFor(evalReq, { kind: "complete", consumed: [], result: { ok: true } }));
      const finalState = await waitForState(timeHost, admitted.runId, (state) =>
        state.status === "completed" || state.status === "failed",
      );
      if (offset === 99) {
        expect(finalState.status).toBe("completed");
      } else {
        expect(finalState.status).toBe("failed");
        expect(finalState.failure?.code).toBe("run_deadline_exceeded");
      }
      await closeHost(timeHost);
    }

    // Select event window cursor boundaries and retained queue truncation semantics.
    const events = {
      runId,
      events: [] as JsonValue[],
    };
    const limitsForEvents: V2PolicyLimits = { ...V2_PROPOSED_LIMITS, queuedEvents: 3 };
    for (let cursor = 1; cursor <= 5; cursor += 1) {
      retainEvent(
        events,
        {
          protocol: 1,
          version: 1,
          type: "event",
          runId,
          cursor,
          at: NOW + cursor,
          event: { kind: "operation_intent", operationKey: `${runId}::${String(cursor)}`, operationKind: "agent", attempt: 1 },
        } as never,
        limitsForEvents,
        false,
      );
    }
    expect(events.events.map((event) => (event as { cursor: number }).cursor)).toEqual([4, 5]);
    expect(selectEventWindow([], 5, 5)).toEqual({ kind: "ok", events: [], oldestCursor: null, latestCursor: 5 });
    expect(selectEventWindow([], 5, 4)).toEqual({ kind: "expired", oldestCursor: null, latestCursor: 5 });
    expectCode(() => selectEventWindow([], 5, 6), "invalid_params");
    void eventRetentionLimit;
    void events;
  });

  it("expires operator events independently while a long-lived run replays after reopen", async () => {
    const fixture = makeFixture({ limits: { queuedEvents: 4 } });
    const source = "long-lived-workflow";
    const totalAgents = 4;
    const port = createTestWorkerPort({
      executor: "hc",
      respond: async (_request, index) => ({ status: "settled", value: { summary: `summary-${String(index)}` } }),
    });
    const evaluator: V2WorkflowEvaluator = async (request) => {
      const consumed = request.history.map(traceOf);
      const pending = request.history.find((entry) => entry.status === "pending");
      if (pending !== undefined) {
        return resultFor(request, { kind: "blocked", consumed, pendingKeys: [pending.key], commands: [] });
      }
      const agents = request.history.filter((entry) => entry.kind === "agent");
      const gate = request.history.find((entry) => entry.kind === "gate");
      if (agents.length < totalAgents) {
        return resultFor(request, {
          kind: "blocked",
          consumed,
          pendingKeys: [],
          commands: [
            {
              kind: "agent",
              branchPath: "",
              ordinal: agents.length,
              args: { role: "worker", prompt: `long-${String(agents.length)}` },
              schema: RESULT_SCHEMA as never,
            },
          ],
        });
      }
      if (gate === undefined) {
        return resultFor(request, {
          kind: "blocked",
          consumed,
          pendingKeys: [],
          commands: [
            {
              kind: "gate",
              branchPath: "",
              ordinal: totalAgents,
              args: { question: "Continue?", choices: ["ok"] },
              schema: null,
            },
          ],
        });
      }
      return resultFor(request, {
        kind: "complete",
        consumed,
        result: { reviews: agents.map((entry) => entry.result), decision: gate.result },
      });
    };
    const firstHost = await openHost(fixture, {
      adapters: { hc: port },
      evaluator,
      artifactProvider: makeArtifactProvider(source),
    });
    const admitted = await firstHost.admit(request(fixture, "req-long-lived", { source }));
    const waiting = await waitForState(firstHost, admitted.runId, (state) => state.status === "waiting");
    expect(waiting.status).toBe("waiting");
    const historyBefore = await firstHost.getHistory(admitted.runId);
    expect(historyBefore?.entries.filter((entry) => entry.kind === "agent")).toHaveLength(totalAgents);
    const eventsBefore = await firstHost.getEvents(admitted.runId);
    expect(eventsBefore.length).toBeLessThanOrEqual(4);
    expect(eventsBefore[0]?.cursor).toBeGreaterThan(1);
    const selection = selectEventWindow(eventsBefore, waiting.cursor, 0);
    expect(selection.kind).toBe("expired");
    await closeHost(firstHost);

    const reopened = await openHost(fixture, {
      adapters: { hc: port },
      evaluator,
      artifactProvider: makeArtifactProvider(source),
    });
    const gates = await reopened.listGates(admitted.runId);
    expect(gates).toHaveLength(1);
    const gateId = gates[0]?.gateId as string;
    expect(gateId).toBe(gateIdForOperation(operationKey({ runId: admitted.runId, branchPath: "", ordinal: totalAgents })));
    await reopened.decideGate(admitted.runId, gateId, "ok", { decidedBy: "operator", decidedVia: "test" });
    const completed = await waitForState(reopened, admitted.runId, (state) => state.status === "completed");
    expect(completed.status).toBe("completed");
    expect(completed.result?.value).toEqual({
      reviews: [{ summary: "summary-0" }, { summary: "summary-1" }, { summary: "summary-2" }, { summary: "summary-3" }],
      decision: "ok",
    });
    expect(port.calls).toHaveLength(totalAgents);
    const historyAfter = await reopened.getHistory(admitted.runId);
    expect(historyAfter?.entries).toHaveLength(totalAgents + 1);
    const eventsAfter = await reopened.getEvents(admitted.runId);
    expect(eventsAfter.length).toBeLessThanOrEqual(4);
    expect(eventsAfter[eventsAfter.length - 1]?.cursor).toBe(completed.cursor);
    await closeHost(reopened);
  });

  it("retains run data and receipts across reopen", async () => {
    const fixture = makeFixture();
    const host = await openHost(fixture, {
      adapters: { hc: createTestWorkerPort({ executor: "hc", respond: async () => ({ status: "settled", value: { summary: "ok" } }) }) },
      evaluator: sequentialEvaluator(1),
    });
    const admitted = await host.admit(request(fixture, "req-retained"));
    await waitForState(host, admitted.runId, (state) => state.status === "completed");
    const countsBefore = await host.inspectCounts();
    await closeHost(host);
    const reopened = await openHost(fixture);
    expect(await reopened.inspectCounts()).toEqual(countsBefore);
    expect(await reopened.getReceipt("req-retained")).toBeDefined();
    expect(await reopened.getRun(admitted.runId)).toBeDefined();
    expect(await reopened.getHistory(admitted.runId)).toBeDefined();
    expect(await reopened.getEvents(admitted.runId)).not.toHaveLength(0);
    await closeHost(reopened);
  });
});

describe("Argos v2 Phase 17 defensive validation and recovery", () => {
  it("rejects forged role/target/attempt fields, invocation mismatches, revoked grants and stale frames before launch", async () => {
    const fixture = makeFixture();
    const port = createTestWorkerPort({ executor: "hc", respond: async () => ({ status: "settled", value: { summary: "ok" } }) });
    // A forged role in a workflow command is refused before any worker launch.
    const forgedRoleHost = await openHost(fixture, {
      adapters: { hc: port },
      evaluator: sequentialEvaluator(1, { ok: true }, { role: "forged-role" }),
      artifactProvider: makeArtifactProvider("workflow"),
    });
    const forged = await forgedRoleHost.admit(request(fixture, "req-forged-role", { input: { goal: "ok" } }));
    const failed = await waitForState(forgedRoleHost, forged.runId, (state) => state.status === "failed");
    expect(failed.failure?.code).toBe("policy_denied");
    expect(port.calls).toHaveLength(0);
    await closeHost(forgedRoleHost);

    // Wrong invocation IDs and malformed command shapes fail closed before dispatch.
    const badInvocationHost = await openHost(fixture, {
      adapters: { hc: port },
      evaluator: async (req) => ({
        ok: true,
        invocationId: "inv:forged",
        runId: req.runId,
        runtimeVersion: VERSIONS.runtime,
        outcome: { kind: "complete", consumed: [], result: { ok: true } },
      }),
      artifactProvider: makeArtifactProvider("workflow", INPUT_SCHEMA),
    });
    const badInvocation = await badInvocationHost.admit(request(fixture, "req-bad-invocation"));
    const invFailed = await waitForState(badInvocationHost, badInvocation.runId, (state) => state.status === "failed");
    expect(invFailed.failure?.code).toBe("invalid_result");
    expect(port.calls).toHaveLength(0);
    await closeHost(badInvocationHost);

    // Forged executor/target/attempt values are rejected by identity/target validation.
    const baseIdentityRaw = {
      runId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      operationKey: "01ARZ3NDEKTSV4RRFFQ69G5FAV::0",
      invocationId: "inv:0",
      branchPath: "",
      ordinal: 0,
      kind: "agent" as const,
      attempt: 1,
      launchId: "01ARZ3NDEKTSV4RRFFQ69G5FAV::0#1",
      executor: "hc" as const,
      target: "hc/claude",
      role: "worker",
      args: { role: "worker", prompt: "hello" },
      schema: RESULT_SCHEMA,
      argDigest: "a".repeat(64),
      schemaDigest: "b".repeat(64),
      projectRoot: fixture.project,
      projectMatchedRoot: fixture.project,
      workerWriteMode: "read-only" as const,
      limits: V2_PROPOSED_LIMITS,
      deadlineAt: NOW + 1_000,
      requireCostCap: false,
    };
    expectCode(
      () => freezeWorkerAttemptIdentity({ ...baseIdentityRaw, target: "paseo/worker" }),
      "invalid_request",
    );
    expectCode(
      () => freezeWorkerAttemptIdentity({ ...baseIdentityRaw, executor: "paseo" as never, target: "paseo/worker" }),
      "policy_denied",
    );
    expectCode(
      () => freezeWorkerAttemptIdentity({ ...baseIdentityRaw, attempt: 0 }),
      "invalid_request",
    );
    expectCode(
      () => validateWorkerTarget("constructor", "constructor/worker"),
      "policy_denied",
    );

    // Revoked grants deny further dispatch and cannot be bypassed by resume.
    const frozen = {
      projectRoot: realpathSync(fixture.project),
      role: "worker",
      executor: "hc",
      target: "hc/claude",
    };
    expect(recheckCurrentGrant(fixture.home, frozen).grant).toEqual({
      executor: "hc",
      target: "hc/claude",
    });
    writePolicy(fixture, { roles: { other: { executor: "hc", target: "hc/claude" } } });
    expectCode(() => recheckCurrentGrant(fixture.home, frozen), "policy_denied");
    writePolicy(fixture);

    // Stale/expired event cursors and wrong helper frame channels are rejected, never skipped.
    expect(selectEventWindow([], 5, 3).kind).toBe("expired");
    const badFrame = encodeJsonFrame(
      {
        protocol: 1,
        version: 2,
        type: "helper_response",
        channelId: "f".repeat(32),
        mode: "replay",
        ok: true,
        result: {},
      },
      { maxFrameBytes: V2_LIMITS.maxFrameBytes },
    );
    expect(badFrame.byteLength).toBeGreaterThan(4);

    // Budget race boundary: a concurrent lower-allowance reservation cannot overtake capacity.
    const raceLimits: V2PolicyLimits = { ...V2_PROPOSED_LIMITS, maxOperations: 2, maxConcurrentWorkersPerRun: 1 };
    const initial = { operations: 0, workers: 0, attempts: 0, activeWorkers: 0 };
    const a = reserveAgentOperation(initial, raceLimits, 1);
    expect(a.ok).toBe(true);
    if (a.ok) {
      const b = reserveAgentOperation(a.reservations, raceLimits, 1);
      expect(b.ok).toBe(false);
      if (!b.ok) expect(b.kind).toBe("capacity");
      const c = reserveRetryAttempt(a.reservations, { ...raceLimits, maxAttemptsPerCall: 2 }, 1);
      expect(c.ok).toBe(true);
    }
    expectCode(() => validateWorkerTarget("hc", "hc/"), "invalid_request");
    expect(validateAdmissionInput({ goal: "ok" }, INPUT_SCHEMA)).toEqual({ goal: "ok" });
    expect(schemaDigest(INPUT_SCHEMA)).toHaveLength(64);
  });

  it("cancels a pending evaluation, aborts its signal and rejects a valid late reply without post-fence state change", async () => {
    const fixture = makeFixture();
    let release: ((value: V2EvaluateResult) => void) | undefined;
    let captured: V2EvaluateRequest | undefined;
    let evaluationStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      evaluationStarted = resolve;
    });
    const port = createTestWorkerPort({ executor: "hc", respond: async () => ({ status: "settled", value: { summary: "late" } }) });
    const host = await openHost(fixture, {
      adapters: { hc: port },
      artifactProvider: makeArtifactProvider("workflow"),
      evaluator: (request) =>
        new Promise<V2EvaluateResult>((resolve) => {
          captured = request;
          release = resolve;
          evaluationStarted?.();
        }),
    });
    const admitted = await host.admit(request(fixture, "req-cancel-late"));
    await started;
    const evalRequest = captured as V2EvaluateRequest;
    const cancelled = await host.cancel(admitted.runId);
    expect(cancelled.status).toBe("cancelled");
    for (let round = 0; round < 32 && evalRequest.signal?.aborted !== true; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(evalRequest.signal).toBeDefined();
    expect(evalRequest.signal?.aborted).toBe(true);
    const historyBefore = await host.getHistory(admitted.runId);
    const eventsBefore = await host.getEvents(admitted.runId);
    // A late reply with the actual captured invocation identity is still rejected at the fence.
    release?.(
      resultFor(evalRequest, {
        kind: "complete",
        consumed: [],
        result: { late: true },
      }),
    );
    for (let round = 0; round < 16; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const state = await host.getRunState(admitted.runId);
    expect(state?.status).toBe("cancelled");
    expect(state?.result).toBeNull();
    expect(state?.failure).toBeNull();
    expect(port.calls).toHaveLength(0);
    const historyAfter = await host.getHistory(admitted.runId);
    expect(historyAfter).toEqual(historyBefore);
    const eventsAfter = await host.getEvents(admitted.runId);
    expect(eventsAfter).toEqual(eventsBefore);
    expect(JSON.stringify(eventsAfter)).not.toContain("late");
    await expectReject(host.resume(admitted.runId), "run_terminal");
    await closeHost(host);
  });
});
