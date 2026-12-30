/**
 * Issue #57 process-free tests for `--continue-from <runId>`: immutable source run, settled-prefix
 * reuse, per-branch parallel divergence, changed operation digests, refusal while active/unclean
 * or in a different project, current policy/limits, idempotency and public status projection.
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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
import type {
  ReplayCommandDraft,
  ReplayConsumedEntry,
  ReplayOutcome,
} from "../../src/v2/evaluator/bridge.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import { validateContinuationSource } from "../../src/v2/durable/continuation.js";
import { buildRunDetail } from "../../src/v2/rpc/summary.js";
import { createTestWorkerPort, type TestWorkerPort } from "./fakes/worker.js";
import type { CheckoutResolution } from "../../src/v2/platform/checkout.js";
import {
  COMMAND_ROUTING_IDENTITY,
  COMMAND_WORKER_CAPABILITIES,
} from "../../src/v2/adapters/command.js";
import type {
  WorkerAdoptionResult,
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
  WorkerAttemptOutcome,
  WorkerCleanupResult,
  WorkerLaunchResult,
  WorkerStatusResult,
} from "../../src/v2/adapters/port.js";

const NOW = 1_700_000_000_000;
const VERSIONS: ArtifactVersions = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: process.version,
};
const GOAL_SCHEMA = { kind: "object", shape: { goal: { kind: "string" } } } as const;
const AREAS_SCHEMA = {
  kind: "object",
  shape: { areas: { kind: "array", item: { kind: "string" }, max: 4 } },
} as const;
const SUMMARY_SCHEMA = {
  kind: "object",
  shape: { summary: { kind: "string" } },
} as const;
const TEXT_SCHEMA = { kind: "object", shape: { text: { kind: "string" } } } as const;
const SOURCE = "export default workflow({ input: z.object({ goal: z.string() }) });";

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
  readonly otherProject: string;
}

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "argos-v2-continue-"));
  tempDirs.push(base);
  const home = join(base, "v2home");
  const project = join(base, "project");
  const otherProject = join(base, "other-project");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  for (const dir of [project, otherProject]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(base, 0o700);
  const fx = { base, home, project, otherProject };
  writePolicy(fx);
  return fx;
}

function writePolicy(
  fixture: Fixture,
  overrides: {
    readonly roles?: Record<string, { readonly executor: string; readonly target: string }>;
    readonly limits?: Record<string, unknown>;
    readonly workers?: { readonly trust: string; readonly write: string };
    readonly commands?: Record<string, unknown>;
  } = {},
): void {
  const limits: Record<string, unknown> = { ...V2_PROPOSED_LIMITS };
  for (const key of Object.keys(overrides.limits ?? {})) limits[key] = overrides.limits?.[key];
  const policy = {
    version: 1,
    allowedProjectRoots: [fixture.project, fixture.otherProject],
    roles: overrides.roles ?? {
      planner: { executor: "hc", target: "hc/planner" },
      reviewer: { executor: "hc", target: "hc/reviewer" },
    },
    sessionTemplates: ["hc/planner"],
    workers: overrides.workers ?? { trust: "trusted", write: "shared-checkout" },
    approvals: { mode: "voluntary" },
    limits,
    ...(overrides.commands === undefined ? {} : { commands: overrides.commands }),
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
      compiled: JSON.stringify({ sourceLength: source.length }),
      inputSchema: GOAL_SCHEMA,
      versions: VERSIONS,
    });
  };
}

function gitCheckoutResolver(projectRoot: string): CheckoutResolution {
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
    readonly evaluator: V2WorkflowEvaluator;
    readonly adapters?: V2HostOptions["adapters"];
    readonly provider?: ArtifactProvider;
    readonly clock?: V2Clock;
    readonly commandAdapter?: WorkerAttemptAdapter;
  },
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    clock: options.clock ?? { now: () => NOW },
    authenticate: () => undefined,
    artifactProvider: options.provider ?? artifactProvider(),
    adapters: options.adapters ?? {},
    ...(options.commandAdapter === undefined
      ? {}
      : { commandAdapter: options.commandAdapter }),
    workflowEvaluator: options.evaluator,
    checkoutResolver: gitCheckoutResolver,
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
  for (let attempt = 0; attempt < 5_000; attempt += 1) {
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

function expectSyncReject(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ArgosV2Error);
  expect((thrown as ArgosV2Error).code).toBe(code);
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

function outcomeResult(request: V2EvaluateRequest, outcome: ReplayOutcome): V2EvaluateResult {
  return {
    ok: true,
    invocationId: request.invocationId,
    runId: request.runId,
    runtimeVersion: VERSIONS.runtime,
    outcome,
  };
}

interface StepSpec {
  readonly role: string;
  readonly prompt: (goal: string) => string;
  readonly schema: unknown;
  readonly write?: "shared-checkout";
  readonly session?: true;
  readonly cwd?: string;
}

interface SequentialScenario {
  readonly steps: readonly StepSpec[];
}

function sequentialEvaluator(
  getScenario: () => SequentialScenario,
): V2WorkflowEvaluator {
  return async (request) => {
    const scenario = getScenario();
    const goal = (request.input as { goal?: string }).goal ?? "";
    const consumed: ReplayConsumedEntry[] = [];
    for (let ordinal = 0; ordinal < scenario.steps.length; ordinal += 1) {
      const step = scenario.steps[ordinal] as StepSpec;
      const args: {
        role: string;
        prompt: string;
        write?: "shared-checkout";
        session?: true;
        cwd?: string;
      } = {
        role: step.role,
        prompt: step.prompt(goal),
      };
      if (step.write !== undefined) args.write = step.write;
      if (step.session === true) args.session = true;
      if (step.cwd !== undefined) args.cwd = step.cwd;
      const existing = request.history.find(
        (entry) => entry.branchPath === "" && entry.ordinal === ordinal,
      );
      if (existing === undefined) {
        return outcomeResult(request, {
          kind: "blocked",
          consumed,
          pendingKeys: [],
          commands: [
            { kind: "agent", branchPath: "", ordinal, args, schema: step.schema },
          ],
        });
      }
      consumed.push(traceOf(existing));
      if (existing.status === "pending") {
        return outcomeResult(request, {
          kind: "blocked",
          consumed,
          pendingKeys: [existing.key],
          commands: [],
        });
      }
      if (existing.status === "failed") {
        return outcomeResult(request, {
          kind: "operation_failure",
          consumed,
          failure: existing.failure ?? { code: "operation_failed", message: "failed" },
        });
      }
    }
    const last = request.history.find(
      (entry) => entry.branchPath === "" && entry.ordinal === scenario.steps.length - 1,
    );
    return outcomeResult(request, {
      kind: "complete",
      consumed,
      result: { last: last?.result ?? null },
    });
  };
}

interface BranchStepSpec {
  readonly prompt: (goal: string, previous: readonly unknown[]) => string;
  readonly schema: unknown;
}

interface ParallelScenario {
  readonly items: readonly unknown[];
  readonly branches: readonly (readonly BranchStepSpec[])[];
}

function parallelEvaluator(getScenario: () => ParallelScenario): V2WorkflowEvaluator {
  return async (request) => {
    const scenario = getScenario();
    const goal = (request.input as { goal?: string }).goal ?? "";
    const consumed: ReplayConsumedEntry[] = [];
    const commands: ReplayCommandDraft[] = [];
    const pendingKeys: string[] = [];
    let complete = true;
    const rootParallel = request.history.find(
      (entry) => entry.branchPath === "" && entry.ordinal === 0,
    );
    if (rootParallel === undefined) {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "parallel",
            branchPath: "",
            ordinal: 0,
            args: { items: [...scenario.items], concurrency: scenario.items.length },
            schema: null,
          },
        ],
      });
    }
    consumed.push(traceOf(rootParallel));
    for (let index = 0; index < scenario.items.length; index += 1) {
      const branchPath = `0.${String(index)}`;
      const steps = scenario.branches[index] ?? [];
      const previous: unknown[] = [];
      let branchBlocked = false;
      for (let ordinal = 0; ordinal < steps.length; ordinal += 1) {
        const step = steps[ordinal] as BranchStepSpec;
        const args = {
          role: "reviewer",
          prompt: step.prompt(goal, previous),
        };
        const existing = request.history.find(
          (entry) => entry.branchPath === branchPath && entry.ordinal === ordinal,
        );
        if (existing === undefined) {
          complete = false;
          commands.push({
            kind: "agent",
            branchPath,
            ordinal,
            args,
            schema: step.schema,
          });
          branchBlocked = true;
          break;
        }
        consumed.push(traceOf(existing));
        if (existing.status === "pending") {
          complete = false;
          pendingKeys.push(existing.key);
          branchBlocked = true;
          break;
        }
        if (existing.status === "failed") {
          return outcomeResult(request, {
            kind: "operation_failure",
            consumed,
            failure: existing.failure ?? { code: "operation_failed", message: "failed" },
          });
        }
        previous.push(existing.result);
      }
      if (!branchBlocked) {
        // All steps for this branch are settled.
      }
    }
    if (!complete) {
      return outcomeResult(request, {
        kind: "blocked",
        consumed,
        pendingKeys,
        commands,
      });
    }
    return outcomeResult(request, {
      kind: "complete",
      consumed,
      result: { branches: scenario.items.length },
    });
  };
}

function gateThenAgentEvaluator(
  getPrompt: () => string,
): V2WorkflowEvaluator {
  return async (request) => {
    const consumed: ReplayConsumedEntry[] = [];
    const gateArgs = {
      question: "Proceed?",
      choices: ["accept", "reject"],
      withComment: true as const,
    };
    const gate = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 0);
    if (gate === undefined) {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          { kind: "gate", branchPath: "", ordinal: 0, args: gateArgs, schema: null },
        ],
      });
    }
    consumed.push(traceOf(gate));
    if (gate.status === "pending") {
      return outcomeResult(request, {
        kind: "blocked",
        consumed,
        pendingKeys: [gate.key],
        commands: [],
      });
    }
    if (gate.status === "failed") {
      return outcomeResult(request, {
        kind: "operation_failure",
        consumed,
        failure: gate.failure ?? { code: "operation_failed", message: "gate failed" },
      });
    }
    const agent = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 1);
    const args = { role: "planner", prompt: getPrompt() };
    if (agent === undefined) {
      return outcomeResult(request, {
        kind: "blocked",
        consumed,
        pendingKeys: [],
        commands: [
          { kind: "agent", branchPath: "", ordinal: 1, args, schema: AREAS_SCHEMA },
        ],
      });
    }
    consumed.push(traceOf(agent));
    if (agent.status === "pending") {
      return outcomeResult(request, {
        kind: "blocked",
        consumed,
        pendingKeys: [agent.key],
        commands: [],
      });
    }
    return outcomeResult(request, {
      kind: "complete",
      consumed,
      result: { gate: gate.result, agent: agent.result },
    });
  };
}

function execEvaluator(command: string): V2WorkflowEvaluator {
  return async (request) => {
    const consumed: ReplayConsumedEntry[] = [];
    const existing = request.history.find(
      (entry) => entry.branchPath === "" && entry.ordinal === 0,
    );
    if (existing === undefined) {
      return outcomeResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "exec",
            branchPath: "",
            ordinal: 0,
            args: { command, args: [] },
            schema: null,
          },
        ],
      });
    }
    consumed.push(traceOf(existing));
    if (existing.status === "pending") {
      return outcomeResult(request, {
        kind: "blocked",
        consumed,
        pendingKeys: [existing.key],
        commands: [],
      });
    }
    if (existing.status === "failed") {
      return outcomeResult(request, {
        kind: "operation_failure",
        consumed,
        failure: existing.failure ?? { code: "operation_failed", message: "failed" },
      });
    }
    return outcomeResult(request, {
      kind: "complete",
      consumed,
      result: existing.result,
    });
  };
}

function createFakeCommandAdapter(
  respond?: (request: WorkerAttemptIdentity) => WorkerAttemptOutcome,
): { readonly adapter: WorkerAttemptAdapter; readonly launches: WorkerAttemptIdentity[] } {
  const launches: WorkerAttemptIdentity[] = [];
  let sequence = 0;
  const adapter: WorkerAttemptAdapter = {
    executor: "command",
    routingIdentity: COMMAND_ROUTING_IDENTITY,
    capabilities: COMMAND_WORKER_CAPABILITIES,
    async adopt(): Promise<WorkerAdoptionResult> {
      return { status: "uncertain", reason: "local command cannot be adopted" };
    },
    async launch(request: WorkerAttemptIdentity): Promise<WorkerLaunchResult> {
      launches.push(request);
      sequence += 1;
      return {
        status: "launched",
        handle: {
          address: `cmd-term-${String(sequence)}`,
          name: request.name,
          target: request.target,
          projectRoot: request.projectRoot,
        },
      };
    },
    async status(): Promise<WorkerStatusResult> {
      return {
        status: "terminal",
        exitCode: 0,
        signal: null,
        reason: null,
        protocolState: null,
        ok: true,
      };
    },
    async result(request: WorkerAttemptIdentity): Promise<WorkerAttemptOutcome> {
      if (respond !== undefined) return respond(request);
      return {
        status: "settled",
        value: {
          exitCode: 0,
          outputTail: `${(request.command?.argv ?? []).join(" ")}\n`,
          outputTruncated: false,
        },
      };
    },
    async cleanup(): Promise<WorkerCleanupResult> {
      return { status: "cleaned" };
    },
  };
  return { adapter, launches };
}

function makeWorkerPort(
  options: { readonly failPrompt?: string } = {},
): TestWorkerPort {
  return createTestWorkerPort({
    executor: "hc",
    respond: (request) => {
      const prompt =
        typeof request.args === "object" &&
        request.args !== null &&
        !Array.isArray(request.args) &&
        typeof (request.args as Record<string, unknown>)["prompt"] === "string"
          ? ((request.args as Record<string, unknown>)["prompt"] as string)
          : "";
      if (options.failPrompt !== undefined && prompt.includes(options.failPrompt)) {
        return {
          status: "failed",
          failure: { code: "invalid_output", message: "synthetic operation failure" },
          confirmed: true,
          retryable: false,
        };
      }
      if (
        request.schema.kind === "object" &&
        request.schema.shape["areas"] !== undefined
      ) {
        return { status: "settled", value: { areas: ["a"] } };
      }
      if (
        request.schema.kind === "object" &&
        request.schema.shape["text"] !== undefined
      ) {
        return { status: "settled", value: { text: "changed" } };
      }
      return { status: "settled", value: { summary: prompt.slice(0, 40) } };
    },
  });
}

function request(
  fixture: Fixture,
  requestId: string,
  overrides: {
    readonly cwd?: string;
    readonly input?: unknown;
    readonly continueFrom?: string;
  } = {},
) {
  return {
    requestId,
    source: SOURCE,
    cwd: overrides.cwd ?? fixture.project,
    input: overrides.input ?? { goal: "login" },
    ...(overrides.continueFrom === undefined ? {} : { continueFrom: overrides.continueFrom }),
  };
}

function ordinalLaunches(port: TestWorkerPort, runId: string): number[] {
  return port.calls.filter((call) => call.runId === runId).map((call) => call.ordinal);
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
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("issue #57 continue-from", () => {
  it("copies settled prefixes, reruns from the first changed operation per branch, and projects status", async () => {
    const fixture = makeFixture();
    const port = makeWorkerPort();
    let scenario: SequentialScenario = {
      steps: [
        { role: "planner", prompt: (goal) => `Plan ${goal}`, schema: AREAS_SCHEMA },
        { role: "reviewer", prompt: (goal) => `Review ${goal}`, schema: SUMMARY_SCHEMA },
        { role: "reviewer", prompt: (goal) => `Summarize ${goal}`, schema: SUMMARY_SCHEMA },
      ],
    };
    const provider = artifactProvider();
    const host = await openHost(fixture, {
      evaluator: sequentialEvaluator(() => scenario),
      adapters: { hc: port },
      provider,
    });
    const oldAdmitted = await host.admit(request(fixture, "old-run"));
    const oldState = await waitForState(host, oldAdmitted.runId, (state) => state.status === "completed");
    expect(oldState.status).toBe("completed");
    expect(ordinalLaunches(port, oldAdmitted.runId)).toEqual([0, 1, 2]);
    const oldHistoryBefore = await host.getHistory(oldAdmitted.runId);
    const oldRunBefore = await host.getRun(oldAdmitted.runId);

    // Identical source/input: every settled operation is copied and no worker starts.
    const sameAdmitted = await host.admit(
      request(fixture, "same-prefix", { continueFrom: oldAdmitted.runId }),
    );
    const sameState = await waitForState(host, sameAdmitted.runId, (state) => state.status === "completed");
    expect(sameState.status).toBe("completed");
    expect(ordinalLaunches(port, sameAdmitted.runId)).toEqual([]);
    const sameHistory = await host.getHistory(sameAdmitted.runId);
    expect(sameHistory?.entries.map((entry) => entry.copiedFromRunId)).toEqual([
      oldAdmitted.runId,
      oldAdmitted.runId,
      oldAdmitted.runId,
    ]);
    expect(sameHistory?.reservations).toEqual({
      operations: 3,
      workers: 3,
      attempts: 3,
      activeWorkers: 0,
    });
    expect(sameHistory?.entries.every((entry) => entry.childTaskId === null)).toBe(true);

    // Public status shows the continued run and which operations were copied from where.
    const inspected = await host.inspectRun(sameAdmitted.runId);
    const detail = buildRunDetail(
      inspected.run as NonNullable<typeof inspected.run>,
      inspected.state,
      inspected.history,
      inspected.gates,
      inspected.checkout,
      NOW,
    );
    expect(detail.continueFromRunId).toBe(oldAdmitted.runId);
    expect(detail.operations?.map((operation) => operation.copiedFromRunId)).toEqual([
      oldAdmitted.runId,
      oldAdmitted.runId,
      oldAdmitted.runId,
    ]);
    expect(JSON.stringify(detail)).not.toContain("Plan login");

    // Changed prompt at step 1: step 0 is copied, steps 1 and 2 run anew.
    scenario = {
      steps: [
        scenario.steps[0] as StepSpec,
        { role: "reviewer", prompt: (goal) => `Review changed ${goal}`, schema: SUMMARY_SCHEMA },
        { role: "reviewer", prompt: (goal) => `Summarize ${goal}`, schema: SUMMARY_SCHEMA },
      ],
    };
    const promptRun = await host.admit(
      request(fixture, "changed-prompt", { continueFrom: oldAdmitted.runId }),
    );
    await waitForState(host, promptRun.runId, (state) => state.status === "completed");
    expect(ordinalLaunches(port, promptRun.runId)).toEqual([1, 2]);
    const promptHistory = await host.getHistory(promptRun.runId);
    expect(promptHistory?.entries.map((entry) => entry.copiedFromRunId)).toEqual([
      oldAdmitted.runId,
      undefined,
      undefined,
    ]);

    // Role, schema, write mode and input changes that reach an operation make it rerun too.
    const variants: Array<{
      readonly label: string;
      readonly scenario: SequentialScenario;
      readonly input?: unknown;
      readonly expected: number[];
    }> = [
      {
        label: "role",
        scenario: {
          steps: [
            scenario.steps[0] as StepSpec,
            { role: "planner", prompt: (goal) => `Review ${goal}`, schema: SUMMARY_SCHEMA },
            { role: "reviewer", prompt: (goal) => `Summarize ${goal}`, schema: SUMMARY_SCHEMA },
          ],
        },
        expected: [1, 2],
      },
      {
        label: "schema",
        scenario: {
          steps: [
            scenario.steps[0] as StepSpec,
            { role: "reviewer", prompt: (goal) => `Review ${goal}`, schema: TEXT_SCHEMA },
            { role: "reviewer", prompt: (goal) => `Summarize ${goal}`, schema: SUMMARY_SCHEMA },
          ],
        },
        expected: [1, 2],
      },
      {
        label: "write-mode",
        scenario: {
          steps: [
            scenario.steps[0] as StepSpec,
            {
              role: "reviewer",
              prompt: (goal) => `Review ${goal}`,
              schema: SUMMARY_SCHEMA,
              write: "shared-checkout",
            },
            { role: "reviewer", prompt: (goal) => `Summarize ${goal}`, schema: SUMMARY_SCHEMA },
          ],
        },
        expected: [1, 2],
      },
      {
        label: "input",
        scenario,
        input: { goal: "billing" },
        expected: [0, 1, 2],
      },
    ];
    for (const variant of variants) {
      scenario = variant.scenario;
      const admitted = await host.admit(
        request(fixture, `variant-${variant.label}`, {
          continueFrom: oldAdmitted.runId,
          ...(variant.input === undefined ? {} : { input: variant.input }),
        }),
      );
      await waitForState(host, admitted.runId, (state) => state.status === "completed");
      expect(ordinalLaunches(port, admitted.runId), variant.label).toEqual(variant.expected);
    }

    // The source run is immutable: source, history and terminal state never changed.
    expect(await host.getHistory(oldAdmitted.runId)).toEqual(oldHistoryBefore);
    expect(await host.getRun(oldAdmitted.runId)).toEqual(oldRunBefore);
    expect((await host.getArtifact(oldRunBefore?.artifactDigest ?? ""))?.source.content).toBe(SOURCE);
  });

  it("reuses per-branch prefixes in parallel and reruns the suffix after a branch difference", async () => {
    const fixture = makeFixture();
    const port = makeWorkerPort();
    let scenario: ParallelScenario = {
      items: ["a", "b"],
      branches: [
        [
          { prompt: (_goal, prev) => `A0 ${String(prev.length)}`, schema: SUMMARY_SCHEMA },
          { prompt: () => "A1 constant", schema: SUMMARY_SCHEMA },
        ],
        [
          { prompt: (_goal, prev) => `B0 ${String(prev.length)}`, schema: SUMMARY_SCHEMA },
          { prompt: () => "B1 constant", schema: SUMMARY_SCHEMA },
        ],
      ],
    };
    const host = await openHost(fixture, {
      evaluator: parallelEvaluator(() => scenario),
      adapters: { hc: port },
    });
    const oldAdmitted = await host.admit(request(fixture, "parallel-old"));
    await waitForState(host, oldAdmitted.runId, (state) => state.status === "completed");
    expect(port.calls.filter((call) => call.runId === oldAdmitted.runId)).toHaveLength(4);

    // Change only branch 0's first operation: branch 1 keeps its whole prefix.
    scenario = {
      items: ["a", "b"],
      branches: [
        [
          { prompt: () => "A0 changed", schema: SUMMARY_SCHEMA },
          { prompt: () => "A1 constant", schema: SUMMARY_SCHEMA },
        ],
        scenario.branches[1] as readonly BranchStepSpec[],
      ],
    };
    const admitted = await host.admit(
      request(fixture, "parallel-continue", { continueFrom: oldAdmitted.runId }),
    );
    await waitForState(host, admitted.runId, (state) => state.status === "completed");
    const launches = port.calls.filter((call) => call.runId === admitted.runId);
    expect(launches.map((call) => `${call.branchPath}:${String(call.ordinal)}`)).toEqual([
      "0.0:0",
      "0.0:1",
    ]);
    const history = await host.getHistory(admitted.runId);
    const copied = new Map(
      (history?.entries ?? []).map((entry) => [
        `${entry.branchPath}:${String(entry.ordinal)}`,
        entry.copiedFromRunId,
      ]),
    );
    expect(copied.get(":0")).toBe(oldAdmitted.runId);
    expect(copied.get("0.1:0")).toBe(oldAdmitted.runId);
    expect(copied.get("0.1:1")).toBe(oldAdmitted.runId);
    expect(copied.get("0.0:0")).toBeUndefined();
    expect(copied.get("0.0:1")).toBeUndefined();
  });

  it("copies settled gate decisions with private comments without leaking them into status", async () => {
    const fixture = makeFixture();
    const port = makeWorkerPort();
    let prompt = "Plan login";
    const host = await openHost(fixture, {
      evaluator: gateThenAgentEvaluator(() => prompt),
      adapters: { hc: port },
    });
    const oldAdmitted = await host.admit(request(fixture, "gate-old"));
    let pendingGateId: string | undefined;
    for (let attempt = 0; attempt < 2_000; attempt += 1) {
      const gates = await host.listGates(oldAdmitted.runId);
      if (gates[0] !== undefined) {
        pendingGateId = gates[0].gateId;
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(pendingGateId).toBeDefined();
    await host.decideGate(oldAdmitted.runId, pendingGateId as string, "accept", {
      comment: "private operator comment",
      clientRequestId: "gate-old-decision",
    });
    await waitForState(host, oldAdmitted.runId, (state) => state.status === "completed");

    prompt = "Plan changed";
    const admitted = await host.admit(
      request(fixture, "gate-continue", { continueFrom: oldAdmitted.runId }),
    );
    await waitForState(host, admitted.runId, (state) => state.status === "completed");
    expect(ordinalLaunches(port, admitted.runId)).toEqual([1]);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries.map((entry) => entry.copiedFromRunId)).toEqual([
      oldAdmitted.runId,
      undefined,
    ]);
    expect(history?.entries[0]?.result).toEqual({
      choice: "accept",
      comment: "private operator comment",
    });
    expect(await host.listGates(admitted.runId)).toEqual([]);
    const inspected = await host.inspectRun(admitted.runId);
    const detail = buildRunDetail(
      inspected.run as NonNullable<typeof inspected.run>,
      inspected.state,
      inspected.history,
      inspected.gates,
      inspected.checkout,
      NOW,
    );
    expect(detail.operations?.[0]?.copiedFromRunId).toBe(oldAdmitted.runId);
    expect(JSON.stringify(detail)).not.toContain("private operator comment");
  });

  it("refuses active or unclean sources and different projects; validates held/unresolved records", async () => {
    const fixture = makeFixture();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const port = createTestWorkerPort({
      executor: "hc",
      beforeEffect: async (request) => {
        if (String((request.args as Record<string, unknown>)["prompt"]).includes("block")) {
          await gate;
        }
      },
      respond: () => ({ status: "settled", value: { areas: ["a"] } }),
    });
    let scenario: SequentialScenario = {
      steps: [{ role: "planner", prompt: () => "block", schema: AREAS_SCHEMA }],
    };
    const host = await openHost(fixture, {
      evaluator: sequentialEvaluator(() => scenario),
      adapters: { hc: port },
    });
    const active = await host.admit(request(fixture, "active-old"));
    await waitForState(host, active.runId, (state) => state.status === "running");
    await expectReject(
      host.admit(request(fixture, "from-active", { continueFrom: active.runId })),
      "run_active",
    );
    await expectReject(
      host.admit(
        request(fixture, "from-missing", { continueFrom: "missing-run-id" }),
      ),
      "run_unknown",
    );
    release?.();
    await waitForState(host, active.runId, (state) => state.status === "completed");

    await expectReject(
      host.admit(
        request(fixture, "from-other-project", {
          cwd: fixture.otherProject,
          continueFrom: active.runId,
        }),
      ),
      "project_not_allowed",
    );

    // Pure source validation refuses unresolved workers, active workers and held checkouts.
    const oldRun = await host.getRun(active.runId);
    const oldHistory = await host.getHistory(active.runId);
    const baseInput = {
      oldRunId: active.runId,
      oldRunRaw: oldRun,
      oldHistoryRaw: oldHistory,
      capacityRaw: { queue: [], checkoutLeases: {} },
      newProjectRoot: oldRun?.projectRoot ?? fixture.project,
      ...(oldRun?.checkout === undefined ? {} : { newCheckout: oldRun.checkout }),
    };
    expect(() => validateContinuationSource(baseInput)).not.toThrow();
    expectSyncReject(
      () =>
        validateContinuationSource({
          ...baseInput,
          oldHistoryRaw: {
            ...(oldHistory as object),
            unresolvedWorkers: [
              {
                launchId: "l",
                operationKey: "k",
                attempt: 1,
                executor: "hc",
                target: "hc/x",
                projectRoot: fixture.project,
                name: "n",
                handle: null,
                reason: "unresolved",
                at: 1,
              },
            ],
          },
        }),
      "run_active",
    );
    expectSyncReject(
      () =>
        validateContinuationSource({
          ...baseInput,
          oldHistoryRaw: {
            ...(oldHistory as object),
            reservations: { operations: 1, workers: 1, attempts: 1, activeWorkers: 1 },
          },
        }),
      "run_active",
    );
    expectSyncReject(
      () =>
        validateContinuationSource({
          ...baseInput,
          capacityRaw: { queue: [], checkoutLeases: { l: { runId: active.runId } } },
        }),
      "run_active",
    );
    expectSyncReject(
      () =>
        validateContinuationSource({
          ...baseInput,
          oldHistoryRaw: {
            ...(oldHistory as object),
            workerAttempts: [
              {
                launchId: "l",
                operationKey: "k",
                invocationId: "i",
                branchPath: "",
                ordinal: 0,
                attempt: 1,
                executor: "hc",
                target: "hc/x",
                role: "planner",
                projectRoot: fixture.project,
                projectMatchedRoot: fixture.project,
                workerWriteMode: "read-only",
                exclusiveCheckout: false,
                checkoutHeld: true,
                name: "n",
                labels: { a: "b" },
                phase: "settled",
                crossed: true,
                routingDigest: null,
                handle: null,
                failure: null,
                retryEligible: false,
                cleanup: "done",
                cleanupReason: null,
                startedAt: 1,
                updatedAt: 1,
              },
            ],
          },
        }),
      "run_active",
    );
  });

  it("does not copy failed operations, enforces current policy/own limits, and keeps idempotency", async () => {
    const fixture = makeFixture();
    const port = makeWorkerPort({ failPrompt: "Fail me" });
    let scenario: SequentialScenario = {
      steps: [
        { role: "planner", prompt: (goal) => `Plan ${goal}`, schema: AREAS_SCHEMA },
        { role: "reviewer", prompt: () => "Fail me", schema: SUMMARY_SCHEMA },
      ],
    };
    const provider = artifactProvider();
    const host = await openHost(fixture, {
      evaluator: sequentialEvaluator(() => scenario),
      adapters: { hc: port },
      provider,
    });
    writePolicy(fixture, { limits: { maxAttemptsPerCall: 1 } });
    const failedOld = await host.admit(request(fixture, "failed-old"));
    const failedState = await waitForState(host, failedOld.runId, (state) => state.status === "failed");
    expect(failedState.status).toBe("failed");
    expect(ordinalLaunches(port, failedOld.runId)).toEqual([0, 1]);
    const failedHistory = await host.getHistory(failedOld.runId);
    expect(failedHistory?.entries.map((entry) => entry.status)).toEqual(["settled", "failed"]);

    // Failed operation is not copied; earlier settled prefix is still reusable.
    await closeHost(host);
    const port2 = makeWorkerPort();
    // Reopen with a succeeding worker and the same home so old run remains visible.
    const host2 = await openHost(fixture, {
      evaluator: sequentialEvaluator(() => scenario),
      adapters: { hc: port2 },
      provider,
    });
    const recovered = await host2.admit(
      request(fixture, "recovered-from-failed", { continueFrom: failedOld.runId }),
    );
    const recoveredState = await waitForState(host2, recovered.runId, (state) =>
      state.status === "completed" || state.status === "failed",
    );
    expect(recoveredState.status).toBe("completed");
    expect(ordinalLaunches(port2, recovered.runId)).toEqual([1]);
    const recoveredHistory = await host2.getHistory(recovered.runId);
    expect(recoveredHistory?.entries.map((entry) => entry.copiedFromRunId)).toEqual([
      failedOld.runId,
      undefined,
    ]);

    // Idempotent replay returns the same run and does not recompile; changed continueFrom conflicts.
    const compileCount = provider.length;
    const replay = await host2.admit(
      request(fixture, "recovered-from-failed", { continueFrom: failedOld.runId }),
    );
    expect(replay.runId).toBe(recovered.runId);
    expect(provider.length).toBe(compileCount);
    await expectReject(
      host2.admit(
        request(fixture, "recovered-from-failed", { continueFrom: failedOld.runId, input: { goal: "other" } }),
      ),
      "request_conflict",
    );

    // New run limits are enforced: copied prefix consumes the new run's own operation budget.
    writePolicy(fixture, { limits: { maxOperations: 1 } });
    const limited = await host2.admit(
      request(fixture, "limited-run", { continueFrom: recovered.runId }),
    );
    const limitedState = await waitForState(host2, limited.runId, (state) =>
      state.status === "failed",
    );
    expect(limitedState.status).toBe("failed");
    expect(limitedState.failure?.code).toBe("operation_limit");
    expect(ordinalLaunches(port2, limited.runId)).toEqual([]);

    // Current policy is rechecked: removing reviewer lets planner copy but fails before dispatch.
    writePolicy(fixture, {
      roles: { planner: { executor: "hc", target: "hc/planner" } },
    });
    const revoked = await host2.admit(
      request(fixture, "revoked-current", { continueFrom: recovered.runId }),
    );
    const revokedState = await waitForState(host2, revoked.runId, (state) =>
      state.status === "failed",
    );
    expect(revokedState.status).toBe("failed");
    expect(revokedState.failure?.code).toBe("policy_denied");
    expect(ordinalLaunches(port2, revoked.runId)).toEqual([]);
    const revokedHistory = await host2.getHistory(revoked.runId);
    expect(revokedHistory?.entries.map((entry) => entry.copiedFromRunId)).toEqual([
      recovered.runId,
    ]);
  });

  it("does not copy an explicit-cwd result after its symlink retargets to another allowed tree", async () => {
    const fixture = makeFixture();
    const alias = join(fixture.base, "call-link");
    symlinkSync(fixture.project, alias);
    const port = makeWorkerPort();
    const scenario: SequentialScenario = {
      steps: [
        {
          role: "planner",
          prompt: (goal) => `Plan ${goal}`,
          schema: AREAS_SCHEMA,
          cwd: alias,
        },
      ],
    };
    const host = await openHost(fixture, {
      evaluator: sequentialEvaluator(() => scenario),
      adapters: { hc: port },
    });
    const oldAdmitted = await host.admit(request(fixture, "cwd-old"));
    await waitForState(host, oldAdmitted.runId, (state) => state.status === "completed");
    expect(ordinalLaunches(port, oldAdmitted.runId)).toEqual([0]);
    expect((await host.getHistory(oldAdmitted.runId))?.entries[0]?.projectRoot).toBe(
      realpathSync(fixture.project),
    );

    unlinkSync(alias);
    symlinkSync(fixture.otherProject, alias);
    const admitted = await host.admit(
      request(fixture, "cwd-continue", { continueFrom: oldAdmitted.runId }),
    );
    await waitForState(host, admitted.runId, (state) => state.status === "completed");
    expect(ordinalLaunches(port, admitted.runId)).toEqual([0]);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries[0]?.copiedFromRunId).toBeUndefined();
    expect(history?.entries[0]?.projectRoot).toBe(realpathSync(fixture.otherProject));
    expect(history?.entries[0]?.checkout?.key).toBe(realpathSync(fixture.otherProject));
  });

  it("reruns a copied exec operation when the frozen fixed argv changes", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, {
      commands: { echo: { argv: ["/bin/echo", "old"], timeoutMs: 1_000 } },
    });
    const command = createFakeCommandAdapter();
    const host = await openHost(fixture, {
      evaluator: execEvaluator("echo"),
      commandAdapter: command.adapter,
    });
    const oldAdmitted = await host.admit(request(fixture, "exec-old"));
    await waitForState(host, oldAdmitted.runId, (state) => state.status === "completed");
    expect(
      (await host.getHistory(oldAdmitted.runId))?.entries[0]?.result,
    ).toEqual({ exitCode: 0, outputTail: "/bin/echo old\n", outputTruncated: false });

    writePolicy(fixture, {
      commands: { echo: { argv: ["/bin/echo", "new"], timeoutMs: 1_000 } },
    });
    const admitted = await host.admit(
      request(fixture, "exec-continue", { continueFrom: oldAdmitted.runId }),
    );
    await waitForState(host, admitted.runId, (state) => state.status === "completed");
    const launches = command.launches.filter((launch) => launch.runId === admitted.runId);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.command?.argv).toEqual(["/bin/echo", "new"]);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries[0]?.copiedFromRunId).toBeUndefined();
    expect(history?.entries[0]?.result).toEqual({
      exitCode: 0,
      outputTail: "/bin/echo new\n",
      outputTruncated: false,
    });
  });

  it("does not copy agent results that exceed tightened effective maxResultBytes", async () => {
    const fixture = makeFixture();
    const big = "x".repeat(200);
    const port = createTestWorkerPort({
      executor: "hc",
      respond: () => ({ status: "settled", value: { summary: big } }),
    });
    const scenario: SequentialScenario = {
      steps: [{ role: "planner", prompt: () => "Plan", schema: SUMMARY_SCHEMA }],
    };
    const host = await openHost(fixture, {
      evaluator: sequentialEvaluator(() => scenario),
      adapters: { hc: port },
    });
    const oldAdmitted = await host.admit(request(fixture, "result-agent-old"));
    await waitForState(host, oldAdmitted.runId, (state) => state.status === "completed");

    writePolicy(fixture, { limits: { maxResultBytes: 64 } });
    const admitted = await host.admit(
      request(fixture, "result-agent-continue", { continueFrom: oldAdmitted.runId }),
    );
    const state = await waitForState(host, admitted.runId, (candidate) =>
      candidate.status === "failed" || candidate.status === "completed",
    );
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("json_too_large");
    expect(ordinalLaunches(port, admitted.runId)).toEqual([0]);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries.some((entry) => entry.copiedFromRunId !== undefined)).toBe(false);
  });

  it("does not copy exec results that exceed tightened effective maxResultBytes", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, {
      commands: { echo: { argv: ["/bin/echo", "big"], timeoutMs: 1_000 } },
    });
    const command = createFakeCommandAdapter(() => ({
      status: "settled",
      value: { exitCode: 0, outputTail: "y".repeat(200), outputTruncated: false },
    }));
    const host = await openHost(fixture, {
      evaluator: execEvaluator("echo"),
      commandAdapter: command.adapter,
    });
    const oldAdmitted = await host.admit(request(fixture, "result-exec-old"));
    await waitForState(host, oldAdmitted.runId, (state) => state.status === "completed");

    writePolicy(fixture, {
      limits: { maxResultBytes: 64 },
      commands: { echo: { argv: ["/bin/echo", "big"], timeoutMs: 1_000 } },
    });
    const admitted = await host.admit(
      request(fixture, "result-exec-continue", { continueFrom: oldAdmitted.runId }),
    );
    const state = await waitForState(host, admitted.runId, (candidate) =>
      candidate.status === "failed" || candidate.status === "completed",
    );
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("invalid_result");
    expect(command.launches.filter((launch) => launch.runId === admitted.runId)).toHaveLength(1);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries.some((entry) => entry.copiedFromRunId !== undefined)).toBe(false);
  });

  it("reevaluates newly settled copied prefixes before waiting on an unrelated parallel gate", async () => {
    const fixture = makeFixture();
    const port = makeWorkerPort();
    let mode: "old" | "new" = "old";
    const evaluator: V2WorkflowEvaluator = async (request) => {
      const consumed = request.history.map(traceOf);
      const container = request.history.find(
        (entry) => entry.branchPath === "" && entry.ordinal === 0,
      );
      if (container === undefined) {
        return outcomeResult(request, {
          kind: "blocked",
          consumed: [],
          pendingKeys: [],
          commands: [
            {
              kind: "parallel",
              branchPath: "",
              ordinal: 0,
              args: { items: ["work", "gate", "wake"], concurrency: 3 } as never,
              schema: null,
            },
          ],
        });
      }
      const pendingKeys = request.history
        .filter((entry) => entry.kind !== "parallel" && entry.status === "pending")
        .map((entry) => entry.key);
      const a0 = request.history.find(
        (entry) => entry.branchPath === "0.0" && entry.ordinal === 0,
      );
      const a1 = request.history.find(
        (entry) => entry.branchPath === "0.0" && entry.ordinal === 1,
      );
      const branchOne = request.history.find(
        (entry) => entry.branchPath === "0.1" && entry.ordinal === 0,
      );
      const wake = request.history.find(
        (entry) => entry.branchPath === "0.2" && entry.ordinal === 0,
      );
      const commands: Extract<ReplayOutcome, { kind: "blocked" }>["commands"] = [];
      if (mode === "old") {
        if (a0 === undefined) {
          commands.push({
            kind: "agent",
            branchPath: "0.0",
            ordinal: 0,
            args: { role: "reviewer", prompt: "A0" },
            schema: SUMMARY_SCHEMA as never,
          });
        }
        if (branchOne === undefined) {
          commands.push({
            kind: "agent",
            branchPath: "0.1",
            ordinal: 0,
            args: { role: "reviewer", prompt: "B0" },
            schema: SUMMARY_SCHEMA as never,
          });
        }
        if (commands.length > 0 || pendingKeys.length > 0) {
          return outcomeResult(request, { kind: "blocked", consumed, pendingKeys, commands });
        }
        return outcomeResult(request, { kind: "complete", consumed, result: { old: true } });
      }
      if (branchOne === undefined) {
        commands.push({
          kind: "gate",
          branchPath: "0.1",
          ordinal: 0,
          args: { question: "Approve the follow-up?", choices: ["accept", "reject"] },
          schema: null,
        });
        if (wake === undefined) {
          commands.push({
            kind: "agent",
            branchPath: "0.2",
            ordinal: 0,
            args: { role: "reviewer", prompt: "Wake sibling" },
            schema: SUMMARY_SCHEMA as never,
          });
        }
        return outcomeResult(request, { kind: "blocked", consumed, pendingKeys, commands });
      }
      if (wake === undefined || wake.status === "pending") {
        return outcomeResult(request, {
          kind: "blocked",
          consumed,
          pendingKeys,
          commands: [],
        });
      }
      if (a0 === undefined) {
        return outcomeResult(request, {
          kind: "blocked",
          consumed,
          pendingKeys,
          commands: [
            {
              kind: "agent",
              branchPath: "0.0",
              ordinal: 0,
              args: { role: "reviewer", prompt: "A0" },
              schema: SUMMARY_SCHEMA as never,
            },
          ],
        });
      }
      if (a1 === undefined) {
        return outcomeResult(request, {
          kind: "blocked",
          consumed,
          pendingKeys,
          commands: [
            {
              kind: "agent",
              branchPath: "0.0",
              ordinal: 1,
              args: { role: "reviewer", prompt: "A1 follow-up" },
              schema: SUMMARY_SCHEMA as never,
            },
          ],
        });
      }
      if (branchOne.status === "pending") {
        return outcomeResult(request, {
          kind: "blocked",
          consumed,
          pendingKeys: [branchOne.key],
          commands: [],
        });
      }
      if (branchOne.status === "failed") {
        return outcomeResult(request, {
          kind: "operation_failure",
          consumed,
          failure: branchOne.failure ?? { code: "operation_failed", message: "gate failed" },
        });
      }
      return outcomeResult(request, {
        kind: "complete",
        consumed,
        result: { gate: branchOne.result, followUp: a1.result },
      });
    };
    const host = await openHost(fixture, {
      evaluator,
      adapters: { hc: port },
    });
    const oldAdmitted = await host.admit(request(fixture, "mixed-old"));
    await waitForState(host, oldAdmitted.runId, (state) => state.status === "completed");
    expect(port.calls.filter((call) => call.runId === oldAdmitted.runId)).toHaveLength(2);

    mode = "new";
    const admitted = await host.admit(
      request(fixture, "mixed-continue", { continueFrom: oldAdmitted.runId }),
    );
    let gateId: string | undefined;
    let history = await host.getHistory(admitted.runId);
    const followUp = history?.entries.find(
      (entry) => entry.branchPath === "0.0" && entry.ordinal === 1,
    );
    for (let attempt = 0; attempt < 5_000; attempt += 1) {
      const gates = await host.listGates(admitted.runId);
      if (gates[0] !== undefined) gateId = gates[0].gateId;
      history = await host.getHistory(admitted.runId);
      const settledFollowUp = history?.entries.find(
        (entry) =>
          entry.branchPath === "0.0" &&
          entry.ordinal === 1 &&
          entry.status === "settled",
      );
      if (gateId !== undefined && settledFollowUp !== undefined) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(gateId).toBeDefined();
    expect(followUp).toBeUndefined();
    expect(
      (await host.getRunState(admitted.runId))?.status,
    ).toBe("waiting");
    const newLaunches = port.calls
      .filter((call) => call.runId === admitted.runId)
      .map((call) => `${call.branchPath}:${String(call.ordinal)}`)
      .sort();
    expect(newLaunches).toEqual(["0.0:1", "0.2:0"]);
    history = await host.getHistory(admitted.runId);
    expect(
      history?.entries.find((entry) => entry.branchPath === "0.0" && entry.ordinal === 0)
        ?.copiedFromRunId,
    ).toBe(oldAdmitted.runId);
    expect(
      history?.entries.find((entry) => entry.branchPath === "0.0" && entry.ordinal === 1)
        ?.copiedFromRunId,
    ).toBeUndefined();
    await host.decideGate(admitted.runId, gateId as string, "accept");
    await waitForState(host, admitted.runId, (state) => state.status === "completed");
  });

  it("does not copy session sends or transfer private resume ids between runs", async () => {
    const fixture = makeFixture();
    let calls = 0;
    const port = createTestWorkerPort({
      executor: "hc",
      respond: () => {
        calls += 1;
        return {
          status: "settled",
          value: { areas: ["a"] },
          sessionResumeId: `private-resume-${String(calls)}`,
        };
      },
    });
    const scenario: SequentialScenario = {
      steps: [
        { role: "planner", prompt: (goal) => `Session ${goal}`, schema: AREAS_SCHEMA, session: true },
      ],
    };
    const host = await openHost(fixture, {
      evaluator: sequentialEvaluator(() => scenario),
      adapters: { hc: port },
    });
    const oldAdmitted = await host.admit(request(fixture, "session-old"));
    await waitForState(host, oldAdmitted.runId, (state) => state.status === "completed");
    const oldHistory = await host.getHistory(oldAdmitted.runId);
    expect(oldHistory?.entries[0]?.sessionResumeId).toBe("private-resume-1");
    const admitted = await host.admit(
      request(fixture, "session-continue", { continueFrom: oldAdmitted.runId }),
    );
    await waitForState(host, admitted.runId, (state) => state.status === "completed");
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries[0]?.copiedFromRunId).toBeUndefined();
    expect(history?.entries[0]?.sessionResumeId).toBe("private-resume-2");
    expect((await host.getHistory(oldAdmitted.runId))?.entries[0]?.sessionResumeId).toBe(
      "private-resume-1",
    );
  });
});
