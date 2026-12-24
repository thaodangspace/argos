/**
 * Pure reservation, replay-byte and event-queue capacity checks for one v2 run.
 *
 * Every check is computed against the effective (frozen tightened by current) policy limits and
 * returns a stable refusal instead of throwing so a caller can commit the terminal failure or
 * leave the run suspended atomically. Two slots are always reserved for the terminal failure:
 * `TERMINAL_FAILURE_RESERVE_BYTES` of replay data and one event-queue slot.
 */

import {
  TERMINAL_FAILURE_RESERVE_BYTES,
  TERMINAL_FAILURE_RESERVE_EVENTS,
  type V2LimitKey,
} from "../contracts.js";
import type { V2ErrorCode } from "../errors.js";
import type { V2PolicyLimits } from "../limits.js";
import type { V2ReservationCounts } from "./documents.js";

export type V2BudgetFailure = {
  readonly code: V2ErrorCode;
  readonly message: string;
};

export function emptyReservations(): V2ReservationCounts {
  return { operations: 0, workers: 0, attempts: 0, activeWorkers: 0 };
}

function limitOf(limits: V2PolicyLimits, key: V2LimitKey): number {
  return limits[key];
}

/**
 * Reserve capacity for one new agent operation and its first attempt. Counts are checked before
 * mutation; the returned counts are a fresh object so a failed reservation changes nothing.
 */
export function reserveOperation(
  reservations: Readonly<V2ReservationCounts>,
  limits: V2PolicyLimits,
): { readonly ok: true; readonly reservations: V2ReservationCounts } | { readonly ok: false; readonly failure: V2BudgetFailure } {
  if (reservations.operations + 1 > limitOf(limits, "maxOperations")) {
    return {
      ok: false,
      failure: {
        code: "operation_limit",
        message: `run operation limit ${String(limitOf(limits, "maxOperations"))} reached`,
      },
    };
  }
  if (reservations.activeWorkers + 1 > limitOf(limits, "maxConcurrentWorkersPerRun")) {
    return {
      ok: false,
      failure: {
        code: "worker_limit",
        message: `concurrent worker limit ${String(limitOf(limits, "maxConcurrentWorkersPerRun"))} reached`,
      },
    };
  }
  if (reservations.attempts + 1 > limitOf(limits, "maxAttemptsPerCall") * Math.max(1, limitOf(limits, "maxOperations"))) {
    // The per-call limit is enforced per operation; aggregate attempts cannot exceed both limits.
    return {
      ok: false,
      failure: {
        code: "attempt_limit",
        message: "run attempt budget is exhausted",
      },
    };
  }
  return {
    ok: true,
    reservations: {
      operations: reservations.operations + 1,
      workers: reservations.workers + 1,
      attempts: reservations.attempts + 1,
      activeWorkers: reservations.activeWorkers + 1,
    },
  };
}

/**
 * Reserve one additional attempt for an operation that already holds its operation/worker slot.
 * `attemptsUsedForOperation` is the number of attempts already recorded for that call: a limit of
 * two permits one new attempt after the first, never two extra retries. `activeWorkers` is
 * unchanged because the operation is still occupying the same worker slot until settlement.
 */
export function reserveRetryAttempt(
  reservations: Readonly<V2ReservationCounts>,
  limits: V2PolicyLimits,
  attemptsUsedForOperation: number,
): { readonly ok: true; readonly reservations: V2ReservationCounts } | { readonly ok: false; readonly failure: V2BudgetFailure } {
  const maxAttempts = limitOf(limits, "maxAttemptsPerCall");
  if (attemptsUsedForOperation + 1 > maxAttempts) {
    return {
      ok: false,
      failure: {
        code: "attempt_limit",
        message: `operation attempt limit ${String(maxAttempts)} reached`,
      },
    };
  }
  if (reservations.attempts + 1 > maxAttempts * Math.max(1, limitOf(limits, "maxOperations"))) {
    return {
      ok: false,
      failure: {
        code: "attempt_limit",
        message: "run attempt budget is exhausted",
      },
    };
  }
  return {
    ok: true,
    reservations: {
      ...reservations,
      attempts: reservations.attempts + 1,
    },
  };
}

export type ReserveParallelResult =
  | { readonly ok: true; readonly reservations: V2ReservationCounts }
  | { readonly ok: false; readonly failure: V2BudgetFailure };

/**
 * Reserve one parallel container operation. A container owns no worker slot and no attempt: it is
 * only the ordered fan-out decision itself and counts once against `maxOperations`.
 */
export function reserveParallelContainer(
  reservations: Readonly<V2ReservationCounts>,
  limits: V2PolicyLimits,
): ReserveParallelResult {
  if (reservations.operations + 1 > limitOf(limits, "maxOperations")) {
    return {
      ok: false,
      failure: {
        code: "operation_limit",
        message: `run operation limit ${String(limitOf(limits, "maxOperations"))} reached`,
      },
    };
  }
  return {
    ok: true,
    reservations: { ...reservations, operations: reservations.operations + 1 },
  };
}

