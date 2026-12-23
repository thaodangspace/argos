/**
 * Argos v2 executor adapter port (Phase 9 test-port seam).
 *
 * The daemon freezes one operation's identity, granted executor/target, arguments and output
 * schema before asking an adapter to execute it. An adapter returns either a finite JSON value
 * matching the frozen schema or one typed stable failure; it never chooses run, task, attempt or
 * request ids and never supplies its own authority. Real hc/Paseo/Rex adapters are later phases;
 * Phase 9 drives this port through a deterministic test worker.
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
  readonly limits: V2PolicyLimits;
  readonly deadlineAt: number;
}

export type WorkerPortResult =
  | { readonly status: "settled"; readonly value: JsonValue }
  | { readonly status: "failed"; readonly failure: Failure };

/**
 * Failures an ordinary operation may record and replay as a typed catchable failure. Everything
 * else (policy, resource exhaustion, cancellation, nondeterminism, malformed results) is fatal
 * and must bypass workflow catch handling so it cannot be caught to continue a run.
 */
export const RECOVERABLE_OPERATION_FAILURES: ReadonlySet<V2ErrorCode> = new Set([
  "operation_failed",
  "attempt_timeout",
  "invalid_output",
]);

export function isRecoverableOperationFailure(code: V2ErrorCode): boolean {
  return RECOVERABLE_OPERATION_FAILURES.has(code);
}

export interface WorkerPort {
  /** Stable executor id this port serves (must match the role grant executor). */
  readonly executor?: PolicyExecutorId | string;
  /** Optional compatibility check against the frozen artifact versions; false suspends. */
  isCompatible?(versions: ArtifactVersions): boolean;
  /** Execute one frozen operation attempt and return a typed settled value or stable failure. */
  execute(request: WorkerLaunchRequest): Promise<WorkerPortResult>;
}

export type WorkerPortRegistry = Readonly<Record<string, WorkerPort>>;
