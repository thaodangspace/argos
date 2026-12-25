/**
 * Private checkout-record helpers shared by the durable history, attempt driver and host.
 *
 * Versioned identity snapshots are bound to runs and worker attempts, compared for dispatch
 * revalidation, and mapped conservatively when upgrading legacy live owners that predate the
 * snapshot fields. Legacy mapping never mutates old history bytes; an owner that cannot be
 * mapped keeps its old key defensively and raises a home-wide writer barrier until it drains.
 */

import { realpathSync, statSync } from "node:fs";

import { ArgosV2Error } from "../errors.js";
import { sha256HexText } from "../json.js";
import type { WorkerWriteMode } from "../policy.js";
import {
  CHECKOUT_IDENTITY_VERSION,
  checkoutIdentityError,
  checkoutMatchesProjectRoot,
  copyCheckoutIdentity,
  isCheckoutFileIdentity,
  isCheckoutIdentitySnapshot,
  type CheckoutIdentitySnapshot,
  type CheckoutResolution,
  type CheckoutResolver,
} from "../platform/checkout.js";
import type { V2WorkerAttemptState } from "./documents.js";

export {
  CHECKOUT_IDENTITY_VERSION,
  checkoutIdentityError,
  checkoutMatchesProjectRoot,
  copyCheckoutIdentity,
  isCheckoutIdentitySnapshot,
  type CheckoutIdentitySnapshot,
  type CheckoutResolution,
  type CheckoutResolver,
};

/**
 * Opaque keyed checkout reference: deterministic within one private home without exposing a path
 * or raw filesystem identity. The private path key and exact root filesystem identity are both
 * bound, so an alias or a path/inode replacement yields a different reference and cannot satisfy
 * an acknowledgement for the held owner.
 */
export function checkoutPublicRef(
  homeIdentity: string,
  checkoutKey: string,
  checkoutRootId?: string,
): string {
  return sha256HexText(
    `argos.v2.checkout\u0000${homeIdentity}\u0000${checkoutKey}\u0000${checkoutRootId ?? ""}`,
  );
}

export interface CheckoutAcknowledgementRecord {
  readonly runId: string;
  readonly attempt: string;
  readonly generation: number;
  readonly checkout: string;
  readonly acknowledgedAt: number;
  readonly mode: WorkerWriteMode;
}

export interface RunCheckoutBlockerDiagnostic {
  readonly runId: string;
  /** Present only when the blocking owner has an assigned attempt record. */
  readonly attemptId?: string;
  readonly attemptNumber?: number;
  readonly generation?: number;
  readonly checkout?: string;
}

export interface RunCheckoutRequestDiagnostic {
  readonly operationKey: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly attempt: number;
  readonly mode: WorkerWriteMode;
  readonly state: "waiting" | "held";
  readonly reason: "queue" | "capacity" | "inspection_hold";
  readonly exclusive: boolean;
  readonly checkout: string;
  /** Present only once an attempt has been assigned/admitted. */
  readonly attemptId?: string;
  readonly generation?: number;
  readonly blockingRunId?: string;
  readonly blockingAttemptId?: string;
  readonly blockingGeneration?: number;
}

export interface V2RunCheckoutDiagnostic {
  readonly enforcesReadOnly: false;
  readonly enforcesWorktreeIsolation: false;
  readonly requests: readonly RunCheckoutRequestDiagnostic[];
}

/** Validate a stored checkout snapshot, failing closed with a stable run-state error. */
export function requireCheckoutIdentity(
  value: unknown,
  label: string,
): CheckoutIdentitySnapshot {
  const issue = checkoutIdentityError(value, label);
  if (issue !== null) {
    throw new ArgosV2Error("invalid_run_state", `stored ${issue}`);
  }
  return copyCheckoutIdentity(value as CheckoutIdentitySnapshot);
}

export function sameCheckoutIdentity(
  left: CheckoutIdentitySnapshot,
  right: CheckoutIdentitySnapshot,
): boolean {
  return (
    left.version === right.version &&
    left.kind === right.kind &&
    left.key === right.key &&
    left.projectId === right.projectId &&
    left.rootId === right.rootId &&
    left.gitDir === right.gitDir &&
    left.gitDirId === right.gitDirId
  );
}

/** Canonical path key plus exact optional filesystem root identity for checkout conflicts. */
export type CheckoutConflictScope = {
  readonly checkoutKey: string;
  readonly checkoutRootId?: string;
};

/**
 * Whether two checkout scopes may address the same underlying directory or path. Equal path keys
 * always conflict (including a replaced inode at the same path); distinct paths conflict only
 * when both carry the same exact bigint root identity. A record missing a verified root identity
 * is treated conservatively as conflicting with every scope because alias freedom cannot be proved.
 */
