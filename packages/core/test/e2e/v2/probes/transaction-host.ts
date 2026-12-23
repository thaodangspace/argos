/**
 * Argos v2 Phase 2 E2E-only transaction probe: a synthetic workflow with no external executor.
 *
 * The probe uses only the public `@earendil-works/pi-durable` surface and is deliberately self-contained
 * (it imports no relative module, so Node 26 can also execute this file directly as the owner child
 * process). It proves three commit groups inside the one authoritative Argos effect document
 * (`argos.v2.probe.effects`, session-scoped, keyed by runId), with pi-durable owning the root/child
 * tasks, their child wait (`status: "waiting"` + `runtime.outcomes()`), and wakeups:
 *
 *   1. admission: run effect document + conversation-owned root task + request receipt in one commit;
 *   2. dispatch:  command intent + budget reservation + owned child task + projection + checkpoint +
 *                 event cursor in one commit (re-checks the cancellation fence inside the commit);
 *   3. settlement: child result or stable failure + operation projection + result document +
 *                  checkpoint + event cursor in one commit.
 *
 * The same code runs in-process (for exception injection and a concurrent cancellation fence) and as a
 * separate file-backed owner (for named-barrier SIGKILL before/after a commit).
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  Harness,
  createRegistry,
  defineDocFamily,
  defineExtension,
  defineTask,
  type TaskId,
  type TaskOutcome,
  type TaskRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

// ------------------------------------------------------------------ constants and public values

export const EFFECTS_DOC_KIND = "argos.v2.probe.effects";
export const RECEIPTS_DOC_KIND = "argos.v2.probe.receipts";
export const ROOT_TASK_NAME = "argos.v2.probe.root";
export const CHILD_TASK_NAME = "argos.v2.probe.child";
export const PROBE_SUCCESS_VALUE = 41;
export const PROBE_FAILURE_CODE = "probe_stable_failure";

export type ProbeOutcomeKind = "success" | "failure";

export class ProbeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProbeError";
    this.code = code;
  }
}

export function isProbeError(error: unknown): error is ProbeError {
  return error instanceof ProbeError;
}

export function operationKeyFor(runId: string, branchPath: string, ordinal: number): string {
  return `${runId}:${branchPath}:${String(ordinal)}`;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
    .join(",")}}`;
}

export function canonicalDigest(value: unknown): string {
  return createHash("sha256").update(canonicalize(value)).digest("hex");
}

export interface ProbeOperationInput {
  readonly branchPath: string;
  readonly ordinal: number;
  readonly argDigest: string;
  readonly outcome: ProbeOutcomeKind;
  readonly value?: number;
  readonly stableCode?: string;
}

export interface AdmitInput {
  readonly requestId: string;
  readonly runId: string;
  readonly payload: unknown;
  readonly operation: ProbeOperationInput;
}

export function probeAdmitInput(scenario: string, outcome: ProbeOutcomeKind): AdmitInput {
  const runId = `run-${scenario}-${outcome}`;
  const requestId = `req-${scenario}-${outcome}`;
  return {
    runId,
    requestId,
    payload: { scenario, outcome },
    operation: {
      branchPath: scenario,
      ordinal: 1,
      argDigest: canonicalDigest({ kind: "probe-operation", scenario, outcome }),
      outcome,
      ...(outcome === "success"
        ? { value: PROBE_SUCCESS_VALUE }
        : { stableCode: PROBE_FAILURE_CODE }),
    },
  };
}

export const OWNER_SCENARIOS = [
  "admission-before-commit",
  "admission-after-commit",
  "dispatch-before-commit",
  "dispatch-after-commit",
  "settlement-before-commit",
  "settlement-after-commit",
] as const;

export type OwnerScenario = (typeof OWNER_SCENARIOS)[number];

const OWNER_BARRIERS: Readonly<Record<OwnerScenario, string>> = {
  "admission-before-commit": "before-admission-commit",
  "admission-after-commit": "after-admission-commit",
  "dispatch-before-commit": "before-dispatch-commit",
  "dispatch-after-commit": "after-dispatch-commit",
  "settlement-before-commit": "before-settlement-commit",
  "settlement-after-commit": "after-settlement-commit",
};

export function ownerBarrierName(scenario: OwnerScenario): string {
  return OWNER_BARRIERS[scenario];
}

// ------------------------------------------------------------------ document shapes

export type EffectEventType = "run_admitted" | "dispatch_intent" | "settlement" | "run_cancelled";

export type EffectEventValue = {
  cursor: number;
  type: EffectEventType;
  operationKey: string | null;
  detail: string | null;
};

export type IntentValue = {
  key: string;
  branchPath: string;
  ordinal: number;
  argDigest: string;
  childTaskId: string;
};

export type FailureValue = {
  code: string;
  message: string;
};

export type ResultValue =
  | { kind: "success"; value: number }
  | { kind: "failure"; code: string; message: string };

export type RootResultValue = ResultValue | { cancelled: true };

export type OperationProjectionValue = {
  key: string;
  branchPath: string;
  ordinal: number;
  argDigest: string;
  childTaskId: string | null;
  status: "intended" | "settled" | "failed";
  outcome: ProbeOutcomeKind | null;
  result: number | null;
  failure: FailureValue | null;
};

export type ReservationsValue = {
  operations: number;
  workers: number;
  attempts: number;
  activeWorkers: number;
};

export type EffectsDocValue = {
  runId: string;
  requestId: string;
  payloadDigest: string;
  rootTaskId: string;
  status: "admitted" | "waiting" | "settled" | "failed" | "cancelled";
  cursor: number;
  events: EffectEventValue[];
  intents: IntentValue[];
  operations: OperationProjectionValue[];
  reservations: ReservationsValue;
  result: ResultValue | null;
  fence: { cancelled: boolean; at: number | null };
};

export type ReceiptDocValue = {
  runId: string;
  rootTaskId: string;
  payloadDigest: string;
  createdAt: number;
};

function emptyEffectsSeed(
  runId: string,
  requestId: string,
  payloadDigest: string,
  rootTaskId: string,
): EffectsDocValue {
  return {
    runId,
    requestId,
    payloadDigest,
    rootTaskId,
    status: "admitted",
    cursor: 0,
    events: [],
    intents: [],
    operations: [],
    reservations: { operations: 0, workers: 0, attempts: 0, activeWorkers: 0 },
    result: null,
    fence: { cancelled: false, at: null },
  };
}

export const EffectsDocFamily = defineDocFamily<EffectsDocValue, EffectsDocValue>({
  kind: EFFECTS_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({
    runId: seed.runId,
    requestId: seed.requestId,
    payloadDigest: seed.payloadDigest,
    rootTaskId: seed.rootTaskId,
    status: seed.status,
    cursor: seed.cursor,
    events: seed.events.map((event) => ({ ...event })),
    intents: seed.intents.map((intent) => ({ ...intent })),
    operations: seed.operations.map((operation) => ({
      ...operation,
      failure: operation.failure === null ? null : { ...operation.failure },
    })),
    reservations: { ...seed.reservations },
    result:
      seed.result === null
        ? null
        : seed.result.kind === "success"
          ? { ...seed.result }
          : { ...seed.result },
    fence: { ...seed.fence },
  }),
  checkpointWhen: () => true,
});

function emptyReceiptSeed(): ReceiptDocValue {
  return { runId: "", rootTaskId: "", payloadDigest: "", createdAt: 0 };
}

export const ReceiptDocFamily = defineDocFamily<ReceiptDocValue, ReceiptDocValue>({
  kind: RECEIPTS_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({
    runId: seed.runId,
    rootTaskId: seed.rootTaskId,
    payloadDigest: seed.payloadDigest,
    createdAt: seed.createdAt,
  }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ fault injection and interrupters

export interface ProbeFaults {
  admission?: boolean;
  dispatch?: boolean;
  settlement?: boolean;
  child?: boolean;
}

export type InjectedCommitKey = "dispatch" | "settlement";

export interface CommitInterrupters {
  beforeAdmissionCommit?(): Promise<void> | void;
  afterAdmissionCommit?(): Promise<void> | void;
  beforeDispatchCommit?(): Promise<void> | void;
  afterDispatchCommit?(): Promise<void> | void;
  beforeSettlementCommit?(): Promise<void> | void;
  afterSettlementCommit?(): Promise<void> | void;
  beforeChildCommit?(): Promise<void> | void;
  afterChildCommit?(): Promise<void> | void;
  afterInjectedAbort?(key: InjectedCommitKey): Promise<void> | void;
}

function injectFault(faults: ProbeFaults, key: keyof ProbeFaults): void {
  if (faults[key] === true) {
    faults[key] = false;
    throw new ProbeError("injected_commit", `injected exception inside ${key} commit`);
  }
}

function isInjectedCommit(error: unknown, key: InjectedCommitKey): boolean {
  return (
    error instanceof ProbeError &&
    error.code === "injected_commit" &&
    error.message === `injected exception inside ${key} commit`
  );
}

// ------------------------------------------------------------------ tasks

interface RootOperationInput {
  readonly key: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly argDigest: string;
  readonly outcome: ProbeOutcomeKind;
  readonly value?: number;
  readonly stableCode?: string;
}

interface RootInput {
  readonly runId: string;
  readonly requestId: string;
  readonly payloadDigest: string;
  readonly operation: RootOperationInput;
}

interface ChildInput {
  readonly runId: string;
  readonly operationKey: string;
  readonly outcome: ProbeOutcomeKind;
  readonly value?: number;
  readonly stableCode?: string;
}

interface ChildResult {
  readonly value: number;
}

interface ChildCheckpoint {
  phase: "run";
}

type RootCheckpoint =
  | {
      readonly phase: "dispatch";
      readonly cursor: number;
      readonly operationKey: string;
      readonly childTaskId: null;
    }
  | {
      readonly phase: "settle";
      readonly cursor: number;
      readonly operationKey: string;
      readonly childTaskId: string;
    }
  | {
      readonly phase: "done";
      readonly cursor: number;
      readonly operationKey: string;
      readonly childTaskId: string;
    };

interface TaskOptions {
  readonly hooks: CommitInterrupters;
  readonly faults: ProbeFaults;
}

function childInputFor(runId: string, operation: RootOperationInput): ChildInput {
  return {
    runId,
    operationKey: operation.key,
    outcome: operation.outcome,
    ...(operation.value === undefined ? {} : { value: operation.value }),
    ...(operation.stableCode === undefined ? {} : { stableCode: operation.stableCode }),
  };
}

function rootOperationFor(runId: string, operation: ProbeOperationInput): RootOperationInput {
  return {
    key: operationKeyFor(runId, operation.branchPath, operation.ordinal),
    branchPath: operation.branchPath,
    ordinal: operation.ordinal,
    argDigest: operation.argDigest,
    outcome: operation.outcome,
    ...(operation.value === undefined ? {} : { value: operation.value }),
    ...(operation.stableCode === undefined ? {} : { stableCode: operation.stableCode }),
  };
}

function createChildTaskDefinition(options: TaskOptions) {
  return defineTask<ChildInput, ChildCheckpoint, ChildResult>({
    name: CHILD_TASK_NAME,
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        await options.hooks.beforeChildCommit?.();
        await runtime.commit(async () => {
          injectFault(options.faults, "child");
          if (task.input.outcome === "failure") {
            return {
              status: "terminal",
              outcome: {
                status: "failed",
                error: {
                  message: task.input.stableCode ?? PROBE_FAILURE_CODE,
                  detail: { operationKey: task.input.operationKey },
                },
              },
            };
          }
          return {
            status: "terminal",
            outcome: {
              status: "completed",
              result: { value: task.input.value ?? 0 },
            },
          };
        }, context);
        await options.hooks.afterChildCommit?.();
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", result: { value: -1 } } }),
        context,
      );
    },
  });
}

function failureFromOutcome(
  outcome: TaskOutcome<ChildResult>,
  operationKey: string,
): FailureValue {
  if (outcome.status === "failed") {
    const code = outcome.error.message;
    return { code, message: code };
  }
  const code = `child_${outcome.status}`;
  return { code, message: `child task ended ${outcome.status} for ${operationKey}` };
}

function createRootTaskDefinition(
  options: TaskOptions,
  childTask: ReturnType<typeof createChildTaskDefinition>,
) {
  return defineTask<RootInput, RootCheckpoint, RootResultValue>({
    name: ROOT_TASK_NAME,
    version: 1,
    initial: (input) => ({
      phase: "dispatch",
      cursor: 0,
      operationKey: input.operation.key,
      childTaskId: null,
    }),
    phases: {
      dispatch: async (task, runtime, context) => {
        const checkpoint = task.state.checkpoint;
        const input = task.input;
        const hook = options.hooks;
        const faults = options.faults;
        await hook.beforeDispatchCommit?.();
        for (let attempt = 0; ; attempt += 1) {
          try {
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(
                EffectsDocFamily,
                input.runId,
                emptyEffectsSeed(
                  input.runId,
                  input.requestId,
                  input.payloadDigest,
                  String(task.id),
                ),
              );
              if (doc.fence.cancelled) {
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "aborted" as const,
                    result: { cancelled: true },
                  },
                };
              }
              const existing = doc.intents.find((intent) => intent.key === input.operation.key);
              if (existing !== undefined) {
                const childId = Number(existing.childTaskId) as TaskId<ChildResult>;
                const child = await tx.task(childId);
                if (child === undefined) {
                  throw new ProbeError(
                    "orphaned_intent",
                    `intent ${input.operation.key} names missing child task ${existing.childTaskId}`,
                  );
                }
                return {
                  status: "waiting" as const,
                  on: [childId],
                  policy: "allSettled" as const,
                  checkpoint: {
                    phase: "settle" as const,
                    cursor: doc.cursor,
                    operationKey: input.operation.key,
                    childTaskId: existing.childTaskId,
                  },
                };
              }
              const childId = await tx.createTask(
                childTask,
                childInputFor(input.runId, input.operation),
                { ownership: { kind: "task" as const, taskId: task.id } },
              );
              const childTaskId = String(childId);
              const cursor = doc.cursor + 1;
              doc.status = "waiting";
              doc.intents.push({
                key: input.operation.key,
                branchPath: input.operation.branchPath,
                ordinal: input.operation.ordinal,
                argDigest: input.operation.argDigest,
                childTaskId,
              });
              doc.operations.push({
                key: input.operation.key,
                branchPath: input.operation.branchPath,
                ordinal: input.operation.ordinal,
                argDigest: input.operation.argDigest,
                childTaskId,
                status: "intended",
                outcome: null,
                result: null,
                failure: null,
              });
              doc.reservations.operations += 1;
              doc.reservations.workers += 1;
              doc.reservations.attempts += 1;
              doc.reservations.activeWorkers += 1;
              doc.events.push({
                cursor,
                type: "dispatch_intent",
                operationKey: input.operation.key,
                detail: input.operation.argDigest,
              });
              doc.cursor = cursor;
              injectFault(faults, "dispatch");
              return {
                status: "waiting" as const,
                on: [childId],
                policy: "allSettled" as const,
                checkpoint: {
                  phase: "settle" as const,
                  cursor,
                  operationKey: input.operation.key,
                  childTaskId,
                },
              };
            }, context);
            await hook.afterDispatchCommit?.();
            return;
          } catch (error) {
            if (attempt === 0 && isInjectedCommit(error, "dispatch")) {
              await hook.afterInjectedAbort?.("dispatch");
              continue;
            }
            throw error;
          }
        }
      },

      settle: async (task, runtime, context) => {
        const checkpoint = task.state.checkpoint;
        const input = task.input;
        const hook = options.hooks;
        const faults = options.faults;
        const childId = Number(checkpoint.childTaskId) as TaskId<ChildResult>;
        const rawOutcomes = await runtime.outcomes([childId], context);
        const childOutcome = rawOutcomes[0];
        if (childOutcome === undefined) {
          throw new ProbeError(
            "missing_child_outcome",
            `child task ${checkpoint.childTaskId} has no terminal outcome`,
          );
        }
        await hook.beforeSettlementCommit?.();
        for (let attempt = 0; ; attempt += 1) {
          try {
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(
                EffectsDocFamily,
                input.runId,
                emptyEffectsSeed(
                  input.runId,
                  input.requestId,
                  input.payloadDigest,
                  String(task.id),
                ),
              );
              if (doc.fence.cancelled) {
                return {
                  status: "terminal" as const,
                  outcome: { status: "aborted" as const, result: { cancelled: true } },
                };
              }
              const operation = doc.operations.find(
                (candidate) => candidate.key === input.operation.key,
              );
              if (operation === undefined) {
                throw new ProbeError(
                  "missing_intent",
                  `operation ${input.operation.key} has no dispatch intent`,
                );
              }
              if (operation.status !== "intended") {
                return {
                  status: "terminal" as const,
                  outcome:
                    doc.result?.kind === "failure"
                      ? {
                          status: "failed" as const,
                          error: { message: doc.result.code },
                        }
                      : {
                          status: "completed" as const,
                          result: doc.result ?? { kind: "success", value: 0 },
                        },
                };
              }
              const cursor = doc.cursor + 1;
              if (childOutcome.status === "completed") {
                const value = childOutcome.result.value;
                const result: ResultValue = { kind: "success", value };
                doc.result = result;
                doc.status = "settled";
                operation.status = "settled";
                operation.outcome = "success";
                operation.result = value;
                operation.failure = null;
                doc.reservations.activeWorkers = Math.max(
                  0,
                  doc.reservations.activeWorkers - 1,
                );
                doc.events.push({
                  cursor,
                  type: "settlement",
                  operationKey: input.operation.key,
                  detail: "success",
                });
              } else {
                const failure = failureFromOutcome(childOutcome, input.operation.key);
                doc.result = { kind: "failure", code: failure.code, message: failure.message };
                doc.status = "failed";
                operation.status = "failed";
                operation.outcome = "failure";
                operation.result = null;
                operation.failure = failure;
                doc.reservations.activeWorkers = Math.max(
                  0,
                  doc.reservations.activeWorkers - 1,
                );
                doc.events.push({
                  cursor,
                  type: "settlement",
                  operationKey: input.operation.key,
                  detail: failure.code,
                });
              }
              doc.cursor = cursor;
              injectFault(faults, "settlement");
              return {
                status: "running" as const,
                checkpoint: {
                  phase: "done" as const,
                  cursor,
                  operationKey: input.operation.key,
                  childTaskId: checkpoint.childTaskId,
                },
              };
            }, context);
            await hook.afterSettlementCommit?.();
            return;
          } catch (error) {
            if (attempt === 0 && isInjectedCommit(error, "settlement")) {
              await hook.afterInjectedAbort?.("settlement");
              continue;
            }
            throw error;
          }
        }
      },

      done: async (task, runtime, context) => {
        const checkpoint = task.state.checkpoint;
        const input = task.input;
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(
            EffectsDocFamily,
            input.runId,
            emptyEffectsSeed(
              input.runId,
              input.requestId,
              input.payloadDigest,
              String(task.id),
            ),
          );
          if (doc.result?.kind === "failure") {
            return {
              status: "terminal" as const,
              outcome: {
                status: "failed" as const,
                error: {
                  message: doc.result.code,
                  detail: { operationKey: checkpoint.operationKey },
                },
              },
            };
          }
          return {
            status: "terminal" as const,
            outcome: {
              status: "completed" as const,
              result: doc.result ?? { kind: "success" as const, value: 0 },
            },
          };
        }, context);
      },
    },

    abort: async (task, runtime, context) => {
      const checkpoint = task.state.checkpoint;
      await runtime.commit(
        () => ({
          status: "terminal" as const,
          outcome: {
            status: "aborted" as const,
            result: { cancelled: true },
          },
        }),
        context,
      );
    },
  });
}

// ------------------------------------------------------------------ model stub

export function createProbeStubModels(): Models {
  const message = "argos v2 probe: the transaction probe has no model access";
  const touched = (): never => {
    throw new Error(message);
  };
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property === "symbol" || property === "then" || property === "toJSON") {
          return undefined;
        }
        if (property === "getAuth") return touched;
        throw new Error(message);
      },
      has: () => false,
    },
  ) as unknown as Models;
}

// ------------------------------------------------------------------ counts and snapshots

export type ProbeTaskSummary = {
  readonly id: string;
  readonly kind: string;
  readonly owner: string | null;
  readonly status: string;
  readonly phase: string | null;
  readonly outcomeStatus: string | null;
  readonly outcomeError: string | null;
};

export interface CountQuery {
  readonly runId: string;
  readonly requestIds: readonly string[];
}

export interface ProbeCounts {
  readonly effectsPresent: boolean;
  readonly runId: string;
  readonly totalTasks: number;
  readonly rootTasks: number;
  readonly childTasks: number;
  readonly liveTasks: number;
  readonly rootTaskIds: readonly string[];
  readonly childTaskIds: readonly string[];
  readonly taskSummaries: readonly ProbeTaskSummary[];
  readonly orphanChildTasks: number;
  readonly childrenWithoutIntent: number;
  readonly intentsWithoutChild: number;
  readonly receipts: number;
  readonly receiptKeys: readonly string[];
  readonly intents: number;
  readonly intentKeys: readonly string[];
  readonly operations: readonly OperationProjectionValue[];
  readonly reservations: ReservationsValue;
  readonly events: number;
  readonly cursors: readonly number[];
  readonly eventTypes: readonly string[];
  readonly cursor: number;
  readonly status: string | null;
  readonly result: ResultValue | null;
  readonly fenceCancelled: boolean;
  readonly rootOutcomeStatus: string | null;
  readonly rootOutcomeResult: unknown;
  readonly rootOutcomeError: string | null;
}

export interface AdmissionResult {
  readonly runId: string;
  readonly rootTaskId: string;
  readonly created: boolean;
}

export interface TerminalSummary {
  readonly rootTaskId: string;
  readonly outcomeStatus: string;
  readonly outcomeResult: unknown;
  readonly outcomeError: string | null;
}

function copyEffects(value: Readonly<EffectsDocValue>): EffectsDocValue {
  return JSON.parse(JSON.stringify(value)) as EffectsDocValue;
}

function copyReceipt(value: Readonly<ReceiptDocValue>): ReceiptDocValue {
  return {
    runId: value.runId,
    rootTaskId: value.rootTaskId,
    payloadDigest: value.payloadDigest,
    createdAt: value.createdAt,
  };
}

function summarizeTask(record: TaskRecord<JsonValue, JsonValue, JsonValue>): ProbeTaskSummary {
  const state = record.state;
  let phase: string | null = null;
  let outcomeStatus: string | null = null;
  let outcomeError: string | null = null;
  if (state.status === "terminal" || state.status === "completing") {
    outcomeStatus = state.outcome.status;
    if (state.outcome.status === "failed" || state.outcome.status === "faulted") {
      outcomeError = state.outcome.error.message;
    }
  } else {
    const checkpoint = state.checkpoint;
    if (typeof checkpoint === "object" && checkpoint !== null && "phase" in checkpoint) {
      const value = (checkpoint as { phase?: unknown }).phase;
      if (typeof value === "string") phase = value;
    }
  }
  return {
    id: String(record.id),
    kind: record.kind,
    owner: record.owner === undefined ? null : String(record.owner),
    status: state.status,
    phase,
    outcomeStatus,
    outcomeError,
  };
}

async function scanAllTasks(harness: Harness, context: Context): Promise<TaskRecord<JsonValue, JsonValue, JsonValue>[]> {
  return harness.commit(async (tx) => {
    const records: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
    let cursor: Parameters<Tx["scanTasks"]>[2];
    for (;;) {
      const page = await tx.scanTasks({}, 100, cursor);
      records.push(...page.items);
      if (page.next === undefined) break;
      cursor = page.next;
    }
    return records;
  }, context);
}

function outcomeResult(outcome: TaskOutcome<unknown>): unknown {
  if (outcome.status === "completed" || outcome.status === "aborted" || outcome.status === "failed") {
    if ("result" in outcome && outcome.result !== undefined) return outcome.result;
  }
  return null;
}

function outcomeErrorText(outcome: TaskOutcome<unknown>): string | null {
  if (outcome.status === "failed" || outcome.status === "faulted") return outcome.error.message;
  return null;
}

// ------------------------------------------------------------------ host

export interface ProbeHostOptions {
  readonly home: string;
  readonly hooks?: CommitInterrupters;
  readonly faults?: ProbeFaults;
  readonly now?: () => number;
}

export interface ProbeHost {
  readonly home: string;
  readonly harness: Harness;
  readonly root: Awaited<ReturnType<Harness["root"]>>;
  readonly hooks: CommitInterrupters;
  readonly faults: ProbeFaults;
  admit(input: AdmitInput): Promise<AdmissionResult>;
  fenceRun(runId: string, at: number): Promise<void>;
  resume(): void;
  waitForTerminal(runId: string): Promise<TerminalSummary>;
  count(query: CountQuery): Promise<ProbeCounts>;
  snapshotEffects(runId: string): Promise<EffectsDocValue | undefined>;
  snapshotReceipt(requestId: string): Promise<ReceiptDocValue | undefined>;
  close(): Promise<void>;
}

export async function openProbeHost(options: ProbeHostOptions): Promise<ProbeHost> {
  const home = options.home;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const context = BACKGROUND_CONTEXT;
  const hooks = options.hooks ?? {};
  const faults = options.faults ?? {};
  const now = options.now ?? (() => 1_000);
  const taskOptions: TaskOptions = { hooks, faults };
  const childTask = createChildTaskDefinition(taskOptions);
  const rootTask = createRootTaskDefinition(taskOptions, childTask);
  const registry = createRegistry();
  registry.install(
    defineExtension({ name: "argos.v2.probe", tasks: [rootTask, childTask] }),
  );
  const storage = await openNodeSqliteStorage(join(home, "probe.sqlite"));
  const harness = await Harness.open(
    storage,
    {
      models: createProbeStubModels(),
      registry,
      now,
      onReport: () => {
        // Probe tests inspect durable state; unexpected reports surface as failed task outcomes.
      },
    },
    context,
  );
  const root = await harness.root(context);
  let closed = false;

  async function snapshotEffects(runId: string): Promise<EffectsDocValue | undefined> {
    const value = await harness.snapshot(EffectsDocFamily, runId, context);
    return value === undefined ? undefined : copyEffects(value);
  }

  async function snapshotReceipt(requestId: string): Promise<ReceiptDocValue | undefined> {
    const value = await harness.snapshot(ReceiptDocFamily, requestId, context);
    return value === undefined ? undefined : copyReceipt(value);
  }

  async function count(query: CountQuery): Promise<ProbeCounts> {
    const effects = await snapshotEffects(query.runId);
    const receiptKeys: string[] = [];
    for (const requestId of new Set(query.requestIds)) {
      const receipt = await snapshotReceipt(requestId);
      if (receipt !== undefined && receipt.runId !== "") receiptKeys.push(requestId);
    }
    const tasks = await scanAllTasks(harness, context);
    const rootRecords = tasks.filter((record) => record.kind === ROOT_TASK_NAME);
    const childRecords = tasks.filter((record) => record.kind === CHILD_TASK_NAME);
    const rootTaskIds = rootRecords.map((record) => String(record.id));
    const childTaskIds = childRecords.map((record) => String(record.id));
    const expectedRootId =
      effects !== undefined && effects.rootTaskId !== ""
        ? effects.rootTaskId
        : (rootTaskIds[0] ?? null);
    const childIdSet = new Set(childTaskIds);
    const intentChildIds = new Set((effects?.intents ?? []).map((intent) => intent.childTaskId));
    const orphanChildTasks = childRecords.filter(
      (record) => expectedRootId === null || String(record.owner ?? "") !== expectedRootId,
    ).length;
    const childrenWithoutIntent = childRecords.filter(
      (record) => !intentChildIds.has(String(record.id)),
    ).length;
    const intentsWithoutChild = (effects?.intents ?? []).filter(
      (intent) => !childIdSet.has(intent.childTaskId),
    ).length;
    const rootRecord =
      expectedRootId === null
        ? undefined
        : tasks.find((record) => String(record.id) === expectedRootId);
    let rootOutcomeStatus: string | null = null;
    let rootOutcomeResult: unknown = null;
    let rootOutcomeError: string | null = null;
    if (
      rootRecord !== undefined &&
      (rootRecord.state.status === "terminal" || rootRecord.state.status === "completing")
    ) {
      rootOutcomeStatus = rootRecord.state.outcome.status;
      rootOutcomeResult = outcomeResult(rootRecord.state.outcome);
      rootOutcomeError = outcomeErrorText(rootRecord.state.outcome);
    }
    const reservations = effects?.reservations ?? {
      operations: 0,
      workers: 0,
      attempts: 0,
      activeWorkers: 0,
    };
    return {
      effectsPresent: effects !== undefined,
      runId: query.runId,
      totalTasks: tasks.length,
      rootTasks: rootRecords.length,
      childTasks: childRecords.length,
      liveTasks: tasks.filter((record) => record.state.status !== "terminal").length,
      rootTaskIds,
      childTaskIds,
      taskSummaries: tasks.map((record) => summarizeTask(record)),
      orphanChildTasks,
      childrenWithoutIntent,
      intentsWithoutChild,
      receipts: receiptKeys.length,
      receiptKeys,
      intents: effects?.intents.length ?? 0,
      intentKeys: (effects?.intents ?? []).map((intent) => intent.key),
      operations: effects?.operations ?? [],
      reservations: { ...reservations },
      events: effects?.events.length ?? 0,
      cursors: (effects?.events ?? []).map((event) => event.cursor),
      eventTypes: (effects?.events ?? []).map((event) => event.type),
      cursor: effects?.cursor ?? 0,
      status: effects?.status ?? null,
      result: effects?.result ?? null,
      fenceCancelled: effects?.fence.cancelled ?? false,
      rootOutcomeStatus,
      rootOutcomeResult,
      rootOutcomeError,
    };
  }

  async function admit(input: AdmitInput): Promise<AdmissionResult> {
    const digest = canonicalDigest(input.payload);
    const operation = rootOperationFor(input.runId, input.operation);
    const taskInput: RootInput = {
      runId: input.runId,
      requestId: input.requestId,
      payloadDigest: digest,
      operation,
    };
    let result: AdmissionResult | undefined;
    await hooks.beforeAdmissionCommit?.();
    await harness.commit(async (tx) => {
      const receipt = await tx.doc(ReceiptDocFamily, input.requestId, emptyReceiptSeed());
      if (receipt.runId !== "") {
        if (receipt.payloadDigest !== digest) {
          throw new ProbeError(
            "request_conflict",
            `request ${input.requestId} was already admitted with a different payload`,
          );
        }
        const existingTask = await tx.task(Number(receipt.rootTaskId) as TaskId);
        if (existingTask === undefined) {
          throw new ProbeError(
            "orphaned_receipt",
            `receipt ${input.requestId} names missing root task ${receipt.rootTaskId}`,
          );
        }
        result = {
          runId: receipt.runId,
          rootTaskId: receipt.rootTaskId,
          created: false,
        };
        return;
      }
      const taskId = await tx.createTask(rootTask, taskInput, {
        ownership: { kind: "conversation" as const },
        conversationId: root.id,
      });
      const rootTaskId = String(taskId);
      const doc = await tx.doc(
        EffectsDocFamily,
        input.runId,
        emptyEffectsSeed(input.runId, input.requestId, digest, rootTaskId),
      );
      if (doc.rootTaskId !== "" && doc.rootTaskId !== rootTaskId) {
        throw new ProbeError("run_exists", `run ${input.runId} already belongs to another request`);
      }
      doc.runId = input.runId;
      doc.requestId = input.requestId;
      doc.payloadDigest = digest;
      doc.rootTaskId = rootTaskId;
      doc.status = "admitted";
      doc.cursor = 1;
      doc.events = [{ cursor: 1, type: "run_admitted", operationKey: null, detail: null }];
      doc.intents = [];
      doc.operations = [];
      doc.reservations = { operations: 0, workers: 0, attempts: 0, activeWorkers: 0 };
      doc.result = null;
      doc.fence = { cancelled: false, at: null };
      receipt.runId = input.runId;
      receipt.rootTaskId = rootTaskId;
      receipt.payloadDigest = digest;
      receipt.createdAt = now();
      injectFault(faults, "admission");
      result = { runId: input.runId, rootTaskId, created: true };
    }, context);
    await hooks.afterAdmissionCommit?.();
    if (result === undefined) {
      throw new ProbeError("admission_missing", `admission ${input.requestId} produced no result`);
    }
    return result;
  }

  async function fenceRun(runId: string, at: number): Promise<void> {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(
        EffectsDocFamily,
        runId,
        emptyEffectsSeed(runId, "", "", ""),
      );
      if (doc.rootTaskId === "") {
        throw new ProbeError("run_unknown", `no effect document for run ${runId}`);
      }
      if (doc.fence.cancelled) return;
      const cursor = doc.cursor + 1;
      doc.fence = { cancelled: true, at };
      doc.status = "cancelled";
      doc.cursor = cursor;
      doc.events.push({ cursor, type: "run_cancelled", operationKey: null, detail: null });
    }, context);
  }

  async function waitForTerminal(runId: string): Promise<TerminalSummary> {
    const effects = await snapshotEffects(runId);
    if (effects === undefined || effects.rootTaskId === "") {
      throw new ProbeError("run_unknown", `no effect document for run ${runId}`);
    }
    const rootTaskId = effects.rootTaskId;
    harness.resume();
    const settled = await harness.waitForTask(Number(rootTaskId) as TaskId, context);
    const outcome = settled.state.outcome;
    return {
      rootTaskId,
      outcomeStatus: outcome.status,
      outcomeResult: outcomeResult(outcome),
      outcomeError: outcomeErrorText(outcome),
    };
  }

  return {
    home,
    harness,
    root,
    hooks,
    faults,
    admit,
    fenceRun,
    resume: () => {
      harness.resume();
    },
    waitForTerminal,
    count,
    snapshotEffects,
    snapshotReceipt,
    close: async () => {
      if (closed) return;
      closed = true;
      await harness.close(context);
    },
  };
}

// ------------------------------------------------------------------ owner child entry

const BARRIER_MESSAGE_KIND = "argos.v2.barrier";
const RELEASE_MESSAGE_KIND = "argos.v2.barrier.release";

interface OwnerBarrierClient {
  arrive(name: string): Promise<void>;
}

function createOwnerBarrierClient(): OwnerBarrierClient {
  const pending = new Map<string, () => void>();
  process.on("message", (message: unknown) => {
    if (typeof message !== "object" || message === null) return;
    const record = message as { kind?: unknown; name?: unknown };
    if (record.kind === RELEASE_MESSAGE_KIND && typeof record.name === "string") {
      const resolvePending = pending.get(record.name);
      if (resolvePending !== undefined) {
        pending.delete(record.name);
        resolvePending();
      }
    }
  });
  return {
    arrive: async (name) => {
      await new Promise<void>((resolveWaiter) => {
        pending.set(name, resolveWaiter);
        if (typeof process.send !== "function") {
          throw new Error("owner process has no IPC channel");
        }
        process.send({ kind: BARRIER_MESSAGE_KIND, name });
      });
    },
  };
}

function ownerHooks(scenario: OwnerScenario, arrive: (name: string) => Promise<void>): CommitInterrupters {
  const barrier = (name: string) => async (): Promise<void> => {
    await arrive(name);
  };
  switch (scenario) {
    case "admission-before-commit":
      return { beforeAdmissionCommit: barrier(ownerBarrierName(scenario)) };
    case "admission-after-commit":
      return { afterAdmissionCommit: barrier(ownerBarrierName(scenario)) };
    case "dispatch-before-commit":
      return { beforeDispatchCommit: barrier(ownerBarrierName(scenario)) };
    case "dispatch-after-commit":
      return { afterDispatchCommit: barrier(ownerBarrierName(scenario)) };
    case "settlement-before-commit":
      return { beforeSettlementCommit: barrier(ownerBarrierName(scenario)) };
    case "settlement-after-commit":
      return { afterSettlementCommit: barrier(ownerBarrierName(scenario)) };
  }
}

interface OwnerArgs {
  readonly scenario: OwnerScenario;
  readonly outcome: ProbeOutcomeKind;
  readonly home: string;
}

function parseOwnerArgs(argv: readonly string[]): OwnerArgs {
  let scenario: string | undefined;
  let outcome = "success";
  let home: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--scenario" && value !== undefined) {
      scenario = value;
      index += 1;
    } else if (flag === "--outcome" && value !== undefined) {
      outcome = value;
      index += 1;
    } else if (flag === "--home" && value !== undefined) {
      home = value;
      index += 1;
    }
  }
  if (home === undefined) throw new Error("owner requires --home");
  if (scenario === undefined) throw new Error("owner requires --scenario");
  if (!(OWNER_SCENARIOS as readonly string[]).includes(scenario)) {
    throw new Error(`unknown owner scenario ${scenario}`);
  }
  if (outcome !== "success" && outcome !== "failure") {
    throw new Error(`unknown owner outcome ${outcome}`);
  }
  return { scenario: scenario as OwnerScenario, outcome, home };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return pathToFileURL(resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

async function runOwnerMain(): Promise<void> {
  const args = parseOwnerArgs(process.argv.slice(2));
  const barriers = createOwnerBarrierClient();
  const hooks = ownerHooks(args.scenario, (name) => barriers.arrive(name));
  const host = await openProbeHost({
    home: args.home,
    hooks,
    now: () => 1_000,
  });
  try {
    const input = probeAdmitInput(args.scenario, args.outcome);
    await host.admit(input);
    host.resume();
    await host.waitForTerminal(input.runId);
  } finally {
    await host.close();
  }
}

if (isMainModule()) {
  void runOwnerMain().then(
    () => {
      process.exit(0);
    },
    (error: unknown) => {
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
      process.stderr.write(`[v2-probe-owner] ${detail}\n`);
      process.exit(1);
    },
  );
}
