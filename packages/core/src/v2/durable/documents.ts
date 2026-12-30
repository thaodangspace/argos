/**
 * Durable v2 document families and the pre-handler root task definition.
 *
 * All v2 durable state lives in one pi-durable SQLite session inside its private v2 home. The
 * run, its frozen artifact provenance, initial event history, run index and request receipt are
 * written in a single `Harness.commit()`; artifacts are transactional documents keyed by their
 * content digest, never separate files. The root task definition deliberately has no workflow
 * handler yet: it can only park on an internal signal barrier, so Phase 7 never reports a dummy
 * success and never launches an executor.
 */

import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineDocFamily, defineTask, type SignalKey } from "@earendil-works/pi-durable";

import type { Failure, OperationKind, RunStatus } from "../contracts.js";
import type { PolicySnapshotValue, WorkerWriteMode } from "../policy.js";
import type { CheckoutIdentitySnapshot } from "../platform/checkout.js";
import type { WorkerHandle } from "../adapters/port.js";

export const V2_RUN_DOC_KIND = "argos.v2.run";
export const V2_ARTIFACT_DOC_KIND = "argos.v2.artifact";
export const V2_RECEIPT_DOC_KIND = "argos.v2.receipt";
export const V2_EVENTS_DOC_KIND = "argos.v2.events";
export const V2_RUNS_INDEX_DOC_KIND = "argos.v2.runs";
export const V2_HISTORY_DOC_KIND = "argos.v2.history";
export const V2_CAPACITY_DOC_KIND = "argos.v2.capacity";
export const V2_GATE_DOC_KIND = "argos.v2.gate";
export const V2_GATE_RECEIPT_DOC_KIND = "argos.v2.gate_receipt";

export const V2_ROOT_TASK_NAME = "argos.v2.root";
export const V2_EXTENSION_NAME = "argos.v2";
export const V2_ROOT_HOLD_SIGNAL = "argos.v2.root.hold";

// ------------------------------------------------------------------ run document

export type RunDocumentValue = {
  runId: string;
  rootTaskId: string;
  status: string;
  cursor: number;
  createdAt: number;
  updatedAt: number;
  artifactDigest: string;
  requestId: string;
  requestDigest: string;
  homeIdentity: string;
  projectRoot: string;
  projectMatchedRoot: string;
  /** Earlier immutable run whose settled operation prefix may be reused (issue #57). */
  continueFrom?: string;
  /** Versioned private checkout identity snapshot; absent only on legacy pre-Phase-3 runs. */
  checkout?: CheckoutIdentitySnapshot;
  input: JsonValue;
  submittedOptions: JsonValue;
  policy: PolicySnapshotValue;
  versions: { sdk: string; compiler: string; runtime: string };
  deadlineAt?: number | null;
  /** Wall instant when the clock stopped for a gate-only wait; absent while the clock runs. */
  deadlinePausedAt?: number;
  /** Immutable wall instant the run became terminal; absent while active or on legacy runs. */
  terminalAt?: number;
  suspensionReason?: string | null;
  result?: JsonValue | null;
  failure?: Failure | null;
};

function emptyPolicySnapshot(): PolicySnapshotValue {
  return {
    version: 1,
    allowedProjectRoots: [],
    roles: {},
    commands: {},
    sessionTemplates: [],
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: {},
  };
}

function clonePolicySnapshot(snapshot: PolicySnapshotValue): PolicySnapshotValue {
  const roles: Record<string, { executor: string; target: string }> = {};
  for (const key of Object.keys(snapshot.roles)) {
    const grant = snapshot.roles[key];
    if (grant !== undefined) roles[key] = { executor: grant.executor, target: grant.target };
  }
  const limits: Record<string, number> = {};
  for (const key of Object.keys(snapshot.limits)) {
    const value = snapshot.limits[key];
    if (value !== undefined) limits[key] = value;
  }
  let commands: Record<string, { argv: string[]; timeoutMs: number; write: string; allowArgs: boolean }> | undefined;
  if (snapshot.commands !== undefined) {
    commands = {};
    for (const name of Object.keys(snapshot.commands).sort()) {
      const command = snapshot.commands[name];
      if (command === undefined) continue;
      commands[name] = {
        argv: [...command.argv],
        timeoutMs: command.timeoutMs,
        write: command.write,
        allowArgs: command.allowArgs,
      };
    }
  }
  return {
    version: snapshot.version,
    allowedProjectRoots: [...snapshot.allowedProjectRoots],
    roles,
    ...(commands === undefined ? {} : { commands }),
    ...(snapshot.sessionTemplates === undefined
      ? {}
      : { sessionTemplates: [...snapshot.sessionTemplates] }),
    workers: { ...snapshot.workers },
    approvals: { ...snapshot.approvals },
    limits,
  };
}

