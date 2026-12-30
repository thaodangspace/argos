/**
 * Pure durable state transitions for the Argos v2 run lifecycle.
 *
 * Each helper mutates the run, history and event document drafts inside the caller's single
 * pi-durable commit. Terminal status is immutable: once a run is completed, failed or cancelled no
 * helper rewrites it. Events get monotonically increasing per-run cursors and keep the queue slot
 * reserved for the terminal failure record.
 */

import {
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  isAgentWriteMode,
  validateEventEnvelope,
  type EventEnvelope,
  type EventPayload,
  type Failure,
} from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import type { JsonValue } from "../json.js";
import type { V2PolicyLimits } from "../limits.js";
import { retainEvent } from "./events.js";
import { attemptHasPossibleWorker } from "./attempts.js";
import { clearDeadlinePause, projectDeadlineOntoRun } from "./deadlines.js";
import type {
  EventsDocumentValue,
  RunDocumentValue,
  V2HistoryDocumentValue,
} from "./documents.js";

export function isTerminalStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/**
 * Non-terminal run status derived from the pending operations: `running` while any agent branch
 * is runnable/active, `waiting` only when the only pending work is external gates or sleeps.
 */
export function deriveActiveRunStatus(history: V2HistoryDocumentValue): "running" | "waiting" {
  const hasRunnableAgent = history.entries.some(
    (entry) => entry.status === "pending" && (entry.kind === "agent" || entry.kind === "exec"),
  );
  if (hasRunnableAgent) return "running";
  const hasPendingWait = history.entries.some(
    (entry) =>
      entry.status === "pending" && (entry.kind === "gate" || entry.kind === "sleep"),
  );
  return hasPendingWait ? "waiting" : "running";
}

export function appendRunEvent(
  history: V2HistoryDocumentValue,
  events: EventsDocumentValue,
  payload: EventPayload,
  at: number,
  limits: V2PolicyLimits,
  options: { readonly detail?: string; readonly terminalFailure?: boolean } = {},
): EventEnvelope {
  const cursor = history.cursor + 1;
  if (cursor < 1) {
    throw new ArgosV2Error("invalid_event", "event cursor must be positive");
  }
  const raw: unknown = {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "event",
    runId: history.runId,
    cursor,
    at,
    event: payload,
    ...(options.detail === undefined ? {} : { detail: options.detail }),
  };
  const event = validateEventEnvelope(raw);
  retainEvent(events, event, limits, options.terminalFailure === true);
  history.cursor = cursor;
  return event;
}

export function appendStartedEvent(
  history: V2HistoryDocumentValue,
  events: EventsDocumentValue,
  at: number,
  limits: V2PolicyLimits,
): void {
  if (history.started) return;
  appendRunEvent(history, events, { kind: "run_started" }, at, limits);
  history.started = true;
}

export function projectHistoryOntoRun(
  history: V2HistoryDocumentValue,
  run: RunDocumentValue,
): void {
  run.status = history.status;
  run.cursor = history.cursor;
  run.updatedAt = history.updatedAt;
  projectDeadlineOntoRun(history, run);
  if (history.terminalAt === undefined) delete run.terminalAt;
  else run.terminalAt = history.terminalAt;
  run.suspensionReason = history.suspension === null ? null : history.suspension.reason;
  run.result = history.result;
  run.failure = history.failure;
}

function assertNotTerminal(history: V2HistoryDocumentValue): void {
  if (isTerminalStatus(history.status)) {
    throw new ArgosV2Error("run_terminal", "the run is already terminal");
  }
}

/**
 * Persist a cleanup obligation on terminal runs for every attempt that may still own a worker.
 * A failed/cancelled writer that may have launched without a durable valid outcome keeps its
 * checkout under an inspection hold for Phase 6 acknowledgement instead of releasing it.
 */
function markPendingCleanupObligations(
  history: V2HistoryDocumentValue,
  at: number,
  options: { readonly writerHold?: boolean } = {},
): import("./documents.js").V2WorkerAttemptState[] {
  const newlyHeld: import("./documents.js").V2WorkerAttemptState[] = [];
  for (const attempt of history.workerAttempts) {
    if (!attemptHasPossibleWorker(attempt)) continue;
    if (attempt.cleanup === "none") {
      attempt.cleanup = "pending";
      attempt.cleanupReason = null;
      attempt.updatedAt = Math.max(attempt.updatedAt, at);
    }
    if (
      options.writerHold === true &&
      attempt.workerWriteMode !== "read-only" &&
      attempt.checkoutHeld &&
      attempt.handle !== null &&
      (attempt.durableOutcome === undefined || attempt.durableOutcome === null) &&
      attempt.inspectionHold !== true
    ) {
      attempt.inspectionHold = true;
      attempt.retryEligible = false;
      attempt.updatedAt = Math.max(attempt.updatedAt, at);
      newlyHeld.push(attempt);
    }
  }
  return newlyHeld;
}

