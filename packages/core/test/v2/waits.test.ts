/**
 * Phase 13 process-free durable waits tests: voluntary gates, sleep timers, branch-local waits,
 * atomic first-winner decisions with idempotency receipts, bounded choices, cancellation/deadline
 * fencing, wake recovery with the original absolute instant and waiting-vs-runnable status.
 * Every executor/evaluator is deterministic and in-process; every home is a private temp dir.
 */

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import {
  TERMINAL_FAILURE_RESERVE_BYTES,
  type ArtifactVersions,
  type SchemaDescriptor,
} from "../../src/v2/contracts.js";
import { canonicalJsonByteLength } from "../../src/v2/json.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { PINNED_COMPILER_VERSION, PINNED_SDK_VERSION } from "../../src/v2/evaluator/compiler.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import { V2Host, type V2Clock, type V2HostOptions } from "../../src/v2/durable/host.js";
import {
  V2_GATE_DOC_KIND,
  V2_GATE_RECEIPT_DOC_KIND,
  V2_RECEIPT_DOC_KIND,
  type GateDocumentValue,
  type GateReceiptDocumentValue,
} from "../../src/v2/durable/documents.js";
import {
  gateDecisionDigest,
  gateDocumentKey,
  gateIdForOperation,
  validateGateDocument,
  validateGateReceiptDocument,
} from "../../src/v2/durable/gates.js";
import {
  gateReceiptKey,
  requestDigestFor,
  requestSourceDigest,
  receiptKey,
  validateReceiptDocument,
} from "../../src/v2/durable/receipts.js";
import {
  historyDocumentBytes,
  validateHistoryDocument,
} from "../../src/v2/durable/history.js";
import { handleRunsRpc } from "../../src/v2/rpc/runs.js";
import type { RunDetail, RunSummary } from "../../src/v2/rpc/protocol.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import type { AdmitWorkflowRequest, ArtifactProvider } from "../../src/v2/durable/admission.js";
import type { ReplayConsumedEntry, ReplayOutcome } from "../../src/v2/evaluator/bridge.js";
import { createTestWorkerPort, type TestWorkerPort } from "./fakes/worker.js";

const NOW = 1_700_000_000_000;
const SOURCE = "import { workflow, z } from '@thaodangspace/argos-sdk';\nexport default workflow({ input: z.object({}), async run() { return {}; } });\n";
const INPUT_SCHEMA: SchemaDescriptor = { kind: "object", shape: {} };
const AGENT_SCHEMA: SchemaDescriptor = { kind: "object", shape: { ok: { kind: "boolean" } } };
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

function makeFixture(overrides: {
  readonly roles?: Record<string, { readonly executor: string; readonly target: string }>;
  readonly limits?: Record<string, unknown>;
} = {}): Fixture {
  const base = mkdtempSync(join(tmpdir(), "argos-v2-phase13-waits-"));
  tempDirs.push(base);
  const home = join(base, "v2home");
  const project = join(base, "project");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  chmodSync(base, 0o700);
  const limits = { ...V2_PROPOSED_LIMITS, ...(overrides.limits ?? {}) };
  const policy = {
    version: 1,
    allowedProjectRoots: [project],
    roles: overrides.roles ?? { worker: ROLE_GRANT },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits,
  };
  const path = join(home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { base, home, project };
}

class ControlledClock implements V2Clock {
  #now: number;
  #sequence = 0;
  #timers: Array<{
    readonly due: number;
    readonly order: number;
    readonly callback: () => void;
    cancelled: boolean;
  }> = [];

  constructor(now = NOW) {
    this.#now = now;
  }

  now(): number {
    return this.#now;
  }

  setTimer(
    callback: () => void,
    delayMs: number,
    _options: { readonly background: boolean },
  ): () => void {
    this.#sequence += 1;
    const timer = {
      due: this.#now + Math.max(0, delayMs),
      order: this.#sequence,
      callback,
      cancelled: false,
    };
    this.#timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }

  pendingTimers(): number {
    return this.#timers.filter((timer) => !timer.cancelled).length;
  }

  advance(ms: number): void {
    this.#now += ms;
    this.drainDue();
  }

  set(now: number): void {
    this.#now = now;
    this.drainDue();
  }

  drainDue(): void {
    for (;;) {
      const due = this.#timers
        .filter((timer) => !timer.cancelled && timer.due <= this.#now)
        .sort((left, right) => left.due - right.due || left.order - right.order)[0];
      if (due === undefined) return;
      this.#timers = this.#timers.filter((timer) => timer !== due);
      if (!due.cancelled) due.callback();
    }
  }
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

function resultFor(request: V2EvaluateRequest, outcome: ReplayOutcome): V2EvaluateResult {
  return {
    ok: true,
    invocationId: request.invocationId,
    runId: request.runId,
    runtimeVersion: VERSIONS.runtime,
    outcome,
  };
}

function gateEvaluator(input: {
  readonly afterGate?: "agent-denied";
  readonly withComment?: boolean;
} = {}): V2WorkflowEvaluator {
  return async (request) => {
    const gate = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 0);
    if (gate === undefined) {
      return resultFor(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "gate",
            branchPath: "",
            ordinal: 0,
            args: {
              question: "Accept the reported risks?",
              choices: ["accept", "reject"],
              ...(input.withComment === true ? { withComment: true } : {}),
            },
            schema: null,
          },
        ],
      });
    }
    const gateTrace = traceOf(gate);
    if (gate.status === "pending") {
      return resultFor(request, {
        kind: "blocked",
        consumed: [gateTrace],
        pendingKeys: [gate.key],
        commands: [],
      });
    }
    if (gate.status === "failed") {
      return resultFor(request, {
        kind: "operation_failure",
        consumed: [gateTrace],
        failure: gate.failure ?? { code: "operation_failed", message: "gate failed" },
      });
    }
    if (input.afterGate === "agent-denied") {
      const agent = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 1);
      if (agent === undefined) {
        return resultFor(request, {
          kind: "blocked",
          consumed: [gateTrace],
          pendingKeys: [],
          commands: [
            {
              kind: "agent",
              branchPath: "",
              ordinal: 1,
              args: { role: "admin", prompt: "Escalate" },
              schema: AGENT_SCHEMA as never,
            },
          ],
        });
      }
    }
    return resultFor(request, {
      kind: "complete",
      consumed: [gateTrace],
      result: { decision: gate.result },
    });
  };
}

function sleepEvaluator(ms: number): V2WorkflowEvaluator {
  return async (request) => {
    const sleep = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 0);
    if (sleep === undefined) {
      return resultFor(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "sleep",
            branchPath: "",
            ordinal: 0,
            args: { ms },
            schema: null,
          },
        ],
      });
    }
    const trace = traceOf(sleep);
    if (sleep.status === "pending") {
      return resultFor(request, {
        kind: "blocked",
        consumed: [trace],
        pendingKeys: [sleep.key],
        commands: [],
      });
    }
    if (sleep.status === "failed") {
      return resultFor(request, {
        kind: "operation_failure",
        consumed: [trace],
        failure: sleep.failure ?? { code: "operation_failed", message: "sleep failed" },
      });
    }
    return resultFor(request, {
      kind: "complete",
      consumed: [trace],
      result: { slept: true },
    });
  };
}

function gateThenSleepEvaluator(sleepMs: number): V2WorkflowEvaluator {
  return async (request) => {
    const gate = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 0);
    if (gate === undefined) {
      return resultFor(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "gate",
            branchPath: "",
            ordinal: 0,
            args: { question: "Wait three days?", choices: ["yes", "no"] },
            schema: null,
          },
        ],
      });
    }
    const gateTrace = traceOf(gate);
    if (gate.status === "pending") {
      return resultFor(request, {
        kind: "blocked",
        consumed: [gateTrace],
        pendingKeys: [gate.key],
        commands: [],
      });
    }
    if (gate.status === "failed") {
      return resultFor(request, {
        kind: "operation_failure",
        consumed: [gateTrace],
        failure: gate.failure ?? { code: "operation_failed", message: "gate failed" },
      });
    }
    const sleep = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 1);
    if (sleep === undefined) {
      return resultFor(request, {
        kind: "blocked",
        consumed: [gateTrace],
        pendingKeys: [],
        commands: [
          {
            kind: "sleep",
            branchPath: "",
            ordinal: 1,
            args: { ms: sleepMs },
            schema: null,
          },
        ],
      });
    }
    const sleepTrace = traceOf(sleep);
    if (sleep.status === "pending") {
      return resultFor(request, {
        kind: "blocked",
        consumed: [gateTrace, sleepTrace],
        pendingKeys: [sleep.key],
        commands: [],
      });
    }
    if (sleep.status === "failed") {
      return resultFor(request, {
        kind: "operation_failure",
        consumed: [gateTrace, sleepTrace],
        failure: sleep.failure ?? { code: "operation_failed", message: "sleep failed" },
      });
    }
    return resultFor(request, {
      kind: "complete",
      consumed: [gateTrace, sleepTrace],
      result: { decision: gate.result, slept: true },
    });
  };
}

function parallelGateSleepEvaluator(sleepMs: number): V2WorkflowEvaluator {
  return async (request) => {
    const container = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 0);
    if (container === undefined) {
      return resultFor(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "parallel",
            branchPath: "",
            ordinal: 0,
            args: { items: ["gate", "sleep"], concurrency: 2 } as never,
            schema: null,
          },
        ],
      });
    }
    const gate = request.history.find((entry) => entry.branchPath === "0.0" && entry.ordinal === 0);
    const sleep = request.history.find((entry) => entry.branchPath === "0.1" && entry.ordinal === 0);
    const consumed = request.history.map(traceOf);
    const commands: Extract<ReplayOutcome, { kind: "blocked" }>["commands"] = [];
    if (gate === undefined) {
      commands.push({
        kind: "gate",
        branchPath: "0.0",
        ordinal: 0,
        args: { question: "Proceed?", choices: ["yes", "no"] },
        schema: null,
      });
    }
    if (sleep === undefined) {
      commands.push({
        kind: "sleep",
        branchPath: "0.1",
        ordinal: 0,
        args: { ms: sleepMs },
        schema: null,
      });
    }
    const pendingKeys = request.history
      .filter((entry) => entry.kind !== "parallel" && entry.status === "pending")
      .map((entry) => entry.key);
    if (commands.length > 0 || pendingKeys.length > 0) {
      return resultFor(request, { kind: "blocked", consumed, pendingKeys, commands });
    }
    return resultFor(request, { kind: "complete", consumed, result: { done: true } });
  };
}

