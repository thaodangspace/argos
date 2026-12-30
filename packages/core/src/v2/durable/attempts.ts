/**
 * Durable worker-attempt state helpers for one run history document.
 *
 * Attempt state is operational metadata inside the single authoritative history document: it
 * freezes the bounded name/labels before external I/O, records whether a launch call was never
 * issued (`crossed: false`) or may have crossed transport (`crossed: true`), stores the adopted
 * handle, tracks cleanup separately from terminal run status, and keeps unresolved workers in a
 * separate list so cancellation never claims a remote rollback. All mutation happens inside the
 * caller's single pi-durable commit; helpers never perform I/O.
 */

import {
  EXEC_RESULT_SCHEMA,
  isAgentWriteMode,
  normalizeAgentCommandArgs,
  normalizeExecCommandArgs,
  validateSchemaDescriptor,
  type SchemaDescriptor,
} from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import { narrowCallAttemptLimit, validatePolicyLimits, type V2PolicyLimits } from "../limits.js";
import { requireFrozenCommandGrant, type PolicySnapshotValue } from "../policy.js";
import type { WorkerAttemptIdentity, WorkerHandle } from "../adapters/port.js";
import type {
  V2HistoryDocumentValue,
  V2HistoryEntryValue,
  V2UnresolvedWorker,
  V2WorkerAttemptOutcomeRecord,
  V2WorkerAttemptState,
  V2WorkerCleanupState,
} from "./documents.js";
import {
  copyCheckoutIdentity,
  requestCheckoutIdentity,
} from "./checkout.js";

export function copyWorkerHandle(handle: WorkerHandle): WorkerHandle {
  return {
    address: handle.address,
    name: handle.name,
    target: handle.target,
    projectRoot: handle.projectRoot,
  };
}

/** Whether a worker may exist/launch for this attempt; confirmed pre-creation refusal is impossible. */
export function attemptHasPossibleWorker(
  attempt: Pick<V2WorkerAttemptState, "crossed" | "handle" | "launchProvenImpossible">,
): boolean {
  if (attempt.launchProvenImpossible === true) return false;
  return attempt.crossed || attempt.handle !== null;
}

/** Whether durable state verifies the matching worker stopped/absent (never from a result frame alone). */
export function attemptStopVerified(attempt: V2WorkerAttemptState): boolean {
  if (!attemptHasPossibleWorker(attempt)) return attempt.cleanup !== "unresolved";
  if (attempt.stopVerified === true) return true;
  return attempt.stopVerified === undefined && attempt.cleanup === "done";
}

/** Whether a possible writer launch stopped without a valid outcome and holds its checkout. */
export function attemptInspectionHeld(attempt: V2WorkerAttemptState | undefined): boolean {
  return attempt !== undefined && attempt.inspectionHold === true;
}

export function findWorkerAttempt(
  history: V2HistoryDocumentValue,
  launchId: string,
): V2WorkerAttemptState | undefined {
  return history.workerAttempts.find((attempt) => attempt.launchId === launchId);
}

export function latestAttemptForEntry(
  history: V2HistoryDocumentValue,
  entry: V2HistoryEntryValue,
): V2WorkerAttemptState | undefined {
  const launchId = entry.launchIds[entry.launchIds.length - 1];
  if (launchId === undefined) return undefined;
  return findWorkerAttempt(history, launchId);
}

export interface WorkerAttemptAdmission {
  readonly generation: number;
  readonly routingDigest?: string | null;
  readonly exclusiveCheckout?: boolean;
  readonly checkoutHeld?: boolean;
}

