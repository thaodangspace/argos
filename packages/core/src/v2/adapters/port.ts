/**
 * Argos v2 executor adapter port.
 *
 * Phase 9 defines the deterministic `execute` seam used by process-free history tests. Phase 10
 * adds the fenced attempt capability contract real adapters implement: the daemon freezes an
 * attempt's identity, executor, target, project and stable launch ID before any external I/O,
 * adopts only a unique verified match after an uncertain launch, polls protocol/exit status,
 * validates one bounded structured result against the frozen schema, and performs cleanup after
 * durable settlement. An adapter never chooses run, task, attempt or request ids and never
 * supplies its own authority.
 */

import type {
  ArtifactVersions,
  Failure,
  OperationKind,
  SchemaDescriptor,
} from "../contracts.js";
import type { V2ErrorCode } from "../errors.js";
import type { JsonValue } from "../json.js";
import type { V2PolicyLimits } from "../limits.js";
import type { PolicyExecutorId, WorkerWriteMode } from "../policy.js";

export interface WorkerLaunchRequest {
  readonly runId: string;
  readonly operationKey: string;
  readonly invocationId: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly kind: OperationKind;
  readonly attempt: number;
  readonly launchId: string;
  readonly executor: PolicyExecutorId;
  readonly target: string;
  readonly role: string;
  readonly args: JsonValue;
  readonly schema: SchemaDescriptor;
  readonly argDigest: string;
  readonly schemaDigest: string;
  readonly projectRoot: string;
  readonly projectMatchedRoot: string;
  readonly workerWriteMode: WorkerWriteMode;
  /** Frozen access classification: unsafe shared-checkout workers hold the checkout exclusively. */
  readonly exclusiveCheckout?: boolean;
  readonly limits: V2PolicyLimits;
  readonly deadlineAt: number;
  /** Frozen requirement that a dollar cap be enforced; adapters without usage refuse it. */
  readonly requireCostCap?: boolean;
  /** Frozen resolved policy argv/timeout for the built-in local `exec` adapter only. */
  readonly command?: {
    readonly argv: readonly string[];
    readonly timeoutMs: number;
  };
}

export type WorkerPortResult =
  | {
      readonly status: "settled";
      readonly value: JsonValue;
      /** Private worker-returned session resume ID for a session send. */
      readonly sessionResumeId?: string;
    }
  | {
      readonly status: "failed";
      readonly failure: Failure;
      /** Phase 10 attempts report confirmation and explicit retry eligibility. */
      readonly confirmed?: boolean;
      readonly retryable?: boolean;
    };

/**
 * Failures an ordinary operation may record and replay as a typed catchable failure. Everything
 * else (policy, resource exhaustion, cancellation, nondeterminism, malformed results) is fatal
 * and must bypass workflow catch handling so it cannot be caught to continue a run.
 */
export const RECOVERABLE_OPERATION_FAILURES: ReadonlySet<V2ErrorCode> = new Set([
  "operation_failed",
  "attempt_timeout",
  "invalid_output",
  "session_lost",
]);

export function isRecoverableOperationFailure(code: V2ErrorCode): boolean {
  return RECOVERABLE_OPERATION_FAILURES.has(code);
}

/** Legacy Phase 9 deterministic test-port interface. */
export interface WorkerPort {
  /** Stable executor id this port serves (must match the role grant executor). */
  readonly executor?: PolicyExecutorId | string;
  /** Optional compatibility check against the frozen artifact versions; false suspends. */
  isCompatible?(versions: ArtifactVersions): boolean;
  /** Execute one frozen operation attempt and return a typed settled value or stable failure. */
  execute(request: WorkerLaunchRequest): Promise<WorkerPortResult>;
}

// ------------------------------------------------------------------ Phase 10 attempt contract

/** Executor identity, adoption, status, result, cleanup, metering and access capability report. */
export interface WorkerAdapterCapabilities {
  readonly executor: PolicyExecutorId | string;
  /** How a launch identity is bound to a remote worker (`labels` for hc). */
  readonly identity: "labels" | "labels+metadata" | "name" | "idempotency";
  /** Whether a unique verified adoption can be performed after an uncertain launch. */
  readonly adoption: "verified-unique" | "unsupported";
  readonly status: "poll" | "wait" | "unsupported";
  readonly result: "structured-json" | "unsupported";
  readonly cleanup: "kill-then-remove" | "adapter-owned" | "unsupported";
  readonly metering: "none" | "usage" | "cost";
  /** Modes this adapter accepts for trusted workers; no mode is claimed as isolation. */
  readonly accessModes: readonly WorkerWriteMode[];
  /** Honest claim: false when the adapter cannot enforce read-only access on the worker. */
  readonly enforcesReadOnly: boolean;
  /** Honest claim: false when the adapter cannot enforce worktree isolation on the worker. */
  readonly enforcesWorktreeIsolation: boolean;
}

/** Opaque-ish adopted worker handle persisted in the daemon's attempt record. */
export type WorkerHandle = {
  readonly address: string;
  readonly name: string | null;
  readonly target: string | null;
  readonly projectRoot: string | null;
};

/** Frozen attempt identity passed to every attempt adapter method (no external I/O yet). */
export interface WorkerAttemptIdentity extends WorkerLaunchRequest {
  readonly requireCostCap: boolean;
  /** Bounded deterministic terminal/worker name derived from the stable launch ID. */
  readonly name: string;
  /** Bounded deterministic labels binding the remote worker to this frozen launch identity. */
  readonly labels: Readonly<Record<string, string>>;
}

