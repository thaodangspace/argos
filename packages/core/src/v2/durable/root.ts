/**
 * Argos v2 Phase 9 workflow task definitions and isolated replay evaluator.
 *
 * One `argos.v2.root` task per run owns the authoritative history document, drives one isolated
 * evaluation per frontier, commits dispatch intent + child task + projection + cursor atomically,
 * waits on its operation children through pi-durable and commits settlement before replaying.
 * `argos.v2.operation` children execute exactly one frozen attempt through the adapter port and
 * deliver a typed result envelope. A durable wait discards the evaluator; explicit suspension
 * parks the root task on a signal that only an authorized resume can deliver.
 */

import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineSignal,
  defineTask,
  type NextTaskState,
  type SignalToken,
  type TaskId,
  type TaskOutcome,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";

import type {
  ArtifactEnvelope,
  ArtifactVersions,
  CommandEnvelope,
  Failure,
  OperationKind,
  ResultEnvelope,
  SchemaDescriptor,
} from "../contracts.js";
import {
  BRANCH_PATH_LIMIT,
  EXEC_RESULT_SCHEMA,
  OPERATION_KEY_LIMIT,
  V2_CONTRACT_VERSION,
  V2_LIMITS,
  V2_PROTOCOL_MAJOR,
  agentWriteModeOfArgs,
  isAgentWriteMode,
  isBoundedSessionResumeId,
  normalizeAgentCommandArgs,
  normalizeExecCommandArgs,
  operationKey,
  parseGateResultValue,
  schemaDigest,
  validateCommandEnvelope,
  validateEventSequence,
  validateExecResultValue,
  validateResultEnvelope,
  validateSchemaDescriptor,
} from "../contracts.js";
import { ArgosV2Error, isArgosV2Error, isV2ErrorCode, type V2ErrorCode } from "../errors.js";
import { isRecoverableOperationFailure } from "../adapters/port.js";
import type { WorkerAttemptIdentity } from "../adapters/port.js";
import { deriveWorkerLabels, deriveWorkerName } from "../adapters/registry.js";
import {
  canonicalJsonByteLength,
  canonicalJsonDigest,
  JSON_MAX_DEPTH,
  sha256HexText,
  validateJsonValue,
} from "../json.js";
import { validatePolicyLimits, type V2PolicyLimits } from "../limits.js";
import {
  requireFrozenCommandGrant,
  samePolicyCommand,
  type PolicyCommandValue,
  type PolicySnapshotValue,
  type WorkerWriteMode,
} from "../policy.js";
import {
  decodeHelperResponseFrame,
  encodeHelperRequestFrame,
  validateReplayOutcome,
  type HelperReplayRequest,
  type ReplayCommandDraft,
  type ReplayOutcome,
} from "../evaluator/bridge.js";
import { resolvePinnedAssets } from "../evaluator/compiler.js";
import { freezeOrderedParallelInputs } from "../evaluator/captures.js";
import { runIsolatedHelper } from "../platform/supervised.js";
import {
  hydrateArtifactDocument,
  artifactDigestOf,
} from "./artifacts.js";
import {
  checkHomeWorkerCapacity,
  checkReplayCapacity,
  releaseActiveWorker,
  reserveParallelContainer,
  reserveRetryAttempt,
  reserveWaitOperation,
} from "./budgets.js";
import {
  admitCheckoutRequest,
  enqueueCheckoutRequest,
  homeCapacityActiveWorkers,
  parallelContainerEntry,
  releaseSettledEntryResources,
  releaseTerminalActiveWorkers,
  releaseUnissuedEntryResources,
  removeCheckoutQueueForRun,
  removeCheckoutQueueRequest,
} from "./parallel.js";
import {
  attemptHasPossibleWorker,
  attemptStopVerified,
  findWorkerAttempt,
  markWorkerAttemptOutcome,
  recordUnresolvedWorker,
  recordWorkerAttemptIntent,
} from "./attempts.js";
import {
  requireCheckoutIdentity,
  copyCheckoutIdentity,
  sameCheckoutIdentity,
  type CheckoutIdentitySnapshot,
} from "./checkout.js";
import {
  EventsDocumentFamily,
  GateDocumentFamily,
  HistoryDocumentFamily,
  RunDocumentFamily,
  ArtifactDocumentFamily,
  V2_ROOT_TASK_NAME,
  emptyEventsDocSeed,
  emptyGateDocSeed,
  emptyHistoryDocSeed,
  emptyRunDocSeed,
  type EventsDocumentValue,
  type GateDocumentValue,
  type RunDocumentValue,
  type V2HistoryDocumentValue,
  type V2HistoryEntryValue,
} from "./documents.js";
import {
  checkBranchInHistory,
  checkSchemaValue,
  evaluatorHistory,
  historyDocumentBytes,
  historyEntryDigests,
  storedSchemaDescriptor,
  validateHistoryDocument,
  type EvaluatorHistoryEntry,
} from "./history.js";
import {
  appendRunEvent,
  appendStartedEvent,
  deriveActiveRunStatus,
  isTerminalStatus,
  markRunCompleted,
  markRunFailed,
  markRunSuspended,
  projectHistoryOntoRun,
} from "./transitions.js";
import {
  V2_GATE_DECISION_SIGNAL,
  gateDocumentKey,
  gateHistoryEntry,
  gateIdForOperation,
  pendingGateDocument,
  validateGateDocument,
  validateGateHistoryConsistency,
} from "./gates.js";
import {
  sleepEffectiveUntil,
  sleepHistoryEntry,
  sleepWakeAtFor,
} from "./sleep.js";
import {
  applyDeadlineState,
  deadlineElapsed,
  deadlineRemainingMs,
  effectiveDeadlineAt,
  plannedDeadlineState,
  reconcileDeadlinePause,
} from "./deadlines.js";

export const V2_OPERATION_TASK_NAME = "argos.v2.operation";
export const V2_OPERATION_TASK_VERSION = 1;
export const V2_ROOT_STATE_VERSION = 1;

/** Resume signal delivered only by an authorized explicit resume. */
const ResumeSignalSchema = { type: "object", additionalProperties: true } as const;
export const V2_ROOT_RESUME_SIGNAL = defineSignal({
  name: "argos.v2.root.resume",
  version: 1,
  schema: ResumeSignalSchema,
});
export const V2_OPERATION_RESUME_SIGNAL = defineSignal({
  name: "argos.v2.operation.resume",
  version: 1,
  schema: ResumeSignalSchema,
});
/** Internal wake sent when a gate-only pause starts so no deadline timer expires on the gate. */
const V2_OPERATION_PAUSE_SIGNAL = defineSignal({
  name: "argos.v2.operation.pause",
  version: 1,
  schema: ResumeSignalSchema,
});
/** Internal wake sent to pending wait children when the run becomes terminal or fatal. */
export const V2_OPERATION_STOP_SIGNAL = defineSignal({
  name: "argos.v2.operation.stop",
  version: 1,
  schema: ResumeSignalSchema,
});

export type V2RootCheckpoint =
  | { readonly version: 1; readonly phase: "evaluate"; readonly step: number }
  | { readonly version: 1; readonly phase: "settle"; readonly step: number }
  | {
      readonly version: 1;
      readonly phase: "retry";
      readonly step: number;
      readonly targets: readonly {
        readonly operationKey: string;
        readonly launchId: string;
        readonly attempt: number;
      }[];
    };

export interface V2RootTaskInput {
  readonly runId: string;
  readonly requestId: string;
  readonly artifactDigest: string;
  readonly requestDigest: string;
  readonly createdAt: number;
  readonly mode?: "workflow";
  readonly deadlineAt?: number;
}

export interface V2OperationTaskInput {
  readonly runId: string;
  readonly operationKey: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly kind: OperationKind;
  readonly attempt: number;
  readonly launchId: string;
  readonly gateId?: string | null;
  readonly wakeAt?: number | null;
}

export type V2OperationCheckpoint = { readonly version: 1; readonly phase: "run" };
export type V2RootTaskResult = JsonValue;
export type V2OperationTaskResult = JsonValue;

export interface V2EvaluateRequest {
  readonly invocationId: string;
  readonly runId: string;
  readonly compiled: string;
  readonly input: JsonValue;
  readonly history: readonly EvaluatorHistoryEntry[];
  readonly wallMs: number;
  /** Effective parallel limits frozen/tightened for this evaluation. */
  readonly maxFanout?: number;
  readonly maxConcurrentWorkersPerRun?: number;
  /** Whether the frozen artifact admits per-call agent options `cwd` (post-#52). */
  readonly agentOptionsCwd?: boolean;
  /** Whether the frozen artifact admits per-call agent options `timeoutMs` (post-#53). */
  readonly agentOptionsTimeoutMs?: boolean;
  /** Whether the frozen artifact admits `ctx.gate({withComment:true})` (post-#55). */
  readonly gateOptionsWithComment?: boolean;
  /** Whether the frozen artifact admits `ctx.session` / session sends (post-#56). */
  readonly agentSessions?: boolean;
  /** Cancellation signal; the isolated helper process group is killed when aborted. */
  readonly signal?: AbortSignal;
}

export type V2EvaluateResult =
  | {
      readonly ok: true;
      readonly invocationId: string;
      readonly runId: string;
      readonly runtimeVersion: string;
      readonly outcome: ReplayOutcome;
    }
  | { readonly ok: false; readonly failure: Failure };

export type V2WorkflowEvaluator = (request: V2EvaluateRequest) => Promise<V2EvaluateResult>;

export interface V2WorkflowHooks {
  beforeIntent?(info: {
    readonly runId: string;
    readonly operationKeys: readonly string[];
  }): void | Promise<void>;
  afterIntent?(info: {
    readonly runId: string;
    readonly operationKeys: readonly string[];
  }): void | Promise<void>;
  beforeSettlement?(info: {
    readonly runId: string;
    readonly operationKeys: readonly string[];
  }): void | Promise<void>;
  afterSettlement?(info: {
    readonly runId: string;
    readonly operationKeys: readonly string[];
  }): void | Promise<void>;
}

export interface V2DispatchAuthorizationEntry {
  readonly role: string;
  readonly executor: string;
  readonly target: string;
  readonly limits: V2PolicyLimits;
  /** Frozen resolved per-call mode for agent commands; empty for non-agent containers. */
  readonly workerWriteMode: string;
  /** Shared-access concurrency allowance for this command's role (defaults to the limit). */
  readonly maxConcurrentWorkers?: number;
  /** True when this worker must hold the canonical checkout exclusively home-wide. */
  readonly exclusiveCheckout?: boolean;
  /** True when the resolved executor adapter uses the fenced attempt contract. */
  readonly attemptCapable?: boolean;
  /** Frozen adapter routing digest when the adapter reports one. */
  readonly routingDigest?: string | null;
  /** Frozen resolved per-call project root for a worker operation. */
  readonly projectRoot?: string;
  readonly projectMatchedRoot?: string;
  /** Frozen per-call checkout identity snapshot for a worker operation. */
  readonly checkout?: CheckoutIdentitySnapshot;
}

export type V2DispatchCheckResult =
  | { readonly ok: true; readonly authorizations: readonly V2DispatchAuthorizationEntry[] }
  | { readonly ok: false; readonly suspend: { readonly reason: string; readonly code: string } }
  | { readonly ok: false; readonly fatal: Failure };

export interface V2OperationTaskParams {
  readonly input: V2OperationTaskInput;
  readonly run: RunDocumentValue;
  readonly history: V2HistoryDocumentValue;
  readonly entry: V2HistoryEntryValue;
  readonly limits: V2PolicyLimits;
  readonly signal?: AbortSignal;
}

export type V2OperationExecutionResult =
  | {
      readonly kind: "result";
      readonly envelope: ResultEnvelope;
      /** Explicit phase 10 retry eligibility; absent only for legacy deterministic ports. */
      readonly retryEligible?: boolean;
      /** Whether a stopped worker produced a durable valid outcome (not invalid output/timeout). */
      readonly outcomeValid?: boolean;
      /** Private worker-returned resume ID for a settled session send. */
      readonly sessionResumeId?: string;
    }
  | { readonly kind: "suspend"; readonly suspension: { readonly reason: string; readonly code: string } }
  | { readonly kind: "fatal"; readonly failure: Failure }
  | { readonly kind: "aborted" };

export interface V2RootTaskServices {
  readonly now: () => number;
  readonly engineVersions: ArtifactVersions;
  readonly evaluate: V2WorkflowEvaluator;
  readonly dispatchAuthorization: (
    run: RunDocumentValue,
    history: V2HistoryDocumentValue,
    commands: readonly CommandEnvelope[],
  ) => V2DispatchCheckResult | Promise<V2DispatchCheckResult>;
  readonly runOperation: (params: V2OperationTaskParams) => Promise<V2OperationExecutionResult>;
  readonly cleanupWorkerAttempts?: (
    runId: string,
    launchIds?: readonly string[],
  ) => Promise<void> | void;
  readonly hooks?: V2WorkflowHooks;
  readonly notifyWorkChanged?: () => void;
  /** Internal mapping from a canonical checkout key and root identity to its opaque public reference. */
  readonly checkoutRef?: (checkoutKey: string, checkoutRootId?: string) => string;
}

type RootRuntime = TaskRuntime<V2RootTaskInput, V2RootCheckpoint, V2RootTaskResult, object>;
type OperationRuntime = TaskRuntime<V2OperationTaskInput, V2OperationCheckpoint, V2OperationTaskResult, object>;

interface RootDocsSnapshot {
  readonly run: RunDocumentValue;
  readonly history: V2HistoryDocumentValue;
  readonly events: EventsDocumentValue;
}

function failure(code: V2ErrorCode, message: string): Failure {
  const clean = message.replaceAll("\0", " ").slice(0, 500);
  return { code, message: clean.length === 0 ? code : clean };
}

function maybeAppendCheckoutHeldEvent(
  historyDraft: V2HistoryDocumentValue,
  eventsDraft: EventsDocumentValue,
  attempt: import("./documents.js").V2WorkerAttemptState | undefined,
  wasHeld: boolean,
  at: number,
  limits: V2PolicyLimits,
  services: V2RootTaskServices,
): void {
  if (wasHeld || attempt === undefined || attempt.inspectionHold !== true) return;
  const key = attempt.checkout?.key;
  if (key === undefined || attempt.generation === undefined || attempt.generation < 1) return;
  if (!isAgentWriteMode(attempt.workerWriteMode)) return;
  if (services.checkoutRef === undefined) return;
  appendRunEvent(
    historyDraft,
    eventsDraft,
    {
      kind: "checkout_held",
      operationKey: attempt.operationKey,
      attemptId: attempt.launchId,
      mode: attempt.workerWriteMode,
      generation: attempt.generation,
      checkout: services.checkoutRef(key, attempt.checkout?.rootId),
      reason: "inspection_hold",
    },
    at,
    limits,
  );
}

function validatedFailure(value: unknown, fallbackMessage: string): Failure {
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    isV2ErrorCode((value as Record<string, unknown>)["code"])
  ) {
    const record = value as Record<string, unknown>;
    const message = record["message"];
    if (typeof message === "string" && message.length > 0 && message.length <= 500 && !message.includes("\0")) {
      return { code: record["code"] as V2ErrorCode, message };
    }
  }
  return failure("operation_failed", fallbackMessage);
}

/** Daemon-owned public diagnostic for an evaluator failure; never echoes helper text. */
function publicEvaluatorFailureMessage(code: V2ErrorCode): string {
  switch (code) {
    case "version_incompatible":
      return "the isolated evaluator is incompatible with the frozen artifact";
    case "evaluation_timeout":
    case "evaluation_cpu_limit":
    case "evaluation_wall_limit":
      return "the isolated evaluation exceeded its limit";
    case "non_sdk_import":
      return "the workflow used a module that is not allowed";
    case "malformed_module":
      return "the workflow could not be evaluated";
    case "workflow_error":
      return "workflow evaluation failed";
    case "nondeterministic_workflow":
      return "the evaluator replayed history that does not match the durable run";
    default:
      return "the isolated evaluator failed";
  }
}

function limitsForRun(run: RunDocumentValue): V2PolicyLimits {
  const snapshot = run.policy as PolicySnapshotValue;
  try {
    return validatePolicyLimits(snapshot.limits);
  } catch {
    throw new ArgosV2Error("invalid_run_state", "the stored policy snapshot limits are invalid");
  }
}

function validateRunDoc(run: unknown, runId: string): RunDocumentValue {
  if (typeof run !== "object" || run === null) {
    throw new ArgosV2Error("invalid_run_state", "stored run document is missing");
  }
  const record = run as Partial<RunDocumentValue>;
  if (record.runId !== runId || typeof record.rootTaskId !== "string" || record.rootTaskId.length === 0) {
    throw new ArgosV2Error("invalid_run_state", "stored run document does not match the run");
  }
  if (typeof record.status !== "string" || typeof record.cursor !== "number") {
    throw new ArgosV2Error("invalid_run_state", "stored run document shape is invalid");
  }
  if (
    record.continueFrom !== undefined &&
    (typeof record.continueFrom !== "string" ||
      record.continueFrom.length === 0 ||
      record.continueFrom.length > 128 ||
      record.continueFrom.includes("\0"))
  ) {
    throw new ArgosV2Error("invalid_run_state", "stored run continueFrom is invalid");
  }
  return record as RunDocumentValue;
}

function validateEventsDoc(events: unknown, runId: string): EventsDocumentValue {
  if (typeof events !== "object" || events === null) {
    throw new ArgosV2Error("invalid_run_state", "stored event document is missing");
  }
  const record = events as EventsDocumentValue;
  if (record.runId !== runId) {
    throw new ArgosV2Error("invalid_run_state", "stored event document has the wrong run id");
  }
  try {
    validateEventSequence(record.events as unknown[]);
  } catch {
    throw new ArgosV2Error("invalid_run_state", "stored event document is invalid");
  }
  return record;
}

function validateRootSnapshot(
  runRaw: Readonly<RunDocumentValue> | undefined,
  historyRaw: Readonly<V2HistoryDocumentValue> | undefined,
  eventsRaw: Readonly<EventsDocumentValue> | undefined,
  runId: string,
): RootDocsSnapshot {
  const run = validateRunDoc(runRaw, runId);
  const history = validateHistoryDocument(historyRaw, runId);
  const events = validateEventsDoc(eventsRaw, runId);
  if (run.status !== history.status) {
    throw new ArgosV2Error("invalid_run_state", "stored run and history statuses disagree");
  }
  return { run, history, events };
}

async function snapshotRootDocs(
  runtime: RootRuntime | OperationRuntime,
  runId: string,
  context: Context,
): Promise<RootDocsSnapshot> {
  const run = await runtime.snapshot(RunDocumentFamily, runId, context);
  const history = await runtime.snapshot(HistoryDocumentFamily, runId, context);
  const events = await runtime.snapshot(EventsDocumentFamily, runId, context);
  return validateRootSnapshot(run, history, events, runId);
}

async function loadDraftDocs(
  tx: Tx,
  runId: string,
): Promise<{
  readonly run: RunDocumentValue;
  readonly history: V2HistoryDocumentValue;
  readonly events: EventsDocumentValue;
}> {
  const run = (await tx.doc(RunDocumentFamily, runId, emptyRunDocSeed())) as unknown as RunDocumentValue;
  const history = (await tx.doc(
    HistoryDocumentFamily,
    runId,
    emptyHistoryDocSeed(runId),
  )) as unknown as V2HistoryDocumentValue;
  const events = (await tx.doc(
    EventsDocumentFamily,
    runId,
    emptyEventsDocSeed(runId),
  )) as unknown as EventsDocumentValue;
  return { run, history, events };
}

function validateDraftDocs(docs: RootDocsSnapshot, runId: string): void {
  validateRunDoc(docs.run, runId);
  validateHistoryDocument(JSON.parse(JSON.stringify(docs.history)) as unknown, runId);
  validateEventsDoc(JSON.parse(JSON.stringify(docs.events)) as unknown, runId);
}

function evaluationHistorySignature(history: V2HistoryDocumentValue): string {
  return JSON.stringify(evaluatorHistory(history.entries));
}

interface WaitFrontier {
  readonly pendingIds: TaskId<V2OperationTaskResult>[];
  readonly pendingTerminal: boolean;
  readonly settledWaitLiveIds: TaskId<V2OperationTaskResult>[];
  readonly settledWaitTerminal: boolean;
}

/**
 * Inspect child task states for the current history frontier. Must run before any table write in
 * the commit (pi-durable forbids table reads after a table write): pending entries always belong
 * to the wait frontier, while a pre-settled wait entry (a gate decision committed before its child
 * terminal) is waited on only while its child is still live so a terminal decision can wake the
 * root and be evaluated instead of the sibling gate starving it.
 */
async function inspectWaitFrontier(
  tx: Tx,
  history: V2HistoryDocumentValue,
): Promise<WaitFrontier> {
  const pendingIds: TaskId<V2OperationTaskResult>[] = [];
  const settledWaitLiveIds: TaskId<V2OperationTaskResult>[] = [];
  let pendingTerminal = false;
  let settledWaitTerminal = false;
  for (const entry of history.entries) {
    if (entry.childTaskId === null) continue;
    const numeric = Number(entry.childTaskId);
    if (!Number.isInteger(numeric) || numeric <= 0) continue;
    const childId = numeric as TaskId<V2OperationTaskResult>;
    if (entry.status === "pending") {
      pendingIds.push(childId);
      const record = await tx.task(childId);
      if (record === undefined || record.state.status === "terminal") pendingTerminal = true;
      continue;
    }
    if (
      entry.status === "settled" &&
      (entry.kind === "gate" || entry.kind === "sleep")
    ) {
      const record = await tx.task(childId);
      if (record === undefined || record.state.status === "terminal") {
        settledWaitTerminal = true;
      } else {
        settledWaitLiveIds.push(childId);
      }
    }
  }
  return { pendingIds, pendingTerminal, settledWaitLiveIds, settledWaitTerminal };
}

