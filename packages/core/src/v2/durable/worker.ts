/**
 * Durable fenced worker-attempt driver for Argos v2 Phase 10 adapters.
 *
 * The daemon freezes a bounded attempt identity (name + labels + launch ID) in the authoritative
 * history document before any external I/O, marks the launch fence as crossed only while holding
 * the per-run launch serializer shared with cancellation, and invokes the adapter's launch call
 * inside that serialized section so no launch can begin after a cancellation fence commits. A
 * crash or lost reply is reconciled by a unique verified label adoption; if absence cannot be
 * proved (or a match is ambiguous/mismatched) the run suspends as `launch_uncertain` and never
 * starts a replacement attempt. Status checks protocol and exit before reading exactly one bounded
 * structured result against the frozen schema. Destructive cleanup is always left to a later
 * step after durable settlement.
 */

import type { Context } from "@earendil-works/chord/context";
import {
  type Harness,
  type Tx,
} from "@earendil-works/pi-durable";

import type { Failure } from "../contracts.js";
import { ArgosV2Error, isV2ErrorCode, type V2ErrorCode } from "../errors.js";
import { validatePolicyLimits, type V2PolicyLimits } from "../limits.js";
import type { PolicyExecutorId, PolicySnapshotValue } from "../policy.js";
import {
  assertWorkerAdapterCapabilities,
  deriveWorkerLabels,
  deriveWorkerName,
} from "../adapters/registry.js";
import type {
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
  WorkerAttemptOutcome,
  WorkerAdoptionResult,
  WorkerCleanupResult,
  WorkerHandle,
  WorkerLaunchResult,
  WorkerPortResult,
} from "../adapters/port.js";
import { isRecoverableOperationFailure } from "../adapters/port.js";
import {
  attemptHasPossibleWorker,
  clearUnresolvedWorker,
  copyWorkerHandle,
  findWorkerAttempt,
  markWorkerAttemptIssued,
  markWorkerAttemptLaunchImpossible,
  markWorkerAttemptUnissued,
  recordUnresolvedWorker,
  recordWorkerAttemptIntent,
} from "./attempts.js";
import {
  HistoryDocumentFamily,
  RunDocumentFamily,
  emptyHistoryDocSeed,
  emptyRunDocSeed,
  type RunDocumentValue,
  type V2HistoryDocumentValue,
  type V2WorkerAttemptState,
} from "./documents.js";
import {
  historyDocumentBytes,
  validateHistoryDocument,
} from "./history.js";
import { deadlineElapsed } from "./deadlines.js";
import { checkReplayCapacity } from "./budgets.js";
import {
  acquireAttemptCheckout,
  attemptCheckoutOwnerMatches,
  homeWriterBarrierActive,
  releaseAttemptCheckout,
  releaseConfirmedAttemptResources,
  updateCheckoutLeaseTerminal,
} from "./parallel.js";
import {
  copyCheckoutIdentity,
  requestCheckoutIdentity,
  sameCheckoutIdentity,
} from "./checkout.js";

export const WORKER_POLL_MS_DEFAULT = 50;
export const WORKER_MAX_LAUNCH_INVOCATIONS = 3;

