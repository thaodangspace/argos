/**
 * Durable `--continue-from <runId>` source validation.
 *
 * A new run may reuse settled results of one earlier immutable run in the same project. The
 * source run must be terminal and completely drained: no active workers, unresolved worker or
 * held checkout may remain, and the source belongs to the same verified project/checkout. This
 * module only validates the source; root replay copies matching operation prefixes lazily and
 * never mutates the source run.
 */

import { ArgosV2Error } from "../errors.js";
import { attemptHasPossibleWorker } from "./attempts.js";
import {
  sameCheckoutIdentity,
  type CheckoutIdentitySnapshot,
} from "./checkout.js";
import type {
  CapacityDocumentValue,
  RunDocumentValue,
  V2HistoryDocumentValue,
} from "./documents.js";
import { validateHistoryDocument } from "./history.js";
import { isTerminalStatus } from "./transitions.js";

export interface ValidateContinuationSourceInput {
  readonly oldRunId: string;
  readonly oldRunRaw: unknown;
  readonly oldHistoryRaw: unknown;
  readonly capacityRaw: unknown;
  readonly newProjectRoot: string;
  readonly newCheckout?: CheckoutIdentitySnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function runActive(message: string): never {
  throw new ArgosV2Error("run_active", message);
}

/**
 * Validate one continuation source snapshot. Refuses unknown runs, different projects or
 * checkouts, non-terminal runs, and runs with unresolved workers, active workers or held
 * checkouts. Never mutates any document.
 */
export function validateContinuationSource(input: ValidateContinuationSourceInput): void {
  const oldRunRaw = input.oldRunRaw;
  if (!isRecord(oldRunRaw) || oldRunRaw["runId"] !== input.oldRunId) {
    throw new ArgosV2Error("run_unknown", `unknown source run ${input.oldRunId}`);
  }
  const oldRun = oldRunRaw as unknown as RunDocumentValue;
  let oldHistory: V2HistoryDocumentValue;
  try {
    oldHistory = validateHistoryDocument(
      JSON.parse(JSON.stringify(input.oldHistoryRaw)) as unknown,
      input.oldRunId,
    );
  } catch {
    throw new ArgosV2Error(
      "invalid_run_state",
      "the source run history is missing or invalid",
    );
  }
  if (oldRun.projectRoot !== input.newProjectRoot) {
    throw new ArgosV2Error(
      "project_not_allowed",
      "cannot continue from a run of a different project",
    );
  }
  if (oldRun.checkout !== undefined) {
    if (
      input.newCheckout === undefined ||
      !isRecord(oldRun.checkout) ||
      !sameCheckoutIdentity(
        oldRun.checkout as unknown as CheckoutIdentitySnapshot,
        input.newCheckout,
      )
    ) {
      throw new ArgosV2Error(
        "project_not_allowed",
        "cannot continue from a run of a different checkout",
      );
    }
  }
  if (!isTerminalStatus(oldRun.status) || !isTerminalStatus(oldHistory.status)) {
    runActive("cannot continue from an active run");
  }
  if (oldHistory.reservations.activeWorkers > 0) {
    runActive("cannot continue while the source run has active workers");
  }
  if (oldHistory.unresolvedWorkers.length > 0) {
    runActive("cannot continue while the source run has unresolved workers");
  }
  for (const attempt of oldHistory.workerAttempts) {
    if (attempt.inspectionHold === true || attempt.checkoutHeld === true) {
      runActive("cannot continue while the source run holds a checkout");
    }
    if (
      attempt.cleanup === "pending" ||
      attempt.cleanup === "unresolved" ||
      (attemptHasPossibleWorker(attempt) && attempt.cleanup !== "done")
    ) {
      runActive("cannot continue while the source run has unresolved workers");
    }
  }
  const capacity = isRecord(input.capacityRaw)
    ? (input.capacityRaw as unknown as Partial<CapacityDocumentValue>)
    : undefined;
  if (Array.isArray(capacity?.queue) && capacity.queue.some((entry) => entry?.runId === input.oldRunId)) {
    runActive("cannot continue while the source run waits for a checkout");
  }
  const leases = isRecord(capacity?.checkoutLeases) ? capacity.checkoutLeases : {};
  for (const lease of Object.values(leases)) {
    if (isRecord(lease) && lease["runId"] === input.oldRunId) {
      runActive("cannot continue while the source run holds a checkout");
    }
  }
  const exclusive = isRecord(capacity?.exclusiveCheckouts)
    ? new Set(Object.values(capacity.exclusiveCheckouts).filter((value): value is string => typeof value === "string"))
    : new Set<string>();
  const owners = isRecord(capacity?.checkoutOwners)
    ? new Set(Object.keys(capacity.checkoutOwners))
    : new Set<string>();
  for (const attempt of oldHistory.workerAttempts) {
    if (exclusive.has(attempt.launchId) || owners.has(attempt.launchId)) {
      runActive("cannot continue while the source run holds a checkout");
    }
  }
}
