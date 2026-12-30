/**
 * Bounded public projections of Argos v2 run state for `run.status`, `run.list` and `run.wait`.
 *
 * The full replay documents stay private to the daemon: these projections expose only realized
 * operations, attempts, timing, executor targets, budget counters/limits, suspension reasons and
 * explicit unresolved workers. Argument prompts/schemas, replay results and source bytes never
 * appear here; only the explicit terminal `run.wait` result carries the terminal value.
 */

import type { RunStateEnvelope, RunStatus } from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import { validatePolicyLimits } from "../limits.js";
import type { GateDocumentValue, V2HistoryDocumentValue } from "../durable/documents.js";
import { deadlineProjection } from "../durable/deadlines.js";
import {
  checkoutPublicRef,
  type RunCheckoutRequestDiagnostic,
  type V2RunCheckoutDiagnostic,
} from "../durable/checkout.js";
import type {
  GateSummary,
  RunAttemptSummary,
  RunBudgetSummary,
  RunCheckoutRequestSummary,
  RunDetail,
  RunSummary,
  RunWaitResult,
} from "./protocol.js";

export interface RunSummarySource {
  readonly runId: string;
  readonly status: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly continueFrom?: string;
  readonly deadlineAt?: number | null;
  readonly deadlinePausedAt?: number;
  readonly terminalAt?: number;
  readonly suspensionReason?: string | null;
  readonly policy?: unknown;
  readonly homeIdentity?: unknown;
}

const CHECKOUT_REF_PATTERN = /^[0-9a-f]{64}$/u;

function checkoutRequestSummary(
  request: RunCheckoutRequestDiagnostic,
): RunCheckoutRequestSummary {
  return {
    operationKey: request.operationKey,
    branchPath: request.branchPath,
    ordinal: request.ordinal,
    attempt: request.attempt,
    mode: request.mode,
    state: request.state,
    reason: request.reason,
    exclusive: request.exclusive,
    checkout: request.checkout,
    ...(request.attemptId === undefined ? {} : { attemptId: request.attemptId }),
    ...(request.generation === undefined ? {} : { generation: request.generation }),
    ...(request.blockingRunId === undefined ? {} : { blockingRunId: request.blockingRunId }),
    ...(request.blockingAttemptId === undefined
      ? {}
      : { blockingAttemptId: request.blockingAttemptId }),
    ...(request.blockingGeneration === undefined
      ? {}
      : { blockingGeneration: request.blockingGeneration }),
  };
}

const RUN_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "waiting",
  "suspended",
  "completed",
  "failed",
  "cancelled",
];

export function normalizeRunStatus(value: unknown): RunStatus {
  if (typeof value === "string" && (RUN_STATUSES as readonly string[]).includes(value)) {
    return value as RunStatus;
  }
  throw new ArgosV2Error("invalid_run_state", "the stored run status is not a v2 status");
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function policyLimitsOf(source: RunSummarySource): Record<string, number> | undefined {
  const policy = source.policy;
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) return undefined;
  const rawLimits = (policy as Record<string, unknown>)["limits"];
  let limits;
  try {
    limits = validatePolicyLimits(rawLimits);
  } catch {
    return undefined;
  }
  const output: Record<string, number> = {};
  for (const [key, value] of Object.entries(limits).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    output[key] = value;
  }
  return output;
}

function operationTiming(
  history: V2HistoryDocumentValue,
  operationKey: string,
): { readonly startedAt: number | null; readonly updatedAt: number | null } {
  const attempts = history.workerAttempts.filter((attempt) => attempt.operationKey === operationKey);
  if (attempts.length === 0) return { startedAt: null, updatedAt: null };
  let startedAt: number | null = null;
  let updatedAt: number | null = null;
  for (const attempt of attempts) {
    startedAt = startedAt === null ? attempt.startedAt : Math.min(startedAt, attempt.startedAt);
    updatedAt = updatedAt === null ? attempt.updatedAt : Math.max(updatedAt, attempt.updatedAt);
  }
  return { startedAt, updatedAt };
}

/** Lean list summary for one run; no operations, replay data or terminal value. */
export function buildRunSummary(
  source: RunSummarySource,
  state?: RunStateEnvelope,
  now: number = Date.now(),
): RunSummary {
  const status = state?.status ?? normalizeRunStatus(source.status);
  const summary: RunSummary = {
    runId: source.runId,
    status,
    createdAt: state?.createdAt ?? source.createdAt,
    updatedAt: state?.updatedAt ?? source.updatedAt,
    cursor: state?.cursor ?? 0,
    suspensionReason:
      state === undefined
        ? (source.suspensionReason ?? null)
        : (state.suspensionReason ?? null),
  };
  const deadlineAt = source.deadlineAt;
  if (typeof deadlineAt === "number" || deadlineAt === null) {
    summary.deadlineAt = deadlineAt;
  }
  if (typeof deadlineAt === "number") {
    const projectionNow = isTerminalRunStatus(status)
      ? (source.terminalAt ?? state?.updatedAt ?? source.updatedAt)
      : now;
    const projection = deadlineProjection(
      {
        deadlineAt,
        ...(source.deadlinePausedAt === undefined
          ? {}
          : { deadlinePausedAt: source.deadlinePausedAt }),
      },
      projectionNow,
    );
    summary.deadlineAt = projection.deadlineAt;
    summary.deadlineRemainingMs = projection.remainingMs;
    summary.deadlinePaused = projection.paused;
    if (projection.pausedAt !== undefined) summary.deadlinePausedAt = projection.pausedAt;
  }
  return summary;
}