/**
 * Reserve one non-worker wait operation (gate/sleep). A wait counts against `maxOperations` but
 * holds no worker slot, no attempt slot and no home-wide worker capacity.
 */
export function reserveWaitOperation(
  reservations: Readonly<V2ReservationCounts>,
  limits: V2PolicyLimits,
): ReserveParallelResult {
  if (reservations.operations + 1 > limitOf(limits, "maxOperations")) {
    return {
      ok: false,
      failure: {
        code: "operation_limit",
        message: `run operation limit ${String(limitOf(limits, "maxOperations"))} reached`,
      },
    };
  }
  return {
    ok: true,
    reservations: { ...reservations, operations: reservations.operations + 1 },
  };
}

export type ReserveAgentOperationResult =
  | { readonly ok: true; readonly reservations: V2ReservationCounts }
  | {
      readonly ok: false;
      /** `capacity` means the concurrency scheduler may defer the command; `fatal` is a limit. */
      readonly kind: "capacity" | "fatal";
      readonly failure: V2BudgetFailure;
    };

/**
 * Reserve one new agent operation and its first attempt under an explicit concurrent-worker
 * allowance (which may be lower than the policy ceiling when shared access must serialize).
 * A `capacity` refusal defers the command in order; operation and attempt exhaustion are fatal.
 */
export function reserveAgentOperation(
  reservations: Readonly<V2ReservationCounts>,
  limits: V2PolicyLimits,
  maxActiveWorkers: number,
): ReserveAgentOperationResult {
  const activeAllowance = Math.max(1, Math.floor(maxActiveWorkers));
  if (reservations.operations + 1 > limitOf(limits, "maxOperations")) {
    return {
      ok: false,
      kind: "fatal",
      failure: {
        code: "operation_limit",
        message: `run operation limit ${String(limitOf(limits, "maxOperations"))} reached`,
      },
    };
  }
  const attemptCap = limitOf(limits, "maxAttemptsPerCall") * Math.max(1, limitOf(limits, "maxOperations"));
  if (reservations.attempts + 1 > attemptCap) {
    return {
      ok: false,
      kind: "fatal",
      failure: {
        code: "attempt_limit",
        message: "run attempt budget is exhausted",
      },
    };
  }
  if (reservations.activeWorkers + 1 > activeAllowance) {
    return {
      ok: false,
      kind: "capacity",
      failure: {
        code: "worker_limit",
        message: `concurrent worker limit ${String(activeAllowance)} reached`,
      },
    };
  }
  return {
    ok: true,
    reservations: {
      operations: reservations.operations + 1,
      workers: reservations.workers + 1,
      attempts: reservations.attempts + 1,
      activeWorkers: reservations.activeWorkers + 1,
    },
  };
}

export function releaseActiveWorker(reservations: V2ReservationCounts): V2ReservationCounts {
  return {
    ...reservations,
    activeWorkers: Math.max(0, reservations.activeWorkers - 1),
  };
}

/** Reserve one home-wide active worker slot against the effective home ceiling. */
export function checkHomeWorkerCapacity(
  homeActiveWorkers: number,
  limits: V2PolicyLimits,
): V2BudgetFailure | null {
  if (homeActiveWorkers + 1 > limitOf(limits, "maxWorkersPerHome")) {
    return {
      code: "home_worker_limit",
      message: `home worker limit ${String(limitOf(limits, "maxWorkersPerHome"))} reached`,
    };
  }
  return null;
}

/** Failure when the serialized history document would consume the terminal-failure reserve. */
export function checkReplayCapacity(
  storedBytes: number,
  limits: V2PolicyLimits,
  terminalFailure: boolean,
): V2BudgetFailure | null {
  const reserve = terminalFailure ? 0 : TERMINAL_FAILURE_RESERVE_BYTES;
  const cap = Math.max(0, limits.maxReplayBytesPerRun - reserve);
  if (storedBytes > cap) {
    return {
      code: "replay_limit",
      message: `replay data is ${String(storedBytes)} bytes; cap is ${String(cap)}`,
    };
  }
  return null;
}

/** Failure when appending events would consume the terminal-failure event slot. */
export function checkEventCapacity(
  countAfter: number,
  limits: V2PolicyLimits,
  terminalFailure: boolean,
): V2BudgetFailure | null {
  const reserve = terminalFailure ? 0 : TERMINAL_FAILURE_RESERVE_EVENTS;
  const cap = Math.max(0, limits.queuedEvents - reserve);
  if (countAfter > cap) {
    return {
      code: "event_queue_limit",
      message: `event queue would hold ${String(countAfter)} events; cap is ${String(cap)}`,
    };
  }
  return null;
}