export function recordWorkerAttemptIntent(
  history: V2HistoryDocumentValue,
  request: WorkerAttemptIdentity,
  now: number,
  admission?: WorkerAttemptAdmission,
): V2WorkerAttemptState {
  if (!isAgentWriteMode(request.workerWriteMode)) {
    throw new ArgosV2Error(
      "invalid_request",
      "worker attempt write mode must be a normalized write mode",
    );
  }
  const existing = findWorkerAttempt(history, request.launchId);
  if (existing !== undefined) {
    if (admission !== undefined) {
      existing.generation = admission.generation;
      if (admission.routingDigest !== undefined && admission.routingDigest !== null) {
        existing.routingDigest = admission.routingDigest;
      }
      existing.checkoutHeld = admission.checkoutHeld === true;
      // Preserve an existing exclusive reservation conservatively; never downgrade it to a
      // reader on replay/resume.
      existing.exclusiveCheckout =
        existing.exclusiveCheckout === true || admission.exclusiveCheckout === true;
      if (existing.cleanup === "done" && existing.phase === "intended") {
        existing.cleanup = "none";
        existing.cleanupReason = null;
      }
      existing.updatedAt = now;
    }
    return existing;
  }
  const checkout = requestCheckoutIdentity(request);
  if (checkout === undefined) {
    throw new ArgosV2Error(
      "invalid_run_state",
      "worker attempt intent is missing its versioned checkout identity",
    );
  }
  const labels: Record<string, string> = {};
  for (const key of Object.keys(request.labels).sort()) {
    const value = request.labels[key];
    if (value !== undefined) labels[key] = value;
  }
  const state: V2WorkerAttemptState = {
    launchId: request.launchId,
    operationKey: request.operationKey,
    invocationId: request.invocationId,
    branchPath: request.branchPath,
    ordinal: request.ordinal,
    attempt: request.attempt,
    executor: request.executor,
    target: request.target,
    role: request.role,
    projectRoot: request.projectRoot,
    projectMatchedRoot: request.projectMatchedRoot,
    checkout: copyCheckoutIdentity(checkout),
    ...(admission === undefined ? {} : { generation: admission.generation }),
    workerWriteMode: request.workerWriteMode,
    exclusiveCheckout:
      admission?.exclusiveCheckout === true ||
      request.exclusiveCheckout === true ||
      (request.exclusiveCheckout === undefined && request.workerWriteMode !== "read-only"),
    checkoutHeld: admission?.checkoutHeld === true,
    name: request.name,
    labels,
    phase: "intended",
    crossed: false,
    routingDigest: admission?.routingDigest ?? null,
    launchProvenImpossible: false,
    durableOutcome: null,
    stopVerified: false,
    inspectionHold: false,
    handle: null,
    failure: null,
    retryEligible: false,
    cleanup: "none",
    cleanupReason: null,
    attemptMs: request.limits.attemptMs,
    startedAt: now,
    updatedAt: now,
  };
  history.workerAttempts.push(state);
  return state;
}

export function markWorkerAttemptIssued(
  history: V2HistoryDocumentValue,
  launchId: string,
  now: number,
): V2WorkerAttemptState {
  const attempt = findWorkerAttempt(history, launchId);
  if (attempt === undefined) {
    throw new ArgosV2Error("invalid_run_state", "worker attempt state is missing before launch");
  }
  attempt.crossed = true;
  attempt.phase = "issued";
  attempt.stopVerified = false;
  attempt.updatedAt = now;
  return attempt;
}

/** A successful label scan proved no worker exists for this launch; safe to issue again. */
export function markWorkerAttemptUnissued(
  history: V2HistoryDocumentValue,
  launchId: string,
  now: number,
): V2WorkerAttemptState {
  const attempt = findWorkerAttempt(history, launchId);
  if (attempt === undefined) {
    throw new ArgosV2Error("invalid_run_state", "worker attempt state is missing after adoption scan");
  }
  attempt.crossed = false;
  attempt.phase = "intended";
  attempt.routingDigest = null;
  attempt.launchProvenImpossible = false;
  attempt.handle = null;
  attempt.cleanup = "none";
  attempt.cleanupReason = null;
  if (attempt.stopVerified !== true) attempt.stopVerified = false;
  attempt.updatedAt = now;
  return attempt;
}

export function markWorkerAttemptAdopted(
  history: V2HistoryDocumentValue,
  launchId: string,
  handle: WorkerHandle,
  now: number,
): V2WorkerAttemptState {
  const attempt = findWorkerAttempt(history, launchId);
  if (attempt === undefined) {
    throw new ArgosV2Error("invalid_run_state", "worker attempt state is missing for adoption");
  }
  attempt.handle = copyWorkerHandle(handle);
  attempt.phase = "adopted";
  attempt.cleanup = "none";
  attempt.cleanupReason = null;
  attempt.updatedAt = now;
  return attempt;
}

/** Persist a confirmed pre-creation launch refusal; no worker exists and no stop is needed. */
export function markWorkerAttemptLaunchImpossible(
  history: V2HistoryDocumentValue,
  launchId: string,
  now: number,
): V2WorkerAttemptState | undefined {
  const attempt = findWorkerAttempt(history, launchId);
  if (attempt === undefined) return undefined;
  attempt.launchProvenImpossible = true;
  attempt.updatedAt = Math.max(attempt.updatedAt, now);
  return attempt;
}