/** Bounded public projection of one durable gate document (question/choices only). */
export function gateSummaryFromDocument(doc: GateDocumentValue): GateSummary {
  const summary: GateSummary = {
    runId: doc.runId,
    gateId: doc.gateId,
    operationKey: doc.operationKey,
    branchPath: doc.branchPath,
    ordinal: doc.ordinal,
    question: doc.question,
    choices: [...doc.choices],
    status: doc.status,
    createdAt: doc.createdAt,
  };
  if (doc.status === "decided" && doc.decision !== null && doc.decidedAt !== null) {
    summary.decision = doc.decision;
    summary.decidedAt = doc.decidedAt;
    if (doc.decidedBy !== null) summary.decidedBy = doc.decidedBy;
    if (doc.decidedVia !== null) summary.decidedVia = doc.decidedVia;
  }
  return summary;
}

/** Full bounded public status summary: operations, attempts, timing, targets, budgets, unresolved. */
export function buildRunDetail(
  source: RunSummarySource,
  state: RunStateEnvelope | undefined,
  history: V2HistoryDocumentValue | undefined,
  gates?: readonly GateDocumentValue[],
  checkout?: V2RunCheckoutDiagnostic,
  now: number = Date.now(),
): RunDetail {
  const summary = buildRunSummary(source, state, now);
  const detail: RunDetail = {
    runId: summary.runId,
    status: summary.status,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    cursor: summary.cursor ?? history?.cursor ?? 0,
    suspensionReason: summary.suspensionReason ?? null,
    ...(typeof source.continueFrom === "string"
      ? { continueFromRunId: source.continueFrom }
      : {}),
  };
  const deadlineAt = source.deadlineAt ?? (history === undefined ? undefined : history.deadlineAt);
  if (typeof deadlineAt === "number" || deadlineAt === null) detail.deadlineAt = deadlineAt;
  const deadlineSource =
    history !== undefined && typeof history.deadlineAt === "number"
      ? {
          deadlineAt: history.deadlineAt,
          ...(history.deadlinePausedAt === undefined
            ? {}
            : { deadlinePausedAt: history.deadlinePausedAt }),
        }
      : typeof source.deadlineAt === "number"
        ? {
            deadlineAt: source.deadlineAt,
            ...(source.deadlinePausedAt === undefined
              ? {}
              : { deadlinePausedAt: source.deadlinePausedAt }),
          }
        : undefined;
  if (deadlineSource !== undefined) {
    const projectionNow = isTerminalRunStatus(detail.status)
      ? (history?.terminalAt ??
        source.terminalAt ??
        history?.updatedAt ??
        state?.updatedAt ??
        source.updatedAt)
      : now;
    const projection = deadlineProjection(deadlineSource, projectionNow);
    detail.deadlineAt = projection.deadlineAt;
    detail.deadlineRemainingMs = projection.remainingMs;
    detail.deadlinePaused = projection.paused;
    if (projection.pausedAt !== undefined) detail.deadlinePausedAt = projection.pausedAt;
  }

  const failure = state?.failure ?? (history?.status === "failed" ? history.failure : null);
  if (failure !== null && failure !== undefined) detail.failure = failure;
  if (gates !== undefined) detail.gates = gates.map(gateSummaryFromDocument);
  if (checkout !== undefined) {
    detail.checkout = {
      enforcesReadOnly: false,
      enforcesWorktreeIsolation: false,
      requests: checkout.requests.map(checkoutRequestSummary),
    };
  }

  if (history === undefined) return detail;
  const homeIdentity =
    typeof source.homeIdentity === "string" && CHECKOUT_REF_PATTERN.test(source.homeIdentity)
      ? source.homeIdentity
      : undefined;

  detail.operations = history.entries.map((entry) => {
    const execCommand =
      entry.kind === "exec" &&
      typeof entry.args === "object" &&
      entry.args !== null &&
      !Array.isArray(entry.args) &&
      typeof (entry.args as Record<string, unknown>)["command"] === "string"
        ? ((entry.args as Record<string, unknown>)["command"] as string)
        : undefined;
    const execExitCode =
      entry.kind === "exec" &&
      entry.status === "settled" &&
      typeof entry.result === "object" &&
      entry.result !== null &&
      !Array.isArray(entry.result) &&
      typeof (entry.result as Record<string, unknown>)["exitCode"] === "number"
        ? ((entry.result as Record<string, unknown>)["exitCode"] as number)
        : entry.kind === "exec"
          ? null
          : undefined;
    return {
      operationKey: entry.key,
      branchPath: entry.branchPath,
      ordinal: entry.ordinal,
      kind: entry.kind,
      status: entry.status,
      attempt: entry.attempt,
      attempts: entry.attempts,
      executor: entry.executor,
      target: entry.target,
      launchIds: entry.launchIds.slice(-16),
      failureCode: entry.failure === null ? null : entry.failure.code,
      timing: operationTiming(history, entry.key),
      ...(entry.workerWriteMode === undefined ? {} : { workerWriteMode: entry.workerWriteMode }),
      ...(entry.kind === "parallel"
        ? {
            branchCount: entry.branchCount ?? 0,
            concurrency: entry.concurrency ?? 0,
          }
        : {}),
      ...(entry.kind === "gate" && entry.gateId !== null ? { gateId: entry.gateId } : {}),
      ...(entry.kind === "sleep" && entry.wakeAt !== null ? { wakeAt: entry.wakeAt } : {}),
      ...(execCommand === undefined ? {} : { command: execCommand }),
      ...(execExitCode === undefined ? {} : { exitCode: execExitCode }),
      ...(entry.copiedFromRunId === undefined
        ? {}
        : { copiedFromRunId: entry.copiedFromRunId }),
    };
  });

  detail.attempts = history.workerAttempts.map(
    (attempt): RunAttemptSummary => ({
      launchId: attempt.launchId,
      operationKey: attempt.operationKey,
      attempt: attempt.attempt,
      executor: attempt.executor,
      target: attempt.target,
      role: attempt.role,
      phase: attempt.phase,
      crossed: attempt.crossed,
      cleanup: attempt.cleanup,
      cleanupReason: attempt.cleanupReason,
      failureCode: attempt.failure === null ? null : attempt.failure.code,
      timing: { startedAt: attempt.startedAt, updatedAt: attempt.updatedAt },
      workerWriteMode: attempt.workerWriteMode as
        | "read-only"
        | "shared-checkout"
        | "isolated-worktree",
      ...(attempt.generation === undefined ? {} : { generation: attempt.generation }),
      checkoutHeld: attempt.checkoutHeld,
      inspectionHold: attempt.inspectionHold === true,
      stopVerified: attempt.stopVerified === true,
      ...(attempt.checkout !== undefined && homeIdentity !== undefined
        ? { checkout: checkoutPublicRef(homeIdentity, attempt.checkout.key, attempt.checkout.rootId) }
        : {}),
      ...(attempt.checkoutAcknowledgement === undefined
        ? {}
        : { acknowledgedAt: attempt.checkoutAcknowledgement.acknowledgedAt }),
    }),
  );

  detail.unresolvedWorkers = history.unresolvedWorkers.map((worker) => ({
    launchId: worker.launchId,
    operationKey: worker.operationKey,
    attempt: worker.attempt,
    executor: worker.executor,
    target: worker.target,
    name: worker.name,
    reason: worker.reason,
    at: worker.at,
    handleAddress: worker.handle === null ? null : worker.handle.address,
  }));

  const limits = policyLimitsOf(source);
  if (limits !== undefined) {
    const budgets: RunBudgetSummary = {
      reservations: {
        operations: history.reservations.operations,
        workers: history.reservations.workers,
        attempts: history.reservations.attempts,
        activeWorkers: history.reservations.activeWorkers,
      },
      limits,
    };
    detail.budgets = budgets;
  }
  return detail;
}

/** Explicit wait response: carries the terminal value/result only when that run is completed. */
export function buildRunWaitResult(
  state: RunStateEnvelope,
  options: { readonly pendingGates?: readonly GateSummary[] } = {},
): RunWaitResult {
  const status = state.status;
  const terminal = isTerminalRunStatus(status);
  const base: RunWaitResult = {
    runId: state.runId,
    status,
    terminal,
    cursor: state.cursor,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  };
  if (options.pendingGates !== undefined) {
    base.gates = options.pendingGates.filter((gate) => gate.status === "pending").map((gate) => ({
      ...gate,
      choices: [...gate.choices],
    }));
  }
  if (status === "completed") {
    if (state.result === null) {
      throw new ArgosV2Error("invalid_run_state", "a completed run is missing its terminal value");
    }
    base.result = state.result.value;
    return base;
  }
  if (status === "failed") {
    if (state.failure === null) {
      throw new ArgosV2Error("invalid_run_state", "a failed run is missing its failure");
    }
    base.failure = state.failure;
    return base;
  }
  if (state.suspensionReason !== null) base.suspensionReason = state.suspensionReason;
  return base;
}