function unionWaitIds(
  ...groups: ReadonlyArray<readonly TaskId<V2OperationTaskResult>[]>
): TaskId<V2OperationTaskResult>[] {
  const seen = new Set<TaskId<V2OperationTaskResult>>();
  const ids: TaskId<V2OperationTaskResult>[] = [];
  for (const group of groups) {
    for (const id of group) {
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

async function signalPendingWaitChildren<T>(
  tx: Tx,
  history: V2HistoryDocumentValue,
  token: SignalToken<T>,
  includeSleep: boolean,
): Promise<void> {
  for (const entry of history.entries) {
    if (entry.status !== "pending" || entry.childTaskId === null) continue;
    if (entry.kind !== "gate" && (!includeSleep || entry.kind !== "sleep")) continue;
    const numeric = Number(entry.childTaskId);
    if (!Number.isInteger(numeric) || numeric <= 0) continue;
    await tx.signal(
      numeric as TaskId<V2OperationTaskResult>,
      token,
      history.runId,
      {} as T,
    );
  }
}

async function signalPendingGatePause(
  tx: Tx,
  history: V2HistoryDocumentValue,
): Promise<void> {
  await signalPendingWaitChildren(tx, history, V2_OPERATION_PAUSE_SIGNAL, false);
}

/** Wake pending gate/sleep children so they see a terminal run or fatal fence and finish. */
export async function signalPendingWaitStop(
  tx: Tx,
  history: V2HistoryDocumentValue,
): Promise<void> {
  await signalPendingWaitChildren(tx, history, V2_OPERATION_STOP_SIGNAL, true);
}

function terminalOutcomeFailed(fail: Failure): {
  readonly status: "failed";
  readonly error: { readonly message: string; readonly detail: JsonValue };
} {
  return {
    status: "failed",
    error: {
      message: fail.code,
      detail: { failure: { code: fail.code, message: fail.message } } as unknown as JsonValue,
    },
  };
}

function terminalOutcomeFromHistory(
  history: V2HistoryDocumentValue,
): NextTaskState<V2RootCheckpoint, V2RootTaskResult> {
  if (history.status === "completed") {
    return {
      status: "terminal",
      outcome: {
        status: "completed",
        result: (history.result === null ? null : history.result) as JsonValue,
      },
    };
  }
  if (history.status === "failed") {
    const fail = history.failure ?? failure("workflow_error", "run failed");
    return { status: "terminal", outcome: terminalOutcomeFailed(fail) };
  }
  return {
    status: "terminal",
    outcome: { status: "aborted", result: { cancelled: true } as unknown as JsonValue },
  };
}

async function commitSuspend(
  runtime: RootRuntime,
  context: Context,
  services: V2RootTaskServices,
  runId: string,
  reason: string,
  code: string,
  checkpoint: V2RootCheckpoint,
): Promise<void> {
  const publicReason = reason.replaceAll("\0", " ").slice(0, 500);
  await runtime.commit(async (tx: Tx) => {
    const docs = await loadDraftDocs(tx, runId);
    validateDraftDocs(docs, runId);
    if (isTerminalStatus(docs.history.status) || docs.history.fence.cancelled) {
      return terminalOutcomeFromHistory(docs.history);
    }
    const now = services.now();
    const limits = limitsForRun(docs.run);
    if (deadlineElapsed(docs.history, now)) {
      appendStartedEvent(docs.history, docs.events, now, limits);
      markRunFailed(
        docs.history,
        docs.run,
        docs.events,
        { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
        now,
        limits,
      );
            await signalPendingWaitStop(tx, docs.history);
      await releaseTerminalActiveWorkers(tx, docs.history);
      return terminalOutcomeFromHistory(docs.history);
    }
    appendStartedEvent(docs.history, docs.events, now, limits);
    markRunSuspended(
      docs.history,
      docs.run,
      docs.events,
      { reason: publicReason.length === 0 ? code : publicReason, code },
      now,
      limits,
    );
    return {
      status: "sleeping",
      signals: [V2_ROOT_RESUME_SIGNAL.key(runId)],
      checkpoint,
    };
  }, context);
  services.notifyWorkChanged?.();
}

async function commitTerminalFailure(
  runtime: RootRuntime,
  context: Context,
  services: V2RootTaskServices,
  runId: string,
  fail: Failure,
): Promise<void> {
  await runtime.commit(async (tx: Tx) => {
    const docs = await loadDraftDocs(tx, runId);
    validateDraftDocs(docs, runId);
    if (isTerminalStatus(docs.history.status) || docs.history.fence.cancelled) {
      return terminalOutcomeFromHistory(docs.history);
    }
    const now = services.now();
    const limits = limitsForRun(docs.run);
    appendStartedEvent(docs.history, docs.events, now, limits);
    const effectiveFailure =
      deadlineElapsed(docs.history, now) && fail.code !== "run_deadline_exceeded"
        ? { code: "run_deadline_exceeded" as const, message: "the run deadline elapsed" }
        : fail;
    markRunFailed(docs.history, docs.run, docs.events, effectiveFailure, now, limits);
            await signalPendingWaitStop(tx, docs.history);
    await releaseTerminalActiveWorkers(tx, docs.history);
    return terminalOutcomeFromHistory(docs.history);
  }, context);
  try {
    await services.cleanupWorkerAttempts?.(runId);
  } catch {
    // Cleanup is best effort after durable terminal failure; unresolved records are persisted by host.
  }
  services.notifyWorkChanged?.();
}

async function commitTerminalComplete(
  runtime: RootRuntime,
  context: Context,
  services: V2RootTaskServices,
  runId: string,
  result: JsonValue,
): Promise<void> {
  await runtime.commit(async (tx: Tx) => {
    const docs = await loadDraftDocs(tx, runId);
    validateDraftDocs(docs, runId);
    if (isTerminalStatus(docs.history.status) || docs.history.fence.cancelled) {
      return terminalOutcomeFromHistory(docs.history);
    }
    const now = services.now();
    const limits = limitsForRun(docs.run);
    appendStartedEvent(docs.history, docs.events, now, limits);
    if (deadlineElapsed(docs.history, now)) {
      markRunFailed(
        docs.history,
        docs.run,
        docs.events,
        { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
        now,
        limits,
      );
            await signalPendingWaitStop(tx, docs.history);
      await releaseTerminalActiveWorkers(tx, docs.history);
      return terminalOutcomeFromHistory(docs.history);
    }
    const projected = JSON.parse(JSON.stringify(docs.history)) as V2HistoryDocumentValue;
    projected.status = "completed";
    projected.result = result;
    projected.failure = null;
    projected.suspension = null;
    projected.updatedAt = now;
    projected.cursor = docs.history.cursor + 1;
    let projectedBytes: number;
    try {
      projectedBytes = historyDocumentBytes(projected);
    } catch {
      markRunFailed(
        docs.history,
        docs.run,
        docs.events,
        { code: "invalid_run_state", message: "projected history is not finite JSON" },
        now,
        limits,
      );
            await signalPendingWaitStop(tx, docs.history);
      await releaseTerminalActiveWorkers(tx, docs.history);
      return terminalOutcomeFromHistory(docs.history);
    }
    const replayFailure = checkReplayCapacity(projectedBytes, limits, false);
    if (replayFailure !== null) {
      markRunFailed(docs.history, docs.run, docs.events, replayFailure, now, limits);
            await signalPendingWaitStop(tx, docs.history);
      await releaseTerminalActiveWorkers(tx, docs.history);
      return terminalOutcomeFromHistory(docs.history);
    }
    markRunCompleted(docs.history, docs.run, docs.events, result, now, limits);
    await signalPendingWaitStop(tx, docs.history);
    await releaseTerminalActiveWorkers(tx, docs.history);
    return terminalOutcomeFromHistory(docs.history);
  }, context);
  try {
    await services.cleanupWorkerAttempts?.(runId);
  } catch {
    // Cleanup is best effort after durable completion; unresolved records are persisted by host.
  }
  services.notifyWorkChanged?.();
}

/** Fence launches in the same commit as a fatal operation outcome; the parent settles the run. */
async function fenceFatalRunFailure(
  tx: Tx,
  historyDraft: V2HistoryDocumentValue,
  _runId: string,
  fail: Failure,
  _now: number,
): Promise<boolean> {
  if (historyDraft.fence.cancelled || isTerminalStatus(historyDraft.status)) return false;
  historyDraft.fence = { ...historyDraft.fence, fatal: { code: fail.code, message: fail.message } };
  await signalPendingWaitStop(tx, historyDraft);
  return false;
}

function responselessAbort(): NextTaskState<V2RootCheckpoint, V2RootTaskResult> {
  return {
    status: "terminal",
    outcome: { status: "aborted", result: { cancelled: true } as unknown as JsonValue },
  };
}

interface ValidatedEvaluatorOutcome {
  readonly kind: "fatal" | "operation_failure" | "complete" | "blocked";
  readonly failure?: Failure;
  readonly result?: JsonValue;
  readonly commands?: readonly CommandEnvelope[];
  readonly pendingKeys?: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function validateConsumedHistory(
  consumed: readonly unknown[],
  history: V2HistoryDocumentValue,
  limits: V2PolicyLimits,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  if (!Array.isArray(consumed) || consumed.length > 1_000) {
    return { ok: false, message: "consumed history trace is invalid" };
  }
  const traceKeys: string[] = [];
  const traceByKey = new Map<string, Record<string, unknown>>();
  const known = new Set(history.entries.map((entry) => entry.key));
  const seen = new Set<string>();
  for (const raw of consumed) {
    if (!isPlainRecord(raw)) {
      return { ok: false, message: "consumed history trace entry is invalid" };
    }
    const traceKeysRaw = Object.keys(raw).sort();
    const expectedKeys = ["args", "branchPath", "key", "kind", "ordinal", "schema"];
    if (
      traceKeysRaw.length !== expectedKeys.length ||
      traceKeysRaw.some((key, index) => key !== expectedKeys[index])
    ) {
      return { ok: false, message: "consumed history trace entry is invalid" };
    }
    const key = raw["key"];
    const branchPath = raw["branchPath"];
    const ordinal = raw["ordinal"];
    const kind = raw["kind"];
    if (typeof key !== "string" || key.length === 0 || key.length > OPERATION_KEY_LIMIT) {
      return { ok: false, message: "consumed history trace identity is invalid" };
    }
    if (
      typeof branchPath !== "string" ||
      branchPath.length > BRANCH_PATH_LIMIT ||
      !/^(?:\d+\.\d+)?(?:\/\d+\.\d+)*$/u.test(branchPath)
    ) {
      return { ok: false, message: "consumed history trace branch path is invalid" };
    }
    if (typeof ordinal !== "number" || !Number.isInteger(ordinal) || ordinal < 0) {
      return { ok: false, message: "consumed history trace ordinal is invalid" };
    }
    if (typeof kind !== "string" || !["agent", "exec", "gate", "parallel", "sleep"].includes(kind)) {
      return { ok: false, message: "consumed history trace kind is invalid" };
    }
    if (seen.has(key)) return { ok: false, message: `operation consumed twice: ${key}` };
    if (!known.has(key)) return { ok: false, message: `consumed unknown history: ${key}` };
    seen.add(key);
    traceKeys.push(key);
    traceByKey.set(key, raw as Record<string, unknown>);
  }
  for (const entry of history.entries) {
    if (!seen.has(entry.key)) {
      return { ok: false, message: `full history was not consumed: ${entry.key}` };
    }
  }
  const hasParallel = history.entries.some((entry) => entry.kind === "parallel");
  if (!hasParallel) {
    for (let index = 0; index < history.entries.length; index += 1) {
      const entry = history.entries[index] as V2HistoryEntryValue;
      if (traceKeys[index] !== entry.key) {
        return { ok: false, message: `history consumed out of order at ${entry.key}` };
      }
    }
  } else {
    const tracePosition = new Map<string, number>();
    for (let index = 0; index < traceKeys.length; index += 1) {
      tracePosition.set(traceKeys[index] as string, index);
    }
    const lastOrdinalByBranch = new Map<string, number>();
    for (const key of traceKeys) {
      const trace = traceByKey.get(key) as Record<string, unknown>;
      const branchPath = trace["branchPath"] as string;
      const ordinal = trace["ordinal"] as number;
      const previous = lastOrdinalByBranch.get(branchPath);
      const expected = previous === undefined ? 0 : previous + 1;
      if (ordinal !== expected) {
        return {
          ok: false,
          message: `history consumed out of branch-local order at ${key}`,
        };
      }
      lastOrdinalByBranch.set(branchPath, ordinal);
      if (branchPath !== "") {
        const segments = branchPath.split("/");
        const last = segments[segments.length - 1] as string;
        const match = /^(\d+)\.(\d+)$/u.exec(last);
        if (match === null) return { ok: false, message: `consumed branch path is invalid: ${branchPath}` };
        const parentPath = segments.slice(0, -1).join("/");
        const parentKey = `${history.runId}:${parentPath}:${String(Number(match[1]))}`;
        const parentPosition = tracePosition.get(parentKey);
        const currentPosition = tracePosition.get(key) as number;
        if (parentPosition === undefined || parentPosition >= currentPosition) {
          return {
            ok: false,
            message: `descendant branch history was consumed before its parent container: ${key}`,
          };
        }
      }
    }
  }
  for (const entry of history.entries) {
    let expectedKey: string;
    try {
      expectedKey = operationKey({
        runId: history.runId,
        branchPath: entry.branchPath,
        ordinal: entry.ordinal,
      });
    } catch {
      return { ok: false, message: `history entry identity is invalid: ${entry.key}` };
    }
    if (expectedKey !== entry.key) {
      return { ok: false, message: `history entry identity does not match its key: ${entry.key}` };
    }
    let digests: { readonly argDigest: string; readonly schemaDigest: string | null };
    try {
      digests = historyEntryDigests({ args: entry.args, schema: entry.schema });
    } catch {
      return { ok: false, message: `history entry payload is invalid: ${entry.key}` };
    }
    if (digests.argDigest !== entry.argDigest || digests.schemaDigest !== entry.schemaDigest) {
      return { ok: false, message: `history entry digest was altered: ${entry.key}` };
    }
    if (entry.kind === "agent" && storedSchemaDescriptor(entry.schema) === null) {
      return { ok: false, message: `history entry schema is missing: ${entry.key}` };
    }
    const trace = traceByKey.get(entry.key);
    if (trace === undefined) {
      return { ok: false, message: `consumed history trace entry is invalid: ${entry.key}` };
    }
    const traceBranchPath = trace["branchPath"] as string;
    const traceOrdinal = trace["ordinal"] as number;
    let traceKey: string;
    try {
      traceKey = operationKey({ runId: history.runId, branchPath: traceBranchPath, ordinal: traceOrdinal });
    } catch {
      return { ok: false, message: `replayed operation identity is invalid: ${entry.key}` };
    }
    if (
      traceKey !== entry.key ||
      traceBranchPath !== entry.branchPath ||
      traceOrdinal !== entry.ordinal
    ) {
      return { ok: false, message: `replayed operation identity does not match history: ${entry.key}` };
    }
    if (trace["kind"] !== entry.kind) {
      return { ok: false, message: `replayed operation kind does not match history: ${entry.key}` };
    }
    let traceDigests: { readonly argDigest: string; readonly schemaDigest: string | null };
    try {
      const traceArgs = validateJsonValue(trace["args"], {
        maxDepth: JSON_MAX_DEPTH,
        maxBytes: limits.maxJsonValueBytes,
      });
      const traceSchemaRaw = trace["schema"];
      let traceSchema: JsonValue | null;
      if (traceSchemaRaw === null) {
        traceSchema = null;
      } else {
        validateJsonValue(traceSchemaRaw, {
          maxDepth: JSON_MAX_DEPTH,
          maxBytes: limits.schemaBytes,
        });
        validateSchemaDescriptor(traceSchemaRaw);
        traceSchema = traceSchemaRaw as JsonValue;
      }
      traceDigests = historyEntryDigests({ args: traceArgs, schema: traceSchema });
    } catch {
      return { ok: false, message: `replayed operation evidence is invalid: ${entry.key}` };
    }
    if (traceDigests.argDigest !== entry.argDigest) {
      return { ok: false, message: `replayed operation arguments do not match history: ${entry.key}` };
    }
    if (traceDigests.schemaDigest !== entry.schemaDigest) {
      return { ok: false, message: `replayed operation schema does not match history: ${entry.key}` };
    }
  }
  return { ok: true };
}

function buildReplayCommandEnvelope(
  draft: ReplayCommandDraft,
  invocationId: string,
  runId: string,
): CommandEnvelope {
  if (draft.kind === "agent") {
    const schema: SchemaDescriptor = validateSchemaDescriptor(draft.schema);
    const rawArgs = validateJsonValue(draft.args, { maxDepth: JSON_MAX_DEPTH });
    const args = normalizeAgentCommandArgs(rawArgs) as unknown as JsonValue;
    const argDigest = canonicalJsonDigest(args, { maxDepth: JSON_MAX_DEPTH });
    const sDigest = schemaDigest(schema);
    return validateCommandEnvelope({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "command",
      invocationId,
      runId,
      branchPath: draft.branchPath,
      ordinal: draft.ordinal,
      kind: "agent",
      args,
      schema,
      argDigest,
      schemaDigest: sDigest,
      branchCount: null,
      concurrency: null,
    });
  }
  if (draft.kind === "exec") {
    const rawArgs = validateJsonValue(draft.args, { maxDepth: JSON_MAX_DEPTH });
    const args = normalizeExecCommandArgs(rawArgs) as unknown as JsonValue;
    const argDigest = canonicalJsonDigest(args, { maxDepth: JSON_MAX_DEPTH });
    return validateCommandEnvelope({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "command",
      invocationId,
      runId,
      branchPath: draft.branchPath,
      ordinal: draft.ordinal,
      kind: "exec",
      args,
      schema: null,
      argDigest,
      schemaDigest: null,
      branchCount: null,
      concurrency: null,
    });
  }
  if (draft.kind === "parallel") {
    if (!isPlainRecord(draft.args)) {
      throw new ArgosV2Error("invalid_command", "parallel arguments must be an object");
    }
    const argKeys = Object.keys(draft.args).sort();
    if (argKeys.length !== 2 || argKeys[0] !== "concurrency" || argKeys[1] !== "items") {
      throw new ArgosV2Error("invalid_command", "parallel arguments must contain items and concurrency");
    }
    const items = draft.args["items"];
    const concurrency = draft.args["concurrency"];
    if (!Array.isArray(items)) {
      throw new ArgosV2Error("invalid_command", "parallel items must be an array");
    }
    if (typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 0) {
      throw new ArgosV2Error("invalid_command", "parallel concurrency must be a non-negative integer");
    }
    const frozenItems = freezeOrderedParallelInputs(items, {
      maxItemBytes: V2_LIMITS.maxJsonValueBytes,
    });
    const args = validateJsonValue(
      { items: [...frozenItems], concurrency },
      { maxDepth: JSON_MAX_DEPTH },
    );
    const argDigest = canonicalJsonDigest(args, { maxDepth: JSON_MAX_DEPTH });
    return validateCommandEnvelope({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "command",
      invocationId,
      runId,
      branchPath: draft.branchPath,
      ordinal: draft.ordinal,
      kind: "parallel",
      args,
      schema: null,
      argDigest,
      schemaDigest: null,
      branchCount: items.length,
      concurrency,
    });
  }
  if (draft.kind === "gate" || draft.kind === "sleep") {
    const args = validateJsonValue(draft.args, { maxDepth: JSON_MAX_DEPTH });
    const argDigest = canonicalJsonDigest(args, { maxDepth: JSON_MAX_DEPTH });
    return validateCommandEnvelope({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "command",
      invocationId,
      runId,
      branchPath: draft.branchPath,
      ordinal: draft.ordinal,
      kind: draft.kind,
      args,
      schema: null,
      argDigest,
      schemaDigest: null,
      branchCount: null,
      concurrency: null,
    });
  }
  throw new ArgosV2Error("invalid_command", "evaluator command kind is not supported");
}

function validateEvaluatorOutcome(
  outcome: ReplayOutcome,
  history: V2HistoryDocumentValue,
  invocationId: string,
  runId: string,
  limits: V2PolicyLimits,
): { readonly ok: true; readonly validated: ValidatedEvaluatorOutcome } | { readonly ok: false; readonly failure: Failure } {
  if (outcome.kind === "fatal") {
    const code = isV2ErrorCode(outcome.code) ? outcome.code : "workflow_error";
    const message = outcome.message.length > 0 && outcome.message.length <= 500 ? outcome.message : "workflow failed";
    return { ok: true, validated: { kind: "fatal", failure: { code, message } } };
  }
  const consumed = validateConsumedHistory(outcome.consumed, history, limits);
  if (!consumed.ok) {
    return {
      ok: false,
      failure: failure("nondeterministic_workflow", consumed.message),
    };
  }
  if (outcome.kind === "complete") {
    let result: JsonValue;
    try {
      result = validateJsonValue(outcome.result, {
        maxDepth: JSON_MAX_DEPTH,
        maxBytes: limits.maxResultBytes,
      });
    } catch (error) {
      const code = isArgosV2Error(error) ? error.code : "invalid_result";
      const boundedCode = isV2ErrorCode(code) ? code : "invalid_result";
      return { ok: false, failure: failure(boundedCode, "workflow result exceeded the frozen result bound") };
    }
    return { ok: true, validated: { kind: "complete", result } };
  }
  if (outcome.kind === "operation_failure") {
    if (!isV2ErrorCode(outcome.failure.code)) {
      return { ok: false, failure: failure("invalid_result", "workflow failure code is not a stable v2 code") };
    }
    const message = outcome.failure.message;
    if (message.length === 0 || message.length > 500 || message.includes("\0")) {
      return { ok: false, failure: failure("invalid_result", "workflow failure message is invalid") };
    }
    return {
      ok: true,
      validated: { kind: "operation_failure", failure: { code: outcome.failure.code, message } },
    };
  }
  // blocked
  const pendingEntries = history.entries.filter((entry) => entry.status === "pending");
  for (const entry of pendingEntries) {
    if (entry.kind === "exec") {
      try {
        normalizeExecCommandArgs(entry.args);
      } catch {
        return { ok: false, failure: failure("invalid_run_state", "pending exec intent is invalid") };
      }
      continue;
    }
    if (entry.kind !== "agent") continue;
    try {
      agentWriteModeOfArgs(entry.args);
    } catch {
      return { ok: false, failure: failure("invalid_run_state", "pending agent intent is invalid") };
    }
  }
  const pendingKeys: string[] = [];
  const pendingSeen = new Set<string>();
  for (const key of outcome.pendingKeys) {
    if (pendingSeen.has(key)) {
      return { ok: false, failure: failure("nondeterministic_workflow", "duplicate pending key") };
    }
    pendingSeen.add(key);
    const entry = history.entries.find((candidate) => candidate.key === key);
    if (entry === undefined || entry.status !== "pending") {
      return { ok: false, failure: failure("nondeterministic_workflow", "pending key is not pending history") };
    }
    pendingKeys.push(key);
  }
  const hasParallelHistory = history.entries.some((entry) => entry.kind === "parallel");
  if (
    pendingKeys.length !== pendingEntries.length ||
    (hasParallelHistory
      ? pendingEntries.some((entry) => !pendingSeen.has(entry.key))
      : pendingKeys.some((key, index) => key !== pendingEntries[index]?.key))
  ) {
    return {
      ok: false,
      failure: failure("nondeterministic_workflow", "pending frontier does not match pending history"),
    };
  }
  const rootCommands = outcome.commands.filter(
    (draft) => isPlainRecord(draft) && draft["branchPath"] === "",
  );
  if (outcome.commands.length > 1 && rootCommands.length > 0) {
    return {
      ok: false,
      failure: failure("nondeterministic_workflow", "multiple distinct frontier commands are not supported"),
    };
  }
  const commands: CommandEnvelope[] = [];
  const commandKeys = new Set<string>();
  for (const draft of outcome.commands) {
    if (!isPlainRecord(draft)) {
      return { ok: false, failure: failure("invalid_command", "evaluator command is invalid") };
    }
    const draftKeys = Object.keys(draft).sort();
    const expectedKeys = ["args", "branchPath", "kind", "ordinal", "schema"];
    if (draftKeys.length !== expectedKeys.length || draftKeys.some((key, index) => key !== expectedKeys[index])) {
      return { ok: false, failure: failure("invalid_command", "evaluator command has unexpected fields") };
    }
    if (draft.kind === "parallel" && isPlainRecord(draft.args)) {
      const items = draft.args["items"];
      const concurrency = draft.args["concurrency"];
      if (Array.isArray(items) && items.length > limits.maxFanout) {
        return {
          ok: false,
          failure: failure(
            "fanout_limit",
            `parallel fanout ${String(items.length)} exceeds ${String(limits.maxFanout)}`,
          ),
        };
      }
      if (
        typeof concurrency === "number" &&
        Number.isInteger(concurrency) &&
        concurrency > limits.maxConcurrentWorkersPerRun
      ) {
        return {
          ok: false,
          failure: failure(
            "worker_limit",
            `parallel concurrency ${String(concurrency)} exceeds ${String(limits.maxConcurrentWorkersPerRun)}`,
          ),
        };
      }
    }
    let envelope: CommandEnvelope;
    try {
      envelope = buildReplayCommandEnvelope(draft, invocationId, runId);
    } catch (error) {
      const code = isArgosV2Error(error) ? error.code : "invalid_command";
      const bounded = isV2ErrorCode(code) ? code : "invalid_command";
      return { ok: false, failure: failure(bounded, "evaluator command is invalid") };
    }
    if (envelope.runId !== runId || envelope.invocationId !== invocationId) {
      return { ok: false, failure: failure("invalid_command", "command invocation or run identity mismatch") };
    }
    const key = operationKey(envelope);
    if (commandKeys.has(key)) {
      return { ok: false, failure: failure("nondeterministic_workflow", "duplicate new command identity") };
    }
    commandKeys.add(key);
    if (history.entries.some((entry) => entry.key === key)) {
      return {
        ok: false,
        failure: failure("nondeterministic_workflow", `command already exists in history: ${key}`),
      };
    }
    const pendingOnBranch =
      envelope.branchPath === ""
        ? pendingEntries.length > 0
        : pendingEntries.some(
            (entry) =>
              entry.branchPath === envelope.branchPath ||
              entry.branchPath.startsWith(`${envelope.branchPath}/`),
          );
    if (pendingOnBranch) {
      return {
        ok: false,
        failure: failure(
          "nondeterministic_workflow",
          envelope.branchPath === ""
            ? "sequential wait cannot release a new command while history is pending"
            : "a pending branch cannot issue its next ordinal command",
        ),
      };
    }
    const nextOrdinal = history.entries.filter(
      (entry) => entry.branchPath === envelope.branchPath,
    ).length;
    if (envelope.ordinal !== nextOrdinal) {
      return {
        ok: false,
        failure: failure(
          "nondeterministic_workflow",
          "new command ordinal is not the contiguous next branch-local ordinal",
        ),
      };
    }
    const branchError = checkBranchInHistory(history, envelope.branchPath);
    if (branchError !== null) {
      return { ok: false, failure: failure("nondeterministic_workflow", branchError) };
    }
    const argBytes = canonicalJsonByteLength(envelope.args, { maxDepth: JSON_MAX_DEPTH });
    if (argBytes > limits.maxJsonValueBytes) {
      return {
        ok: false,
        failure: failure(
          "json_too_large",
          `command arguments are ${String(argBytes)} bytes; cap is ${String(limits.maxJsonValueBytes)}`,
        ),
      };
    }
    if (envelope.kind === "agent") {
      const schemaBytes = canonicalJsonByteLength(envelope.schema, { maxDepth: JSON_MAX_DEPTH });
      if (schemaBytes > limits.schemaBytes) {
        return {
          ok: false,
          failure: failure("schema_limit", "command schema exceeds the frozen schema byte cap"),
        };
      }
    }
    if (envelope.kind === "parallel") {
      if (envelope.branchCount > limits.maxFanout) {
        return {
          ok: false,
          failure: failure("fanout_limit", "parallel fanout exceeds the frozen fan-out cap"),
        };
      }
      if (envelope.concurrency > limits.maxConcurrentWorkersPerRun) {
        return {
          ok: false,
          failure: failure("worker_limit", "parallel concurrency exceeds the frozen worker cap"),
        };
      }
    }
    commands.push(envelope);
  }
  return { ok: true, validated: { kind: "blocked", commands, pendingKeys } };
}

function versionMismatch(
  frozen: { readonly sdk: string; readonly compiler: string; readonly runtime: string },
  current: ArtifactVersions,
): string | null {
  if (frozen.sdk !== current.sdk) return `frozen SDK ${frozen.sdk} does not match engine ${current.sdk}`;
  if (frozen.compiler !== current.compiler) {
    return `frozen compiler ${frozen.compiler} does not match engine ${current.compiler}`;
  }
  if (frozen.runtime !== current.runtime) {
    return `frozen runtime ${frozen.runtime} does not match engine ${current.runtime}`;
  }
  return null;
}

function isWorkerOperationKind(kind: OperationKind): kind is "agent" | "exec" {
  return kind === "agent" || kind === "exec";
}

function isSessionAgentEntry(entry: Pick<V2HistoryEntryValue, "kind" | "args">): boolean {
  if (entry.kind !== "agent") return false;
  try {
    return normalizeAgentCommandArgs(entry.args).session === true;
  } catch {
    return false;
  }
}

function execCommandNameOfArgs(args: JsonValue): string | undefined {
  if (!isPlainRecord(args)) return undefined;
  const command = args["command"];
  return typeof command === "string" ? command : undefined;
}

interface ContinuationCopyCandidate {
  readonly command: CommandEnvelope;
  readonly oldEntry: V2HistoryEntryValue;
  readonly oldGateDoc?: GateDocumentValue;
}

function branchPrefixCopied(history: V2HistoryDocumentValue, branchPath: string): boolean {
  if (
    history.entries.some(
      (entry) => entry.branchPath === branchPath && entry.copiedFromRunId === undefined,
    )
  ) {
    return false;
  }
  if (branchPath === "") return true;
  let parentPath = "";
  for (const segment of branchPath.split("/")) {
    const match = /^(\d+)\.(\d+)$/u.exec(segment);
    if (match === null) return false;
    const parentOrdinal = Number(match[1]);
    const container = history.entries.find(
      (entry) => entry.branchPath === parentPath && entry.ordinal === parentOrdinal,
    );
    if (
      container === undefined ||
      container.kind !== "parallel" ||
      container.copiedFromRunId === undefined
    ) {
      return false;
    }
    parentPath = parentPath === "" ? segment : `${parentPath}/${segment}`;
  }
  return true;
}

function continuationExecDefinitionMatches(
  command: Extract<CommandEnvelope, { readonly kind: "exec" }>,
  oldRunPolicy: PolicySnapshotValue | undefined,
  newRunPolicy: PolicySnapshotValue,
): boolean {
  const commandName = execCommandNameOfArgs(command.args as unknown as JsonValue);
  if (commandName === undefined || oldRunPolicy === undefined) return false;
  let oldDefinition: PolicyCommandValue;
  let newDefinition: PolicyCommandValue;
  try {
    oldDefinition = requireFrozenCommandGrant(oldRunPolicy, commandName);
    newDefinition = requireFrozenCommandGrant(newRunPolicy, commandName);
  } catch {
    return false;
  }
  if (!samePolicyCommand(oldDefinition, newDefinition)) return false;
  let normalizedArgs: ReturnType<typeof normalizeExecCommandArgs>;
  try {
    normalizedArgs = normalizeExecCommandArgs(command.args as unknown as JsonValue);
  } catch {
    return false;
  }
  const oldArgv = [...oldDefinition.argv, ...(oldDefinition.allowArgs ? normalizedArgs.args : [])];
  const newArgv = [...newDefinition.argv, ...(newDefinition.allowArgs ? normalizedArgs.args : [])];
  return (
    oldArgv.length === newArgv.length &&
    oldArgv.every((value, index) => value === newArgv[index])
  );
}

function copyResultMatchesLimits(
  candidate: ContinuationCopyCandidate,
  maxResultBytes: number,
): boolean {
  const result = candidate.oldEntry.result;
  if (candidate.command.kind === "agent") {
    if (result === null) return false;
    try {
      validateJsonValue(result, {
        maxDepth: JSON_MAX_DEPTH,
        maxBytes: Math.min(maxResultBytes, 65_536),
      });
      return true;
    } catch {
      return false;
    }
  }
  if (candidate.command.kind === "exec") {
    if (result === null) return false;
    try {
      validateExecResultValue(result, maxResultBytes);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

async function selectContinuationCopies(
  commands: readonly CommandEnvelope[],
  newHistory: V2HistoryDocumentValue,
  oldHistory: V2HistoryDocumentValue,
  oldRunPolicy: PolicySnapshotValue | undefined,
  newRunPolicy: PolicySnapshotValue,
  oldRunId: string,
  runtime: RootRuntime,
  context: Context,
): Promise<ContinuationCopyCandidate[]> {
  const oldEntriesByKey = new Map(oldHistory.entries.map((entry) => [entry.key, entry]));
  const candidates: ContinuationCopyCandidate[] = [];
  for (const command of commands) {
    if (!branchPrefixCopied(newHistory, command.branchPath)) continue;
    if (newHistory.entries.some((entry) => entry.key === operationKey(command))) continue;
    const oldKey = `${oldRunId}:${command.branchPath}:${String(command.ordinal)}`;
    const oldEntry = oldEntriesByKey.get(oldKey);
    if (
      oldEntry === undefined ||
      oldEntry.status !== "settled" ||
      oldEntry.kind !== command.kind ||
      oldEntry.branchPath !== command.branchPath ||
      oldEntry.ordinal !== command.ordinal ||
      oldEntry.argDigest !== command.argDigest ||
      oldEntry.schemaDigest !== command.schemaDigest
    ) {
      continue;
    }
    if (command.kind === "agent") {
      if (isSessionAgentEntry(oldEntry) || command.args.session === true) continue;
    } else if (command.kind === "exec") {
      if (!continuationExecDefinitionMatches(command, oldRunPolicy, newRunPolicy)) continue;
    } else if (command.kind === "parallel") {
      if (
        oldEntry.branchCount !== command.branchCount ||
        oldEntry.concurrency !== command.concurrency
      ) {
        continue;
      }
    } else if (command.kind === "sleep" && oldEntry.wakeAt === null) {
      continue;
    }
    if (command.kind === "gate") {
      if (oldEntry.gateId === null) continue;
      const gateRaw = await runtime.snapshot(
        GateDocumentFamily,
        gateDocumentKey(oldRunId, oldEntry.gateId),
        context,
      );
      if (gateRaw === undefined || (gateRaw as unknown as GateDocumentValue).runId === "") continue;
      let oldGateDoc: GateDocumentValue;
      try {
        oldGateDoc = validateGateDocument(gateRaw, {
          runId: oldRunId,
          gateId: oldEntry.gateId,
        });
        validateGateHistoryConsistency(oldGateDoc, oldEntry);
      } catch {
        continue;
      }
      if (oldGateDoc.status !== "decided") continue;
      candidates.push({ command, oldEntry, oldGateDoc });
      continue;
    }
    candidates.push({ command, oldEntry });
  }
  return candidates;
}

function copyAuthorizationMatches(
  candidate: ContinuationCopyCandidate,
  authorization: V2DispatchAuthorizationEntry,
): boolean {
  if (candidate.command.kind !== "agent" && candidate.command.kind !== "exec") return true;
  if (candidate.oldEntry.executor !== null && candidate.oldEntry.executor !== authorization.executor) {
    return false;
  }
  if (candidate.oldEntry.target !== null && candidate.oldEntry.target !== authorization.target) {
    return false;
  }
  if (
    candidate.oldEntry.workerWriteMode !== undefined &&
    candidate.oldEntry.workerWriteMode !== authorization.workerWriteMode
  ) {
    return false;
  }
  let explicitCwd = false;
  try {
    explicitCwd =
      candidate.command.kind === "agent"
        ? normalizeAgentCommandArgs(candidate.command.args).cwd !== undefined
        : normalizeExecCommandArgs(candidate.command.args).cwd !== undefined;
  } catch {
    return false;
  }
  const oldEntry = candidate.oldEntry;
  const oldHasCallTarget =
    oldEntry.projectRoot !== undefined ||
    oldEntry.projectMatchedRoot !== undefined ||
    oldEntry.checkout !== undefined;
  if (explicitCwd || oldHasCallTarget) {
    if (
      oldEntry.projectRoot === undefined ||
      oldEntry.projectMatchedRoot === undefined ||
      oldEntry.checkout === undefined ||
      authorization.projectRoot !== oldEntry.projectRoot ||
      authorization.projectMatchedRoot !== oldEntry.projectMatchedRoot ||
      authorization.checkout === undefined ||
      !sameCheckoutIdentity(oldEntry.checkout, authorization.checkout)
    ) {
      return false;
    }
  }
  return true;
}

function buildCopiedHistoryEntry(input: {
  readonly runId: string;
  readonly invocationId: string;
  readonly oldRunId: string;
  readonly command: CommandEnvelope;
  readonly oldEntry: V2HistoryEntryValue;
  readonly authorization: V2DispatchAuthorizationEntry;
}): V2HistoryEntryValue {
  const { command, oldEntry, authorization } = input;
  const key = operationKey(command);
  const isWorker = command.kind === "agent" || command.kind === "exec";
  let workerWriteMode: WorkerWriteMode | undefined;
  if (isWorker) {
    if (!isAgentWriteMode(authorization.workerWriteMode)) {
      throw new ArgosV2Error(
        "invalid_run_state",
        "copied worker authorization is missing its resolved write mode",
      );
    }
    workerWriteMode = authorization.workerWriteMode;
  }
  const explicitCwd = Object.prototype.hasOwnProperty.call(
    command.args as unknown as Record<string, unknown>,
    "cwd",
  );
  return {
    key,
    invocationId: input.invocationId,
    branchPath: command.branchPath,
    ordinal: command.ordinal,
    kind: command.kind,
    args: command.args as unknown as JsonValue,
    schema: command.kind === "agent" ? (command.schema as unknown as JsonValue) : null,
    argDigest: command.argDigest,
    schemaDigest: command.kind === "agent" ? command.schemaDigest : null,
    executor: isWorker ? authorization.executor : null,
    target: isWorker ? authorization.target : null,
    ...(workerWriteMode === undefined ? {} : { workerWriteMode }),
    ...(explicitCwd &&
    authorization.projectRoot !== undefined &&
    authorization.projectMatchedRoot !== undefined &&
    authorization.checkout !== undefined
      ? {
          projectRoot: authorization.projectRoot,
          projectMatchedRoot: authorization.projectMatchedRoot,
          checkout: copyCheckoutIdentity(authorization.checkout),
        }
      : {}),
    exclusiveCheckout: isWorker ? authorization.exclusiveCheckout === true : false,
    reservationReleased: true,
    branchCount: command.kind === "parallel" ? command.branchCount : null,
    concurrency: command.kind === "parallel" ? command.concurrency : null,
    gateId: command.kind === "gate" ? gateIdForOperation(key) : null,
    wakeAt: command.kind === "sleep" ? (oldEntry.wakeAt as number) : null,
    status: "settled",
    attempt: isWorker ? 1 : 0,
    attempts: isWorker ? 1 : 0,
    childTaskId: null,
    launchIds: isWorker ? [`${key}#1`] : [],
    result:
      oldEntry.result === null
        ? null
        : (JSON.parse(JSON.stringify(oldEntry.result)) as JsonValue),
    failure: null,
    copiedFromRunId: input.oldRunId,
    attemptFailures: [],
  };
}

function newOperationEntry(
  runId: string,
  command: Extract<CommandEnvelope, { readonly kind: "agent" | "exec" }>,
  invocationId: string,
  childTaskId: string,
  authorization: V2DispatchAuthorizationEntry,
): V2HistoryEntryValue {
  if (!isAgentWriteMode(authorization.workerWriteMode)) {
    throw new ArgosV2Error(
      "invalid_run_state",
      "worker dispatch authorization is missing its resolved write mode",
    );
  }
  const key = operationKey(command);
  const explicitCwd = Object.prototype.hasOwnProperty.call(
    command.args as unknown as Record<string, unknown>,
    "cwd",
  );
  return {
    key,
    invocationId,
    branchPath: command.branchPath,
    ordinal: command.ordinal,
    kind: command.kind,
    args: command.args as unknown as JsonValue,
    schema: command.kind === "agent" ? (command.schema as unknown as JsonValue) : null,
    argDigest: command.argDigest,
    schemaDigest: command.kind === "agent" ? command.schemaDigest : null,
    executor: authorization.executor,
    target: authorization.target,
    workerWriteMode: authorization.workerWriteMode,
    ...(!explicitCwd || authorization.projectRoot === undefined
      ? {}
      : { projectRoot: authorization.projectRoot }),
    ...(!explicitCwd || authorization.projectMatchedRoot === undefined
      ? {}
      : { projectMatchedRoot: authorization.projectMatchedRoot }),
    ...(!explicitCwd || authorization.checkout === undefined
      ? {}
      : { checkout: copyCheckoutIdentity(authorization.checkout) }),
    exclusiveCheckout: authorization.exclusiveCheckout === true,
    reservationReleased: false,
    workerReserved: false,
    branchCount: null,
    concurrency: null,
    gateId: null,
    wakeAt: null,
    status: "pending",
    attempt: 1,
    attempts: 1,
    childTaskId,
    launchIds: [`${key}#1`],
    result: null,
    failure: null,
    attemptFailures: [],
  };
}

type ParsedOperationResult =
  | { readonly kind: "settled"; readonly value: JsonValue }
  | { readonly kind: "failed"; readonly failure: Failure }
  | { readonly kind: "fatal"; readonly failure: Failure };

function parseResultEnvelopeFromOutcome(
  outcome: TaskOutcome<V2OperationTaskResult>,
  entry: V2HistoryEntryValue,
  history: V2HistoryDocumentValue,
): ParsedOperationResult {
  if (outcome.status === "completed") {
    let envelope: ResultEnvelope;
    try {
      envelope = validateResultEnvelope(outcome.result);
    } catch {
      return { kind: "fatal", failure: failure("invalid_result", "operation result envelope is invalid") };
    }
    if (envelope.status !== "settled") {
      return { kind: "fatal", failure: failure("invalid_result", "completed operation did not carry a settled result") };
    }
    if (
      envelope.runId !== history.runId ||
      envelope.invocationId !== entry.invocationId ||
      envelope.branchPath !== entry.branchPath ||
      envelope.ordinal !== entry.ordinal ||
      envelope.kind !== entry.kind ||
      envelope.argDigest !== entry.argDigest ||
      envelope.schemaDigest !== entry.schemaDigest
    ) {
      return { kind: "fatal", failure: failure("invalid_result", "operation result provenance does not match its intent") };
    }
    if (entry.kind === "gate") {
      try {
        return {
          kind: "settled",
          value: parseGateResultValue(envelope.value, entry.args) as unknown as JsonValue,
        };
      } catch {
        return { kind: "fatal", failure: failure("invalid_result", "gate result is invalid") };
      }
    }
    if (entry.kind === "sleep") {
      if (envelope.value !== null) {
        return { kind: "fatal", failure: failure("invalid_result", "sleep result must be null") };
      }
      return { kind: "settled", value: envelope.value };
    }
    if (entry.kind === "exec") {
      try {
        return { kind: "settled", value: validateExecResultValue(envelope.value) as unknown as JsonValue };
      } catch {
        return { kind: "fatal", failure: failure("invalid_result", "exec result is invalid") };
      }
    }
    if (entry.kind !== "agent") {
      return { kind: "fatal", failure: failure("invalid_result", "operation result kind is not supported") };
    }
    const descriptor = storedSchemaDescriptor(entry.schema);
    if (descriptor === null) {
      return { kind: "fatal", failure: failure("invalid_result", "agent result is missing its frozen schema") };
    }
    const schemaError = checkSchemaValue(envelope.value, descriptor);
    if (schemaError !== null) {
      return { kind: "failed", failure: failure("invalid_output", "operation result does not match the frozen schema") };
    }
    return { kind: "settled", value: envelope.value };
  }
  if (outcome.status === "failed" || outcome.status === "faulted") {
    const detail = outcome.error.detail;
    if (isPlainRecord(detail)) {
      if (isPlainRecord(detail["fatal"])) {
        const fail = validatedFailure(detail["fatal"], "operation failed");
        return { kind: "fatal", failure: fail };
      }
      const rawResult = detail["result"];
      if (rawResult !== undefined) {
        try {
          const envelope = validateResultEnvelope(rawResult);
          if (envelope.status !== "failed") {
            return { kind: "fatal", failure: failure("invalid_result", "failed operation did not carry a failed result") };
          }
          if (
            envelope.runId !== history.runId ||
            envelope.branchPath !== entry.branchPath ||
            envelope.ordinal !== entry.ordinal ||
            envelope.kind !== entry.kind ||
            envelope.argDigest !== entry.argDigest ||
            envelope.schemaDigest !== entry.schemaDigest
          ) {
            return { kind: "fatal", failure: failure("invalid_result", "operation failure provenance does not match its intent") };
          }
          if (!isRecoverableOperationFailure(envelope.failure.code)) {
            return { kind: "fatal", failure: envelope.failure };
          }
          return { kind: "failed", failure: envelope.failure };
        } catch {
          return { kind: "fatal", failure: failure("invalid_result", "operation failure envelope is invalid") };
        }
      }
    }
    if (isV2ErrorCode(outcome.error.message)) {
      if (!isRecoverableOperationFailure(outcome.error.message)) {
        return {
          kind: "fatal",
          failure: failure(outcome.error.message, "operation failed"),
        };
      }
      return {
        kind: "failed",
        failure: failure(outcome.error.message, "operation failed"),
      };
    }
    return { kind: "failed", failure: failure("operation_failed", "operation task failed") };
  }
  return { kind: "failed", failure: failure("operation_failed", "operation task was aborted") };
}

// ------------------------------------------------------------------ task definitions

export function createWorkflowRootTaskDefinition(
  services: V2RootTaskServices,
  childTask: ReturnType<typeof createWorkflowOperationTaskDefinition>,
) {
  return defineTask<V2RootTaskInput, V2RootCheckpoint, V2RootTaskResult>({
    name: V2_ROOT_TASK_NAME,
    version: 1,
    initial: () => ({ version: 1, phase: "evaluate", step: 0 }),
    phases: {
      evaluate: async (task, runtime, context) => {
        const runId = task.input.runId;
        const checkpoint = task.state.checkpoint as V2RootCheckpoint;
        const step = checkpoint.phase === "evaluate" ? checkpoint.step : 0;
        const rootRuntime = runtime as RootRuntime;
        const docs = await snapshotRootDocs(rootRuntime, runId, context);
        const now = services.now();
        if (isTerminalStatus(docs.history.status) || docs.history.fence.cancelled) {
          await rootRuntime.commit(() => responselessAbort(), context);
          return;
        }
        if (deadlineElapsed(docs.history, now)) {
          await commitTerminalFailure(rootRuntime, context, services, runId, {
            code: "run_deadline_exceeded",
            message: "the run deadline elapsed",
          });
          return;
        }
        if (docs.history.status === "suspended") {
          await rootRuntime.commit(async (tx: Tx) => {
            const drafts = await loadDraftDocs(tx, runId);
            validateDraftDocs(drafts, runId);
            if (isTerminalStatus(drafts.history.status) || drafts.history.fence.cancelled) {
              return responselessAbort();
            }
            const pendingIds = drafts.history.entries
              .filter((entry) => entry.status === "pending" && entry.childTaskId !== null)
              .map((entry) => Number(entry.childTaskId))
              .filter((id): id is number => Number.isInteger(id) && id > 0) as TaskId<V2OperationTaskResult>[];
            if (pendingIds.length === 0) {
              return {
                status: "sleeping" as const,
                signals: [V2_ROOT_RESUME_SIGNAL.key(runId)],
                checkpoint: { version: 1, phase: "evaluate", step },
              };
            }
            return {
              status: "waiting" as const,
              on: pendingIds,
              policy: "any" as const,
              checkpoint: { version: 1, phase: "settle", step },
            };
          }, context);
          return;
        }
        const mismatch = versionMismatch(docs.history.versions, services.engineVersions);
        if (mismatch !== null) {
          await commitSuspend(
            rootRuntime,
            context,
            services,
            runId,
            `version_incompatible: ${mismatch}`,
            "version_incompatible",
            { version: 1, phase: "evaluate", step },
          );
          return;
        }
        const artifactRaw = await rootRuntime.snapshot(
          ArtifactDocumentFamily,
          docs.history.artifactDigest,
          context,
        );
        if (artifactRaw === undefined) {
          await commitTerminalFailure(
            rootRuntime,
            context,
            services,
            runId,
            failure("invalid_artifact", "the frozen artifact document is missing"),
          );
          return;
        }
        let artifact: ArtifactEnvelope;
        try {
          artifact = hydrateArtifactDocument(
            artifactRaw as unknown as Parameters<typeof hydrateArtifactDocument>[0],
            docs.history.artifactDigest,
          );
        } catch {
          await commitTerminalFailure(
            rootRuntime,
            context,
            services,
            runId,
            failure("invalid_artifact", "the frozen artifact document is invalid"),
          );
          return;
        }
        if (artifactDigestOf(artifact) !== docs.run.artifactDigest) {
          await commitTerminalFailure(
            rootRuntime,
            context,
            services,
            runId,
            failure("digest_mismatch", "the frozen artifact digest does not match the run"),
          );
          return;
        }
        const artifactMismatch = versionMismatch(artifact.versions, services.engineVersions);
        if (artifactMismatch !== null) {
          await commitSuspend(
            rootRuntime,
            context,
            services,
            runId,
            `version_incompatible: ${artifactMismatch}`,
            "version_incompatible",
            { version: 1, phase: "evaluate", step },
          );
          return;
        }
        const limits = limitsForRun(docs.run);
        const evaluatedHistorySignature = evaluationHistorySignature(docs.history);
        const invocationId = `inv:${sha256HexText(`${runId}:${String(step)}`).slice(0, 48)}`;
        const remainingEvalMs = deadlineRemainingMs(docs.history, now);
        const evalRequest: V2EvaluateRequest = {
          invocationId,
          runId,
          compiled: artifact.compiled.content,
          input: docs.run.input,
          history: evaluatorHistory(docs.history.entries),
          wallMs: Math.max(1, Math.min(limits.evalWallMs, Math.floor(remainingEvalMs))),
          maxFanout: limits.maxFanout,
          maxConcurrentWorkersPerRun: limits.maxConcurrentWorkersPerRun,
          agentOptionsCwd: artifact.features?.agentOptionsCwd === 1,
          agentOptionsTimeoutMs: artifact.features?.agentOptionsTimeoutMs === 1,
          gateOptionsWithComment: artifact.features?.gateOptionsWithComment === 1,
          agentSessions: artifact.features?.agentSessions === 1,
          signal: runtime.signal,
        };
        let evalResult: V2EvaluateResult;
        try {
          evalResult = await services.evaluate(evalRequest);
        } catch (error) {
          const code = isArgosV2Error(error) && isV2ErrorCode(error.code) ? error.code : "workflow_error";
          evalResult = { ok: false, failure: failure(code, publicEvaluatorFailureMessage(code)) };
        }
        if (runtime.signal.aborted) {
          await rootRuntime.commit(() => responselessAbort(), context);
          return;
        }
        if (!evalResult.ok) {
          const code = isV2ErrorCode(evalResult.failure.code) ? evalResult.failure.code : "workflow_error";
          if (code === "version_incompatible") {
            await commitSuspend(
              rootRuntime,
              context,
              services,
              runId,
              "version_incompatible: the isolated evaluator is incompatible with the frozen artifact",
              "version_incompatible",
              { version: 1, phase: "evaluate", step },
            );
            return;
          }
          await commitTerminalFailure(
            rootRuntime,
            context,
            services,
            runId,
            { code, message: publicEvaluatorFailureMessage(code) },
          );
          return;
        }
        if (evalResult.runId !== runId || evalResult.invocationId !== invocationId) {
          await commitTerminalFailure(
            rootRuntime,
            context,
            services,
            runId,
            failure("invalid_result", "evaluator reply identity does not match the invocation"),
          );
          return;
        }
        if (evalResult.runtimeVersion !== services.engineVersions.runtime) {
          await commitSuspend(
            rootRuntime,
            context,
            services,
            runId,
            "version_incompatible: the evaluator runtime does not match the engine runtime",
            "version_incompatible",
            { version: 1, phase: "evaluate", step },
          );
          return;
        }
        try {
          validateReplayOutcome(evalResult.outcome);
        } catch (error) {
          const code =
            isArgosV2Error(error) && error.code === "nondeterministic_workflow"
              ? "nondeterministic_workflow"
              : "invalid_result";
          await commitTerminalFailure(
            rootRuntime,
            context,
            services,
            runId,
            failure(
              code,
              code === "nondeterministic_workflow"
                ? publicEvaluatorFailureMessage(code)
                : "evaluator outcome is invalid",
            ),
          );
          return;
        }
        const validatedResult = validateEvaluatorOutcome(
          evalResult.outcome,
          docs.history,
          invocationId,
          runId,
          limits,
        );
        if (!validatedResult.ok) {
          await commitTerminalFailure(rootRuntime, context, services, runId, validatedResult.failure);
          return;
        }
        const validated = validatedResult.validated;
        if (validated.kind === "fatal") {
          await commitTerminalFailure(
            rootRuntime,
            context,
            services,
            runId,
            validated.failure ?? failure("workflow_error", "workflow failed"),
          );
          return;
        }
        if (validated.kind === "operation_failure") {
          await commitTerminalFailure(
            rootRuntime,
            context,
            services,
            runId,
            validated.failure ?? failure("operation_failed", "operation failed"),
          );
          return;
        }
        if (validated.kind === "complete") {
          await commitTerminalComplete(
            rootRuntime,
            context,
            services,
            runId,
            validated.result as JsonValue,
          );
          return;
        }
        const commands = validated.commands ?? [];
        const pendingKeys = validated.pendingKeys ?? [];
        if (commands.length > 0 && typeof docs.run.continueFrom === "string") {
          const oldRunId = docs.run.continueFrom;
          const oldHistoryRaw = await rootRuntime.snapshot(HistoryDocumentFamily, oldRunId, context);
          const oldRunRaw = await rootRuntime.snapshot(RunDocumentFamily, oldRunId, context);
          let oldHistory: V2HistoryDocumentValue | undefined;
          let oldRun: RunDocumentValue | undefined;
          try {
            if (
              oldHistoryRaw !== undefined &&
              (oldHistoryRaw as unknown as V2HistoryDocumentValue).runId === oldRunId
            ) {
              oldHistory = validateHistoryDocument(
                JSON.parse(JSON.stringify(oldHistoryRaw)) as unknown,
                oldRunId,
              );
            }
            if (oldRunRaw !== undefined) {
              oldRun = validateRunDoc(
                JSON.parse(JSON.stringify(oldRunRaw)) as unknown,
                oldRunId,
              );
            }
          } catch {
            oldHistory = undefined;
            oldRun = undefined;
          }
          if (oldHistory === undefined || oldRun === undefined) {
            await commitTerminalFailure(
              rootRuntime,
              context,
              services,
              runId,
              failure("invalid_run_state", "the continued-from source history is missing or invalid"),
            );
            return;
          }
          const copyCandidates = await selectContinuationCopies(
            commands,
            docs.history,
            oldHistory,
            oldRun.policy as PolicySnapshotValue,
            docs.run.policy as PolicySnapshotValue,
            oldRunId,
            rootRuntime,
            context,
          );
          if (copyCandidates.length > 0) {
            const preAuthorization = await services.dispatchAuthorization(
              docs.run,
              docs.history,
              copyCandidates.map((candidate) => candidate.command),
            );
            if (preAuthorization.ok) {
              const preFiltered = copyCandidates.filter((candidate, index) => {
                const authorization = preAuthorization.authorizations[index];
                return (
                  authorization !== undefined &&
                  copyAuthorizationMatches(candidate, authorization) &&
                  copyResultMatchesLimits(candidate, authorization.limits.maxResultBytes)
                );
              });
              if (preFiltered.length > 0) {
                await rootRuntime.commit(async (tx: Tx) => {
                  const drafts = await loadDraftDocs(tx, runId);
                  validateDraftDocs(drafts, runId);
                  if (isTerminalStatus(drafts.history.status) || drafts.history.fence.cancelled) {
                    return responselessAbort();
                  }
                  const commitNow = services.now();
                  const baseLimits = limitsForRun(drafts.run);
                  const failTerminalDispatch = async (
                    fail: Failure,
                    limits: V2PolicyLimits,
                  ): Promise<NextTaskState<V2RootCheckpoint, V2RootTaskResult>> => {
                    appendStartedEvent(drafts.history, drafts.events, commitNow, limits);
                    markRunFailed(drafts.history, drafts.run, drafts.events, fail, commitNow, limits);
                    await signalPendingWaitStop(tx, drafts.history);
                    await releaseTerminalActiveWorkers(tx, drafts.history);
                    return terminalOutcomeFromHistory(drafts.history);
                  };
                  if (deadlineElapsed(drafts.history, commitNow)) {
                    return await failTerminalDispatch(
                      { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
                      baseLimits,
                    );
                  }
                  if (evaluationHistorySignature(drafts.history) !== evaluatedHistorySignature) {
                    return {
                      status: "running",
                      checkpoint: { version: 1, phase: "evaluate", step: step + 1 },
                    };
                  }
                  const existingFrontier = await inspectWaitFrontier(tx, drafts.history);
                  if (existingFrontier.pendingTerminal) {
                    return {
                      status: "running",
                      checkpoint: { version: 1, phase: "settle", step },
                    };
                  }
                  const freshHistory = validateHistoryDocument(
                    JSON.parse(JSON.stringify(drafts.history)) as unknown,
                    runId,
                  );
                  const stillValid: ContinuationCopyCandidate[] = [];
                  const plannedOrdinals = new Map<string, number>();
                  for (const candidate of preFiltered) {
                    const command = candidate.command;
                    const key = operationKey(command);
                    const branchCount = freshHistory.entries.filter(
                      (entry) => entry.branchPath === command.branchPath,
                    ).length;
                    const nextOrdinal = plannedOrdinals.get(command.branchPath) ?? branchCount;
                    const branchError = checkBranchInHistory(freshHistory, command.branchPath);
                    const digestMatches =
                      canonicalJsonDigest(command.args, { maxDepth: JSON_MAX_DEPTH }) ===
                        command.argDigest &&
                      (command.kind === "agent"
                        ? schemaDigest(command.schema) === command.schemaDigest
                        : command.schemaDigest === null);
                    if (
                      command.runId !== runId ||
                      command.invocationId !== invocationId ||
                      command.ordinal !== nextOrdinal ||
                      !digestMatches ||
                      branchError !== null ||
                      freshHistory.entries.some((entry) => entry.key === key)
                    ) {
                      return await failTerminalDispatch(
                        {
                          code: "nondeterministic_workflow",
                          message:
                            branchError ??
                            "copied command frontier or digest does not match its committed history",
                        },
                        baseLimits,
                      );
                    }
                    if (!branchPrefixCopied(freshHistory, command.branchPath)) continue;
                    plannedOrdinals.set(command.branchPath, nextOrdinal + 1);
                    stillValid.push(candidate);
                  }
                  if (stillValid.length === 0) {
                    return {
                      status: "running",
                      checkpoint: { version: 1, phase: "evaluate", step: step + 1 },
                    };
                  }
                  const authorizationResult = await services.dispatchAuthorization(
                    drafts.run,
                    freshHistory,
                    stillValid.map((candidate) => candidate.command),
                  );
                  if (!authorizationResult.ok) {
                    if ("suspend" in authorizationResult) {
                      appendStartedEvent(drafts.history, drafts.events, commitNow, baseLimits);
                      markRunSuspended(
                        drafts.history,
                        drafts.run,
                        drafts.events,
                        authorizationResult.suspend,
                        commitNow,
                        baseLimits,
                      );
                      return {
                        status: "sleeping",
                        signals: [V2_ROOT_RESUME_SIGNAL.key(runId)],
                        checkpoint: { version: 1, phase: "evaluate", step },
                      };
                    }
                    return await failTerminalDispatch(
                      validatedFailure(authorizationResult.fatal, "dispatch authorization failed"),
                      baseLimits,
                    );
                  }
                  if (authorizationResult.authorizations.length !== stillValid.length) {
                    return await failTerminalDispatch(
                      { code: "internal_error", message: "dispatch authorization count mismatch" },
                      baseLimits,
                    );
                  }
                  const authorized: Array<{
                    readonly candidate: ContinuationCopyCandidate;
                    readonly authorization: V2DispatchAuthorizationEntry;
                  }> = [];
                  for (let index = 0; index < stillValid.length; index += 1) {
                    const candidate = stillValid[index] as ContinuationCopyCandidate;
                    const authorization = authorizationResult.authorizations[index] as
                      | V2DispatchAuthorizationEntry
                      | undefined;
                    if (authorization === undefined) continue;
                    if (!copyAuthorizationMatches(candidate, authorization)) continue;
                    if (
                      !copyResultMatchesLimits(
                        candidate,
                        authorization.limits.maxResultBytes,
                      )
                    ) {
                      continue;
                    }
                    authorized.push({ candidate, authorization });
                  }
                  if (authorized.length === 0) {
                    return {
                      status: "running",
                      checkpoint: { version: 1, phase: "evaluate", step: step + 1 },
                    };
                  }
                  const newGateDrafts = new Map<
                    string,
                    { readonly draft: GateDocumentValue; readonly value: GateDocumentValue }
                  >();
                  for (const { candidate } of authorized) {
                    if (candidate.command.kind !== "gate") continue;
                    const key = operationKey(candidate.command);
                    const gateId = gateIdForOperation(key);
                    const gateDraft = (await tx.doc(
                      GateDocumentFamily,
                      gateDocumentKey(runId, gateId),
                      emptyGateDocSeed(),
                    )) as unknown as GateDocumentValue;
                    if (gateDraft.runId !== "" || gateDraft.gateId !== "") {
                      return await failTerminalDispatch(
                        { code: "invalid_run_state", message: "copied gate document already exists" },
                        baseLimits,
                      );
                    }
                    const oldGateDoc = candidate.oldGateDoc;
                    if (oldGateDoc === undefined) {
                      return await failTerminalDispatch(
                        { code: "invalid_run_state", message: "copied gate document is missing" },
                        baseLimits,
                      );
                    }
                    let value: GateDocumentValue;
                    try {
                      value = validateGateDocument(
                        {
                          version: 1,
                          runId,
                          gateId,
                          operationKey: key,
                          invocationId,
                          branchPath: candidate.command.branchPath,
                          ordinal: candidate.command.ordinal,
                          question: candidate.command.args.question,
                          choices: [...candidate.command.args.choices],
                          status: "decided",
                          decision: oldGateDoc.decision,
                          comment: oldGateDoc.comment,
                          clientRequestId: null,
                          decidedAt: oldGateDoc.decidedAt,
                          decidedBy: oldGateDoc.decidedBy,
                          decidedVia: oldGateDoc.decidedVia,
                          createdAt: commitNow,
                        },
                        { runId, gateId },
                      );
                    } catch {
                      return await failTerminalDispatch(
                        { code: "invalid_run_state", message: "copied gate document is invalid" },
                        baseLimits,
                      );
                    }
                    newGateDrafts.set(key, { draft: gateDraft, value });
                  }
                  let reservations = { ...drafts.history.reservations };
                  const copiedEntries: V2HistoryEntryValue[] = [];
                  for (const { candidate, authorization } of authorized) {
                    const commandLimits = authorization.limits;
                    if (reservations.operations + 1 > commandLimits.maxOperations) {
                      return await failTerminalDispatch(
                        {
                          code: "operation_limit",
                          message: `run operation limit ${String(commandLimits.maxOperations)} reached`,
                        },
                        commandLimits,
                      );
                    }
                    const isWorker =
                      candidate.command.kind === "agent" || candidate.command.kind === "exec";
                    if (isWorker) {
                      const attemptCap =
                        commandLimits.maxAttemptsPerCall *
                        Math.max(1, commandLimits.maxOperations);
                      if (reservations.attempts + 1 > attemptCap) {
                        return await failTerminalDispatch(
                          { code: "attempt_limit", message: "run attempt budget is exhausted" },
                          commandLimits,
                        );
                      }
                    }
                    reservations = {
                      ...reservations,
                      operations: reservations.operations + 1,
                      ...(isWorker
                        ? {
                            workers: reservations.workers + 1,
                            attempts: reservations.attempts + 1,
                          }
                        : {}),
                    };
                    let entry: V2HistoryEntryValue;
                    try {
                      entry = buildCopiedHistoryEntry({
                        runId,
                        invocationId,
                        oldRunId,
                        command: candidate.command,
                        oldEntry: candidate.oldEntry,
                        authorization,
                      });
                    } catch {
                      return await failTerminalDispatch(
                        {
                          code: "invalid_run_state",
                          message: "copied operation authorization is invalid",
                        },
                        baseLimits,
                      );
                    }
                    copiedEntries.push(entry);
                  }
                  const tentativeEntries = [...drafts.history.entries, ...copiedEntries];
                  const plannedDeadline = plannedDeadlineState(
                    drafts.history,
                    tentativeEntries,
                    commitNow,
                  );
                  const pendingEntries = drafts.history.entries.filter(
                    (entry) => entry.status === "pending",
                  );
                  const tentativeHistory: V2HistoryDocumentValue = {
                    ...(JSON.parse(JSON.stringify(drafts.history)) as V2HistoryDocumentValue),
                    status:
                      drafts.history.status === "suspended"
                        ? "suspended"
                        : pendingEntries.length > 0
                          ? deriveActiveRunStatus({
                              ...(JSON.parse(
                                JSON.stringify(drafts.history),
                              ) as V2HistoryDocumentValue),
                              entries: tentativeEntries,
                            })
                          : "running",
                    cursor: drafts.history.cursor + (drafts.history.started ? 0 : 1),
                    updatedAt: commitNow,
                    deadlineAt: plannedDeadline.deadlineAt,
                    ...(plannedDeadline.deadlinePausedAt === undefined
                      ? {}
                      : { deadlinePausedAt: plannedDeadline.deadlinePausedAt }),
                    entries: tentativeEntries,
                    reservations,
                  };
                  if (plannedDeadline.deadlinePausedAt === undefined) {
                    delete (tentativeHistory as { deadlinePausedAt?: number }).deadlinePausedAt;
                  }
                  try {
                    validateHistoryDocument(
                      JSON.parse(JSON.stringify(tentativeHistory)) as unknown,
                      runId,
                    );
                  } catch {
                    return await failTerminalDispatch(
                      { code: "invalid_run_state", message: "copied operation history is invalid" },
                      baseLimits,
                    );
                  }
                  const effectiveLimits =
                    authorized[0]?.authorization.limits ?? baseLimits;
                  let tentativeBytes: number;
                  try {
                    tentativeBytes = historyDocumentBytes(tentativeHistory);
                  } catch {
                    return await failTerminalDispatch(
                      { code: "invalid_run_state", message: "copied operation history is not finite JSON" },
                      effectiveLimits,
                    );
                  }
                  const replayFailure = checkReplayCapacity(tentativeBytes, effectiveLimits, false);
                  if (replayFailure !== null) {
                    return await failTerminalDispatch(replayFailure, effectiveLimits);
                  }
                  const wasDeadlinePaused = drafts.history.deadlinePausedAt !== undefined;
                  applyDeadlineState(drafts.history, drafts.run, plannedDeadline);
                  if (!wasDeadlinePaused && plannedDeadline.deadlinePausedAt !== undefined) {
                    await signalPendingGatePause(tx, drafts.history);
                  }
                  appendStartedEvent(drafts.history, drafts.events, commitNow, effectiveLimits);
                  for (const entry of copiedEntries) drafts.history.entries.push(entry);
                  drafts.history.reservations = reservations;
                  for (const entry of newGateDrafts.values()) {
                    Object.assign(entry.draft, entry.value, { choices: [...entry.value.choices] });
                  }
                  if (drafts.history.status !== "suspended") {
                    drafts.history.status =
                      pendingEntries.length > 0
                        ? deriveActiveRunStatus(drafts.history)
                        : "running";
                  }
                  drafts.history.updatedAt = commitNow;
                  drafts.run.status = drafts.history.status;
                  drafts.run.updatedAt = commitNow;
                  projectHistoryOntoRun(drafts.history, drafts.run);
                  drafts.run.cursor = drafts.history.cursor;
                  if (pendingEntries.length > 0 && drafts.history.status === "suspended") {
                    const pendingIds = drafts.history.entries
                      .filter(
                        (entry) => entry.status === "pending" && entry.childTaskId !== null,
                      )
                      .map((entry) => Number(entry.childTaskId))
                      .filter(
                        (id): id is number => Number.isInteger(id) && id > 0,
                      ) as TaskId<V2OperationTaskResult>[];
                    return {
                      status: "waiting",
                      on: unionWaitIds(pendingIds, existingFrontier.settledWaitLiveIds),
                      policy: "any",
                      checkpoint: { version: 1, phase: "settle", step: step + 1 },
                    };
                  }
                  return {
                    status: "running",
                    checkpoint: { version: 1, phase: "evaluate", step: step + 1 },
                  };
                }, context);
                services.notifyWorkChanged?.();
                return;
              }
            }
          }
        }
        if (commands.length === 0) {
          const pendingEntries = docs.history.entries.filter(
            (entry) =>
              entry.status === "pending" &&
              entry.childTaskId !== null &&
              (pendingKeys.length === 0 || pendingKeys.includes(entry.key)),
          );
          if (pendingEntries.length === 0) {
            await commitTerminalFailure(
              rootRuntime,
              context,
              services,
              runId,
              failure("nondeterministic_workflow", "blocked outcome has neither commands nor pending history"),
            );
            return;
          }
          await rootRuntime.commit(async (tx: Tx) => {
            const drafts = await loadDraftDocs(tx, runId);
            validateDraftDocs(drafts, runId);
            if (isTerminalStatus(drafts.history.status) || drafts.history.fence.cancelled) {
              return responselessAbort();
            }
            const commitNow = services.now();
            const commitLimits = limitsForRun(drafts.run);
            if (deadlineElapsed(drafts.history, commitNow)) {
              appendStartedEvent(drafts.history, drafts.events, commitNow, commitLimits);
              markRunFailed(
                drafts.history,
                drafts.run,
                drafts.events,
                { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
                commitNow,
                commitLimits,
              );
            await signalPendingWaitStop(tx, drafts.history);
              await releaseTerminalActiveWorkers(tx, drafts.history);
              return terminalOutcomeFromHistory(drafts.history);
            }
            if (evaluationHistorySignature(drafts.history) !== evaluatedHistorySignature) {
              return {
                status: "running",
                checkpoint: { version: 1, phase: "evaluate", step },
              };
            }
            const frontier = await inspectWaitFrontier(tx, drafts.history);
            if (frontier.pendingTerminal) {
              return {
                status: "running",
                checkpoint: { version: 1, phase: "settle", step },
              };
            }
            const on = unionWaitIds(
              pendingEntries
                .map((entry) => Number(entry.childTaskId))
                .filter((id): id is number => Number.isInteger(id) && id > 0) as TaskId<V2OperationTaskResult>[],
              frontier.settledWaitLiveIds,
            );
            if (on.length === 0) {
              return responselessAbort();
            }
            if (drafts.history.status === "suspended") {
              return {
                status: "waiting",
                on,
                policy: "any",
                checkpoint: { version: 1, phase: "settle", step: step + 1 },
              };
            }
            appendStartedEvent(drafts.history, drafts.events, commitNow, commitLimits);
            const nextStatus = deriveActiveRunStatus(drafts.history);
            const wasDeadlinePaused = drafts.history.deadlinePausedAt !== undefined;
            const deadlineState = reconcileDeadlinePause(drafts.history, drafts.run, commitNow);
            if (!wasDeadlinePaused && deadlineState.deadlinePausedAt !== undefined) {
              await signalPendingGatePause(tx, drafts.history);
            }
            drafts.history.status = nextStatus;
            drafts.history.updatedAt = commitNow;
            drafts.run.status = nextStatus;
            drafts.run.updatedAt = commitNow;
            drafts.run.cursor = drafts.history.cursor;
            return {
              status: "waiting",
              on,
              policy: "any",
              checkpoint: { version: 1, phase: "settle", step: step + 1 },
            };
          }, context);
          services.notifyWorkChanged?.();
          return;
        }

        const operationKeys = commands.map((command) => operationKey(command));
        if (services.hooks?.beforeIntent !== undefined) {
          await services.hooks.beforeIntent({ runId, operationKeys });
        }
        let created = false;
        let suspendedDuringDispatch = false;
        let terminalDuringDispatch = false;
        let admittedOperationKeys: string[] = [];
        await rootRuntime.commit(async (tx: Tx) => {
          const drafts = await loadDraftDocs(tx, runId);
          validateDraftDocs(drafts, runId);
          if (isTerminalStatus(drafts.history.status) || drafts.history.fence.cancelled) {
            return responselessAbort();
          }
          const commitNow = services.now();
          const baseLimits = limitsForRun(drafts.run);
          const failTerminalDispatch = async (
            fail: Failure,
            limits: V2PolicyLimits,
          ): Promise<NextTaskState<V2RootCheckpoint, V2RootTaskResult>> => {
            appendStartedEvent(drafts.history, drafts.events, commitNow, limits);
            markRunFailed(drafts.history, drafts.run, drafts.events, fail, commitNow, limits);
            await signalPendingWaitStop(tx, drafts.history);
            await releaseTerminalActiveWorkers(tx, drafts.history);
            terminalDuringDispatch = true;
            return terminalOutcomeFromHistory(drafts.history);
          };
          if (deadlineElapsed(drafts.history, commitNow)) {
            return await failTerminalDispatch(
              { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
              baseLimits,
            );
          }
          if (evaluationHistorySignature(drafts.history) !== evaluatedHistorySignature) {
            return {
              status: "running",
              checkpoint: { version: 1, phase: "evaluate", step: step + 1 },
            };
          }
          const existingFrontier = await inspectWaitFrontier(tx, drafts.history);
          if (existingFrontier.pendingTerminal) {
            return {
              status: "running",
              checkpoint: { version: 1, phase: "settle", step },
            };
          }
          const freshHistory = validateHistoryDocument(
            JSON.parse(JSON.stringify(drafts.history)) as unknown,
            runId,
          );
          for (const command of commands) {
            const key = operationKey(command);
            const branchError = checkBranchInHistory(freshHistory, command.branchPath);
            const nextOrdinal = freshHistory.entries.filter(
              (entry) => entry.branchPath === command.branchPath,
            ).length;
            const digestMatches =
              canonicalJsonDigest(command.args, { maxDepth: JSON_MAX_DEPTH }) === command.argDigest &&
              (command.kind === "agent"
                ? schemaDigest(command.schema) === command.schemaDigest
                : command.schemaDigest === null);
            if (
              command.runId !== runId ||
              command.invocationId !== invocationId ||
              command.ordinal !== nextOrdinal ||
              !digestMatches ||
              branchError !== null
            ) {
              return await failTerminalDispatch(
                {
                  code: "nondeterministic_workflow",
                  message:
                    branchError ??
                    "command frontier or digest does not match its committed history",
                },
                baseLimits,
              );
            }
            if (freshHistory.entries.some((entry) => entry.key === key)) {
              return await failTerminalDispatch(
                {
                  code: "nondeterministic_workflow",
                  message: `command already exists in history: ${key}`,
                },
                baseLimits,
              );
            }
          }
          const authorizationResult = await services.dispatchAuthorization(
            drafts.run,
            freshHistory,
            commands,
          );
          if (!authorizationResult.ok) {
            if ("suspend" in authorizationResult) {
              appendStartedEvent(drafts.history, drafts.events, commitNow, baseLimits);
              markRunSuspended(
                drafts.history,
                drafts.run,
                drafts.events,
                authorizationResult.suspend,
                commitNow,
                baseLimits,
              );
              suspendedDuringDispatch = true;
              return {
                status: "sleeping",
                signals: [V2_ROOT_RESUME_SIGNAL.key(runId)],
                checkpoint: { version: 1, phase: "evaluate", step },
              };
            }
            return await failTerminalDispatch(
              validatedFailure(authorizationResult.fatal, "dispatch authorization failed"),
              baseLimits,
            );
          }
          const authorizations = authorizationResult.authorizations;
          if (authorizations.length !== commands.length) {
            return await failTerminalDispatch(
              { code: "internal_error", message: "dispatch authorization count mismatch" },
              baseLimits,
            );
          }
          const effectiveLimits = authorizations[0]?.limits ?? baseLimits;
          let reservations = { ...drafts.history.reservations };
          let homeActive = await homeCapacityActiveWorkers(tx);
          interface AdmittedCommand {
            readonly command: CommandEnvelope;
            readonly authorization: V2DispatchAuthorizationEntry;
            readonly maxActive?: number;
          }
          const admitted: AdmittedCommand[] = [];
          let admittedAgents = 0;
          let pendingGateCount = drafts.history.entries.filter(
            (entry) => entry.kind === "gate" && entry.status === "pending",
          ).length;
          for (let index = 0; index < commands.length; index += 1) {
            const command = commands[index] as CommandEnvelope;
            const authorization = authorizations[index] as V2DispatchAuthorizationEntry;
            const commandLimits = authorization.limits;
            if (command.kind === "parallel") {
              if (command.branchCount > commandLimits.maxFanout) {
                return await failTerminalDispatch(
                  {
                    code: "fanout_limit",
                    message: `parallel fanout ${String(command.branchCount)} exceeds ${String(commandLimits.maxFanout)}`,
                  },
                  commandLimits,
                );
              }
              if (command.concurrency > commandLimits.maxConcurrentWorkersPerRun) {
                return await failTerminalDispatch(
                  {
                    code: "worker_limit",
                    message: `parallel concurrency ${String(command.concurrency)} exceeds the frozen worker cap`,
                  },
                  commandLimits,
                );
              }
              const reservation = reserveParallelContainer(reservations, commandLimits);
              if (!reservation.ok) {
                return await failTerminalDispatch(reservation.failure, commandLimits);
              }
              reservations = reservation.reservations;
              admitted.push({ command, authorization });
              continue;
            }
            if (command.kind === "gate" || command.kind === "sleep") {
              const reservation = reserveWaitOperation(reservations, commandLimits);
              if (!reservation.ok) {
                return await failTerminalDispatch(reservation.failure, commandLimits);
              }
              if (command.kind === "gate") {
                pendingGateCount += 1;
                if (pendingGateCount > commandLimits.pendingGates) {
                  return await failTerminalDispatch(
                    {
                      code: "gate_limit",
                      message: `pending gate limit ${String(commandLimits.pendingGates)} reached`,
                    },
                    commandLimits,
                  );
                }
              }
              reservations = reservation.reservations;
              admitted.push({ command, authorization });
              continue;
            }
            const maxActive =
              authorization.exclusiveCheckout === true
                ? Math.max(1, commandLimits.maxConcurrentWorkersPerRun)
                : Math.max(
                    1,
                    Math.min(
                      commandLimits.maxConcurrentWorkersPerRun,
                      authorization.maxConcurrentWorkers ?? commandLimits.maxConcurrentWorkersPerRun,
                    ),
                  );
            if (reservations.operations + 1 > commandLimits.maxOperations) {
              return await failTerminalDispatch(
                {
                  code: "operation_limit",
                  message: `run operation limit ${String(commandLimits.maxOperations)} reached`,
                },
                commandLimits,
              );
            }
            const attemptCap = commandLimits.maxAttemptsPerCall * Math.max(1, commandLimits.maxOperations);
            if (reservations.attempts + admittedAgents + 1 > attemptCap) {
              return await failTerminalDispatch(
                { code: "attempt_limit", message: "run attempt budget is exhausted" },
                commandLimits,
              );
            }
            if (reservations.activeWorkers + admittedAgents + 1 > maxActive) break;
            const homeFailure = checkHomeWorkerCapacity(homeActive + admittedAgents, commandLimits);
            if (homeFailure !== null) {
              return await failTerminalDispatch(homeFailure, commandLimits);
            }
            reservations = { ...reservations, operations: reservations.operations + 1 };
            admittedAgents += 1;
            admitted.push({ command, authorization, maxActive });
          }
          admittedOperationKeys = admitted.map((entry) => operationKey(entry.command));
          if (admitted.length === 0) {
            const pendingIds = drafts.history.entries
              .filter((entry) => entry.status === "pending" && entry.childTaskId !== null)
              .map((entry) => Number(entry.childTaskId))
              .filter((id): id is number => Number.isInteger(id) && id > 0) as TaskId<V2OperationTaskResult>[];
            if (pendingIds.length === 0) {
              return await failTerminalDispatch(
                {
                  code: "invalid_run_state",
                  message: "deferred commands have no pending work to wait on",
                },
                effectiveLimits,
              );
            }
            if (drafts.history.status !== "suspended") {
              const nextStatus = deriveActiveRunStatus(drafts.history);
              drafts.history.status = nextStatus;
              drafts.history.updatedAt = commitNow;
              drafts.run.status = nextStatus;
              drafts.run.updatedAt = commitNow;
              drafts.run.cursor = drafts.history.cursor;
            }
            return {
              status: "waiting",
              on: unionWaitIds(pendingIds, existingFrontier.settledWaitLiveIds),
              policy: "any",
              checkpoint: { version: 1, phase: "settle", step: step + 1 },
            };
          }
          const wakeAtFor = (command: CommandEnvelope): number | null =>
            command.kind === "sleep" ? sleepWakeAtFor(commitNow, command.args.ms) : null;
          const gateIdFor = (command: CommandEnvelope): string | null =>
            command.kind === "gate" ? gateIdForOperation(operationKey(command)) : null;
          const placeholderEntries = admitted.map(({ command, authorization }) => {
            if (command.kind === "parallel") {
              return parallelContainerEntry(command, invocationId);
            }
            if (command.kind === "gate") {
              return gateHistoryEntry({
                command,
                invocationId,
                childTaskId: "99999999999999999999",
                gateId: gateIdFor(command) as string,
              });
            }
            if (command.kind === "sleep") {
              return sleepHistoryEntry({
                command,
                invocationId,
                childTaskId: "99999999999999999999",
                wakeAt: wakeAtFor(command) as number,
              });
            }
            return newOperationEntry(
              runId,
              command,
              invocationId,
              "99999999999999999999",
              authorization,
            );
          });
          const eventsNeeded =
            (drafts.history.started ? 0 : 1) +
            admitted.reduce(
              (count, { command }) => count + 1 + (command.kind === "gate" ? 1 : 0),
              0,
            );
          const tentativeEntries = [...drafts.history.entries, ...placeholderEntries];
          const plannedDeadline = plannedDeadlineState(drafts.history, tentativeEntries, commitNow);
          const tentativeStatus = (() => {
            const pending = tentativeEntries.filter((entry) => entry.status === "pending");
            if (pending.some((entry) => isWorkerOperationKind(entry.kind))) return "running";
            if (pending.some((entry) => entry.kind === "gate" || entry.kind === "sleep")) return "waiting";
            return "running";
          })();
          const tentativeHistory: V2HistoryDocumentValue = {
            version: 1,
            runId,
            status: drafts.history.status === "suspended" ? "suspended" : tentativeStatus,
            cursor: drafts.history.cursor + eventsNeeded,
            createdAt: drafts.history.createdAt,
            updatedAt: commitNow,
            deadlineAt: plannedDeadline.deadlineAt,
            ...(plannedDeadline.deadlinePausedAt === undefined
              ? {}
              : { deadlinePausedAt: plannedDeadline.deadlinePausedAt }),
            artifactDigest: drafts.history.artifactDigest,
            versions: { ...drafts.history.versions },
            started: true,
            entries: tentativeEntries,
            reservations,
            result: null,
            failure: null,
            fence: { cancelled: false, at: null },
            suspension: null,
            workerAttempts: drafts.history.workerAttempts,
            unresolvedWorkers: drafts.history.unresolvedWorkers,
          };
          let tentativeBytes: number;
          try {
            tentativeBytes = historyDocumentBytes(tentativeHistory);
          } catch {
            return await failTerminalDispatch(
              { code: "invalid_run_state", message: "projected history is not finite JSON" },
              effectiveLimits,
            );
          }
          const replayFailure = checkReplayCapacity(tentativeBytes, effectiveLimits, false);
          if (replayFailure !== null) {
            return await failTerminalDispatch(replayFailure, effectiveLimits);
          }
          const wasDeadlinePaused = drafts.history.deadlinePausedAt !== undefined;
          applyDeadlineState(drafts.history, drafts.run, plannedDeadline);
          if (!wasDeadlinePaused && plannedDeadline.deadlinePausedAt !== undefined) {
            await signalPendingGatePause(tx, drafts.history);
          }
          appendStartedEvent(drafts.history, drafts.events, commitNow, effectiveLimits);
          const childIds: Array<TaskId<V2OperationTaskResult> | null> = [];
          for (const { command } of admitted) {
            if (command.kind === "parallel") {
              childIds.push(null);
              continue;
            }
            const key = operationKey(command);
            const gateId = gateIdFor(command);
            const wakeAt = wakeAtFor(command);
            const childInput: V2OperationTaskInput = {
              runId,
              operationKey: key,
              branchPath: command.branchPath,
              ordinal: command.ordinal,
              kind: command.kind,
              attempt: isWorkerOperationKind(command.kind) ? 1 : 0,
              launchId: isWorkerOperationKind(command.kind) ? `${key}#1` : "",
              ...(gateId === null ? {} : { gateId }),
              ...(wakeAt === null ? {} : { wakeAt }),
            };
            const childId = await tx.createTask(childTask, childInput, {
              ownership: { kind: "task" as const, taskId: task.id },
            });
            childIds.push(childId as TaskId<V2OperationTaskResult>);
          }
          for (let index = 0; index < admitted.length; index += 1) {
            const { command, authorization } = admitted[index] as AdmittedCommand;
            const childId = childIds[index];
            let entry: V2HistoryEntryValue;
            if (command.kind === "parallel") {
              entry = parallelContainerEntry(command, invocationId);
            } else if (command.kind === "gate") {
              const gateId = gateIdFor(command) as string;
              const pendingDoc = pendingGateDocument(command, invocationId, commitNow);
              const gateDraft = await tx.doc(
                GateDocumentFamily,
                gateDocumentKey(runId, gateId),
                emptyGateDocSeed(),
              );
              if (gateDraft.runId !== "" || gateDraft.gateId !== "") {
                throw new ArgosV2Error("internal_error", "gate document already exists");
              }
              Object.assign(gateDraft, pendingDoc, { choices: [...pendingDoc.choices] });
              entry = gateHistoryEntry({
                command,
                invocationId,
                childTaskId: String(childId as TaskId<V2OperationTaskResult>),
                gateId,
              });
            } else if (command.kind === "sleep") {
              entry = sleepHistoryEntry({
                command,
                invocationId,
                childTaskId: String(childId as TaskId<V2OperationTaskResult>),
                wakeAt: wakeAtFor(command) as number,
              });
            } else {
              entry = newOperationEntry(
                runId,
                command,
                invocationId,
                String(childId as TaskId<V2OperationTaskResult>),
                authorization,
              );
            }
            drafts.history.entries.push(entry);
            appendRunEvent(
              drafts.history,
              drafts.events,
              {
                kind: "operation_intent",
                operationKey: entry.key,
                branchPath: entry.branchPath,
                ordinal: entry.ordinal,
                operationKind: entry.kind,
                ...(entry.kind === "exec"
                  ? { command: execCommandNameOfArgs(entry.args) as string }
                  : {}),
              },
              commitNow,
              effectiveLimits,
            );
            if (command.kind === "gate") {
              appendRunEvent(
                drafts.history,
                drafts.events,
                {
                  kind: "gate_pending",
                  gateId: entry.gateId as string,
                  operationKey: entry.key,
                },
                commitNow,
                effectiveLimits,
              );
            }
          }
          drafts.history.reservations = reservations;
          const runCheckout =
            drafts.run.checkout === undefined
              ? undefined
              : requireCheckoutIdentity(drafts.run.checkout, "run checkout identity");
          const queuedAgents: Array<{
            readonly command: Extract<CommandEnvelope, { readonly kind: "agent" | "exec" }>;
            readonly authorization: V2DispatchAuthorizationEntry;
            readonly entry: V2HistoryEntryValue;
            readonly maxActive: number;
          }> = [];
          for (const item of admitted) {
            if (!isWorkerOperationKind(item.command.kind)) continue;
            const entry = drafts.history.entries.find(
              (candidate) => candidate.key === operationKey(item.command),
            );
            if (entry === undefined) {
              return await failTerminalDispatch(
                { code: "internal_error", message: "worker operation entry was not committed" },
                effectiveLimits,
              );
            }
            const auth = item.authorization;
            if (!isAgentWriteMode(auth.workerWriteMode)) {
              return await failTerminalDispatch(
                { code: "invalid_run_state", message: "worker dispatch authorization is missing its resolved write mode" },
                effectiveLimits,
              );
            }
            const launchId = entry.launchIds[entry.launchIds.length - 1] as string;
            const authCheckout = auth.checkout ?? runCheckout;
            const checkoutKey = authCheckout?.key ?? drafts.run.projectRoot;
            const checkoutRootId = authCheckout?.rootId;
            await enqueueCheckoutRequest(tx, {
              runId,
              operationKey: entry.key,
              branchPath: entry.branchPath,
              ordinal: entry.ordinal,
              attempt: entry.attempt,
              checkoutKey,
              ...(checkoutRootId === undefined ? {} : { checkoutRootId }),
              mode: auth.workerWriteMode,
              exclusive: auth.exclusiveCheckout === true,
              maxActive: Math.max(1, item.maxActive ?? effectiveLimits.maxConcurrentWorkersPerRun),
              createdAt: commitNow,
              deadlineAt: drafts.history.deadlineAt,
            });
            queuedAgents.push({
              command: item.command as Extract<CommandEnvelope, { readonly kind: "agent" | "exec" }>,
              authorization: auth,
              entry,
              maxActive: Math.max(1, item.maxActive ?? effectiveLimits.maxConcurrentWorkersPerRun),
            });
          }
          const submitted = drafts.run.submittedOptions;
          const requireCostCap =
            typeof submitted === "object" &&
            submitted !== null &&
            !Array.isArray(submitted) &&
            (submitted as Record<string, unknown>)["requireCostCap"] === true;
          for (const item of queuedAgents) {
            const entry = item.entry;
            const auth = item.authorization;
            const authCheckout = auth.checkout ?? runCheckout;
            if (auth.attemptCapable === true && authCheckout === undefined) continue;
            if (!isAgentWriteMode(auth.workerWriteMode)) continue;
            const authProjectRoot = auth.projectRoot ?? drafts.run.projectRoot;
            const authProjectMatchedRoot = auth.projectMatchedRoot ?? drafts.run.projectMatchedRoot;
            const checkoutKey = authCheckout?.key ?? drafts.run.projectRoot;
            const checkoutRootId = authCheckout?.rootId;
            const launchId = entry.launchIds[entry.launchIds.length - 1] as string;
            const labels = deriveWorkerLabels({
              runId,
              operationKey: entry.key,
              attempt: entry.attempt,
              launchId,
              executor: auth.executor as WorkerAttemptIdentity["executor"],
              target: auth.target,
              projectRoot: authProjectRoot,
              workerWriteMode: auth.workerWriteMode,
            });
            const name = deriveWorkerName(launchId);
            let attemptRequest: (WorkerAttemptIdentity & { readonly checkout: CheckoutIdentitySnapshot }) | null = null;
            if (auth.attemptCapable === true && authCheckout !== undefined) {
              let schema: SchemaDescriptor;
              if (entry.kind === "exec") {
                schema = EXEC_RESULT_SCHEMA;
              } else {
                const storedSchema = storedSchemaDescriptor(entry.schema);
                if (storedSchema === null) {
                  return await failTerminalDispatch(
                    { code: "invalid_run_state", message: "agent operation intent has no schema" },
                    effectiveLimits,
                  );
                }
                schema = storedSchema;
              }
              attemptRequest = {
                runId,
                operationKey: entry.key,
                invocationId: entry.invocationId,
                branchPath: entry.branchPath,
                ordinal: entry.ordinal,
                kind: entry.kind,
                attempt: entry.attempt,
                launchId,
                executor: auth.executor as WorkerAttemptIdentity["executor"],
                target: auth.target,
                role: auth.role,
                args: entry.args,
                schema,
                argDigest: entry.argDigest,
                schemaDigest: entry.kind === "exec" ? schemaDigest(EXEC_RESULT_SCHEMA) : (entry.schemaDigest ?? ""),
                projectRoot: authProjectRoot,
                projectMatchedRoot: authProjectMatchedRoot,
                checkout: copyCheckoutIdentity(authCheckout),
                workerWriteMode: auth.workerWriteMode,
                exclusiveCheckout: auth.exclusiveCheckout === true,
                limits: auth.limits,
                deadlineAt: drafts.history.deadlineAt,
                requireCostCap,
                name,
                labels,
              };
            }
            const admittedCheckout = await admitCheckoutRequest(tx, {
              runId,
              operationKey: entry.key,
              branchPath: entry.branchPath,
              ordinal: entry.ordinal,
              attempt: entry.attempt,
              launchId,
              checkoutKey,
              ...(checkoutRootId === undefined ? {} : { checkoutRootId }),
              mode: auth.workerWriteMode,
              exclusive: auth.exclusiveCheckout === true,
              maxActive: item.maxActive,
              limits: auth.limits,
              now: commitNow,
              deadlineAt: drafts.history.deadlineAt,
              name,
              labels,
              route: auth.routingDigest ?? null,
              history: drafts.history,
              entry,
              allowEnqueue: true,
            });
            if (admittedCheckout.kind === "fatal") {
              return await failTerminalDispatch(admittedCheckout.failure, effectiveLimits);
            }
            if (admittedCheckout.kind === "waiting") continue;
            if (attemptRequest !== null) {
              recordWorkerAttemptIntent(drafts.history, attemptRequest, commitNow, {
                generation: admittedCheckout.generation,
                routingDigest: auth.routingDigest ?? null,
                exclusiveCheckout: auth.exclusiveCheckout === true,
                checkoutHeld: true,
              });
            }
          }
          drafts.history.started = true;
          drafts.history.updatedAt = commitNow;
          const pendingAfter = drafts.history.entries
            .filter((entry) => entry.status === "pending" && entry.childTaskId !== null)
            .map((entry) => Number(entry.childTaskId))
            .filter((id): id is number => Number.isInteger(id) && id > 0) as TaskId<V2OperationTaskResult>[];
          if (pendingAfter.length > 0) {
            drafts.history.status =
              drafts.history.status === "suspended"
                ? "suspended"
                : deriveActiveRunStatus(drafts.history);
            drafts.run.status = drafts.history.status;
            drafts.run.updatedAt = commitNow;
            projectHistoryOntoRun(drafts.history, drafts.run);
            drafts.run.cursor = drafts.history.cursor;
            created = true;
            return {
              status: "waiting",
              on: unionWaitIds(pendingAfter, existingFrontier.settledWaitLiveIds),
              policy: "any",
              checkpoint: { version: 1, phase: "settle", step: step + 1 },
            };
          }
          drafts.history.status = "running";
          drafts.run.status = "running";
          drafts.run.updatedAt = commitNow;
          projectHistoryOntoRun(drafts.history, drafts.run);
          drafts.run.cursor = drafts.history.cursor;
          created = true;
          return {
            status: "running",
            checkpoint: { version: 1, phase: "evaluate", step: step + 1 },
          };
        }, context);
        services.notifyWorkChanged?.();
        if (suspendedDuringDispatch || terminalDuringDispatch) return;
        if (created && services.hooks?.afterIntent !== undefined) {
          await services.hooks.afterIntent({
            runId,
            operationKeys: admittedOperationKeys.length > 0 ? admittedOperationKeys : operationKeys,
          });
        }
      },

      settle: async (task, runtime, context) => {
        const runId = task.input.runId;
        const checkpoint = task.state.checkpoint as V2RootCheckpoint;
        const step = checkpoint.phase === "settle" ? checkpoint.step : checkpoint.step;
        const rootRuntime = runtime as RootRuntime;
        const docs = await snapshotRootDocs(rootRuntime, runId, context);
        if (isTerminalStatus(docs.history.status) || docs.history.fence.cancelled) {
          await rootRuntime.commit(() => responselessAbort(), context);
          return;
        }
        const now = services.now();
        if (deadlineElapsed(docs.history, now)) {
          await commitTerminalFailure(rootRuntime, context, services, runId, {
            code: "run_deadline_exceeded",
            message: "the run deadline elapsed",
          });
          return;
        }
        const pendingEntries = docs.history.entries.filter(
          (entry) => entry.status === "pending" && entry.childTaskId !== null,
        );
        if (pendingEntries.length === 0) {
          await rootRuntime.commit(async (tx: Tx) => {
            const drafts = await loadDraftDocs(tx, runId);
            validateDraftDocs(drafts, runId);
            if (isTerminalStatus(drafts.history.status) || drafts.history.fence.cancelled) {
              return responselessAbort();
            }
            const commitNow = services.now();
            if (drafts.history.status !== "suspended") {
              drafts.history.status = "running";
              drafts.history.updatedAt = commitNow;
              drafts.run.status = "running";
              drafts.run.updatedAt = commitNow;
            }
            return {
              status: "running",
              checkpoint: { version: 1, phase: "evaluate", step },
            };
          }, context);
          services.notifyWorkChanged?.();
          return;
        }
        const terminalEntries: V2HistoryEntryValue[] = [];
        const terminalIds: TaskId<V2OperationTaskResult>[] = [];
        for (const entry of pendingEntries) {
          const childId = Number(entry.childTaskId) as TaskId<V2OperationTaskResult>;
          const record = await rootRuntime.getTask(childId, context);
          if (record === undefined) {
            await commitTerminalFailure(
              rootRuntime,
              context,
              services,
              runId,
              failure("invalid_run_state", "a pending operation child task is missing"),
            );
            return;
          }
          if (record.state.status === "terminal") {
            terminalEntries.push(entry);
            terminalIds.push(childId);
          }
        }
        let settledWaitReady = false;
        for (const entry of docs.history.entries) {
          if (entry.status !== "settled" || entry.childTaskId === null) continue;
          if (entry.kind !== "gate" && entry.kind !== "sleep") continue;
          const numeric = Number(entry.childTaskId);
          if (!Number.isInteger(numeric) || numeric <= 0) continue;
          const record = await rootRuntime.getTask(
            numeric as TaskId<V2OperationTaskResult>,
            context,
          );
          if (record !== undefined && record.state.status === "terminal") {
            settledWaitReady = true;
            break;
          }
        }
        if (terminalIds.length === 0) {
          await rootRuntime.commit(async (tx: Tx) => {
            const drafts = await loadDraftDocs(tx, runId);
            validateDraftDocs(drafts, runId);
            if (isTerminalStatus(drafts.history.status) || drafts.history.fence.cancelled) {
              return responselessAbort();
            }
            const commitNow = services.now();
            const commitLimits = limitsForRun(drafts.run);
            if (deadlineElapsed(drafts.history, commitNow)) {
              appendStartedEvent(drafts.history, drafts.events, commitNow, commitLimits);
              markRunFailed(
                drafts.history,
                drafts.run,
                drafts.events,
                { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
                commitNow,
                commitLimits,
              );
            await signalPendingWaitStop(tx, drafts.history);
              await releaseTerminalActiveWorkers(tx, drafts.history);
              return terminalOutcomeFromHistory(drafts.history);
            }
            const frontier = await inspectWaitFrontier(tx, drafts.history);
            if (frontier.pendingTerminal) {
              return {
                status: "running",
                checkpoint: { version: 1, phase: "settle", step },
              };
            }
            if (settledWaitReady || frontier.settledWaitTerminal) {
              if (drafts.history.status !== "suspended") {
                const nextStatus = deriveActiveRunStatus(drafts.history);
                drafts.history.status = nextStatus === "waiting" ? "running" : nextStatus;
                drafts.history.updatedAt = commitNow;
                drafts.run.status = drafts.history.status;
                drafts.run.updatedAt = commitNow;
              }
              return {
                status: "running",
                checkpoint: { version: 1, phase: "evaluate", step },
              };
            }
            const on = unionWaitIds(frontier.pendingIds, frontier.settledWaitLiveIds);
            if (on.length === 0) {
              if (drafts.history.status !== "suspended") {
                drafts.history.status = "running";
                drafts.history.updatedAt = commitNow;
                drafts.run.status = "running";
                drafts.run.updatedAt = commitNow;
              }
              return {
                status: "running",
                checkpoint: { version: 1, phase: "evaluate", step },
              };
            }
            if (drafts.history.status !== "suspended") {
              const nextStatus = deriveActiveRunStatus(drafts.history);
              const wasDeadlinePaused = drafts.history.deadlinePausedAt !== undefined;
              const deadlineState = reconcileDeadlinePause(drafts.history, drafts.run, commitNow);
              if (!wasDeadlinePaused && deadlineState.deadlinePausedAt !== undefined) {
                await signalPendingGatePause(tx, drafts.history);
              }
              drafts.history.status = nextStatus;
              drafts.history.updatedAt = commitNow;
              drafts.run.status = nextStatus;
              drafts.run.updatedAt = commitNow;
            }
            return {
              status: "waiting",
              on,
              policy: "any",
              checkpoint: { version: 1, phase: "settle", step },
            };
          }, context);
          services.notifyWorkChanged?.();
          return;
        }
        const outcomes = await rootRuntime.outcomes(terminalIds, context);
        const outcomeByChild = new Map<string, TaskOutcome<V2OperationTaskResult>>();
        for (let index = 0; index < terminalIds.length; index += 1) {
          const outcome = outcomes[index];
          if (outcome !== undefined) outcomeByChild.set(String(terminalIds[index]), outcome);
        }
        const operationKeys = terminalEntries.map((entry) => entry.key);
        if (services.hooks?.beforeSettlement !== undefined) {
          await services.hooks.beforeSettlement({ runId, operationKeys });
        }
        let settledAnything = false;
        let settledKeys: string[] = [];
        await rootRuntime.commit(async (tx: Tx) => {
          const drafts = await loadDraftDocs(tx, runId);
          validateDraftDocs(drafts, runId);
          if (isTerminalStatus(drafts.history.status) || drafts.history.fence.cancelled) {
            return responselessAbort();
          }
          const commitNow = services.now();
          const limits = limitsForRun(drafts.run);
          if (deadlineElapsed(drafts.history, commitNow)) {
            markRunFailed(
              drafts.history,
              drafts.run,
              drafts.events,
              { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
              commitNow,
              limits,
            );
            await signalPendingWaitStop(tx, drafts.history);
            await releaseTerminalActiveWorkers(tx, drafts.history);
            return terminalOutcomeFromHistory(drafts.history);
          }
          interface SettlementUpdate {
            readonly entry: V2HistoryEntryValue;
            readonly status: "settled" | "failed";
            readonly result: JsonValue | null;
            readonly failure: Failure | null;
          }
          const updates: SettlementUpdate[] = [];
          for (const entry of drafts.history.entries) {
            if (entry.status !== "pending" || entry.childTaskId === null) continue;
            const outcome = outcomeByChild.get(entry.childTaskId);
            if (outcome === undefined) continue;
            const parsed = parseResultEnvelopeFromOutcome(outcome, entry, drafts.history);
            if (parsed.kind === "fatal") {
              markRunFailed(drafts.history, drafts.run, drafts.events, parsed.failure, commitNow, limits);
            await signalPendingWaitStop(tx, drafts.history);
              await releaseTerminalActiveWorkers(tx, drafts.history);
              return terminalOutcomeFromHistory(drafts.history);
            }
            if (parsed.kind === "settled") {
              updates.push({ entry, status: "settled", result: parsed.value, failure: null });
            } else {
              updates.push({ entry, status: "failed", result: null, failure: parsed.failure });
            }
          }
          if (updates.length === 0) {
            if (drafts.history.status !== "suspended") {
              const nextStatus = deriveActiveRunStatus(drafts.history);
              drafts.history.status = nextStatus;
              drafts.history.updatedAt = commitNow;
              drafts.run.status = nextStatus;
              drafts.run.updatedAt = commitNow;
              drafts.run.cursor = drafts.history.cursor;
            }
            return {
              status: "running",
              checkpoint: { version: 1, phase: "evaluate", step },
            };
          }
          const retryTargets: Array<{
            readonly operationKey: string;
            readonly launchId: string;
            readonly attempt: number;
          }> = [];
          for (const candidate of updates) {
            if (
              candidate.entry.kind !== "agent" ||
              isSessionAgentEntry(candidate.entry) ||
              candidate.status !== "failed" ||
              candidate.failure === null ||
              !isRecoverableOperationFailure(candidate.failure.code)
            ) {
              continue;
            }
            const latestLaunchId = candidate.entry.launchIds[candidate.entry.launchIds.length - 1];
            const attempt =
              latestLaunchId === undefined
                ? undefined
                : findWorkerAttempt(drafts.history, latestLaunchId);
            if (
              latestLaunchId !== undefined &&
              attempt !== undefined &&
              attempt.retryEligible &&
              attempt.phase === "failed" &&
              attempt.cleanup !== "unresolved"
            ) {
              retryTargets.push({
                operationKey: candidate.entry.key,
                launchId: latestLaunchId,
                attempt: candidate.entry.attempt,
              });
            }
          }
          const retryKeys = new Set(retryTargets.map((target) => target.operationKey));
          const processed = updates.filter((update) => !retryKeys.has(update.entry.key));
          if (processed.length === 0 && retryTargets.length > 0) {
            return {
              status: "running",
              checkpoint: {
                version: 1,
                phase: "retry",
                step,
                targets: retryTargets,
              },
            };
          }
          const eventsNeeded = processed.length;
          const releasesReservation = (entry: V2HistoryEntryValue): boolean => {
            if (!isWorkerOperationKind(entry.kind)) return true;
            const launchId = entry.launchIds[entry.launchIds.length - 1];
            const attempt =
              launchId === undefined ? undefined : findWorkerAttempt(drafts.history, launchId);
            return attempt === undefined || attemptStopVerified(attempt);
          };
          const processedAgents = processed.filter(
            (update) => isWorkerOperationKind(update.entry.kind) && releasesReservation(update.entry),
          ).length;
          const tentativeReservations = { ...drafts.history.reservations };
          tentativeReservations.activeWorkers = Math.max(
            0,
            tentativeReservations.activeWorkers - processedAgents,
          );
          const tentativeEntries = drafts.history.entries.map((entry) => {
            const update = processed.find((candidate) => candidate.entry.key === entry.key);
            if (update === undefined) return entry;
            return {
              ...entry,
              status: update.status,
              result: update.result,
              failure: update.failure,
              reservationReleased: releasesReservation(entry) ? true : entry.reservationReleased,
            };
          });
          const plannedDeadline = plannedDeadlineState(drafts.history, tentativeEntries, commitNow);
          const tentativeHistory: V2HistoryDocumentValue = {
            ...(JSON.parse(JSON.stringify(drafts.history)) as V2HistoryDocumentValue),
            cursor: drafts.history.cursor + eventsNeeded,
            updatedAt: commitNow,
            deadlineAt: plannedDeadline.deadlineAt,
            ...(plannedDeadline.deadlinePausedAt === undefined
              ? {}
              : { deadlinePausedAt: plannedDeadline.deadlinePausedAt }),
            status:
              drafts.history.status === "suspended"
                ? "suspended"
                : deriveActiveRunStatus({
                    ...(JSON.parse(JSON.stringify(drafts.history)) as V2HistoryDocumentValue),
                    entries: tentativeEntries,
                  }),
            entries: tentativeEntries,
            reservations: tentativeReservations,
          };
          if (plannedDeadline.deadlinePausedAt === undefined) {
            delete (tentativeHistory as { deadlinePausedAt?: number }).deadlinePausedAt;
          }
          let tentativeBytes: number;
          try {
            tentativeBytes = historyDocumentBytes(tentativeHistory);
          } catch {
            markRunFailed(
              drafts.history,
              drafts.run,
              drafts.events,
              { code: "invalid_run_state", message: "projected history is not finite JSON" },
              commitNow,
              limits,
            );
            await signalPendingWaitStop(tx, drafts.history);
            await releaseTerminalActiveWorkers(tx, drafts.history, commitNow);
            return terminalOutcomeFromHistory(drafts.history);
          }
          const replayFailure = checkReplayCapacity(tentativeBytes, limits, false);
          if (replayFailure !== null) {
            markRunFailed(drafts.history, drafts.run, drafts.events, replayFailure, commitNow, limits);
            await signalPendingWaitStop(tx, drafts.history);
            await releaseTerminalActiveWorkers(tx, drafts.history, commitNow);
            return terminalOutcomeFromHistory(drafts.history);
          }
          const wasDeadlinePaused = drafts.history.deadlinePausedAt !== undefined;
          applyDeadlineState(drafts.history, drafts.run, plannedDeadline);
          if (!wasDeadlinePaused && plannedDeadline.deadlinePausedAt !== undefined) {
            await signalPendingGatePause(tx, drafts.history);
          }
          for (const update of processed) {
            update.entry.status = update.status;
            update.entry.result = update.result;
            update.entry.failure = update.failure;
            await releaseSettledEntryResources(tx, drafts.history, update.entry, commitNow);
            const latestLaunchId = update.entry.launchIds[update.entry.launchIds.length - 1];
            const settledAttempt =
              latestLaunchId === undefined
                ? undefined
                : findWorkerAttempt(drafts.history, latestLaunchId);
            const execEventBase =
              update.entry.kind === "exec"
                ? {
                    command: execCommandNameOfArgs(update.entry.args) as string,
                    ...(settledAttempt === undefined
                      ? {}
                      : {
                          startedAt: settledAttempt.startedAt,
                          durationMs: Math.max(0, commitNow - settledAttempt.startedAt),
                        }),
                  }
                : {};
            if (update.status === "settled") {
              const settledExitCode =
                update.entry.kind === "exec" && isPlainRecord(update.result)
                  ? (update.result["exitCode"] as number)
                  : undefined;
              appendRunEvent(
                drafts.history,
                drafts.events,
                {
                  kind: "operation_settled",
                  operationKey: update.entry.key,
                  operationKind: update.entry.kind,
                  attempt: isWorkerOperationKind(update.entry.kind) ? update.entry.attempt : null,
                  ...execEventBase,
                  ...(settledExitCode === undefined ? {} : { exitCode: settledExitCode }),
                },
                commitNow,
                limits,
              );
            } else {
              appendRunEvent(
                drafts.history,
                drafts.events,
                {
                  kind: "operation_failed",
                  operationKey: update.entry.key,
                  operationKind: update.entry.kind,
                  code: (update.failure as Failure).code,
                  attempt: isWorkerOperationKind(update.entry.kind) ? update.entry.attempt : null,
                  ...execEventBase,
                },
                commitNow,
                limits,
              );
            }
          }
          if (drafts.history.status !== "suspended") {
            drafts.history.status = deriveActiveRunStatus(drafts.history);
          }
          drafts.history.updatedAt = commitNow;
          drafts.run.status = drafts.history.status;
          drafts.run.updatedAt = commitNow;
          projectHistoryOntoRun(drafts.history, drafts.run);
          drafts.run.cursor = drafts.history.cursor;
          settledAnything = processed.length > 0;
          settledKeys = processed.map((update) => update.entry.key);
          if (retryTargets.length > 0) {
            return {
              status: "running",
              checkpoint: {
                version: 1,
                phase: "retry",
                step,
                targets: retryTargets,
              },
            };
          }
          return {
            status: "running",
            checkpoint: { version: 1, phase: "evaluate", step },
          };
        }, context);
        services.notifyWorkChanged?.();
        if (settledAnything && services.hooks?.afterSettlement !== undefined) {
          await services.hooks.afterSettlement({ runId, operationKeys: settledKeys });
        }
        try {
          await services.cleanupWorkerAttempts?.(runId);
        } catch {
          // Cleanup failure is recorded as an unresolved worker by the host; durable state stays.
        }
      },

      retry: async (task, runtime, context) => {
        const runId = task.input.runId;
        const checkpoint = task.state.checkpoint as V2RootCheckpoint;
        const rootRuntime = runtime as RootRuntime;
        if (checkpoint.phase !== "retry") {
          await rootRuntime.commit(() => responselessAbort(), context);
          return;
        }
        const step = checkpoint.step;
        const targets = checkpoint.targets;
        const docs = await snapshotRootDocs(rootRuntime, runId, context);
        if (isTerminalStatus(docs.history.status) || docs.history.fence.cancelled) {
          await rootRuntime.commit(() => responselessAbort(), context);
          return;
        }
        if (deadlineElapsed(docs.history, services.now())) {
          await commitTerminalFailure(rootRuntime, context, services, runId, {
            code: "run_deadline_exceeded",
            message: "the run deadline elapsed",
          });
          return;
        }
        // The operation tasks already committed the failed attempt results durably. Destructive
        // cleanup must resolve before each fresh attempt can be created; an unresolved cleanup
        // keeps that confirmed failure as the terminal attempt outcome.
        try {
          await services.cleanupWorkerAttempts?.(
            runId,
            targets.map((target) => target.launchId),
          );
        } catch {
          // Unresolved cleanup is persisted by the host; the commit below re-reads it.
        }
        await rootRuntime.commit(async (tx: Tx) => {
          const drafts = await loadDraftDocs(tx, runId);
          validateDraftDocs(drafts, runId);
          if (isTerminalStatus(drafts.history.status) || drafts.history.fence.cancelled) {
            return responselessAbort();
          }
          const commitNow = services.now();
          const limits = limitsForRun(drafts.run);
          if (deadlineElapsed(drafts.history, commitNow)) {
            markRunFailed(
              drafts.history,
              drafts.run,
              drafts.events,
              { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
              commitNow,
              limits,
            );
            await signalPendingWaitStop(tx, drafts.history);
            await releaseTerminalActiveWorkers(tx, drafts.history, commitNow);
            return terminalOutcomeFromHistory(drafts.history);
          }
          const retryFrontier = await inspectWaitFrontier(tx, drafts.history);
          interface RetryPlan {
            readonly kind: "retry" | "fail";
            readonly entry: V2HistoryEntryValue;
            readonly launchId: string;
            readonly oldAttempt: number;
            readonly failureRecord: Failure;
            readonly release: boolean;
          }
          const plans: RetryPlan[] = [];
          let plannedAttempts = drafts.history.reservations.attempts;
          for (const target of targets) {
            const entry = drafts.history.entries.find(
              (candidate) => candidate.key === target.operationKey,
            );
            const attempt = findWorkerAttempt(drafts.history, target.launchId);
            if (
              entry === undefined ||
              entry.status !== "pending" ||
              entry.attempt !== target.attempt ||
              attempt === undefined ||
              attempt.phase !== "failed"
            ) {
              markRunFailed(
                drafts.history,
                drafts.run,
                drafts.events,
                { code: "invalid_run_state", message: "worker retry intent no longer matches history" },
                commitNow,
                limits,
              );
            await signalPendingWaitStop(tx, drafts.history);
              await releaseTerminalActiveWorkers(tx, drafts.history, commitNow);
              return terminalOutcomeFromHistory(drafts.history);
            }
            const failureRecord = attempt.failure;
            if (failureRecord === null) {
              markRunFailed(
                drafts.history,
                drafts.run,
                drafts.events,
                { code: "invalid_run_state", message: "failed worker attempt has no recorded failure" },
                commitNow,
                limits,
              );
            await signalPendingWaitStop(tx, drafts.history);
              await releaseTerminalActiveWorkers(tx, drafts.history, commitNow);
              return terminalOutcomeFromHistory(drafts.history);
            }
            const retryable =
              attempt.retryEligible === true && isRecoverableOperationFailure(failureRecord.code);
            const cleanupResolved = attempt.handle === null || attempt.cleanup === "done";
            const retryReservation =
              retryable && cleanupResolved
                ? reserveRetryAttempt(
                    { ...drafts.history.reservations, attempts: plannedAttempts },
                    limits,
                    entry.attempts,
                  )
                : null;
            if (retryReservation !== null && retryReservation.ok) {
              plannedAttempts = retryReservation.reservations.attempts;
              plans.push({
                kind: "retry",
                entry,
                launchId: target.launchId,
                oldAttempt: entry.attempt,
                failureRecord,
                release: false,
              });
            } else {
              plans.push({
                kind: "fail",
                entry,
                launchId: target.launchId,
                oldAttempt: entry.attempt,
                failureRecord,
                release:
                  attempt.cleanup !== "unresolved" &&
                  (attempt.cleanup === "done" || attempt.handle === null),
              });
            }
          }
          const projectedEntries = drafts.history.entries.map((entry) => {
            const plan = plans.find((candidate) => candidate.entry.key === entry.key);
            if (plan === undefined) return entry;
            if (plan.kind === "retry") {
              const newAttempt = plan.oldAttempt + 1;
              return {
                ...entry,
                attempt: newAttempt,
                attempts: newAttempt,
                launchIds: [...entry.launchIds, `${entry.key}#${String(newAttempt)}`],
                attemptFailures: [
                  ...entry.attemptFailures,
                  {
                    attempt: plan.oldAttempt,
                    launchId: plan.launchId,
                    failure: plan.failureRecord,
                  },
                ],
                workerReserved: false,
                reservationReleased: true,
              };
            }
            return {
              ...entry,
              status: "failed" as const,
              result: null,
              failure: plan.failureRecord,
              ...(plan.release ? { reservationReleased: true } : {}),
            };
          });
          const releasedFails = plans.filter((plan) => plan.kind === "fail" && plan.release).length;
          const releasedRetries = plans.filter(
            (plan) => plan.kind === "retry" && plan.entry.reservationReleased !== true,
          ).length;
          const tentativeReservations = {
            ...drafts.history.reservations,
            activeWorkers: Math.max(
              0,
              drafts.history.reservations.activeWorkers - releasedFails - releasedRetries,
            ),
          };
          const plannedDeadline = plannedDeadlineState(drafts.history, projectedEntries, commitNow);
          const tentativeHistory: V2HistoryDocumentValue = {
            ...(JSON.parse(JSON.stringify(drafts.history)) as V2HistoryDocumentValue),
            cursor: drafts.history.cursor + targets.length,
            updatedAt: commitNow,
            deadlineAt: plannedDeadline.deadlineAt,
            ...(plannedDeadline.deadlinePausedAt === undefined
              ? {}
              : { deadlinePausedAt: plannedDeadline.deadlinePausedAt }),
            status: deriveActiveRunStatus({
              ...(JSON.parse(JSON.stringify(drafts.history)) as V2HistoryDocumentValue),
              entries: projectedEntries,
            }),
            entries: projectedEntries,
            reservations: tentativeReservations,
          };
          if (plannedDeadline.deadlinePausedAt === undefined) {
            delete (tentativeHistory as { deadlinePausedAt?: number }).deadlinePausedAt;
          }
          let tentativeBytes: number;
          try {
            tentativeBytes = historyDocumentBytes(tentativeHistory);
          } catch {
            markRunFailed(
              drafts.history,
              drafts.run,
              drafts.events,
              { code: "invalid_run_state", message: "projected retry history is not finite JSON" },
              commitNow,
              limits,
            );
            await signalPendingWaitStop(tx, drafts.history);
            await releaseTerminalActiveWorkers(tx, drafts.history, commitNow);
            return terminalOutcomeFromHistory(drafts.history);
          }
          const replayFailure = checkReplayCapacity(tentativeBytes, limits, false);
          if (replayFailure !== null) {
            markRunFailed(drafts.history, drafts.run, drafts.events, replayFailure, commitNow, limits);
            await signalPendingWaitStop(tx, drafts.history);
            await releaseTerminalActiveWorkers(tx, drafts.history, commitNow);
            return terminalOutcomeFromHistory(drafts.history);
          }
          const wasDeadlinePaused = drafts.history.deadlinePausedAt !== undefined;
          applyDeadlineState(drafts.history, drafts.run, plannedDeadline);
          if (!wasDeadlinePaused && plannedDeadline.deadlinePausedAt !== undefined) {
            await signalPendingGatePause(tx, drafts.history);
          }
          let retriedAny = false;
          for (const plan of plans) {
            const entry = plan.entry;
            if (plan.kind === "retry") {
              const newAttempt = plan.oldAttempt + 1;
              const newLaunchId = `${entry.key}#${String(newAttempt)}`;
              const legacyOmittedMode = entry.workerWriteMode === undefined;
              if (!legacyOmittedMode && !isAgentWriteMode(entry.workerWriteMode)) {
                markRunFailed(
                  drafts.history,
                  drafts.run,
                  drafts.events,
                  { code: "invalid_run_state", message: "retry operation write mode is invalid" },
                  commitNow,
                  limits,
                );
            await signalPendingWaitStop(tx, drafts.history);
                await releaseTerminalActiveWorkers(tx, drafts.history, commitNow);
                return terminalOutcomeFromHistory(drafts.history);
              }
              const retryMode: WorkerWriteMode = legacyOmittedMode
                ? "read-only"
                : (entry.workerWriteMode as WorkerWriteMode);
              const retryExclusive =
                retryMode !== "read-only" ? true : entry.exclusiveCheckout === true;
              // Release the prior resolved ownership/slot before queueing the retry. The new
              // attempt is charged only when the retry ticket is admitted.
              await releaseSettledEntryResources(tx, drafts.history, entry, commitNow);
              const modifiedEntry: V2HistoryEntryValue = {
                ...(JSON.parse(JSON.stringify(entry)) as V2HistoryEntryValue),
                attempt: newAttempt,
                attempts: newAttempt,
                launchIds: [...entry.launchIds, newLaunchId],
                attemptFailures: [
                  ...entry.attemptFailures,
                  {
                    attempt: plan.oldAttempt,
                    launchId: plan.launchId,
                    failure: plan.failureRecord,
                  },
                ],
                workerReserved: false,
                reservationReleased: true,
              };
              const newChildInput: V2OperationTaskInput = {
                runId,
                operationKey: entry.key,
                branchPath: entry.branchPath,
                ordinal: entry.ordinal,
                kind: entry.kind,
                attempt: newAttempt,
                launchId: newLaunchId,
              };
              const newChildId = await tx.createTask(childTask, newChildInput, {
                ownership: { kind: "task" as const, taskId: task.id },
              });
              modifiedEntry.childTaskId = String(newChildId);
              const retryCheckout =
                entry.checkout ??
                (drafts.run.checkout === undefined
                  ? undefined
                  : requireCheckoutIdentity(drafts.run.checkout, "run checkout identity"));
              await enqueueCheckoutRequest(tx, {
                runId,
                operationKey: entry.key,
                branchPath: entry.branchPath,
                ordinal: entry.ordinal,
                attempt: newAttempt,
                checkoutKey: retryCheckout?.key ?? entry.projectRoot ?? drafts.run.projectRoot,
                ...(retryCheckout === undefined ? {} : { checkoutRootId: retryCheckout.rootId }),
                mode: retryMode,
                exclusive: retryExclusive,
                maxActive: limits.maxConcurrentWorkersPerRun,
                chargeWorker: false,
                chargeAttempt: true,
                createdAt: commitNow,
                deadlineAt: drafts.history.deadlineAt,
              });
              Object.assign(entry, modifiedEntry);
              retriedAny = true;
            } else {
              entry.status = "failed";
              entry.result = null;
              entry.failure = plan.failureRecord;
              if (plan.release) {
                await releaseSettledEntryResources(tx, drafts.history, entry, commitNow);
              }
            }
            appendRunEvent(
              drafts.history,
              drafts.events,
              {
                kind: "operation_failed",
                operationKey: entry.key,
                operationKind: entry.kind,
                code: plan.failureRecord.code,
                attempt: plan.oldAttempt,
              },
              commitNow,
              limits,
            );
          }
          const pendingAfter = drafts.history.entries
            .filter((candidate) => candidate.status === "pending" && candidate.childTaskId !== null)
            .map((candidate) => Number(candidate.childTaskId))
            .filter((id): id is number => Number.isInteger(id) && id > 0) as TaskId<V2OperationTaskResult>[];
          if (pendingAfter.length > 0) {
            if (drafts.history.status !== "suspended") {
              drafts.history.status = deriveActiveRunStatus(drafts.history);
            }
            drafts.history.updatedAt = commitNow;
            drafts.run.status = drafts.history.status;
            drafts.run.updatedAt = commitNow;
            projectHistoryOntoRun(drafts.history, drafts.run);
            drafts.run.cursor = drafts.history.cursor;
            return {
              status: "waiting",
              on: unionWaitIds(pendingAfter, retryFrontier.settledWaitLiveIds),
              policy: "any",
              checkpoint: { version: 1, phase: "settle", step },
            };
          }
          if (drafts.history.status !== "suspended") {
            drafts.history.status = deriveActiveRunStatus(drafts.history);
          }
          drafts.history.updatedAt = commitNow;
          drafts.run.status = drafts.history.status;
          drafts.run.updatedAt = commitNow;
          projectHistoryOntoRun(drafts.history, drafts.run);
          drafts.run.cursor = drafts.history.cursor;
          void retriedAny;
          return {
            status: "running",
            checkpoint: { version: 1, phase: "evaluate", step },
          };
        }, context);
        services.notifyWorkChanged?.();
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "aborted", result: { cancelled: true } as unknown as JsonValue },
        }),
        context,
      );
    },
  });
}

export function createWorkflowOperationTaskDefinition(services: V2RootTaskServices) {
  return defineTask<V2OperationTaskInput, V2OperationCheckpoint, V2OperationTaskResult>({
    name: V2_OPERATION_TASK_NAME,
    version: V2_OPERATION_TASK_VERSION,
    initial: () => ({ version: 1, phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const input = task.input;
        const operationRuntime = runtime as OperationRuntime;
        const docs = await snapshotRootDocs(operationRuntime, input.runId, context);
        const commitAborted = async (): Promise<void> => {
          await operationRuntime.commit(
            async (tx: Tx) => {
              if (isWorkerOperationKind(input.kind)) {
                await removeCheckoutQueueRequest(tx, input.runId, input.operationKey, input.attempt);
              }
              return {
                status: "terminal" as const,
                outcome: {
                  status: "aborted" as const,
                  result: { cancelled: true } as unknown as JsonValue,
                },
              };
            },
            context,
          );
        };
        if (
          isTerminalStatus(docs.history.status) ||
          docs.history.fence.cancelled ||
          docs.history.fence.fatal !== undefined
        ) {
          await commitAborted();
          return;
        }
        const entry = docs.history.entries.find((candidate) => candidate.key === input.operationKey);
        const waitKind = input.kind === "gate" || input.kind === "sleep";
        const entryValid =
          entry !== undefined &&
          entry.childTaskId === String(task.id) &&
          entry.key === input.operationKey &&
          entry.branchPath === input.branchPath &&
          entry.ordinal === input.ordinal &&
          entry.kind === input.kind &&
          entry.attempt === input.attempt &&
          (waitKind
            ? (entry.status === "pending" || entry.status === "settled") &&
              (entry.kind === "gate"
                ? entry.gateId === input.gateId
                : entry.wakeAt === input.wakeAt)
            : entry.status === "pending" &&
              entry.launchIds[entry.launchIds.length - 1] === input.launchId);
        if (!entryValid || entry === undefined) {
          await operationRuntime.commit(
            () => ({
              status: "terminal" as const,
              outcome: {
                status: "failed" as const,
                error: {
                  message: "invalid_run_state",
                  detail: {
                    fatal: { code: "invalid_run_state", message: "operation task does not match its pending intent" },
                  } as unknown as JsonValue,
                },
              },
            }),
            context,
          );
          return;
        }
        const commitFatal = async (fail: Failure): Promise<void> => {
          let fenced = false;
          await operationRuntime.commit(
            async (tx: Tx) => {
              const historyDraft = (await tx.doc(
                HistoryDocumentFamily,
                input.runId,
                emptyHistoryDocSeed(input.runId),
              )) as unknown as V2HistoryDocumentValue;
              const eventsDraft = (await tx.doc(
                EventsDocumentFamily,
                input.runId,
                emptyEventsDocSeed(input.runId),
              )) as unknown as EventsDocumentValue;
              validateHistoryDocument(JSON.parse(JSON.stringify(historyDraft)) as unknown, input.runId);
              if (historyDraft.fence.cancelled || isTerminalStatus(historyDraft.status)) {
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "aborted" as const,
                    result: { cancelled: true } as unknown as JsonValue,
                  },
                };
              }
              const commitNow = services.now();
              const effectiveFail =
                deadlineElapsed(historyDraft, commitNow) && fail.code !== "run_deadline_exceeded"
                  ? { code: "run_deadline_exceeded" as const, message: "the run deadline elapsed" }
                  : fail;
              const attempt = findWorkerAttempt(historyDraft, input.launchId);
              if (attempt !== undefined) {
                const wasHeld = attempt.inspectionHold === true;
                const possibleLaunch = attemptHasPossibleWorker(attempt);
                const inspectionHold =
                  possibleLaunch &&
                  attempt.handle !== null &&
                  attempt.workerWriteMode !== "read-only";
                markWorkerAttemptOutcome(
                  historyDraft,
                  input.launchId,
                  {
                    phase: "failed",
                    failure: effectiveFail,
                    retryEligible: false,
                    cleanup: possibleLaunch ? "pending" : "none",
                    ...(inspectionHold ? { inspectionHold: true } : {}),
                  },
                  commitNow,
                );
                maybeAppendCheckoutHeldEvent(
                  historyDraft,
                  eventsDraft,
                  attempt,
                  wasHeld,
                  commitNow,
                  limitsForRun(docs.run),
                  services,
                );
              }
              const fatalEntry = historyDraft.entries.find((candidate) => candidate.key === input.operationKey);
              if (isWorkerOperationKind(input.kind) && fatalEntry !== undefined) {
                await releaseUnissuedEntryResources(tx, historyDraft, fatalEntry, commitNow);
              }
              await removeCheckoutQueueForRun(tx, input.runId);
              fenced = await fenceFatalRunFailure(
                tx,
                historyDraft,
                input.runId,
                effectiveFail,
                commitNow,
              );
              return {
                status: "terminal" as const,
                outcome: {
                  status: "failed" as const,
                  error: {
                    message: effectiveFail.code,
                    detail: { fatal: effectiveFail } as unknown as JsonValue,
                  },
                },
              };
            },
            context,
          );
          void fenced;
        };
        const commitEnvelope = async (
          envelope: ResultEnvelope,
          attemptRetryEligible?: boolean,
          outcomeValidParam?: boolean,
          sessionResumeId?: string,
        ): Promise<void> => {
          if (sessionResumeId !== undefined && !isBoundedSessionResumeId(sessionResumeId)) {
            await commitFatal(failure("invalid_result", "worker session resume id is invalid"));
            return;
          }
          let fenced = false;
          await operationRuntime.commit(
            async (tx: Tx) => {
              const historyDraft = (await tx.doc(
                HistoryDocumentFamily,
                input.runId,
                emptyHistoryDocSeed(input.runId),
              )) as unknown as V2HistoryDocumentValue;
              const eventsDraft = (await tx.doc(
                EventsDocumentFamily,
                input.runId,
                emptyEventsDocSeed(input.runId),
              )) as unknown as EventsDocumentValue;
              validateHistoryDocument(JSON.parse(JSON.stringify(historyDraft)) as unknown, input.runId);
              if (historyDraft.fence.cancelled || isTerminalStatus(historyDraft.status)) {
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "aborted" as const,
                    result: { cancelled: true } as unknown as JsonValue,
                  },
                };
              }
              if (
                deadlineElapsed(historyDraft, services.now()) &&
                !(envelope.status === "failed" && envelope.failure.code === "run_deadline_exceeded")
              ) {
                const commitNow = services.now();
                const deadlineAttempt = findWorkerAttempt(historyDraft, input.launchId);
                if (deadlineAttempt !== undefined) {
                  const wasHeld = deadlineAttempt.inspectionHold === true;
                  const possibleLaunch = attemptHasPossibleWorker(deadlineAttempt);
                  const inspectionHold =
                    possibleLaunch &&
                    deadlineAttempt.handle !== null &&
                    deadlineAttempt.workerWriteMode !== "read-only";
                  markWorkerAttemptOutcome(
                    historyDraft,
                    input.launchId,
                    {
                      phase: "failed",
                      failure: { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
                      retryEligible: false,
                      cleanup: possibleLaunch ? "pending" : "none",
                      ...(inspectionHold ? { inspectionHold: true } : {}),
                    },
                    commitNow,
                  );
                  maybeAppendCheckoutHeldEvent(
                    historyDraft,
                    eventsDraft,
                    deadlineAttempt,
                    wasHeld,
                    commitNow,
                    limitsForRun(docs.run),
                    services,
                  );
                }
                const deadlineEntry = historyDraft.entries.find((candidate) => candidate.key === input.operationKey);
                if (isWorkerOperationKind(input.kind) && deadlineEntry !== undefined) {
                  await releaseUnissuedEntryResources(tx, historyDraft, deadlineEntry, commitNow);
                }
                await removeCheckoutQueueForRun(tx, input.runId);
                fenced = await fenceFatalRunFailure(
                  tx,
                  historyDraft,
                  input.runId,
                  { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
                  commitNow,
                );
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "failed" as const,
                    error: {
                      message: "run_deadline_exceeded",
                      detail: {
                        fatal: { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
                      } as unknown as JsonValue,
                    },
                  },
                };
              }
              const attempt = findWorkerAttempt(historyDraft, input.launchId);
              const entryDraft = historyDraft.entries.find(
                (candidate) => candidate.key === input.operationKey,
              );
              if (isWorkerOperationKind(input.kind)) {
                await removeCheckoutQueueRequest(tx, input.runId, input.operationKey, input.attempt);
              }
              if (envelope.status === "settled") {
                if (entryDraft !== undefined && sessionResumeId !== undefined) {
                  entryDraft.sessionResumeId = sessionResumeId;
                }
                if (attempt !== undefined) {
                  const possibleLaunch = attemptHasPossibleWorker(attempt);
                  markWorkerAttemptOutcome(
                    historyDraft,
                    input.launchId,
                    {
                      phase: "settled",
                      failure: null,
                      retryEligible: false,
                      cleanup: possibleLaunch ? "pending" : "none",
                      cleanupReason: null,
                      durableOutcome: { status: "settled", value: envelope.value },
                    },
                    services.now(),
                  );
                }
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "completed" as const,
                    result: envelope as unknown as JsonValue,
                  },
                };
              }
              if (attempt !== undefined) {
                const wasHeld = attempt.inspectionHold === true;
                const possibleLaunch = attemptHasPossibleWorker(attempt);
                const writerPossible = possibleLaunch && attempt.workerWriteMode !== "read-only";
                // Any failed writer outcome may have edited the checkout: no automatic retry and,
                // once a worker handle is known, an invalid/timeout outcome keeps an inspection
                // hold for Phase 6 instead of releasing the checkout.
                const sessionSend = entryDraft !== undefined && isSessionAgentEntry(entryDraft);
                const retryEligible =
                  writerPossible || sessionSend
                    ? false
                    : attemptRetryEligible === true &&
                      isRecoverableOperationFailure(envelope.failure.code);
                const inspectionHold =
                  writerPossible && attempt.handle !== null && outcomeValidParam !== true;
                markWorkerAttemptOutcome(
                  historyDraft,
                  input.launchId,
                  {
                    phase: "failed",
                    failure: envelope.failure,
                    retryEligible,
                    cleanup: possibleLaunch ? "pending" : "none",
                    durableOutcome:
                      outcomeValidParam === true
                        ? {
                            status: "failed",
                            failure: envelope.failure,
                            retryEligible,
                          }
                        : null,
                    ...(inspectionHold ? { inspectionHold: true } : {}),
                  },
                  services.now(),
                );
                maybeAppendCheckoutHeldEvent(
                  historyDraft,
                  eventsDraft,
                  attempt,
                  wasHeld,
                  services.now(),
                  limitsForRun(docs.run),
                  services,
                );
              }
              if (!isRecoverableOperationFailure(envelope.failure.code)) {
                const fatalEntry = historyDraft.entries.find((candidate) => candidate.key === input.operationKey);
                if (isWorkerOperationKind(input.kind) && fatalEntry !== undefined) {
                  await releaseUnissuedEntryResources(tx, historyDraft, fatalEntry, services.now());
                }
                await removeCheckoutQueueForRun(tx, input.runId);
                fenced = await fenceFatalRunFailure(
                  tx,
                  historyDraft,
                  input.runId,
                  envelope.failure,
                  services.now(),
                );
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "failed" as const,
                    error: {
                      message: envelope.failure.code,
                      detail: { fatal: envelope.failure } as unknown as JsonValue,
                    },
                  },
                };
              }
              return {
                status: "terminal" as const,
                outcome: {
                  status: "failed" as const,
                  error: {
                    message: envelope.failure.code,
                    detail: { result: envelope as unknown as JsonValue },
                  },
                },
              };
            },
            context,
          );
          void fenced;
        };
        const commitSuspended = async (suspension: {
          readonly reason: string;
          readonly code: string;
        }): Promise<void> => {
          await operationRuntime.commit(
            async (tx: Tx) => {
              const drafts = await loadDraftDocs(tx, input.runId);
              validateDraftDocs(drafts, input.runId);
              if (isTerminalStatus(drafts.history.status) || drafts.history.fence.cancelled) {
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "aborted" as const,
                    result: { cancelled: true } as unknown as JsonValue,
                  },
                };
              }
              const commitNow = services.now();
              const commitLimits = limitsForRun(drafts.run);
              if (deadlineElapsed(drafts.history, commitNow)) {
                await removeCheckoutQueueForRun(tx, input.runId);
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "failed" as const,
                    error: {
                      message: "run_deadline_exceeded",
                      detail: {
                        fatal: { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
                      } as unknown as JsonValue,
                    },
                  },
                };
              }
              appendStartedEvent(drafts.history, drafts.events, commitNow, commitLimits);
              const publicReason =
                suspension.reason.replaceAll("\0", " ").slice(0, 500) || suspension.code;
              if (isWorkerOperationKind(input.kind)) {
                await removeCheckoutQueueRequest(tx, input.runId, input.operationKey, input.attempt);
              }
              const suspendedAttempt = findWorkerAttempt(drafts.history, input.launchId);
              if (suspendedAttempt !== undefined) {
                const cleanup =
                  suspension.code === "launch_uncertain"
                    ? "unresolved"
                    : suspendedAttempt.handle !== null
                      ? "pending"
                      : "none";
                markWorkerAttemptOutcome(
                  drafts.history,
                  input.launchId,
                  {
                    phase: "suspended",
                    retryEligible: false,
                    cleanup,
                    cleanupReason: cleanup === "unresolved" ? publicReason : null,
                  },
                  commitNow,
                );
                if (cleanup === "unresolved") {
                  recordUnresolvedWorker(drafts.history, suspendedAttempt, publicReason, commitNow);
                }
              }
              if (isWorkerOperationKind(input.kind)) {
                const suspendedEntry = drafts.history.entries.find(
                  (candidate) => candidate.key === input.operationKey,
                );
                if (suspendedEntry !== undefined) {
                  await releaseUnissuedEntryResources(tx, drafts.history, suspendedEntry, commitNow);
                }
              }
              markRunSuspended(
                drafts.history,
                drafts.run,
                drafts.events,
                { reason: publicReason, code: suspension.code },
                commitNow,
                commitLimits,
              );
              const signalKey = `${entry.key}#${String(drafts.history.cursor)}`;
              return {
                status: "sleeping" as const,
                signals: [V2_OPERATION_RESUME_SIGNAL.key(signalKey)],
                checkpoint: { version: 1 as const, phase: "run" as const },
              };
            },
            context,
          );
          services.notifyWorkChanged?.();
        };
        if (input.kind === "gate" || input.kind === "sleep") {
          const committedEntry = entry;
          const waitNow = services.now();
          if (deadlineElapsed(docs.history, waitNow)) {
            await commitFatal(failure("run_deadline_exceeded", "the run deadline elapsed"));
            return;
          }
          if (committedEntry.status === "settled") {
            if (committedEntry.kind === "gate") {
              let gateResult: JsonValue;
              try {
                gateResult = parseGateResultValue(committedEntry.result, committedEntry.args) as unknown as JsonValue;
              } catch {
                await commitFatal(failure("invalid_result", "settled gate entry has no valid decision result"));
                return;
              }
              await commitEnvelope(
                settledResultEnvelope(docs.history.runId, committedEntry, gateResult),
              );
              return;
            }
            await commitEnvelope(
              settledResultEnvelope(docs.history.runId, committedEntry, null),
            );
            return;
          }
          if (input.kind === "gate") {
            const gateId = input.gateId as string;
            await operationRuntime.commit(
              async (tx: Tx) => {
                const drafts = await loadDraftDocs(tx, input.runId);
                validateDraftDocs(drafts, input.runId);
                if (
                  isTerminalStatus(drafts.history.status) ||
                  drafts.history.fence.cancelled ||
                  drafts.history.fence.fatal !== undefined
                ) {
                  return {
                    status: "terminal" as const,
                    outcome: {
                      status: "aborted" as const,
                      result: { cancelled: true } as unknown as JsonValue,
                    },
                  };
                }
                const latest = drafts.history.entries.find(
                  (candidate) => candidate.key === input.operationKey,
                );
                const identityValid =
                  latest !== undefined &&
                  latest.kind === "gate" &&
                  latest.gateId === gateId &&
                  latest.childTaskId === String(task.id) &&
                  latest.branchPath === input.branchPath &&
                  latest.ordinal === input.ordinal;
                if (!identityValid || latest === undefined) {
                  const fail: Failure = {
                    code: "invalid_run_state",
                    message: "gate operation task does not match its pending intent",
                  };
                  return {
                    status: "terminal" as const,
                    outcome: {
                      status: "failed" as const,
                      error: {
                        message: fail.code,
                        detail: { fatal: fail } as unknown as JsonValue,
                      },
                    },
                  };
                }
                const commitNow = services.now();
                if (deadlineElapsed(drafts.history, commitNow)) {
                  const fail: Failure = {
                    code: "run_deadline_exceeded",
                    message: "the run deadline elapsed",
                  };
                  await fenceFatalRunFailure(tx, drafts.history, input.runId, fail, commitNow);
                  return {
                    status: "terminal" as const,
                    outcome: {
                      status: "failed" as const,
                      error: {
                        message: fail.code,
                        detail: { fatal: fail } as unknown as JsonValue,
                      },
                    },
                  };
                }
                if (latest.status === "settled") {
                  let gateResult: JsonValue;
                  try {
                    gateResult = parseGateResultValue(latest.result, latest.args) as unknown as JsonValue;
                  } catch {
                    const fail: Failure = {
                      code: "invalid_result",
                      message: "settled gate entry has no valid decision result",
                    };
                    return {
                      status: "terminal" as const,
                      outcome: {
                        status: "failed" as const,
                        error: {
                          message: fail.code,
                          detail: { fatal: fail } as unknown as JsonValue,
                        },
                      },
                    };
                  }
                  const envelope = settledResultEnvelope(drafts.history.runId, latest, gateResult);
                  return {
                    status: "terminal" as const,
                    outcome: {
                      status: "completed" as const,
                      result: envelope as unknown as JsonValue,
                    },
                  };
                }
                const gateSuspended = drafts.history.deadlinePausedAt !== undefined;
                return {
                  status: "sleeping" as const,
                  ...(gateSuspended
                    ? {}
                    : { until: effectiveDeadlineAt(drafts.history, commitNow) }),
                  signals: gateSuspended
                    ? [
                        V2_GATE_DECISION_SIGNAL.key(gateId),
                        V2_OPERATION_STOP_SIGNAL.key(input.runId),
                      ]
                    : [
                        V2_GATE_DECISION_SIGNAL.key(gateId),
                        V2_OPERATION_PAUSE_SIGNAL.key(input.runId),
                        V2_OPERATION_STOP_SIGNAL.key(input.runId),
                      ],
                  checkpoint: { version: 1 as const, phase: "run" as const },
                };
              },
              context,
            );
            return;
          }
          const wakeAt = committedEntry.wakeAt;
          if (wakeAt === null) {
            await commitFatal(failure("invalid_run_state", "sleep entry has no wake instant"));
            return;
          }
          if (waitNow >= wakeAt) {
            await commitEnvelope(
              settledResultEnvelope(docs.history.runId, committedEntry, null),
            );
            return;
          }
          await operationRuntime.commit(
            async (tx: Tx) => {
              const drafts = await loadDraftDocs(tx, input.runId);
              validateDraftDocs(drafts, input.runId);
              if (
                isTerminalStatus(drafts.history.status) ||
                drafts.history.fence.cancelled ||
                drafts.history.fence.fatal !== undefined
              ) {
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "aborted" as const,
                    result: { cancelled: true } as unknown as JsonValue,
                  },
                };
              }
              const latest = drafts.history.entries.find(
                (candidate) => candidate.key === input.operationKey,
              );
              const identityValid =
                latest !== undefined &&
                latest.kind === "sleep" &&
                latest.wakeAt === wakeAt &&
                latest.childTaskId === String(task.id) &&
                latest.branchPath === input.branchPath &&
                latest.ordinal === input.ordinal;
              if (!identityValid || latest === undefined) {
                const fail: Failure = {
                  code: "invalid_run_state",
                  message: "sleep operation task does not match its pending intent",
                };
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "failed" as const,
                    error: {
                      message: fail.code,
                      detail: { fatal: fail } as unknown as JsonValue,
                    },
                  },
                };
              }
              const commitNow = services.now();
              if (deadlineElapsed(drafts.history, commitNow)) {
                const fail: Failure = {
                  code: "run_deadline_exceeded",
                  message: "the run deadline elapsed",
                };
                await fenceFatalRunFailure(tx, drafts.history, input.runId, fail, commitNow);
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "failed" as const,
                    error: {
                      message: fail.code,
                      detail: { fatal: fail } as unknown as JsonValue,
                    },
                  },
                };
              }
              if (latest.status === "settled") {
                const envelope = settledResultEnvelope(drafts.history.runId, latest, null);
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "completed" as const,
                    result: envelope as unknown as JsonValue,
                  },
                };
              }
              if (commitNow >= wakeAt) {
                const envelope = settledResultEnvelope(drafts.history.runId, latest, null);
                return {
                  status: "terminal" as const,
                  outcome: {
                    status: "completed" as const,
                    result: envelope as unknown as JsonValue,
                  },
                };
              }
              return {
                status: "sleeping" as const,
                until: sleepEffectiveUntil(
                  wakeAt,
                  effectiveDeadlineAt(drafts.history, commitNow),
                ),
                signals: [V2_OPERATION_STOP_SIGNAL.key(input.runId)],
                checkpoint: { version: 1 as const, phase: "run" as const },
              };
            },
            context,
          );
          return;
        }
        if (entry.kind === "agent") {
          try {
            agentWriteModeOfArgs(entry.args);
          } catch {
            await commitFatal(failure("invalid_run_state", "operation intent arguments are invalid"));
            return;
          }
        }
        if (entry.kind === "exec") {
          try {
            normalizeExecCommandArgs(entry.args);
          } catch {
            await commitFatal(failure("invalid_run_state", "operation intent arguments are invalid"));
            return;
          }
        }
        const now = services.now();
        if (deadlineElapsed(docs.history, now)) {
          await commitFatal(failure("run_deadline_exceeded", "the run deadline elapsed"));
          return;
        }
        const limits = limitsForRun(docs.run);
        let timerCancel: (() => void) | undefined;
        let abortHandler: (() => void) | undefined;
        const deadlineWait = new Promise<"deadline">((resolve) => {
          timerCancel = runtime.setTimer(
            () => resolve("deadline"),
            Math.max(0, deadlineRemainingMs(docs.history, services.now())),
          );
        });
        const abortWait = new Promise<"aborted">((resolve) => {
          if (runtime.signal.aborted) {
            resolve("aborted");
            return;
          }
          abortHandler = () => resolve("aborted");
          runtime.signal.addEventListener("abort", abortHandler, { once: true });
        });
        const workOutcome = Promise.resolve()
          .then(() =>
            services.runOperation({
              input,
              run: JSON.parse(JSON.stringify(docs.run)) as RunDocumentValue,
              history: JSON.parse(JSON.stringify(docs.history)) as V2HistoryDocumentValue,
              entry: JSON.parse(JSON.stringify(entry)) as V2HistoryEntryValue,
              limits,
              signal: runtime.signal,
            }),
          )
          .then(
            (value) => ({ kind: "value" as const, value }),
            (error: unknown) => ({ kind: "error" as const, error }),
          );
        let raced:
          | { readonly kind: "value"; readonly value: V2OperationExecutionResult }
          | { readonly kind: "error"; readonly error: unknown }
          | "deadline"
          | "aborted";
        try {
          raced = await Promise.race([workOutcome, deadlineWait, abortWait]);
        } finally {
          timerCancel?.();
          if (abortHandler !== undefined) {
            runtime.signal.removeEventListener("abort", abortHandler);
          }
        }
        if (raced === "aborted") return;
        if (raced === "deadline") {
          await commitFatal(failure("run_deadline_exceeded", "the run deadline elapsed"));
          return;
        }
        let execution: V2OperationExecutionResult;
        if (raced.kind === "error") {
          const error = raced.error;
          const code = isArgosV2Error(error) && isV2ErrorCode(error.code) ? error.code : "operation_failed";
          const rawMessage = isArgosV2Error(error) ? error.message : "";
          const message =
            rawMessage.length > 0 && rawMessage.length <= 500 && !rawMessage.includes("\0")
              ? rawMessage
              : "operation failed";
          execution = isRecoverableOperationFailure(code)
            ? {
                kind: "result",
                envelope: failedResultEnvelope(docs.history.runId, entry, { code, message }),
                outcomeValid: false,
              }
            : { kind: "fatal", failure: failure(code, "operation failed") };
        } else {
          execution = raced.value;
        }
        if (deadlineElapsed(docs.history, services.now())) {
          await commitFatal(failure("run_deadline_exceeded", "the run deadline elapsed"));
          return;
        }
        if (execution.kind === "aborted") {
          await commitAborted();
          return;
        }
        if (execution.kind === "suspend") {
          await commitSuspended(execution.suspension);
          return;
        }
        if (execution.kind === "fatal") {
          await commitFatal(execution.failure);
          return;
        }
        let envelope: ResultEnvelope;
        try {
          envelope = validateResultEnvelope(execution.envelope);
        } catch {
          await commitFatal(failure("invalid_result", "operation result envelope is invalid"));
          return;
        }
        await commitEnvelope(
          envelope,
          execution.retryEligible,
          execution.outcomeValid,
          execution.sessionResumeId,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({
          status: "terminal" as const,
          outcome: { status: "aborted" as const, result: { cancelled: true } as unknown as JsonValue },
        }),
        context,
      );
    },
  });
}

