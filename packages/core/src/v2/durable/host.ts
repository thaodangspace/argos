/**
 * Argos v2 durable admission host (Phase 7 test fixture; not exposed over RPC/CLI yet).
 *
 * One verified private v2 home owns one file-backed pi-durable SQLite store (or an injected
 * storage for process-free tests). `admit` authenticates first, reloads the operator policy,
 * authorizes the real project, validates submitted input/options, matches a home-scoped receipt,
 * invokes the isolated artifact provider for a new request, and commits the artifact document,
 * run document, root task, initial event, run index and receipt atomically. The root task is held
 * at a durable barrier with no production workflow handler; it never succeeds and never launches
 * an executor. No source, compiled bytes, input values or credentials are logged or placed in
 * events/receipts/errors.
 */

import { randomBytes } from "node:crypto";

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  Harness,
  createRegistry,
  defineExtension,
  type ConversationId,
  type Cursor,
  type DocumentRecord,
  type Storage,
  type TaskId,
  type TaskRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import {
  GATE_CHOICE_LIMIT,
  GATE_COMMENT_LIMIT,
  GATE_ID_LIMIT,
  TERMINAL_FAILURE_RESERVE_BYTES,
  EXEC_RESULT_SCHEMA,
  agentWriteModeOfArgs,
  gateDecisionResultValue,
  isAgentWriteMode,
  isBoundedSessionResumeId,
  normalizeAgentCommandArgs,
  normalizeExecCommandArgs,
  operationKey,
  schemaDigest,
  validateEventSequence,
  validateExecResultValue,
  validateResultEnvelope,
  validateRunStateEnvelope,
  type ArtifactEnvelope,
  type ArtifactVersions,
  type EventEnvelope,
  type Failure,
  type ResultEnvelope,
} from "../contracts.js";
import { ArgosV2Error, isArgosV2Error, isV2ErrorCode, type V2ErrorCode } from "../errors.js";
import {
  assertV2StoragePathsSafe,
  enforceV2StorageModes,
  ensureV2StorageIdentity,
  openV2Home,
  v2DatabasePath,
  type V2HomeIdentity,
} from "../home.js";
import {
  narrowCallAttemptLimit,
  tightenLimits,
  validatePolicyLimits,
  type V2PolicyLimits,
} from "../limits.js";
import {
  canonicalJsonDigest,
  JSON_MAX_DEPTH,
  validateJsonValue,
  type JsonValue,
} from "../json.js";
import {
  authorizeFrozenProject,
  createPolicySnapshot,
  loadV2Policy,
  requireCurrentCommandGrant,
  requireCurrentSessionTemplate,
  requireFrozenCommandGrant,
  requireFrozenRoleGrant,
  requireFrozenSessionTemplate,
  requireRoleGrant,
  resolveCallProject,
  resolveCallWorkerWriteMode,
  samePolicyCommand,
  type PolicyCommandValue,
  type PolicyExecutorId,
  type PolicySnapshotValue,
  type RoleGrantValue,
  type V2PolicyValue,
  type WorkerWriteMode,
} from "../policy.js";
import { validateWorkflowSource } from "../evaluator/supervisor.js";
import { PINNED_COMPILER_VERSION, PINNED_SDK_VERSION } from "../evaluator/compiler.js";
import {
  isRecoverableOperationFailure,
  isWorkerAttemptAdapter,
  isWorkerExecutePort,
  type WorkerAdapterPort,
  type WorkerAttemptAdapter,
  type WorkerAttemptIdentity,
  type WorkerLaunchRequest,
  type WorkerLaunchResult,
  type WorkerPortRegistry,
} from "../adapters/port.js";
import { resolveWorkerAccess } from "../adapters/access.js";
import {
  COMMAND_ROUTING_IDENTITY,
  COMMAND_WORKER_CAPABILITIES,
  COMMAND_WORKER_EXECUTOR,
  createCommandWorkerAdapter,
} from "../adapters/command.js";
import {
  assertWorkerAdapterCapabilities,
  deriveWorkerLabels,
  deriveWorkerName,
  freezeWorkerAttemptIdentity,
  resolveWorkerAdapter,
  resolveWorkerAttemptAdapter,
} from "../adapters/registry.js";
import {
  driveWorkerAttempt,
  reconcileWorkerCleanup,
  WORKER_POLL_MS_DEFAULT,
  type WorkerAttemptEnvironment,
  type WorkerLaunchRecheck,
} from "./worker.js";
import {
  attemptStopVerified,
  findWorkerAttempt,
  markCheckoutHoldAcknowledged,
  recordWorkerAttemptIntent,
  workerAttemptRequestFromHistory,
} from "./attempts.js";
import { checkReplayCapacity } from "./budgets.js";
import { validateContinuationSource } from "./continuation.js";
import { reconcileCancelledRun, RunLaunchFence } from "./cancel.js";
import {
  admitCheckoutRequest,
  capacityWriterBarrierActive,
  checkoutLeaseMatchesAttempt,
  enqueueCheckoutRequest,
  reconcileHomeCheckoutQueue,
  releaseAttemptCheckout,
  releaseTerminalActiveWorkers,
  setHomeCapacityState,
  updateCheckoutLeaseTerminal,
  type ReconcileQueueHistory,
} from "./parallel.js";
import {
  checkoutIdentityError,
  checkoutMatchesProjectRoot,
  checkoutPublicRef,
  checkoutScopesConflict,
  legacyAttemptPossiblyLive,
  mapLegacyCheckoutOwner,
  requestCheckoutIdentity,
  requireCheckoutIdentity,
  sameCheckoutIdentity,
  copyCheckoutIdentity,
  type CheckoutAcknowledgementRecord,
  type CheckoutIdentitySnapshot,
  type CheckoutResolver,
  type RunCheckoutBlockerDiagnostic,
  type RunCheckoutRequestDiagnostic,
  type V2RunCheckoutDiagnostic,
} from "./checkout.js";
import {
  resolveCheckoutIdentity,
  type CheckoutResolution,
} from "../platform/checkout.js";
import {
  checkSchemaValue,
  copyHistoryDocument,
  historyDocumentBytes,
  storedSchemaDescriptor,
  validateHistoryDocument,
} from "./history.js";
import {
  deadlineElapsed,
  deadlineRemainingMs,
  effectiveDeadlineAt,
  reconcileDeadlinePause,
} from "./deadlines.js";
import {
  V2_GATE_DECISION_SIGNAL,
  gateDecisionDigest,
  gateDocumentKey,
  validateGateDocument,
  validateGateHistoryConsistency,
  validateGateReceiptAgainstGate,
  validateGateReceiptDocument,
  type GateDecisionRecord,
  type GateDecisionRequestOptions,
} from "./gates.js";
import {
  V2_OPERATION_RESUME_SIGNAL,
  V2_ROOT_RESUME_SIGNAL,
  signalPendingWaitStop,
  createIsolatedWorkflowEvaluator,
  createWorkflowOperationTaskDefinition,
  createWorkflowRootTaskDefinition,
  type V2DispatchAuthorizationEntry,
  type V2DispatchCheckResult,
  type V2OperationExecutionResult,
  type V2OperationTaskParams,
  type V2RootTaskServices,
  type V2WorkflowEvaluator,
  type V2WorkflowHooks,
} from "./root.js";
import {
  appendRunEvent,
  deriveActiveRunStatus,
  isTerminalStatus,
  markRunCancelled,
  markRunFailed,
  markRunResumed,
  projectHistoryOntoRun,
} from "./transitions.js";
import { validateRetainedEvents } from "./events.js";
import {
  authorizeAdmissionProject,
  createInitialAdmissionEvent,
  prepareAdmissionRequest,
  resolveNewAdmissionLimits,
  validateAdmissionInput,
  verifyArtifactSource,
  type AdmitWorkflowRequest,
  type AdmittedRun,
  type AdmissionAuthenticator,
  type ArtifactProvider,
} from "./admission.js";
import {
  artifactDigestOf,
  hydrateArtifactDocument,
  persistArtifactInTx,
  validateArtifactForAdmission,
} from "./artifacts.js";
import {
  ArtifactDocumentFamily,
  CapacityDoc,
  EventsDocumentFamily,
  GateDocumentFamily,
  GateReceiptDocumentFamily,
  HistoryDocumentFamily,
  ReceiptDocumentFamily,
  RunDocumentFamily,
  RunsIndexDoc,
  V2_EXTENSION_NAME,
  V2_ROOT_TASK_NAME,
  createV2RootTaskDefinition,
  emptyArtifactDocSeed,
  emptyEventsDocSeed,
  emptyGateDocSeed,
  emptyGateReceiptDocSeed,
  emptyHistoryDocSeed,
  emptyReceiptDocSeed,
  emptyRunDocSeed,
  type ArtifactDocumentValue,
  type EventsDocumentValue,
  type GateDocumentValue,
  type GateReceiptDocumentValue,
  type ReceiptDocumentValue,
  type RunDocumentValue,
  type CapacityDocumentValue,
  type V2CheckoutLease,
  type V2HistoryDocumentValue,
  type V2HistoryEntryValue,
} from "./documents.js";
import {
  assertReceiptPayload,
  copyReceipt,
  gateReceiptKey,
  readReceiptSnapshot,
  receiptKey,
  validateReceiptDocument,
  verifyReceiptTrustedRecord,
} from "./receipts.js";

export interface V2Clock {
  now(): number;
  setTimer?(
    callback: () => void,
    delayMs: number,
    options: { readonly background: boolean },
  ): (() => void) | undefined;
}

export interface V2HostOptions {
  /** Explicit v2 home path; otherwise `ARGOS_V2_HOME` or `~/.argos/v2/`. */
  readonly home?: string;
  /** Environment used to resolve the home and v1 override; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam for ownership checks; defaults to the effective uid. */
  readonly expectedUid?: number;
  readonly clock?: V2Clock;
  /** Injected durable storage (unit tests); defaults to the private `argos.sqlite` file. */
  readonly storage?: Storage;
  /** Artifact producer; defaults to the isolated compiler/schema supervisor. */
  readonly artifactProvider?: ArtifactProvider;
  /** Required authentication gate called before any authorization/prior-receipt lookup. */
  readonly authenticate: AdmissionAuthenticator;
  /** Workflow execution mode; defaults to `admission` (Phase 7 hold fixture) unless workflow seams are supplied. */
  readonly mode?: "admission" | "workflow";
  /** Executor adapter ports keyed by canonical executor id. */
  readonly adapters?: WorkerPortRegistry;
  /**
   * Internal test-only seam for deterministic in-process test doubles with additional executor ids.
   * The production daemon never sets this; public operator policy permits hc only.
   */
  readonly internalTestPolicyExecutors?: readonly PolicyExecutorId[];
  /** In-process evaluator seam; the production default is the isolated replay helper. */
  readonly workflowEvaluator?: V2WorkflowEvaluator;
  /** Engine version labels checked against frozen artifacts; defaults to the pinned versions. */
  readonly engineVersions?: Partial<ArtifactVersions>;
  /** Process-free test barriers around durable workflow commits. */
  readonly workflowHooks?: V2WorkflowHooks;
  /** Optional work-state callback (daemon idle-exit notification). */
  readonly onWorkChanged?: () => void;
  /** Poll interval for Phase 10 worker status checks; default `WORKER_POLL_MS_DEFAULT`. */
  readonly workerPollMs?: number;
  /** Internal test seam for a deterministic command adapter; production uses the local runner. */
  readonly commandAdapter?: WorkerAttemptAdapter;
  /**
   * Internal test-only seam for deterministic in-process checkout resolution. The production
   * daemon never sets this; it uses the trusted platform Git/worktree resolver.
   */
  readonly checkoutResolver?: CheckoutResolver;
}

export interface AdmissionTaskCount {
  readonly kind: string;
  readonly total: number;
  readonly live: number;
}

export interface AdmissionCounts {
  readonly tasks: {
    readonly total: number;
    readonly live: number;
    readonly root: number;
    readonly byKind: readonly AdmissionTaskCount[];
  };
  readonly documents: {
    readonly runs: number;
    readonly artifacts: number;
    readonly receipts: number;
    readonly events: number;
    readonly indexes: number;
  };
  readonly indexRunIds: readonly string[];
}

export interface DispatchAuthorization {
  readonly runId: string;
  readonly role: string;
  readonly projectRoot: string;
  readonly matchedRoot: string;
  readonly grant: RoleGrantValue;
  readonly workerWriteMode: WorkerWriteMode;
  readonly limits: V2PolicyLimits;
}

// ------------------------------------------------------------------ run id (ULID-like, local to v2)

const ULID_ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastRunIdTime = -1;
let lastRunIdRandom: Uint8Array | undefined;

function encodeBase32(value: bigint, length: number): string {
  let remaining = value;
  let output = "";
  for (let index = 0; index < length; index += 1) {
    const digit = Number(remaining % 32n);
    output = `${ULID_ENCODING[digit] ?? "0"}${output}`;
    remaining /= 32n;
  }
  return output;
}

function incrementRandom(bytes: Uint8Array): Uint8Array {
  const next = Uint8Array.from(bytes);
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const current = next[index] ?? 0;
    if (current < 255) {
      next[index] = current + 1;
      return next;
    }
    next[index] = 0;
  }
  return next;
}