export function checkoutScopesConflict(
  left: CheckoutConflictScope,
  right: CheckoutConflictScope,
): boolean {
  if (left.checkoutKey === right.checkoutKey) return true;
  if (left.checkoutRootId === undefined || right.checkoutRootId === undefined) return true;
  return left.checkoutRootId === right.checkoutRootId;
}

/** Root filesystem identity of a durable attempt's verified snapshot, when present. */
export function checkoutRootIdOfAttempt(attempt: {
  readonly checkout?: CheckoutIdentitySnapshot;
}): string | undefined {
  if (attempt.checkout === undefined) return undefined;
  const identity = requireCheckoutIdentity(attempt.checkout, "worker attempt checkout identity");
  return identity.rootId;
}

export function checkoutRootIdForValidation(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isCheckoutFileIdentity(value)) {
    throw new ArgosV2Error("invalid_run_state", `${label} is invalid`);
  }
  return value;
}

type CheckoutCarrier = { readonly checkout?: unknown };

/**
 * Read and validate the private checkout snapshot carried by an in-process worker attempt
 * request. Adapters never need this field; it stays a private daemon/durable record.
 */
export function requestCheckoutIdentity(request: unknown): CheckoutIdentitySnapshot | undefined {
  if (typeof request !== "object" || request === null) return undefined;
  if (!Object.prototype.hasOwnProperty.call(request, "checkout")) return undefined;
  const raw = (request as CheckoutCarrier).checkout;
  if (raw === undefined) return undefined;
  return requireCheckoutIdentity(raw, "worker attempt checkout identity");
}

export function attachCheckoutIdentity<T extends object>(
  request: T,
  identity: CheckoutIdentitySnapshot,
): T & { readonly checkout: CheckoutIdentitySnapshot } {
  return { ...request, checkout: copyCheckoutIdentity(identity) };
}

/** Whether an attempt without a versioned snapshot may still have a live historical worker. */
export function legacyAttemptPossiblyLive(attempt: V2WorkerAttemptState): boolean {
  if (attempt.checkout !== undefined) return false;
  if (attempt.cleanup === "done") return false;
  if (!attempt.crossed && attempt.handle === null) return false;
  return true;
}

export type LegacyOwnerMapping =
  | { readonly kind: "verified"; readonly key: string; readonly rootId: string }
  | {
      readonly kind: "unmappable";
      readonly fallbackKey: string;
      readonly rootId?: string;
      readonly reason: string;
    };

function canonicalDirectory(path: string): boolean {
  try {
    if (realpathSync(path) !== path) return false;
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Map one legacy live owner's old project key to the canonical checkout key only when the old
 * canonical project path still resolves to an identity containing it. Anything uncertain keeps
 * the old key for occupancy and asks the caller to raise the home-wide writer barrier.
 */
export function mapLegacyCheckoutOwner(
  attempt: Pick<V2WorkerAttemptState, "projectRoot" | "workerWriteMode">,
  resolver: CheckoutResolver,
): LegacyOwnerMapping {
  const fallbackKey = attempt.projectRoot;
  if (!canonicalDirectory(attempt.projectRoot)) {
    return { kind: "unmappable", fallbackKey, reason: "legacy project path is no longer canonical" };
  }
  let resolution: CheckoutResolution;
  try {
    resolution = resolver(attempt.projectRoot);
  } catch {
    return { kind: "unmappable", fallbackKey, reason: "legacy checkout resolver failed" };
  }
  if (!resolution.ok) {
    return { kind: "unmappable", fallbackKey, reason: resolution.code };
  }
  if (checkoutIdentityError(resolution.identity, "legacy checkout identity") !== null) {
    return { kind: "unmappable", fallbackKey, reason: "legacy checkout identity is invalid" };
  }
  if (!checkoutMatchesProjectRoot(resolution.identity, attempt.projectRoot)) {
    return { kind: "unmappable", fallbackKey, reason: "legacy checkout identity does not contain its project" };
  }
  if (resolution.identity.kind === "non-git" && attempt.workerWriteMode !== "read-only") {
    return {
      kind: "unmappable",
      fallbackKey,
      rootId: resolution.identity.rootId,
      reason: "legacy non-Git writer cannot be mapped to a Git worktree",
    };
  }
  return {
    kind: "verified",
    key: resolution.identity.key,
    rootId: resolution.identity.rootId,
  };
}

export function checkoutKeyOfAttempt(
  attempt: Pick<V2WorkerAttemptState, "checkout" | "projectRoot">,
): string {
  if (attempt.checkout === undefined) return attempt.projectRoot;
  const identity = requireCheckoutIdentity(attempt.checkout, "worker attempt checkout identity");
  if (!checkoutMatchesProjectRoot(identity, attempt.projectRoot)) {
    throw new ArgosV2Error(
      "invalid_run_state",
      "worker attempt checkout identity does not match its project root",
    );
  }
  return identity.key;
}