export interface WorkerAttemptOutcomeUpdate {
  readonly phase: "settled" | "failed" | "suspended";
  readonly failure?: V2WorkerAttemptState["failure"];
  readonly retryEligible?: boolean;
  readonly cleanup?: V2WorkerCleanupState;
  readonly cleanupReason?: string | null;
  readonly handle?: WorkerHandle | null;
  readonly durableOutcome?: V2WorkerAttemptOutcomeRecord | null;
  readonly stopVerified?: boolean;
  readonly inspectionHold?: boolean;
  readonly launchProvenImpossible?: boolean;
}

export function markWorkerAttemptOutcome(
  history: V2HistoryDocumentValue,
  launchId: string,
  update: WorkerAttemptOutcomeUpdate,
  now: number,
): V2WorkerAttemptState | undefined {
  const attempt = findWorkerAttempt(history, launchId);
  if (attempt === undefined) return undefined;
  attempt.phase = update.phase;
  if (update.failure !== undefined) attempt.failure = update.failure;
  if (update.retryEligible !== undefined) attempt.retryEligible = update.retryEligible;
  if (update.handle !== undefined) {
    attempt.handle = update.handle === null ? null : copyWorkerHandle(update.handle);
  }
  if (update.cleanup !== undefined) attempt.cleanup = update.cleanup;
  if (update.cleanupReason !== undefined) attempt.cleanupReason = update.cleanupReason;
  if (update.durableOutcome !== undefined) {
    attempt.durableOutcome =
      update.durableOutcome === null
        ? null
        : JSON.parse(JSON.stringify(update.durableOutcome)) as V2WorkerAttemptOutcomeRecord;
  }
  if (update.stopVerified !== undefined) attempt.stopVerified = update.stopVerified;
  if (update.inspectionHold !== undefined) attempt.inspectionHold = update.inspectionHold;
  if (update.launchProvenImpossible !== undefined) {
    attempt.launchProvenImpossible = update.launchProvenImpossible;
  }
  attempt.updatedAt = now;
  return attempt;
}

/** Record one explicit acknowledgement bound to the held owner and clear its inspection hold. */
export function markCheckoutHoldAcknowledged(
  history: V2HistoryDocumentValue,
  launchId: string,
  generation: number,
  checkout: string,
  now: number,
): V2WorkerAttemptState | undefined {
  const attempt = findWorkerAttempt(history, launchId);
  if (attempt === undefined) return undefined;
  attempt.inspectionHold = false;
  attempt.checkoutAcknowledgement = {
    version: 1,
    acknowledgedAt: now,
    generation,
    checkout,
  };
  attempt.updatedAt = Math.max(attempt.updatedAt, now);
  return attempt;
}

export function markWorkerAttemptCleanup(
  history: V2HistoryDocumentValue,
  launchId: string,
  state: V2WorkerCleanupState,
  reason: string | null,
  now: number,
): V2WorkerAttemptState | undefined {
  const attempt = findWorkerAttempt(history, launchId);
  if (attempt === undefined) return undefined;
  attempt.cleanup = state;
  attempt.cleanupReason = reason;
  attempt.updatedAt = now;
  if (state === "unresolved") {
    recordUnresolvedWorker(history, attempt, reason ?? "worker cleanup is unresolved", now);
  }
  return attempt;
}

/** Clear only the current unresolved record for one attempt once cleanup is confirmed. */
export function clearUnresolvedWorker(
  history: V2HistoryDocumentValue,
  launchId: string,
): boolean {
  let removed = false;
  for (let index = history.unresolvedWorkers.length - 1; index >= 0; index -= 1) {
    if (history.unresolvedWorkers[index]?.launchId !== launchId) continue;
    history.unresolvedWorkers.splice(index, 1);
    removed = true;
  }
  return removed;
}

export function recordUnresolvedWorker(
  history: V2HistoryDocumentValue,
  attempt: V2WorkerAttemptState,
  reason: string,
  at: number,
): V2UnresolvedWorker {
  const boundedReason = reason.replaceAll("\0", " ").slice(0, 500) || "worker cleanup is unresolved";
  const existing = history.unresolvedWorkers.find((entry) => entry.launchId === attempt.launchId);
  if (existing !== undefined) {
    existing.reason = boundedReason;
    existing.at = at;
    if (attempt.handle !== null) existing.handle = copyWorkerHandle(attempt.handle);
    return existing;
  }
  const record: V2UnresolvedWorker = {
    launchId: attempt.launchId,
    operationKey: attempt.operationKey,
    attempt: attempt.attempt,
    executor: attempt.executor,
    target: attempt.target,
    projectRoot: attempt.projectRoot,
    name: attempt.name,
    handle: attempt.handle === null ? null : copyWorkerHandle(attempt.handle),
    reason: boundedReason,
    at,
  };
  history.unresolvedWorkers.push(record);
  return record;
}