function failedResultEnvelope(
  runId: string,
  entry: V2HistoryEntryValue,
  fail: Failure,
): ResultEnvelope {
  return validateResultEnvelope({
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "result",
    invocationId: entry.invocationId,
    runId,
    branchPath: entry.branchPath,
    ordinal: entry.ordinal,
    kind: entry.kind,
    argDigest: entry.argDigest,
    schemaDigest: entry.schemaDigest,
    status: "failed",
    failure: fail,
  });
}

function settledResultEnvelope(
  runId: string,
  entry: V2HistoryEntryValue,
  value: JsonValue,
): ResultEnvelope {
  return validateResultEnvelope({
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "result",
    invocationId: entry.invocationId,
    runId,
    branchPath: entry.branchPath,
    ordinal: entry.ordinal,
    kind: entry.kind,
    argDigest: entry.argDigest,
    schemaDigest: entry.schemaDigest,
    status: "settled",
    value,
  });
}

// ------------------------------------------------------------------ isolated replay evaluator

const REPLAY_FRAME_CHANNEL_PATTERN = /^[0-9a-f]{32}$/u;

/** Production evaluator: one fresh OS-confined helper per frontier, from the frozen artifact bytes. */
export function createIsolatedWorkflowEvaluator(options: {
  readonly engineVersions?: ArtifactVersions;
} = {}): V2WorkflowEvaluator {
  let channelCounter = 0;
  return async (request: V2EvaluateRequest): Promise<V2EvaluateResult> => {
    const assets = resolvePinnedAssets();
    const channelId = sha256HexText(
      `${request.invocationId}:${String(channelCounter)}:${String(Date.now())}:${Math.random()}`,
    ).slice(0, 32);
    channelCounter += 1;
    if (!REPLAY_FRAME_CHANNEL_PATTERN.test(channelId)) {
      throw new ArgosV2Error("internal_error", "could not allocate a helper channel id");
    }
    const frame: HelperReplayRequest = {
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "helper_request",
      channelId,
      mode: "replay",
      invocationId: request.invocationId,
      runId: request.runId,
      compiled: request.compiled,
      sdkRuntime: assets.sdkRuntime,
      input: request.input,
      maxFanout: request.maxFanout ?? V2_LIMITS.maxFanout,
      maxConcurrentWorkersPerRun:
        request.maxConcurrentWorkersPerRun ?? V2_LIMITS.maxConcurrentWorkersPerRun,
      ...(request.agentOptionsCwd === undefined
        ? {}
        : { agentOptionsCwd: request.agentOptionsCwd }),
      ...(request.agentOptionsTimeoutMs === undefined
        ? {}
        : { agentOptionsTimeoutMs: request.agentOptionsTimeoutMs }),
      ...(request.gateOptionsWithComment === undefined
        ? {}
        : { gateOptionsWithComment: request.gateOptionsWithComment }),
      ...(request.agentSessions === undefined
        ? {}
        : { agentSessions: request.agentSessions }),
      history: request.history.map((entry) => ({
        key: entry.key,
        branchPath: entry.branchPath,
        ordinal: entry.ordinal,
        kind: entry.kind,
        status: entry.status,
        argCanonical: entry.argCanonical,
        schemaCanonical: entry.schemaCanonical,
        argDigest: entry.argDigest,
        schemaDigest: entry.schemaDigest,
        branchCount: entry.branchCount,
        concurrency: entry.concurrency,
        result: entry.result,
        failure: entry.failure,
        ...(entry.sessionResumeId === undefined ? {} : { sessionResumeId: entry.sessionResumeId }),
      })),
      wallMs: request.wallMs,
    };
    const requestFrame = encodeHelperRequestFrame(frame);
    let execution;
    try {
      execution = await runIsolatedHelper({
        mode: "replay",
        requestFrame,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
    } catch (error) {
      if (isArgosV2Error(error)) return { ok: false, failure: failure(error.code, error.message) };
      return { ok: false, failure: failure("workflow_error", "isolated evaluator failed") };
    }
    let reply;
    try {
      reply = decodeHelperResponseFrame(execution.stdout, {
        channelId,
        mode: "replay",
        invocationId: request.invocationId,
        runId: request.runId,
      });
    } catch (error) {
      if (isArgosV2Error(error)) return { ok: false, failure: failure(error.code, error.message) };
      return { ok: false, failure: failure("invalid_frame", "isolated evaluator reply is invalid") };
    }
    if (!reply.ok) {
      const code = isV2ErrorCode(reply.error.code) ? reply.error.code : "workflow_error";
      return { ok: false, failure: failure(code, publicEvaluatorFailureMessage(code)) };
    }
    if (reply.mode !== "replay") {
      return { ok: false, failure: failure("invalid_frame", "isolated evaluator returned the wrong mode") };
    }
    if (
      reply.result.invocationId !== request.invocationId ||
      reply.result.runId !== request.runId
    ) {
      return { ok: false, failure: failure("invalid_frame", "isolated evaluator reply identity mismatch") };
    }
    const expectedRuntime = options.engineVersions?.runtime ?? process.version;
    if (reply.result.runtimeVersion !== expectedRuntime) {
      return {
        ok: false,
        failure: {
          code: "version_incompatible",
          message: "the isolated evaluator runtime does not match the engine runtime",
        },
      };
    }
    return {
      ok: true,
      invocationId: reply.result.invocationId,
      runId: reply.result.runId,
      runtimeVersion: reply.result.runtimeVersion,
      outcome: reply.result.outcome,
    };
  };
}