function randomValue(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function generateRunId(now: number): string {
  let time = Math.floor(now);
  if (lastRunIdRandom === undefined || time > lastRunIdTime) {
    lastRunIdRandom = Uint8Array.from(randomBytes(10));
  } else {
    time = lastRunIdTime;
    lastRunIdRandom = incrementRandom(lastRunIdRandom);
  }
  lastRunIdTime = time;
  return `${encodeBase32(BigInt(time), 10)}${encodeBase32(randomValue(lastRunIdRandom), 16)}`;
}

function runStateEnvelopeFor(
  run: RunDocumentValue,
  history?: V2HistoryDocumentValue,
): import("../contracts.js").RunStateEnvelope {
  if (history === undefined) {
    return validateRunStateEnvelope({
      protocol: 1,
      version: 1,
      type: "run_state",
      runId: run.runId,
      status: run.status,
      cursor: run.cursor,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      result: null,
      failure: null,
      suspensionReason: null,
    });
  }
  return validateRunStateEnvelope({
    protocol: 1,
    version: 1,
    type: "run_state",
    runId: history.runId,
    status: history.status,
    cursor: history.cursor,
    createdAt: history.createdAt,
    updatedAt: history.updatedAt,
    result: history.status === "completed" ? { value: history.result as JsonValue } : null,
    failure: history.status === "failed" ? history.failure : null,
    suspensionReason:
      history.status === "suspended" ? (history.suspension?.reason ?? "suspended") : null,
  });
}

// ------------------------------------------------------------------ model stub (no model in control flow)

function createV2StubModels(): Models {
  const message = "argos v2: admission never consults a model";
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

function requireCostCapOf(run: { readonly submittedOptions?: unknown }): boolean {
  const options = run.submittedOptions;
  if (typeof options !== "object" || options === null || Array.isArray(options)) return false;
  return (options as Record<string, unknown>)["requireCostCap"] === true;
}

interface ResolvedCallTarget {
  readonly explicitCwd: boolean;
  readonly projectRoot: string;
  readonly projectMatchedRoot: string;
  readonly checkout: CheckoutIdentitySnapshot;
}

type CallTargetResolution =
  | { readonly ok: true; readonly target: ResolvedCallTarget }
  | { readonly ok: false; readonly kind: "fatal"; readonly failure: Failure }
  | {
      readonly ok: false;
      readonly kind: "suspend";
      readonly suspension: { readonly reason: string; readonly code: string };
    };

function callCwdOfArgs(kind: "agent" | "exec", args: unknown): string | undefined {
  try {
    if (kind === "agent") return normalizeAgentCommandArgs(args).cwd;
    return normalizeExecCommandArgs(args).cwd;
  } catch {
    return undefined;
  }
}

function callLimitFailure(error: unknown, fallback: string): Failure {
  if (error instanceof ArgosV2Error) {
    const code = isV2ErrorCode(error.code) ? error.code : "invalid_command";
    const message = error.message.replaceAll("\0", " ").slice(0, 500);
    return { code, message: message.length === 0 ? code : message };
  }
  return { code: "invalid_command", message: fallback };
}

type CallLimitsResolution =
  | { readonly ok: true; readonly limits: V2PolicyLimits }
  | { readonly ok: false; readonly failure: Failure };

/** Resolve an optional per-call `timeoutMs` against frozen/effective policy limits. */
function resolveAgentCallLimits(
  argsRaw: unknown,
  frozenLimits: V2PolicyLimits,
  effectiveLimits: V2PolicyLimits,
): CallLimitsResolution {
  let timeoutMs: number | undefined;
  try {
    timeoutMs = normalizeAgentCommandArgs(argsRaw).timeoutMs;
  } catch {
    return {
      ok: false,
      failure: { code: "invalid_command", message: "agent command arguments are invalid" },
    };
  }
  try {
    return {
      ok: true,
      limits: narrowCallAttemptLimit(frozenLimits, effectiveLimits, timeoutMs),
    };
  } catch (error) {
    return { ok: false, failure: callLimitFailure(error, "agent timeoutMs is invalid") };
  }
}

/** SDK operations supported by the Phase 13 workflow evaluator. */
const WORKFLOW_SUPPORTED_OPERATIONS = ["agent", "exec", "parallel", "gate", "sleep", "session"] as const;

function checkSessionTemplate(
  snapshot: PolicySnapshotValue,
  currentPolicy: V2PolicyValue,
  target: string,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly frozen: boolean; readonly failure: Failure } {
  try {
    requireFrozenSessionTemplate(snapshot, target);
  } catch (error) {
    const code = isArgosV2Error(error) ? error.code : "session_unsupported";
    const message = isArgosV2Error(error) ? error.message : "the role target is not a session-capable template";
    return { ok: false, frozen: true, failure: { code, message } };
  }
  try {
    requireCurrentSessionTemplate(currentPolicy, target);
  } catch (error) {
    const code = isArgosV2Error(error) ? error.code : "session_unsupported";
    const message = isArgosV2Error(error) ? error.message : "the role target is not a session-capable template";
    return { ok: false, frozen: false, failure: { code, message } };
  }
  return { ok: true };
}

interface ResolvedCommandPolicy {
  readonly commandName: string;
  readonly command: PolicyCommandValue;
  readonly argv: readonly string[];
  readonly workerWriteMode: WorkerWriteMode;
  readonly maxConcurrentWorkers: number;
  readonly exclusiveCheckout: boolean;
  readonly limits: V2PolicyLimits;
}

type CommandPolicyResolution =
  | { readonly ok: true; readonly resolved: ResolvedCommandPolicy }
  | {
      readonly ok: false;
      readonly suspend: boolean;
      readonly failure: Failure;
    };

/** Resolve one exec command against the frozen snapshot, current policy and policy write grant. */
function resolveCommandPolicy(
  argsRaw: unknown,
  snapshot: PolicySnapshotValue,
  currentPolicy: V2PolicyValue,
  branchConcurrent: boolean,
  effectiveLimits: V2PolicyLimits,
  frozenLimits: V2PolicyLimits,
): CommandPolicyResolution {
  let args;
  try {
    args = normalizeExecCommandArgs(argsRaw);
  } catch {
    return {
      ok: false,
      suspend: false,
      failure: { code: "invalid_command", message: "exec command arguments are invalid" },
    };
  }
  let frozen: PolicyCommandValue;
  try {
    frozen = requireFrozenCommandGrant(snapshot, args.command);
  } catch (error) {
    if (error instanceof ArgosV2Error && error.code === "invalid_run_state") {
      return {
        ok: false,
        suspend: false,
        failure: { code: "invalid_run_state", message: "the frozen command definition is invalid" },
      };
    }
    return {
      ok: false,
      suspend: false,
      failure: { code: "policy_denied", message: "the requested command was not frozen at admission" },
    };
  }
  let current: PolicyCommandValue;
  try {
    current = requireCurrentCommandGrant(currentPolicy, args.command);
  } catch {
    return {
      ok: false,
      suspend: true,
      failure: {
        code: "policy_denied",
        message: "the requested command is not granted by the current operator policy",
      },
    };
  }
  if (!samePolicyCommand(frozen, current)) {
    return {
      ok: false,
      suspend: true,
      failure: {
        code: "policy_denied",
        message: "the command definition no longer matches its frozen grant",
      },
    };
  }
  if (args.args.length > 0 && !frozen.allowArgs) {
    return {
      ok: false,
      suspend: false,
      failure: { code: "policy_denied", message: "this command does not permit workflow-supplied arguments" },
    };
  }
  let callLimits: V2PolicyLimits;
  try {
    callLimits = narrowCallAttemptLimit(frozenLimits, effectiveLimits, args.timeoutMs);
  } catch (error) {
    return { ok: false, suspend: false, failure: callLimitFailure(error, "exec timeoutMs is invalid") };
  }
  const access = resolveWorkerAccess({
    callWriteMode: frozen.write,
    frozenWorkerWriteGrant: snapshot.workers?.write,
    currentWorkerWriteGrant: currentPolicy.workers.write,
    capabilities: COMMAND_WORKER_CAPABILITIES,
    branchConcurrent,
    verifiedCheckout: false,
    maxConcurrentWorkersPerRun: effectiveLimits.maxConcurrentWorkersPerRun,
  });
  if (!access.ok) {
    const suspend =
      access.stage === "capability" ||
      (access.stage === "policy" && !(access.code === "invalid_command" || access.deniedBy === "frozen"));
    return {
      ok: false,
      suspend,
      failure: { code: access.code, message: access.message },
    };
  }
  const argv = [...frozen.argv, ...(frozen.allowArgs ? args.args : [])];
  const limits: V2PolicyLimits = Object.freeze({
    ...callLimits,
    attemptMs: Math.max(1, Math.min(callLimits.attemptMs, frozen.timeoutMs)),
  });
  return {
    ok: true,
    resolved: {
      commandName: args.command,
      command: frozen,
      argv,
      workerWriteMode: access.workerWriteMode,
      maxConcurrentWorkers: access.maxConcurrentWorkers,
      exclusiveCheckout: access.exclusiveCheckout,
      limits,
    },
  };
}

function checkoutLeaseScope(lease: Pick<V2CheckoutLease, "checkoutKey" | "checkoutRootId">): {
  readonly checkoutKey: string;
  readonly checkoutRootId?: string;
} {
  return {
    checkoutKey: lease.checkoutKey,
    ...(lease.checkoutRootId === undefined ? {} : { checkoutRootId: lease.checkoutRootId }),
  };
}

function checkoutBlockerFromLease(
  lease: V2CheckoutLease,
  homeIdentity: string,
): RunCheckoutBlockerDiagnostic {
  return {
    runId: lease.runId,
    attemptId: lease.launchId,
    attemptNumber: lease.attempt,
    generation: lease.generation,
    checkout: checkoutPublicRef(homeIdentity, lease.checkoutKey, lease.checkoutRootId),
  };
}

/**
 * Build the bounded public checkout diagnostics for one run inside the status snapshot
 * transaction: waiting queue entries (with an assigned blocker when one exists) and inspection
 * holds (including durable holds retained across restart). Paths never leave this function.
 */
function buildRunCheckoutDiagnostic(
  homeIdentity: string,
  runId: string,
  history: V2HistoryDocumentValue | undefined,
  capacity: Partial<CapacityDocumentValue> | undefined,
  runCheckoutKey: string | undefined,
): V2RunCheckoutDiagnostic {
  if (history === undefined) {
    return { enforcesReadOnly: false, enforcesWorktreeIsolation: false, requests: [] };
  }
  const queue = Array.isArray(capacity?.queue) ? capacity.queue : [];
  const leases = capacity?.checkoutLeases ?? {};
  const exclusive = capacity?.exclusiveCheckouts ?? {};
  const requests: RunCheckoutRequestDiagnostic[] = [];

  for (const attempt of history.workerAttempts) {
    if (attempt.inspectionHold !== true) continue;
    const key = attempt.checkout?.key ?? runCheckoutKey;
    if (key === undefined) continue;
    const lease = leases[attempt.launchId];
    const generation = attempt.generation ?? lease?.generation;
    const mode = isAgentWriteMode(attempt.workerWriteMode) ? attempt.workerWriteMode : "read-only";
    requests.push({
      operationKey: attempt.operationKey,
      branchPath: attempt.branchPath,
      ordinal: attempt.ordinal,
      attempt: attempt.attempt,
      mode,
      state: "held",
      reason: "inspection_hold",
      exclusive: attempt.exclusiveCheckout,
      checkout: checkoutPublicRef(homeIdentity, key, attempt.checkout?.rootId),
      attemptId: attempt.launchId,
      ...(generation === undefined || generation < 1 ? {} : { generation }),
      blockingRunId: runId,
      blockingAttemptId: attempt.launchId,
      ...(generation === undefined || generation < 1 ? {} : { blockingGeneration: generation }),
    });
  }

  for (const entry of history.entries) {
    if (entry.kind !== "agent" || entry.status !== "pending" || entry.workerReserved !== false) {
      continue;
    }
    const queued = queue.find(
      (candidate) =>
        candidate.runId === runId &&
        candidate.operationKey === entry.key &&
        candidate.branchPath === entry.branchPath &&
        candidate.ordinal === entry.ordinal &&
        candidate.attempt === entry.attempt,
    );
    if (queued === undefined) continue;
    const key = queued.checkoutKey;
    const scope = {
      checkoutKey: key,
      ...(queued.checkoutRootId === undefined ? {} : { checkoutRootId: queued.checkoutRootId }),
    };
    const checkout = checkoutPublicRef(homeIdentity, key, queued.checkoutRootId);
    const queueScope = (candidate: (typeof queue)[number]) => ({
      checkoutKey: candidate.checkoutKey,
      ...(candidate.checkoutRootId === undefined
        ? {}
        : { checkoutRootId: candidate.checkoutRootId }),
    });
    const conflictingLeases = Object.values(leases).filter((lease) =>
      checkoutScopesConflict(checkoutLeaseScope(lease), scope),
    );
    const earlierAny = queue.some(
      (candidate) =>
        candidate.ticket < queued.ticket &&
        checkoutScopesConflict(queueScope(candidate), scope),
    );
    const earlierExclusive = queue.some(
      (candidate) =>
        candidate.ticket < queued.ticket &&
        candidate.exclusive &&
        checkoutScopesConflict(queueScope(candidate), scope),
    );
    const holderLease = conflictingLeases.find((lease) => lease.exclusive);
    let holderLaunch = holderLease?.launchId;
    if (holderLaunch === undefined) {
      for (const [exclusiveKey, exclusiveLaunch] of Object.entries(exclusive)) {
        if (exclusiveLaunch === undefined) continue;
        const mapped = leases[exclusiveLaunch];
        if (mapped !== undefined) {
          if (checkoutScopesConflict(checkoutLeaseScope(mapped), scope)) {
            holderLaunch = exclusiveLaunch;
            break;
          }
        } else if (exclusiveKey === key) {
          holderLaunch = exclusiveLaunch;
          break;
        }
      }
    }
    const activeReaders = conflictingLeases.length;
    let reason: "queue" | "capacity";
    let blocker: RunCheckoutBlockerDiagnostic | undefined;
    if (queued.exclusive) {
      if (earlierAny || activeReaders > 0 || holderLaunch !== undefined) {
        reason = "queue";
        if (holderLease !== undefined) {
          blocker = checkoutBlockerFromLease(holderLease, homeIdentity);
        }
        if (blocker === undefined && holderLaunch !== undefined) {
          const mapped = leases[holderLaunch];
          if (mapped !== undefined) blocker = checkoutBlockerFromLease(mapped, homeIdentity);
        }
        if (blocker === undefined && earlierAny) {
          const earlier = queue
            .filter(
              (candidate) =>
                candidate.ticket < queued.ticket &&
                checkoutScopesConflict(queueScope(candidate), scope),
            )
            .sort((left, right) => left.ticket - right.ticket)[0];
          if (earlier !== undefined) blocker = { runId: earlier.runId, checkout };
        }
        if (blocker === undefined && activeReaders > 0) {
          const active = conflictingLeases
            .slice()
            .sort(
              (left, right) =>
                left.generation - right.generation || left.launchId.localeCompare(right.launchId),
            )[0];
          if (active !== undefined) blocker = checkoutBlockerFromLease(active, homeIdentity);
        }
      } else {
        reason = "capacity";
      }
    } else if (earlierExclusive || holderLaunch !== undefined) {
      reason = "queue";
      if (holderLease !== undefined) {
        blocker = checkoutBlockerFromLease(holderLease, homeIdentity);
      }
      if (blocker === undefined && holderLaunch !== undefined) {
        const mapped = leases[holderLaunch];
        if (mapped !== undefined) blocker = checkoutBlockerFromLease(mapped, homeIdentity);
      }
      if (blocker === undefined && earlierExclusive) {
        const earlier = queue
          .filter(
            (candidate) =>
              candidate.ticket < queued.ticket &&
              candidate.exclusive &&
              checkoutScopesConflict(queueScope(candidate), scope),
          )
          .sort((left, right) => left.ticket - right.ticket)[0];
        if (earlier !== undefined) blocker = { runId: earlier.runId, checkout };
      }
    } else {
      reason = "capacity";
    }
    requests.push({
      operationKey: entry.key,
      branchPath: entry.branchPath,
      ordinal: entry.ordinal,
      attempt: entry.attempt,
      mode: queued.mode,
      state: "waiting",
      reason,
      exclusive: queued.exclusive,
      checkout,
      ...(blocker?.runId === undefined ? {} : { blockingRunId: blocker.runId }),
      ...(blocker?.attemptId === undefined ? {} : { blockingAttemptId: blocker.attemptId }),
      ...(blocker?.generation === undefined
        ? {}
        : { blockingGeneration: blocker.generation }),
    });
  }
  return { enforcesReadOnly: false, enforcesWorktreeIsolation: false, requests };
}

// ------------------------------------------------------------------ host

export class V2Host {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #home: V2HomeIdentity;
  readonly #storage: Storage;
  readonly #dbPath: string | undefined;
  readonly #clock: V2Clock;
  readonly #authenticate: AdmissionAuthenticator;
  readonly #artifactProvider: ArtifactProvider;
  readonly #rootTask: ReturnType<typeof createV2RootTaskDefinition>;
  readonly #workflowRootTask: ReturnType<typeof createWorkflowRootTaskDefinition> | undefined;
  readonly #rootConversationId: ConversationId;
  readonly #workflowMode: boolean;
  readonly #adapters: WorkerPortRegistry;
  readonly #policyExecutors: readonly PolicyExecutorId[];
  readonly #engineVersions: ArtifactVersions;
  readonly #fence = new RunLaunchFence();
  readonly #inflightLaunches = new Map<string, Map<string, Promise<WorkerLaunchResult>>>();
  readonly #workerPollMs: number;
  readonly #commandAdapter: WorkerAttemptAdapter;
  readonly #checkoutResolver: CheckoutResolver;
  #writerBarrierActive = false;
  #workChangedListener: (() => void) | undefined;
  readonly #workSubscribers = new Set<() => void>();
  #closed = false;

  private constructor(init: {
    harness: Harness;
    context: Context;
    home: V2HomeIdentity;
    storage: Storage;
    dbPath?: string;
    clock: V2Clock;
    authenticate: AdmissionAuthenticator;
    artifactProvider: ArtifactProvider;
    rootTask: ReturnType<typeof createV2RootTaskDefinition>;
    workflowRootTask?: ReturnType<typeof createWorkflowRootTaskDefinition>;
    rootConversationId: ConversationId;
    workflowMode: boolean;
    adapters: WorkerPortRegistry;
    policyExecutors: readonly PolicyExecutorId[];
    engineVersions: ArtifactVersions;
    onWorkChanged?: () => void;
    workerPollMs?: number;
    commandAdapter: WorkerAttemptAdapter;
    checkoutResolver: CheckoutResolver;
  }) {
    this.#harness = init.harness;
    this.#context = init.context;
    this.#home = init.home;
    this.#storage = init.storage;
    if (init.dbPath !== undefined) this.#dbPath = init.dbPath;
    this.#clock = init.clock;
    this.#authenticate = init.authenticate;
    this.#artifactProvider = init.artifactProvider;
    this.#rootTask = init.rootTask;
    this.#workflowRootTask = init.workflowRootTask;
    this.#rootConversationId = init.rootConversationId;
    this.#workflowMode = init.workflowMode;
    this.#adapters = init.adapters;
    this.#policyExecutors = init.policyExecutors;
    this.#engineVersions = init.engineVersions;
    this.#workChangedListener = init.onWorkChanged;
    this.#workerPollMs = init.workerPollMs ?? WORKER_POLL_MS_DEFAULT;
    this.#commandAdapter = init.commandAdapter;
    this.#checkoutResolver = init.checkoutResolver;
  }

  static async open(options: V2HostOptions): Promise<V2Host> {
    if (typeof options.authenticate !== "function") {
      throw new ArgosV2Error("invalid_request", "a v2 host requires an authentication gate");
    }
    const workflowMode =
      options.mode === "workflow" ||
      (options.mode === undefined &&
        (options.adapters !== undefined ||
          options.workflowEvaluator !== undefined ||
          options.workflowHooks !== undefined));
    const adapters: WorkerPortRegistry = options.adapters ?? Object.create(null);
    const policyExecutors: readonly PolicyExecutorId[] = Object.freeze(
      options.internalTestPolicyExecutors === undefined
        ? ["hc"]
        : [...options.internalTestPolicyExecutors],
    );
    const engineVersions: ArtifactVersions = {
      sdk: options.engineVersions?.sdk ?? PINNED_SDK_VERSION,
      compiler: options.engineVersions?.compiler ?? PINNED_COMPILER_VERSION,
      runtime: options.engineVersions?.runtime ?? process.version,
    };
    const home = openV2Home({
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }),
      create: true,
    });
    let storage: Storage;
    let dbPath: string | undefined;
    if (options.storage !== undefined) {
      storage = options.storage;
    } else {
      const path = v2DatabasePath(home);
      assertV2StoragePathsSafe(path, home.uid);
      ensureV2StorageIdentity(home, home.uid);
      const opened = await openNodeSqliteStorage(path);
      try {
        enforceV2StorageModes(path, home.uid);
      } catch (error) {
        try {
          await opened.close(BACKGROUND_CONTEXT);
        } catch {
          // Preserve the mode refusal.
        }
        throw error;
      }
      storage = opened;
      dbPath = path;
    }

    const rootTask = createV2RootTaskDefinition();
    const registry = createRegistry();
    const clock: V2Clock = options.clock ?? { now: () => Date.now() };
    let hostRef: V2Host | undefined;
    let workflowRootTask: ReturnType<typeof createWorkflowRootTaskDefinition> | undefined;
    if (workflowMode) {
      const services: V2RootTaskServices = {
        now: () => clock.now(),
        engineVersions,
        evaluate: options.workflowEvaluator ?? createIsolatedWorkflowEvaluator({ engineVersions }),
        dispatchAuthorization: (run, history, commands) => {
          if (hostRef === undefined) {
            throw new ArgosV2Error("internal_error", "the v2 host is not ready");
          }
          return hostRef.authorizeWorkflowDispatch(run, history, commands);
        },
        runOperation: (params) => {
          if (hostRef === undefined) {
            throw new ArgosV2Error("internal_error", "the v2 host is not ready");
          }
          return hostRef.executeWorkflowOperation(params);
        },
        cleanupWorkerAttempts: (runId, launchIds) => {
          if (hostRef === undefined) {
            throw new ArgosV2Error("internal_error", "the v2 host is not ready");
          }
          return hostRef.cleanupWorkerAttempts(runId, launchIds);
        },
        ...(options.workflowHooks === undefined ? {} : { hooks: options.workflowHooks }),
        notifyWorkChanged: () => {
          hostRef?.notifyWorkChanged();
        },
        checkoutRef: (checkoutKey, checkoutRootId) =>
          checkoutPublicRef(home.identity, checkoutKey, checkoutRootId),
      };
      const operationTask = createWorkflowOperationTaskDefinition(services);
      workflowRootTask = createWorkflowRootTaskDefinition(services, operationTask);
      registry.install(
        defineExtension({
          name: V2_EXTENSION_NAME,
          tasks: [workflowRootTask, operationTask],
        }),
      );
    } else {
      registry.install(defineExtension({ name: V2_EXTENSION_NAME, tasks: [rootTask] }));
    }
    const harnessOptions = {
      models: createV2StubModels(),
      registry,
      now: () => clock.now(),
      ...(clock.setTimer === undefined
        ? {}
        : { setTimer: clock.setTimer.bind(clock) }),
      onReport: () => undefined,
    };
    const context = BACKGROUND_CONTEXT;
    let harness: Harness;
    let rootConversationId: ConversationId;
    try {
      harness = await Harness.open(storage, harnessOptions, context);
      const root = await harness.root(context);
      rootConversationId = root.id;
      if (dbPath !== undefined) enforceV2StorageModes(dbPath, home.uid);
    } catch (error) {
      try {
        await storage.close(context);
      } catch {
        // Opening may already have closed the storage.
      }
      throw error;
    }
    const provider: ArtifactProvider =
      options.artifactProvider ??
      ((source: string) =>
        workflowMode
          ? validateWorkflowSource(source, { supportedOperations: WORKFLOW_SUPPORTED_OPERATIONS })
          : validateWorkflowSource(source));
    const host = new V2Host({
      harness,
      context,
      home,
      storage,
      ...(dbPath === undefined ? {} : { dbPath }),
      clock,
      authenticate: options.authenticate,
      artifactProvider: provider,
      rootTask,
      ...(workflowRootTask === undefined ? {} : { workflowRootTask }),
      rootConversationId,
      workflowMode,
      adapters,
      policyExecutors,
      engineVersions,
      ...(options.onWorkChanged === undefined ? {} : { onWorkChanged: options.onWorkChanged }),
      ...(options.workerPollMs === undefined ? {} : { workerPollMs: options.workerPollMs }),
      commandAdapter:
        options.commandAdapter ??
        createCommandWorkerAdapter({
          env: options.env ?? process.env,
          now: () => clock.now(),
        }),
      checkoutResolver:
        options.checkoutResolver ??
        ((projectRoot: string) => resolveCheckoutIdentity(projectRoot)),
    });
    hostRef = host;
    if (workflowMode) {
      try {
        await host.#ensureHomeCapacity();
        await host.#reconcileRecoveredAttempts();
        await host.#refreshWriterBarrier();
      } catch (error) {
        try {
          await host.close();
        } catch {
          // Preserve the fail-closed startup refusal.
        }
        throw error;
      }
      host.#harness.resume();
    }
    return host;
  }

  get home(): V2HomeIdentity {
    return this.#home;
  }

  get closed(): boolean {
    return this.#closed;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new ArgosV2Error("lock_unavailable", "the argos v2 host is closed");
    }
  }

  #checkoutForProject(
    projectRoot: string,
  ): { readonly ok: true; readonly identity: CheckoutIdentitySnapshot } | Extract<CheckoutResolution, { readonly ok: false }> {
    let resolution: CheckoutResolution;
    try {
      resolution = this.#checkoutResolver(projectRoot);
    } catch {
      resolution = {
        ok: false,
        code: "ambiguous_lookup",
        message: "the checkout identity could not be determined unambiguously",
      };
    }
    if (!resolution.ok) return resolution;
    const issue = checkoutIdentityError(resolution.identity, "resolved checkout identity");
    if (issue !== null) {
      return {
        ok: false,
        code: "ambiguous_lookup",
        message: "the resolved checkout identity is invalid",
      };
    }
    if (!checkoutMatchesProjectRoot(resolution.identity, projectRoot)) {
      return {
        ok: false,
        code: "ambiguous_lookup",
        message: "the resolved checkout identity does not match the project",
      };
    }
    return { ok: true, identity: copyCheckoutIdentity(resolution.identity) };
  }

  #requireAdmissionCheckout(projectRoot: string): CheckoutIdentitySnapshot {
    const checked = this.#checkoutForProject(projectRoot);
    if (!checked.ok) {
      throw new ArgosV2Error(
        "project_not_allowed",
        `the project checkout identity could not be verified (${checked.code})`,
      );
    }
    return checked.identity;
  }

  /**
   * Resolve the effective call project and checkout for one worker operation. With no explicit
   * `cwd` the frozen run project/checkout behavior is unchanged; with `cwd` the real path is
   * authorized against both frozen and current allowed roots, resolved to its own checkout and
   * compared with the frozen intent so symlink retargeting or checkout replacement is refused
   * before launch.
   */
  #resolveCallTarget(input: {
    readonly cwd: string | undefined;
    readonly frozenProjectRoot: string | undefined;
    readonly frozenCheckout: CheckoutIdentitySnapshot | undefined;
    readonly run: RunDocumentValue;
    readonly runProjectRoot: string;
    readonly runProjectMatchedRoot: string;
    readonly snapshot: PolicySnapshotValue;
    readonly currentPolicy: V2PolicyValue;
    readonly requireFrozenEntry: boolean;
  }): CallTargetResolution {
    type CallTargetFailure = Extract<CallTargetResolution, { readonly ok: false }>;
    const suspend = (reason: string, code: string): CallTargetFailure => ({
      ok: false,
      kind: "suspend",
      suspension: { reason: reason.replaceAll("\0", " ").slice(0, 500), code },
    });
    const fatal = (code: V2ErrorCode, message: string): CallTargetFailure => ({
      ok: false,
      kind: "fatal",
      failure: { code, message: message.replaceAll("\0", " ").slice(0, 500) || code },
    });
    let runCheckout: CheckoutIdentitySnapshot | undefined;
    if (input.run.checkout !== undefined) {
      try {
        runCheckout = requireCheckoutIdentity(input.run.checkout, "run checkout identity");
      } catch {
        return fatal("invalid_run_state", "the stored run checkout identity is invalid");
      }
      if (!checkoutMatchesProjectRoot(runCheckout, input.run.projectRoot)) {
        return fatal(
          "invalid_run_state",
          "the stored run checkout identity does not match the project root",
        );
      }
    }
    const resolveRunCheckout = ():
      | { readonly ok: true; readonly identity: CheckoutIdentitySnapshot }
      | CallTargetFailure => {
      const resolved = this.#checkoutForProject(input.runProjectRoot);
      if (!resolved.ok) {
        return suspend(
          `project_not_allowed: the project checkout identity could not be verified (${resolved.code})`,
          "project_not_allowed",
        );
      }
      if (runCheckout !== undefined && !sameCheckoutIdentity(runCheckout, resolved.identity)) {
        return suspend(
          "project_not_allowed: the checkout identity changed before launch",
          "project_not_allowed",
        );
      }
      return { ok: true, identity: resolved.identity };
    };
    if (input.cwd === undefined) {
      const resolvedRun = resolveRunCheckout();
      if (!resolvedRun.ok) return resolvedRun;
      if (
        input.frozenProjectRoot !== undefined &&
        input.frozenProjectRoot !== input.runProjectRoot
      ) {
        return fatal(
          "invalid_run_state",
          "the operation intent project does not match the run",
        );
      }
      if (
        input.frozenCheckout !== undefined &&
        !sameCheckoutIdentity(input.frozenCheckout, resolvedRun.identity)
      ) {
        return suspend(
          "project_not_allowed: the checkout identity changed before launch",
          "project_not_allowed",
        );
      }
      return {
        ok: true,
        target: {
          explicitCwd: false,
          projectRoot: input.runProjectRoot,
          projectMatchedRoot: input.runProjectMatchedRoot,
          checkout: resolvedRun.identity,
        },
      };
    }
    const callProject = resolveCallProject(
      input.cwd,
      input.snapshot.allowedProjectRoots,
      input.currentPolicy,
    );
    if (!callProject.ok) {
      if (callProject.code === "invalid_command" || callProject.deniedBy === "frozen") {
        return fatal(callProject.code, callProject.message);
      }
      return suspend(`${callProject.code}: ${callProject.message}`, callProject.code);
    }
    if (
      input.requireFrozenEntry &&
      (input.frozenProjectRoot === undefined || input.frozenCheckout === undefined)
    ) {
      return fatal(
        "invalid_run_state",
        "the operation intent has no frozen project or checkout identity",
      );
    }
    const resolvedCall = this.#checkoutForProject(callProject.projectRoot);
    if (!resolvedCall.ok) {
      return suspend(
        `project_not_allowed: the project checkout identity could not be verified (${resolvedCall.code})`,
        "project_not_allowed",
      );
    }
    if (
      input.frozenProjectRoot !== undefined &&
      input.frozenProjectRoot !== callProject.projectRoot
    ) {
      return suspend(
        "project_not_allowed: the call project root changed before launch",
        "project_not_allowed",
      );
    }
    if (
      input.frozenCheckout !== undefined &&
      !sameCheckoutIdentity(input.frozenCheckout, resolvedCall.identity)
    ) {
      return suspend(
        "project_not_allowed: the checkout identity changed before launch",
        "project_not_allowed",
      );
    }
    if (runCheckout !== undefined) {
      const resolvedRun = resolveRunCheckout();
      if (!resolvedRun.ok) return resolvedRun;
    }
    return {
      ok: true,
      target: {
        explicitCwd: true,
        projectRoot: callProject.projectRoot,
        projectMatchedRoot: callProject.matchedRoot,
        checkout: resolvedCall.identity,
      },
    };
  }

  async #homeWriterBarrier(): Promise<boolean> {
    const doc = await this.#harness.snapshot(CapacityDoc, this.#context);
    if (doc === undefined) return false;
    return capacityWriterBarrierActive(doc);
  }

  async #refreshWriterBarrier(): Promise<void> {
    this.#writerBarrierActive = await this.#homeWriterBarrier();
  }

  /**
   * Rebuild the shared home worker/checkout capacity from the authoritative per-run histories in
   * one serialized transaction. Every indexed history must be readable and valid (fail closed,
   * never silently dropping a live reservation). Legacy live owners without a versioned checkout
   * snapshot keep their old path key with no inferred root identity and raise a home-wide writer
   * barrier until every owning attempt verifiably drains/reconciles; the current project path is
   * never used to infer historical identity. Contradictory verified owners fail startup closed,
   * while multiple legacy owners on distinct old paths may coexist under the shared barrier.
   */
  async #ensureHomeCapacity(): Promise<void> {
    let nextBarrierActive = false;
    try {
      await this.#harness.commit(async (tx: Tx) => {
        const index = (await tx.doc(RunsIndexDoc)) as unknown as { readonly ids: unknown[] };
        const ids = index.ids.filter((id): id is string => typeof id === "string");
        let active = 0;
        const checkoutWorkers: Record<string, number> = {};
        const exclusiveCheckouts: Record<string, string> = {};
        const checkoutOwners: Record<string, string> = {};
        const checkoutLeases: Record<string, V2CheckoutLease> = {};
        const queueHistories = new Map<string, ReconcileQueueHistory>();
        const barrierLaunches = new Set<string>();
        const ownerScopes = new Map<string, { readonly checkoutKey: string; readonly checkoutRootId?: string; readonly exclusive: boolean; readonly legacyUnmappable: boolean }>();
        const addOwner = (
          key: string,
          rootId: string | undefined,
          launchId: string,
          exclusive: boolean,
          legacyUnmappable = false,
        ): void => {
          if (Object.prototype.hasOwnProperty.call(checkoutOwners, launchId)) {
            throw new ArgosV2Error(
              "invalid_run_state",
              "home capacity rebuild found a duplicate checkout owner",
            );
          }
          const scope = {
            checkoutKey: key,
            ...(rootId === undefined ? {} : { checkoutRootId: rootId }),
          };
          for (const existing of ownerScopes.values()) {
            if (
              checkoutScopesConflict(
                {
                  checkoutKey: existing.checkoutKey,
                  ...(existing.checkoutRootId === undefined
                    ? {}
                    : { checkoutRootId: existing.checkoutRootId }),
                },
                scope,
              )
            ) {
              const bothLegacyDistinct =
                existing.legacyUnmappable &&
                legacyUnmappable &&
                existing.checkoutKey !== key;
              if ((existing.exclusive || exclusive) && !bothLegacyDistinct) {
                throw new ArgosV2Error(
                  "invalid_run_state",
                  existing.exclusive
                    ? "home capacity rebuild found conflicting exclusive checkout holders"
                    : "home capacity rebuild found an exclusive checkout holder with active readers",
                );
              }
            }
          }
          if (exclusive && exclusiveCheckouts[key] !== undefined) {
            throw new ArgosV2Error(
              "invalid_run_state",
              "home capacity rebuild found conflicting exclusive checkout holders",
            );
          }
          const workers = checkoutWorkers[key] ?? 0;
          if (exclusive) exclusiveCheckouts[key] = launchId;
          checkoutWorkers[key] = workers + 1;
          checkoutOwners[launchId] = key;
          ownerScopes.set(launchId, { ...scope, exclusive, legacyUnmappable });
        };
        const addLeaseOwner = (
          key: string,
          rootId: string | undefined,
          history: V2HistoryDocumentValue,
          attempt: import("./documents.js").V2WorkerAttemptState,
          legacyUnmappable = false,
        ): void => {
          addOwner(key, rootId, attempt.launchId, attempt.exclusiveCheckout, legacyUnmappable);
          const mode = isAgentWriteMode(attempt.workerWriteMode) ? attempt.workerWriteMode : "read-only";
          checkoutLeases[attempt.launchId] = {
            checkoutKey: key,
            ...(rootId === undefined ? {} : { checkoutRootId: rootId }),
            runId: history.runId,
            operationKey: attempt.operationKey,
            branchPath: attempt.branchPath,
            ordinal: attempt.ordinal,
            attempt: attempt.attempt,
            launchId: attempt.launchId,
            generation: attempt.generation !== undefined && attempt.generation >= 1 ? attempt.generation : 0,
            mode,
            exclusive: attempt.exclusiveCheckout,
            route: attempt.routingDigest,
            name: attempt.name,
            labels: { ...attempt.labels },
            terminal:
              attempt.handle === null
                ? null
                : {
                    address: attempt.handle.address,
                    name: attempt.handle.name,
                    target: attempt.handle.target,
                    projectRoot: attempt.handle.projectRoot,
                  },
          };
        };
        for (const runId of ids) {
          const raw = await tx.doc(HistoryDocumentFamily, runId, emptyHistoryDocSeed(runId));
          let history;
          try {
            history = validateHistoryDocument(raw, runId);
          } catch (error) {
            throw new ArgosV2Error(
              "invalid_run_state",
              `home capacity rebuild could not validate history for run ${runId}`,
              { cause: error },
            );
          }
          const runRaw = (await tx.doc(RunDocumentFamily, runId, emptyRunDocSeed())) as unknown as RunDocumentValue;
          const runCheckout =
            runRaw.checkout === undefined
              ? undefined
              : requireCheckoutIdentity(runRaw.checkout, "run checkout identity");
          queueHistories.set(runId, {
            history,
            checkoutKey: runCheckout?.key ?? runRaw.projectRoot,
            ...(runCheckout === undefined ? {} : { checkoutRootId: runCheckout.rootId }),
          });
          active += history.reservations.activeWorkers;
          for (const attempt of history.workerAttempts) {
            if (
              attempt.checkoutHeld &&
              (attempt.cleanup === "done" || attempt.phase === "abandoned") &&
              attempt.inspectionHold !== true
            ) {
              throw new ArgosV2Error(
                "invalid_run_state",
                "home capacity rebuild found a stopped attempt still claiming its checkout",
              );
            }
            if (attempt.checkout !== undefined) {
              if (!attempt.checkoutHeld) continue;
              addLeaseOwner(attempt.checkout.key, attempt.checkout.rootId, history, attempt);
              continue;
            }
            if (!legacyAttemptPossiblyLive(attempt)) continue;
            if (!attempt.checkoutHeld) {
              barrierLaunches.add(attempt.launchId);
              continue;
            }
            const mapping = mapLegacyCheckoutOwner(attempt);
            barrierLaunches.add(attempt.launchId);
            addLeaseOwner(mapping.fallbackKey, undefined, history, attempt, true);
          }
        }
        const writerBarrier =
          barrierLaunches.size === 0
            ? null
            : {
                version: 1 as const,
                launches: [...barrierLaunches].sort(),
                reason: "unverified legacy checkout owners remain",
              };
        await setHomeCapacityState(tx, {
          activeWorkers: active,
          checkoutWorkers,
          exclusiveCheckouts,
          checkoutOwners,
          checkoutLeases,
          writerBarrier,
        });
        await reconcileHomeCheckoutQueue(tx, queueHistories, this.#clock.now());
        nextBarrierActive = writerBarrier !== null;
      }, this.#context);
      this.#writerBarrierActive = nextBarrierActive;
    } catch (error) {
      if (error instanceof ArgosV2Error) throw error;
      throw new ArgosV2Error("invalid_run_state", "home capacity rebuild failed", { cause: error });
    }
  }

  async #authenticateRequest(request: AdmitWorkflowRequest): Promise<void> {
    try {
      await this.#authenticate(request);
    } catch {
      throw new ArgosV2Error("unauthorized", "admission is not authorized");
    }
  }

  async #obtainArtifact(source: string): Promise<ArtifactEnvelope> {
    try {
      return await this.#artifactProvider(source);
    } catch (error) {
      if (isArgosV2Error(error)) throw error;
      throw new ArgosV2Error("internal_error", "artifact creation failed");
    }
  }

  async #verifyReceiptTrusted(
    receipt: Readonly<ReceiptDocumentValue>,
    runRaw: Readonly<RunDocumentValue> | undefined,
    artifactRaw: Readonly<ArtifactDocumentValue> | undefined,
  ): Promise<RunDocumentValue> {
    if (runRaw === undefined || runRaw.runId === "") {
      throw new ArgosV2Error("invalid_run_state", "stored receipt references a missing run");
    }
    const run = JSON.parse(JSON.stringify(runRaw)) as RunDocumentValue;
    if (
      run.runId !== receipt.runId ||
      typeof run.status !== "string" ||
      run.rootTaskId !== receipt.rootTaskId ||
      run.requestId !== receipt.requestId ||
      run.requestDigest !== receipt.requestDigest ||
      run.homeIdentity !== receipt.homeIdentity ||
      run.artifactDigest !== receipt.artifactDigest ||
      typeof run.projectRoot !== "string"
    ) {
      throw new ArgosV2Error("invalid_run_state", "stored receipt does not match its trusted run record");
    }
    if (artifactRaw === undefined || artifactRaw.artifactDigest === "") {
      throw new ArgosV2Error("invalid_run_state", "stored receipt references a missing artifact");
    }
    let artifact;
    try {
      artifact = hydrateArtifactDocument(
        JSON.parse(JSON.stringify(artifactRaw)) as unknown as ArtifactDocumentValue,
        receipt.artifactDigest,
      );
    } catch {
      throw new ArgosV2Error("invalid_run_state", "stored receipt references an invalid artifact document");
    }
    try {
      verifyReceiptTrustedRecord({
        receipt,
        run: {
          runId: run.runId,
          rootTaskId: run.rootTaskId,
          requestId: run.requestId,
          requestDigest: run.requestDigest,
          homeIdentity: run.homeIdentity,
          artifactDigest: run.artifactDigest,
          projectRoot: run.projectRoot,
          input: run.input,
          submittedOptions: run.submittedOptions,
          ...(run.continueFrom === undefined ? {} : { continueFrom: run.continueFrom }),
        },
        sourceSha256: artifact.source.sha256,
      });
    } catch {
      throw new ArgosV2Error("invalid_run_state", "stored receipt payload digest does not match its trusted run record");
    }
    return run;
  }

  async #trustedReceiptRun(receipt: Readonly<ReceiptDocumentValue>): Promise<RunDocumentValue> {
    const runRaw = await this.#harness.snapshot(RunDocumentFamily, receipt.runId, this.#context);
    const artifactRaw = await this.#harness.snapshot(
      ArtifactDocumentFamily,
      receipt.artifactDigest,
      this.#context,
    );
    return await this.#verifyReceiptTrusted(receipt, runRaw, artifactRaw);
  }

  async #priorResult(receipt: Readonly<ReceiptDocumentValue>): Promise<AdmittedRun> {
    const run = await this.#trustedReceiptRun(receipt);
    return { runId: receipt.runId, status: run.status };
  }

  async #loadGateReceiptTrustedInTx(
    tx: Tx,
    requestId: string,
  ): Promise<GateReceiptDocumentValue | undefined> {
    const homeIdentity = this.#home.identity;
    const raw = (await tx.doc(
      GateReceiptDocumentFamily,
      gateReceiptKey(homeIdentity, requestId),
      emptyGateReceiptDocSeed(),
    )) as unknown as GateReceiptDocumentValue;
    if (raw.requestId === "") return undefined;
    const receipt = validateGateReceiptDocument(
      JSON.parse(JSON.stringify(raw)) as unknown,
      { requestId, homeIdentity },
    );
    const gateRaw = (await tx.doc(
      GateDocumentFamily,
      gateDocumentKey(receipt.runId, receipt.gateId),
      emptyGateDocSeed(),
    )) as unknown as GateDocumentValue;
    if (gateRaw.runId === "" || gateRaw.gateId === "") {
      throw new ArgosV2Error("invalid_run_state", "stored gate decision receipt references a missing gate document");
    }
    const gateDoc = validateGateDocument(
      JSON.parse(JSON.stringify(gateRaw)) as unknown,
      { runId: receipt.runId, gateId: receipt.gateId },
    );
    const historyRaw = (await tx.doc(
      HistoryDocumentFamily,
      receipt.runId,
      emptyHistoryDocSeed(""),
    )) as unknown as V2HistoryDocumentValue;
    if (historyRaw.runId === "") {
      throw new ArgosV2Error("invalid_run_state", "stored gate decision receipt references a missing history");
    }
    const history = validateHistoryDocument(
      JSON.parse(JSON.stringify(historyRaw)) as unknown,
      receipt.runId,
    );
    const entry = history.entries.find((candidate) => candidate.key === receipt.operationKey);
    if (entry === undefined) {
      throw new ArgosV2Error("invalid_run_state", "stored gate decision receipt has no committed history outcome");
    }
    validateGateReceiptAgainstGate(receipt, gateDoc, entry);
    return receipt;
  }

  async #gateDocumentsInTx(
    tx: Tx,
    runId: string,
    includeDecided: boolean,
  ): Promise<GateDocumentValue[]> {
    const historyRaw = (await tx.doc(
      HistoryDocumentFamily,
      runId,
      emptyHistoryDocSeed(""),
    )) as unknown as V2HistoryDocumentValue;
    if (historyRaw.runId === "") return [];
    const history = validateHistoryDocument(
      JSON.parse(JSON.stringify(historyRaw)) as unknown,
      runId,
    );
    if (!includeDecided && (isTerminalStatus(history.status) || history.fence.cancelled)) {
      return [];
    }
    const gates: GateDocumentValue[] = [];
    for (const entry of history.entries) {
      if (entry.kind !== "gate" || entry.gateId === null) continue;
      if (!includeDecided && entry.status !== "pending") continue;
      const raw = (await tx.doc(
        GateDocumentFamily,
        gateDocumentKey(runId, entry.gateId),
        emptyGateDocSeed(),
      )) as unknown as GateDocumentValue;
      if (raw.runId === "" || raw.runId === undefined || raw.gateId === undefined || raw.gateId === "") {
        throw new ArgosV2Error("invalid_run_state", "a gate history entry has no gate document");
      }
      const doc = validateGateDocument(
        JSON.parse(JSON.stringify(raw)) as unknown,
        { runId, gateId: entry.gateId },
      );
      validateGateHistoryConsistency(doc, entry);
      gates.push(doc);
    }
    gates.sort((left, right) =>
      left.createdAt !== right.createdAt
        ? left.createdAt - right.createdAt
        : left.gateId.localeCompare(right.gateId),
    );
    return gates;
  }

  /**
   * Admit one frozen root for a request id. Authentication and current policy authorization run
   * before any prior receipt is returned; a new request compiles through the isolated provider,
   * validates input against the frozen schema, and commits every durable document atomically.
   * Returns only `{runId, status}` and only after the commit resolves.
   */
  async admit(request: AdmitWorkflowRequest): Promise<AdmittedRun> {
    this.#assertOpen();
    await this.#authenticateRequest(request);
    const homeIdentity = this.#home.identity;
    const initialPolicy: V2PolicyValue = loadV2Policy(this.#home, { allowedExecutors: this.#policyExecutors });
    const initialProject = authorizeAdmissionProject(initialPolicy, request.cwd);
    const initialCheckout = this.#requireAdmissionCheckout(initialProject.projectRoot);
    const prepared = prepareAdmissionRequest({
      request,
      project: initialProject,
      homeIdentity,
    });

    const existing = await readReceiptSnapshot(
      this.#harness,
      this.#context,
      homeIdentity,
      prepared.requestId,
    );
    if (existing !== undefined) {
      assertReceiptPayload(existing, homeIdentity, prepared.requestDigest);
      return this.#priorResult(existing);
    }
    if (prepared.continueFrom !== undefined) {
      const oldRunRaw = await this.#harness.snapshot(
        RunDocumentFamily,
        prepared.continueFrom,
        this.#context,
      );
      const oldHistoryRaw = await this.#harness.snapshot(
        HistoryDocumentFamily,
        prepared.continueFrom,
        this.#context,
      );
      const capacityRaw = await this.#harness.snapshot(CapacityDoc, this.#context);
      validateContinuationSource({
        oldRunId: prepared.continueFrom,
        oldRunRaw,
        oldHistoryRaw,
        capacityRaw,
        newProjectRoot: initialProject.projectRoot,
        newCheckout: initialCheckout,
      });
    }
    const initialLimits = resolveNewAdmissionLimits(prepared, initialPolicy);
    const rawArtifact = await this.#obtainArtifact(prepared.source);
    const artifact = validateArtifactForAdmission(rawArtifact, initialLimits);
    verifyArtifactSource(artifact, prepared.source);
    validateAdmissionInput(prepared.input, artifact.inputSchema);
    const artifactDigest = artifactDigestOf(artifact);
    const now = this.#clock.now();
    const runId = generateRunId(now);
    createInitialAdmissionEvent(runId, now, initialLimits);
    const versions = {
      sdk: artifact.versions.sdk,
      compiler: artifact.versions.compiler,
      runtime: artifact.versions.runtime,
    };

    let result: AdmittedRun;
    try {
      result = await this.#harness.commit(async (tx: Tx) => {
        await this.#authenticateRequest(request);
        // Revalidate authentication, current policy, exact project identity, limits and grants
        // after the asynchronous artifact compile and before any durable write.
        const currentPolicy: V2PolicyValue = loadV2Policy(this.#home, { allowedExecutors: this.#policyExecutors });
        const currentProject = authorizeAdmissionProject(currentPolicy, request.cwd);
        if (currentProject.projectRoot !== prepared.projectRoot) {
          throw new ArgosV2Error(
            "project_not_allowed",
            "the canonical project identity changed during admission",
          );
        }
        const currentCheckout = this.#requireAdmissionCheckout(currentProject.projectRoot);
        if (!sameCheckoutIdentity(currentCheckout, initialCheckout)) {
          throw new ArgosV2Error(
            "project_not_allowed",
            "the checkout identity changed during admission",
          );
        }

        const key = receiptKey(homeIdentity, prepared.requestId);
        const existingReceipt = await tx.doc(ReceiptDocumentFamily, key, emptyReceiptDocSeed());
        if (existingReceipt.runId !== "") {
          const validatedReceipt = validateReceiptDocument(
            JSON.parse(JSON.stringify(existingReceipt)) as unknown,
            { requestId: prepared.requestId, homeIdentity },
          );
          const existingRunRaw = (await tx.doc(
            RunDocumentFamily,
            validatedReceipt.runId,
            emptyRunDocSeed(),
          )) as unknown as RunDocumentValue;
          const artifactRaw = (await tx.doc(
            ArtifactDocumentFamily,
            validatedReceipt.artifactDigest,
            emptyArtifactDocSeed(),
          )) as unknown as ArtifactDocumentValue;
          const existingRun = await this.#verifyReceiptTrusted(
            validatedReceipt,
            existingRunRaw,
            artifactRaw,
          );
          assertReceiptPayload(validatedReceipt, homeIdentity, prepared.requestDigest);
          return { runId: validatedReceipt.runId, status: existingRun.status };
        }

        if (prepared.continueFrom !== undefined) {
          const oldRunRaw = (await tx.doc(
            RunDocumentFamily,
            prepared.continueFrom,
            emptyRunDocSeed(),
          )) as unknown as RunDocumentValue;
          const oldHistoryRaw = (await tx.doc(
            HistoryDocumentFamily,
            prepared.continueFrom,
            emptyHistoryDocSeed(""),
          )) as unknown as V2HistoryDocumentValue;
          const capacityRaw = (await tx.doc(CapacityDoc)) as unknown;
          validateContinuationSource({
            oldRunId: prepared.continueFrom,
            oldRunRaw,
            oldHistoryRaw,
            capacityRaw,
            newProjectRoot: currentProject.projectRoot,
            newCheckout: currentCheckout,
          });
        }
        const currentLimits = resolveNewAdmissionLimits(prepared, currentPolicy);
        const currentArtifact = validateArtifactForAdmission(artifact, currentLimits);
        verifyArtifactSource(currentArtifact, prepared.source);
        const currentInput = validateAdmissionInput(prepared.input, currentArtifact.inputSchema);
        if (artifactDigestOf(currentArtifact) !== artifactDigest) {
          throw new ArgosV2Error("internal_error", "the validated artifact digest changed");
        }
        const currentEvent = createInitialAdmissionEvent(runId, now, currentLimits);
        const policySnapshot = createPolicySnapshot(currentPolicy, currentProject, currentLimits);

        // Artifact document is written in the same transaction; any later failure rolls it back.
        await persistArtifactInTx(tx, currentArtifact, currentLimits, now);
        const deadlineAt = now + currentLimits.runDeadlineMs;
        let taskId: TaskId;
        if (this.#workflowMode) {
          if (this.#workflowRootTask === undefined) {
            throw new ArgosV2Error("internal_error", "workflow root task definition is missing");
          }
          taskId = await tx.createTask(
            this.#workflowRootTask,
            {
              runId,
              requestId: prepared.requestId,
              artifactDigest,
              requestDigest: prepared.requestDigest,
              createdAt: now,
              mode: "workflow" as const,
              deadlineAt,
            },
            { ownership: { kind: "conversation" }, conversationId: this.#rootConversationId },
          );
        } else {
          taskId = await tx.createTask(
            this.#rootTask,
            {
              runId,
              requestId: prepared.requestId,
              artifactDigest,
              requestDigest: prepared.requestDigest,
              createdAt: now,
            },
            { ownership: { kind: "conversation" }, conversationId: this.#rootConversationId },
          );
        }
        const rootTaskId = String(taskId);

        const runDoc = await tx.doc(RunDocumentFamily, runId, emptyRunDocSeed());
        if (runDoc.runId !== "") {
          throw new ArgosV2Error("internal_error", "run id already exists");
        }
        runDoc.runId = runId;
        runDoc.rootTaskId = rootTaskId;
        runDoc.status = "queued";
        runDoc.cursor = 1;
        runDoc.createdAt = now;
        runDoc.updatedAt = now;
        runDoc.artifactDigest = artifactDigest;
        runDoc.requestId = prepared.requestId;
        runDoc.requestDigest = prepared.requestDigest;
        runDoc.homeIdentity = homeIdentity;
        runDoc.projectRoot = currentProject.projectRoot;
        runDoc.projectMatchedRoot = currentProject.matchedRoot;
        if (prepared.continueFrom !== undefined) runDoc.continueFrom = prepared.continueFrom;
        runDoc.checkout = copyCheckoutIdentity(currentCheckout);
        runDoc.input = currentInput as unknown as RunDocumentValue["input"];
        runDoc.submittedOptions = prepared.submittedOptions as unknown as RunDocumentValue["submittedOptions"];
        runDoc.policy = policySnapshot;
        runDoc.versions = versions;
        if (this.#workflowMode) {
          runDoc.deadlineAt = deadlineAt;
          runDoc.suspensionReason = null;
          runDoc.result = null;
          runDoc.failure = null;
          const historyDoc = await tx.doc(
            HistoryDocumentFamily,
            runId,
            emptyHistoryDocSeed(runId),
          );
          if (historyDoc.createdAt !== 0 || historyDoc.entries.length !== 0 || historyDoc.artifactDigest !== "") {
            throw new ArgosV2Error("internal_error", "history document already exists");
          }
          historyDoc.version = 1;
          historyDoc.runId = runId;
          historyDoc.status = "queued";
          historyDoc.cursor = 1;
          historyDoc.createdAt = now;
          historyDoc.updatedAt = now;
          historyDoc.deadlineAt = deadlineAt;
          historyDoc.artifactDigest = artifactDigest;
          historyDoc.versions = { ...versions };
          historyDoc.started = false;
          historyDoc.entries = [];
          historyDoc.reservations = { operations: 0, workers: 0, attempts: 0, activeWorkers: 0 };
          historyDoc.result = null;
          historyDoc.failure = null;
          historyDoc.fence = { cancelled: false, at: null };
          historyDoc.suspension = null;
          const historyBytes = historyDocumentBytes(
            validateHistoryDocument(JSON.parse(JSON.stringify(historyDoc)) as unknown, runId),
          );
          const historyCap = currentLimits.maxReplayBytesPerRun - TERMINAL_FAILURE_RESERVE_BYTES;
          if (historyBytes > historyCap) {
            throw new ArgosV2Error(
              "replay_limit",
              `replay data is ${String(historyBytes)} bytes; cap is ${String(historyCap)}`,
            );
          }
        }

        const eventsDoc = await tx.doc(EventsDocumentFamily, runId, emptyEventsDocSeed(runId));
        if (eventsDoc.runId !== runId || eventsDoc.events.length !== 0) {
          throw new ArgosV2Error("internal_error", "event document already exists");
        }
        eventsDoc.events = [currentEvent as unknown as JsonValue];

        const index = await tx.doc(RunsIndexDoc);
        if (!index.ids.some((id) => id === runId)) index.ids.push(runId);

        // Re-acquire and fill the receipt draft after the table write, mirroring the v1 host.
        const receipt = await tx.doc(ReceiptDocumentFamily, key, emptyReceiptDocSeed());
        receipt.requestId = prepared.requestId;
        receipt.homeIdentity = homeIdentity;
        receipt.requestDigest = prepared.requestDigest;
        receipt.runId = runId;
        receipt.rootTaskId = rootTaskId;
        receipt.artifactDigest = artifactDigest;
        receipt.createdAt = now;

        return { runId, status: "queued" };
      }, this.#context);
    } catch (error) {
      if (isArgosV2Error(error)) throw error;
      throw new ArgosV2Error("internal_error", "admission commit failed", { cause: error });
    }
    if (this.#dbPath !== undefined) enforceV2StorageModes(this.#dbPath, this.#home.uid);
    if (this.#workflowMode) {
      this.#harness.resume();
      this.notifyWorkChanged();
    }
    return result;
  }

  /**
   * Recheck current policy restrictions against one frozen run before future dispatch. The
   * frozen role mapping must exist in the snapshot (a later grant cannot widen a frozen run),
   * current policy must still allow the project and keep the exact same executor/target, and
   * current limits can only tighten the frozen effective limits.
   */
  async recheckDispatch(runId: string, role: string): Promise<DispatchAuthorization> {
    this.#assertOpen();
    const run = await this.#harness.snapshot(RunDocumentFamily, runId, this.#context);
    if (run === undefined || run.runId === "") {
      throw new ArgosV2Error("run_unknown", `unknown run ${runId}`);
    }
    const snapshot = run.policy as PolicySnapshotValue;
    const frozenGrant = requireFrozenRoleGrant(snapshot, role, { allowedExecutors: this.#policyExecutors });
    const frozenLimits = validatePolicyLimits(snapshot.limits);
    const policy = loadV2Policy(this.#home, { allowedExecutors: this.#policyExecutors });
    const project = authorizeFrozenProject(policy, run.projectRoot);
    const storedCheckout = run.checkout === undefined ? undefined : requireCheckoutIdentity(run.checkout, "run checkout identity");
    const currentCheckout = this.#checkoutForProject(project.projectRoot);
    if (!currentCheckout.ok) {
      throw new ArgosV2Error(
        "project_not_allowed",
        `the project checkout identity could not be verified (${currentCheckout.code})`,
      );
    }
    if (storedCheckout !== undefined && !sameCheckoutIdentity(storedCheckout, currentCheckout.identity)) {
      throw new ArgosV2Error("project_not_allowed", "the checkout identity changed");
    }
    const currentGrant = requireRoleGrant(policy, role, { allowedExecutors: this.#policyExecutors });
    if (currentGrant.executor !== frozenGrant.executor || currentGrant.target !== frozenGrant.target) {
      throw new ArgosV2Error(
        "policy_denied",
        "the frozen role grant no longer matches the current operator policy",
      );
    }
    if (snapshot.workers?.trust !== "trusted") {
      throw new ArgosV2Error("policy_denied", "the frozen worker trust mode is invalid");
    }
    const effectiveLimits = tightenLimits(frozenLimits, policy.limits);
    const port = resolveWorkerAdapter(this.#adapters, frozenGrant.executor);
    const access = resolveWorkerAccess({
      callWriteMode: "read-only",
      frozenWorkerWriteGrant: snapshot.workers?.write,
      currentWorkerWriteGrant: policy.workers.write,
      ...(port !== undefined && isWorkerAttemptAdapter(port)
        ? { capabilities: port.capabilities }
        : {}),
      branchConcurrent: false,
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: effectiveLimits.maxConcurrentWorkersPerRun,
    });
    if (!access.ok) {
      throw new ArgosV2Error(access.code, access.message);
    }
    return Object.freeze({
      runId,
      role,
      projectRoot: project.projectRoot,
      matchedRoot: project.matchedRoot,
      grant: frozenGrant,
      workerWriteMode: access.workerWriteMode,
      limits: effectiveLimits,
    });
  }

  /** Register or clear the optional daemon work-state listener. */
  setWorkChangedListener(listener: (() => void) | undefined): void {
    this.#workChangedListener = listener;
  }

  /**
   * Subscribe to durable work-state notifications (used by `run.wait`). Returns an unsubscribe
   * function; a listener throw never fails a durable transition.
   */
  subscribeWork(listener: () => void): () => void {
    if (typeof listener !== "function") {
      throw new ArgosV2Error("invalid_request", "a work-state listener must be a function");
    }
    this.#workSubscribers.add(listener);
    return () => {
      this.#workSubscribers.delete(listener);
    };
  }

  notifyWorkChanged(): void {
    for (const listener of [...this.#workSubscribers]) {
      try {
        listener();
      } catch {
        // A wait subscriber must never fail a durable transition.
      }
    }
    try {
      this.#workChangedListener?.();
    } catch {
      // A notification listener must never fail a durable transition.
    }
  }

  async recover(): Promise<void> {
    this.#assertOpen();
    await this.#ensureHomeCapacity();
    await this.#reconcileRecoveredAttempts();
    await this.#refreshWriterBarrier();
    this.#harness.resume();
    this.notifyWorkChanged();
  }

  /** Internal workflow dispatch authorization; called inside the dispatch commit. */
  authorizeWorkflowDispatch(
    run: RunDocumentValue,
    history: V2HistoryDocumentValue,
    commands: readonly import("../contracts.js").CommandEnvelope[],
  ): V2DispatchCheckResult {
    if (
      run.runId !== history.runId ||
      run.artifactDigest !== history.artifactDigest ||
      run.versions.sdk !== history.versions.sdk ||
      run.versions.compiler !== history.versions.compiler ||
      run.versions.runtime !== history.versions.runtime
    ) {
      return {
        ok: false,
        fatal: { code: "invalid_run_state", message: "the frozen run and history identity disagree" },
      };
    }
    if (
      run.versions.sdk !== this.#engineVersions.sdk ||
      run.versions.compiler !== this.#engineVersions.compiler ||
      run.versions.runtime !== this.#engineVersions.runtime
    ) {
      return {
        ok: false,
        suspend: {
          reason: "version_incompatible: the frozen artifact versions do not match this runtime",
          code: "version_incompatible",
        },
      };
    }
    let runCheckout: CheckoutIdentitySnapshot | undefined;
    if (run.checkout !== undefined) {
      try {
        runCheckout = requireCheckoutIdentity(run.checkout, "run checkout identity");
      } catch {
        return {
          ok: false,
          fatal: { code: "invalid_run_state", message: "the stored run checkout identity is invalid" },
        };
      }
      if (!checkoutMatchesProjectRoot(runCheckout, run.projectRoot)) {
        return {
          ok: false,
          fatal: {
            code: "invalid_run_state",
            message: "the stored run checkout identity does not match the project root",
          },
        };
      }
    }
    const snapshot = run.policy as PolicySnapshotValue;
    let frozenLimits: V2PolicyLimits;
    try {
      frozenLimits = validatePolicyLimits(snapshot.limits);
    } catch {
      return {
        ok: false,
        fatal: { code: "invalid_run_state", message: "the frozen policy snapshot is invalid" },
      };
    }
    if (snapshot.workers?.trust !== "trusted") {
      return {
        ok: false,
        suspend: {
          reason: "policy_denied: frozen worker trust is not trusted",
          code: "policy_denied",
        },
      };
    }
    if (snapshot.approvals?.mode !== "voluntary") {
      return {
        ok: false,
        fatal: {
          code: "mandatory_approval_unsupported",
          message: "only voluntary gates are allowed; mandatory human approval is unsupported",
        },
      };
    }
    let currentPolicy: V2PolicyValue;
    let runProject: { readonly projectRoot: string; readonly matchedRoot: string };
    try {
      currentPolicy = loadV2Policy(this.#home, { allowedExecutors: this.#policyExecutors });
      runProject = authorizeFrozenProject(currentPolicy, run.projectRoot);
    } catch (error) {
      if (error instanceof ArgosV2Error) {
        return {
          ok: false,
          suspend: {
            reason: `${error.code}: ${error.message}`.replaceAll("\0", " ").slice(0, 500),
            code: error.code,
          },
        };
      }
      return {
        ok: false,
        suspend: { reason: "policy_invalid: the current operator policy is invalid", code: "policy_invalid" },
      };
    }
    const frozenWorkerWriteGrant = snapshot.workers?.write;
    const currentWorkerWriteGrant = currentPolicy.workers.write;
    const effectiveLimits = tightenLimits(frozenLimits, currentPolicy.limits);
    const resolveAccessFor = (
      callWriteMode: unknown,
      executor: string,
      branchConcurrent: boolean,
    ) => {
      const port =
        executor === COMMAND_WORKER_EXECUTOR
          ? this.#commandAdapter
          : resolveWorkerAdapter(this.#adapters, executor);
      const capabilities =
        port !== undefined && isWorkerAttemptAdapter(port) ? port.capabilities : undefined;
      return resolveWorkerAccess({
        callWriteMode,
        frozenWorkerWriteGrant,
        currentWorkerWriteGrant,
        ...(capabilities === undefined ? {} : { capabilities }),
        branchConcurrent,
        verifiedCheckout: false,
        maxConcurrentWorkersPerRun: effectiveLimits.maxConcurrentWorkersPerRun,
      });
    };
    const accessRefusal = (
      decision: Extract<ReturnType<typeof resolveAccessFor>, { readonly ok: false }>,
      frozenIsFatal: boolean,
    ): V2DispatchCheckResult => {
      const message = decision.message.replaceAll("\0", " ").slice(0, 500) || decision.code;
      if (
        decision.code === "invalid_command" ||
        (decision.code === "policy_denied" &&
          decision.stage === "policy" &&
          decision.deniedBy === "frozen" &&
          frozenIsFatal)
      ) {
        return { ok: false, fatal: { code: decision.code, message } };
      }
      return {
        ok: false,
        suspend: { reason: `${decision.code}: ${message}`, code: decision.code },
      };
    };
    const writerRefusal = (
      mode: string,
      checkout: CheckoutIdentitySnapshot | undefined,
    ): V2DispatchCheckResult | null => {
      if (mode === "read-only") return null;
      if (checkout !== undefined && checkout.kind !== "git-worktree") {
        return {
          ok: false,
          suspend: {
            reason: "write_mode_unsupported: worker write modes other than read-only require a verified Git worktree",
            code: "write_mode_unsupported",
          },
        };
      }
      if (this.#writerBarrierActive) {
        return {
          ok: false,
          suspend: {
            reason:
              "write_mode_unsupported: checkout writer activation is barred while unresolved legacy checkout owners remain",
            code: "write_mode_unsupported",
          },
        };
      }
      return null;
    };
    for (const entry of history.entries) {
      if (entry.status !== "pending") continue;
      if (entry.kind === "exec") {
        const resolved = resolveCommandPolicy(
          entry.args,
          snapshot,
          currentPolicy,
          entry.branchPath !== "",
          effectiveLimits,
          frozenLimits,
        );
        if (!resolved.ok) {
          return resolved.suspend
            ? {
                ok: false,
                suspend: {
                  reason: `${resolved.failure.code}: ${resolved.failure.message}`
                    .replaceAll("\0", " ")
                    .slice(0, 500),
                  code: resolved.failure.code,
                },
              }
            : { ok: false, fatal: resolved.failure };
        }
        if (
          entry.workerWriteMode !== undefined &&
          entry.workerWriteMode !== resolved.resolved.workerWriteMode
        ) {
          return {
            ok: false,
            suspend: {
              reason: "policy_denied: the frozen operation write mode is no longer authorized",
              code: "policy_denied",
            },
          };
        }
        const entryCwd = callCwdOfArgs("exec", entry.args);
        let entryTarget: ResolvedCallTarget | undefined;
        if (entryCwd !== undefined) {
          const resolvedTarget = this.#resolveCallTarget({
            cwd: entryCwd,
            frozenProjectRoot: entry.projectRoot,
            frozenCheckout: entry.checkout,
            run,
            runProjectRoot: runProject.projectRoot,
            runProjectMatchedRoot: runProject.matchedRoot,
            snapshot,
            currentPolicy,
            requireFrozenEntry: true,
          });
          if (!resolvedTarget.ok) {
            if (resolvedTarget.kind === "suspend") {
              return { ok: false, suspend: resolvedTarget.suspension };
            }
            return {
              ok: false,
              suspend: {
                reason: `${resolvedTarget.failure.code}: ${resolvedTarget.failure.message}`
                  .replaceAll("\0", " ")
                  .slice(0, 500),
                code: resolvedTarget.failure.code,
              },
            };
          }
          entryTarget = resolvedTarget.target;
        }
        const entryWriterRefusal = writerRefusal(
          resolved.resolved.workerWriteMode,
          entryTarget?.checkout ?? entry.checkout ?? runCheckout,
        );
        if (entryWriterRefusal !== null) return entryWriterRefusal;
        continue;
      }
      if (entry.kind !== "agent" || entry.executor === null) continue;
      let normalizedEntryArgs: ReturnType<typeof normalizeAgentCommandArgs>;
      try {
        normalizedEntryArgs = normalizeAgentCommandArgs(entry.args);
      } catch {
        return {
          ok: false,
          suspend: {
            reason: "invalid_run_state: pending agent intent is invalid",
            code: "invalid_run_state",
          },
        };
      }
      const entryCallMode: unknown = normalizedEntryArgs.write ?? "read-only";
      if (normalizedEntryArgs.session === true && entry.target !== null) {
        const sessionCheck = checkSessionTemplate(snapshot, currentPolicy, entry.target);
        if (!sessionCheck.ok) {
          return sessionCheck.frozen
            ? { ok: false, fatal: sessionCheck.failure }
            : {
                ok: false,
                suspend: {
                  reason: `${sessionCheck.failure.code}: ${sessionCheck.failure.message}`
                    .replaceAll("\0", " ")
                    .slice(0, 500),
                  code: sessionCheck.failure.code,
                },
              };
        }
      }
      const entryCallLimits = resolveAgentCallLimits(entry.args, frozenLimits, effectiveLimits);
      if (!entryCallLimits.ok) {
        return { ok: false, fatal: entryCallLimits.failure };
      }
      const entryAccess = resolveAccessFor(entryCallMode, entry.executor, entry.branchPath !== "");
      if (!entryAccess.ok) {
        return accessRefusal(entryAccess, false);
      }
      if (
        entry.workerWriteMode !== undefined &&
        entry.workerWriteMode !== entryAccess.workerWriteMode
      ) {
        return {
          ok: false,
          suspend: {
            reason: "policy_denied: the frozen operation write mode is no longer authorized",
            code: "policy_denied",
          },
        };
      }
      const entryCwd = callCwdOfArgs("agent", entry.args);
      let entryTarget: ResolvedCallTarget | undefined;
      if (entryCwd !== undefined) {
        const resolvedTarget = this.#resolveCallTarget({
          cwd: entryCwd,
          frozenProjectRoot: entry.projectRoot,
          frozenCheckout: entry.checkout,
          run,
          runProjectRoot: runProject.projectRoot,
          runProjectMatchedRoot: runProject.matchedRoot,
          snapshot,
          currentPolicy,
          requireFrozenEntry: true,
        });
        if (!resolvedTarget.ok) {
          if (resolvedTarget.kind === "suspend") {
            return { ok: false, suspend: resolvedTarget.suspension };
          }
          return {
            ok: false,
            suspend: {
              reason: `${resolvedTarget.failure.code}: ${resolvedTarget.failure.message}`
                .replaceAll("\0", " ")
                .slice(0, 500),
              code: resolvedTarget.failure.code,
            },
          };
        }
        entryTarget = resolvedTarget.target;
      }
      const entryWriterRefusal = writerRefusal(
        entryAccess.workerWriteMode,
        entryTarget?.checkout ?? entry.checkout ?? runCheckout,
      );
      if (entryWriterRefusal !== null) return entryWriterRefusal;
    }
    const draftAuthorizations: Array<
      Omit<V2DispatchAuthorizationEntry, "maxConcurrentWorkers"> & {
        readonly maxConcurrentWorkers: number;
      }
    > = [];
    for (const command of commands) {
      if (command.kind === "parallel") {
        if (command.branchCount > effectiveLimits.maxFanout) {
          return {
            ok: false,
            fatal: {
              code: "fanout_limit",
              message: `parallel fanout ${String(command.branchCount)} exceeds ${String(effectiveLimits.maxFanout)}`,
            },
          };
        }
        if (command.concurrency > effectiveLimits.maxConcurrentWorkersPerRun) {
          return {
            ok: false,
            fatal: {
              code: "worker_limit",
              message: `parallel concurrency ${String(command.concurrency)} exceeds ${String(effectiveLimits.maxConcurrentWorkersPerRun)}`,
            },
          };
        }
        const readerResolution = resolveCallWorkerWriteMode(
          "read-only",
          frozenWorkerWriteGrant,
          currentWorkerWriteGrant,
        );
        if (!readerResolution.ok) {
          if (readerResolution.code === "invalid_command" || readerResolution.deniedBy === "frozen") {
            return {
              ok: false,
              fatal: { code: readerResolution.code, message: readerResolution.message },
            };
          }
          return {
            ok: false,
            suspend: {
              reason: `${readerResolution.code}: ${readerResolution.message}`,
              code: readerResolution.code,
            },
          };
        }
        if (readerResolution.workerWriteMode === "isolated-worktree" && command.branchCount > 0) {
          return {
            ok: false,
            suspend: {
              reason:
                "write_mode_unsupported: isolated-worktree parallel work requires a verified per-branch checkout",
              code: "write_mode_unsupported",
            },
          };
        }
        draftAuthorizations.push({
          role: "",
          executor: "",
          target: "",
          limits: effectiveLimits,
          workerWriteMode: "",
          maxConcurrentWorkers: effectiveLimits.maxConcurrentWorkersPerRun,
          exclusiveCheckout: false,
        });
        continue;
      }
      if (command.kind === "gate" || command.kind === "sleep") {
        draftAuthorizations.push({
          role: "",
          executor: "",
          target: "",
          limits: effectiveLimits,
          workerWriteMode: "",
          maxConcurrentWorkers: effectiveLimits.maxConcurrentWorkersPerRun,
          exclusiveCheckout: false,
        });
        continue;
      }
      if (command.kind === "exec") {
        const resolved = resolveCommandPolicy(
          command.args,
          snapshot,
          currentPolicy,
          command.branchPath !== "",
          effectiveLimits,
          frozenLimits,
        );
        if (!resolved.ok) {
          return resolved.suspend
            ? {
                ok: false,
                suspend: {
                  reason: `${resolved.failure.code}: ${resolved.failure.message}`
                    .replaceAll("\0", " ")
                    .slice(0, 500),
                  code: resolved.failure.code,
                },
              }
            : { ok: false, fatal: resolved.failure };
        }
        const resolvedCommand = resolved.resolved;
        const execArgs = normalizeExecCommandArgs(command.args);
        let target: ResolvedCallTarget | undefined;
        if (execArgs.cwd !== undefined) {
          const resolution = this.#resolveCallTarget({
            cwd: execArgs.cwd,
            frozenProjectRoot: undefined,
            frozenCheckout: undefined,
            run,
            runProjectRoot: runProject.projectRoot,
            runProjectMatchedRoot: runProject.matchedRoot,
            snapshot,
            currentPolicy,
            requireFrozenEntry: false,
          });
          if (!resolution.ok) {
            return resolution.kind === "fatal"
              ? { ok: false, fatal: resolution.failure }
              : { ok: false, suspend: resolution.suspension };
          }
          target = resolution.target;
        } else if (runCheckout !== undefined) {
          target = {
            explicitCwd: false,
            projectRoot: run.projectRoot,
            projectMatchedRoot: run.projectMatchedRoot,
            checkout: runCheckout,
          };
        }
        const commandWriterRefusal = writerRefusal(
          resolvedCommand.workerWriteMode,
          target?.checkout ?? runCheckout,
        );
        if (commandWriterRefusal !== null) return commandWriterRefusal;
        draftAuthorizations.push({
          role: "exec",
          executor: COMMAND_WORKER_EXECUTOR,
          target: `command/${resolvedCommand.commandName}`,
          limits: resolvedCommand.limits,
          workerWriteMode: resolvedCommand.workerWriteMode,
          maxConcurrentWorkers: resolvedCommand.maxConcurrentWorkers,
          exclusiveCheckout: resolvedCommand.exclusiveCheckout,
          attemptCapable: true,
          routingDigest: COMMAND_ROUTING_IDENTITY,
          ...(target === undefined
            ? {}
            : {
                projectRoot: target.projectRoot,
                projectMatchedRoot: target.projectMatchedRoot,
                checkout: copyCheckoutIdentity(target.checkout),
              }),
        });
        continue;
      }
      if (command.kind !== "agent") {
        return {
          ok: false,
          fatal: {
            code: "invalid_command",
            message: "operation kind is not supported by this workflow engine",
          },
        };
      }
      const role = command.args.role;
      let frozenGrant: RoleGrantValue;
      try {
        frozenGrant = requireFrozenRoleGrant(snapshot, role, { allowedExecutors: this.#policyExecutors });
      } catch {
        return {
          ok: false,
          fatal: {
            code: "policy_denied",
            message: "the workflow requested a role that was not frozen at admission",
          },
        };
      }
      let currentGrant: RoleGrantValue;
      try {
        currentGrant = requireRoleGrant(currentPolicy, role, { allowedExecutors: this.#policyExecutors });
      } catch {
        return {
          ok: false,
          suspend: {
            reason: `policy_denied: role ${role} is not granted by the current operator policy`,
            code: "policy_denied",
          },
        };
      }
      if (currentGrant.executor !== frozenGrant.executor || currentGrant.target !== frozenGrant.target) {
        return {
          ok: false,
          suspend: {
            reason: `policy_denied: role ${role} grant no longer matches the frozen grant`,
            code: "policy_denied",
          },
        };
      }
      if (command.args.session === true) {
        const sessionCheck = checkSessionTemplate(snapshot, currentPolicy, frozenGrant.target);
        if (!sessionCheck.ok) {
          return sessionCheck.frozen
            ? { ok: false, fatal: sessionCheck.failure }
            : {
                ok: false,
                suspend: {
                  reason: `${sessionCheck.failure.code}: ${sessionCheck.failure.message}`
                    .replaceAll("\0", " ")
                    .slice(0, 500),
                  code: sessionCheck.failure.code,
                },
              };
        }
      }
      const executor = frozenGrant.executor;
      const port = resolveWorkerAdapter(this.#adapters, executor);
      if (port === undefined) {
        return {
          ok: false,
          suspend: {
            reason: `adapter_missing: executor ${executor} is not registered`,
            code: "version_incompatible",
          },
        };
      }
      if (port.isCompatible !== undefined) {
        let compatible = false;
        try {
          compatible = port.isCompatible({
            sdk: run.versions.sdk,
            compiler: run.versions.compiler,
            runtime: run.versions.runtime,
          });
        } catch {
          compatible = false;
        }
        if (!compatible) {
          return {
            ok: false,
            suspend: {
              reason: `adapter_incompatible: executor ${executor} is incompatible with the frozen artifact`,
              code: "version_incompatible",
            },
          };
        }
      }
      let callWriteMode: unknown;
      try {
        callWriteMode = agentWriteModeOfArgs(command.args);
      } catch {
        return {
          ok: false,
          fatal: { code: "invalid_command", message: "agent command write intent is invalid" },
        };
      }
      const commandCallLimits = resolveAgentCallLimits(command.args, frozenLimits, effectiveLimits);
      if (!commandCallLimits.ok) {
        return { ok: false, fatal: commandCallLimits.failure };
      }
      const branchConcurrent = command.branchPath !== "";
      const access = resolveAccessFor(callWriteMode, executor, branchConcurrent);
      if (!access.ok) {
        return accessRefusal(access, true);
      }
      const workerWriteMode = access.workerWriteMode;
      let target: ResolvedCallTarget | undefined;
      if (command.args.cwd !== undefined) {
        const resolution = this.#resolveCallTarget({
          cwd: command.args.cwd,
          frozenProjectRoot: undefined,
          frozenCheckout: undefined,
          run,
          runProjectRoot: runProject.projectRoot,
          runProjectMatchedRoot: runProject.matchedRoot,
          snapshot,
          currentPolicy,
          requireFrozenEntry: false,
        });
        if (!resolution.ok) {
          return resolution.kind === "fatal"
            ? { ok: false, fatal: resolution.failure }
            : { ok: false, suspend: resolution.suspension };
        }
        target = resolution.target;
      } else if (runCheckout !== undefined) {
        target = {
          explicitCwd: false,
          projectRoot: run.projectRoot,
          projectMatchedRoot: run.projectMatchedRoot,
          checkout: runCheckout,
        };
      }
      const commandWriterRefusal = writerRefusal(
        workerWriteMode,
        target?.checkout ?? runCheckout,
      );
      if (commandWriterRefusal !== null) return commandWriterRefusal;
      if (isWorkerAttemptAdapter(port)) {
        const commandKey = operationKey(command);
        const launchId = `${commandKey}#1`;
        const labels = deriveWorkerLabels({
          runId: run.runId,
          operationKey: commandKey,
          attempt: 1,
          launchId,
          executor,
          target: frozenGrant.target,
          projectRoot: target?.projectRoot ?? run.projectRoot,
          workerWriteMode,
        });
        try {
          assertWorkerAdapterCapabilities(
            port,
            {
              executor,
              target: frozenGrant.target,
              workerWriteMode,
              requireCostCap: requireCostCapOf(run),
              name: deriveWorkerName(launchId),
              labels,
            },
            { allowedExecutors: this.#policyExecutors },
          );
        } catch (error) {
          if (error instanceof ArgosV2Error && error.code === "resource_limit_unavailable") {
            return { ok: false, fatal: { code: error.code, message: error.message } };
          }
          return {
            ok: false,
            suspend: {
              reason: `${error instanceof ArgosV2Error ? error.code : "invalid_run_state"}: worker adapter capability refusal`,
              code: error instanceof ArgosV2Error ? error.code : "invalid_run_state",
            },
          };
        }
      }
      const attemptCapable = isWorkerAttemptAdapter(port);
      const routingIdentity = attemptCapable ? port.routingIdentity : undefined;
      const routingDigest =
        typeof routingIdentity === "string" && /^[0-9a-f]{64}$/u.test(routingIdentity)
          ? routingIdentity
          : null;
      draftAuthorizations.push({
        role,
        executor,
        target: frozenGrant.target,
        limits: commandCallLimits.limits,
        workerWriteMode,
        maxConcurrentWorkers: access.maxConcurrentWorkers,
        exclusiveCheckout: access.exclusiveCheckout,
        attemptCapable,
        routingDigest,
        ...(target === undefined
          ? {}
          : {
              projectRoot: target.projectRoot,
              projectMatchedRoot: target.projectMatchedRoot,
              checkout: copyCheckoutIdentity(target.checkout),
            }),
      });
    }
    return { ok: true, authorizations: draftAuthorizations };
  }

  /**
   * Internal workflow operation execution. Revalidates the frozen intent identity, runtime and
   * adapter compatibility, current project/role grants, intersected write mode and tightened
   * limits immediately before the worker call, passes those effective constraints, and
   * classifies thrown and returned worker failures before anything is journaled.
   */
  async executeWorkflowOperation(params: V2OperationTaskParams): Promise<V2OperationExecutionResult> {
    const { entry, run, history } = params;
    if (entry.kind === "exec") {
      return await this.#executeWorkflowCommand(params);
    }
    const base = {
      protocol: 1 as const,
      version: 1 as const,
      type: "result" as const,
      invocationId: entry.invocationId,
      runId: history.runId,
      branchPath: entry.branchPath,
      ordinal: entry.ordinal,
      kind: entry.kind,
      argDigest: entry.argDigest,
      schemaDigest: entry.schemaDigest,
    };
    const silentFailure = (code: V2ErrorCode, message: string): Failure => ({
      code,
      message: message.replaceAll("\0", " ").slice(0, 500) || code,
    });
    const fatal = (fail: Failure): V2OperationExecutionResult => ({ kind: "fatal", failure: fail });
    const resultFailed = (
      fail: Failure,
      retryEligible?: boolean,
      outcomeValid?: boolean,
    ): V2OperationExecutionResult => ({
      kind: "result",
      envelope: validateResultEnvelope({ ...base, status: "failed", failure: fail }),
      ...(retryEligible === undefined ? {} : { retryEligible }),
      ...(outcomeValid === undefined ? {} : { outcomeValid }),
    });
    const suspend = (reason: string, code: V2ErrorCode): V2OperationExecutionResult => ({
      kind: "suspend",
      suspension: {
        reason: reason.replaceAll("\0", " ").slice(0, 500),
        code,
      },
    });
    if (entry.kind !== "agent" || entry.executor === null || entry.target === null) {
      return fatal(silentFailure("invalid_run_state", "operation intent is incomplete"));
    }
    if (
      run.runId !== history.runId ||
      run.runId !== params.input.runId ||
      history.artifactDigest !== run.artifactDigest ||
      run.versions.sdk !== history.versions.sdk ||
      run.versions.compiler !== history.versions.compiler ||
      run.versions.runtime !== history.versions.runtime
    ) {
      return fatal(silentFailure("invalid_run_state", "the frozen run and history identity disagree"));
    }
    let expectedKey: string;
    try {
      expectedKey = operationKey({
        runId: run.runId,
        branchPath: entry.branchPath,
        ordinal: entry.ordinal,
      });
    } catch {
      return fatal(silentFailure("invalid_run_state", "operation intent identity is invalid"));
    }
    if (expectedKey !== entry.key) {
      return fatal(silentFailure("invalid_run_state", "operation intent key does not match its identity"));
    }
    let recomputedArgDigest: string;
    try {
      recomputedArgDigest = canonicalJsonDigest(entry.args, { maxDepth: JSON_MAX_DEPTH });
    } catch {
      return fatal(silentFailure("invalid_run_state", "operation intent arguments are not finite JSON"));
    }
    if (recomputedArgDigest !== entry.argDigest) {
      return fatal(silentFailure("digest_mismatch", "operation intent argument digest changed"));
    }
    const descriptor = storedSchemaDescriptor(entry.schema);
    if (descriptor === null || entry.schemaDigest === null) {
      return fatal(silentFailure("invalid_run_state", "agent operation intent has no schema"));
    }
    if (schemaDigest(descriptor) !== entry.schemaDigest) {
      return fatal(silentFailure("digest_mismatch", "operation intent schema digest changed"));
    }
    if (typeof entry.args !== "object" || entry.args === null || Array.isArray(entry.args)) {
      return fatal(silentFailure("invalid_run_state", "agent operation arguments are invalid"));
    }
    let normalizedArgs: ReturnType<typeof normalizeAgentCommandArgs>;
    try {
      normalizedArgs = normalizeAgentCommandArgs(entry.args);
    } catch {
      return fatal(silentFailure("invalid_run_state", "agent operation arguments are invalid"));
    }
    const role = normalizedArgs.role;
    const prompt = normalizedArgs.prompt;
    if (typeof role !== "string" || typeof prompt !== "string") {
      return fatal(silentFailure("invalid_run_state", "agent operation arguments are invalid"));
    }
    const callWriteMode: unknown = normalizedArgs.write ?? "read-only";
    if (
      run.versions.sdk !== this.#engineVersions.sdk ||
      run.versions.compiler !== this.#engineVersions.compiler ||
      run.versions.runtime !== this.#engineVersions.runtime
    ) {
      return suspend(
        "version_incompatible: the frozen artifact versions do not match this runtime",
        "version_incompatible",
      );
    }
    const snapshot = run.policy as PolicySnapshotValue;
    let frozenLimits: V2PolicyLimits;
    try {
      frozenLimits = validatePolicyLimits(snapshot.limits);
    } catch {
      return fatal(silentFailure("invalid_run_state", "the frozen policy snapshot is invalid"));
    }
    if (snapshot.workers?.trust !== "trusted") {
      return suspend("policy_denied: frozen worker trust is not trusted", "policy_denied");
    }
    let frozenGrant: RoleGrantValue;
    try {
      frozenGrant = requireFrozenRoleGrant(snapshot, role, { allowedExecutors: this.#policyExecutors });
    } catch {
      return fatal(silentFailure("policy_denied", "the workflow requested a role that was not frozen at admission"));
    }
    if (frozenGrant.executor !== entry.executor || frozenGrant.target !== entry.target) {
      return fatal(silentFailure("invalid_run_state", "operation intent does not match the frozen role grant"));
    }
    let currentPolicy: V2PolicyValue;
    let project: { readonly projectRoot: string; readonly matchedRoot: string };
    try {
      currentPolicy = loadV2Policy(this.#home, { allowedExecutors: this.#policyExecutors });
      project = authorizeFrozenProject(currentPolicy, run.projectRoot);
    } catch (error) {
      if (error instanceof ArgosV2Error) {
        return suspend(`${error.code}: ${error.message}`, error.code);
      }
      return suspend("policy_invalid: the current operator policy is invalid", "policy_invalid");
    }
    let currentGrant: RoleGrantValue;
    try {
      currentGrant = requireRoleGrant(currentPolicy, role, { allowedExecutors: this.#policyExecutors });
    } catch {
      return suspend(
        `policy_denied: role ${role} is not granted by the current operator policy`,
        "policy_denied",
      );
    }
    if (
      currentGrant.executor !== frozenGrant.executor ||
      currentGrant.target !== frozenGrant.target ||
      currentGrant.executor !== entry.executor ||
      currentGrant.target !== entry.target
    ) {
      return suspend(
        `policy_denied: role ${role} grant no longer matches the frozen grant`,
        "policy_denied",
      );
    }
    if (normalizedArgs.session === true) {
      const sessionCheck = checkSessionTemplate(snapshot, currentPolicy, entry.target);
      if (!sessionCheck.ok) {
        return sessionCheck.frozen
          ? fatal(silentFailure(sessionCheck.failure.code, sessionCheck.failure.message))
          : suspend(
              `${sessionCheck.failure.code}: ${sessionCheck.failure.message}`,
              sessionCheck.failure.code as V2ErrorCode,
            );
      }
    }
    let effectiveLimits = tightenLimits(frozenLimits, currentPolicy.limits);
    const callLimitsResolution = resolveAgentCallLimits(entry.args, frozenLimits, effectiveLimits);
    if (!callLimitsResolution.ok) {
      return fatal(silentFailure(callLimitsResolution.failure.code, callLimitsResolution.failure.message));
    }
    let callLimits = callLimitsResolution.limits;
    const initialLaunchId =
      entry.launchIds[entry.launchIds.length - 1] ?? `${entry.key}#${String(entry.attempt)}`;
    const existingAttempt = findWorkerAttempt(history, initialLaunchId);
    if (existingAttempt?.attemptMs !== undefined) {
      callLimits = Object.freeze({ ...callLimits, attemptMs: existingAttempt.attemptMs });
    }
    const executor = entry.executor as PolicyExecutorId;
    const port = resolveWorkerAdapter(this.#adapters, executor);
    if (port === undefined) {
      return suspend(
        `adapter_missing: executor ${executor} is not registered`,
        "version_incompatible",
      );
    }
    if (port.isCompatible !== undefined) {
      let compatible = false;
      try {
        compatible = port.isCompatible({
          sdk: run.versions.sdk,
          compiler: run.versions.compiler,
          runtime: run.versions.runtime,
        });
      } catch {
        compatible = false;
      }
      if (!compatible) {
        return suspend(
          `adapter_incompatible: executor ${executor} is incompatible with the frozen artifact`,
          "version_incompatible",
        );
      }
    }
    const access = resolveWorkerAccess({
      callWriteMode,
      frozenWorkerWriteGrant: snapshot.workers?.write,
      currentWorkerWriteGrant: currentPolicy.workers.write,
      ...(isWorkerAttemptAdapter(port) ? { capabilities: port.capabilities } : {}),
      branchConcurrent: entry.branchPath !== "",
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: effectiveLimits.maxConcurrentWorkersPerRun,
    });
    if (!access.ok) {
      if (
        access.stage === "policy" &&
        (access.code === "invalid_command" ||
          (access.code === "policy_denied" && access.deniedBy === "frozen"))
      ) {
        return fatal(silentFailure(access.code, access.message));
      }
      return suspend(`${access.code}: ${access.message}`, access.code);
    }
    const workerWriteMode: WorkerWriteMode = access.workerWriteMode;
    if (entry.workerWriteMode !== undefined && entry.workerWriteMode !== workerWriteMode) {
      return suspend(
        "policy_denied: the frozen operation write mode is no longer authorized",
        "policy_denied",
      );
    }
    const callCwd = normalizedArgs.cwd;
    const callTargetResolution = this.#resolveCallTarget({
      cwd: callCwd,
      frozenProjectRoot: entry.projectRoot,
      frozenCheckout: entry.checkout,
      run,
      runProjectRoot: project.projectRoot,
      runProjectMatchedRoot: project.matchedRoot,
      snapshot,
      currentPolicy,
      requireFrozenEntry: callCwd !== undefined,
    });
    if (!callTargetResolution.ok) {
      return callTargetResolution.kind === "fatal"
        ? fatal(callTargetResolution.failure)
        : suspend(callTargetResolution.suspension.reason, callTargetResolution.suspension.code as V2ErrorCode);
    }
    const callTarget = callTargetResolution.target;
    if (workerWriteMode !== "read-only") {
      if (callTarget.checkout.kind !== "git-worktree") {
        return suspend(
          "write_mode_unsupported: worker write modes other than read-only require a verified Git worktree",
          "write_mode_unsupported",
        );
      }
      if (await this.#homeWriterBarrier()) {
        return suspend(
          "write_mode_unsupported: checkout writer activation is barred while unresolved legacy checkout owners remain",
          "write_mode_unsupported",
        );
      }
    }
    let launchRequest: WorkerLaunchRequest & { readonly checkout: CheckoutIdentitySnapshot } = {
      runId: history.runId,
      operationKey: entry.key,
      invocationId: entry.invocationId,
      branchPath: entry.branchPath,
      ordinal: entry.ordinal,
      kind: entry.kind,
      attempt: entry.attempt,
      launchId: initialLaunchId,
      executor,
      target: entry.target,
      role,
      args: entry.args,
      schema: descriptor,
      argDigest: entry.argDigest,
      schemaDigest: entry.schemaDigest,
      projectRoot: callTarget.projectRoot,
      projectMatchedRoot: callTarget.projectMatchedRoot,
      checkout: copyCheckoutIdentity(callTarget.checkout),
      workerWriteMode,
      exclusiveCheckout: entry.exclusiveCheckout === true || access.exclusiveCheckout,
      limits: callLimits,
      deadlineAt: effectiveDeadlineAt(history, this.#clock.now()),
      requireCostCap: requireCostCapOf(run),
    };
    let result: unknown;
    let attemptRetryEligible: boolean | undefined;
    let driverOutcomeValid: boolean | undefined;
    if (!isWorkerAttemptAdapter(port) && !isWorkerExecutePort(port)) {
      return fatal(silentFailure("invalid_run_state", "executor adapter has no usable execution contract"));
    }
    let identity: WorkerAttemptIdentity | null = null;
    if (isWorkerAttemptAdapter(port)) {
      try {
        identity = freezeWorkerAttemptIdentity(launchRequest, {
          requireCostCap: requireCostCapOf(run),
          allowedExecutors: this.#policyExecutors,
        });
        assertWorkerAdapterCapabilities(port, identity, {
          allowedExecutors: this.#policyExecutors,
        });
      } catch (error) {
        if (error instanceof ArgosV2Error && isV2ErrorCode(error.code)) {
          return fatal(silentFailure(error.code, error.message));
        }
        return fatal(silentFailure("invalid_run_state", "worker attempt identity or capability check failed"));
      }
    }
    const queued = await this.#ensureOperationCheckoutAdmitted(
      params,
      launchRequest,
      identity,
      port,
      callLimits,
    );
    if (queued.kind === "aborted") return { kind: "aborted" };
    if (queued.kind === "fatal") return fatal(queued.failure);
    if (queued.kind === "suspend") {
      return suspend(queued.suspension.reason, queued.suspension.code as V2ErrorCode);
    }
    if (queued.limits !== callLimits) {
      callLimits = queued.limits;
      if (existingAttempt?.attemptMs !== undefined) {
        callLimits = Object.freeze({ ...callLimits, attemptMs: existingAttempt.attemptMs });
      }
      launchRequest = { ...launchRequest, limits: callLimits };
      if (identity !== null) {
        identity = freezeWorkerAttemptIdentity(launchRequest, {
          requireCostCap: requireCostCapOf(run),
          allowedExecutors: this.#policyExecutors,
        });
      }
    }
    if (isWorkerAttemptAdapter(port) && identity !== null) {
      const environment: WorkerAttemptEnvironment = {
        harness: this.#harness,
        context: this.#context,
        now: () => this.#clock.now(),
        sleep: (ms, signal) => this.#sleep(ms, signal),
      };
      const driverResult = await driveWorkerAttempt({
        environment,
        adapter: port,
        request: identity,
        ...(params.signal === undefined ? {} : { signal: params.signal }),
        pollMs: this.#workerPollMs,
        allowedExecutors: this.#policyExecutors,
        recheck: () => this.#recheckWorkerAttempt(identity, port, params),
        withLaunchFence: (runId, fn) => this.#fence.run(runId, fn),
        checkRunStatus: () => this.#checkRunStatus(history.runId),
        trackInflightLaunch: (launchId, launch) => {
          this.#trackInflightLaunch(history.runId, launchId, launch);
        },
      });
      if (driverResult.kind === "aborted") {
        return { kind: "aborted" };
      }
      if (driverResult.kind === "suspend") {
        return suspend(driverResult.suspension.reason, driverResult.suspension.code as V2ErrorCode);
      }
      if (driverResult.kind === "fatal") {
        return fatal(driverResult.failure);
      }
      result = driverResult.result;
      driverOutcomeValid = driverResult.outcomeValid;
      attemptRetryEligible =
        driverResult.result.status === "failed"
          ? driverResult.result.confirmed === true &&
            driverResult.result.retryable === true &&
            isRecoverableOperationFailure(driverResult.result.failure.code)
          : false;
    } else if (isWorkerExecutePort(port)) {
      try {
        result = await port.execute(launchRequest);
      } catch (error) {
        if (isArgosV2Error(error) && isV2ErrorCode(error.code)) {
          const message =
            error.message.length > 0 && error.message.length <= 500 && !error.message.includes("\0")
              ? error.message
              : "worker operation failed";
          if (isRecoverableOperationFailure(error.code)) {
            return resultFailed({ code: error.code, message }, undefined, false);
          }
          return fatal(silentFailure(error.code, "operation failed"));
        }
        return resultFailed({ code: "operation_failed", message: "worker operation failed" }, undefined, false);
      }
    } else {
      return fatal(silentFailure("invalid_run_state", "executor adapter has no usable execution contract"));
    }
    if (typeof result !== "object" || result === null || Array.isArray(result)) {
      return fatal(silentFailure("invalid_result", "worker returned an invalid typed result"));
    }
    const resultRecord = result as Record<string, unknown>;
    if (resultRecord["status"] === "settled") {
      let value: JsonValue;
      try {
        value = validateJsonValue(resultRecord["value"], {
          maxDepth: JSON_MAX_DEPTH,
          maxBytes: Math.min(effectiveLimits.maxResultBytes, 65_536),
        });
      } catch (error) {
        const code = isArgosV2Error(error) && isV2ErrorCode(error.code) ? error.code : "invalid_output";
        if (isRecoverableOperationFailure(code)) {
          return resultFailed(
            { code, message: "worker result exceeded the frozen result bound" },
            false,
            false,
          );
        }
        return fatal(silentFailure(code, "worker result violated the frozen output bounds"));
      }
      if (checkSchemaValue(value, descriptor) !== null) {
        return resultFailed(
          {
            code: "invalid_output",
            message: "worker result does not match the frozen schema",
          },
          false,
          false,
        );
      }
      if (normalizedArgs.session === true) {
        const rawResume = resultRecord["sessionResumeId"];
        if (!isBoundedSessionResumeId(rawResume)) {
          return resultFailed(
            {
              code: "invalid_output",
              message: "worker session result is missing a valid private resume id",
            },
            false,
            false,
          );
        }
        return {
          kind: "result",
          envelope: validateResultEnvelope({ ...base, status: "settled", value }),
          retryEligible: false,
          outcomeValid: true,
          sessionResumeId: rawResume,
        };
      }
      if (resultRecord["sessionResumeId"] !== undefined) {
        return fatal(
          silentFailure("invalid_result", "worker returned a session resume id for a non-session operation"),
        );
      }
      return {
        kind: "result",
        envelope: validateResultEnvelope({ ...base, status: "settled", value }),
        retryEligible: false,
        outcomeValid: true,
      };
    }
    if (resultRecord["status"] === "failed") {
      const rawFailure = resultRecord["failure"];
      if (
        typeof rawFailure !== "object" ||
        rawFailure === null ||
        Array.isArray(rawFailure) ||
        !isV2ErrorCode((rawFailure as Record<string, unknown>)["code"])
      ) {
        return fatal(silentFailure("invalid_result", "worker reported an invalid typed failure"));
      }
      const message = (rawFailure as Record<string, unknown>)["message"];
      if (
        typeof message !== "string" ||
        message.length === 0 ||
        message.length > 500 ||
        message.includes("\0")
      ) {
        return fatal(silentFailure("invalid_result", "worker reported an invalid typed failure"));
      }
      const fail: Failure = {
        code: (rawFailure as Record<string, unknown>)["code"] as V2ErrorCode,
        message,
      };
      if (isRecoverableOperationFailure(fail.code)) {
        return resultFailed(
          fail,
          attemptRetryEligible === true,
          driverOutcomeValid ?? true,
        );
      }
      return fatal(fail);
    }
    return fatal(silentFailure("invalid_result", "worker returned an invalid status"));
  }

  #adapterForAttempt(executor: string): WorkerAttemptAdapter | undefined {
    if (executor === COMMAND_WORKER_EXECUTOR) return this.#commandAdapter;
    return resolveWorkerAttemptAdapter(this.#adapters, executor);
  }

  #allowedExecutorsFor(executor: string): readonly PolicyExecutorId[] {
    if (executor === COMMAND_WORKER_EXECUTOR) {
      return [...this.#policyExecutors, COMMAND_WORKER_EXECUTOR];
    }
    return this.#policyExecutors;
  }

  async #recheckCommandAttempt(
    identity: WorkerAttemptIdentity,
    params: V2OperationTaskParams,
  ): Promise<WorkerLaunchRecheck> {
    const { entry, run, history } = params;
    const suspend = (reason: string, code: string): WorkerLaunchRecheck => ({
      kind: "suspend",
      suspension: { reason: reason.replaceAll("\0", " ").slice(0, 500), code },
    });
    const fatal = (code: V2ErrorCode, message: string): WorkerLaunchRecheck => ({
      kind: "fatal",
      failure: { code, message: message.replaceAll("\0", " ").slice(0, 500) || code },
    });
    if (
      run.versions.sdk !== this.#engineVersions.sdk ||
      run.versions.compiler !== this.#engineVersions.compiler ||
      run.versions.runtime !== this.#engineVersions.runtime
    ) {
      return suspend(
        "version_incompatible: the frozen artifact versions do not match this runtime",
        "version_incompatible",
      );
    }
    const snapshot = run.policy as PolicySnapshotValue;
    let frozenLimits: V2PolicyLimits;
    try {
      frozenLimits = validatePolicyLimits(snapshot.limits);
    } catch {
      return fatal("invalid_run_state", "the frozen policy snapshot is invalid");
    }
    if (snapshot.workers?.trust !== "trusted") {
      return suspend("policy_denied: frozen worker trust is not trusted", "policy_denied");
    }
    let currentPolicy: V2PolicyValue;
    let project: { readonly projectRoot: string; readonly matchedRoot: string };
    try {
      currentPolicy = loadV2Policy(this.#home, { allowedExecutors: this.#policyExecutors });
      project = authorizeFrozenProject(currentPolicy, run.projectRoot);
    } catch (error) {
      if (error instanceof ArgosV2Error) return suspend(`${error.code}: ${error.message}`, error.code);
      return suspend("policy_invalid: the current operator policy is invalid", "policy_invalid");
    }
    const effectiveLimits = tightenLimits(frozenLimits, currentPolicy.limits);
    const resolved = resolveCommandPolicy(
      entry.args,
      snapshot,
      currentPolicy,
      entry.branchPath !== "",
      effectiveLimits,
      frozenLimits,
    );
    if (!resolved.ok) {
      const reason = `${resolved.failure.code}: ${resolved.failure.message}`;
      return resolved.suspend
        ? suspend(reason, resolved.failure.code)
        : fatal(resolved.failure.code, resolved.failure.message);
    }
    const command = resolved.resolved;
    let commandLimits = command.limits;
    const priorAttempt = findWorkerAttempt(history, identity.launchId);
    if (priorAttempt?.attemptMs !== undefined) {
      commandLimits = Object.freeze({ ...commandLimits, attemptMs: priorAttempt.attemptMs });
    }
    if (command.workerWriteMode !== identity.workerWriteMode) {
      return suspend(
        "policy_denied: the frozen operation write mode is no longer authorized",
        "policy_denied",
      );
    }
    let capturedCheckout: CheckoutIdentitySnapshot | undefined;
    try {
      capturedCheckout = requestCheckoutIdentity(identity);
    } catch {
      return fatal("invalid_run_state", "the command attempt checkout identity is invalid");
    }
    const callCwd = normalizeExecCommandArgs(entry.args).cwd;
    const targetResolution = this.#resolveCallTarget({
      cwd: callCwd,
      frozenProjectRoot: entry.projectRoot,
      frozenCheckout: entry.checkout,
      run,
      runProjectRoot: project.projectRoot,
      runProjectMatchedRoot: project.matchedRoot,
      snapshot,
      currentPolicy,
      requireFrozenEntry: callCwd !== undefined,
    });
    if (!targetResolution.ok) {
      return targetResolution.kind === "fatal"
        ? fatal(targetResolution.failure.code, targetResolution.failure.message)
        : suspend(targetResolution.suspension.reason, targetResolution.suspension.code);
    }
    const callTarget = targetResolution.target;
    if (identity.projectRoot !== callTarget.projectRoot) {
      return suspend(
        "project_not_allowed: the call project root changed before launch",
        "project_not_allowed",
      );
    }
    if (
      capturedCheckout !== undefined &&
      !sameCheckoutIdentity(capturedCheckout, callTarget.checkout)
    ) {
      return suspend(
        "project_not_allowed: the checkout identity changed before launch",
        "project_not_allowed",
      );
    }
    if (command.workerWriteMode !== "read-only") {
      if (callTarget.checkout.kind !== "git-worktree") {
        return suspend(
          "write_mode_unsupported: worker write modes other than read-only require a verified Git worktree",
          "write_mode_unsupported",
        );
      }
      if (await this.#homeWriterBarrier()) {
        return suspend(
          "write_mode_unsupported: checkout writer activation is barred while unresolved legacy checkout owners remain",
          "write_mode_unsupported",
        );
      }
    }
    const updated = {
      ...identity,
      projectRoot: callTarget.projectRoot,
      projectMatchedRoot: callTarget.projectMatchedRoot,
      checkout: copyCheckoutIdentity(callTarget.checkout),
      workerWriteMode: command.workerWriteMode,
      exclusiveCheckout: identity.exclusiveCheckout === true || command.exclusiveCheckout,
      limits: commandLimits,
      command: { argv: command.argv, timeoutMs: command.command.timeoutMs },
      requireCostCap: identity.requireCostCap,
    } as WorkerAttemptIdentity & { readonly checkout: CheckoutIdentitySnapshot };
    try {
      assertWorkerAdapterCapabilities(this.#commandAdapter, updated, {
        allowedExecutors: this.#allowedExecutorsFor(COMMAND_WORKER_EXECUTOR),
      });
    } catch (error) {
      if (error instanceof ArgosV2Error) return fatal(error.code, error.message);
      return fatal("invalid_run_state", "command adapter capability check failed");
    }
    return { kind: "ok", request: updated };
  }

  async #ensureCommandCheckoutAdmitted(
    params: V2OperationTaskParams,
    initialIdentity: WorkerAttemptIdentity,
  ): Promise<
    | { readonly kind: "ok"; readonly identity: WorkerAttemptIdentity }
    | { readonly kind: "aborted" }
    | { readonly kind: "fatal"; readonly failure: Failure }
    | {
        readonly kind: "suspend";
        readonly suspension: { readonly reason: string; readonly code: string };
      }
  > {
    let identity = initialIdentity;
    for (;;) {
      if (params.signal?.aborted === true) return { kind: "aborted" };
      const status = await this.#checkRunStatus(params.history.runId);
      if (status !== "active") return { kind: "aborted" };
      const now = this.#clock.now();
      if (deadlineElapsed(params.history, now)) {
        return {
          kind: "fatal",
          failure: { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
        };
      }
      const capacityRaw = (await this.#harness.snapshot(CapacityDoc, this.#context)) as unknown as
        | Partial<CapacityDocumentValue>
        | undefined;
      const existingLease = capacityRaw?.checkoutLeases?.[identity.launchId];
      let checkoutIdentity: CheckoutIdentitySnapshot | undefined;
      try {
        checkoutIdentity = requestCheckoutIdentity(identity);
      } catch {
        return {
          kind: "fatal",
          failure: {
            code: "invalid_run_state",
            message: "the command attempt checkout identity is invalid",
          },
        };
      }
      if (checkoutIdentity === undefined) {
        return {
          kind: "fatal",
          failure: {
            code: "invalid_run_state",
            message: "the command attempt checkout identity is missing",
          },
        };
      }
      if (existingLease === undefined) {
        const rechecked = await this.#recheckCommandAttempt(identity, params);
        if (rechecked.kind === "aborted") return { kind: "aborted" };
        if (rechecked.kind === "fatal") return { kind: "fatal", failure: rechecked.failure };
        if (rechecked.kind === "suspend") return { kind: "suspend", suspension: rechecked.suspension };
        identity = rechecked.request;
        const refreshed = requestCheckoutIdentity(identity);
        if (refreshed === undefined) {
          return {
            kind: "fatal",
            failure: {
              code: "invalid_run_state",
              message: "the command attempt checkout identity is missing",
            },
          };
        }
        checkoutIdentity = refreshed;
      }
      const outcome = await this.#commitAdmittedOperationCheckout(
        params,
        identity,
        identity,
        COMMAND_ROUTING_IDENTITY,
        checkoutIdentity,
        identity.limits,
      );
      if (outcome.kind === "admitted") {
        return { kind: "ok", identity };
      }
      if (outcome.kind === "fatal") return { kind: "fatal", failure: outcome.failure };
      if (outcome.kind === "aborted") return { kind: "aborted" };
      const waitMs = Math.max(
        1,
        Math.min(
          this.#workerPollMs,
          Math.max(1, deadlineRemainingMs(params.history, this.#clock.now())),
        ),
      );
      try {
        await this.#sleep(waitMs, params.signal);
      } catch {
        if (params.signal !== undefined && params.signal.aborted) return { kind: "aborted" };
      }
    }
  }

  async #executeWorkflowCommand(params: V2OperationTaskParams): Promise<V2OperationExecutionResult> {
    const { entry, run, history } = params;
    const base = {
      protocol: 1 as const,
      version: 1 as const,
      type: "result" as const,
      invocationId: entry.invocationId,
      runId: history.runId,
      branchPath: entry.branchPath,
      ordinal: entry.ordinal,
      kind: entry.kind,
      argDigest: entry.argDigest,
      schemaDigest: entry.schemaDigest,
    };
    const silentFailure = (code: V2ErrorCode, message: string): Failure => ({
      code,
      message: message.replaceAll("\0", " ").slice(0, 500) || code,
    });
    const fatal = (fail: Failure): V2OperationExecutionResult => ({ kind: "fatal", failure: fail });
    const resultFailed = (
      fail: Failure,
      retryEligible?: boolean,
      outcomeValid?: boolean,
    ): V2OperationExecutionResult => ({
      kind: "result",
      envelope: validateResultEnvelope({ ...base, status: "failed", failure: fail }),
      ...(retryEligible === undefined ? {} : { retryEligible }),
      ...(outcomeValid === undefined ? {} : { outcomeValid }),
    });
    const suspend = (reason: string, code: V2ErrorCode): V2OperationExecutionResult => ({
      kind: "suspend",
      suspension: {
        reason: reason.replaceAll("\0", " ").slice(0, 500),
        code,
      },
    });
    if (entry.kind !== "exec" || entry.executor !== COMMAND_WORKER_EXECUTOR || entry.target === null) {
      return fatal(silentFailure("invalid_run_state", "operation intent is incomplete"));
    }
    if (
      run.runId !== history.runId ||
      run.runId !== params.input.runId ||
      history.artifactDigest !== run.artifactDigest ||
      run.versions.sdk !== history.versions.sdk ||
      run.versions.compiler !== history.versions.compiler ||
      run.versions.runtime !== history.versions.runtime
    ) {
      return fatal(silentFailure("invalid_run_state", "the frozen run and history identity disagree"));
    }
    let expectedKey: string;
    try {
      expectedKey = operationKey({
        runId: run.runId,
        branchPath: entry.branchPath,
        ordinal: entry.ordinal,
      });
    } catch {
      return fatal(silentFailure("invalid_run_state", "operation intent identity is invalid"));
    }
    if (expectedKey !== entry.key) {
      return fatal(silentFailure("invalid_run_state", "operation intent key does not match its identity"));
    }
    let commandArgs;
    try {
      commandArgs = normalizeExecCommandArgs(entry.args);
    } catch {
      return fatal(silentFailure("invalid_run_state", "exec operation arguments are invalid"));
    }
    if (entry.target !== `command/${commandArgs.command}`) {
      return fatal(silentFailure("invalid_run_state", "exec operation target does not match its command"));
    }
    let recomputedArgDigest: string;
    try {
      recomputedArgDigest = canonicalJsonDigest(commandArgs, { maxDepth: JSON_MAX_DEPTH });
    } catch {
      return fatal(silentFailure("invalid_run_state", "exec operation arguments are not finite JSON"));
    }
    if (recomputedArgDigest !== entry.argDigest) {
      return fatal(silentFailure("digest_mismatch", "exec operation argument digest changed"));
    }
    if (entry.schema !== null || entry.schemaDigest !== null) {
      return fatal(silentFailure("invalid_run_state", "exec operation intent must not carry a schema"));
    }
    if (
      run.versions.sdk !== this.#engineVersions.sdk ||
      run.versions.compiler !== this.#engineVersions.compiler ||
      run.versions.runtime !== this.#engineVersions.runtime
    ) {
      return suspend(
        "version_incompatible: the frozen artifact versions do not match this runtime",
        "version_incompatible",
      );
    }
    const snapshot = run.policy as PolicySnapshotValue;
    let frozenLimits: V2PolicyLimits;
    try {
      frozenLimits = validatePolicyLimits(snapshot.limits);
    } catch {
      return fatal(silentFailure("invalid_run_state", "the frozen policy snapshot is invalid"));
    }
    if (snapshot.workers?.trust !== "trusted") {
      return suspend("policy_denied: frozen worker trust is not trusted", "policy_denied");
    }
    let currentPolicy: V2PolicyValue;
    let project: { readonly projectRoot: string; readonly matchedRoot: string };
    try {
      currentPolicy = loadV2Policy(this.#home, { allowedExecutors: this.#policyExecutors });
      project = authorizeFrozenProject(currentPolicy, run.projectRoot);
    } catch (error) {
      if (error instanceof ArgosV2Error) return suspend(`${error.code}: ${error.message}`, error.code);
      return suspend("policy_invalid: the current operator policy is invalid", "policy_invalid");
    }
    const effectiveLimits = tightenLimits(frozenLimits, currentPolicy.limits);
    const resolved = resolveCommandPolicy(
      entry.args,
      snapshot,
      currentPolicy,
      entry.branchPath !== "",
      effectiveLimits,
      frozenLimits,
    );
    if (!resolved.ok) {
      const reason = `${resolved.failure.code}: ${resolved.failure.message}`;
      return resolved.suspend
        ? suspend(reason, resolved.failure.code)
        : fatal(resolved.failure);
    }
    const command = resolved.resolved;
    if (entry.workerWriteMode !== undefined && entry.workerWriteMode !== command.workerWriteMode) {
      return suspend(
        "policy_denied: the frozen operation write mode is no longer authorized",
        "policy_denied",
      );
    }
    const callTargetResolution = this.#resolveCallTarget({
      cwd: commandArgs.cwd,
      frozenProjectRoot: entry.projectRoot,
      frozenCheckout: entry.checkout,
      run,
      runProjectRoot: project.projectRoot,
      runProjectMatchedRoot: project.matchedRoot,
      snapshot,
      currentPolicy,
      requireFrozenEntry: commandArgs.cwd !== undefined,
    });
    if (!callTargetResolution.ok) {
      return callTargetResolution.kind === "fatal"
        ? fatal(callTargetResolution.failure)
        : suspend(
            callTargetResolution.suspension.reason,
            callTargetResolution.suspension.code as V2ErrorCode,
          );
    }
    const callTarget = callTargetResolution.target;
    if (command.workerWriteMode !== "read-only") {
      if (callTarget.checkout.kind !== "git-worktree") {
        return suspend(
          "write_mode_unsupported: worker write modes other than read-only require a verified Git worktree",
          "write_mode_unsupported",
        );
      }
      if (await this.#homeWriterBarrier()) {
        return suspend(
          "write_mode_unsupported: checkout writer activation is barred while unresolved legacy checkout owners remain",
          "write_mode_unsupported",
        );
      }
    }
    const launchId = entry.launchIds[entry.launchIds.length - 1] ?? `${entry.key}#${String(entry.attempt)}`;
    let commandLimits = command.limits;
    const existingAttempt = findWorkerAttempt(history, launchId);
    if (existingAttempt?.attemptMs !== undefined) {
      commandLimits = Object.freeze({ ...commandLimits, attemptMs: existingAttempt.attemptMs });
    }
    let identity: WorkerAttemptIdentity;
    try {
      const launchRequest: WorkerLaunchRequest & { readonly checkout: CheckoutIdentitySnapshot } = {
        runId: history.runId,
        operationKey: entry.key,
        invocationId: entry.invocationId,
        branchPath: entry.branchPath,
        ordinal: entry.ordinal,
        kind: "exec",
        attempt: entry.attempt,
        launchId,
        executor: COMMAND_WORKER_EXECUTOR,
        target: entry.target,
        role: "exec",
        args: entry.args,
        schema: EXEC_RESULT_SCHEMA,
        argDigest: entry.argDigest,
        schemaDigest: schemaDigest(EXEC_RESULT_SCHEMA),
        projectRoot: callTarget.projectRoot,
        projectMatchedRoot: callTarget.projectMatchedRoot,
        checkout: copyCheckoutIdentity(callTarget.checkout),
        workerWriteMode: command.workerWriteMode,
        exclusiveCheckout: entry.exclusiveCheckout === true || command.exclusiveCheckout,
        limits: commandLimits,
        deadlineAt: effectiveDeadlineAt(history, this.#clock.now()),
        requireCostCap: false,
        command: { argv: command.argv, timeoutMs: command.command.timeoutMs },
      };
      identity = freezeWorkerAttemptIdentity(launchRequest, {
        requireCostCap: false,
        allowedExecutors: this.#allowedExecutorsFor(COMMAND_WORKER_EXECUTOR),
      });
      assertWorkerAdapterCapabilities(this.#commandAdapter, identity, {
        allowedExecutors: this.#allowedExecutorsFor(COMMAND_WORKER_EXECUTOR),
      });
    } catch (error) {
      if (error instanceof ArgosV2Error && isV2ErrorCode(error.code)) {
        return fatal(silentFailure(error.code, error.message));
      }
      return fatal(silentFailure("invalid_run_state", "command attempt identity check failed"));
    }
    const ensured = await this.#ensureCommandCheckoutAdmitted(params, identity);
    if (ensured.kind === "aborted") return { kind: "aborted" };
    if (ensured.kind === "fatal") return fatal(ensured.failure);
    if (ensured.kind === "suspend") {
      return suspend(ensured.suspension.reason, ensured.suspension.code as V2ErrorCode);
    }
    identity = ensured.identity;
    const driverResult = await driveWorkerAttempt({
      environment: this.#workerEnvironment(),
      adapter: this.#commandAdapter,
      request: identity,
      ...(params.signal === undefined ? {} : { signal: params.signal }),
      pollMs: this.#workerPollMs,
      allowedExecutors: this.#allowedExecutorsFor(COMMAND_WORKER_EXECUTOR),
      recheck: () => this.#recheckCommandAttempt(identity, params),
      withLaunchFence: (runId, fn) => this.#fence.run(runId, fn),
      checkRunStatus: () => this.#checkRunStatus(history.runId),
      trackInflightLaunch: (launchId, launch) => {
        this.#trackInflightLaunch(history.runId, launchId, launch);
      },
    });
    if (driverResult.kind === "aborted") return { kind: "aborted" };
    if (driverResult.kind === "suspend") {
      return suspend(driverResult.suspension.reason, driverResult.suspension.code as V2ErrorCode);
    }
    if (driverResult.kind === "fatal") return fatal(driverResult.failure);
    const result = driverResult.result;
    if (result.status === "settled") {
      let value: JsonValue;
      try {
        value = validateExecResultValue(result.value, identity.limits.maxResultBytes) as unknown as JsonValue;
      } catch {
        return fatal(silentFailure("invalid_result", "command adapter returned an invalid result"));
      }
      return {
        kind: "result",
        envelope: validateResultEnvelope({ ...base, status: "settled", value }),
        retryEligible: false,
        outcomeValid: true,
      };
    }
    if (result.status === "failed") {
      const rawFailure = result.failure;
      if (
        typeof rawFailure !== "object" ||
        rawFailure === null ||
        !isV2ErrorCode((rawFailure as Record<string, unknown>)["code"])
      ) {
        return fatal(silentFailure("invalid_result", "command reported an invalid typed failure"));
      }
      const fail: Failure = {
        code: (rawFailure as Record<string, unknown>)["code"] as V2ErrorCode,
        message: rawFailure.message,
      };
      if (isRecoverableOperationFailure(fail.code)) {
        return resultFailed(fail, false, driverResult.outcomeValid);
      }
      return fatal(fail);
    }
    return fatal(silentFailure("invalid_result", "command returned an invalid result status"));
  }

  #workerEnvironment(): WorkerAttemptEnvironment {
    return {
      harness: this.#harness,
      context: this.#context,
      now: () => this.#clock.now(),
      sleep: (ms, signal) => this.#sleep(ms, signal),
    };
  }

  #sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(new Error("aborted"));
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let cancel: (() => void) | undefined;
      const cleanup = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cancel?.();
        cleanup();
        reject(new Error("aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const delay = Math.max(0, ms);
      if (this.#clock.setTimer !== undefined) {
        const cancelTimer = this.#clock.setTimer(finish, delay, { background: false });
        cancel =
          cancelTimer ??
          (() => {
            // A timer whose clock has no cancellation seam is left to fire harmlessly after abort.
          });
      } else {
        const timer = setTimeout(finish, delay);
        timer.unref?.();
        cancel = () => clearTimeout(timer);
      }
    });
  }

  async #checkRunStatus(runId: string): Promise<"active" | "cancelled" | "terminal"> {
    const historyRaw = await this.#harness.snapshot(HistoryDocumentFamily, runId, this.#context);
    if (historyRaw === undefined || historyRaw.runId === "") return "terminal";
    const record = historyRaw as unknown as V2HistoryDocumentValue;
    if (record.fence?.cancelled === true || record.status === "cancelled") return "cancelled";
    if (record.fence?.fatal !== undefined || isTerminalStatus(record.status)) return "terminal";
    return "active";
  }

  #adapterRoutingDigest(port: WorkerAdapterPort): string | null {
    if (!isWorkerAttemptAdapter(port)) return null;
    const value = port.routingIdentity;
    return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value) ? value : null;
  }

  #recheckQueuedAuthorization(
    entry: V2HistoryEntryValue,
    run: RunDocumentValue,
    port: WorkerAdapterPort,
    expectedMode: WorkerWriteMode,
  ):
    | {
        readonly ok: true;
        readonly effectiveLimits: V2PolicyLimits;
        readonly target: ResolvedCallTarget;
      }
    | { readonly ok: false; readonly kind: "fatal"; readonly failure: Failure }
    | { readonly ok: false; readonly kind: "suspend"; readonly suspension: { readonly reason: string; readonly code: string } } {
    const failure = (code: V2ErrorCode, message: string): { readonly ok: false; readonly kind: "fatal"; readonly failure: Failure } => ({
      ok: false,
      kind: "fatal",
      failure: { code, message: message.replaceAll("\0", " ").slice(0, 500) || code },
    });
    const suspend = (reason: string, code: string): { readonly ok: false; readonly kind: "suspend"; readonly suspension: { readonly reason: string; readonly code: string } } => ({
      ok: false,
      kind: "suspend",
      suspension: { reason: reason.replaceAll("\0", " ").slice(0, 500), code },
    });
    const args = entry.args;
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      return failure("invalid_run_state", "agent operation arguments are invalid");
    }
    let normalizedArgs: ReturnType<typeof normalizeAgentCommandArgs>;
    try {
      normalizedArgs = normalizeAgentCommandArgs(args);
    } catch {
      return failure("invalid_run_state", "agent operation arguments are invalid");
    }
    const role = normalizedArgs.role;
    const snapshot = run.policy as PolicySnapshotValue;
    let frozenLimits: V2PolicyLimits;
    try {
      frozenLimits = validatePolicyLimits(snapshot.limits);
    } catch {
      return failure("invalid_run_state", "the frozen policy snapshot is invalid");
    }
    if (snapshot.workers?.trust !== "trusted") {
      return suspend("policy_denied: frozen worker trust is not trusted", "policy_denied");
    }
    let frozenGrant: RoleGrantValue;
    try {
      frozenGrant = requireFrozenRoleGrant(snapshot, role, {
        allowedExecutors: this.#policyExecutors,
      });
    } catch {
      return failure("policy_denied", "the workflow requested a role that was not frozen at admission");
    }
    if (frozenGrant.executor !== entry.executor || frozenGrant.target !== entry.target) {
      return failure("invalid_run_state", "operation intent does not match the frozen role grant");
    }
    let currentPolicy: V2PolicyValue;
    let runProject: { readonly projectRoot: string; readonly matchedRoot: string };
    try {
      currentPolicy = loadV2Policy(this.#home, { allowedExecutors: this.#policyExecutors });
      runProject = authorizeFrozenProject(currentPolicy, run.projectRoot);
    } catch (error) {
      if (error instanceof ArgosV2Error) return suspend(`${error.code}: ${error.message}`, error.code);
      return suspend("policy_invalid: the current operator policy is invalid", "policy_invalid");
    }
    let currentGrant: RoleGrantValue;
    try {
      currentGrant = requireRoleGrant(currentPolicy, role, {
        allowedExecutors: this.#policyExecutors,
      });
    } catch {
      return suspend(
        `policy_denied: role ${role} is not granted by the current operator policy`,
        "policy_denied",
      );
    }
    if (
      currentGrant.executor !== frozenGrant.executor ||
      currentGrant.target !== frozenGrant.target ||
      currentGrant.executor !== entry.executor ||
      currentGrant.target !== entry.target
    ) {
      return suspend(
        `policy_denied: role ${role} grant no longer matches the frozen grant`,
        "policy_denied",
      );
    }
    if (normalizedArgs.session === true) {
      const sessionCheck = checkSessionTemplate(snapshot, currentPolicy, frozenGrant.target);
      if (!sessionCheck.ok) {
        return sessionCheck.frozen
          ? failure(sessionCheck.failure.code, sessionCheck.failure.message)
          : suspend(`${sessionCheck.failure.code}: ${sessionCheck.failure.message}`, sessionCheck.failure.code);
      }
    }
    const effectiveLimits = tightenLimits(frozenLimits, currentPolicy.limits);
    const callLimitsResolution = resolveAgentCallLimits(entry.args, frozenLimits, effectiveLimits);
    if (!callLimitsResolution.ok) {
      return failure(callLimitsResolution.failure.code, callLimitsResolution.failure.message);
    }
    const callLimits = callLimitsResolution.limits;
    const callWriteMode: unknown = normalizedArgs.write ?? "read-only";
    const access = resolveWorkerAccess({
      callWriteMode,
      frozenWorkerWriteGrant: snapshot.workers?.write,
      currentWorkerWriteGrant: currentPolicy.workers.write,
      ...(isWorkerAttemptAdapter(port) ? { capabilities: port.capabilities } : {}),
      branchConcurrent: entry.branchPath !== "",
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: effectiveLimits.maxConcurrentWorkersPerRun,
    });
    if (!access.ok) {
      if (
        access.stage === "policy" &&
        (access.code === "invalid_command" ||
          (access.code === "policy_denied" && access.deniedBy === "frozen"))
      ) {
        return failure(access.code, access.message);
      }
      return suspend(`${access.code}: ${access.message}`, access.code);
    }
    if (access.workerWriteMode !== expectedMode) {
      return suspend("policy_denied: the frozen operation write mode is no longer authorized", "policy_denied");
    }
    const callCwd = normalizedArgs.cwd;
    const resolution = this.#resolveCallTarget({
      cwd: callCwd,
      frozenProjectRoot: entry.projectRoot,
      frozenCheckout: entry.checkout,
      run,
      runProjectRoot: runProject.projectRoot,
      runProjectMatchedRoot: runProject.matchedRoot,
      snapshot,
      currentPolicy,
      requireFrozenEntry: callCwd !== undefined,
    });
    if (!resolution.ok) {
      return resolution.kind === "fatal"
        ? failure(resolution.failure.code, resolution.failure.message)
        : suspend(resolution.suspension.reason, resolution.suspension.code);
    }
    return { ok: true, effectiveLimits: callLimits, target: resolution.target };
  }

  async #commitAdmittedOperationCheckout(
    params: V2OperationTaskParams,
    launchRequest: WorkerLaunchRequest,
    identity: WorkerAttemptIdentity | null,
    route: string | null,
    checkoutIdentity: CheckoutIdentitySnapshot,
    limits: V2PolicyLimits,
  ): Promise<
    | { readonly kind: "admitted"; readonly already: boolean }
    | { readonly kind: "waiting" }
    | { readonly kind: "aborted" }
    | { readonly kind: "fatal"; readonly failure: Failure }
  > {
    const runId = params.history.runId;
    let outcome:
      | { readonly kind: "admitted"; readonly already: boolean }
      | { readonly kind: "waiting" }
      | { readonly kind: "aborted" }
      | { readonly kind: "fatal"; readonly failure: Failure }
      | undefined;
    await this.#harness.commit(async (tx: Tx) => {
      const runDraft = (await tx.doc(
        RunDocumentFamily,
        runId,
        emptyRunDocSeed(),
      )) as unknown as RunDocumentValue;
      const historyDraft = (await tx.doc(
        HistoryDocumentFamily,
        runId,
        emptyHistoryDocSeed(runId),
      )) as unknown as V2HistoryDocumentValue;
      validateHistoryDocument(JSON.parse(JSON.stringify(historyDraft)) as unknown, runId);
      if (
        isTerminalStatus(historyDraft.status) ||
        historyDraft.fence.cancelled ||
        historyDraft.fence.fatal !== undefined
      ) {
        outcome = { kind: "aborted" };
        return;
      }
      const now = this.#clock.now();
      if (deadlineElapsed(historyDraft, now)) {
        outcome = {
          kind: "fatal",
          failure: { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
        };
        return;
      }
      const draftEntry = historyDraft.entries.find((candidate) => candidate.key === params.entry.key);
      const launchCheckout = requestCheckoutIdentity(launchRequest);
      if (
        draftEntry === undefined ||
        (draftEntry.kind !== "agent" && draftEntry.kind !== "exec") ||
        draftEntry.kind !== launchRequest.kind ||
        draftEntry.status !== "pending" ||
        draftEntry.attempt !== launchRequest.attempt ||
        draftEntry.launchIds[draftEntry.launchIds.length - 1] !== launchRequest.launchId ||
        draftEntry.executor !== launchRequest.executor ||
        draftEntry.target !== launchRequest.target ||
        (draftEntry.workerWriteMode !== undefined &&
          draftEntry.workerWriteMode !== launchRequest.workerWriteMode) ||
        launchCheckout === undefined ||
        !sameCheckoutIdentity(launchCheckout, checkoutIdentity) ||
        (draftEntry.projectRoot !== undefined &&
          draftEntry.projectRoot !== launchRequest.projectRoot) ||
        (draftEntry.checkout !== undefined &&
          !sameCheckoutIdentity(draftEntry.checkout, checkoutIdentity))
      ) {
        outcome = {
          kind: "fatal",
          failure: {
            code: "invalid_run_state",
            message: "checkout admission does not match its pending operation intent",
          },
        };
        return;
      }
      const labels =
        identity !== null
          ? identity.labels
          : deriveWorkerLabels({
              runId,
              operationKey: draftEntry.key,
              attempt: draftEntry.attempt,
              launchId: launchRequest.launchId,
              executor: launchRequest.executor,
              target: launchRequest.target,
              projectRoot: launchRequest.projectRoot,
              workerWriteMode: launchRequest.workerWriteMode,
            });
      const name = identity !== null ? identity.name : deriveWorkerName(launchRequest.launchId);
      const result = await admitCheckoutRequest(tx, {
        runId,
        operationKey: draftEntry.key,
        branchPath: draftEntry.branchPath,
        ordinal: draftEntry.ordinal,
        attempt: draftEntry.attempt,
        launchId: launchRequest.launchId,
        checkoutKey: checkoutIdentity.key,
        checkoutRootId: checkoutIdentity.rootId,
        mode: launchRequest.workerWriteMode,
        exclusive: launchRequest.exclusiveCheckout === true,
        maxActive: limits.maxConcurrentWorkersPerRun,
        limits,
        now,
        deadlineAt: effectiveDeadlineAt(historyDraft, now),
        name,
        labels,
        route,
        chargeWorker: false,
        chargeAttempt: false,
        history: historyDraft,
        entry: draftEntry,
        allowEnqueue: true,
      });
      if (result.kind === "waiting") {
        const capacity = (await tx.doc(CapacityDoc)) as unknown as CapacityDocumentValue;
        const queueEntry = capacity.queue.find(
          (candidate) =>
            candidate.runId === runId &&
            candidate.operationKey === draftEntry.key &&
            candidate.branchPath === draftEntry.branchPath &&
            candidate.ordinal === draftEntry.ordinal &&
            candidate.attempt === draftEntry.attempt,
        );
        if (queueEntry !== undefined && queueEntry.waitingNotified !== true) {
          queueEntry.waitingNotified = true;
          const eventsDraft = (await tx.doc(
            EventsDocumentFamily,
            runId,
            emptyEventsDocSeed(runId),
          )) as unknown as EventsDocumentValue;
          const checkoutRef = checkoutPublicRef(
            this.#home.identity,
            queueEntry.checkoutKey,
            queueEntry.checkoutRootId,
          );
          const diagnostic = buildRunCheckoutDiagnostic(
            this.#home.identity,
            runId,
            historyDraft,
            capacity,
            runDraft.checkout === undefined ? runDraft.projectRoot : runDraft.checkout.key,
          );
          const waiting = diagnostic.requests.find(
            (request) =>
              request.state === "waiting" && request.operationKey === draftEntry.key,
          );
          appendRunEvent(
            historyDraft,
            eventsDraft,
            {
              kind: "checkout_waiting",
              operationKey: draftEntry.key,
              branchPath: draftEntry.branchPath,
              mode: launchRequest.workerWriteMode,
              reason: result.reason,
              checkout: checkoutRef,
              ...(waiting?.blockingRunId === undefined
                ? {}
                : { blockingRunId: waiting.blockingRunId }),
              ...(waiting?.blockingAttemptId === undefined
                ? {}
                : { blockingAttemptId: waiting.blockingAttemptId }),
              ...(waiting?.blockingGeneration === undefined
                ? {}
                : { blockingGeneration: waiting.blockingGeneration }),
            },
            now,
            limits,
          );
          historyDraft.updatedAt = now;
          projectHistoryOntoRun(historyDraft, runDraft);
          runDraft.updatedAt = now;
          runDraft.cursor = historyDraft.cursor;
        }
        outcome = { kind: "waiting" };
        return;
      }
      if (result.kind === "fatal") {
        outcome = { kind: "fatal", failure: result.failure };
        return;
      }
      if (identity !== null) {
        recordWorkerAttemptIntent(historyDraft, identity, now, {
          generation: result.generation,
          routingDigest: route,
          exclusiveCheckout: launchRequest.exclusiveCheckout === true,
          checkoutHeld: true,
        });
      }
      historyDraft.updatedAt = now;
      runDraft.updatedAt = now;
      runDraft.cursor = historyDraft.cursor;
      outcome = { kind: "admitted", already: result.already };
    }, this.#context);
    return outcome ?? { kind: "aborted" };
  }

  async #ensureOperationCheckoutAdmitted(
    params: V2OperationTaskParams,
    initialLaunchRequest: WorkerLaunchRequest & { readonly checkout: CheckoutIdentitySnapshot },
    identity: WorkerAttemptIdentity | null,
    port: WorkerAdapterPort,
    initialLimits: V2PolicyLimits,
  ): Promise<
    | { readonly kind: "ok"; readonly limits: V2PolicyLimits }
    | { readonly kind: "aborted" }
    | { readonly kind: "fatal"; readonly failure: Failure }
    | { readonly kind: "suspend"; readonly suspension: { readonly reason: string; readonly code: string } }
  > {
    let launchRequest = initialLaunchRequest;
    let limits = initialLimits;
    for (;;) {
      if (params.signal?.aborted === true) return { kind: "aborted" };
      const status = await this.#checkRunStatus(params.history.runId);
      if (status !== "active") return { kind: "aborted" };
      const now = this.#clock.now();
      if (deadlineElapsed(params.history, now)) {
        return {
          kind: "fatal",
          failure: { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
        };
      }
      const capacityRaw = (await this.#harness.snapshot(CapacityDoc, this.#context)) as unknown as
        | Partial<CapacityDocumentValue>
        | undefined;
      const existingLease = capacityRaw?.checkoutLeases?.[launchRequest.launchId];
      let checkoutIdentity: CheckoutIdentitySnapshot = launchRequest.checkout;
      if (existingLease === undefined) {
        const auth = this.#recheckQueuedAuthorization(
          params.entry,
          params.run,
          port,
          launchRequest.workerWriteMode,
        );
        if (!auth.ok) {
          if (auth.kind === "fatal") return { kind: "fatal", failure: auth.failure };
          return { kind: "suspend", suspension: auth.suspension };
        }
        limits = auth.effectiveLimits;
        const target = auth.target;
        if (launchRequest.projectRoot !== target.projectRoot) {
          return {
            kind: "suspend",
            suspension: {
              reason: "project_not_allowed: the call project root changed before launch",
              code: "project_not_allowed",
            },
          };
        }
        if (!sameCheckoutIdentity(checkoutIdentity, target.checkout)) {
          return {
            kind: "suspend",
            suspension: {
              reason: "project_not_allowed: the checkout identity changed before launch",
              code: "project_not_allowed",
            },
          };
        }
        if (launchRequest.workerWriteMode !== "read-only") {
          if (target.checkout.kind !== "git-worktree") {
            return {
              kind: "suspend",
              suspension: {
                reason:
                  "write_mode_unsupported: worker write modes other than read-only require a verified Git worktree",
                code: "write_mode_unsupported",
              },
            };
          }
          if (await this.#homeWriterBarrier()) {
            return {
              kind: "suspend",
              suspension: {
                reason:
                  "write_mode_unsupported: checkout writer activation is barred while unresolved legacy checkout owners remain",
                code: "write_mode_unsupported",
              },
            };
          }
        }
        checkoutIdentity = target.checkout;
        launchRequest = {
          ...launchRequest,
          projectRoot: target.projectRoot,
          projectMatchedRoot: target.projectMatchedRoot,
          checkout: copyCheckoutIdentity(target.checkout),
          limits,
        };
      }
      const admissionIdentity =
        existingLease === undefined && identity !== null
          ? freezeWorkerAttemptIdentity(launchRequest, {
              requireCostCap: requireCostCapOf(params.run),
              allowedExecutors: this.#policyExecutors,
            })
          : null;
      const outcome = await this.#commitAdmittedOperationCheckout(
        params,
        launchRequest,
        admissionIdentity,
        this.#adapterRoutingDigest(port),
        checkoutIdentity,
        limits,
      );
      if (outcome.kind === "admitted") {
        return { kind: "ok", limits };
      }
      if (outcome.kind === "fatal") return { kind: "fatal", failure: outcome.failure };
      if (outcome.kind === "aborted") return { kind: "aborted" };
      const waitMs = Math.max(
        1,
        Math.min(
          this.#workerPollMs,
          Math.max(1, deadlineRemainingMs(params.history, this.#clock.now())),
        ),
      );
      try {
        await this.#sleep(waitMs, params.signal);
      } catch {
        if (params.signal !== undefined && params.signal.aborted) return { kind: "aborted" };
      }
    }
  }

  async #recheckWorkerAttempt(
    identity: WorkerAttemptIdentity,
    adapter: WorkerAttemptAdapter,
    params: V2OperationTaskParams,
  ): Promise<WorkerLaunchRecheck> {
    const { entry, run, history } = params;
    const suspend = (reason: string, code: string): WorkerLaunchRecheck => ({
      kind: "suspend",
      suspension: { reason: reason.replaceAll("\0", " ").slice(0, 500), code },
    });
    const fatal = (code: V2ErrorCode, message: string): WorkerLaunchRecheck => ({
      kind: "fatal",
      failure: { code, message: message.replaceAll("\0", " ").slice(0, 500) || code },
    });
    if (
      run.versions.sdk !== this.#engineVersions.sdk ||
      run.versions.compiler !== this.#engineVersions.compiler ||
      run.versions.runtime !== this.#engineVersions.runtime
    ) {
      return suspend(
        "version_incompatible: the frozen artifact versions do not match this runtime",
        "version_incompatible",
      );
    }
    let normalizedArgs: ReturnType<typeof normalizeAgentCommandArgs>;
    try {
      normalizedArgs = normalizeAgentCommandArgs(identity.args);
    } catch {
      return fatal("invalid_run_state", "worker attempt arguments are invalid");
    }
    const callWriteMode: unknown = normalizedArgs.write ?? "read-only";
    const snapshot = run.policy as PolicySnapshotValue;
    let frozenLimits: V2PolicyLimits;
    try {
      frozenLimits = validatePolicyLimits(snapshot.limits);
    } catch {
      return fatal("invalid_run_state", "the frozen policy snapshot is invalid");
    }
    if (snapshot.workers?.trust !== "trusted") {
      return suspend("policy_denied: frozen worker trust is not trusted", "policy_denied");
    }
    let frozenGrant: RoleGrantValue;
    try {
      frozenGrant = requireFrozenRoleGrant(snapshot, identity.role, { allowedExecutors: this.#policyExecutors });
    } catch {
      return fatal("policy_denied", "the workflow requested a role that was not frozen at admission");
    }
    if (frozenGrant.executor !== entry.executor || frozenGrant.target !== entry.target) {
      return fatal("invalid_run_state", "worker attempt does not match the frozen role grant");
    }
    let currentPolicy: V2PolicyValue;
    let project: { readonly projectRoot: string; readonly matchedRoot: string };
    try {
      currentPolicy = loadV2Policy(this.#home, { allowedExecutors: this.#policyExecutors });
      project = authorizeFrozenProject(currentPolicy, run.projectRoot);
    } catch (error) {
      if (error instanceof ArgosV2Error) return suspend(`${error.code}: ${error.message}`, error.code);
      return suspend("policy_invalid: the current operator policy is invalid", "policy_invalid");
    }
    let capturedCheckout: CheckoutIdentitySnapshot | undefined;
    try {
      capturedCheckout = requestCheckoutIdentity(identity);
    } catch {
      return fatal("invalid_run_state", "the worker attempt checkout identity is invalid");
    }
    let currentGrant: RoleGrantValue;
    try {
      currentGrant = requireRoleGrant(currentPolicy, identity.role, { allowedExecutors: this.#policyExecutors });
    } catch {
      return suspend(
        `policy_denied: role ${identity.role} is not granted by the current operator policy`,
        "policy_denied",
      );
    }
    if (
      currentGrant.executor !== frozenGrant.executor ||
      currentGrant.target !== frozenGrant.target ||
      currentGrant.executor !== entry.executor ||
      currentGrant.target !== entry.target
    ) {
      return suspend(
        `policy_denied: role ${identity.role} grant no longer matches the frozen grant`,
        "policy_denied",
      );
    }
    if (normalizedArgs.session === true) {
      const sessionCheck = checkSessionTemplate(snapshot, currentPolicy, frozenGrant.target);
      if (!sessionCheck.ok) {
        return sessionCheck.frozen
          ? fatal(sessionCheck.failure.code, sessionCheck.failure.message)
          : suspend(`${sessionCheck.failure.code}: ${sessionCheck.failure.message}`, sessionCheck.failure.code);
      }
    }
    const effectiveLimits = tightenLimits(frozenLimits, currentPolicy.limits);
    const callLimitsResolution = resolveAgentCallLimits(identity.args, frozenLimits, effectiveLimits);
    if (!callLimitsResolution.ok) {
      return fatal(callLimitsResolution.failure.code, callLimitsResolution.failure.message);
    }
    let callLimits = callLimitsResolution.limits;
    const priorAttempt = findWorkerAttempt(history, identity.launchId);
    if (priorAttempt?.attemptMs !== undefined) {
      callLimits = Object.freeze({ ...callLimits, attemptMs: priorAttempt.attemptMs });
    }
    const access = resolveWorkerAccess({
      callWriteMode,
      frozenWorkerWriteGrant: snapshot.workers?.write,
      currentWorkerWriteGrant: currentPolicy.workers.write,
      capabilities: adapter.capabilities,
      branchConcurrent: identity.branchPath !== "",
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: effectiveLimits.maxConcurrentWorkersPerRun,
    });
    if (!access.ok) {
      if (
        access.stage === "policy" &&
        (access.code === "invalid_command" ||
          (access.code === "policy_denied" && access.deniedBy === "frozen"))
      ) {
        return fatal(access.code, access.message);
      }
      if (access.stage === "policy") {
        return suspend(`${access.code}: ${access.message}`, access.code);
      }
      return fatal(access.code, access.message);
    }
    const workerWriteMode: WorkerWriteMode = access.workerWriteMode;
    if (workerWriteMode !== identity.workerWriteMode) {
      return suspend(
        "policy_denied: the frozen operation write mode is no longer authorized",
        "policy_denied",
      );
    }
    const callCwd = normalizedArgs.cwd;
    const targetResolution = this.#resolveCallTarget({
      cwd: callCwd,
      frozenProjectRoot: entry.projectRoot,
      frozenCheckout: entry.checkout,
      run,
      runProjectRoot: project.projectRoot,
      runProjectMatchedRoot: project.matchedRoot,
      snapshot,
      currentPolicy,
      requireFrozenEntry: callCwd !== undefined,
    });
    if (!targetResolution.ok) {
      return targetResolution.kind === "fatal"
        ? fatal(targetResolution.failure.code, targetResolution.failure.message)
        : suspend(targetResolution.suspension.reason, targetResolution.suspension.code);
    }
    const callTarget = targetResolution.target;
    if (identity.projectRoot !== callTarget.projectRoot) {
      return suspend(
        "project_not_allowed: the call project root changed before launch",
        "project_not_allowed",
      );
    }
    if (
      capturedCheckout !== undefined &&
      !sameCheckoutIdentity(capturedCheckout, callTarget.checkout)
    ) {
      return suspend(
        "project_not_allowed: the checkout identity changed before launch",
        "project_not_allowed",
      );
    }
    if (workerWriteMode !== "read-only") {
      if (callTarget.checkout.kind !== "git-worktree") {
        return suspend(
          "write_mode_unsupported: worker write modes other than read-only require a verified Git worktree",
          "write_mode_unsupported",
        );
      }
      if (await this.#homeWriterBarrier()) {
        return suspend(
          "write_mode_unsupported: checkout writer activation is barred while unresolved legacy checkout owners remain",
          "write_mode_unsupported",
        );
      }
    }
    if (adapter.isCompatible !== undefined) {
      let compatible = false;
      try {
        compatible = adapter.isCompatible({
          sdk: run.versions.sdk,
          compiler: run.versions.compiler,
          runtime: run.versions.runtime,
        });
      } catch {
        compatible = false;
      }
      if (!compatible) {
        return suspend(
          "adapter_incompatible: executor is incompatible with the frozen artifact",
          "version_incompatible",
        );
      }
    }
    const updated = {
      ...identity,
      projectRoot: callTarget.projectRoot,
      projectMatchedRoot: callTarget.projectMatchedRoot,
      checkout: copyCheckoutIdentity(callTarget.checkout),
      workerWriteMode,
      exclusiveCheckout: identity.exclusiveCheckout === true || access.exclusiveCheckout,
      limits: callLimits,
      requireCostCap: requireCostCapOf(run),
    } as WorkerAttemptIdentity;
    try {
      assertWorkerAdapterCapabilities(adapter, updated, {
        allowedExecutors: this.#policyExecutors,
      });
    } catch (error) {
      if (error instanceof ArgosV2Error) {
        return fatal(error.code, error.message);
      }
      return fatal("invalid_run_state", "worker adapter capability check failed");
    }
    void history;
    return { kind: "ok", request: updated };
  }

  #trackInflightLaunch(runId: string, launchId: string, launch: Promise<WorkerLaunchResult>): void {
    let map = this.#inflightLaunches.get(runId);
    if (map === undefined) {
      map = new Map<string, Promise<WorkerLaunchResult>>();
      this.#inflightLaunches.set(runId, map);
    }
    map.set(launchId, launch);
    const settle = (): void => {
      const current = this.#inflightLaunches.get(runId);
      if (current === undefined) return;
      current.delete(launchId);
      if (current.size === 0) this.#inflightLaunches.delete(runId);
      void (async () => {
        try {
          const status = await this.#checkRunStatus(runId);
          if (status !== "active") {
            await this.cleanupWorkerAttempts(runId, [launchId]);
          }
        } catch {
          // A late-reply cleanup failure stays visible through the history/unresolved record.
        }
      })();
    };
    launch.then(settle, settle);
  }

  /** Reconcile pending or terminal worker cleanup after durable settlement/cancellation/recovery. */
  async cleanupWorkerAttempts(runId: string, launchIds?: readonly string[]): Promise<void> {
    if (this.#closed) return;
    await reconcileWorkerCleanup({
      environment: this.#workerEnvironment(),
      runId,
      adapterFor: (executor) => this.#adapterForAttempt(executor),
      requestFor: (run, history, attempt) => workerAttemptRequestFromHistory(run, history, attempt),
      includeActive: false,
      ...(launchIds === undefined ? {} : { onlyLaunchIds: launchIds }),
      withLaunchFence: (id, fn) => this.#fence.run(id, fn),
      isLaunchInFlight: (launchId) => this.#inflightLaunches.get(runId)?.has(launchId) === true,
    });
    if (this.#writerBarrierActive) await this.#refreshWriterBarrier();
  }

  async #reconcileRecoveredAttempts(): Promise<void> {
    const ids = await this.listRunIds();
    for (const runId of ids) {
      try {
        const historyRaw = await this.#harness.snapshot(HistoryDocumentFamily, runId, this.#context);
        if (historyRaw === undefined || historyRaw.runId === "") continue;
        const history = validateHistoryDocument(historyRaw, runId);
        if (history.workerAttempts.length === 0) continue;
        const terminal = isTerminalStatus(history.status);
        const needsCleanup =
          terminal ||
          history.workerAttempts.some(
            (attempt) =>
              attempt.cleanup === "pending" ||
              attempt.phase === "failed" ||
              attempt.phase === "settled",
          );
        if (!needsCleanup) continue;
        await this.cleanupWorkerAttempts(runId);
      } catch {
        // Recovery of one run must not prevent other runs from resuming; next recovery retries.
      }
    }
  }

  async getUnresolvedWorkers(runId: string): Promise<readonly import("./documents.js").V2UnresolvedWorker[]> {
    this.#assertOpen();
    const historyRaw = await this.#harness.snapshot(HistoryDocumentFamily, runId, this.#context);
    if (historyRaw === undefined || historyRaw.runId === "") return [];
    return validateHistoryDocument(historyRaw, runId).unresolvedWorkers;
  }

  async getRunState(runId: string): Promise<import("../contracts.js").RunStateEnvelope | undefined> {
    this.#assertOpen();
    return await this.#harness.commit(async (tx: Tx) => {
      const runRaw = (await tx.doc(RunDocumentFamily, runId, emptyRunDocSeed())) as unknown as RunDocumentValue;
      if (runRaw.runId === "") return undefined;
      const run = JSON.parse(JSON.stringify(runRaw)) as RunDocumentValue;
      const historyRaw = (await tx.doc(
        HistoryDocumentFamily,
        runId,
        emptyHistoryDocSeed(""),
      )) as unknown as V2HistoryDocumentValue;
      if (historyRaw.runId === "") return runStateEnvelopeFor(run);
      const history = validateHistoryDocument(
        JSON.parse(JSON.stringify(historyRaw)) as unknown,
        runId,
      );
      return runStateEnvelopeFor(run, history);
    }, this.#context);
  }

  /** Consistent multi-document read for run status: run, history, state and all gates in one snapshot. */
  async inspectRun(runId: string): Promise<{
    readonly run: RunDocumentValue | undefined;
    readonly history: V2HistoryDocumentValue | undefined;
    readonly state: import("../contracts.js").RunStateEnvelope | undefined;
    readonly gates: GateDocumentValue[];
    readonly events: EventEnvelope[];
    readonly checkout: V2RunCheckoutDiagnostic;
  }> {
    this.#assertOpen();
    return await this.#harness.commit(async (tx: Tx) => {
      const runRaw = (await tx.doc(RunDocumentFamily, runId, emptyRunDocSeed())) as unknown as RunDocumentValue;
      const run =
        runRaw.runId === ""
          ? undefined
          : (JSON.parse(JSON.stringify(runRaw)) as RunDocumentValue);
      const historyRaw = (await tx.doc(
        HistoryDocumentFamily,
        runId,
        emptyHistoryDocSeed(""),
      )) as unknown as V2HistoryDocumentValue;
      const history =
        historyRaw.runId === ""
          ? undefined
          : validateHistoryDocument(JSON.parse(JSON.stringify(historyRaw)) as unknown, runId);
      const eventsRaw = (await tx.doc(
        EventsDocumentFamily,
        runId,
        emptyEventsDocSeed(""),
      )) as unknown as EventsDocumentValue;
      let events: EventEnvelope[];
      if (eventsRaw.runId === "") {
        events = [];
      } else {
        try {
          events = validateRetainedEvents({
            runId: eventsRaw.runId,
            events: eventsRaw.events,
          });
        } catch {
          throw new ArgosV2Error("internal_error", "the stored event document is invalid");
        }
      }
      const state = run === undefined ? undefined : runStateEnvelopeFor(run, history);
      const gates =
        history === undefined ? [] : await this.#gateDocumentsInTx(tx, runId, true);
      const capacity = (await tx.doc(CapacityDoc)) as unknown as CapacityDocumentValue;
      const runCheckoutKey =
        run?.checkout === undefined
          ? run?.projectRoot
          : requireCheckoutIdentity(run.checkout, "run checkout identity").key;
      const checkout = buildRunCheckoutDiagnostic(
        this.#home.identity,
        runId,
        history,
        capacity,
        runCheckoutKey,
      );
      return { run, history, state, gates, events, checkout };
    }, this.#context);
  }

  async getHistory(runId: string): Promise<V2HistoryDocumentValue | undefined> {
    this.#assertOpen();
    const value = await this.#harness.snapshot(HistoryDocumentFamily, runId, this.#context);
    if (value === undefined || value.runId === "") return undefined;
    const validated = validateHistoryDocument(value, runId);
    return copyHistoryDocument(validated);
  }

  async resume(runId: string): Promise<AdmittedRun> {
    return this.resumeRun(runId);
  }

  async resumeRun(runId: string): Promise<AdmittedRun> {
    this.#assertOpen();
    const runRaw = await this.#harness.snapshot(RunDocumentFamily, runId, this.#context);
    if (runRaw === undefined || runRaw.runId === "") {
      throw new ArgosV2Error("run_unknown", `unknown run ${runId}`);
    }
    const run = runRaw as RunDocumentValue;
    const historyRaw = await this.#harness.snapshot(HistoryDocumentFamily, runId, this.#context);
    if (historyRaw === undefined || historyRaw.runId === "") {
      throw new ArgosV2Error("invalid_run_state", "the run has no workflow history to resume");
    }
    const history = validateHistoryDocument(historyRaw, runId);
    if (isTerminalStatus(history.status)) {
      throw new ArgosV2Error("run_terminal", "the run is already terminal");
    }
    if (history.status !== "suspended") {
      throw new ArgosV2Error("invalid_request", "the run is not suspended");
    }
    const now = this.#clock.now();
    const frozenLimits = validatePolicyLimits((run.policy as PolicySnapshotValue).limits);
    if (deadlineElapsed(history, now)) {
      await this.#harness.commit(async (tx: Tx) => {
        const runDraft = (await tx.doc(RunDocumentFamily, runId, emptyRunDocSeed())) as unknown as RunDocumentValue;
        const historyDraft = (await tx.doc(
          HistoryDocumentFamily,
          runId,
          emptyHistoryDocSeed(runId),
        )) as unknown as V2HistoryDocumentValue;
        const eventsDraft = (await tx.doc(
          EventsDocumentFamily,
          runId,
          emptyEventsDocSeed(runId),
        )) as unknown as EventsDocumentValue;
        validateHistoryDocument(JSON.parse(JSON.stringify(historyDraft)) as unknown, runId);
        if (isTerminalStatus(historyDraft.status)) return;
        markRunFailed(
          historyDraft,
          runDraft,
          eventsDraft,
          { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
          now,
          frozenLimits,
        );
        await signalPendingWaitStop(tx, historyDraft);
        await releaseTerminalActiveWorkers(tx, historyDraft);
      }, this.#context);
      this.notifyWorkChanged();
      throw new ArgosV2Error("run_deadline_exceeded", "the run deadline elapsed");
    }
    const artifactRaw = await this.#harness.snapshot(
      ArtifactDocumentFamily,
      run.artifactDigest,
      this.#context,
    );
    if (artifactRaw === undefined) {
      throw new ArgosV2Error("invalid_artifact", "the frozen artifact document is missing");
    }
    let artifact: ArtifactEnvelope;
    try {
      artifact = hydrateArtifactDocument(
        artifactRaw as unknown as ArtifactDocumentValue,
        run.artifactDigest,
      );
    } catch {
      throw new ArgosV2Error("invalid_artifact", "the frozen artifact document is invalid");
    }
    if (artifactDigestOf(artifact) !== history.artifactDigest) {
      throw new ArgosV2Error("digest_mismatch", "the frozen artifact digest does not match the run history");
    }
    const frozenVersions = history.versions;
    if (
      frozenVersions.sdk !== this.#engineVersions.sdk ||
      frozenVersions.compiler !== this.#engineVersions.compiler ||
      frozenVersions.runtime !== this.#engineVersions.runtime ||
      artifact.versions.sdk !== this.#engineVersions.sdk ||
      artifact.versions.compiler !== this.#engineVersions.compiler ||
      artifact.versions.runtime !== this.#engineVersions.runtime
    ) {
      throw new ArgosV2Error(
        "version_incompatible",
        "the frozen artifact or engine version is incompatible with this runtime",
      );
    }
    const currentPolicy = loadV2Policy(this.#home, { allowedExecutors: this.#policyExecutors });
    authorizeFrozenProject(currentPolicy, run.projectRoot);
    const snapshot = run.policy as PolicySnapshotValue;
    const commandOnlyHistory =
      history.entries.some((entry) => entry.kind === "exec") &&
      !history.entries.some((entry) => entry.kind === "agent");
    for (const role of Object.keys(snapshot.roles).sort()) {
      const frozenGrant = requireFrozenRoleGrant(snapshot, role, { allowedExecutors: this.#policyExecutors });
      const currentGrant = requireRoleGrant(currentPolicy, role, { allowedExecutors: this.#policyExecutors });
      if (currentGrant.executor !== frozenGrant.executor || currentGrant.target !== frozenGrant.target) {
        throw new ArgosV2Error(
          "policy_denied",
          "a frozen role grant no longer matches the current operator policy",
        );
      }
      if (commandOnlyHistory) continue;
      const port = resolveWorkerAdapter(this.#adapters, frozenGrant.executor);
      if (port === undefined) {
        throw new ArgosV2Error(
          "version_incompatible",
          `adapter_missing: executor ${frozenGrant.executor} is not registered`,
        );
      }
      if (port.isCompatible !== undefined) {
        let compatible = false;
        try {
          compatible = port.isCompatible(artifact.versions);
        } catch {
          compatible = false;
        }
        if (!compatible) {
          throw new ArgosV2Error(
            "version_incompatible",
            `adapter_incompatible: executor ${frozenGrant.executor} is incompatible with the frozen artifact`,
          );
        }
      }
    }
    let expiredInsideCommit = false;
    await this.#harness.commit(async (tx: Tx) => {
      const runDraft = (await tx.doc(RunDocumentFamily, runId, emptyRunDocSeed())) as unknown as RunDocumentValue;
      const historyDraft = (await tx.doc(
        HistoryDocumentFamily,
        runId,
        emptyHistoryDocSeed(runId),
      )) as unknown as V2HistoryDocumentValue;
      const eventsDraft = (await tx.doc(
        EventsDocumentFamily,
        runId,
        emptyEventsDocSeed(runId),
      )) as unknown as EventsDocumentValue;
      validateHistoryDocument(JSON.parse(JSON.stringify(historyDraft)) as unknown, runId);
      if (isTerminalStatus(historyDraft.status)) {
        throw new ArgosV2Error("run_terminal", "the run is already terminal");
      }
      if (historyDraft.status !== "suspended") {
        throw new ArgosV2Error("invalid_request", "the run is not suspended");
      }
      const commitNow = this.#clock.now();
      if (deadlineElapsed(historyDraft, commitNow)) {
        const limits = validatePolicyLimits((runDraft.policy as PolicySnapshotValue).limits);
        markRunFailed(
          historyDraft,
          runDraft,
          eventsDraft,
          { code: "run_deadline_exceeded", message: "the run deadline elapsed" },
          commitNow,
          limits,
        );
        await signalPendingWaitStop(tx, historyDraft);
        await releaseTerminalActiveWorkers(tx, historyDraft);
        expiredInsideCommit = true;
        return;
      }
      const rootTaskId = Number(runDraft.rootTaskId);
      if (!Number.isInteger(rootTaskId)) {
        throw new ArgosV2Error("invalid_run_state", "the run has no numeric root task id");
      }
      const rootRecord = await tx.task(rootTaskId as TaskId);
      let resumedSignalSent = false;
      if (rootRecord?.state.status === "sleeping") {
        const signalResult = await tx.signal(
          rootTaskId as TaskId,
          V2_ROOT_RESUME_SIGNAL,
          runId,
          {},
        );
        if (signalResult !== "delivered" && signalResult !== "duplicate") {
          throw new ArgosV2Error("invalid_run_state", "the suspended root task cannot be resumed");
        }
        resumedSignalSent = true;
      }
      if (!resumedSignalSent) {
        const pendingEntries = historyDraft.entries.filter(
          (entry) => entry.status === "pending" && entry.childTaskId !== null,
        );
        for (const entry of pendingEntries) {
          const childNumeric = Number(entry.childTaskId);
          if (!Number.isInteger(childNumeric) || childNumeric <= 0) continue;
          const childTaskId = childNumeric as TaskId;
          const childRecord = await tx.task(childTaskId);
          if (childRecord?.state.status !== "sleeping") continue;
          for (const signalKey of childRecord.state.signals ?? []) {
            if (signalKey.signal !== V2_OPERATION_RESUME_SIGNAL.name) continue;
            const signalResult = await tx.signal(
              childTaskId,
              V2_OPERATION_RESUME_SIGNAL,
              signalKey.key,
              {},
            );
            if (signalResult !== "delivered" && signalResult !== "duplicate") {
              throw new ArgosV2Error(
                "invalid_run_state",
                "the suspended operation task cannot be resumed",
              );
            }
            resumedSignalSent = true;
          }
        }
      }
      if (!resumedSignalSent) {
        const signalResult = await tx.signal(
          rootTaskId as TaskId,
          V2_ROOT_RESUME_SIGNAL,
          runId,
          {},
        );
        if (signalResult !== "delivered" && signalResult !== "duplicate") {
          throw new ArgosV2Error("invalid_run_state", "the suspended root task cannot be resumed");
        }
      }
      const limits = validatePolicyLimits((runDraft.policy as PolicySnapshotValue).limits);
      markRunResumed(historyDraft, runDraft, eventsDraft, commitNow, limits);
    }, this.#context);
    if (expiredInsideCommit) {
      const rootId = Number(run.rootTaskId);
      if (Number.isInteger(rootId)) {
        void this.#harness.abortTask(rootId as TaskId, this.#context).catch(() => undefined);
      }
      this.notifyWorkChanged();
      throw new ArgosV2Error("run_deadline_exceeded", "the run deadline elapsed");
    }
    this.#harness.resume();
    this.notifyWorkChanged();
    return { runId, status: "running" };
  }

  async cancel(runId: string): Promise<AdmittedRun> {
    return this.cancelRun(runId);
  }

  async cancelRun(runId: string): Promise<AdmittedRun> {
    this.#assertOpen();
    const runRaw = await this.#harness.snapshot(RunDocumentFamily, runId, this.#context);
    if (runRaw === undefined || runRaw.runId === "") {
      throw new ArgosV2Error("run_unknown", `unknown run ${runId}`);
    }
    const historyRaw = await this.#harness.snapshot(HistoryDocumentFamily, runId, this.#context);
    if (historyRaw === undefined || historyRaw.runId === "") {
      throw new ArgosV2Error("invalid_run_state", "the run has no workflow history to cancel");
    }
    const history = validateHistoryDocument(historyRaw, runId);
    if (isTerminalStatus(history.status)) {
      throw new ArgosV2Error("run_terminal", "the run is already terminal");
    }
    const now = this.#clock.now();
    let rootTaskId: number | undefined;
    await this.#fence.run(runId, async () => {
      await this.#harness.commit(async (tx: Tx) => {
        const runDraft = (await tx.doc(RunDocumentFamily, runId, emptyRunDocSeed())) as unknown as RunDocumentValue;
        const historyDraft = (await tx.doc(
          HistoryDocumentFamily,
          runId,
          emptyHistoryDocSeed(runId),
        )) as unknown as V2HistoryDocumentValue;
        const eventsDraft = (await tx.doc(
          EventsDocumentFamily,
          runId,
          emptyEventsDocSeed(runId),
        )) as unknown as EventsDocumentValue;
        validateHistoryDocument(JSON.parse(JSON.stringify(historyDraft)) as unknown, runId);
        if (isTerminalStatus(historyDraft.status)) {
          throw new ArgosV2Error("run_terminal", "the run is already terminal");
        }
        const limits = validatePolicyLimits((runDraft.policy as PolicySnapshotValue).limits);
        markRunCancelled(historyDraft, runDraft, eventsDraft, now, limits, {
          checkoutRef: (checkoutKey, checkoutRootId) =>
            checkoutPublicRef(this.#home.identity, checkoutKey, checkoutRootId),
        });
        await signalPendingWaitStop(tx, historyDraft);
        await releaseTerminalActiveWorkers(tx, historyDraft, now);
        const numeric = Number(runDraft.rootTaskId);
        if (Number.isInteger(numeric)) rootTaskId = numeric;
      }, this.#context);
    });
    if (rootTaskId !== undefined) {
      void this.#harness.abortTask(rootTaskId as TaskId, this.#context).catch(() => undefined);
    }
    await reconcileCancelledRun({
      environment: this.#workerEnvironment(),
      runId,
      adapterFor: (executor) => this.#adapterForAttempt(executor),
      requestFor: (run, history, attempt) => workerAttemptRequestFromHistory(run, history, attempt),
      withLaunchFence: (id, fn) => this.#fence.run(id, fn),
      isLaunchInFlight: (launchId) => this.#inflightLaunches.get(runId)?.has(launchId) === true,
    });
    if (this.#writerBarrierActive) await this.#refreshWriterBarrier();
    this.notifyWorkChanged();
    return { runId, status: "cancelled" };
  }

  /** Current host clock instant used by RPC projections and tests. */
  now(): number {
    return this.#clock.now();
  }

  async getRun(runId: string): Promise<RunDocumentValue | undefined> {
    this.#assertOpen();
    const value = await this.#harness.snapshot(RunDocumentFamily, runId, this.#context);
    if (value === undefined) return undefined;
    return JSON.parse(JSON.stringify(value)) as RunDocumentValue;
  }

  async getEvents(runId: string): Promise<EventEnvelope[]> {
    this.#assertOpen();
    const value: Readonly<EventsDocumentValue> | undefined = await this.#harness.snapshot(
      EventsDocumentFamily,
      runId,
      this.#context,
    );
    if (value === undefined) return [];
    if (value.runId !== runId) {
      throw new ArgosV2Error("internal_error", "the stored event document has the wrong run id");
    }
    try {
      return validateRetainedEvents({
        runId: value.runId,
        events: value.events,
      });
    } catch {
      throw new ArgosV2Error("internal_error", "the stored event document is invalid");
    }
  }

  async getArtifact(artifactDigest: string): Promise<ArtifactEnvelope | undefined> {
    this.#assertOpen();
    const value = await this.#harness.snapshot(
      ArtifactDocumentFamily,
      artifactDigest,
      this.#context,
    );
    if (value === undefined) return undefined;
    return hydrateArtifactDocument(value as ArtifactDocumentValue, artifactDigest);
  }

  async getReceipt(requestId: string): Promise<ReceiptDocumentValue | undefined> {
    this.#assertOpen();
    const receipt = await readReceiptSnapshot(
      this.#harness,
      this.#context,
      this.#home.identity,
      requestId,
    );
    if (receipt === undefined) return undefined;
    await this.#trustedReceiptRun(receipt);
    return receipt;
  }

  /** Read one gate document; absent returns undefined. */
  async getGate(runId: string, gateId: string): Promise<GateDocumentValue | undefined> {
    this.#assertOpen();
    return await this.#harness.commit(async (tx: Tx) => {
      const raw = (await tx.doc(
        GateDocumentFamily,
        gateDocumentKey(runId, gateId),
        emptyGateDocSeed(),
      )) as unknown as GateDocumentValue;
      if (raw.runId === "") return undefined;
      const doc = validateGateDocument(
        JSON.parse(JSON.stringify(raw)) as unknown,
        { runId, gateId },
      );
      const historyRaw = (await tx.doc(
        HistoryDocumentFamily,
        runId,
        emptyHistoryDocSeed(""),
      )) as unknown as V2HistoryDocumentValue;
      if (historyRaw.runId === "") {
        throw new ArgosV2Error("invalid_run_state", "stored gate document has no workflow history");
      }
      const history = validateHistoryDocument(
        JSON.parse(JSON.stringify(historyRaw)) as unknown,
        runId,
      );
      const entry = history.entries.find((candidate) => candidate.key === doc.operationKey);
      if (entry === undefined) {
        throw new ArgosV2Error("invalid_run_state", "stored gate document has no history entry");
      }
      validateGateHistoryConsistency(doc, entry);
      return doc;
    }, this.#context);
  }

  /** Read one gate decision idempotency receipt by request id. */
  async getGateReceipt(requestId: string): Promise<GateReceiptDocumentValue | undefined> {
    this.#assertOpen();
    return await this.#harness.commit(async (tx: Tx) => {
      return await this.#loadGateReceiptTrustedInTx(tx, requestId);
    }, this.#context);
  }

  async #gateDocumentsForRun(
    runId: string,
    includeDecided: boolean,
  ): Promise<GateDocumentValue[]> {
    return await this.#harness.commit(async (tx: Tx) => {
      return await this.#gateDocumentsInTx(tx, runId, includeDecided);
    }, this.#context);
  }

  /** Outstanding pending gates, optionally scoped to one run; oldest first. */
  async listGates(runId?: string): Promise<GateDocumentValue[]> {
    this.#assertOpen();
    if (runId !== undefined) return await this.#gateDocumentsForRun(runId, false);
    return await this.#harness.commit(async (tx: Tx) => {
      const indexRaw = (await tx.doc(RunsIndexDoc)) as unknown as { readonly ids?: unknown };
      const ids = Array.isArray(indexRaw.ids)
        ? indexRaw.ids.filter((id): id is string => typeof id === "string")
        : [];
      const gates: GateDocumentValue[] = [];
      for (const id of ids) {
        gates.push(...(await this.#gateDocumentsInTx(tx, id, false)));
      }
      gates.sort((left, right) =>
        left.createdAt !== right.createdAt
          ? left.createdAt - right.createdAt
          : left.runId.localeCompare(right.runId) || left.gateId.localeCompare(right.gateId),
      );
      return gates;
    }, this.#context);
  }

  /** Every gate of one run (pending and decided), oldest first; used by run status projection. */
  async listRunGates(runId: string): Promise<GateDocumentValue[]> {
    this.#assertOpen();
    return await this.#gateDocumentsForRun(runId, true);
  }

  /**
   * Decide one voluntary gate: authenticate first, accept the first valid decision together with
   * its idempotency receipt, gate document, durable history outcome and `gate_decided` event in one
   * commit, and deliver the decision signal to the waiting child task. An identical receipt replay
   * returns the prior response; a different decision after a winner is `gate_already_decided`.
   * A voluntary gate never grants policy authority or changes the frozen grants.
   */
  async decideGate(
    runId: string,
    gateId: string,
    decision: string,
    options: GateDecisionRequestOptions = {},
  ): Promise<GateDecisionRecord> {
    this.#assertOpen();
    const authRequest = {
      requestId: options.clientRequestId ?? `${runId}.${gateId}`,
      source: "",
      cwd: "",
      runId,
      gateId,
      decision,
    } as unknown as AdmitWorkflowRequest;
    try {
      await this.#authenticate(authRequest);
    } catch {
      throw new ArgosV2Error("unauthorized", "the gate decision is not authorized", { runId });
    }
    const requireText = (value: unknown, label: string, max: number): string => {
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > max ||
        value.includes("\0")
      ) {
        throw new ArgosV2Error("invalid_request", `${label} must be 1..${String(max)} NUL-free characters`);
      }
      return value;
    };
    const checkedRunId = requireText(runId, "runId", 128);
    const checkedGateId = requireText(gateId, "gateId", GATE_ID_LIMIT);
    const checkedDecision = requireText(decision, "decision", GATE_CHOICE_LIMIT);
    if (options.comment !== undefined) requireText(options.comment, "comment", GATE_COMMENT_LIMIT);
    if (options.decidedBy !== undefined) requireText(options.decidedBy, "decidedBy", 128);
    if (options.decidedVia !== undefined) requireText(options.decidedVia, "decidedVia", 128);
    if (options.clientRequestId !== undefined) {
      requireText(options.clientRequestId, "clientRequestId", 128);
    }
    const homeIdentity = this.#home.identity;
    const digest =
      options.clientRequestId === undefined
        ? undefined
        : gateDecisionDigest({
            homeIdentity,
            runId: checkedRunId,
            gateId: checkedGateId,
            decision: checkedDecision,
            ...(options.comment === undefined ? {} : { comment: options.comment }),
            ...(options.decidedBy === undefined ? {} : { decidedBy: options.decidedBy }),
            ...(options.decidedVia === undefined ? {} : { decidedVia: options.decidedVia }),
          });
    const responseFromReceipt = (receipt: GateReceiptDocumentValue): GateDecisionRecord => ({
      runId: receipt.runId,
      gateId: receipt.gateId,
      decision: receipt.decision,
      decidedAt: receipt.decidedAt,
      ...(receipt.comment === null ? {} : { comment: receipt.comment }),
      ...(receipt.decidedBy === null ? {} : { decidedBy: receipt.decidedBy }),
      ...(receipt.decidedVia === null ? {} : { decidedVia: receipt.decidedVia }),
    });
    const conflictForReceipt = (receipt: GateReceiptDocumentValue): ArgosV2Error => {
      if (receipt.runId === checkedRunId && receipt.gateId === checkedGateId) {
        return new ArgosV2Error(
          "gate_already_decided",
          `gate ${checkedGateId} was already decided "${receipt.decision}"`,
          { runId: checkedRunId },
        );
      }
      return new ArgosV2Error(
        "request_conflict",
        "the request id was already used for a different gate decision",
        { runId: checkedRunId },
      );
    };
    if (options.clientRequestId !== undefined) {
      const validated = await this.#harness.commit(async (tx: Tx) => {
        return await this.#loadGateReceiptTrustedInTx(tx, options.clientRequestId as string);
      }, this.#context);
      if (validated !== undefined) {
        if (
          validated.requestDigest === digest &&
          validated.runId === checkedRunId &&
          validated.gateId === checkedGateId
        ) {
          return responseFromReceipt(validated);
        }
        throw conflictForReceipt(validated);
      }
    }

    let result: GateDecisionRecord | undefined;
    await this.#harness.commit(async (tx: Tx) => {
      await this.#authenticate(authRequest);
      if (options.clientRequestId !== undefined) {
        const existingReceipt = await this.#loadGateReceiptTrustedInTx(
          tx,
          options.clientRequestId,
        );
        if (existingReceipt !== undefined) {
          if (
            existingReceipt.requestDigest === digest &&
            existingReceipt.runId === checkedRunId &&
            existingReceipt.gateId === checkedGateId
          ) {
            result = responseFromReceipt(existingReceipt);
            return;
          }
          throw conflictForReceipt(existingReceipt);
        }
      }
      const runDraft = (await tx.doc(
        RunDocumentFamily,
        checkedRunId,
        emptyRunDocSeed(),
      )) as unknown as RunDocumentValue;
      if (runDraft.runId === "") {
        throw new ArgosV2Error("run_unknown", "no run has that id", { runId: checkedRunId });
      }
      const historyDraft = (await tx.doc(
        HistoryDocumentFamily,
        checkedRunId,
        emptyHistoryDocSeed(checkedRunId),
      )) as unknown as V2HistoryDocumentValue;
      const eventsDraft = (await tx.doc(
        EventsDocumentFamily,
        checkedRunId,
        emptyEventsDocSeed(checkedRunId),
      )) as unknown as EventsDocumentValue;
      validateHistoryDocument(JSON.parse(JSON.stringify(historyDraft)) as unknown, checkedRunId);
      const gateDraft = (await tx.doc(
        GateDocumentFamily,
        gateDocumentKey(checkedRunId, checkedGateId),
        emptyGateDocSeed(),
      )) as unknown as GateDocumentValue;
      if (gateDraft.runId === "" || gateDraft.gateId === "") {
        if (
          isTerminalStatus(historyDraft.status) ||
          historyDraft.fence.cancelled ||
          historyDraft.fence.fatal !== undefined
        ) {
          throw new ArgosV2Error("run_terminal", "the run is already terminal", {
            runId: checkedRunId,
          });
        }
        throw new ArgosV2Error(
          "gate_unknown",
          `unknown gate ${checkedGateId} for run ${checkedRunId}`,
          { runId: checkedRunId },
        );
      }
      const gateDoc = validateGateDocument(JSON.parse(JSON.stringify(gateDraft)) as unknown, {
        runId: checkedRunId,
        gateId: checkedGateId,
      });
      const entry = historyDraft.entries.find(
        (candidate) => candidate.key === gateDoc.operationKey,
      );
      if (entry === undefined) {
        throw new ArgosV2Error(
          "invalid_run_state",
          "stored gate history entry is missing or inconsistent",
          { runId: checkedRunId },
        );
      }
      validateGateHistoryConsistency(gateDoc, entry);
      if (gateDoc.status === "decided") {
        throw new ArgosV2Error(
          "gate_already_decided",
          `gate ${checkedGateId} was already decided "${gateDoc.decision ?? "unknown"}"`,
          { runId: checkedRunId },
        );
      }
      if (
        isTerminalStatus(historyDraft.status) ||
        historyDraft.fence.cancelled ||
        historyDraft.fence.fatal !== undefined
      ) {
        throw new ArgosV2Error("run_terminal", "the run is already terminal", {
          runId: checkedRunId,
        });
      }
      if (!gateDoc.choices.includes(checkedDecision)) {
        throw new ArgosV2Error(
          "gate_unknown",
          `decision is not one of the allowed choices for gate ${checkedGateId}`,
          { runId: checkedRunId },
        );
      }
      if (entry.kind !== "gate" || entry.gateId !== checkedGateId || entry.childTaskId === null) {
        throw new ArgosV2Error(
          "invalid_run_state",
          "stored gate history entry is missing or inconsistent",
          { runId: checkedRunId },
        );
      }
      const childNumeric = Number(entry.childTaskId);
      if (!Number.isInteger(childNumeric) || childNumeric <= 0) {
        throw new ArgosV2Error(
          "invalid_run_state",
          "stored gate child task id is invalid",
          { runId: checkedRunId },
        );
      }
      const snapshot = runDraft.policy as PolicySnapshotValue;
      let limits: V2PolicyLimits;
      try {
        limits = validatePolicyLimits(snapshot.limits);
      } catch {
        throw new ArgosV2Error("invalid_run_state", "the stored policy snapshot limits are invalid");
      }
      const commitNow = this.#clock.now();
      if (deadlineElapsed(historyDraft, commitNow)) {
        throw new ArgosV2Error("run_deadline_exceeded", "the run deadline elapsed", {
          runId: checkedRunId,
        });
      }
      const decisionResult = gateDecisionResultValue(
        entry.args,
        checkedDecision,
        options.comment ?? null,
      );
      // Project the canonical history bytes that this decision and its event cursor will store
      // before mutating durable documents, signalling the child or writing an idempotency receipt.
      const projectedHistory = JSON.parse(JSON.stringify(historyDraft)) as V2HistoryDocumentValue;
      const projectedEntry = projectedHistory.entries.find(
        (candidate) => candidate.key === entry.key,
      );
      if (projectedEntry === undefined) {
        throw new ArgosV2Error(
          "invalid_run_state",
          "stored gate history entry is missing or inconsistent",
          { runId: checkedRunId },
        );
      }
      projectedEntry.status = "settled";
      projectedEntry.result = decisionResult;
      projectedEntry.failure = null;
      projectedEntry.reservationReleased = true;
      projectedHistory.cursor = historyDraft.cursor + 1;
      projectedHistory.updatedAt = commitNow;
      reconcileDeadlinePause(projectedHistory, undefined, commitNow);
      if (projectedHistory.status !== "suspended") {
        projectedHistory.status = deriveActiveRunStatus(projectedHistory);
      }
      let projectedBytes: number;
      try {
        projectedBytes = historyDocumentBytes(projectedHistory);
      } catch {
        throw new ArgosV2Error(
          "invalid_run_state",
          "projected gate history is not finite JSON",
          { runId: checkedRunId },
        );
      }
      const replayFailure = checkReplayCapacity(projectedBytes, limits, false);
      if (replayFailure !== null) {
        throw new ArgosV2Error(replayFailure.code, replayFailure.message, {
          runId: checkedRunId,
        });
      }
      const signalResult = await tx.signal(
        childNumeric as TaskId,
        V2_GATE_DECISION_SIGNAL,
        checkedGateId,
        { decision: checkedDecision },
      );
      if (signalResult === "invalid" || signalResult === "not_found") {
        throw new ArgosV2Error(
          "invalid_run_state",
          "the gate child task could not accept its decision",
          { runId: checkedRunId },
        );
      }
      gateDraft.status = "decided";
      gateDraft.decision = checkedDecision;
      gateDraft.comment = options.comment ?? null;
      gateDraft.clientRequestId = options.clientRequestId ?? null;
      gateDraft.decidedAt = commitNow;
      gateDraft.decidedBy = options.decidedBy ?? null;
      gateDraft.decidedVia = options.decidedVia ?? null;
      entry.status = "settled";
      entry.result = decisionResult;
      entry.failure = null;
      entry.reservationReleased = true;
      appendRunEvent(
        historyDraft,
        eventsDraft,
        {
          kind: "gate_decided",
          gateId: checkedGateId,
          operationKey: entry.key,
          decision: checkedDecision,
        },
        commitNow,
        limits,
      );
      historyDraft.updatedAt = commitNow;
      reconcileDeadlinePause(historyDraft, runDraft, commitNow);
      if (historyDraft.status !== "suspended") {
        historyDraft.status = deriveActiveRunStatus(historyDraft);
      }
      projectHistoryOntoRun(historyDraft, runDraft);
      runDraft.updatedAt = commitNow;
      runDraft.cursor = historyDraft.cursor;
      if (options.clientRequestId !== undefined) {
        const receiptDraft = (await tx.doc(
          GateReceiptDocumentFamily,
          gateReceiptKey(homeIdentity, options.clientRequestId),
          emptyGateReceiptDocSeed(),
        )) as unknown as GateReceiptDocumentValue;
        receiptDraft.requestId = options.clientRequestId;
        receiptDraft.homeIdentity = homeIdentity;
        receiptDraft.requestDigest = digest as string;
        receiptDraft.runId = checkedRunId;
        receiptDraft.gateId = checkedGateId;
        receiptDraft.operationKey = entry.key;
        receiptDraft.decision = checkedDecision;
        receiptDraft.comment = options.comment ?? null;
        receiptDraft.decidedBy = options.decidedBy ?? null;
        receiptDraft.decidedVia = options.decidedVia ?? null;
        receiptDraft.decidedAt = commitNow;
        receiptDraft.createdAt = commitNow;
      }
      result = {
        runId: checkedRunId,
        gateId: checkedGateId,
        decision: checkedDecision,
        decidedAt: commitNow,
        ...(options.comment === undefined ? {} : { comment: options.comment }),
        ...(options.decidedBy === undefined ? {} : { decidedBy: options.decidedBy }),
        ...(options.decidedVia === undefined ? {} : { decidedVia: options.decidedVia }),
      };
    }, this.#context);
    this.#harness.resume();
    this.notifyWorkChanged();
    if (result === undefined) {
      throw new ArgosV2Error("internal_error", "the gate decision did not commit");
    }
    return result;
  }

  /**
   * Explicit operator acknowledgement of the current held checkout owner after inspecting the
   * actual checkout. Re-resolves the canonical identity, compares the full held owner and its
   * verified termination proof inside one commit, refuses any mismatch/stale/live/uncertain state
   * without mutation, releases only the matching hold and wakes successors. Failure is preserved
   * and an acknowledgement is never a retry.
   */
  async acknowledgeCheckout(
    runId: string,
    attemptId: string,
    generation: number,
    checkoutRef: string,
  ): Promise<CheckoutAcknowledgementRecord> {
    this.#assertOpen();
    const requireText = (value: unknown, label: string, max: number): string => {
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > max ||
        value.includes("\0")
      ) {
        throw new ArgosV2Error(
          "invalid_request",
          `${label} must be 1..${String(max)} NUL-free characters`,
        );
      }
      return value;
    };
    const checkedRunId = requireText(runId, "runId", 128);
    const checkedAttemptId = requireText(attemptId, "attempt", 2_048);
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new ArgosV2Error("invalid_request", "generation must be a positive safe integer");
    }
    if (typeof checkoutRef !== "string" || !/^[0-9a-f]{64}$/u.test(checkoutRef)) {
      throw new ArgosV2Error("invalid_request", "checkout must be a bounded opaque checkout reference");
    }
    const authRequest = {
      requestId: `checkout-acknowledge:${checkedRunId}:${checkedAttemptId}`,
      source: "",
      cwd: "",
      runId: checkedRunId,
      attempt: checkedAttemptId,
      generation,
      checkout: checkoutRef,
    } as unknown as AdmitWorkflowRequest;
    try {
      await this.#authenticate(authRequest);
    } catch {
      throw new ArgosV2Error("unauthorized", "the checkout acknowledgement is not authorized", {
        runId: checkedRunId,
      });
    }

    let record: CheckoutAcknowledgementRecord | undefined;
    await this.#fence.run(checkedRunId, async () => {
      const runSnapshot = await this.#harness.snapshot(
        RunDocumentFamily,
        checkedRunId,
        this.#context,
      );
      if (runSnapshot === undefined || runSnapshot.runId === "") {
        throw new ArgosV2Error("run_unknown", "no run has that id", { runId: checkedRunId });
      }
      const historySnapshot = await this.#harness.snapshot(
        HistoryDocumentFamily,
        checkedRunId,
        this.#context,
      );
      if (historySnapshot === undefined || historySnapshot.runId === "") {
        throw new ArgosV2Error(
          "invalid_run_state",
          "the run has no workflow history to acknowledge",
          { runId: checkedRunId },
        );
      }
      const validatedSnapshot = validateHistoryDocument(
        JSON.parse(JSON.stringify(historySnapshot)) as unknown,
        checkedRunId,
      );
      const attemptSnapshot = findWorkerAttempt(validatedSnapshot, checkedAttemptId);
      const resolvedProjectRoot = attemptSnapshot?.projectRoot;
      const resolved =
        resolvedProjectRoot === undefined
          ? undefined
          : this.#checkoutForProject(resolvedProjectRoot);
      await this.#harness.commit(async (tx: Tx) => {
        const runDraft = (await tx.doc(
          RunDocumentFamily,
          checkedRunId,
          emptyRunDocSeed(),
        )) as unknown as RunDocumentValue;
        if (runDraft.runId === "") {
          throw new ArgosV2Error("run_unknown", "no run has that id", { runId: checkedRunId });
        }
        const historyDraft = (await tx.doc(
          HistoryDocumentFamily,
          checkedRunId,
          emptyHistoryDocSeed(checkedRunId),
        )) as unknown as V2HistoryDocumentValue;
        validateHistoryDocument(JSON.parse(JSON.stringify(historyDraft)) as unknown, checkedRunId);
        const conflict = (message: string): never => {
          throw new ArgosV2Error("request_conflict", message, { runId: checkedRunId });
        };
        const attempt = findWorkerAttempt(historyDraft, checkedAttemptId);
        if (attempt === undefined) {
          conflict("no matching held checkout owner exists for that run and attempt");
        }
        const heldAttempt = attempt as import("./documents.js").V2WorkerAttemptState;
        if (resolved === undefined || !resolved.ok) {
          conflict("the current checkout identity could not be verified");
        }
        const resolvedIdentity = copyCheckoutIdentity(
          (resolved as { readonly ok: true; readonly identity: CheckoutIdentitySnapshot }).identity,
        );
        if (runDraft.checkout === undefined) {
          conflict("the run has no verified checkout identity to acknowledge");
        }
        const runCheckout = requireCheckoutIdentity(runDraft.checkout, "run checkout identity");
        if (!checkoutMatchesProjectRoot(runCheckout, runDraft.projectRoot)) {
          conflict("the run checkout identity is inconsistent");
        }
        if (heldAttempt.projectRoot !== resolvedProjectRoot) {
          conflict("the held checkout project no longer matches");
        }
        if (heldAttempt.checkout === undefined) {
          conflict("the held attempt has no verified checkout identity to acknowledge");
        }
        const attemptCheckout = requireCheckoutIdentity(
          heldAttempt.checkout,
          "worker attempt checkout identity",
        );
        const key = resolvedIdentity.key;
        if (
          !sameCheckoutIdentity(attemptCheckout, resolvedIdentity) ||
          attemptCheckout.key !== key ||
          checkoutPublicRef(this.#home.identity, key, resolvedIdentity.rootId) !== checkoutRef
        ) {
          conflict("the supplied checkout reference does not match the current held owner");
        }
        const capacity = (await tx.doc(CapacityDoc)) as unknown as CapacityDocumentValue;
        const lease = capacity.checkoutLeases[checkedAttemptId];
        if (
          heldAttempt.inspectionHold !== true ||
          heldAttempt.checkoutHeld !== true ||
          heldAttempt.generation !== generation ||
          lease === undefined ||
          lease.generation !== generation ||
          !checkoutLeaseMatchesAttempt(lease, heldAttempt) ||
          lease.runId !== checkedRunId ||
          lease.branchPath !== heldAttempt.branchPath ||
          lease.ordinal !== heldAttempt.ordinal ||
          lease.checkoutKey !== key ||
          lease.checkoutRootId !== resolvedIdentity.rootId ||
          lease.mode !== heldAttempt.workerWriteMode ||
          lease.exclusive !== heldAttempt.exclusiveCheckout ||
          capacity.checkoutOwners[checkedAttemptId] !== key ||
          (heldAttempt.exclusiveCheckout &&
            capacity.exclusiveCheckouts[key] !== checkedAttemptId)
        ) {
          conflict("the checkout owner or generation is stale or no longer held");
        }
        if (
          (heldAttempt.durableOutcome !== undefined && heldAttempt.durableOutcome !== null) ||
          heldAttempt.cleanup !== "done" ||
          !attemptStopVerified(heldAttempt) ||
          historyDraft.unresolvedWorkers.some((entry) => entry.launchId === checkedAttemptId)
        ) {
          conflict("worker termination or cleanup is not yet verified for this held checkout");
        }
        const now = this.#clock.now();
        const limits = validatePolicyLimits((runDraft.policy as PolicySnapshotValue).limits);
        const wasTerminal = isTerminalStatus(historyDraft.status);
        const mode: WorkerWriteMode = isAgentWriteMode(heldAttempt.workerWriteMode)
          ? heldAttempt.workerWriteMode
          : "read-only";
        await releaseAttemptCheckout(tx, heldAttempt, now);
        const acknowledged = markCheckoutHoldAcknowledged(
          historyDraft,
          checkedAttemptId,
          generation,
          checkoutRef,
          now,
        );
        if (acknowledged === undefined || acknowledged.checkoutHeld) {
          throw new ArgosV2Error(
            "internal_error",
            "the checkout acknowledgement did not release its matching hold",
            { runId: checkedRunId },
          );
        }
        if (!wasTerminal) {
          const eventsDraft = (await tx.doc(
            EventsDocumentFamily,
            checkedRunId,
            emptyEventsDocSeed(checkedRunId),
          )) as unknown as EventsDocumentValue;
          appendRunEvent(
            historyDraft,
            eventsDraft,
            {
              kind: "checkout_acknowledged",
              operationKey: heldAttempt.operationKey,
              attemptId: heldAttempt.launchId,
              mode,
              generation,
              checkout: checkoutRef,
            },
            now,
            limits,
          );
          projectHistoryOntoRun(historyDraft, runDraft);
          historyDraft.updatedAt = Math.max(historyDraft.updatedAt, now);
          runDraft.updatedAt = Math.max(runDraft.updatedAt, now);
          runDraft.cursor = historyDraft.cursor;
        } else {
          // Legacy terminal runs may predate immutable terminal accounting; preserve the
          // terminal instant before late bookkeeping advances updatedAt.
          if (historyDraft.terminalAt === undefined) {
            historyDraft.terminalAt = historyDraft.updatedAt;
          }
          runDraft.terminalAt = historyDraft.terminalAt;
          historyDraft.updatedAt = Math.max(historyDraft.updatedAt, now);
          runDraft.updatedAt = Math.max(runDraft.updatedAt, now);
          runDraft.cursor = historyDraft.cursor;
        }
        record = {
          runId: checkedRunId,
          attempt: checkedAttemptId,
          generation,
          checkout: checkoutRef,
          acknowledgedAt: now,
          mode,
        };
      }, this.#context);
    });
    if (record === undefined) {
      throw new ArgosV2Error("internal_error", "the checkout acknowledgement did not commit", {
        runId: checkedRunId,
      });
    }
    if (this.#writerBarrierActive) await this.#refreshWriterBarrier();
    this.#harness.resume();
    this.notifyWorkChanged();
    return record;
  }

  async listRunIds(): Promise<string[]> {
    this.#assertOpen();
    const index = await this.#harness.snapshot(RunsIndexDoc, this.#context);
    if (index === undefined) return [];
    return index.ids.filter((id): id is string => typeof id === "string");
  }

  async getTaskRecord(
    taskId: string,
  ): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined> {
    this.#assertOpen();
    const numeric = Number(taskId);
    if (!Number.isInteger(numeric)) return undefined;
    return this.#harness.getTask<JsonValue>(numeric as TaskId<JsonValue>, this.#context);
  }

  /** Test-facing durable counts over pi-durable's own task and document tables. */
  async inspectCounts(): Promise<AdmissionCounts> {
    this.#assertOpen();
    const context = this.#context;
    const tasks: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
    let taskCursor: Cursor | undefined;
    for (;;) {
      const page = await this.#storage.scanTasks({}, 256, taskCursor, context);
      tasks.push(...page.items);
      if (page.next === undefined) break;
      taskCursor = page.next;
    }
    const documents: DocumentRecord[] = [];
    let docCursor: Cursor | undefined;
    for (;;) {
      const page = await this.#storage.scanDocuments(
        { scope: { kind: "session" }, at: "current" },
        256,
        docCursor,
        context,
      );
      documents.push(...page.items);
      if (page.next === undefined) break;
      docCursor = page.next;
    }
    const aliveDocs = documents.filter((record) => record.retiredAt === undefined);
    const docsByKind = new Map<string, number>();
    for (const record of aliveDocs) {
      docsByKind.set(record.kind, (docsByKind.get(record.kind) ?? 0) + 1);
    }
    const taskByKind = new Map<string, { total: number; live: number }>();
    let liveTasks = 0;
    for (const record of tasks) {
      const live = record.state.status !== "terminal";
      if (live) liveTasks += 1;
      const current = taskByKind.get(record.kind) ?? { total: 0, live: 0 };
      current.total += 1;
      if (live) current.live += 1;
      taskByKind.set(record.kind, current);
    }
    const byKind = [...taskByKind.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([kind, counts]) => ({ kind, total: counts.total, live: counts.live }));
    const index = await this.#harness.snapshot(RunsIndexDoc, context);
    const indexRunIds =
      index === undefined ? [] : index.ids.filter((id): id is string => typeof id === "string");
    return {
      tasks: {
        total: tasks.length,
        live: liveTasks,
        root: tasks.filter((record) => record.kind === V2_ROOT_TASK_NAME).length,
        byKind,
      },
      documents: {
        runs: docsByKind.get("argos.v2.run") ?? 0,
        artifacts: docsByKind.get("argos.v2.artifact") ?? 0,
        receipts: docsByKind.get("argos.v2.receipt") ?? 0,
        events: docsByKind.get("argos.v2.events") ?? 0,
        indexes: docsByKind.get("argos.v2.runs") ?? 0,
      },
      indexRunIds,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#harness.close(this.#context);
  }
}