/** Rebuild the frozen attempt request from durable history for adoption/cleanup/recovery. */
export function workerAttemptRequestFromHistory(
  run: { readonly policy: PolicySnapshotValue; readonly submittedOptions?: unknown },
  history: V2HistoryDocumentValue,
  attempt: V2WorkerAttemptState,
): WorkerAttemptIdentity | null {
  const entry = history.entries.find((candidate) => candidate.key === attempt.operationKey);
  if (entry === undefined) return null;
  let frozenLimits: V2PolicyLimits;
  try {
    frozenLimits = validatePolicyLimits(run.policy.limits);
  } catch {
    return null;
  }
  let timeoutMs: number | undefined;
  try {
    if (entry.kind === "agent") {
      timeoutMs = normalizeAgentCommandArgs(entry.args).timeoutMs;
    } else if (entry.kind === "exec") {
      timeoutMs = normalizeExecCommandArgs(entry.args).timeoutMs;
    } else {
      return null;
    }
  } catch {
    return null;
  }
  let limits: V2PolicyLimits;
  try {
    limits = narrowCallAttemptLimit(frozenLimits, frozenLimits, timeoutMs);
  } catch {
    return null;
  }
  let schema: SchemaDescriptor;
  if (entry.kind === "exec") {
    schema = EXEC_RESULT_SCHEMA;
  } else {
    try {
      schema = validateSchemaDescriptor(entry.schema);
    } catch {
      return null;
    }
  }
  let command: { readonly argv: readonly string[]; readonly timeoutMs: number } | undefined;
  if (entry.kind === "exec") {
    try {
      const args = normalizeExecCommandArgs(entry.args);
      const frozen = requireFrozenCommandGrant(run.policy, args.command);
      command = {
        argv: [...frozen.argv, ...(frozen.allowArgs ? args.args : [])],
        timeoutMs: frozen.timeoutMs,
      };
    } catch {
      command = undefined;
    }
  }
  if (command !== undefined) {
    limits = Object.freeze({
      ...limits,
      attemptMs: Math.max(1, Math.min(limits.attemptMs, command.timeoutMs)),
    });
  }
  if (attempt.attemptMs !== undefined) {
    limits = Object.freeze({ ...limits, attemptMs: attempt.attemptMs });
  }
  const labels: Record<string, string> = {};
  for (const key of Object.keys(attempt.labels).sort()) {
    const value = attempt.labels[key];
    if (value !== undefined) labels[key] = value;
  }
  if (!isAgentWriteMode(attempt.workerWriteMode)) return null;
  let checkout: ReturnType<typeof copyCheckoutIdentity> | undefined;
  if (attempt.checkout !== undefined) {
    try {
      checkout = copyCheckoutIdentity(attempt.checkout);
    } catch {
      return null;
    }
  }
  const options =
    typeof run.submittedOptions === "object" && run.submittedOptions !== null && !Array.isArray(run.submittedOptions)
      ? (run.submittedOptions as Record<string, unknown>)
      : {};
  return {
    runId: history.runId,
    operationKey: entry.key,
    invocationId: entry.invocationId,
    branchPath: entry.branchPath,
    ordinal: entry.ordinal,
    kind: entry.kind,
    attempt: attempt.attempt,
    launchId: attempt.launchId,
    executor: attempt.executor as WorkerAttemptIdentity["executor"],
    target: attempt.target,
    role: attempt.role,
    args: entry.args,
    schema,
    argDigest: entry.argDigest,
    schemaDigest: entry.schemaDigest ?? "",
    projectRoot: attempt.projectRoot,
    projectMatchedRoot: attempt.projectMatchedRoot,
    ...(checkout === undefined ? {} : { checkout }),
    workerWriteMode: attempt.workerWriteMode as WorkerAttemptIdentity["workerWriteMode"],
    exclusiveCheckout:
      attempt.exclusiveCheckout === true ||
      attempt.workerWriteMode !== "read-only" ||
      entry.exclusiveCheckout === true,
    limits,
    deadlineAt: history.deadlineAt,
    requireCostCap: options["requireCostCap"] === true,
    name: attempt.name,
    labels: Object.freeze(labels),
    ...(command === undefined ? {} : { command }),
  };
}