function parallelGatesEvaluator(): V2WorkflowEvaluator {
  return async (request) => {
    const container = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 0);
    if (container === undefined) {
      return resultFor(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "parallel",
            branchPath: "",
            ordinal: 0,
            args: { items: ["gate", "gate"], concurrency: 2 } as never,
            schema: null,
          },
        ],
      });
    }
    const firstGate = request.history.find(
      (entry) => entry.branchPath === "0.0" && entry.ordinal === 0,
    );
    const secondGate = request.history.find(
      (entry) => entry.branchPath === "0.1" && entry.ordinal === 0,
    );
    const commands: Extract<ReplayOutcome, { kind: "blocked" }>["commands"] = [];
    if (firstGate === undefined) {
      commands.push({
        kind: "gate",
        branchPath: "0.0",
        ordinal: 0,
        args: { question: "First parallel gate?", choices: ["yes", "no"] },
        schema: null,
      });
    }
    if (secondGate === undefined) {
      commands.push({
        kind: "gate",
        branchPath: "0.1",
        ordinal: 0,
        args: { question: "Second parallel gate?", choices: ["yes", "no"] },
        schema: null,
      });
    }
    const consumed = request.history.map(traceOf);
    const pendingKeys = request.history
      .filter((entry) => entry.kind !== "parallel" && entry.status === "pending")
      .map((entry) => entry.key);
    if (commands.length > 0 || pendingKeys.length > 0) {
      return resultFor(request, { kind: "blocked", consumed, pendingKeys, commands });
    }
    return resultFor(request, {
      kind: "complete",
      consumed,
      result: { results: [firstGate?.result, secondGate?.result] },
    });
  };
}

function parallelWaitEvaluator(waitKind: "gate" | "sleep", sleepMs = 1000): V2WorkflowEvaluator {
  return async (request) => {
    const container = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 0);
    if (container === undefined) {
      return resultFor(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "parallel",
            branchPath: "",
            ordinal: 0,
            args: { items: ["wait", "agent"], concurrency: 2 } as never,
            schema: null,
          },
        ],
      });
    }
    const waitEntry = request.history.find(
      (entry) => entry.branchPath === "0.0" && entry.ordinal === 0,
    );
    const agentEntry = request.history.find(
      (entry) => entry.branchPath === "0.1" && entry.ordinal === 0,
    );
    const consumed = request.history.map(traceOf);
    const pendingKeys = request.history
      .filter((entry) => entry.kind !== "parallel" && entry.status === "pending")
      .map((entry) => entry.key);
    const commands: Extract<ReplayOutcome, { kind: "blocked" }>["commands"] = [];
    if (waitEntry === undefined) {
      commands.push(
        waitKind === "gate"
          ? {
              kind: "gate",
              branchPath: "0.0",
              ordinal: 0,
              args: { question: "Proceed?", choices: ["yes", "no"] },
              schema: null,
            }
          : {
              kind: "sleep",
              branchPath: "0.0",
              ordinal: 0,
              args: { ms: sleepMs },
              schema: null,
            },
      );
    }
    if (agentEntry === undefined) {
      commands.push({
        kind: "agent",
        branchPath: "0.1",
        ordinal: 0,
        args: { role: "worker", prompt: "Work" },
        schema: AGENT_SCHEMA as never,
      });
    }
    if (commands.length > 0 || pendingKeys.length > 0) {
      return resultFor(request, { kind: "blocked", consumed, pendingKeys, commands });
    }
    const ordered = [waitEntry, agentEntry].sort(
      (left, right) =>
        Number(left?.branchPath.split(".")[1] ?? 0) - Number(right?.branchPath.split(".")[1] ?? 0),
    );
    return resultFor(request, {
      kind: "complete",
      consumed,
      result: {
        results: ordered.map((entry) =>
          entry?.branchPath === "0.0" ? entry.result : entry?.result,
        ),
      },
    });
  };
}

async function openHost(
  fixture: Fixture,
  options: {
    readonly evaluator: V2WorkflowEvaluator;
    readonly clock?: V2Clock;
    readonly adapters?: V2HostOptions["adapters"];
    readonly authenticate?: V2HostOptions["authenticate"];
    readonly hooks?: V2HostOptions["workflowHooks"];
    readonly storage?: V2HostOptions["storage"];
  },
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    clock: options.clock ?? { now: () => NOW },
    authenticate: options.authenticate ?? (() => undefined),
    artifactProvider: artifactProvider(),
    adapters: options.adapters ?? {},
    workflowEvaluator: options.evaluator,
    ...(options.hooks === undefined ? {} : { workflowHooks: options.hooks }),
    ...(options.storage === undefined ? {} : { storage: options.storage }),
  });
  openHosts.add(host);
  return host;
}

interface StoredDocView {
  readonly kind: string;
  readonly key?: string;
  readonly value: Record<string, unknown>;
}