/** Empty seed used when reading an absent run document; never persisted without assignment. */
export function emptyRunDocSeed(): RunDocumentValue {
  return {
    runId: "",
    rootTaskId: "",
    status: "queued",
    cursor: 0,
    createdAt: 0,
    updatedAt: 0,
    artifactDigest: "",
    requestId: "",
    requestDigest: "",
    homeIdentity: "",
    projectRoot: "",
    projectMatchedRoot: "",
    input: null,
    submittedOptions: {},
    policy: emptyPolicySnapshot(),
    versions: { sdk: "", compiler: "", runtime: "" },
  };
}

export const RunDocumentFamily = defineDocFamily<RunDocumentValue, RunDocumentValue>({
  kind: V2_RUN_DOC_KIND,
  version: 2,
  family: true,
  scope: "session",
  migrate: (value) => value as RunDocumentValue,
  initial: (seed) => ({
    runId: seed.runId,
    rootTaskId: seed.rootTaskId,
    status: seed.status,
    cursor: seed.cursor,
    createdAt: seed.createdAt,
    updatedAt: seed.updatedAt,
    artifactDigest: seed.artifactDigest,
    requestId: seed.requestId,
    requestDigest: seed.requestDigest,
    homeIdentity: seed.homeIdentity,
    projectRoot: seed.projectRoot,
    projectMatchedRoot: seed.projectMatchedRoot,
    ...(seed.continueFrom === undefined ? {} : { continueFrom: seed.continueFrom }),
    ...(seed.checkout === undefined ? {} : { checkout: { ...seed.checkout } }),
    input: seed.input,
    submittedOptions: seed.submittedOptions,
    policy: clonePolicySnapshot(seed.policy),
    versions: { ...seed.versions },
    ...(seed.deadlineAt === undefined ? {} : { deadlineAt: seed.deadlineAt }),
    ...(seed.deadlinePausedAt === undefined
      ? {}
      : { deadlinePausedAt: seed.deadlinePausedAt }),
    ...(seed.terminalAt === undefined ? {} : { terminalAt: seed.terminalAt }),
    ...(seed.suspensionReason === undefined ? {} : { suspensionReason: seed.suspensionReason }),
    ...(seed.result === undefined ? {} : { result: seed.result }),
    ...(seed.failure === undefined ? {} : { failure: seed.failure }),
  }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ artifact document

export type ArtifactDocumentValue = {
  artifactDigest: string;
  artifact: JsonValue;
  sourceSha256: string;
  compiledSha256: string;
  inputSchemaDigest: string;
  storedBytes: number;
  createdAt: number;
};

export function emptyArtifactDocSeed(): ArtifactDocumentValue {
  return {
    artifactDigest: "",
    artifact: null,
    sourceSha256: "",
    compiledSha256: "",
    inputSchemaDigest: "",
    storedBytes: 0,
    createdAt: 0,
  };
}

export const ArtifactDocumentFamily = defineDocFamily<ArtifactDocumentValue, ArtifactDocumentValue>({
  kind: V2_ARTIFACT_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({
    artifactDigest: seed.artifactDigest,
    artifact: seed.artifact,
    sourceSha256: seed.sourceSha256,
    compiledSha256: seed.compiledSha256,
    inputSchemaDigest: seed.inputSchemaDigest,
    storedBytes: seed.storedBytes,
    createdAt: seed.createdAt,
  }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ request receipt

export type ReceiptDocumentValue = {
  requestId: string;
  homeIdentity: string;
  requestDigest: string;
  runId: string;
  rootTaskId: string;
  artifactDigest: string;
  createdAt: number;
};

export function emptyReceiptDocSeed(): ReceiptDocumentValue {
  return {
    requestId: "",
    homeIdentity: "",
    requestDigest: "",
    runId: "",
    rootTaskId: "",
    artifactDigest: "",
    createdAt: 0,
  };
}

export const ReceiptDocumentFamily = defineDocFamily<ReceiptDocumentValue, ReceiptDocumentValue>({
  kind: V2_RECEIPT_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({
    requestId: seed.requestId,
    homeIdentity: seed.homeIdentity,
    requestDigest: seed.requestDigest,
    runId: seed.runId,
    rootTaskId: seed.rootTaskId,
    artifactDigest: seed.artifactDigest,
    createdAt: seed.createdAt,
  }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ event document

export type EventsDocumentValue = {
  runId: string;
  events: JsonValue[];
};

export function emptyEventsDocSeed(runId: string): EventsDocumentValue {
  return { runId, events: [] };
}

export const EventsDocumentFamily = defineDocFamily<EventsDocumentValue, EventsDocumentValue>({
  kind: V2_EVENTS_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({ runId: seed.runId, events: [...seed.events] }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ replay history document

export type V2HistoryEntryValue = {
  key: string;
  invocationId: string;
  branchPath: string;
  ordinal: number;
  kind: OperationKind;
  args: JsonValue;
  schema: JsonValue | null;
  argDigest: string;
  schemaDigest: string | null;
  executor: string | null;
  target: string | null;
  /** Frozen resolved write mode for a new agent operation; omitted for legacy or non-agent entries. */
  workerWriteMode?: WorkerWriteMode;
  /** Frozen resolved per-call project root for a new worker operation; absent on legacy entries. */
  projectRoot?: string;
  projectMatchedRoot?: string;
  /** Frozen per-call checkout identity snapshot; absent on legacy entries. */
  checkout?: CheckoutIdentitySnapshot;
  /** True when the operation must hold the home-wide canonical checkout exclusively. */
  exclusiveCheckout: boolean;
  /** True once this operation's active-worker reservation has been durably released. */
  reservationReleased: boolean;
  /** False while the operation is still waiting in the durable checkout queue; absent means admitted/legacy. */
  workerReserved?: boolean;
  branchCount: number | null;
  concurrency: number | null;
  /** Stable voluntary-gate id for a gate entry; null for every other operation kind. */
  gateId: string | null;
  /** Absolute sleep wake instant (ms) resolved once at dispatch; null for every other kind. */
  wakeAt: number | null;
  status: "pending" | "settled" | "failed";
  attempt: number;
  attempts: number;
  childTaskId: string | null;
  launchIds: string[];
  result: JsonValue | null;
  failure: Failure | null;
  /** Private worker-returned resume ID for a settled session send; never projected publicly. */
  sessionResumeId?: string;
  /** Source run id when this settled result was copied by `--continue-from`; absent otherwise. */
  copiedFromRunId?: string;
  attemptFailures: Array<{ attempt: number; launchId: string; failure: Failure }>;
};

export type V2ReservationCounts = {
  operations: number;
  workers: number;
  attempts: number;
  activeWorkers: number;
};

export type V2HistorySuspension = {
  reason: string;
  code: string | null;
};

export type V2WorkerAttemptPhase =
  | "intended"
  | "issued"
  | "adopted"
  | "settled"
  | "failed"
  | "suspended"
  | "abandoned";

export type V2WorkerCleanupState = "none" | "pending" | "done" | "unresolved";

/** Bounded record of explicit operator acknowledgement of a held checkout. */
export type V2CheckoutAcknowledgement = {
  readonly version: 1;
  readonly acknowledgedAt: number;
  readonly generation: number;
  readonly checkout: string;
};

/** Durable valid worker outcome persisted separately from stop verification/cleanup. */
export type V2WorkerAttemptOutcomeRecord =
  | { status: "settled"; value: JsonValue }
  | { status: "failed"; failure: Failure; retryEligible: boolean };

export type V2WorkerAttemptState = {
  launchId: string;
  operationKey: string;
  invocationId: string;
  branchPath: string;
  ordinal: number;
  attempt: number;
  executor: string;
  target: string;
  role: string;
  projectRoot: string;
  projectMatchedRoot: string;
  /** Versioned private checkout identity snapshot; absent only on legacy pre-Phase-3 attempts. */
  checkout?: CheckoutIdentitySnapshot;
  /** Home-monotonic checkout-admission generation bound on admission; absent only on legacy attempts. */
  generation?: number;
  workerWriteMode: string;
  /** Frozen access classification: unsafe/shared checkout workers run exclusively home-wide. */
  exclusiveCheckout: boolean;
  /** Whether this attempt currently counts in the home-wide checkout occupancy/lock. */
  checkoutHeld: boolean;
  name: string;
  labels: Record<string, string>;
  phase: V2WorkerAttemptPhase;
  /** False proves the launch call was never issued; true means it may have crossed transport. */
  crossed: boolean;
  /** Nonsecret digest of the verified transport route bound when the launch crossed; null = legacy/unissued. */
  routingDigest: string | null;
  /** True only when a possible launch was proved impossible (confirmed refusal before creation). */
  launchProvenImpossible?: boolean;
  /** Durable valid outcome recorded before stop verification; absent on legacy/unverified attempts. */
  durableOutcome?: V2WorkerAttemptOutcomeRecord | null;
  /** True once the worker (or proved absence) stopped/removed and its cleanup is verified. */
  stopVerified?: boolean;
  /** True when a possible writer launch stopped without a valid outcome and holds the checkout. */
  inspectionHold?: boolean;
  /** Explicit operator acknowledgement that released the matching inspection hold. */
  checkoutAcknowledgement?: V2CheckoutAcknowledgement;
  handle: WorkerHandle | null;
  failure: Failure | null;
  retryEligible: boolean;
  cleanup: V2WorkerCleanupState;
  cleanupReason: string | null;
  /** Frozen effective attempt limit in milliseconds for this attempt; absent only on legacy attempts. */
  attemptMs?: number;
  startedAt: number;
  updatedAt: number;
};

export type V2UnresolvedWorker = {
  launchId: string;
  operationKey: string;
  attempt: number;
  executor: string;
  target: string;
  projectRoot: string;
  name: string;
  handle: WorkerHandle | null;
  reason: string;
  at: number;
};

export type V2HistoryDocumentValue = {
  version: 1;
  runId: string;
  status: RunStatus;
  cursor: number;
  createdAt: number;
  updatedAt: number;
  deadlineAt: number;
  /** Wall instant when the clock stopped for a gate-only wait; absent while the clock runs. */
  deadlinePausedAt?: number;
  /** Immutable wall instant the run became terminal; absent while active or on legacy runs. */
  terminalAt?: number;
  artifactDigest: string;
  versions: { sdk: string; compiler: string; runtime: string };
  started: boolean;
  entries: V2HistoryEntryValue[];
  reservations: V2ReservationCounts;
  result: JsonValue | null;
  failure: Failure | null;
  fence: { cancelled: boolean; at: number | null; fatal?: Failure | null };
  suspension: V2HistorySuspension | null;
  workerAttempts: V2WorkerAttemptState[];
  unresolvedWorkers: V2UnresolvedWorker[];
};

function cloneFailure(value: Failure | null): Failure | null {
  return value === null ? null : { code: value.code, message: value.message };
}

function cloneHistoryEntry(entry: V2HistoryEntryValue): V2HistoryEntryValue {
  return {
    key: entry.key,
    invocationId: entry.invocationId,
    branchPath: entry.branchPath,
    ordinal: entry.ordinal,
    kind: entry.kind,
    args: JSON.parse(JSON.stringify(entry.args)) as JsonValue,
    schema: entry.schema === null ? null : (JSON.parse(JSON.stringify(entry.schema)) as JsonValue),
    argDigest: entry.argDigest,
    schemaDigest: entry.schemaDigest,
    executor: entry.executor,
    target: entry.target,
    ...(entry.workerWriteMode === undefined ? {} : { workerWriteMode: entry.workerWriteMode }),
    ...(entry.projectRoot === undefined ? {} : { projectRoot: entry.projectRoot }),
    ...(entry.projectMatchedRoot === undefined
      ? {}
      : { projectMatchedRoot: entry.projectMatchedRoot }),
    ...(entry.checkout === undefined ? {} : { checkout: { ...entry.checkout } }),
    exclusiveCheckout: entry.exclusiveCheckout,
    reservationReleased: entry.reservationReleased,
    ...(entry.workerReserved === undefined ? {} : { workerReserved: entry.workerReserved }),
    branchCount: entry.branchCount,
    concurrency: entry.concurrency,
    gateId: entry.gateId,
    wakeAt: entry.wakeAt,
    status: entry.status,
    attempt: entry.attempt,
    attempts: entry.attempts,
    childTaskId: entry.childTaskId,
    launchIds: [...entry.launchIds],
    result: entry.result === null ? null : (JSON.parse(JSON.stringify(entry.result)) as JsonValue),
    failure: cloneFailure(entry.failure),
    ...(entry.sessionResumeId === undefined ? {} : { sessionResumeId: entry.sessionResumeId }),
    ...(entry.copiedFromRunId === undefined ? {} : { copiedFromRunId: entry.copiedFromRunId }),
    attemptFailures: entry.attemptFailures.map((attempt) => ({
      attempt: attempt.attempt,
      launchId: attempt.launchId,
      failure: cloneFailure(attempt.failure) as Failure,
    })),
  };
}

function cloneHistory(seed: V2HistoryDocumentValue): V2HistoryDocumentValue {
  return {
    version: 1,
    runId: seed.runId,
    status: seed.status,
    cursor: seed.cursor,
    createdAt: seed.createdAt,
    updatedAt: seed.updatedAt,
    deadlineAt: seed.deadlineAt,
    ...(seed.deadlinePausedAt === undefined
      ? {}
      : { deadlinePausedAt: seed.deadlinePausedAt }),
    ...(seed.terminalAt === undefined ? {} : { terminalAt: seed.terminalAt }),
    artifactDigest: seed.artifactDigest,
    versions: { ...seed.versions },
    started: seed.started,
    entries: seed.entries.map(cloneHistoryEntry),
    reservations: { ...seed.reservations },
    result: seed.result === null ? null : (JSON.parse(JSON.stringify(seed.result)) as JsonValue),
    failure: cloneFailure(seed.failure),
    fence:
      seed.fence.fatal === undefined
        ? { ...seed.fence }
        : { ...seed.fence, fatal: cloneFailure(seed.fence.fatal) },
    suspension:
      seed.suspension === null
        ? null
        : { reason: seed.suspension.reason, code: seed.suspension.code },
    workerAttempts: seed.workerAttempts.map(cloneWorkerAttempt),
    unresolvedWorkers: seed.unresolvedWorkers.map(cloneUnresolvedWorker),
  };
}

function cloneWorkerHandle(handle: WorkerHandle | null): WorkerHandle | null {
  return handle === null
    ? null
    : {
        address: handle.address,
        name: handle.name,
        target: handle.target,
        projectRoot: handle.projectRoot,
      };
}

function cloneWorkerAttempt(attempt: V2WorkerAttemptState): V2WorkerAttemptState {
  const labels: Record<string, string> = {};
  for (const key of Object.keys(attempt.labels).sort()) {
    labels[key] = attempt.labels[key] as string;
  }
  return {
    launchId: attempt.launchId,
    operationKey: attempt.operationKey,
    invocationId: attempt.invocationId,
    branchPath: attempt.branchPath,
    ordinal: attempt.ordinal,
    attempt: attempt.attempt,
    executor: attempt.executor,
    target: attempt.target,
    role: attempt.role,
    projectRoot: attempt.projectRoot,
    projectMatchedRoot: attempt.projectMatchedRoot,
    ...(attempt.checkout === undefined ? {} : { checkout: { ...attempt.checkout } }),
    ...(attempt.generation === undefined ? {} : { generation: attempt.generation }),
    workerWriteMode: attempt.workerWriteMode,
    exclusiveCheckout: attempt.exclusiveCheckout,
    checkoutHeld: attempt.checkoutHeld,
    name: attempt.name,
    labels,
    phase: attempt.phase,
    crossed: attempt.crossed,
    routingDigest: attempt.routingDigest ?? null,
    ...(attempt.launchProvenImpossible === undefined
      ? {}
      : { launchProvenImpossible: attempt.launchProvenImpossible }),
    ...(attempt.durableOutcome === undefined
      ? {}
      : {
          durableOutcome:
            attempt.durableOutcome === null
              ? null
              : {
                  ...attempt.durableOutcome,
                  ...(attempt.durableOutcome.status === "settled"
                    ? {
                        value: JSON.parse(JSON.stringify(attempt.durableOutcome.value)) as JsonValue,
                      }
                    : { failure: cloneFailure(attempt.durableOutcome.failure) as Failure }),
                } as V2WorkerAttemptOutcomeRecord,
        }),
    ...(attempt.stopVerified === undefined ? {} : { stopVerified: attempt.stopVerified }),
    ...(attempt.inspectionHold === undefined ? {} : { inspectionHold: attempt.inspectionHold }),
    ...(attempt.checkoutAcknowledgement === undefined
      ? {}
      : { checkoutAcknowledgement: { ...attempt.checkoutAcknowledgement } }),
    handle: cloneWorkerHandle(attempt.handle),
    failure: cloneFailure(attempt.failure),
    retryEligible: attempt.retryEligible,
    cleanup: attempt.cleanup,
    cleanupReason: attempt.cleanupReason,
    ...(attempt.attemptMs === undefined ? {} : { attemptMs: attempt.attemptMs }),
    startedAt: attempt.startedAt,
    updatedAt: attempt.updatedAt,
  };
}

function cloneUnresolvedWorker(worker: V2UnresolvedWorker): V2UnresolvedWorker {
  return {
    launchId: worker.launchId,
    operationKey: worker.operationKey,
    attempt: worker.attempt,
    executor: worker.executor,
    target: worker.target,
    projectRoot: worker.projectRoot,
    name: worker.name,
    handle: cloneWorkerHandle(worker.handle),
    reason: worker.reason,
    at: worker.at,
  };
}

export function emptyHistoryDocSeed(runId: string): V2HistoryDocumentValue {
  return {
    version: 1,
    runId,
    status: "queued",
    cursor: 0,
    createdAt: 0,
    updatedAt: 0,
    deadlineAt: 0,
    artifactDigest: "",
    versions: { sdk: "", compiler: "", runtime: "" },
    started: false,
    entries: [],
    reservations: { operations: 0, workers: 0, attempts: 0, activeWorkers: 0 },
    result: null,
    failure: null,
    fence: { cancelled: false, at: null },
    suspension: null,
    workerAttempts: [],
    unresolvedWorkers: [],
  };
}

export const HistoryDocumentFamily = defineDocFamily<
  V2HistoryDocumentValue,
  V2HistoryDocumentValue
>({
  kind: V2_HISTORY_DOC_KIND,
  version: 2,
  family: true,
  scope: "session",
  migrate: (value) => value as V2HistoryDocumentValue,
  initial: (seed) => cloneHistory(seed),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ voluntary gates

export type GateDecisionState = "pending" | "decided";

export type GateDocumentValue = {
  version: 1;
  runId: string;
  gateId: string;
  operationKey: string;
  invocationId: string;
  branchPath: string;
  ordinal: number;
  question: string;
  choices: string[];
  status: GateDecisionState;
  decision: string | null;
  comment: string | null;
  clientRequestId: string | null;
  decidedAt: number | null;
  decidedBy: string | null;
  decidedVia: string | null;
  createdAt: number;
};

export function emptyGateDocSeed(): GateDocumentValue {
  return {
    version: 1,
    runId: "",
    gateId: "",
    operationKey: "",
    invocationId: "",
    branchPath: "",
    ordinal: 0,
    question: "",
    choices: [],
    status: "pending",
    decision: null,
    comment: null,
    clientRequestId: null,
    decidedAt: null,
    decidedBy: null,
    decidedVia: null,
    createdAt: 0,
  };
}

export const GateDocumentFamily = defineDocFamily<GateDocumentValue, GateDocumentValue>({
  kind: V2_GATE_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({
    version: 1,
    runId: seed.runId,
    gateId: seed.gateId,
    operationKey: seed.operationKey,
    invocationId: seed.invocationId,
    branchPath: seed.branchPath,
    ordinal: seed.ordinal,
    question: seed.question,
    choices: [...seed.choices],
    status: seed.status,
    decision: seed.decision,
    comment: seed.comment,
    clientRequestId: seed.clientRequestId,
    decidedAt: seed.decidedAt,
    decidedBy: seed.decidedBy,
    decidedVia: seed.decidedVia,
    createdAt: seed.createdAt,
  }),
  checkpointWhen: () => true,
});

export type GateReceiptDocumentValue = {
  requestId: string;
  homeIdentity: string;
  requestDigest: string;
  runId: string;
  gateId: string;
  operationKey: string;
  decision: string;
  comment: string | null;
  decidedBy: string | null;
  decidedVia: string | null;
  decidedAt: number;
  createdAt: number;
};

export function emptyGateReceiptDocSeed(): GateReceiptDocumentValue {
  return {
    requestId: "",
    homeIdentity: "",
    requestDigest: "",
    runId: "",
    gateId: "",
    operationKey: "",
    decision: "",
    comment: null,
    decidedBy: null,
    decidedVia: null,
    decidedAt: 0,
    createdAt: 0,
  };
}

export const GateReceiptDocumentFamily = defineDocFamily<
  GateReceiptDocumentValue,
  GateReceiptDocumentValue
>({
  kind: V2_GATE_RECEIPT_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({
    requestId: seed.requestId,
    homeIdentity: seed.homeIdentity,
    requestDigest: seed.requestDigest,
    runId: seed.runId,
    gateId: seed.gateId,
    operationKey: seed.operationKey,
    decision: seed.decision,
    comment: seed.comment,
    decidedBy: seed.decidedBy,
    decidedVia: seed.decidedVia,
    decidedAt: seed.decidedAt,
    createdAt: seed.createdAt,
  }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ shared home worker capacity

export type CapacityWriterBarrier = {
  readonly version: 1;
  /** Legacy live launch IDs whose checkout mapping could not be proved at startup. */
  readonly launches: string[];
  readonly reason: string;
};

export const CAPACITY_DOC_VERSION = 3 as const;

export type V2CheckoutQueueEntry = {
  /** Monotonic home queue ticket; smaller tickets are older. */
  ticket: number;
  /** Canonical private checkout path key (Git worktree top or legacy non-Git root). */
  checkoutKey: string;
  /** Exact private root filesystem identity `dev:ino`; absent only on legacy records. */
  checkoutRootId?: string;
  /** Frozen resolved write mode requested by this logical operation. */
  mode: WorkerWriteMode;
  /** True when this request needs exclusive checkout access (writer or unsafe reader). */
  exclusive: boolean;
  runId: string;
  operationKey: string;
  branchPath: string;
  ordinal: number;
  attempt: number;
  /** Frozen per-run active-worker allowance for this request. */
  maxActive: number;
  /** Whether admission charges a new worker-slot count; false for retry/resumed attempts. */
  chargeWorker?: boolean;
  /** Whether admission charges a new attempt count; true for retry attempts. */
  chargeAttempt?: boolean;
  /** Durable waiting state; consumed tickets leave the queue. */
  waiting: "waiting";
  /** True once a checkout_waiting durable event was emitted for this request. */
  waitingNotified?: boolean;
  createdAt: number;
  deadlineAt: number;
};

export type V2CheckoutLease = {
  checkoutKey: string;
  /** Exact private root filesystem identity `dev:ino`; absent only on legacy/unmapped records. */
  checkoutRootId?: string;
  runId: string;
  operationKey: string;
  branchPath: string;
  ordinal: number;
  attempt: number;
  launchId: string;
  /** Home-monotonic admission generation used to fence updates and releases. */
  generation: number;
  mode: WorkerWriteMode;
  exclusive: boolean;
  /** Frozen verified routing digest when known at admission. */
  route: string | null;
  /** Frozen bounded worker name (derived label) bound at admission. */
  name: string;
  labels: Record<string, string>;
  /** Adopted terminal identity once known; null before launch/adoption. */
  terminal: WorkerHandle | null;
};

export type CapacityDocumentValue = {
  version: typeof CAPACITY_DOC_VERSION;
  activeWorkers: number;
  /** Active worker leases per canonical checkout key (Git worktree top or legacy non-Git root). */
  checkoutWorkers: Record<string, number>;
  /** The one launch ID currently holding a checkout exclusively, per canonical checkout key. */
  exclusiveCheckouts: Record<string, string>;
  /** Held launch ID to canonical checkout key, including conservatively mapped legacy owners. */
  checkoutOwners: Record<string, string>;
  /** Fenced owner records keyed by launch ID; separate from the live worker slot counter. */
  checkoutLeases: Record<string, V2CheckoutLease>;
  /** Durable home checkout admission queue ordered by monotonic ticket. */
  queue: V2CheckoutQueueEntry[];
  nextTicket: number;
  nextGeneration: number;
  /** Home-wide writer activation barrier while unmappable legacy owners remain. */
  writerBarrier: CapacityWriterBarrier | null;
};

export const CapacityDoc = defineDoc<CapacityDocumentValue>({
  kind: V2_CAPACITY_DOC_KIND,
  version: 3,
  scope: "session",
  initial: () => ({
    version: CAPACITY_DOC_VERSION,
    activeWorkers: 0,
    checkoutWorkers: {},
    exclusiveCheckouts: {},
    checkoutOwners: {},
    checkoutLeases: {},
    queue: [],
    nextTicket: 1,
    nextGeneration: 0,
    writerBarrier: null,
  }),
  migrate: (value, fromVersion) => {
    const raw = value as unknown as Partial<CapacityDocumentValue>;
    const checkoutOwners: Record<string, string> = {};
    if (typeof raw.checkoutOwners === "object" && raw.checkoutOwners !== null && !Array.isArray(raw.checkoutOwners)) {
      for (const key of Object.keys(raw.checkoutOwners).sort()) {
        const entry = raw.checkoutOwners[key];
        if (typeof entry === "string" && entry.length > 0) checkoutOwners[key] = entry;
      }
    }
    const keep =
      fromVersion >= 2
        ? raw
        : (raw as Record<string, unknown>);
    return {
      version: CAPACITY_DOC_VERSION,
      activeWorkers: typeof keep.activeWorkers === "number" && Number.isInteger(keep.activeWorkers) && keep.activeWorkers >= 0 ? keep.activeWorkers : 0,
      checkoutWorkers:
        typeof keep.checkoutWorkers === "object" && keep.checkoutWorkers !== null && !Array.isArray(keep.checkoutWorkers)
          ? { ...(keep.checkoutWorkers as Record<string, number>) }
          : {},
      exclusiveCheckouts:
        typeof keep.exclusiveCheckouts === "object" && keep.exclusiveCheckouts !== null && !Array.isArray(keep.exclusiveCheckouts)
          ? { ...(keep.exclusiveCheckouts as Record<string, string>) }
          : {},
      checkoutOwners,
      checkoutLeases:
        typeof keep.checkoutLeases === "object" && keep.checkoutLeases !== null && !Array.isArray(keep.checkoutLeases)
          ? { ...(keep.checkoutLeases as Record<string, V2CheckoutLease>) }
          : {},
      queue: Array.isArray(keep.queue) ? [...(keep.queue as V2CheckoutQueueEntry[])] : [],
      nextTicket:
        typeof keep.nextTicket === "number" && Number.isInteger(keep.nextTicket) && keep.nextTicket >= 1
          ? keep.nextTicket
          : 1,
      nextGeneration:
        typeof keep.nextGeneration === "number" && Number.isInteger(keep.nextGeneration) && keep.nextGeneration >= 0
          ? keep.nextGeneration
          : 0,
      writerBarrier: normalizeWriterBarrierOnMigrate(keep.writerBarrier),
    };
  },
  checkpointWhen: () => true,
});

function normalizeWriterBarrierOnMigrate(value: unknown): CapacityWriterBarrier | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record["version"] !== 1 || !Array.isArray(record["launches"])) return null;
  const launches = record["launches"].filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  if (launches.length === 0) return null;
  const reason = typeof record["reason"] === "string" && record["reason"].length > 0 ? record["reason"] : "unverified legacy checkout owners remain";
  return { version: 1, launches: launches.sort(), reason };
}

// ------------------------------------------------------------------ run index

export type RunsIndexDocumentValue = { ids: JsonValue[] };

export const RunsIndexDoc = defineDoc<RunsIndexDocumentValue>({
  kind: V2_RUNS_INDEX_DOC_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ ids: [] }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ root task (controlled barrier)

export type V2RootTaskInput = {
  runId: string;
  requestId: string;
  artifactDigest: string;
  requestDigest: string;
  createdAt: number;
};

export type V2RootCheckpoint = {
  phase: "hold";
  admittedAt: number;
};

export type V2RootTaskResult = {
  runId: string;
  status: "cancelled";
};

/**
 * The Phase 7 root task parks on an internal signal that no production handler sends yet. It
 * never completes successfully and never launches work; a crash/reopen leaves it pending or
 * sleeping at the same barrier until a later phase installs the real handler.
 */
export function createV2RootTaskDefinition() {
  return defineTask<V2RootTaskInput, V2RootCheckpoint, V2RootTaskResult>({
    name: V2_ROOT_TASK_NAME,
    version: 1,
    initial: (input) => ({ phase: "hold", admittedAt: input.createdAt }),
    phases: {
      hold: async (task, runtime, context) => {
        const holdSignal: SignalKey<unknown> = {
          signal: V2_ROOT_HOLD_SIGNAL,
          key: task.input.runId,
        };
        await runtime.commit(
          () => ({
            status: "sleeping",
            signals: [holdSignal],
            checkpoint: task.state.checkpoint,
          }),
          context,
        );
      },
    },
    abort: async (task, runtime, context) => {
      await runtime.commit(
        () => ({
          status: "terminal",
          outcome: {
            status: "aborted",
            reason: "cancelled before the production workflow handler exists",
            result: { runId: task.input.runId, status: "cancelled" },
          },
        }),
        context,
      );
    },
  });
}
