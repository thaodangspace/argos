/**
 * Phase 9 process-free history tests: one authoritative pi-durable history document, atomic
 * dispatch/settlement, typed failure replay and rejection of changed history before dispatch.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  validateEventSequence,
  type ArtifactVersions,
} from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import {
  PINNED_COMPILER_VERSION,
  PINNED_SDK_VERSION,
} from "../../src/v2/evaluator/compiler.js";
import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import type {
  AdmittedRun,
  ArtifactProvider,
} from "../../src/v2/durable/admission.js";
import {
  V2Host,
  type V2Clock,
  type V2HostOptions,
} from "../../src/v2/durable/host.js";
import type { V2HistoryDocumentValue } from "../../src/v2/durable/documents.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import {
  decodeHelperResponseFrame,
  validateReplayOutcome,
  type ReplayConsumedEntry,
  type ReplayOutcome,
} from "../../src/v2/evaluator/bridge.js";
import { encodeJsonFrame } from "../../src/v2/json.js";
import { createArtifactEnvelope as makeEnvelope } from "../../src/v2/evaluator/artifact.js";
import { createTestWorkerPort, type TestWorkerPort } from "./fakes/worker.js";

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
  const base = mkdtempSync(join(tmpdir(), "argos-v2-phase9-history-"));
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
  } = {},
): void {
  const limits: Record<string, unknown> = { ...V2_PROPOSED_LIMITS };
  for (const key of Object.keys(overrides.limits ?? {})) limits[key] = overrides.limits?.[key];
  const policy = {
    version: 1,
    allowedProjectRoots: [fixture.project],
    roles: overrides.roles ?? { planner: PLANNER, reviewer: REVIEWER },
    workers: { trust: "trusted", write: "read-only" },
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
    return makeEnvelope({
      source,
      compiled: '"use strict";exports.default={};',
      inputSchema: INPUT_SCHEMA,
      versions: VERSIONS,
    });
  };
}

async function openWorkflowHost(
  fixture: Fixture,
  options: {
    readonly adapters?: V2HostOptions["adapters"];
    readonly evaluator: V2WorkflowEvaluator;
    readonly clock?: V2Clock;
    readonly provider?: ArtifactProvider;
    readonly hooks?: V2HostOptions["workflowHooks"];
    readonly engineVersions?: V2HostOptions["engineVersions"];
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
  });
  openHosts.add(host);
  return host;
}

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

async function waitForState(
  host: V2Host,
  runId: string,
  predicate: (state: { readonly status: string }) => boolean,
): Promise<NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>> {
  for (let attempt = 0; attempt < 4_000; attempt += 1) {
    const state = await host.getRunState(runId);
    if (state !== undefined && predicate(state)) return state;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("timed out waiting for run state");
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

function command(
  request: V2EvaluateRequest,
  ordinal: number,
  role: string,
  prompt: string,
  schema: unknown,
) {
  return {
    kind: "agent" as const,
    branchPath: "",
    ordinal,
    args: { role, prompt },
    schema,
  };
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

function outcomeResult(
  request: V2EvaluateRequest,
  outcome: ReplayOutcome,
): V2EvaluateResult {
  return {
    ok: true,
    invocationId: request.invocationId,
    runId: request.runId,
    runtimeVersion: VERSIONS.runtime,
    outcome,
  };
}

function sequentialEvaluator(
  calls: { readonly evaluate: V2EvaluateRequest[] } = { evaluate: [] },
): V2WorkflowEvaluator {
  return async (request: V2EvaluateRequest): Promise<V2EvaluateResult> => {
    calls.evaluate.push(request);
    const goal = (request.input as { goal: string }).goal;
    const entries = request.history;
    const first = entries.find((entry) => entry.branchPath === "" && entry.ordinal === 0);
    if (first === undefined) {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [command(request, 0, "planner", `Plan ${goal}`, PLAN_SCHEMA)],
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
    const second = entries.find((entry) => entry.branchPath === "" && entry.ordinal === 1);
    if (second === undefined) {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [traceOf(first)],
        pendingKeys: [],
        commands: [
          command(
            request,
            1,
            "reviewer",
            `Review ${plan.areas.join(",")} for ${goal}`,
            REVIEW_SCHEMA,
          ),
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

function sequentialPorts(options: {
  readonly plannerValue?: unknown;
  readonly reviewerValue?: unknown;
} = {}): {
  readonly planner: TestWorkerPort;
  readonly reviewer: TestWorkerPort;
  readonly adapters: Record<string, import("../../src/v2/adapters/port.js").WorkerPort>;
} {
  const planner = createTestWorkerPort({
    executor: "hc",
    respond: async () => ({
      status: "settled",
      value: (options.plannerValue ?? { areas: ["auth", "session"] }) as never,
    }),
  });
  const reviewer = createTestWorkerPort({
    executor: "paseo",
    respond: async () => ({
      status: "settled",
      value: (options.reviewerValue ?? { blocked: false, summary: "looks clear" }) as never,
    }),
  });
  return { planner, reviewer, adapters: { hc: planner, paseo: reviewer } };
}

function admittedRequest(fixture: Fixture, requestId = "req-sequential"): {
  readonly requestId: string;
  readonly source: string;
  readonly cwd: string;
  readonly input: { readonly goal: string };
} {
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

describe("v2 Phase 9 durable history", () => {
  it("runs two sequential effects from one transactional history and replays without relaunch", async () => {
    const fixture = makeFixture();
    const compiledSources: string[] = [];
    const evaluatorCalls = { evaluate: [] as V2EvaluateRequest[] };
    const ports = sequentialPorts();
    const provider = artifactProvider(compiledSources);
    const host = await openWorkflowHost(fixture, {
      adapters: ports.adapters,
      evaluator: sequentialEvaluator(evaluatorCalls),
      provider,
    });
    const admitted: AdmittedRun = await host.admit(admittedRequest(fixture));
    expect(admitted.status).toBe("queued");
    const state = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(state.status).toBe("completed");
    expect(state.result).toEqual({
      value: {
        plan: { areas: ["auth", "session"] },
        review: { blocked: false, summary: "looks clear" },
      },
    });
    expect(state.failure).toBeNull();
    expect(state.suspensionReason).toBeNull();
    expect(compiledSources).toEqual([SOURCE]);
    expect(ports.planner.calls).toHaveLength(1);
    expect(ports.reviewer.calls).toHaveLength(1);
    expect(ports.planner.calls[0]).toMatchObject({
      runId: admitted.runId,
      operationKey: `${admitted.runId}::0`,
      ordinal: 0,
      role: "planner",
      executor: "hc",
      target: "hc/planner",
      attempt: 1,
      launchId: `${admitted.runId}::0#1`,
    });
    expect(ports.reviewer.calls[0]).toMatchObject({
      runId: admitted.runId,
      operationKey: `${admitted.runId}::1`,
      ordinal: 1,
      role: "reviewer",
      executor: "paseo",
      target: "paseo/reviewer",
    });

    const history = await host.getHistory(admitted.runId);
    expect(history).toBeDefined();
    if (history === undefined) return;
    expect(history.version).toBe(1);
    expect(history.status).toBe("completed");
    expect(history.fence).toEqual({ cancelled: false, at: null });
    expect(history.suspension).toBeNull();
    expect(history.reservations).toEqual({
      operations: 2,
      workers: 2,
      attempts: 2,
      activeWorkers: 0,
    });
    expect(history.entries.map((entry) => [entry.key, entry.status])).toEqual([
      [`${admitted.runId}::0`, "settled"],
      [`${admitted.runId}::1`, "settled"],
    ]);
    expect(history.entries[0]?.result).toEqual({ areas: ["auth", "session"] });
    expect(history.entries[1]?.result).toEqual({ blocked: false, summary: "looks clear" });

    const events = await host.getEvents(admitted.runId);
    expect(validateEventSequence(events).map((event) => event.event.kind)).toEqual([
      "run_admitted",
      "run_started",
      "operation_intent",
      "operation_settled",
      "operation_intent",
      "operation_settled",
      "run_completed",
    ]);
    expect(events.map((event) => event.cursor)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const eventText = JSON.stringify(events);
    expect(eventText).not.toContain("Plan login flow");
    expect(eventText).not.toContain("looks clear");
    expect(eventText).not.toContain(SOURCE);

    const counts = await host.inspectCounts();
    expect(counts.tasks).toMatchObject({ total: 3, live: 0, root: 1 });
    expect(counts.tasks.byKind).toEqual([
      { kind: "argos.v2.operation", total: 2, live: 0 },
      { kind: "argos.v2.root", total: 1, live: 0 },
    ]);
    expect(await host.listRunIds()).toEqual([admitted.runId]);

    // Every evaluation got the frozen compiled bytes and replayed committed rows.
    expect(evaluatorCalls.evaluate.length).toBeGreaterThanOrEqual(3);
    expect(evaluatorCalls.evaluate.every((call) => call.compiled === '"use strict";exports.default={};')).toBe(true);
    expect(evaluatorCalls.evaluate[1]?.history[0]).toMatchObject({
      key: `${admitted.runId}::0`,
      status: "settled",
      result: { areas: ["auth", "session"] },
    });

    await closeHost(host);
    const reopenedPlanner = createTestWorkerPort({
      executor: "hc",
      respond: async () => ({ status: "settled", value: { areas: [] } }),
    });
    const reopenedReviewer = createTestWorkerPort({
      executor: "paseo",
      respond: async () => ({ status: "settled", value: { blocked: false, summary: "unused" } }),
    });
    const reopened = await openWorkflowHost(fixture, {
      adapters: { hc: reopenedPlanner, paseo: reopenedReviewer },
      evaluator: sequentialEvaluator(),
    });
    const reopenedState = await reopened.getRunState(admitted.runId);
    expect(reopenedState?.status).toBe("completed");
    expect(reopenedState?.result).toEqual(state.result);
    const reopenedHistory: V2HistoryDocumentValue | undefined = await reopened.getHistory(
      admitted.runId,
    );
    expect(reopenedHistory?.entries.map((entry) => entry.status)).toEqual(["settled", "settled"]);
    expect(reopenedPlanner.calls).toHaveLength(0);
    expect(reopenedReviewer.calls).toHaveLength(0);
    expect(await reopened.admit(admittedRequest(fixture))).toEqual({
      runId: admitted.runId,
      status: "completed",
    });
    expect(compiledSources).toEqual([SOURCE]);
  });

  it("stores a typed failure before replay and lets the workflow catch it on the next frontier", async () => {
    const fixture = makeFixture();
    const calls = { evaluate: [] as V2EvaluateRequest[] };
    const planner = createTestWorkerPort({
      executor: "hc",
      respond: async (_request, index) => {
        if (index === 0) {
          return {
            status: "failed",
            failure: { code: "operation_failed", message: "provider outage" },
          };
        }
        return { status: "settled", value: { areas: ["recovered"] } };
      },
    });
    const reviewer = createTestWorkerPort({
      executor: "paseo",
      respond: async () => ({
        status: "settled",
        value: { blocked: false, summary: "ok" },
      }),
    });
    const evaluator: V2WorkflowEvaluator = async (request) => {
      calls.evaluate.push(request);
      const goal = (request.input as { goal: string }).goal;
      const first = request.history.find((entry) => entry.ordinal === 0 && entry.branchPath === "");
      if (first === undefined) {
        return outcomeResult(request, {
          kind: "blocked",
          consumed: [],
          pendingKeys: [],
          commands: [command(request, 0, "planner", `Plan ${goal}`, PLAN_SCHEMA)],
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
        const second = request.history.find((entry) => entry.ordinal === 1);
        if (second === undefined) {
          return outcomeResult(request, {
            kind: "blocked",
            consumed: [traceOf(first)],
            pendingKeys: [],
            commands: [
              command(request, 1, "planner", `Recover ${goal}`, PLAN_SCHEMA),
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
            failure: second.failure ?? { code: "operation_failed", message: "retry failed" },
            consumed: [traceOf(first), traceOf(second)],
          });
        }
        return outcomeResult(request, {
          kind: "complete",
          consumed: [traceOf(first), traceOf(second)],
          result: {
            recovered: true,
            code: first.failure?.code ?? null,
            plan: second.result,
          },
        });
      }
      const second = request.history.find((entry) => entry.ordinal === 1);
      if (second === undefined) {
        return outcomeResult(request, {
          kind: "blocked",
          consumed: [traceOf(first)],
          pendingKeys: [],
          commands: [command(request, 1, "planner", `Continue ${goal}`, PLAN_SCHEMA)],
        });
      }
      return outcomeResult(request, {
        kind: "complete",
        consumed: [traceOf(first), traceOf(second)],
        result: { plan: second.result },
      });
    };
    const host = await openWorkflowHost(fixture, {
      adapters: { hc: planner, paseo: reviewer },
      evaluator,
    });
    const admitted = await host.admit(admittedRequest(fixture, "req-typed-failure"));
    const state = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(state.status).toBe("completed");
    expect(state.result).toEqual({
      value: { recovered: true, code: "operation_failed", plan: { areas: ["recovered"] } },
    });
    expect(planner.calls).toHaveLength(2);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries[0]).toMatchObject({
      status: "failed",
      failure: { code: "operation_failed", message: "provider outage" },
      result: null,
    });
    expect(history?.entries[1]).toMatchObject({ status: "settled" });
    const events = await host.getEvents(admitted.runId);
    expect(events.map((event) => event.event.kind)).toContain("operation_failed");
    expect(validateEventSequence(events)).toHaveLength(events.length);
  });

  it("rejects changed or missing historical consumption before releasing divergent work", async () => {
    const fixture = makeFixture();
    const ports = sequentialPorts();
    const evaluator: V2WorkflowEvaluator = async (request) => {
      const goal = (request.input as { goal: string }).goal;
      if (request.history.length === 0) {
        return outcomeResult(request, {
          kind: "blocked",
          consumed: [],
          pendingKeys: [],
          commands: [command(request, 0, "planner", `Plan ${goal}`, PLAN_SCHEMA)],
        });
      }
      // Changed return point: ignores the settled first operation and releases no new command.
      return outcomeResult(request, {
        kind: "complete",
        consumed: [],
        result: { hijacked: true },
      });
    };
    const host = await openWorkflowHost(fixture, {
      adapters: ports.adapters,
      evaluator,
    });
    const admitted = await host.admit(admittedRequest(fixture, "req-changed-history"));
    const state = await waitForState(host, admitted.runId, (value) =>
      value.status === "completed" || value.status === "failed",
    );
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("nondeterministic_workflow");
    expect(ports.planner.calls).toHaveLength(1);
    expect(ports.reviewer.calls).toHaveLength(0);
    const counts = await host.inspectCounts();
    expect(counts.tasks).toMatchObject({ total: 2, root: 1 });
    const events = await host.getEvents(admitted.runId);
    expect(events.filter((event) => event.event.kind === "operation_intent")).toHaveLength(1);
    expect(events[events.length - 1]?.event).toMatchObject({ kind: "run_failed" });
  });

  it("rejects duplicate command identities, non-agent commands and mismatched evaluator identity without dispatch", async () => {
    const cases: Array<{
      readonly requestId: string;
      readonly evaluator: V2WorkflowEvaluator;
      readonly expectedCode: string;
    }> = [
      {
        requestId: "req-duplicate-command",
        expectedCode: "nondeterministic_workflow",
        evaluator: async (request) =>
          outcomeResult(request, {
            kind: "blocked",
            consumed: [],
            pendingKeys: [],
            commands: [
              command(request, 0, "planner", "first", PLAN_SCHEMA),
              command(request, 0, "planner", "second", PLAN_SCHEMA),
            ],
          }),
      },
      {
        requestId: "req-invalid-gate-command",
        expectedCode: "invalid_command",
        evaluator: async (request) =>
          outcomeResult(request, {
            kind: "blocked",
            consumed: [],
            pendingKeys: [],
            commands: [
              {
                kind: "gate",
                branchPath: "",
                ordinal: 0,
                args: { question: "Continue?", choices: [] },
                schema: null,
              },
            ],
          }),
      },
      {
        requestId: "req-wrong-invocation",
        expectedCode: "invalid_result",
        evaluator: async (request) => ({
          ok: true,
          invocationId: "different-invocation",
          runId: request.runId,
          runtimeVersion: VERSIONS.runtime,
          outcome: {
            kind: "complete",
            consumed: [],
            result: { underCover: true },
          },
        }),
      },
      {
        requestId: "req-unknown-consumed",
        expectedCode: "nondeterministic_workflow",
        evaluator: async (request) =>
          outcomeResult(request, {
            kind: "complete",
            consumed: [
              {
                key: `${request.runId}::99`,
                branchPath: "",
                ordinal: 99,
                kind: "agent" as const,
                args: { role: "planner", prompt: "missing" },
                schema: PLAN_SCHEMA,
              },
            ],
            result: { bad: true },
          }),
      },
    ];
    for (const testCase of cases) {
      const fixture = makeFixture();
      const ports = sequentialPorts();
      const host = await openWorkflowHost(fixture, {
        adapters: ports.adapters,
        evaluator: testCase.evaluator,
      });
      const admitted = await host.admit(admittedRequest(fixture, testCase.requestId));
      const state = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(state.status, testCase.requestId).toBe("failed");
      expect(state.failure?.code, testCase.requestId).toBe(testCase.expectedCode);
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries, testCase.requestId).toHaveLength(0);
      expect(ports.planner.calls, testCase.requestId).toHaveLength(0);
      expect(
        (await host.inspectCounts()).tasks,
        testCase.requestId,
      ).toMatchObject({ total: 1, root: 1 });
      await closeHost(host);
    }
  });

  it("rejects reordered or skipped consumed history and multiple frontier commands before dispatch", async () => {
    {
      const fixture = makeFixture();
      const ports = sequentialPorts();
      const evaluator: V2WorkflowEvaluator = async (request) => {
        const goal = (request.input as { goal: string }).goal;
        const first = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 0);
        if (first === undefined) {
          return outcomeResult(request, {
            kind: "blocked",
            consumed: [],
            pendingKeys: [],
            commands: [command(request, 0, "planner", `Plan ${goal}`, PLAN_SCHEMA)],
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
        const second = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 1);
        if (second === undefined) {
          return outcomeResult(request, {
            kind: "blocked",
            consumed: [traceOf(first)],
            pendingKeys: [],
            commands: [command(request, 1, "reviewer", `Review ${goal}`, REVIEW_SCHEMA)],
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
        return outcomeResult(request, {
          kind: "complete",
          consumed: [traceOf(second), traceOf(first)],
          result: { reordered: true },
        });
      };
      const host = await openWorkflowHost(fixture, { adapters: ports.adapters, evaluator });
      const admitted = await host.admit(admittedRequest(fixture, "req-reordered-consumed"));
      const state = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(state.status).toBe("failed");
      expect(state.failure?.code).toBe("nondeterministic_workflow");
      expect(ports.planner.calls).toHaveLength(1);
      expect(ports.reviewer.calls).toHaveLength(1);
      expect((await host.inspectCounts()).tasks).toMatchObject({ total: 3, root: 1 });
      await closeHost(host);
    }
    const cases: Array<{
      readonly requestId: string;
      readonly expectedCode: string;
      readonly commands: readonly unknown[];
    }> = [
      {
        requestId: "req-skipped-ordinal",
        expectedCode: "nondeterministic_workflow",
        commands: [command(null as unknown as V2EvaluateRequest, 1, "planner", "skipped", PLAN_SCHEMA)],
      },
      {
        requestId: "req-multiple-frontier",
        expectedCode: "nondeterministic_workflow",
        commands: [
          command(null as unknown as V2EvaluateRequest, 0, "planner", "first", PLAN_SCHEMA),
          command(null as unknown as V2EvaluateRequest, 1, "reviewer", "second", REVIEW_SCHEMA),
        ],
      },
      {
        requestId: "req-altered-command-digest",
        expectedCode: "invalid_command",
        commands: [
          {
            ...command(null as unknown as V2EvaluateRequest, 0, "planner", "first", PLAN_SCHEMA),
            argDigest: "0".repeat(64),
          },
        ],
      },
    ];
    for (const testCase of cases) {
      const fixture = makeFixture();
      const ports = sequentialPorts();
      const evaluator: V2WorkflowEvaluator = async (request) =>
        outcomeResult(request, {
          kind: "blocked",
          consumed: [],
          pendingKeys: [],
          commands: testCase.commands as never,
        });
      const host = await openWorkflowHost(fixture, { adapters: ports.adapters, evaluator });
      const admitted = await host.admit(admittedRequest(fixture, testCase.requestId));
      const state = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(state.status, testCase.requestId).toBe("failed");
      expect(state.failure?.code, testCase.requestId).toBe(testCase.expectedCode);
      expect(ports.planner.calls, testCase.requestId).toHaveLength(0);
      expect(ports.reviewer.calls, testCase.requestId).toHaveLength(0);
      expect((await host.getHistory(admitted.runId))?.entries, testCase.requestId).toHaveLength(0);
      expect((await host.inspectCounts()).tasks, testCase.requestId).toMatchObject({ total: 1, root: 1 });
      await closeHost(host);
    }
  });

  it("rejects a replayed trace that differs in kind, arguments or schema at a frontier or terminal return", async () => {
    const sentinel = "LEAK_SENTINEL_REPLAYED_TRACE";
    const mutations: Array<{
      readonly label: string;
      readonly apply: (entry: V2EvaluateRequest["history"][number]) => ReplayConsumedEntry;
    }> = [
      { label: "kind", apply: (entry) => traceOf(entry, { kind: "gate" }) },
      {
        label: "arguments",
        apply: (entry) =>
          traceOf(entry, { args: { role: "planner", prompt: sentinel } }),
      },
      { label: "schema", apply: (entry) => traceOf(entry, { schema: { kind: "string" } }) },
    ];
    for (const mode of ["frontier", "terminal"] as const) {
      for (const mutation of mutations) {
        const fixture = makeFixture();
        const ports = sequentialPorts();
        const label = `${mode}-${mutation.label}`;
        const evaluator: V2WorkflowEvaluator = async (request) => {
          const goal = (request.input as { goal: string }).goal;
          const first = request.history.find(
            (entry) => entry.branchPath === "" && entry.ordinal === 0,
          );
          if (first === undefined) {
            return outcomeResult(request, {
              kind: "blocked",
              consumed: [],
              pendingKeys: [],
              commands: [command(request, 0, "planner", `Plan ${goal}`, PLAN_SCHEMA)],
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
          if (mode === "frontier") {
            return outcomeResult(request, {
              kind: "blocked",
              consumed: [mutation.apply(first)],
              pendingKeys: [],
              commands: [
                command(request, 1, "reviewer", `Review auth,session for ${goal}`, REVIEW_SCHEMA),
              ],
            });
          }
          const second = request.history.find(
            (entry) => entry.branchPath === "" && entry.ordinal === 1,
          );
          if (second === undefined) {
            return outcomeResult(request, {
              kind: "blocked",
              consumed: [traceOf(first)],
              pendingKeys: [],
              commands: [
                command(request, 1, "reviewer", `Review auth,session for ${goal}`, REVIEW_SCHEMA),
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
          return outcomeResult(request, {
            kind: "complete",
            consumed: [mutation.apply(first), traceOf(second)],
            result: { hijacked: true },
          });
        };
        const host = await openWorkflowHost(fixture, { adapters: ports.adapters, evaluator });
        const admitted = await host.admit(admittedRequest(fixture, `req-trace-${label}`));
        const state = await waitForState(host, admitted.runId, (value) =>
          value.status === "completed" || value.status === "failed",
        );
        expect(state.status, label).toBe("failed");
        expect(state.failure?.code, label).toBe("nondeterministic_workflow");
        expect(ports.planner.calls, label).toHaveLength(1);
        expect(ports.reviewer.calls, label).toHaveLength(mode === "terminal" ? 1 : 0);
        const history = await host.getHistory(admitted.runId);
        expect(history?.entries, label).toHaveLength(mode === "terminal" ? 2 : 1);
        expect(history?.failure?.code, label).toBe("nondeterministic_workflow");
        const events = await host.getEvents(admitted.runId);
        expect(events.filter((event) => event.event.kind === "operation_intent"), label).toHaveLength(
          mode === "terminal" ? 2 : 1,
        );
        expect((await host.inspectCounts()).tasks, label).toMatchObject({
          total: mode === "terminal" ? 3 : 2,
          root: 1,
        });
        const diagnostics = JSON.stringify(state) + JSON.stringify(events) + JSON.stringify(history?.failure);
        expect(diagnostics, label).not.toContain(sentinel);
        await closeHost(host);
      }
    }
  });

  it("rejects missing or incomplete replayed trace evidence without dispatch", async () => {
    const cases: Array<{
      readonly label: string;
      readonly consumed: (first: V2EvaluateRequest["history"][number]) => unknown;
    }> = [
      { label: "keys-only", consumed: (first) => [{ key: first.key, branchPath: "", ordinal: 0, kind: "agent" }] },
      { label: "missing-schema", consumed: (first) => [traceOf(first, { schema: null })] },
      { label: "missing-entry", consumed: () => [] },
    ];
    for (const testCase of cases) {
      const fixture = makeFixture();
      const ports = sequentialPorts();
      const evaluator: V2WorkflowEvaluator = async (request) => {
        const goal = (request.input as { goal: string }).goal;
        const first = request.history.find(
          (entry) => entry.branchPath === "" && entry.ordinal === 0,
        );
        if (first === undefined) {
          return outcomeResult(request, {
            kind: "blocked",
            consumed: [],
            pendingKeys: [],
            commands: [command(request, 0, "planner", `Plan ${goal}`, PLAN_SCHEMA)],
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
        return {
          ...outcomeResult(request, {
            kind: "blocked",
            consumed: testCase.consumed(first) as never,
            pendingKeys: [],
            commands: [command(request, 1, "reviewer", `Review auth,session for ${goal}`, REVIEW_SCHEMA)],
          }),
        } as V2EvaluateResult;
      };
      const host = await openWorkflowHost(fixture, { adapters: ports.adapters, evaluator });
      const admitted = await host.admit(admittedRequest(fixture, `req-trace-${testCase.label}`));
      const state = await waitForState(host, admitted.runId, (value) =>
        value.status === "completed" || value.status === "failed",
      );
      expect(state.status, testCase.label).toBe("failed");
      expect(state.failure?.code, testCase.label).toBe("nondeterministic_workflow");
      expect(ports.planner.calls, testCase.label).toHaveLength(1);
      expect(ports.reviewer.calls, testCase.label).toHaveLength(0);
      expect((await host.getHistory(admitted.runId))?.entries, testCase.label).toHaveLength(1);
      expect((await host.inspectCounts()).tasks, testCase.label).toMatchObject({ total: 2, root: 1 });
      const events = await host.getEvents(admitted.runId);
      expect(
        events.filter((event) => event.event.kind === "operation_intent"),
        testCase.label,
      ).toHaveLength(1);
      await closeHost(host);
    }
  });

  it("fails closed at the bridge boundary for malformed replayed trace frames", () => {
    const channelId = "a".repeat(32);
    const frameFor = (consumed: unknown) =>
      encodeJsonFrame({
        protocol: 1,
        version: 1,
        type: "helper_response",
        channelId,
        mode: "replay",
        ok: true,
        result: {
          invocationId: "inv-1",
          runId: "run-1",
          runtimeVersion: VERSIONS.runtime,
          outcome: { kind: "complete", result: {}, consumed },
        },
      });
    const expected = {
      channelId,
      mode: "replay" as const,
      invocationId: "inv-1",
      runId: "run-1",
    };
    for (const consumed of [
      ["run-1::0"],
      [{ key: "run-1::0", branchPath: "", ordinal: 0, kind: "agent" }],
    ]) {
      expect(() => decodeHelperResponseFrame(frameFor(consumed), expected)).toThrow(ArgosV2Error);
    }
    expect(() =>
      validateReplayOutcome({
        kind: "complete",
        consumed: [{ key: "run-1::0", branchPath: "", ordinal: 0, kind: "agent" }] as never,
        result: {},
      }),
    ).toThrowError(expect.objectContaining({ code: "nondeterministic_workflow" }));
  });


});