async function tamperedStorage(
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

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

function request(fixture: Fixture, requestId: string): AdmitWorkflowRequest {
  return { requestId, source: SOURCE, cwd: fixture.project, input: {} };
}

async function flushUntil(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForStatus(
  host: V2Host,
  runId: string,
  statuses: readonly string[],
): Promise<NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>> {
  let found: NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>> | undefined;
  await flushUntil(async () => {
    const state = await host.getRunState(runId);
    if (state !== undefined && statuses.includes(state.status)) {
      found = state;
      return true;
    }
    return false;
  }, `status ${statuses.join("|")}`);
  return found as NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>;
}

async function statusDetail(
  host: V2Host,
  runId: string,
): Promise<RunDetail> {
  const result = (await handleRunsRpc("run.status", { runId }, host)) as {
    readonly run: RunDetail;
  };
  return result.run;
}

async function waitForHistory(
  host: V2Host,
  runId: string,
  predicate: (history: NonNullable<Awaited<ReturnType<V2Host["getHistory"]>>>) => boolean,
  label: string,
) {
  let found: NonNullable<Awaited<ReturnType<V2Host["getHistory"]>>> | undefined;
  await flushUntil(async () => {
    const history = await host.getHistory(runId);
    if (history !== undefined && predicate(history)) {
      found = history;
      return true;
    }
    return false;
  }, label);
  return found as NonNullable<Awaited<ReturnType<V2Host["getHistory"]>>>;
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

function expectInvalidState(run: () => unknown): ArgosV2Error {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ArgosV2Error);
    const v2 = error as ArgosV2Error;
    expect(v2.code, v2.message).toBe("invalid_run_state");
    return v2;
  }
  throw new Error("expected an ArgosV2Error with code invalid_run_state");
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

describe("v2 Phase 13 gates", () => {
  it("commits a stable pending gate and accepts exactly one winner with an atomic receipt, history, event and replay", async () => {
    const fixture = makeFixture();
    const host = await openHost(fixture, { evaluator: gateEvaluator() });
    const admitted = await host.admit(request(fixture, "req-gate"));
    expect(admitted.status).toBe("queued");
    const waiting = await waitForStatus(host, admitted.runId, ["waiting"]);
    expect(waiting.status).toBe("waiting");

    const history = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "pending gate history",
    );
    const entry = history.entries[0];
    expect(entry).toMatchObject({
      kind: "gate",
      branchPath: "",
      ordinal: 0,
      attempt: 0,
      attempts: 0,
      launchIds: [],
      args: { question: "Accept the reported risks?", choices: ["accept", "reject"] },
      result: null,
    });
    expect(entry?.gateId).toMatch(/^gate-[0-9a-f]{32}$/u);
    expect(history.reservations).toEqual({ operations: 1, workers: 0, attempts: 0, activeWorkers: 0 });

    const gates = await host.listGates();
    expect(gates).toHaveLength(1);
    expect(gates[0]).toMatchObject({
      runId: admitted.runId,
      gateId: entry?.gateId,
      operationKey: entry?.key,
      status: "pending",
      question: "Accept the reported risks?",
      choices: ["accept", "reject"],
    });
    const pendingEvents = await host.getEvents(admitted.runId);
    expect(pendingEvents.map((event) => event.event.kind)).toContain("gate_pending");
    const rootBefore = await host.getTaskRecord(
      (await host.getRun(admitted.runId))?.rootTaskId ?? "",
    );
    expect(rootBefore?.state.status).toBe("waiting");

    const receipt = await host.decideGate(admitted.runId, entry?.gateId as string, "accept", {
      comment: "risk accepted",
      decidedBy: "operator",
      decidedVia: "cli",
      clientRequestId: "decide-1",
    });
    expect(receipt).toMatchObject({
      runId: admitted.runId,
      gateId: entry?.gateId,
      decision: "accept",
      comment: "risk accepted",
      decidedBy: "operator",
      decidedVia: "cli",
    });
    const replay = await host.decideGate(admitted.runId, entry?.gateId as string, "accept", {
      comment: "risk accepted",
      decidedBy: "operator",
      decidedVia: "cli",
      clientRequestId: "decide-1",
    });
    expect(replay).toEqual(receipt);
    await expectReject(
      host.decideGate(admitted.runId, entry?.gateId as string, "reject", {
        clientRequestId: "decide-2",
      }),
      "gate_already_decided",
    );
    await expectReject(
      host.decideGate(admitted.runId, entry?.gateId as string, "accept", {
        comment: "different payload",
        clientRequestId: "decide-1",
      }),
      "gate_already_decided",
    );

    const completed = await waitForStatus(host, admitted.runId, ["completed"]);
    expect(completed.result?.value).toEqual({ decision: "accept" });
    const finalHistory = await host.getHistory(admitted.runId);
    expect(finalHistory?.entries).toHaveLength(1);
    expect(finalHistory?.entries[0]).toMatchObject({
      kind: "gate",
      status: "settled",
      result: "accept",
      reservationReleased: true,
    });
    const events = await host.getEvents(admitted.runId);
    expect(events.filter((event) => event.event.kind === "gate_decided")).toHaveLength(1);
    expect(events.filter((event) => event.event.kind === "gate_pending")).toHaveLength(1);
    expect((await host.listGates()).length).toBe(0);
    expect((await host.listRunGates(admitted.runId))[0]).toMatchObject({ status: "decided" });
    expect((await host.getGateReceipt("decide-1"))?.decision).toBe("accept");

    // Replaying the same receipt after the run is terminal still returns the prior response.
    expect(
      await host.decideGate(admitted.runId, entry?.gateId as string, "accept", {
        comment: "risk accepted",
        decidedBy: "operator",
        decidedVia: "cli",
        clientRequestId: "decide-1",
      }),
    ).toEqual(receipt);
    expect((await host.inspectCounts()).tasks).toMatchObject({ total: 2, root: 1 });
    await closeHost(host);
  });

  it("rejects invalid choices, unknown gates, unauthenticated decisions and decisions after cancellation without writes", async () => {
    const fixture = makeFixture();
    let authorized = false;
    const host = await openHost(fixture, {
      evaluator: gateEvaluator(),
      authenticate: (request) => {
        if ((request as unknown as { runId?: string }).runId !== undefined && !authorized) {
          throw new Error("denied");
        }
      },
    });
    const admitted = await host.admit(request(fixture, "req-gate-auth"));
    const history = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "gate",
      "gate entry",
    );
    const gateId = history.entries[0]?.gateId as string;
    await expectReject(
      host.decideGate(admitted.runId, gateId, "accept", { clientRequestId: "denied" }),
      "unauthorized",
    );
    expect((await host.getGate(admitted.runId, gateId))?.status).toBe("pending");
    authorized = true;
    await expectReject(
      host.decideGate(admitted.runId, gateId, "maybe", { clientRequestId: "invalid-choice" }),
      "gate_unknown",
    );
    await expectReject(
      host.decideGate(admitted.runId, "gate-missing", "accept"),
      "gate_unknown",
    );
    await expectReject(
      host.decideGate("run-missing", gateId, "accept"),
      "run_unknown",
    );
    expect((await host.getGate(admitted.runId, gateId))?.status).toBe("pending");
    expect(await host.getGateReceipt("invalid-choice")).toBeUndefined();
    await host.cancel(admitted.runId);
    await expectReject(
      host.decideGate(admitted.runId, gateId, "accept", { clientRequestId: "after-cancel" }),
      "run_terminal",
    );
    expect((await host.getGate(admitted.runId, gateId))?.status).toBe("pending");
    expect((await host.getEvents(admitted.runId)).filter((event) => event.event.kind === "gate_decided")).toHaveLength(0);
    await closeHost(host);
  });

  it("races two decisions so exactly one wins and no duplicate gate or event is written", async () => {
    const fixture = makeFixture();
    const host = await openHost(fixture, { evaluator: gateEvaluator() });
    const admitted = await host.admit(request(fixture, "req-gate-race"));
    const history = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "gate",
      "gate entry",
    );
    const gateId = history.entries[0]?.gateId as string;
    const outcomes = await Promise.allSettled([
      host.decideGate(admitted.runId, gateId, "accept", { clientRequestId: "race-a" }),
      host.decideGate(admitted.runId, gateId, "reject", { clientRequestId: "race-b" }),
    ]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.filter(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]?.reason as ArgosV2Error).code).toBe("gate_already_decided");
    const completed = await waitForStatus(host, admitted.runId, ["completed"]);
    const winner = (fulfilled[0] as PromiseFulfilledResult<{ decision: string }>).value.decision;
    expect(completed.result?.value).toEqual({ decision: winner });
    const events = await host.getEvents(admitted.runId);
    expect(events.filter((event) => event.event.kind === "gate_decided")).toHaveLength(1);
    expect((await host.getHistory(admitted.runId))?.entries).toHaveLength(1);
    expect(await host.listGates()).toHaveLength(0);
    await closeHost(host);
  });

  it("does not let a voluntary gate grant role or policy authority", async () => {
    const fixture = makeFixture();
    const host = await openHost(fixture, {
      evaluator: gateEvaluator({ afterGate: "agent-denied" }),
    });
    const admitted = await host.admit(request(fixture, "req-gate-no-authority"));
    const history = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "gate",
      "gate entry",
    );
    await host.decideGate(admitted.runId, history.entries[0]?.gateId as string, "accept");
    const failed = await waitForStatus(host, admitted.runId, ["failed"]);
    expect(failed.failure?.code).toBe("policy_denied");
    expect((await host.getHistory(admitted.runId))?.entries).toHaveLength(1);
    await closeHost(host);
  });

  it("enforces the pending-gate limit before creating a gate child", async () => {
    const fixture = makeFixture({ limits: { pendingGates: 1 } });
    const twoGateEvaluator: V2WorkflowEvaluator = async (request) => {
      const container = request.history.find((entry) => entry.branchPath === "" && entry.ordinal === 0);
      if (container === undefined) {
        return resultFor(request, {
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
      return resultFor(request, {
        kind: "blocked",
        consumed: request.history.map(traceOf),
        pendingKeys: [],
        commands: [
          {
            kind: "gate",
            branchPath: "0.0",
            ordinal: 0,
            args: { question: "One?", choices: ["yes"] },
            schema: null,
          },
          {
            kind: "gate",
            branchPath: "0.1",
            ordinal: 0,
            args: { question: "Two?", choices: ["yes"] },
            schema: null,
          },
        ],
      });
    };
    const host = await openHost(fixture, { evaluator: twoGateEvaluator });
    const admitted = await host.admit(request(fixture, "req-gate-limit"));
    const failed = await waitForStatus(host, admitted.runId, ["failed"]);
    expect(failed.failure?.code).toBe("gate_limit");
    expect((await host.getHistory(admitted.runId))?.entries.filter((entry) => entry.kind === "gate")).toHaveLength(0);
    expect(await host.listGates()).toHaveLength(0);
    expect((await host.inspectCounts()).tasks).toMatchObject({ total: 1, root: 1 });
    await closeHost(host);
  });

  it("commits opted-in gate comments into the durable result, bounds them without truncation and keeps status and events free of comment text", async () => {
    const fixture = makeFixture();
    const commentEvaluator: V2WorkflowEvaluator = async (request) => {
      const gate = request.history.find((entry) => entry.kind === "gate");
      if (gate === undefined) {
        return resultFor(request, {
          kind: "blocked",
          consumed: [],
          pendingKeys: [],
          commands: [
            {
              kind: "gate",
              branchPath: "",
              ordinal: 0,
              args: { question: "Is this plan correct?", choices: ["accept", "revise"], withComment: true },
              schema: null,
            },
          ],
        });
      }
      const trace = traceOf(gate);
      if (gate.status === "pending") {
        return resultFor(request, {
          kind: "blocked",
          consumed: [trace],
          pendingKeys: [gate.key],
          commands: [],
        });
      }
      if (gate.status === "failed") {
        return resultFor(request, {
          kind: "operation_failure",
          consumed: [trace],
          failure: gate.failure ?? { code: "operation_failed", message: "gate failed" },
        });
      }
      return resultFor(request, {
        kind: "complete",
        consumed: [trace],
        result: { answer: gate.result },
      });
    };
    const host = await openHost(fixture, { evaluator: commentEvaluator });

    const commented = await host.admit(request(fixture, "req-gate-comment"));
    const firstHistory = await waitForHistory(
      host,
      commented.runId,
      (value) => value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "commented gate pending",
    );
    const firstGateId = firstHistory.entries[0]?.gateId as string;
    expect(firstHistory.entries[0]?.args).toEqual({
      question: "Is this plan correct?",
      choices: ["accept", "revise"],
      withComment: true,
    });
    const comment = "Split phase 2.";
    const receipt = await host.decideGate(commented.runId, firstGateId, "revise", {
      comment,
      clientRequestId: "gate-comment-1",
    });
    expect(receipt.comment).toBe(comment);
    const completed = await waitForStatus(host, commented.runId, ["completed"]);
    expect(completed.result?.value).toEqual({ answer: { choice: "revise", comment } });
    const finalHistory = await host.getHistory(commented.runId);
    expect(finalHistory?.entries[0]).toMatchObject({
      kind: "gate",
      status: "settled",
      result: { choice: "revise", comment },
    });
    expect((await host.listRunGates(commented.runId))[0]).toMatchObject({
      status: "decided",
      decision: "revise",
      comment,
    });
    expect(await host.decideGate(commented.runId, firstGateId, "revise", {
      comment,
      clientRequestId: "gate-comment-1",
    })).toEqual(receipt);

    const detailText = JSON.stringify(await statusDetail(host, commented.runId));
    expect(detailText).not.toContain(comment);
    expect(JSON.stringify(await host.getEvents(commented.runId))).not.toContain(comment);
    const detail = await statusDetail(host, commented.runId);
    expect(detail.gates?.[0]).not.toHaveProperty("comment");

    const silent = await host.admit(request(fixture, "req-gate-no-comment"));
    const silentHistory = await waitForHistory(
      host,
      silent.runId,
      (value) => value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "silent gate pending",
    );
    await host.decideGate(silent.runId, silentHistory.entries[0]?.gateId as string, "accept");
    const silentCompleted = await waitForStatus(host, silent.runId, ["completed"]);
    expect(silentCompleted.result?.value).toEqual({ answer: { choice: "accept", comment: null } });

    const limitRun = await host.admit(request(fixture, "req-gate-comment-limit"));
    const limitHistory = await waitForHistory(
      host,
      limitRun.runId,
      (value) => value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "limit gate pending",
    );
    const limitGateId = limitHistory.entries[0]?.gateId as string;
    await expectReject(
      host.decideGate(limitRun.runId, limitGateId, "revise", { comment: "c".repeat(4_001) }),
      "invalid_request",
    );
    expect((await host.getGate(limitRun.runId, limitGateId))?.status).toBe("pending");
    const atLimit = "c".repeat(4_000);
    await host.decideGate(limitRun.runId, limitGateId, "revise", { comment: atLimit });
    const limitCompleted = await waitForStatus(host, limitRun.runId, ["completed"]);
    expect(limitCompleted.result?.value).toEqual({
      answer: { choice: "revise", comment: atLimit },
    });
    expect(JSON.stringify(await statusDetail(host, limitRun.runId))).not.toContain(atLimit);
    await closeHost(host);
  });

  it("refuses an oversized canonical escaped/multibyte gate result before decision/signal/receipt and keeps the refusal durable across reopen", async () => {
    const comment = `${"\u0001\"\\\n".repeat(50)}${"😀界".repeat(50)}`;
    expect(comment.length).toBeLessThan(512);
    expect(canonicalJsonByteLength(comment)).toBeGreaterThan(512);

    const probeFixture = makeFixture();
    const probeHost = await openHost(probeFixture, {
      evaluator: gateEvaluator({ withComment: true }),
    });
    const probeAdmitted = await probeHost.admit(request(probeFixture, "req-gate-replay-probe"));
    const probeHistory = await waitForHistory(
      probeHost,
      probeAdmitted.runId,
      (value) =>
        value.status === "waiting" &&
        value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "probe pending gate",
    );
    const pendingBytes = historyDocumentBytes(probeHistory);
    await closeHost(probeHost);

    const maxReplayBytesPerRun = pendingBytes + 512 + TERMINAL_FAILURE_RESERVE_BYTES;
    const fixture = makeFixture({ limits: { maxReplayBytesPerRun } });
    const host = await openHost(fixture, {
      evaluator: gateEvaluator({ withComment: true }),
    });
    const admitted = await host.admit(request(fixture, "req-gate-replay-limit"));
    const pending = await waitForHistory(
      host,
      admitted.runId,
      (value) =>
        value.status === "waiting" &&
        value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "pending gate before tight replay decision",
    );
    expect(historyDocumentBytes(pending)).toBeLessThanOrEqual(
      maxReplayBytesPerRun - TERMINAL_FAILURE_RESERVE_BYTES,
    );
    const gateId = pending.entries[0]?.gateId as string;
    const historyBefore = JSON.stringify(pending);
    const eventsBefore = JSON.stringify(await host.getEvents(admitted.runId));

    await expectReject(
      host.decideGate(admitted.runId, gateId, "accept", {
        comment,
        clientRequestId: "gate-replay-refused",
      }),
      "replay_limit",
    );

    expect(await host.getGate(admitted.runId, gateId)).toMatchObject({
      status: "pending",
      decision: null,
      comment: null,
    });
    expect(await host.getGateReceipt("gate-replay-refused")).toBeUndefined();
    expect(JSON.stringify(await host.getHistory(admitted.runId))).toBe(historyBefore);
    expect(JSON.stringify(await host.getEvents(admitted.runId))).toBe(eventsBefore);
    expect((await host.listRunGates(admitted.runId))[0]).toMatchObject({ status: "pending" });
    expect((await host.getRunState(admitted.runId))?.status).toBe("waiting");
    await closeHost(host);

    const reopened = await openHost(fixture, {
      evaluator: gateEvaluator({ withComment: true }),
    });
    const restored = await waitForHistory(
      reopened,
      admitted.runId,
      (value) =>
        value.status === "waiting" &&
        value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "pending gate after reopen",
    );
    expect(JSON.stringify(restored)).toBe(historyBefore);
    expect(await reopened.getGateReceipt("gate-replay-refused")).toBeUndefined();
    expect(await reopened.getGate(admitted.runId, gateId)).toMatchObject({
      status: "pending",
      decision: null,
      comment: null,
    });
    expect(JSON.stringify(await reopened.getEvents(admitted.runId))).toBe(eventsBefore);
    await expectReject(
      reopened.decideGate(admitted.runId, gateId, "accept", {
        comment,
        clientRequestId: "gate-replay-refused",
      }),
      "replay_limit",
    );
    await reopened.decideGate(admitted.runId, gateId, "accept", {
      comment: "ok",
      clientRequestId: "gate-replay-allowed",
    });
    const completed = await waitForStatus(reopened, admitted.runId, ["completed"]);
    expect(completed.result?.value).toEqual({ decision: { choice: "accept", comment: "ok" } });
    await closeHost(reopened);
  });
});

describe("v2 Phase 13 sleep and simultaneous branches", () => {
  it("resolves a sleep duration once, uses no worker slot and settles at the absolute wake instant", async () => {
    const fixture = makeFixture();
    const clock = new ControlledClock();
    const host = await openHost(fixture, { evaluator: sleepEvaluator(1000), clock });
    const admitted = await host.admit(request(fixture, "req-sleep"));
    const history = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "sleep",
      "sleep entry",
    );
    const entry = history.entries[0];
    expect(entry).toMatchObject({
      kind: "sleep",
      args: { ms: 1000 },
      wakeAt: NOW + 1000,
      attempt: 0,
      attempts: 0,
      launchIds: [],
      status: "pending",
    });
    expect(history.reservations).toEqual({ operations: 1, workers: 0, attempts: 0, activeWorkers: 0 });
    const waiting = await waitForStatus(host, admitted.runId, ["waiting"]);
    expect(waiting.status).toBe("waiting");
    const childId = Number(entry?.childTaskId);
    const child = await host.getTaskRecord(String(childId));
    expect(child?.state.status).toBe("sleeping");
    if (child !== undefined && child.state.status === "sleeping") {
      expect(child.state.until).toBe(NOW + 1000);
    }
    clock.advance(999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await host.getRunState(admitted.runId))?.status).toBe("waiting");
    clock.advance(1);
    const completed = await waitForStatus(host, admitted.runId, ["completed"]);
    expect(completed.result?.value).toEqual({ slept: true });
    const finalHistory = await host.getHistory(admitted.runId);
    expect(finalHistory?.entries[0]).toMatchObject({
      kind: "sleep",
      status: "settled",
      result: null,
      reservationReleased: true,
      wakeAt: NOW + 1000,
    });
    const settledEvents = (await host.getEvents(admitted.runId)).filter(
      (event) => event.event.kind === "operation_settled",
    );
    expect(settledEvents).toHaveLength(1);
    expect(settledEvents[0]?.event).toMatchObject({ operationKind: "sleep", attempt: null });
    expect((await host.inspectCounts()).tasks).toMatchObject({ total: 2, root: 1 });
    await closeHost(host);
  });

  it("reuses the original absolute wake instant across early and overdue reopen without duplicate timers or operations", async () => {
    const fixture = makeFixture();
    const clock = new ControlledClock();
    const first = await openHost(fixture, { evaluator: sleepEvaluator(5000), clock });
    const admitted = await first.admit(request(fixture, "req-sleep-reopen"));
    const history = await waitForHistory(
      first,
      admitted.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "sleep",
      "sleep entry",
    );
    const originalWakeAt = history.entries[0]?.wakeAt;
    expect(originalWakeAt).toBe(NOW + 5000);
    await first.close();
    openHosts.delete(first);

    // Early reopen: the timer is still armed for the original instant, not a fresh duration.
    clock.advance(1000);
    const second = await openHost(fixture, { evaluator: sleepEvaluator(5000), clock });
    const reopened = await waitForHistory(
      second,
      admitted.runId,
      (value) => value.entries[0]?.status === "pending",
      "sleep still pending after early reopen",
    );
    expect(reopened.entries[0]?.wakeAt).toBe(originalWakeAt);
    expect((await second.getRunState(admitted.runId))?.status).toBe("waiting");
    await second.close();
    openHosts.delete(second);

    // Overdue reopen: wall time already passed the wake instant, so it settles without restarting.
    clock.set(NOW + 9000);
    const third = await openHost(fixture, { evaluator: sleepEvaluator(5000), clock });
    const completed = await waitForStatus(third, admitted.runId, ["completed"]);
    expect(completed.result?.value).toEqual({ slept: true });
    const finalHistory = await third.getHistory(admitted.runId);
    expect(finalHistory?.entries).toHaveLength(1);
    expect(finalHistory?.entries[0]).toMatchObject({
      kind: "sleep",
      status: "settled",
      wakeAt: originalWakeAt,
    });
    expect(finalHistory?.reservations).toEqual({
      operations: 1,
      workers: 0,
      attempts: 0,
      activeWorkers: 0,
    });
    expect((await third.inspectCounts()).tasks).toMatchObject({ total: 2, root: 1 });
    await closeHost(third);
  });

  it("fails at the earlier run deadline during a long sleep and fences cancellation during sleep", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 1500 } });
    const clock = new ControlledClock();
    const host = await openHost(fixture, { evaluator: sleepEvaluator(60_000), clock });
    const admitted = await host.admit(request(fixture, "req-sleep-deadline"));
    await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "sleep",
      "sleep entry",
    );
    clock.advance(1499);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await host.getRunState(admitted.runId))?.status).toBe("waiting");
    clock.advance(1);
    const failed = await waitForStatus(host, admitted.runId, ["failed"]);
    expect(failed.failure?.code).toBe("run_deadline_exceeded");
    expect((await host.getHistory(admitted.runId))?.entries[0]?.status).toBe("pending");
    await closeHost(host);

    const cancelFixture = makeFixture();
    const cancelClock = new ControlledClock();
    const cancelHost = await openHost(cancelFixture, {
      evaluator: sleepEvaluator(5000),
      clock: cancelClock,
    });
    const cancelling = await cancelHost.admit(request(cancelFixture, "req-sleep-cancel"));
    await waitForHistory(
      cancelHost,
      cancelling.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "sleep",
      "sleep entry",
    );
    const childId = Number((await cancelHost.getHistory(cancelling.runId))?.entries[0]?.childTaskId);
    await cancelHost.cancel(cancelling.runId);
    expect((await cancelHost.getRunState(cancelling.runId))?.status).toBe("cancelled");
    cancelClock.advance(10_000);
    await flushUntil(async () => {
      const child = await cancelHost.getTaskRecord(String(childId));
      return child?.state.status === "terminal";
    }, "cancelled sleep child terminal");
    expect((await cancelHost.getRunState(cancelling.runId))?.status).toBe("cancelled");
    expect((await cancelHost.getHistory(cancelling.runId))?.entries[0]?.status).toBe("pending");
    await closeHost(cancelHost);
  });

  it("keeps a runnable agent branch running while a gate or sleep branch waits, then waiting only after it settles", async () => {
    for (const waitKind of ["gate", "sleep"] as const) {
      const fixture = makeFixture();
      const clock = new ControlledClock();
      let releaseAgent: (() => void) | undefined;
      const agentGate = new Promise<void>((resolve) => {
        releaseAgent = resolve;
      });
      const worker: TestWorkerPort = createTestWorkerPort({
        executor: "hc",
        beforeEffect: async () => {
          await agentGate;
        },
        respond: async () => ({ status: "settled", value: { ok: true } }),
      });
      const host = await openHost(fixture, {
        evaluator: parallelWaitEvaluator(waitKind, 1000),
        clock,
        adapters: { hc: worker },
      });
      const admitted = await host.admit(request(fixture, `req-sim-${waitKind}`));
      const history = await waitForHistory(
        host,
        admitted.runId,
        (value) =>
          value.entries.some((entry) => entry.kind === waitKind) &&
          value.entries.some((entry) => entry.kind === "agent"),
        `${waitKind}+agent history`,
      );
      expect(history.status).toBe("running");
      expect(history.entries.filter((entry) => entry.status === "pending")).toHaveLength(2);
      expect(history.reservations).toEqual({
        operations: 3,
        workers: 1,
        attempts: 1,
        activeWorkers: 1,
      });
      const runningState = await host.getRunState(admitted.runId);
      expect(runningState?.status).toBe("running");
      releaseAgent?.();
      const waiting = await waitForStatus(host, admitted.runId, ["waiting"]);
      expect(waiting.status).toBe("waiting");
      const settledAgent = (await host.getHistory(admitted.runId))?.entries.find(
        (entry) => entry.kind === "agent",
      );
      expect(settledAgent?.status).toBe("settled");
      const waitEntry = (await host.getHistory(admitted.runId))?.entries.find(
        (entry) => entry.kind === waitKind,
      );
      if (waitKind === "gate") {
        await host.decideGate(admitted.runId, waitEntry?.gateId as string, "yes");
      } else {
        clock.advance(1000);
      }
      const completed = await waitForStatus(host, admitted.runId, ["completed"]);
      expect(completed.result?.value).toEqual({
        results: [waitKind === "gate" ? "yes" : null, { ok: true }],
      });
      const finalHistory = await host.getHistory(admitted.runId);
      expect(finalHistory?.entries).toHaveLength(3);
      expect(finalHistory?.reservations).toEqual({
        operations: 3,
        workers: 1,
        attempts: 1,
        activeWorkers: 0,
      });
      expect(worker.calls).toHaveLength(1);
      await closeHost(host);
    }
  });
});
describe("issue #54 durable gate-only deadline pause", () => {
  const DAY = 86_400_000;

  it("keeps the remaining work budget across a three-day gate wait and shows the stopped clock in status", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 10_000 } });
    const clock = new ControlledClock(NOW);
    const host = await openHost(fixture, {
      evaluator: gateThenSleepEvaluator(60_000),
      clock,
    });
    const admitted = await host.admit(request(fixture, "req-gate-three-days"));
    const gateHistory = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "pending gate",
    );
    const gateId = gateHistory.entries[0]?.gateId as string;
    expect(gateHistory.deadlineAt).toBe(NOW + 10_000);
    expect(gateHistory.deadlinePausedAt).toBe(NOW);
    const pausedBefore = await statusDetail(host, admitted.runId);
    expect(pausedBefore.status).toBe("waiting");
    expect(pausedBefore).toMatchObject({
      deadlinePaused: true,
      deadlinePausedAt: NOW,
      deadlineRemainingMs: 10_000,
    });

    clock.advance(3 * DAY);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const pausedAfterWait = await statusDetail(host, admitted.runId);
    expect(pausedAfterWait.status).toBe("waiting");
    expect(pausedAfterWait).toMatchObject({
      deadlineAt: NOW + 3 * DAY + 10_000,
      deadlinePaused: true,
      deadlinePausedAt: NOW,
      deadlineRemainingMs: 10_000,
    });

    // The original absolute deadline has long passed, but the gate-only clock is stopped.
    const receipt = await host.decideGate(admitted.runId, gateId, "yes", {
      clientRequestId: "three-day-decide",
    });
    expect(receipt.decidedAt).toBe(NOW + 3 * DAY);
    const sleepHistory = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.some((entry) => entry.kind === "sleep" && entry.status === "pending"),
      "continuation sleep",
    );
    expect(sleepHistory.deadlineAt).toBe(NOW + 3 * DAY + 10_000);
    expect(sleepHistory.deadlinePausedAt).toBeUndefined();
    const resumed = await statusDetail(host, admitted.runId);
    expect(resumed).toMatchObject({
      status: "waiting",
      deadlinePaused: false,
      deadlineRemainingMs: 10_000,
    });

    clock.advance(9_999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await statusDetail(host, admitted.runId)).deadlineRemainingMs).toBe(1);
    expect((await host.getRunState(admitted.runId))?.status).toBe("waiting");
    clock.advance(1);
    const failed = await waitForStatus(host, admitted.runId, ["failed"]);
    expect(failed.failure?.code).toBe("run_deadline_exceeded");
    await closeHost(host);
  });

  it("preserves the same pause and remaining time across daemon stop and reopen", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 10_000 } });
    const clock = new ControlledClock(NOW);
    const first = await openHost(fixture, {
      evaluator: gateThenSleepEvaluator(60_000),
      clock,
    });
    const admitted = await first.admit(request(fixture, "req-gate-restart"));
    const gateHistory = await waitForHistory(
      first,
      admitted.runId,
      (value) => value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "pending gate",
    );
    const gateId = gateHistory.entries[0]?.gateId as string;
    expect(gateHistory.deadlinePausedAt).toBe(NOW);
    clock.advance(2_000);
    expect((await statusDetail(first, admitted.runId)).deadlineRemainingMs).toBe(10_000);
    await closeHost(first);

    clock.advance(3 * DAY);
    const second = await openHost(fixture, {
      evaluator: gateThenSleepEvaluator(60_000),
      clock,
    });
    await waitForHistory(
      second,
      admitted.runId,
      (value) =>
        value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "restored pending gate",
    );
    const restored = await statusDetail(second, admitted.runId);
    expect(restored).toMatchObject({
      status: "waiting",
      deadlinePaused: true,
      deadlinePausedAt: NOW,
      deadlineRemainingMs: 10_000,
    });

    await second.decideGate(admitted.runId, gateId, "yes", {
      clientRequestId: "restart-decide",
    });
    const sleepHistory = await waitForHistory(
      second,
      admitted.runId,
      (value) => value.entries.some((entry) => entry.kind === "sleep" && entry.status === "pending"),
      "continuation sleep after reopen",
    );
    expect(sleepHistory.deadlineAt).toBe(NOW + 3 * DAY + 2_000 + 10_000);
    expect(sleepHistory.deadlinePausedAt).toBeUndefined();
    expect((await statusDetail(second, admitted.runId))).toMatchObject({
      deadlinePaused: false,
      deadlineRemainingMs: 10_000,
    });
    clock.advance(9_999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await second.getRunState(admitted.runId))?.status).toBe("waiting");
    clock.advance(1);
    const failed = await waitForStatus(second, admitted.runId, ["failed"]);
    expect(failed.failure?.code).toBe("run_deadline_exceeded");
    await closeHost(second);
  });

  it("keeps the pause after one parallel gate decision when stopping before the root turn, then resumes after three days", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 10_000 } });
    const clock = new ControlledClock(NOW);
    const first = await openHost(fixture, { evaluator: parallelGatesEvaluator(), clock });
    const admitted = await first.admit(request(fixture, "req-parallel-gates-stop"));
    const gateHistory = await waitForHistory(
      first,
      admitted.runId,
      (value) =>
        value.status === "waiting" &&
        value.deadlinePausedAt === NOW &&
        value.entries.filter((entry) => entry.kind === "gate" && entry.status === "pending")
          .length === 2,
      "two pending parallel gates",
    );
    expect(gateHistory.deadlineAt).toBe(NOW + 10_000);
    const gates = gateHistory.entries.filter((entry) => entry.kind === "gate");
    const firstGateId = gates[0]?.gateId as string;
    const secondGateId = gates[1]?.gateId as string;
    const firstDecision = await first.decideGate(admitted.runId, firstGateId, "yes", {
      clientRequestId: "parallel-first",
    });
    expect(firstDecision.decision).toBe("yes");
    const afterDecision = await first.getHistory(admitted.runId);
    expect(afterDecision?.deadlinePausedAt).toBe(NOW);
    expect(afterDecision?.deadlineAt).toBe(NOW + 10_000);
    expect(
      afterDecision?.entries.find((entry) => entry.gateId === firstGateId)?.status,
    ).toBe("settled");
    expect(
      afterDecision?.entries.find((entry) => entry.gateId === secondGateId)?.status,
    ).toBe("pending");
    await closeHost(first);

    clock.advance(3 * DAY);
    const second = await openHost(fixture, { evaluator: parallelGatesEvaluator(), clock });
    const restored = await waitForHistory(
      second,
      admitted.runId,
      (value) =>
        value.status === "waiting" &&
        value.deadlinePausedAt === NOW &&
        value.entries.some(
          (entry) => entry.gateId === secondGateId && entry.status === "pending",
        ),
      "restored second pending gate",
    );
    expect(restored.deadlineAt).toBe(NOW + 10_000);
    expect(await statusDetail(second, admitted.runId)).toMatchObject({
      status: "waiting",
      deadlineAt: NOW + 3 * DAY + 10_000,
      deadlinePaused: true,
      deadlinePausedAt: NOW,
      deadlineRemainingMs: 10_000,
    });

    const secondDecision = await second.decideGate(admitted.runId, secondGateId, "no", {
      clientRequestId: "parallel-second",
    });
    expect(secondDecision.decision).toBe("no");
    const completed = await waitForStatus(second, admitted.runId, ["completed"]);
    expect(completed.result?.value).toEqual({ results: ["yes", "no"] });
    const finalHistory = await waitForHistory(
      second,
      admitted.runId,
      (value) => value.status === "completed" && value.deadlinePausedAt === undefined,
      "completed parallel gates",
    );
    expect(finalHistory.deadlineAt).toBe(NOW + 3 * DAY + 10_000);
    await closeHost(second);
  });

  it("freezes terminal deadline remaining time at the terminal transition in detail and list summaries", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 10_000 } });
    const clock = new ControlledClock(NOW);
    const host = await openHost(fixture, { evaluator: gateEvaluator(), clock });
    const admitted = await host.admit(request(fixture, "req-terminal-deadline-freeze"));
    const paused = await waitForHistory(
      host,
      admitted.runId,
      (value) =>
        value.deadlinePausedAt === NOW &&
        value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "paused gate before terminal transition",
    );
    clock.advance(1_000);
    await host.decideGate(admitted.runId, paused.entries[0]?.gateId as string, "accept", {
      clientRequestId: "terminal-deadline-freeze",
    });
    await waitForStatus(host, admitted.runId, ["completed"]);
    const history = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.status === "completed",
      "completed frozen history",
    );
    expect(history.deadlinePausedAt).toBeUndefined();
    expect(history.deadlineAt).toBe(NOW + 11_000);
    expect(await statusDetail(host, admitted.runId)).toMatchObject({
      status: "completed",
      deadlineAt: NOW + 11_000,
      deadlinePaused: false,
      deadlineRemainingMs: 10_000,
    });
    const summary = async (): Promise<RunSummary | undefined> => {
      const listed = (await handleRunsRpc("run.list", {}, host)) as {
        readonly runs: readonly RunSummary[];
      };
      return listed.runs.find((run) => run.runId === admitted.runId);
    };
    expect(await summary()).toMatchObject({
      status: "completed",
      deadlineAt: NOW + 11_000,
      deadlinePaused: false,
      deadlineRemainingMs: 10_000,
    });

    clock.advance(5 * DAY);
    expect(await statusDetail(host, admitted.runId)).toMatchObject({
      status: "completed",
      deadlineAt: NOW + 11_000,
      deadlinePaused: false,
      deadlineRemainingMs: 10_000,
    });
    expect(await summary()).toMatchObject({
      status: "completed",
      deadlineAt: NOW + 11_000,
      deadlinePaused: false,
      deadlineRemainingMs: 10_000,
    });
    await closeHost(host);
  });

  it("rejects malformed histories with a pause marker on terminal or non-gate pending states", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 10_000 } });
    const clock = new ControlledClock(NOW);
    const host = await openHost(fixture, { evaluator: gateThenSleepEvaluator(60_000), clock });
    const admitted = await host.admit(request(fixture, "req-malformed-pause"));
    const paused = await waitForHistory(
      host,
      admitted.runId,
      (value) =>
        value.deadlinePausedAt === NOW &&
        value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "valid paused gate history",
    );
    expect(validateHistoryDocument(JSON.parse(JSON.stringify(paused)) as unknown, admitted.runId)).toEqual(
      paused,
    );
    const clone = (): Record<string, unknown> =>
      JSON.parse(JSON.stringify(paused)) as Record<string, unknown>;
    for (const status of ["completed", "failed", "cancelled"] as const) {
      const malformed = clone();
      malformed["status"] = status;
      if (status === "completed") malformed["result"] = { ok: true };
      if (status === "failed") {
        malformed["failure"] = { code: "workflow_error", message: "failed" };
      }
      if (status === "cancelled") malformed["fence"] = { cancelled: true, at: NOW };
      expectInvalidState(() => validateHistoryDocument(malformed, admitted.runId));
    }
    const noPending = clone();
    noPending["entries"] = [];
    expectInvalidState(() => validateHistoryDocument(noPending, admitted.runId));
    await closeHost(host);

    const mixedFixture = makeFixture({ limits: { runDeadlineMs: 10_000 } });
    const mixedClock = new ControlledClock(NOW);
    const mixedHost = await openHost(mixedFixture, {
      evaluator: parallelGateSleepEvaluator(60_000),
      clock: mixedClock,
    });
    const mixedRun = await mixedHost.admit(request(mixedFixture, "req-malformed-pause-mixed"));
    const mixed = await waitForHistory(
      mixedHost,
      mixedRun.runId,
      (value) =>
        value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending") &&
        value.entries.some((entry) => entry.kind === "sleep" && entry.status === "pending"),
      "pending gate and sleep history",
    );
    expect(mixed.deadlinePausedAt).toBeUndefined();
    const malformedMixed = {
      ...(JSON.parse(JSON.stringify(mixed)) as Record<string, unknown>),
      deadlinePausedAt: NOW,
    };
    expectInvalidState(() => validateHistoryDocument(malformedMixed, mixedRun.runId));
    await closeHost(mixedHost);
  });

  it("keeps the clock running while a worker is active beside a pending gate, then pauses when only the gate remains", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 10_000 } });
    const clock = new ControlledClock(NOW);
    let releaseWorker: (() => void) | undefined;
    let workerEntered = false;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    const worker: TestWorkerPort = createTestWorkerPort({
      executor: "hc",
      beforeEffect: async () => {
        workerEntered = true;
        await workerGate;
      },
      respond: async () => ({ status: "settled", value: { ok: true } }),
    });
    const host = await openHost(fixture, {
      evaluator: parallelWaitEvaluator("gate"),
      clock,
      adapters: { hc: worker },
    });
    const admitted = await host.admit(request(fixture, "req-gate-active-worker"));
    const history = await waitForHistory(
      host,
      admitted.runId,
      (value) =>
        value.entries.some((entry) => entry.kind === "gate") &&
        value.entries.some((entry) => entry.kind === "agent"),
      "gate and agent history",
    );
    await flushUntil(() => workerEntered, "active worker entry");
    expect(history.deadlinePausedAt).toBeUndefined();
    clock.advance(600);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const running = await statusDetail(host, admitted.runId);
    expect(running).toMatchObject({
      status: "running",
      deadlinePaused: false,
      deadlineRemainingMs: 9_400,
    });

    releaseWorker?.();
    const waiting = await waitForStatus(host, admitted.runId, ["waiting"]);
    expect(waiting.status).toBe("waiting");
    const pausedHistory = await host.getHistory(admitted.runId);
    expect(pausedHistory?.deadlinePausedAt).toBe(NOW + 600);
    expect(pausedHistory?.deadlineAt).toBe(NOW + 10_000);
    const paused = await statusDetail(host, admitted.runId);
    expect(paused).toMatchObject({
      status: "waiting",
      deadlinePaused: true,
      deadlinePausedAt: NOW + 600,
      deadlineRemainingMs: 9_400,
    });
    clock.advance(3 * DAY);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await statusDetail(host, admitted.runId)).toMatchObject({
      deadlinePaused: true,
      deadlinePausedAt: NOW + 600,
      deadlineRemainingMs: 9_400,
    });
    const gateEntry = pausedHistory?.entries.find((entry) => entry.kind === "gate");
    await host.decideGate(admitted.runId, gateEntry?.gateId as string, "yes", {
      clientRequestId: "parallel-decide",
    });
    const completed = await waitForStatus(host, admitted.runId, ["completed"]);
    expect(completed.result?.value).toEqual({ results: ["yes", { ok: true }] });
    await closeHost(host);
  });

  it("cancels a paused gate-only wait, wakes the gate child and leaves the deadline valid", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 10_000 } });
    const clock = new ControlledClock(NOW);
    const host = await openHost(fixture, {
      evaluator: gateThenSleepEvaluator(60_000),
      clock,
    });
    const admitted = await host.admit(request(fixture, "req-gate-cancel"));
    const history = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.some((entry) => entry.kind === "gate" && entry.status === "pending"),
      "pending gate",
    );
    const childId = history.entries[0]?.childTaskId as string;
    clock.advance(3 * DAY);
    await host.cancel(admitted.runId);
    await flushUntil(async () => {
      const child = await host.getTaskRecord(childId);
      return child?.state.status === "terminal";
    }, "cancelled gate child terminal");
    expect((await host.getRunState(admitted.runId))?.status).toBe("cancelled");
    await expectReject(
      host.decideGate(admitted.runId, history.entries[0]?.gateId as string, "yes"),
      "run_terminal",
    );
    await closeHost(host);
  });

  it("still expires the run deadline when a gate is open beside a non-gate wait or hung worker", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 1_000 } });
    const clock = new ControlledClock(NOW);
    const host = await openHost(fixture, {
      evaluator: parallelWaitEvaluator("gate"),
      clock,
      adapters: {
        hc: createTestWorkerPort({
          executor: "hc",
          beforeEffect: async () => {
            await new Promise<void>(() => undefined);
          },
          respond: async () => ({ status: "settled", value: { ok: true } }),
        }),
      },
    });
    const admitted = await host.admit(request(fixture, "req-gate-hung-worker"));
    await waitForHistory(
      host,
      admitted.runId,
      (value) =>
        value.entries.some((entry) => entry.kind === "gate") &&
        value.entries.some((entry) => entry.kind === "agent"),
      "gate and hung agent history",
    );
    clock.advance(1_000);
    const failed = await waitForStatus(host, admitted.runId, ["failed"]);
    expect(failed.failure?.code).toBe("run_deadline_exceeded");
    const history = await host.getHistory(admitted.runId);
    expect(history?.deadlinePausedAt).toBeUndefined();
    await closeHost(host);

    const sleepFixture = makeFixture({ limits: { runDeadlineMs: 1_000 } });
    const sleepClock = new ControlledClock(NOW);
    const sleepHost = await openHost(sleepFixture, {
      evaluator: parallelGateSleepEvaluator(60_000),
      clock: sleepClock,
    });
    const sleepRun = await sleepHost.admit(request(sleepFixture, "req-gate-sleep-deadline"));
    await waitForHistory(
      sleepHost,
      sleepRun.runId,
      (value) =>
        value.status === "waiting" &&
        value.entries.some((entry) => entry.kind === "gate") &&
        value.entries.some((entry) => entry.kind === "sleep"),
      "gate and sleep history",
    );
    sleepClock.advance(1_000);
    const sleepFailed = await waitForStatus(sleepHost, sleepRun.runId, ["failed"]);
    expect(sleepFailed.failure?.code).toBe("run_deadline_exceeded");
    expect((await sleepHost.getHistory(sleepRun.runId))?.deadlinePausedAt).toBeUndefined();
    await closeHost(sleepHost);
  });
});