export function markRunCompleted(
  history: V2HistoryDocumentValue,
  run: RunDocumentValue,
  events: EventsDocumentValue,
  result: JsonValue,
  at: number,
  limits: V2PolicyLimits,
): void {
  assertNotTerminal(history);
  history.status = "completed";
  history.result = result;
  history.failure = null;
  history.suspension = null;
  history.updatedAt = at;
  history.terminalAt = at;
  clearDeadlinePause(history, run, at);
  markPendingCleanupObligations(history, at);
  projectHistoryOntoRun(history, run);
  appendRunEvent(history, events, { kind: "run_completed" }, at, limits, { terminalFailure: true });
  run.cursor = history.cursor;
}

export function markRunFailed(
  history: V2HistoryDocumentValue,
  run: RunDocumentValue,
  events: EventsDocumentValue,
  failure: Failure,
  at: number,
  limits: V2PolicyLimits,
): void {
  assertNotTerminal(history);
  history.status = "failed";
  history.result = null;
  history.failure = failure;
  history.suspension = null;
  history.updatedAt = at;
  history.terminalAt = at;
  clearDeadlinePause(history, run, at);
  projectHistoryOntoRun(history, run);
  appendRunEvent(history, events, { kind: "run_failed", code: failure.code }, at, limits, {
    terminalFailure: true,
  });
  run.cursor = history.cursor;
}

export function markRunCancelled(
  history: V2HistoryDocumentValue,
  run: RunDocumentValue,
  events: EventsDocumentValue,
  at: number,
  limits: V2PolicyLimits,
  options: {
    readonly checkoutRef?: (checkoutKey: string, checkoutRootId?: string) => string;
  } = {},
): void {
  assertNotTerminal(history);
  history.status = "cancelled";
  history.result = null;
  history.failure = null;
  history.suspension = null;
  history.fence = { cancelled: true, at };
  history.updatedAt = at;
  history.terminalAt = at;
  clearDeadlinePause(history, run, at);
  const newlyHeld = markPendingCleanupObligations(history, at, { writerHold: true });
  for (const attempt of newlyHeld) {
    const key = attempt.checkout?.key;
    if (key === undefined || attempt.generation === undefined || attempt.generation < 1) continue;
    if (!isAgentWriteMode(attempt.workerWriteMode)) continue;
    if (options.checkoutRef === undefined) continue;
    appendRunEvent(
      history,
      events,
      {
        kind: "checkout_held",
        operationKey: attempt.operationKey,
        attemptId: attempt.launchId,
        mode: attempt.workerWriteMode,
        generation: attempt.generation,
        checkout: options.checkoutRef(key, attempt.checkout?.rootId),
        reason: "inspection_hold",
      },
      at,
      limits,
    );
  }
  projectHistoryOntoRun(history, run);
  appendRunEvent(history, events, { kind: "run_cancelled" }, at, limits, { terminalFailure: true });
  run.cursor = history.cursor;
}

export function markRunSuspended(
  history: V2HistoryDocumentValue,
  run: RunDocumentValue,
  events: EventsDocumentValue,
  suspension: { readonly reason: string; readonly code: string | null },
  at: number,
  limits: V2PolicyLimits,
): void {
  assertNotTerminal(history);
  history.status = "suspended";
  history.result = null;
  history.failure = null;
  history.suspension = { reason: suspension.reason, code: suspension.code };
  history.updatedAt = at;
  projectHistoryOntoRun(history, run);
  appendRunEvent(history, events, { kind: "run_suspended", reason: suspension.reason }, at, limits);
  run.cursor = history.cursor;
}

export function markRunResumed(
  history: V2HistoryDocumentValue,
  run: RunDocumentValue,
  events: EventsDocumentValue,
  at: number,
  limits: V2PolicyLimits,
): void {
  if (history.status !== "suspended" || history.suspension === null) {
    throw new ArgosV2Error("invalid_run_state", "only a suspended run can be resumed");
  }
  history.status = "running";
  history.suspension = null;
  history.updatedAt = at;
  projectHistoryOntoRun(history, run);
  appendRunEvent(history, events, { kind: "run_resumed" }, at, limits);
  run.cursor = history.cursor;
}