export type WorkerAdoptionResult =
  | { readonly status: "found"; readonly handle: WorkerHandle }
  | { readonly status: "absent" }
  | { readonly status: "mismatch"; readonly reason: string }
  | { readonly status: "uncertain"; readonly reason: string };

export type WorkerLaunchResult =
  | { readonly status: "launched"; readonly handle: WorkerHandle }
  | {
      readonly status: "failed";
      readonly failure: Failure;
      readonly confirmed: boolean;
      readonly retryable: boolean;
    }
  | { readonly status: "uncertain"; readonly reason: string };

/**
 * Result of asynchronous adapter preparation (protocol handshake, template catalog, target
 * check) performed before the serialized authorization/crossing/send section. A ready result
 * lets `launch` initiate transport synchronously without awaiting anything first.
 */
export type WorkerPrepareResult =
  | { readonly status: "ready" }
  | {
      readonly status: "failed";
      readonly failure: Failure;
      readonly confirmed: boolean;
      readonly retryable: boolean;
    }
  | { readonly status: "uncertain"; readonly reason: string };

export type WorkerStatusResult =
  | { readonly status: "running"; readonly detail?: string; readonly protocolState?: string }
  | {
      readonly status: "terminal";
      readonly exitCode: number | null;
      readonly signal: number | null;
      readonly reason: string | null;
      readonly protocolState: string | null;
      readonly ok: boolean;
      /** Actual wall-clock completion time when the adapter can observe it; absent is unknown. */
      readonly completedAt?: number;
    }
  | { readonly status: "uncertain"; readonly reason: string };

export type WorkerAttemptOutcome =
  | {
      readonly status: "settled";
      readonly value: JsonValue;
      /** Private worker-returned session resume ID for a session send. */
      readonly sessionResumeId?: string;
    }
  | {
      readonly status: "failed";
      readonly failure: Failure;
      readonly confirmed: boolean;
      readonly retryable: boolean;
    };

export type WorkerCleanupResult =
  | { readonly status: "cleaned"; readonly removed?: string }
  | { readonly status: "absent" }
  | { readonly status: "unresolved"; readonly reason: string };

/**
 * Durable stop-evidence context for destructive cleanup. `stopVerified` preserves any earlier
 * positive stop proof; `recordStop` durably persists positive stop evidence before the adapter
 * removes the last external record.
 */
export interface WorkerCleanupContext {
  readonly stopVerified: boolean;
  readonly recordStopVerified: () => Promise<void>;
}

/**
 * Phase 10 worker adapter capability contract. The daemon freezes the request before calling
 * `adopt`/`launch`, serializes authorization + send initiation with the cancellation fence, and
 * performs destructive `cleanup` only after durable settlement.
 */
export interface WorkerAttemptAdapter {
  readonly executor: PolicyExecutorId | string;
  readonly capabilities: WorkerAdapterCapabilities;
  /**
   * Nonsecret digest of the verified transport route this adapter is bound to. Absent means the
   * route is unverified: new launches must not cross and live attempts fail closed.
   */
  readonly routingIdentity?: string;
  /** Optional compatibility check against the frozen artifact versions; false suspends. */
  isCompatible?(versions: ArtifactVersions): boolean;
  /**
   * Optional asynchronous preparation (protocol check, catalog load, target validation) that
   * must finish before the daemon commits the launch crossing. It must perform no launch I/O.
   */
  prepare?(request: WorkerAttemptIdentity): Promise<WorkerPrepareResult>;
  /** Look up the frozen launch identity by labels; never rely on the bounded name alone. */
  adopt(request: WorkerAttemptIdentity): Promise<WorkerAdoptionResult>;
  /**
   * Issue one launch with the frozen name and labels; a lost reply is `uncertain`. After a
   * successful `prepare`, the transport call must be initiated synchronously (no awaited work
   * before `port.runTerminal`/equivalent) inside the daemon's crossing fence.
   */
  launch(request: WorkerAttemptIdentity): Promise<WorkerLaunchResult>;
  /** Poll protocol and terminal state without destructive side effects. */
  status(request: WorkerAttemptIdentity, handle: WorkerHandle): Promise<WorkerStatusResult>;
  /** Read exactly one bounded structured result against the frozen schema after a clean exit. */
  result(request: WorkerAttemptIdentity, handle: WorkerHandle): Promise<WorkerAttemptOutcome>;
  /** Destructive cleanup called only after durable settlement (kill then remove for hc). */
  cleanup(
    request: WorkerAttemptIdentity,
    handle: WorkerHandle,
    context?: WorkerCleanupContext,
  ): Promise<WorkerCleanupResult>;
}

export type WorkerAdapterPort = WorkerPort | WorkerAttemptAdapter;
export type WorkerPortRegistry = Readonly<Record<string, WorkerAdapterPort>>;

export function isWorkerAttemptAdapter(port: WorkerAdapterPort): port is WorkerAttemptAdapter {
  const candidate = port as Partial<WorkerAttemptAdapter>;
  return (
    typeof candidate.launch === "function" &&
    typeof candidate.adopt === "function" &&
    typeof candidate.status === "function" &&
    typeof candidate.result === "function" &&
    typeof candidate.cleanup === "function" &&
    typeof candidate.capabilities === "object" &&
    candidate.capabilities !== null
  );
}

export function isWorkerExecutePort(port: WorkerAdapterPort): port is WorkerPort {
  return typeof (port as Partial<WorkerPort>).execute === "function";
}