describe("v2 Phase 13 decisive gate windows, inspection consistency and persisted validation", () => {
  it("allows gate-only decisions past the original deadline, rejects decisions while another wait keeps the clock running, and guards a fatal fence without writes", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 5_000 } });
    let now = NOW;
    const clock: V2Clock = { now: () => now, setTimer: () => () => undefined };
    const host = await openHost(fixture, { evaluator: gateEvaluator(), clock });
    const admitted = await host.admit(request(fixture, "req-gate-deadline"));
    const history = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "gate",
      "gate entry",
    );
    const entry = history.entries[0];
    const gateId = entry?.gateId as string;
    now = NOW + 5_000;
    const allowed = await host.decideGate(admitted.runId, gateId, "accept", {
      clientRequestId: "deadline-allowed",
    });
    expect(allowed.decision).toBe("accept");
    const completed = await waitForStatus(host, admitted.runId, ["completed"]);
    expect(completed.result?.value).toEqual({ decision: "accept" });
    const extended = await host.getHistory(admitted.runId);
    expect(extended?.deadlineAt).toBe(NOW + 10_000);
    expect(extended?.deadlinePausedAt).toBeUndefined();
    await closeHost(host);

    // A pending sleep keeps the clock running, so a gate decision at the stale deadline is refused
    // without mutating history, events, gate state or receipts.
    const runningFixture = makeFixture({ limits: { runDeadlineMs: 5_000 } });
    let runningNow = NOW;
    const runningHost = await openHost(runningFixture, {
      evaluator: parallelGateSleepEvaluator(60_000),
      clock: { now: () => runningNow, setTimer: () => () => undefined },
    });
    const runningRun = await runningHost.admit(
      request(runningFixture, "req-gate-running-deadline"),
    );
    const runningHistory = await waitForHistory(
      runningHost,
      runningRun.runId,
      (value) =>
        value.entries.some((candidate) => candidate.kind === "gate" && candidate.status === "pending") &&
        value.entries.some((candidate) => candidate.kind === "sleep" && candidate.status === "pending"),
      "gate and sleep entry",
    );
    const runningGate = runningHistory.entries.find((candidate) => candidate.kind === "gate");
    const runningGateId = runningGate?.gateId as string;
    const runningChildBefore = JSON.stringify(
      await runningHost.getTaskRecord(runningGate?.childTaskId as string),
    );
    const runningEventsBefore = JSON.stringify(await runningHost.getEvents(runningRun.runId));
    const runningHistoryBefore = JSON.stringify(runningHistory);
    runningNow = NOW + 5_000;
    await expectReject(
      runningHost.decideGate(runningRun.runId, runningGateId, "yes", {
        clientRequestId: "running-deadline-denied",
      }),
      "run_deadline_exceeded",
    );
    expect((await runningHost.getGate(runningRun.runId, runningGateId))?.status).toBe("pending");
    expect(await runningHost.getGateReceipt("running-deadline-denied")).toBeUndefined();
    expect(JSON.stringify(await runningHost.getHistory(runningRun.runId))).toBe(
      runningHistoryBefore,
    );
    expect(JSON.stringify(await runningHost.getEvents(runningRun.runId))).toBe(
      runningEventsBefore,
    );
    expect(
      JSON.stringify(await runningHost.getTaskRecord(runningGate?.childTaskId as string)),
    ).toBe(runningChildBefore);
    await closeHost(runningHost);

    const replayFixture = makeFixture({ limits: { runDeadlineMs: 5_000 } });
    let replayNow = NOW;
    const replayHost = await openHost(replayFixture, {
      evaluator: gateEvaluator(),
      clock: { now: () => replayNow, setTimer: () => () => undefined },
    });
    const replayedRun = await replayHost.admit(request(replayFixture, "req-gate-replay-deadline"));
    const replayHistory = await waitForHistory(
      replayHost,
      replayedRun.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "gate",
      "replay gate entry",
    );
    const replayGateId = replayHistory.entries[0]?.gateId as string;
    const prior = await replayHost.decideGate(replayedRun.runId, replayGateId, "accept", {
      clientRequestId: "replay-deadline",
    });
    replayNow = NOW + 5_000;
    const replayed = await replayHost.decideGate(replayedRun.runId, replayGateId, "accept", {
      clientRequestId: "replay-deadline",
    });
    expect(replayed).toEqual(prior);
    expect(
      (await replayHost.getEvents(replayedRun.runId)).filter(
        (event) => event.event.kind === "gate_decided",
      ),
    ).toHaveLength(1);
    await closeHost(replayHost);

    const fatalFixture = makeFixture();
    let furyEntered = false;
    let releaseSettlement: (() => void) | undefined;
    const settlementPause = new Promise<void>((resolve) => {
      releaseSettlement = resolve;
    });
    const worker = createTestWorkerPort({
      executor: "hc",
      respond: async () => ({
        status: "failed",
        failure: { code: "policy_denied", message: "fatal fence" },
      }),
    });
    const fatalHost = await openHost(fatalFixture, {
      evaluator: parallelWaitEvaluator("gate", 1_000),
      clock: new ControlledClock(),
      adapters: { hc: worker },
      hooks: {
        beforeSettlement: async () => {
          if (furyEntered) return;
          furyEntered = true;
          await settlementPause;
        },
      },
    });
    const fatalRun = await fatalHost.admit(request(fatalFixture, "req-gate-fatal-window"));
    await flushUntil(() => furyEntered, "fatal settlement pause");
    const fencedHistory = await fatalHost.getHistory(fatalRun.runId);
    expect(fencedHistory?.fence.fatal?.code).toBe("policy_denied");
    const fencedEntry = fencedHistory?.entries.find((candidate) => candidate.kind === "gate");
    const fencedGateId = fencedEntry?.gateId as string;
    const fencedChildBefore = JSON.stringify(
      await fatalHost.getTaskRecord(fencedEntry?.childTaskId as string),
    );
    const fencedEventsBefore = JSON.stringify(await fatalHost.getEvents(fatalRun.runId));
    const fencedHistoryBefore = JSON.stringify(fencedHistory);
    await expectReject(
      fatalHost.decideGate(fatalRun.runId, fencedGateId, "yes", {
        clientRequestId: "fatal-denied",
      }),
      "run_terminal",
    );
    expect((await fatalHost.getGate(fatalRun.runId, fencedGateId))?.status).toBe("pending");
    expect(await fatalHost.getGateReceipt("fatal-denied")).toBeUndefined();
    expect(JSON.stringify(await fatalHost.getHistory(fatalRun.runId))).toBe(fencedHistoryBefore);
    expect(JSON.stringify(await fatalHost.getEvents(fatalRun.runId))).toBe(fencedEventsBefore);
    expect(
      JSON.stringify(await fatalHost.getTaskRecord(fencedEntry?.childTaskId as string)),
    ).toBe(fencedChildBefore);
    releaseSettlement?.();
    const failed = await waitForStatus(fatalHost, fatalRun.runId, ["failed"]);
    expect(failed.failure?.code).toBe("policy_denied");
    await closeHost(fatalHost);
  });

  it("keeps gate listing, run listing and status snapshots consistent while decisions commit concurrently", async () => {
    const fixture = makeFixture();
    const host = await openHost(fixture, { evaluator: gateEvaluator() });
    interface PendingGate {
      readonly runId: string;
      readonly gateId: string;
    }
    const pending: PendingGate[] = [];
    const runIds: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const admitted = await host.admit(request(fixture, `req-consistent-${String(index)}`));
      runIds.push(admitted.runId);
      const history = await waitForHistory(
        host,
        admitted.runId,
        (value) => value.entries.length === 1 && value.entries[0]?.kind === "gate",
        `gate entry ${String(index)}`,
      );
      pending.push({
        runId: admitted.runId,
        gateId: history.entries[0]?.gateId as string,
      });
    }
    let done = false;
    let observations = 0;
    const errors: unknown[] = [];
    const inspector = (async () => {
      while (!done) {
        for (const gate of pending) {
          try {
            const statusResult = (await handleRunsRpc(
              "run.status",
              { runId: gate.runId },
              host,
            )) as { readonly run: RunDetail };
            observations += 1;
            for (const listed of statusResult.run.gates ?? []) {
              const operation = (statusResult.run.operations ?? []).find(
                (candidate) => candidate.gateId === listed.gateId,
              );
              expect(operation, `gate ${listed.gateId} has no matching operation`).toBeDefined();
              expect(operation?.status).toBe(listed.status === "pending" ? "pending" : "settled");
            }
            const inspection = await host.inspectRun(gate.runId);
            if (inspection.history !== undefined) {
              for (const listed of inspection.gates) {
                const entry = inspection.history.entries.find(
                  (candidate) => candidate.key === listed.operationKey,
                );
                expect(entry, `gate ${listed.gateId} has no matching history entry`).toBeDefined();
                expect(entry?.status).toBe(listed.status === "pending" ? "pending" : "settled");
              }
            }
            await host.listRunGates(gate.runId);
            await host.listGates(gate.runId);
            await host.listGates();
            await host.getGate(gate.runId, gate.gateId);
          } catch (error) {
            errors.push(error);
          }
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    })();
    await Promise.all(
      pending.map((gate, index) =>
        host.decideGate(gate.runId, gate.gateId, "accept", {
          clientRequestId: `decide-consistent-${String(index)}`,
        }),
      ),
    );
    done = true;
    await inspector;
    expect(errors).toEqual([]);
    expect(observations).toBeGreaterThan(0);
    for (const runId of runIds) {
      await waitForStatus(host, runId, ["completed"]);
    }
    await closeHost(host);
  });

  it("validates deterministic gate identity, receipt identity and decision consistency and fails closed on malformed persisted state", async () => {
    const operationKey = "run-1::0";
    const gateId = gateIdForOperation(operationKey);
    const validGate: GateDocumentValue = {
      version: 1,
      runId: "run-1",
      gateId,
      operationKey,
      invocationId: "inv:valid",
      branchPath: "",
      ordinal: 0,
      question: "Proceed?",
      choices: ["ok"],
      status: "pending",
      decision: null,
      comment: null,
      clientRequestId: null,
      decidedAt: null,
      decidedBy: null,
      decidedVia: null,
      createdAt: 1,
    };
    expect(validateGateDocument(validGate)).toEqual(validGate);
    const forgedKey = "forged-key";
    expectInvalidState(() =>
      validateGateDocument({
        ...validGate,
        operationKey: forgedKey,
        gateId: gateIdForOperation(forgedKey),
      }),
    );
    const validReceipt: GateReceiptDocumentValue = {
      requestId: "decide-1",
      homeIdentity: "home-1",
      requestDigest: gateDecisionDigest({
        homeIdentity: "home-1",
        runId: "run-1",
        gateId,
        decision: "ok",
      }),
      runId: "run-1",
      gateId,
      operationKey,
      decision: "ok",
      comment: null,
      decidedBy: null,
      decidedVia: null,
      decidedAt: 10,
      createdAt: 10,
    };
    expect(
      validateGateReceiptDocument(validReceipt, {
        requestId: "decide-1",
        homeIdentity: "home-1",
      }),
    ).toEqual(validReceipt);
    expectInvalidState(() =>
      validateGateReceiptDocument(
        {
          ...validReceipt,
          requestDigest: gateDecisionDigest({
            homeIdentity: "home-1",
            runId: "run-1",
            gateId,
            decision: "different",
          }),
        },
        { requestId: "decide-1", homeIdentity: "home-1" },
      ),
    );
    expectInvalidState(() =>
      validateGateReceiptDocument(
        {
          ...validReceipt,
          operationKey: forgedKey,
          gateId: gateIdForOperation(forgedKey),
        },
        { requestId: "decide-1", homeIdentity: "home-1" },
      ),
    );

    const fixture = makeFixture();
    const host = await openHost(fixture, { evaluator: gateEvaluator() });
    const admitted = await host.admit(request(fixture, "req-malformed-gate"));
    const history = await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "gate",
      "malformed gate entry",
    );
    const malformedGateId = history.entries[0]?.gateId as string;
    await host.decideGate(admitted.runId, malformedGateId, "accept", {
      clientRequestId: "decide-sealed",
    });
    await waitForStatus(host, admitted.runId, ["completed"]);
    const homeIdentity = host.home.identity;
    await closeHost(host);

    const gateTampered = await openHost(fixture, {
      evaluator: gateEvaluator(),
      storage: await tamperedStorage(fixture, (doc) => {
        if (
          doc.kind === V2_GATE_DOC_KIND &&
          doc.key === gateDocumentKey(admitted.runId, malformedGateId)
        ) {
          doc.value["decision"] = "reject";
          return doc.value;
        }
        return undefined;
      }),
    });
    await expectReject(gateTampered.getGate(admitted.runId, malformedGateId), "invalid_run_state");
    await expectReject(gateTampered.listRunGates(admitted.runId), "invalid_run_state");
    await expectReject(
      handleRunsRpc("run.status", { runId: admitted.runId }, gateTampered),
      "invalid_run_state",
    );
    await closeHost(gateTampered);

    const digestTampered = await openHost(fixture, {
      evaluator: gateEvaluator(),
      storage: await tamperedStorage(fixture, (doc) => {
        if (
          doc.kind === V2_GATE_RECEIPT_DOC_KIND &&
          doc.key === gateReceiptKey(homeIdentity, "decide-sealed")
        ) {
          doc.value["decision"] = "reject";
          return doc.value;
        }
        return undefined;
      }),
    });
    await expectReject(digestTampered.getGateReceipt("decide-sealed"), "invalid_run_state");
    await expectReject(
      digestTampered.decideGate(admitted.runId, malformedGateId, "accept", {
        clientRequestId: "decide-sealed",
      }),
      "invalid_run_state",
    );
    await closeHost(digestTampered);

    const forgedReceipt = await openHost(fixture, {
      evaluator: gateEvaluator(),
      storage: await tamperedStorage(fixture, (doc) => {
        if (
          doc.kind === V2_GATE_RECEIPT_DOC_KIND &&
          doc.key === gateReceiptKey(homeIdentity, "decide-sealed")
        ) {
          doc.value["decision"] = "reject";
          const comment =
            doc.value["comment"] === null || doc.value["comment"] === undefined
              ? undefined
              : (doc.value["comment"] as string);
          doc.value["requestDigest"] = gateDecisionDigest({
            homeIdentity: doc.value["homeIdentity"] as string,
            runId: doc.value["runId"] as string,
            gateId: doc.value["gateId"] as string,
            decision: "reject",
            ...(comment === undefined ? {} : { comment }),
          });
          return doc.value;
        }
        return undefined;
      }),
    });
    await expectReject(forgedReceipt.getGateReceipt("decide-sealed"), "invalid_run_state");
    await expectReject(
      forgedReceipt.decideGate(admitted.runId, malformedGateId, "reject", {
        clientRequestId: "decide-sealed",
      }),
      "invalid_run_state",
    );
    await closeHost(forgedReceipt);
  });

  it("fails closed on a forged admission receipt digest or identity instead of replaying the prior run", async () => {
    const fixture = makeFixture();
    const host = await openHost(fixture, { evaluator: gateEvaluator() });
    const requestId = "req-receipt-forged";
    const admitted = await host.admit(request(fixture, requestId));
    await waitForHistory(
      host,
      admitted.runId,
      (value) => value.entries.length === 1 && value.entries[0]?.kind === "gate",
      "receipt gate entry",
    );
    const homeIdentity = host.home.identity;
    const original = await host.getReceipt(requestId);
    expect(original).toBeDefined();
    if (original === undefined) return;
    const originalDigest = requestDigestFor({
      homeIdentity,
      sourceSha256: requestSourceDigest(SOURCE),
      projectRoot: realpathSync(fixture.project),
      input: {},
      options: { limits: {}, requireCostCap: false },
    });
    expect(original.requestDigest).toBe(originalDigest);
    expect(
      validateReceiptDocument(original, { requestId, homeIdentity }),
    ).toEqual(original);
    expectInvalidState(() =>
      validateReceiptDocument(
        { ...original, requestId: "req-other" },
        { requestId, homeIdentity },
      ),
    );
    expectInvalidState(() =>
      validateReceiptDocument(
        { ...original, homeIdentity: "other-home" },
        { requestId, homeIdentity },
      ),
    );
    await closeHost(host);

    const forgedSource = `${SOURCE}\n// forged payload\n`;
    const forgedDigest = requestDigestFor({
      homeIdentity,
      sourceSha256: requestSourceDigest(forgedSource),
      projectRoot: realpathSync(fixture.project),
      input: {},
      options: { limits: {}, requireCostCap: false },
    });
    const forged = await openHost(fixture, {
      evaluator: gateEvaluator(),
      storage: await tamperedStorage(fixture, (doc) => {
        if (doc.kind === V2_RECEIPT_DOC_KIND && doc.key === receiptKey(homeIdentity, requestId)) {
          doc.value["requestDigest"] = forgedDigest;
          return doc.value;
        }
        return undefined;
      }),
    });
    await expectReject(forged.getReceipt(requestId), "invalid_run_state");
    await expectReject(
      forged.admit({
        requestId,
        source: forgedSource,
        cwd: fixture.project,
        input: {},
      }),
      "invalid_run_state",
    );
    await closeHost(forged);

    const identityForged = await openHost(fixture, {
      evaluator: gateEvaluator(),
      storage: await tamperedStorage(fixture, (doc) => {
        if (doc.kind === V2_RECEIPT_DOC_KIND && doc.key === receiptKey(homeIdentity, requestId)) {
          doc.value["requestId"] = "req-other";
          return doc.value;
        }
        return undefined;
      }),
    });
    await expectReject(identityForged.getReceipt(requestId), "invalid_run_state");
    await expectReject(
      identityForged.admit(request(fixture, requestId)),
      "invalid_run_state",
    );
    await closeHost(identityForged);
  });
});