export interface WorkerAttemptEnvironment {
  readonly harness: Harness;
  readonly context: Context;
  readonly now: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface WorkerAttemptSuspension {
  readonly reason: string;
  readonly code: string;
}

export type WorkerLaunchRecheck =
  | { readonly kind: "ok"; readonly request: WorkerAttemptIdentity }
  | { readonly kind: "suspend"; readonly suspension: WorkerAttemptSuspension }
  | { readonly kind: "fatal"; readonly failure: Failure }
  | { readonly kind: "aborted" };

export type WorkerAttemptDriverResult =
  | { readonly kind: "result"; readonly result: WorkerPortResult; readonly outcomeValid: boolean }
  | { readonly kind: "suspend"; readonly suspension: WorkerAttemptSuspension }
  | { readonly kind: "fatal"; readonly failure: Failure }
  | { readonly kind: "aborted" };

export interface WorkerAttemptDriverInput {
  readonly environment: WorkerAttemptEnvironment;
  readonly adapter: WorkerAttemptAdapter;
  readonly request: WorkerAttemptIdentity;
  readonly signal?: AbortSignal;
  readonly pollMs?: number;
  readonly recheck: () => Promise<WorkerLaunchRecheck>;
  readonly withLaunchFence: <T>(runId: string, fn: () => Promise<T>) => Promise<T>;
  readonly checkRunStatus: () => Promise<"active" | "cancelled" | "terminal">;
  /** Register the in-flight adapter launch promise so cancellation can reconcile a late reply. */
  readonly trackInflightLaunch?: (launchId: string, launch: Promise<WorkerLaunchResult>) => void;
  /** Internal test seam matching the host's permitted executor list; public policy is hc only. */
  readonly allowedExecutors?: readonly PolicyExecutorId[];
}

function failure(code: V2ErrorCode, message: string): Failure {
  const clean = message.replaceAll("\0", " ").slice(0, 500);
  return { code, message: clean.length === 0 ? code : clean };
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function boundedReason(reason: string, fallback: string): string {
  const clean = reason.replaceAll("\0", " ").slice(0, 500);
  return clean.length === 0 ? fallback : clean;
}

const ROUTING_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

function adapterRoutingDigest(adapter: WorkerAttemptAdapter): string | null {
  const value = adapter.routingIdentity;
  return typeof value === "string" && ROUTING_DIGEST_PATTERN.test(value) ? value : null;
}

/**
 * Refuse adoption, polling, relaunch and destructive cleanup when the current adapter cannot
 * prove it is bound to the persisted original route. Missing legacy identities fail closed too.
 */
function routeRejection(adapter: WorkerAttemptAdapter, storedDigest: string | null): string | null {
  const currentDigest = adapterRoutingDigest(adapter);
  if (storedDigest === null) {
    return "worker attempt has no persisted verified routing identity; the live route is unverified";
  }
  if (currentDigest === null) {
    return "worker adapter routing identity is missing or unverified";
  }
  if (currentDigest !== storedDigest) {
    return "worker adapter routing identity changed; refusing the unverified route";
  }
  return null;
}

function cloneAttemptState(state: V2WorkerAttemptState): V2WorkerAttemptState {
  return JSON.parse(JSON.stringify(state)) as V2WorkerAttemptState;
}

async function loadRunHistory(
  tx: Tx,
  runId: string,
): Promise<{ readonly run: RunDocumentValue; readonly history: V2HistoryDocumentValue }> {
  const runRaw = (await tx.doc(RunDocumentFamily, runId, emptyRunDocSeed())) as unknown as RunDocumentValue;
  if (runRaw.runId !== runId) {
    throw new ArgosV2Error("run_unknown", `unknown run ${runId}`);
  }
  const historyRaw = (await tx.doc(
    HistoryDocumentFamily,
    runId,
    emptyHistoryDocSeed(runId),
  )) as unknown as V2HistoryDocumentValue;
  const validated = validateHistoryDocument(
    JSON.parse(JSON.stringify(historyRaw)) as unknown,
    runId,
  );
  // Keep the tx-owned draft object so field mutations commit with the transaction.
  Object.assign(historyRaw, validated);
  return { run: runRaw, history: historyRaw };
}

function limitsOfRun(run: RunDocumentValue): V2PolicyLimits | null {
  try {
    return validatePolicyLimits((run.policy as PolicySnapshotValue).limits);
  } catch {
    return null;
  }
}

function checkCapacity(history: V2HistoryDocumentValue, limits: V2PolicyLimits, terminal: boolean): ArgosV2Error | null {
  try {
    const bytes = historyDocumentBytes(history);
    const capacity = checkReplayCapacity(bytes, limits, terminal);
    if (capacity !== null) return new ArgosV2Error(capacity.code, capacity.message);
    return null;
  } catch (error) {
    if (error instanceof ArgosV2Error) return error;
    return new ArgosV2Error("invalid_run_state", "attempt history is not finite JSON");
  }
}

function identityMatches(request: WorkerAttemptIdentity, attempt: V2WorkerAttemptState): boolean {
  if (
    attempt.operationKey !== request.operationKey ||
    attempt.invocationId !== request.invocationId ||
    attempt.branchPath !== request.branchPath ||
    attempt.ordinal !== request.ordinal ||
    attempt.attempt !== request.attempt ||
    attempt.executor !== request.executor ||
    attempt.target !== request.target ||
    attempt.role !== request.role ||
    attempt.projectRoot !== request.projectRoot ||
    attempt.projectMatchedRoot !== request.projectMatchedRoot ||
    attempt.workerWriteMode !== request.workerWriteMode ||
    attempt.name !== request.name
  ) {
    return false;
  }
  if (attempt.checkout !== undefined) {
    const requestCheckout = requestCheckoutIdentity(request);
    if (requestCheckout === undefined || !sameCheckoutIdentity(attempt.checkout, requestCheckout)) {
      return false;
    }
  }
  const leftKeys = Object.keys(attempt.labels).sort();
  const rightKeys = Object.keys(request.labels).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index += 1) {
    const key = leftKeys[index] as string;
    if (rightKeys[index] !== key || attempt.labels[key] !== request.labels[key]) return false;
  }
  return true;
}

/**
 * Freeze and commit the attempt identity before external I/O. Returns an existing attempt record
 * when a previous process already committed the intent (idempotent across task resume).
 */
export async function commitWorkerAttemptIntent(
  environment: WorkerAttemptEnvironment,
  runId: string,
  request: WorkerAttemptIdentity,
): Promise<
  | { readonly kind: "ok"; readonly state: V2WorkerAttemptState; readonly created: boolean }
  | { readonly kind: "aborted" }
  | { readonly kind: "fatal"; readonly failure: Failure }
> {
  let outcome:
    | { readonly kind: "ok"; readonly state: V2WorkerAttemptState; readonly created: boolean }
    | { readonly kind: "aborted" }
    | { readonly kind: "fatal"; readonly failure: Failure }
    | undefined;
  await environment.harness.commit(async (tx: Tx) => {
    const { run, history } = await loadRunHistory(tx, runId);
    if (
      history.fence.cancelled ||
      history.fence.fatal !== undefined ||
      history.status === "cancelled" ||
      history.status === "completed" ||
      history.status === "failed"
    ) {
      outcome = { kind: "aborted" };
      return;
    }
    const now = environment.now();
    if (deadlineElapsed(history, now)) {
      outcome = { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
      return;
    }
    const entry = history.entries.find((candidate) => candidate.key === request.operationKey);
    if (
      entry === undefined ||
      entry.status !== "pending" ||
      entry.childTaskId === null ||
      entry.attempt !== request.attempt ||
      entry.launchIds[entry.launchIds.length - 1] !== request.launchId ||
      entry.executor !== request.executor ||
      entry.target !== request.target
    ) {
      outcome = {
        kind: "fatal",
        failure: failure("invalid_run_state", "worker attempt does not match its pending operation intent"),
      };
      return;
    }
    const existing = findWorkerAttempt(history, request.launchId);
    if (existing !== undefined) {
      if (!identityMatches(request, existing)) {
        outcome = {
          kind: "fatal",
          failure: failure("invalid_run_state", "frozen worker attempt identity changed"),
        };
        return;
      }
      outcome = { kind: "ok", state: cloneAttemptState(existing), created: false };
      return;
    }
    const limits = limitsOfRun(run);
    if (limits === null) {
      outcome = { kind: "fatal", failure: failure("invalid_run_state", "the frozen policy snapshot is invalid") };
      return;
    }
    const created = recordWorkerAttemptIntent(history, request, now);
    const capacityError = checkCapacity(history, limits, false);
    if (capacityError !== null) {
      outcome = { kind: "fatal", failure: failure(capacityError.code, capacityError.message) };
      return;
    }
    outcome = { kind: "ok", state: cloneAttemptState(created), created: true };
  }, environment.context);
  return outcome ?? { kind: "fatal", failure: failure("internal_error", "worker attempt intent was not committed") };
}

/**
 * Commit the crossing marker inside the launch serializer, rechecking the cancellation fence,
 * attempt identity, attempt budget, absolute attempt deadline and replay capacity atomically.
 * Only after this resolves may the caller invoke the adapter's launch call.
 */
export async function commitWorkerAttemptCrossed(
  environment: WorkerAttemptEnvironment,
  runId: string,
  request: WorkerAttemptIdentity,
  effectiveLimits: V2PolicyLimits,
  exclusiveCheckout: boolean,
  routingDigest: string | null,
): Promise<
  | { readonly kind: "authorized"; readonly state: V2WorkerAttemptState }
  | { readonly kind: "aborted" }
  | { readonly kind: "blocked" }
  | { readonly kind: "attempt_timeout" }
  | { readonly kind: "fatal"; readonly failure: Failure }
> {
  let outcome:
    | { readonly kind: "authorized"; readonly state: V2WorkerAttemptState }
    | { readonly kind: "aborted" }
    | { readonly kind: "blocked" }
    | { readonly kind: "attempt_timeout" }
    | { readonly kind: "fatal"; readonly failure: Failure }
    | undefined;
  await environment.harness.commit(async (tx: Tx) => {
    const { run, history } = await loadRunHistory(tx, runId);
    if (
      history.fence.cancelled ||
      history.fence.fatal !== undefined ||
      history.status === "cancelled" ||
      history.status === "completed" ||
      history.status === "failed"
    ) {
      outcome = { kind: "aborted" };
      return;
    }
    const now = environment.now();
    if (deadlineElapsed(history, now)) {
      outcome = { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
      return;
    }
    const entry = history.entries.find((candidate) => candidate.key === request.operationKey);
    if (
      entry === undefined ||
      entry.status !== "pending" ||
      entry.childTaskId === null ||
      entry.attempt !== request.attempt ||
      entry.attempts < request.attempt ||
      entry.launchIds[entry.launchIds.length - 1] !== request.launchId ||
      entry.executor !== request.executor ||
      entry.target !== request.target
    ) {
      outcome = {
        kind: "fatal",
        failure: failure("invalid_run_state", "worker attempt no longer matches its pending operation intent"),
      };
      return;
    }
    const attempt = findWorkerAttempt(history, request.launchId);
    if (attempt === undefined || !identityMatches(request, attempt)) {
      outcome = {
        kind: "fatal",
        failure: failure("invalid_run_state", "frozen worker attempt identity is missing or changed"),
      };
      return;
    }
    if (attempt.inspectionHold === true) {
      outcome = {
        kind: "fatal",
        failure: failure("invalid_run_state", "worker attempt is held for checkout inspection"),
      };
      return;
    }
    if (attempt.crossed || attempt.phase !== "intended") {
      outcome = {
        kind: "fatal",
        failure: failure("invalid_run_state", "worker launch fence was already crossed or inconsistent"),
      };
      return;
    }
    if (
      routingDigest === null ||
      !ROUTING_DIGEST_PATTERN.test(routingDigest) ||
      (attempt.routingDigest !== null && attempt.routingDigest !== routingDigest)
    ) {
      outcome = {
        kind: "fatal",
        failure: failure(
          "invalid_run_state",
          "worker routing identity is missing, unverified or changed before launch crossing",
        ),
      };
      return;
    }
    if (request.attempt > effectiveLimits.maxAttemptsPerCall) {
      outcome = {
        kind: "fatal",
        failure: failure(
          "attempt_limit",
          `operation attempt limit ${String(effectiveLimits.maxAttemptsPerCall)} reached`,
        ),
      };
      return;
    }
    if (
      history.reservations.attempts < request.attempt ||
      history.reservations.operations < 1 ||
      history.reservations.workers < 1 ||
      history.reservations.activeWorkers < 1
    ) {
      outcome = {
        kind: "fatal",
        failure: failure("attempt_limit", "worker attempt reservation is missing or exhausted"),
      };
      return;
    }
    const limits = limitsOfRun(run);
    if (limits === null) {
      outcome = { kind: "fatal", failure: failure("invalid_run_state", "the frozen policy snapshot is invalid") };
      return;
    }
    if (attempt.workerWriteMode !== request.workerWriteMode) {
      outcome = {
        kind: "fatal",
        failure: failure("invalid_run_state", "frozen worker write mode changed before launch crossing"),
      };
      return;
    }
    const requestCheckout = requestCheckoutIdentity(request);
    if (requestCheckout === undefined) {
      outcome = {
        kind: "fatal",
        failure: failure("invalid_run_state", "worker attempt checkout identity is missing before launch crossing"),
      };
      return;
    }
    if (attempt.checkout !== undefined && !sameCheckoutIdentity(attempt.checkout, requestCheckout)) {
      outcome = {
        kind: "fatal",
        failure: failure("invalid_run_state", "frozen worker attempt checkout identity changed before launch crossing"),
      };
      return;
    }
    if (request.workerWriteMode !== "read-only") {
      if (requestCheckout.kind !== "git-worktree") {
        outcome = {
          kind: "fatal",
          failure: failure(
            "write_mode_unsupported",
            "shared-checkout requires a verified Git worktree",
          ),
        };
        return;
      }
      if (await homeWriterBarrierActive(tx)) {
        outcome = {
          kind: "fatal",
          failure: failure(
            "write_mode_unsupported",
            "checkout writer activation is barred while unresolved legacy checkout owners remain",
          ),
        };
        return;
      }
      if (
        request.exclusiveCheckout !== true ||
        attempt.exclusiveCheckout !== true ||
        attempt.generation === undefined ||
        attempt.generation < 1
      ) {
        outcome = {
          kind: "fatal",
          failure: failure(
            "invalid_run_state",
            "shared-checkout launch requires an exclusive admitted owner generation",
          ),
        };
        return;
      }
    }
    if (attempt.checkoutHeld) {
      if (
        !(await attemptCheckoutOwnerMatches(
          tx,
          attempt,
          exclusiveCheckout,
          runId,
          routingDigest,
        ))
      ) {
        outcome = {
          kind: "fatal",
          failure: failure(
            "invalid_run_state",
            "worker attempt checkout owner or generation does not match its admitted lease",
          ),
        };
        return;
      }
    } else if (request.workerWriteMode !== "read-only") {
      outcome = {
        kind: "fatal",
        failure: failure(
          "invalid_run_state",
          "shared-checkout launch requires its admitted checkout owner",
        ),
      };
      return;
    }
    const crossingNow = environment.now();
    if (deadlineElapsed(history, crossingNow)) {
      outcome = { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
      return;
    }
    const attemptLimitMs = attempt.attemptMs ?? effectiveLimits.attemptMs;
    if (crossingNow >= attempt.startedAt + attemptLimitMs) {
      outcome = { kind: "attempt_timeout" };
      return;
    }
    const priorPhase = attempt.phase;
    const priorCrossed = attempt.crossed;
    const priorRoutingDigest = attempt.routingDigest;
    const priorUpdatedAt = attempt.updatedAt;
    const priorCheckout = attempt.checkout;
    attempt.checkout = copyCheckoutIdentity(requestCheckout);
    attempt.routingDigest = routingDigest;
    markWorkerAttemptIssued(history, request.launchId, now);
    const capacityError = checkCapacity(history, limits, false);
    if (capacityError !== null) {
      attempt.phase = priorPhase;
      attempt.crossed = priorCrossed;
      attempt.routingDigest = priorRoutingDigest;
      attempt.updatedAt = priorUpdatedAt;
      if (priorCheckout === undefined) delete attempt.checkout;
      else attempt.checkout = priorCheckout;
      outcome = { kind: "fatal", failure: failure(capacityError.code, capacityError.message) };
      return;
    }
    const acquired = await acquireAttemptCheckout(
      tx,
      attempt,
      exclusiveCheckout,
      now,
      runId,
      routingDigest,
    );
    if (!acquired) {
      attempt.phase = priorPhase;
      attempt.crossed = priorCrossed;
      attempt.routingDigest = priorRoutingDigest;
      attempt.updatedAt = priorUpdatedAt;
      if (priorCheckout === undefined) delete attempt.checkout;
      else attempt.checkout = priorCheckout;
      outcome = { kind: "blocked" };
      return;
    }
    outcome = { kind: "authorized", state: cloneAttemptState(attempt) };
  }, environment.context);
  return outcome ?? { kind: "fatal", failure: failure("internal_error", "worker launch crossing was not committed") };
}

export async function commitWorkerAttemptUnissued(
  environment: WorkerAttemptEnvironment,
  runId: string,
  launchId: string,
): Promise<{ readonly kind: "ok"; readonly state: V2WorkerAttemptState } | { readonly kind: "aborted" }> {
  let outcome:
    | { readonly kind: "ok"; readonly state: V2WorkerAttemptState }
    | { readonly kind: "aborted" }
    | undefined;
  await environment.harness.commit(async (tx: Tx) => {
    const { run, history } = await loadRunHistory(tx, runId);
    if (
      history.fence.cancelled ||
      history.fence.fatal !== undefined ||
      history.status === "cancelled" ||
      history.status === "completed" ||
      history.status === "failed"
    ) {
      outcome = { kind: "aborted" };
      return;
    }
    const attempt = findWorkerAttempt(history, launchId);
    if (
      attempt === undefined ||
      attempt.handle !== null ||
      attempt.inspectionHold === true ||
      attemptHasPossibleWorker(attempt)
    ) {
      outcome = { kind: "aborted" };
      return;
    }
    await releaseAttemptCheckout(tx, attempt, environment.now());
    markWorkerAttemptUnissued(history, launchId, environment.now());
    const limits = limitsOfRun(run);
    if (limits !== null) {
      const capacityError = checkCapacity(history, limits, false);
      if (capacityError !== null) {
        outcome = { kind: "aborted" };
        return;
      }
    }
    outcome = { kind: "ok", state: cloneAttemptState(attempt) };
  }, environment.context);
  return outcome ?? { kind: "aborted" };
}

export async function commitWorkerAttemptLaunchImpossible(
  environment: WorkerAttemptEnvironment,
  runId: string,
  launchId: string,
): Promise<void> {
  await environment.harness.commit(async (tx: Tx) => {
    const { history } = await loadRunHistory(tx, runId);
    markWorkerAttemptLaunchImpossible(history, launchId, environment.now());
  }, environment.context);
}

export async function commitWorkerAttemptAdopted(
  environment: WorkerAttemptEnvironment,
  runId: string,
  launchId: string,
  handle: WorkerHandle,
): Promise<{ readonly kind: "stored"; readonly state: V2WorkerAttemptState } | { readonly kind: "skipped" }> {
  let outcome:
    | { readonly kind: "stored"; readonly state: V2WorkerAttemptState }
    | { readonly kind: "skipped" }
    | undefined;
  await environment.harness.commit(async (tx: Tx) => {
    const { run, history } = await loadRunHistory(tx, runId);
    const attempt = findWorkerAttempt(history, launchId);
    if (
      attempt === undefined ||
      attempt.cleanup === "done" ||
      attempt.phase === "abandoned"
    ) {
      outcome = { kind: "skipped" };
      return;
    }
    const handleWasMissing = attempt.handle === null;
    if (handleWasMissing) {
      attempt.handle = copyWorkerHandle(handle);
    }
    if (attempt.phase === "intended" || attempt.phase === "issued" || attempt.phase === "suspended") {
      attempt.phase = "adopted";
    }
    if (handleWasMissing) {
      attempt.cleanup = "none";
      attempt.cleanupReason = null;
    }
    const terminalFailure = history.status === "cancelled" || history.status === "failed";
    if (
      attempt.workerWriteMode !== "read-only" &&
      attempt.checkoutHeld &&
      (attempt.durableOutcome === undefined || attempt.durableOutcome === null) &&
      (terminalFailure || attempt.failure !== null || attempt.phase === "failed")
    ) {
      attempt.inspectionHold = true;
      attempt.retryEligible = false;
    }
    attempt.updatedAt = environment.now();
    const limits = limitsOfRun(run);
    if (limits !== null) {
      const capacityError = checkCapacity(history, limits, true);
      if (capacityError !== null) {
        outcome = { kind: "skipped" };
        return;
      }
    }
    await updateCheckoutLeaseTerminal(tx, attempt, handle);
    outcome = { kind: "stored", state: cloneAttemptState(attempt) };
  }, environment.context);
  return outcome ?? { kind: "skipped" };
}

export interface ReconcileWorkerCleanupInput {
  readonly environment: WorkerAttemptEnvironment;
  readonly runId: string;
  readonly adapterFor: (executor: string) => WorkerAttemptAdapter | undefined;
  readonly requestFor: (
    run: RunDocumentValue,
    history: V2HistoryDocumentValue,
    attempt: V2WorkerAttemptState,
  ) => WorkerAttemptIdentity | null;
  readonly includeActive: boolean;
  readonly onlyLaunchIds?: readonly string[];
  readonly withLaunchFence: <T>(runId: string, fn: () => Promise<T>) => Promise<T>;
  readonly isLaunchInFlight?: (launchId: string) => boolean;
}

export interface ReconcileWorkerCleanupResult {
  readonly cleaned: number;
  readonly unresolved: number;
  readonly skipped: number;
}

/**
 * Reconcile worker attempts whose cleanup is pending, or every crossed attempt of a terminal run.
 * Cleanup is destructive and is only called after durable settlement; every outcome (including
 * an explicit unresolved worker) is persisted in the history document.
 */
export async function reconcileWorkerCleanup(
  input: ReconcileWorkerCleanupInput,
): Promise<ReconcileWorkerCleanupResult> {
  const { environment, runId } = input;
  const result = { cleaned: 0, unresolved: 0, skipped: 0 };
  const markUnresolved = async (launchId: string, reason: string): Promise<void> => {
    const cleanReason = boundedReason(reason, "worker cleanup is unresolved");
    await environment.harness.commit(async (tx: Tx) => {
      const { history } = await loadRunHistory(tx, runId);
      const state = findWorkerAttempt(history, launchId);
      if (state === undefined) return;
      state.cleanup = "unresolved";
      state.cleanupReason = cleanReason;
      if (state.stopVerified !== true) state.stopVerified = false;
      state.updatedAt = environment.now();
      recordUnresolvedWorker(history, state, cleanReason, environment.now());
    }, environment.context);
  };
  let snapshot:
    | {
        readonly run: RunDocumentValue;
        readonly history: V2HistoryDocumentValue;
      }
    | undefined;
  await environment.harness.commit(async (tx: Tx) => {
    const loaded = await loadRunHistory(tx, runId);
    snapshot = {
      run: JSON.parse(JSON.stringify(loaded.run)) as RunDocumentValue,
      history: JSON.parse(JSON.stringify(loaded.history)) as V2HistoryDocumentValue,
    };
  }, environment.context);
  if (snapshot === undefined) return result;
  const terminalRun =
    snapshot.history.status === "cancelled" ||
    snapshot.history.status === "completed" ||
    snapshot.history.status === "failed";
  const attempts = snapshot.history.workerAttempts.filter((attempt) => {
    if (input.onlyLaunchIds !== undefined && !input.onlyLaunchIds.includes(attempt.launchId)) return false;
    if (attempt.cleanup === "done" || attempt.phase === "abandoned") return false;
    if (terminalRun) return attempt.crossed || attempt.handle !== null;
    return attempt.cleanup === "pending" || attempt.phase === "failed" || attempt.phase === "settled";
  });
  for (const attempt of attempts) {
    if (attempt.handle === null && !attemptHasPossibleWorker(attempt)) {
      // The launch call was proven impossible (never issued or confirmed pre-creation refusal),
      // so no remote worker can exist and no adoption scan is needed.
      const handled = await input.withLaunchFence(runId, async () => {
        await environment.harness.commit(async (tx: Tx) => {
          const { run, history } = await loadRunHistory(tx, runId);
          const state = findWorkerAttempt(history, attempt.launchId);
          if (state === undefined || state.cleanup === "done") return;
          state.cleanup = "done";
          state.cleanupReason = null;
          state.updatedAt = environment.now();
          clearUnresolvedWorker(history, attempt.launchId);
          await releaseConfirmedAttemptResources(tx, history, attempt.launchId, state.updatedAt);
          const limits = limitsOfRun(run);
          if (limits !== null) {
            const capacityError = checkCapacity(history, limits, true);
            if (capacityError !== null) return;
          }
        }, environment.context);
        return "cleaned" as const;
      });
      if (handled === "cleaned") result.cleaned += 1;
      else result.skipped += 1;
      continue;
    }
    const adapter = input.adapterFor(attempt.executor);
    if (adapter === undefined) {
      result.skipped += 1;
      continue;
    }
    const routeIssue = routeRejection(adapter, attempt.routingDigest);
    if (routeIssue !== null) {
      const routeHandled = await input.withLaunchFence(runId, async () => {
        await markUnresolved(attempt.launchId, routeIssue);
        return "unresolved" as const;
      });
      if (routeHandled === "unresolved") result.unresolved += 1;
      else result.skipped += 1;
      continue;
    }
    const request = input.requestFor(snapshot.run, snapshot.history, attempt);
    if (request === null) {
      result.skipped += 1;
      continue;
    }
    const handled = await input.withLaunchFence(runId, async () => {
      let handle = attempt.handle;
      if (handle === null) {
        let adoption: WorkerAdoptionResult;
        try {
          adoption = await adapter.adopt(request);
        } catch {
          adoption = { status: "uncertain", reason: "adoption scan did not complete safely" };
        }
        if (adoption.status === "found") {
          handle = adoption.handle;
          const stored = await commitWorkerAttemptAdopted(environment, runId, attempt.launchId, handle);
          if (stored.kind === "skipped") {
            return "skipped" as const;
          }
        } else if (adoption.status === "absent") {
          const reason =
            input.isLaunchInFlight?.(attempt.launchId) === true
              ? "launch call is still in flight at cleanup scan"
              : "label scan found no matching terminal; absence does not prove the worker stopped";
          await environment.harness.commit(async (tx: Tx) => {
            const { history } = await loadRunHistory(tx, runId);
            const state = findWorkerAttempt(history, attempt.launchId);
            if (state === undefined) return;
            state.cleanup = "unresolved";
            state.cleanupReason = reason;
            if (state.stopVerified !== true) state.stopVerified = false;
            state.updatedAt = environment.now();
            recordUnresolvedWorker(history, state, reason, environment.now());
          }, environment.context);
          return "unresolved" as const;
        } else {
          const reason = adoption.reason;
          await environment.harness.commit(async (tx: Tx) => {
            const { history } = await loadRunHistory(tx, runId);
            const state = findWorkerAttempt(history, attempt.launchId);
            if (state === undefined) return;
            state.cleanup = "unresolved";
            state.cleanupReason = boundedReason(reason, "launch_uncertain");
            if (state.stopVerified !== true) state.stopVerified = false;
            state.updatedAt = environment.now();
            recordUnresolvedWorker(history, state, reason, environment.now());
          }, environment.context);
          return "unresolved" as const;
        }
      }
      if (handle === null) return "skipped" as const;
      const cleanupContext = {
        stopVerified: attempt.stopVerified === true,
        recordStopVerified: async (): Promise<void> => {
          await environment.harness.commit(async (tx: Tx) => {
            const { run, history } = await loadRunHistory(tx, runId);
            const state = findWorkerAttempt(history, attempt.launchId);
            if (state === undefined || state.handle?.address !== handle.address) {
              throw new ArgosV2Error(
                "invalid_run_state",
                "worker attempt evidence is missing while recording verified stop",
              );
            }
            state.stopVerified = true;
            state.updatedAt = environment.now();
            const limits = limitsOfRun(run);
            if (limits !== null && checkCapacity(history, limits, true) !== null) {
              throw new ArgosV2Error("invalid_run_state", "verified stop exceeds replay capacity");
            }
          }, environment.context);
        },
      };
      let cleanup: WorkerCleanupResult;
      try {
        cleanup = await adapter.cleanup(request, handle, cleanupContext);
      } catch {
        cleanup = { status: "unresolved", reason: "worker cleanup threw before confirming removal" };
      }
      const cleanupOutcome: { status: "cleaned" | "unresolved" } = { status: "unresolved" };
      await environment.harness.commit(async (tx: Tx) => {
        const { run, history } = await loadRunHistory(tx, runId);
        const state = findWorkerAttempt(history, attempt.launchId);
        if (state === undefined) return;
        state.updatedAt = environment.now();
        if (cleanup.status === "cleaned") {
          state.cleanup = "done";
          state.cleanupReason = null;
          state.stopVerified = true;
          state.phase = state.phase === "adopted" ? "abandoned" : state.phase;
          clearUnresolvedWorker(history, attempt.launchId);
          await releaseConfirmedAttemptResources(tx, history, attempt.launchId, state.updatedAt);
          cleanupOutcome.status = "cleaned";
        } else if (cleanup.status === "absent" && state.stopVerified === true) {
          // Only an earlier positive stop proof lets an absent adapter record finish cleanup.
          state.cleanup = "done";
          state.cleanupReason = null;
          state.phase = state.phase === "adopted" ? "abandoned" : state.phase;
          clearUnresolvedWorker(history, attempt.launchId);
          await releaseConfirmedAttemptResources(tx, history, attempt.launchId, state.updatedAt);
          cleanupOutcome.status = "cleaned";
        } else if (cleanup.status === "absent") {
          const reason = "adapter reported absence without positive stop evidence";
          state.cleanup = "unresolved";
          state.cleanupReason = reason;
          recordUnresolvedWorker(history, state, reason, environment.now());
          cleanupOutcome.status = "unresolved";
        } else {
          const reason = boundedReason(cleanup.reason, "worker cleanup is unresolved");
          state.cleanup = "unresolved";
          state.cleanupReason = reason;
          if (state.stopVerified !== true) state.stopVerified = false;
          recordUnresolvedWorker(history, state, reason, environment.now());
          cleanupOutcome.status = "unresolved";
        }
        const limits = limitsOfRun(run);
        if (limits !== null && checkCapacity(history, limits, true) !== null) return;
      }, environment.context);
      return cleanupOutcome.status;
    });
    if (handled === "cleaned") result.cleaned += 1;
    else if (handled === "unresolved") result.unresolved += 1;
    else result.skipped += 1;
  }
  return result;
}

type BoundedOutcome<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" };

async function awaitBounded<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  deadlineAt: number,
  environment: WorkerAttemptEnvironment,
): Promise<BoundedOutcome<T>> {
  if (signal?.aborted === true) return { kind: "aborted" };
  const remaining = deadlineAt - environment.now();
  const controller = new AbortController();
  const onOuterAbort = (): void => controller.abort();
  signal?.addEventListener("abort", onOuterAbort, { once: true });
  return await new Promise<BoundedOutcome<T>>((resolve) => {
    let settled = false;
    const finish = (outcome: BoundedOutcome<T>): void => {
      if (settled) return;
      settled = true;
      controller.abort();
      signal?.removeEventListener("abort", onOuterAbort);
      resolve(outcome);
    };
    promise.then(
      (value) => finish({ kind: "value", value }),
      (error: unknown) => finish({ kind: "error", error }),
    );
    if (remaining <= 0) {
      // An already-settled promise may still win at the deadline boundary without extending it;
      // pending work is timed out immediately.
      void Promise.resolve().then(() => finish({ kind: "timeout" }));
      return;
    }
    environment.sleep(Math.max(1, remaining), controller.signal).then(
      () => finish({ kind: "timeout" }),
      () => finish({ kind: "aborted" }),
    );
  });
}

function suspensionOf(reason: string, code: string): WorkerAttemptDriverResult {
  const clean = boundedReason(reason, code);
  return {
    kind: "suspend",
    suspension: { reason: clean.startsWith(`${code}:`) ? clean : `${code}: ${clean}`.slice(0, 500), code },
  };
}

function resultFailureOf(
  fail: Failure,
  confirmed: boolean,
  retryable: boolean,
  outcomeValid: boolean,
): WorkerAttemptDriverResult {
  if (fail.code === "version_incompatible" || fail.code === "policy_denied") {
    return suspensionOf(fail.message, fail.code);
  }
  if (confirmed && isRecoverableOperationFailure(fail.code)) {
    return {
      kind: "result",
      result: { status: "failed", failure: fail, confirmed: true, retryable: retryable === true },
      outcomeValid,
    };
  }
  return { kind: "fatal", failure: fail };
}

function attemptTimeoutResult(message: string, confirmed: boolean): WorkerAttemptDriverResult {
  return {
    kind: "result",
    result: {
      status: "failed",
      failure: failure("attempt_timeout", message),
      confirmed,
      retryable: false,
    },
    outcomeValid: false,
  };
}

/**
 * Drive one frozen attempt to a typed result/failure, an explicit suspension or a fatal refusal.
 * No destructive cleanup occurs here: settlement/cleanup reconciliation happens after the durable
 * operation result commit.
 */
export async function driveWorkerAttempt(
  input: WorkerAttemptDriverInput,
): Promise<WorkerAttemptDriverResult> {
  const { environment, adapter, signal } = input;
  const runId = input.request.runId;
  let request = input.request;
  const pollMs = input.pollMs ?? WORKER_POLL_MS_DEFAULT;

  try {
    assertWorkerAdapterCapabilities(adapter, request, {
      ...(input.allowedExecutors === undefined ? {} : { allowedExecutors: input.allowedExecutors }),
    });
  } catch (error) {
    if (error instanceof ArgosV2Error) {
      return { kind: "fatal", failure: failure(error.code, error.message) };
    }
    return { kind: "fatal", failure: failure("invalid_run_state", "worker adapter capability check failed") };
  }

  const intent = await commitWorkerAttemptIntent(environment, runId, request);
  if (intent.kind === "aborted") return { kind: "aborted" };
  if (intent.kind === "fatal") return { kind: "fatal", failure: intent.failure };
  let state = intent.state;
  if (state.phase === "settled" || state.phase === "failed" || state.phase === "abandoned") {
    return { kind: "fatal", failure: failure("invalid_run_state", "worker attempt already reached a terminal state") };
  }
  const attemptLimitMs = state.attemptMs ?? request.limits.attemptMs;
  if (state.attemptMs !== undefined && request.limits.attemptMs !== state.attemptMs) {
    request = {
      ...request,
      limits: Object.freeze({ ...request.limits, attemptMs: state.attemptMs }),
    };
  }
  const attemptDeadlineAt = Math.min(
    request.deadlineAt,
    state.startedAt + attemptLimitMs,
  );

  async function safeAdopt(): Promise<WorkerAdoptionResult> {
    try {
      return await adapter.adopt(request);
    } catch {
      return { status: "uncertain", reason: "adoption scan did not complete safely" };
    }
  }

  let handle: WorkerHandle | null = state.handle;

  if (handle === null && (state.crossed || state.phase === "issued")) {
    const routeIssue = routeRejection(adapter, state.routingDigest);
    if (routeIssue !== null) return suspensionOf(routeIssue, "launch_uncertain");
    const adoption = await safeAdopt();
    if (adoption.status === "found") {
      handle = adoption.handle;
      const stored = await commitWorkerAttemptAdopted(environment, runId, request.launchId, handle);
      if (stored.kind === "skipped") {
        return { kind: "aborted" };
      }
      state = stored.state;
    } else if (adoption.status === "absent") {
      if (signal?.aborted === true) return { kind: "aborted" };
      return suspensionOf(
        "label scan found no matching terminal; absence does not prove the worker stopped",
        "launch_uncertain",
      );
    } else {
      return suspensionOf(adoption.reason, "launch_uncertain");
    }
  }

  let launchInvocations = 0;
  while (handle === null) {
    if (signal?.aborted === true) return { kind: "aborted" };
    const runStatus = await input.checkRunStatus();
    if (runStatus !== "active") return { kind: "aborted" };
    const now = environment.now();
    if (now >= request.deadlineAt) {
      return { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
    }
    if (now >= attemptDeadlineAt) {
      return attemptTimeoutResult("worker attempt deadline elapsed before launch", true);
    }
    if (launchInvocations >= WORKER_MAX_LAUNCH_INVOCATIONS) {
      return {
        kind: "result",
        result: {
          status: "failed",
          failure: failure("operation_failed", "worker launch reply was lost and absence was proved repeatedly"),
        },
        outcomeValid: false,
      };
    }
    if (adapter.prepare !== undefined) {
      let preparePromise: Promise<Awaited<ReturnType<NonNullable<WorkerAttemptAdapter["prepare"]>>>>;
      try {
        preparePromise = adapter.prepare(request);
      } catch (error) {
        preparePromise = Promise.reject(error);
      }
      const prepared = await awaitBounded(
        preparePromise,
        signal,
        Math.min(request.deadlineAt, attemptDeadlineAt),
        environment,
      );
      if (prepared.kind === "aborted") return { kind: "aborted" };
      if (prepared.kind === "timeout") {
        if (environment.now() >= request.deadlineAt) {
          return { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
        }
        return attemptTimeoutResult("worker preparation did not finish before the attempt deadline", true);
      }
      if (prepared.kind === "error") {
        return suspensionOf("worker preparation did not complete safely", "launch_uncertain");
      }
      if (prepared.value.status === "failed") {
        return resultFailureOf(
          prepared.value.failure,
          prepared.value.confirmed,
          prepared.value.retryable,
          false,
        );
      }
      if (prepared.value.status === "uncertain") {
        return suspensionOf(prepared.value.reason, "launch_uncertain");
      }
      if (prepared.value.status !== "ready") {
        return suspensionOf("worker preparation returned an invalid outcome", "launch_uncertain");
      }
      if (isSignalAborted(signal)) return { kind: "aborted" };
      if (environment.now() >= request.deadlineAt) {
        return { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
      }
      if (environment.now() >= attemptDeadlineAt) {
        return attemptTimeoutResult("worker attempt deadline elapsed during preparation", true);
      }
      const afterPrepare = await input.checkRunStatus();
      if (afterPrepare !== "active") return { kind: "aborted" };
    }

    interface FenceOutcome {
      readonly kind: "launched";
      readonly launch: Promise<WorkerLaunchResult>;
    }
    type FenceResult =
      | FenceOutcome
      | WorkerLaunchRecheck
      | { readonly kind: "blocked" }
      | { readonly kind: "aborted" }
      | { readonly kind: "attempt_timeout"; readonly message: string };

    const fenceOutcome: FenceResult = await input.withLaunchFence(runId, async (): Promise<FenceResult> => {
      const rechecked = await input.recheck();
      if (rechecked.kind !== "ok") return rechecked;
      request = rechecked.request;
      let effectiveLimits: V2PolicyLimits;
      try {
        assertWorkerAdapterCapabilities(adapter, request, {
          ...(input.allowedExecutors === undefined
            ? {}
            : { allowedExecutors: input.allowedExecutors }),
        });
        effectiveLimits = request.limits;
      } catch (error) {
        if (error instanceof ArgosV2Error) {
          return { kind: "fatal", failure: failure(error.code, error.message) };
        }
        return {
          kind: "fatal",
          failure: failure("invalid_run_state", "worker adapter capability check failed"),
        };
      }
      const routingDigest = adapterRoutingDigest(adapter);
      if (routingDigest === null) {
        return {
          kind: "suspend",
          suspension: {
            reason: "launch_uncertain: worker routing identity is unavailable; launch was not issued",
            code: "launch_uncertain",
          },
        };
      }
      const exclusiveCheckout =
        request.exclusiveCheckout === true ||
        request.workerWriteMode !== "read-only";
      const crossed = await commitWorkerAttemptCrossed(
        environment,
        runId,
        request,
        effectiveLimits,
        exclusiveCheckout,
        routingDigest,
      );
      if (crossed.kind !== "authorized") {
        if (crossed.kind === "blocked") return { kind: "blocked" };
        if (crossed.kind === "attempt_timeout") {
          return { kind: "attempt_timeout", message: "worker attempt deadline elapsed before launch crossing" };
        }
        return crossed.kind === "aborted"
          ? { kind: "aborted" }
          : { kind: "fatal", failure: crossed.failure };
      }
      state = crossed.state;
      const launchNow = environment.now();
      if (launchNow >= request.deadlineAt) {
        await commitWorkerAttemptLaunchImpossible(environment, runId, request.launchId);
        return { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
      }
      const launchAttemptLimitMs = state.attemptMs ?? request.limits.attemptMs;
      if (launchNow >= state.startedAt + launchAttemptLimitMs) {
        await commitWorkerAttemptLaunchImpossible(environment, runId, request.launchId);
        return { kind: "attempt_timeout", message: "worker attempt deadline elapsed before launch" };
      }
      launchInvocations += 1;
      let launch: Promise<WorkerLaunchResult>;
      try {
        launch = adapter.launch(request);
      } catch (error) {
        if (error instanceof ArgosV2Error && isV2ErrorCode(error.code)) {
          launch = Promise.resolve({
            status: "failed",
            failure: failure(error.code, error.message),
            confirmed: true,
            retryable: false,
          });
        } else {
          launch = Promise.resolve({
            status: "uncertain",
            reason: "worker launch threw before a reply",
          });
        }
      }
      input.trackInflightLaunch?.(request.launchId, launch);
      return { kind: "launched", launch };
    });
    if (fenceOutcome.kind === "aborted") return { kind: "aborted" };
    if (fenceOutcome.kind === "attempt_timeout") {
      return attemptTimeoutResult(fenceOutcome.message, true);
    }
    if (fenceOutcome.kind === "blocked") {
      const waitMs = Math.max(1, Math.min(pollMs, Math.max(1, request.deadlineAt - environment.now())));
      try {
        await environment.sleep(waitMs, signal);
      } catch {
        if (signal?.aborted) return { kind: "aborted" };
      }
      continue;
    }
    if (fenceOutcome.kind === "suspend") return { kind: "suspend", suspension: fenceOutcome.suspension };
    if (fenceOutcome.kind === "fatal") return { kind: "fatal", failure: fenceOutcome.failure };
    if (fenceOutcome.kind === "ok") {
      return { kind: "fatal", failure: failure("internal_error", "worker launch fence returned an invalid outcome") };
    }
    const launchDeadlineAt = Math.min(request.deadlineAt, attemptDeadlineAt);
    const launched = await awaitBounded(
      fenceOutcome.launch,
      signal,
      launchDeadlineAt,
      environment,
    );
    if (launched.kind === "aborted") return { kind: "aborted" };
    if (launched.kind === "timeout") {
      if (environment.now() >= request.deadlineAt) {
        return { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
      }
      return suspensionOf(
        "launch reply did not arrive before the attempt deadline; absence is not proved",
        "launch_uncertain",
      );
    }
    let launchResult: WorkerLaunchResult;
    if (launched.kind === "error") {
      launchResult = { status: "uncertain", reason: "worker launch threw without a reply" };
    } else if (launched.value.status === "launched") {
      launchResult = launched.value;
    } else if (launched.value.status === "failed") {
      launchResult = launched.value;
    } else if (launched.value.status === "uncertain") {
      launchResult = launched.value;
    } else {
      launchResult = { status: "uncertain", reason: "worker launch returned an invalid outcome" };
    }
    if (launchResult.status === "launched") {
      const stored = await commitWorkerAttemptAdopted(environment, runId, request.launchId, launchResult.handle);
      if (stored.kind === "skipped") {
        const status = await input.checkRunStatus();
        if (status !== "active") return { kind: "aborted" };
        return { kind: "fatal", failure: failure("invalid_run_state", "adopted worker handle could not be stored") };
      }
      state = stored.state;
      handle = launchResult.handle;
      break;
    }
    if (launchResult.status === "failed") {
      if (launchResult.confirmed) {
        await commitWorkerAttemptLaunchImpossible(environment, runId, request.launchId);
        return resultFailureOf(
          launchResult.failure,
          launchResult.confirmed,
          launchResult.retryable,
          false,
        );
      }
      // Unconfirmed launch failure: treat exactly like a lost reply.
      const routeIssue = routeRejection(adapter, state.routingDigest);
      if (routeIssue !== null) return suspensionOf(routeIssue, "launch_uncertain");
      const adoption = await safeAdopt();
      if (adoption.status === "found") {
        const stored = await commitWorkerAttemptAdopted(environment, runId, request.launchId, adoption.handle);
        if (stored.kind === "skipped") return { kind: "aborted" };
        state = stored.state;
        handle = adoption.handle;
        break;
      }
      if (adoption.status === "absent") {
        return suspensionOf(
          "label scan found no matching terminal; absence does not prove the worker stopped",
          "launch_uncertain",
        );
      }
      return suspensionOf(adoption.reason, "launch_uncertain");
    }
    // Uncertain launch reply: require a unique verified match; an empty scan is not absence proof.
    const routeIssue = routeRejection(adapter, state.routingDigest);
    if (routeIssue !== null) return suspensionOf(routeIssue, "launch_uncertain");
    const adoption = await safeAdopt();
    if (adoption.status === "found") {
      const stored = await commitWorkerAttemptAdopted(environment, runId, request.launchId, adoption.handle);
      if (stored.kind === "skipped") return { kind: "aborted" };
      state = stored.state;
      handle = adoption.handle;
      break;
    }
    if (adoption.status === "absent") {
      return suspensionOf(
        "label scan found no matching terminal; absence does not prove the worker stopped",
        "launch_uncertain",
      );
    }
    return suspensionOf(adoption.reason, "launch_uncertain");
  }

  if (handle === null) {
    return { kind: "fatal", failure: failure("invalid_run_state", "worker handle is missing after launch") };
  }

  // Poll protocol/exit status before any result read. A status observation at or after the
  // deadline still occurs so an adapter that recorded completion before the deadline can settle;
  // the recorded completion time decides whether the attempt actually timed out.
  for (;;) {
    if (signal?.aborted === true) return { kind: "aborted" };
    const routeIssue = routeRejection(adapter, state.routingDigest);
    if (routeIssue !== null) return suspensionOf(routeIssue, "launch_uncertain");
    const runStatus = await input.checkRunStatus();
    if (runStatus !== "active") return { kind: "aborted" };
    const statusDeadlineAt = Math.min(request.deadlineAt, attemptDeadlineAt);
    const statusCall = await awaitBounded(
      adapter.status(request, handle),
      signal,
      statusDeadlineAt,
      environment,
    );
    if (statusCall.kind === "aborted") return { kind: "aborted" };
    if (statusCall.kind === "timeout") {
      if (environment.now() >= request.deadlineAt) {
        return { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
      }
      return attemptTimeoutResult(
        "worker status did not confirm the worker stopped before the attempt deadline",
        false,
      );
    }
    if (statusCall.kind === "error") {
      const error = statusCall.error;
      if (error instanceof ArgosV2Error && isV2ErrorCode(error.code) && !isRecoverableOperationFailure(error.code)) {
        return { kind: "fatal", failure: failure(error.code, "worker status check failed") };
      }
      return suspensionOf("worker status did not complete safely", "launch_uncertain");
    }
    const status = statusCall.value;
    if (status.status === "running") {
      const now = environment.now();
      if (now >= request.deadlineAt) {
        return { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
      }
      if (now >= attemptDeadlineAt) {
        return attemptTimeoutResult("worker attempt deadline elapsed without confirming the worker stopped", false);
      }
      const waitMs = Math.max(
        1,
        Math.min(
          pollMs,
          Math.max(1, attemptDeadlineAt - now),
          Math.max(1, request.deadlineAt - now),
        ),
      );
      try {
        await environment.sleep(waitMs, signal);
      } catch {
        if (signal?.aborted) return { kind: "aborted" };
      }
      continue;
    }
    if (status.status === "uncertain") {
      return suspensionOf(status.reason, "launch_uncertain");
    }
    if (status.status !== "terminal") {
      return suspensionOf("worker status returned an unknown state", "launch_uncertain");
    }
    const completedAt =
      typeof status.completedAt === "number" && Number.isFinite(status.completedAt)
        ? status.completedAt
        : environment.now();
    if (completedAt >= request.deadlineAt) {
      return { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
    }
    if (completedAt >= attemptDeadlineAt) {
      return attemptTimeoutResult(
        "worker attempt deadline elapsed before the worker stopped",
        false,
      );
    }
    if (!status.ok) {
      const detail =
        status.signal !== null
          ? `worker was signalled (${String(status.signal)})`
          : status.exitCode !== null
            ? `worker exited with code ${String(status.exitCode)}`
            : "worker protocol did not report a clean exit";
      return {
        kind: "result",
        result: {
          status: "failed",
          failure: failure("operation_failed", detail),
          confirmed: true,
          retryable: true,
        },
        outcomeValid: false,
      };
    }
    const resultRouteIssue = routeRejection(adapter, state.routingDigest);
    if (resultRouteIssue !== null) return suspensionOf(resultRouteIssue, "launch_uncertain");
    const resultDeadlineAt = Math.min(request.deadlineAt, attemptDeadlineAt);
    const outcomeCall = await awaitBounded(
      adapter.result(request, handle),
      signal,
      resultDeadlineAt,
      environment,
    );
    if (outcomeCall.kind === "aborted") return { kind: "aborted" };
    if (outcomeCall.kind === "timeout") {
      if (environment.now() >= request.deadlineAt) {
        return { kind: "fatal", failure: failure("run_deadline_exceeded", "the run deadline elapsed") };
      }
      return suspensionOf(
        "worker result read did not finish before the attempt deadline; side effects remain uncertain",
        "launch_uncertain",
      );
    }
    if (outcomeCall.kind === "error") {
      return suspensionOf(
        "worker result read did not complete safely; side effects remain uncertain",
        "launch_uncertain",
      );
    }
    const outcome: WorkerAttemptOutcome = outcomeCall.value;
    if (outcome.status === "settled") {
      return {
        kind: "result",
        result: {
          status: "settled",
          value: outcome.value,
          ...(outcome.sessionResumeId === undefined ? {} : { sessionResumeId: outcome.sessionResumeId }),
        },
        outcomeValid: true,
      };
    }
    if (outcome.status !== "failed") {
      return suspensionOf("worker result returned an invalid outcome", "launch_uncertain");
    }
    if (!outcome.confirmed) {
      return suspensionOf(
        "worker result failed without confirmation; side effects remain uncertain",
        "launch_uncertain",
      );
    }
    const outcomeValid =
      outcome.failure.code !== "invalid_output" && outcome.failure.code !== "attempt_timeout";
    return resultFailureOf(outcome.failure, outcome.confirmed, outcome.retryable, outcomeValid);
  }
}

export { deriveWorkerName, deriveWorkerLabels };
