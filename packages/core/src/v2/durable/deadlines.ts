/**
 * Durable run-deadline accounting with a gate-only pause (issue #54).
 *
 * `deadlineAt` is the absolute instant the run would reach its work deadline if the clock were
 * running. The clock stops only while every pending operation is a voluntary gate; during that
 * wait `deadlinePausedAt` records when the stop started and the remaining work budget is
 * `deadlineAt - deadlinePausedAt`. When the clock starts again (a decision leaves work, a new
 * non-gate operation is admitted, or the run becomes terminal) the elapsed pause is added to
 * `deadlineAt` and the pause marker is removed. Workers, commands and sleeps keep the clock
 * running even while a gate is pending in another branch. The marker lives in the authoritative
 * history document (and its run projection), so stop/start of the daemon preserves the pause.
 */

import type {
  V2HistoryDocumentValue,
  V2HistoryEntryValue,
} from "./documents.js";

export interface DeadlineHistoryView {
  readonly deadlineAt: number;
  readonly deadlinePausedAt?: number;
}

export interface DeadlineState {
  readonly deadlineAt: number;
  readonly deadlinePausedAt?: number;
}

export interface MutableDeadlineRecord {
  deadlineAt?: number | null;
  deadlinePausedAt?: number;
}

export interface DeadlineProjection {
  readonly deadlineAt: number;
  readonly remainingMs: number;
  readonly paused: boolean;
  readonly pausedAt?: number;
}

function isTerminalStatusValue(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/** True when the only pending operations are gates (and at least one gate is pending). */
export function isGateOnlyPending(entries: readonly V2HistoryEntryValue[]): boolean {
  let pendingGates = 0;
  for (const entry of entries) {
    if (entry.status !== "pending") continue;
    if (entry.kind !== "gate") return false;
    pendingGates += 1;
  }
  return pendingGates > 0;
}

export function deadlinePaused(history: DeadlineHistoryView): boolean {
  return history.deadlinePausedAt !== undefined;
}

/** Absolute deadline assuming an active clock; while paused it advances with wall time. */
export function effectiveDeadlineAt(history: DeadlineHistoryView, now: number): number {
  const pausedAt = history.deadlinePausedAt;
  if (pausedAt === undefined) return history.deadlineAt;
  return history.deadlineAt + Math.max(0, now - pausedAt);
}

export function deadlineRemainingMs(history: DeadlineHistoryView, now: number): number {
  return Math.max(0, effectiveDeadlineAt(history, now) - now);
}

/** True when the run deadline has elapsed; a valid gate-only pause never expires. */
export function deadlineElapsed(history: DeadlineHistoryView, now: number): boolean {
  if (history.deadlinePausedAt !== undefined) return false;
  return now >= history.deadlineAt;
}

export function deadlineProjection(
  history: DeadlineHistoryView,
  now: number,
): DeadlineProjection {
  return {
    deadlineAt: effectiveDeadlineAt(history, now),
    remainingMs: deadlineRemainingMs(history, now),
    paused: history.deadlinePausedAt !== undefined,
    ...(history.deadlinePausedAt === undefined
      ? {}
      : { pausedAt: history.deadlinePausedAt }),
  };
}

/**
 * Compute the deadline fields after a pending-entry transition. Call this with the post-transition
 * entries inside the same commit that commits them.
 */
export function plannedDeadlineState(
  history: V2HistoryDocumentValue,
  entries: readonly V2HistoryEntryValue[],
  now: number,
): DeadlineState {
  if (isTerminalStatusValue(history.status)) {
    if (history.deadlinePausedAt === undefined) {
      return { deadlineAt: history.deadlineAt };
    }
    return {
      deadlineAt: history.deadlineAt + Math.max(0, now - history.deadlinePausedAt),
    };
  }
  if (isGateOnlyPending(entries)) {
    return {
      deadlineAt: history.deadlineAt,
      deadlinePausedAt: history.deadlinePausedAt ?? now,
    };
  }
  if (history.deadlinePausedAt !== undefined) {
    return {
      deadlineAt: history.deadlineAt + Math.max(0, now - history.deadlinePausedAt),
    };
  }
  return { deadlineAt: history.deadlineAt };
}

export function applyDeadlineState(
  history: MutableDeadlineRecord,
  run: MutableDeadlineRecord | undefined,
  state: DeadlineState,
): void {
  history.deadlineAt = state.deadlineAt;
  if (state.deadlinePausedAt === undefined) {
    delete history.deadlinePausedAt;
  } else {
    history.deadlinePausedAt = state.deadlinePausedAt;
  }
  if (run !== undefined) {
    run.deadlineAt = state.deadlineAt;
    if (state.deadlinePausedAt === undefined) {
      delete run.deadlinePausedAt;
    } else {
      run.deadlinePausedAt = state.deadlinePausedAt;
    }
  }
}

/** Reconcile the pause state from the current history entries inside a committing transaction. */
export function reconcileDeadlinePause(
  history: V2HistoryDocumentValue,
  run: MutableDeadlineRecord | undefined,
  now: number,
): DeadlineState {
  const state = plannedDeadlineState(history, history.entries, now);
  applyDeadlineState(history, run, state);
  return state;
}

/** Release any pause when a run becomes terminal, preserving the unused work budget. */
export function clearDeadlinePause(
  history: MutableDeadlineRecord,
  run: MutableDeadlineRecord | undefined,
  now: number,
): void {
  if (history.deadlinePausedAt === undefined) return;
  const state: DeadlineState = {
    deadlineAt: (history.deadlineAt ?? 0) + Math.max(0, now - history.deadlinePausedAt),
  };
  applyDeadlineState(history, run, state);
}

/** Project history deadline fields onto its run document (including pause state). */
export function projectDeadlineOntoRun(
  history: MutableDeadlineRecord,
  run: MutableDeadlineRecord,
): void {
  run.deadlineAt = history.deadlineAt ?? null;
  if (history.deadlinePausedAt === undefined) {
    delete run.deadlinePausedAt;
  } else {
    run.deadlinePausedAt = history.deadlinePausedAt;
  }
}