async function waitForNotificationCount(
  readCount: () => number,
  target: number,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (readCount() < target) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}: count=${String(readCount())} target=${String(target)}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

describe("v2 Phase 14 deadline notifications", () => {
  it("notifies work watchers when a blocked evaluation hits the run deadline without another run", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 1_000 } });
    const clock = new ControlledClock(NOW);
    let evaluatorCalls = 0;
    let markEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseEvaluator: (() => void) | undefined;
    const evaluatorRelease = new Promise<void>((resolve) => {
      releaseEvaluator = resolve;
    });
    let enteredHistorySignature = "";
    const evaluator: V2WorkflowEvaluator = async (request) => {
      evaluatorCalls += 1;
      const container = request.history.find(
        (entry) => entry.branchPath === "" && entry.ordinal === 0,
      );
      if (container === undefined) {
        return resultFor(request, {
          kind: "blocked",
          consumed: [],
          pendingKeys: [],
          commands: [
            {
              kind: "parallel",
              branchPath: "",
              ordinal: 0,
              args: { items: ["agent", "sleep"], concurrency: 2 } as never,
              schema: null,
            },
          ],
        });
      }
      const agent = request.history.find(
        (entry) => entry.branchPath === "0.0" && entry.ordinal === 0,
      );
      const sleep = request.history.find(
        (entry) => entry.branchPath === "0.1" && entry.ordinal === 0,
      );
      if (agent === undefined || sleep === undefined) {
        const commands: Extract<ReplayOutcome, { kind: "blocked" }>["commands"] = [];
        if (agent === undefined) {
          commands.push({
            kind: "agent",
            branchPath: "0.0",
            ordinal: 0,
            args: { role: "worker", prompt: "Fast" },
            schema: AGENT_SCHEMA as never,
          });
        }
        if (sleep === undefined) {
          commands.push({
            kind: "sleep",
            branchPath: "0.1",
            ordinal: 0,
            args: { ms: 60_000 },
            schema: null,
          });
        }
        return resultFor(request, {
          kind: "blocked",
          consumed: request.history.map(traceOf),
          pendingKeys: [],
          commands,
        });
      }
      enteredHistorySignature = `${agent.status}:${sleep.status}`;
      markEntered?.();
      await evaluatorRelease;
      return resultFor(request, {
        kind: "blocked",
        consumed: request.history.map(traceOf),
        pendingKeys: [sleep.key],
        commands: [],
      });
    };
    const worker = createTestWorkerPort({
      executor: "hc",
      respond: async () => ({ status: "settled", value: { ok: true } }),
    });
    const host = await openHost(fixture, {
      evaluator,
      clock,
      adapters: { hc: worker },
    });
    let notificationCount = 0;
    const unsubscribe = host.subscribeWork(() => {
      notificationCount += 1;
    });
    try {
      const admitted = await host.admit(request(fixture, "req-blocked-deadline"));
      await entered;
      expect(evaluatorCalls).toBeGreaterThanOrEqual(3);
      expect(enteredHistorySignature).toBe("settled:pending");
      const baseline = notificationCount;
      clock.set(NOW + 1_000);
      releaseEvaluator?.();
      await waitForNotificationCount(
        () => notificationCount,
        baseline + 1,
        "blocked-evaluation deadline notification",
      );
      const failed = await waitForStatus(host, admitted.runId, ["failed"]);
      expect(failed.failure?.code).toBe("run_deadline_exceeded");
    } finally {
      releaseEvaluator?.();
      unsubscribe();
      await closeHost(host);
    }
  });

  it("notifies work watchers when a no-terminal-child settlement hits the run deadline without another run", async () => {
    const fixture = makeFixture({ limits: { runDeadlineMs: 1_000 } });
    const clock = new ControlledClock(NOW);
    const evaluator: V2WorkflowEvaluator = async (request) => {
      const container = request.history.find(
        (entry) => entry.branchPath === "" && entry.ordinal === 0,
      );
      if (container === undefined) {
        return resultFor(request, {
          kind: "blocked",
          consumed: [],
          pendingKeys: [],
          commands: [
            {
              kind: "parallel",
              branchPath: "",
              ordinal: 0,
              args: { items: ["gate", "sleep"], concurrency: 2 } as never,
              schema: null,
            },
          ],
        });
      }
      const gate = request.history.find(
        (entry) => entry.branchPath === "0.0" && entry.ordinal === 0,
      );
      const sleep = request.history.find(
        (entry) => entry.branchPath === "0.1" && entry.ordinal === 0,
      );
      const commands: Extract<ReplayOutcome, { kind: "blocked" }>["commands"] = [];
      if (gate === undefined) {
        commands.push({
          kind: "gate",
          branchPath: "0.0",
          ordinal: 0,
          args: { question: "Proceed?", choices: ["yes"] },
          schema: null,
        });
      }
      if (sleep === undefined) {
        commands.push({
          kind: "sleep",
          branchPath: "0.1",
          ordinal: 0,
          args: { ms: 60_000 },
          schema: null,
        });
      }
      const consumed = request.history.map(traceOf);
      const pendingKeys = request.history
        .filter((entry) => entry.kind !== "parallel" && entry.status === "pending")
        .map((entry) => entry.key);
      if (commands.length > 0 || pendingKeys.length > 0) {
        return resultFor(request, { kind: "blocked", consumed, pendingKeys, commands });
      }
      return resultFor(request, { kind: "complete", consumed, result: { done: true } });
    };
    let armAdvance = false;
    let advanced = false;
    let sleepChildId: number | undefined;
    const first = await openHost(fixture, { evaluator, clock });
    const admitted = await first.admit(request(fixture, "req-no-terminal-deadline"));
    await waitForHistory(
      first,
      admitted.runId,
      (value) =>
        value.status === "waiting" &&
        value.entries.some((entry) => entry.kind === "gate") &&
        value.entries.some((entry) => entry.kind === "sleep"),
      "gate and sleep branches pending",
    );
    await closeHost(first);
    const baseStorage = await openNodeSqliteStorage(join(fixture.home, "argos.sqlite"));
    const storage = new Proxy(baseStorage, {
      get(target, property) {
        if (property === "task") {
          return async (id: unknown, context: unknown) => {
            const record = await (target.task as (...args: unknown[]) => Promise<any>).call(
              target,
              id,
              context,
            );
            if (armAdvance && !advanced && sleepChildId !== undefined && Number(id) === sleepChildId) {
              advanced = true;
              clock.set(NOW + 1_000);
            }
            return record;
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as unknown as V2HostOptions["storage"];
    const host = await openHost(fixture, { evaluator, clock, storage });
    let notificationCount = 0;
    const unsubscribe = host.subscribeWork(() => {
      notificationCount += 1;
    });
    try {
      const history = await host.getHistory(admitted.runId);
      expect(history?.status).toBe("waiting");
      const gateEntry = history?.entries.find((entry) => entry.kind === "gate");
      const sleepEntry = history?.entries.find((entry) => entry.kind === "sleep");
      sleepChildId = Number(sleepEntry?.childTaskId);
      expect(Number.isInteger(sleepChildId)).toBe(true);
      const baseline = notificationCount;
      clock.set(NOW + 999);
      armAdvance = true;
      await host.decideGate(admitted.runId, gateEntry?.gateId as string, "yes");
      await waitForNotificationCount(
        () => notificationCount,
        baseline + 2,
        "no-terminal-child settlement deadline notification",
      );
      expect(advanced).toBe(true);
      const failed = await waitForStatus(host, admitted.runId, ["failed"]);
      expect(failed.failure?.code).toBe("run_deadline_exceeded");
      expect(await host.listRunIds()).toEqual([admitted.runId]);
    } finally {
      unsubscribe();
      await closeHost(host);
    }
  });
});
