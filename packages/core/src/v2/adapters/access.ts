/**
 * Shared-checkout worker access decisions for Argos v2 parallel execution.
 *
 * A Git worktree or a role name never enforces read-only access. Concurrent branches on the same
 * checkout therefore require an executor that explicitly enforces read-only access; a trusted
 * read-only intent from an executor that does not enforce it may only run serialized (one active
 * worker at a time). `isolated-worktree` requires a verified per-branch checkout, which this
 * release does not provision, so shared writable branch work is refused before any launch.
 */

import type { V2ErrorCode } from "../errors.js";
import { resolveCallWorkerWriteMode, type WorkerWriteMode } from "../policy.js";
import type { WorkerAdapterCapabilities } from "./port.js";

export type SharedWorkerAccessMode =
  | "enforced-read-only"
  | "serialized-read-only"
  | "exclusive-writer"
  | "isolated-worktree";

export type SharedWorkerAccessDecision =
  | {
      readonly ok: true;
      readonly mode: SharedWorkerAccessMode;
      /** Maximum concurrent active workers this decision permits on the shared checkout. */
      readonly maxConcurrentWorkers: number;
    }
  | { readonly ok: false; readonly code: V2ErrorCode; readonly message: string };

export interface SharedWorkerAccessInput {
  readonly workerWriteMode: WorkerWriteMode;
  /** Executor capabilities; absent for a legacy execute-only port with no capability report. */
  readonly capabilities?: Pick<
    WorkerAdapterCapabilities,
    "enforcesReadOnly" | "enforcesWorktreeIsolation" | "accessModes"
  >;
  /** True for a parallel branch operation sharing the run's checkout. */
  readonly branchConcurrent: boolean;
  /** True only when a verified per-branch checkout exists for this worker. */
  readonly verifiedCheckout: boolean;
  /** Frozen per-run concurrent worker ceiling from the effective policy limits. */
  readonly maxConcurrentWorkersPerRun: number;
}

function refuse(code: V2ErrorCode, message: string): SharedWorkerAccessDecision {
  return { ok: false, code, message };
}

/**
 * Decide whether one frozen worker command may run on the shared checkout, and how many active
 * workers it permits. The decision is pure and is re-evaluated at the dispatch boundary.
 */
export function decideSharedWorkerAccess(
  input: SharedWorkerAccessInput,
): SharedWorkerAccessDecision {
  const limit = Math.max(1, Math.floor(input.maxConcurrentWorkersPerRun));
  if (
    input.capabilities !== undefined &&
    (!Array.isArray(input.capabilities.accessModes) ||
      input.capabilities.accessModes.some((mode) => typeof mode !== "string"))
  ) {
    return refuse(
      "write_mode_unsupported",
      "worker adapter does not report a valid access mode capability",
    );
  }
  if (input.workerWriteMode === "read-only") {
    if (input.capabilities !== undefined && !input.capabilities.accessModes.includes("read-only")) {
      return refuse(
        "write_mode_unsupported",
        "worker adapter does not accept the read-only access mode",
      );
    }
    if (input.capabilities?.enforcesReadOnly === true) {
      return {
        ok: true,
        mode: "enforced-read-only",
        maxConcurrentWorkers: input.branchConcurrent ? limit : limit,
      };
    }
    if (input.branchConcurrent) {
      return {
        ok: true,
        mode: "serialized-read-only",
        maxConcurrentWorkers: 1,
      };
    }
    return {
      ok: true,
      mode: "serialized-read-only",
      maxConcurrentWorkers: limit,
    };
  }
  if (input.workerWriteMode === "shared-checkout") {
    if (input.capabilities !== undefined && !input.capabilities.accessModes.includes("shared-checkout")) {
      return refuse(
        "write_mode_unsupported",
        "worker adapter does not accept the shared-checkout access mode",
      );
    }
    return {
      ok: true,
      mode: "exclusive-writer",
      maxConcurrentWorkers: 1,
    };
  }
  if (input.workerWriteMode === "isolated-worktree") {
    if (input.capabilities !== undefined && !input.capabilities.accessModes.includes("isolated-worktree")) {
      return refuse(
        "write_mode_unsupported",
        "worker adapter does not accept the isolated-worktree access mode",
      );
    }
    if (input.branchConcurrent && !input.verifiedCheckout) {
      return refuse(
        "write_mode_unsupported",
        "isolated-worktree parallel work requires a verified per-branch checkout",
      );
    }
    if (
      input.branchConcurrent &&
      input.capabilities !== undefined &&
      input.capabilities.enforcesWorktreeIsolation !== true
    ) {
      return refuse(
        "write_mode_unsupported",
        "worker adapter does not enforce per-branch worktree isolation",
      );
    }
    if (input.capabilities !== undefined && input.branchConcurrent && input.verifiedCheckout) {
      return {
        ok: true,
        mode: "isolated-worktree",
        maxConcurrentWorkers: limit,
      };
    }
    // Sequential legacy execution keeps its prior trusted-worker behavior; no branch is sharing
    // the checkout concurrently. Attempt adapters without the access mode were refused above.
    return {
      ok: true,
      mode: input.verifiedCheckout ? "isolated-worktree" : "serialized-read-only",
      maxConcurrentWorkers: limit,
    };
  }
  return refuse("write_mode_unsupported", "worker write mode is not supported");
}

export interface ResolveWorkerAccessInput {
  /** Normalized per-call write intent (omitted already normalized to read-only). */
  readonly callWriteMode: unknown;
  /** Frozen operator workers.write grant from the admitted policy snapshot. */
  readonly frozenWorkerWriteGrant: unknown;
  /** Current operator workers.write grant, reloaded for this boundary. */
  readonly currentWorkerWriteGrant: unknown;
  /** Executor capabilities; absent for a legacy execute-only port with no capability report. */
  readonly capabilities?: Pick<
    WorkerAdapterCapabilities,
    "enforcesReadOnly" | "enforcesWorktreeIsolation" | "accessModes"
  >;
  /** True for a parallel branch operation sharing the run's checkout. */
  readonly branchConcurrent: boolean;
  /** True only when a verified per-branch checkout exists for this worker. */
  readonly verifiedCheckout: boolean;
  /** Frozen per-run concurrent worker ceiling from the effective policy limits. */
  readonly maxConcurrentWorkersPerRun: number;
}

export type ResolveWorkerAccessDecision =
  | {
      readonly ok: true;
      readonly workerWriteMode: WorkerWriteMode;
      readonly mode: SharedWorkerAccessMode;
      readonly maxConcurrentWorkers: number;
      readonly exclusiveCheckout: boolean;
    }
  | {
      readonly ok: false;
      readonly code: V2ErrorCode;
      readonly message: string;
      readonly stage: "policy" | "capability";
      readonly deniedBy?: "call" | "frozen" | "current";
    };

/**
 * One per-call resolver at every dispatch/execution boundary: authorize the normalized call
 * intent against the frozen and current operator grants, then check adapter capabilities. Never
 * infer access from a role, prompt or parallel group.
 */
export function resolveWorkerAccess(input: ResolveWorkerAccessInput): ResolveWorkerAccessDecision {
  const policyDecision = resolveCallWorkerWriteMode(
    input.callWriteMode,
    input.frozenWorkerWriteGrant,
    input.currentWorkerWriteGrant,
  );
  if (!policyDecision.ok) {
    return {
      ok: false,
      code: policyDecision.code,
      message: policyDecision.message,
      stage: "policy",
      deniedBy: policyDecision.deniedBy,
    };
  }
  const access = decideSharedWorkerAccess({
    workerWriteMode: policyDecision.workerWriteMode,
    ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
    branchConcurrent: input.branchConcurrent,
    verifiedCheckout: input.verifiedCheckout,
    maxConcurrentWorkersPerRun: input.maxConcurrentWorkersPerRun,
  });
  if (!access.ok) {
    return {
      ok: false,
      code: access.code,
      message: access.message,
      stage: "capability",
    };
  }
  return {
    ok: true,
    workerWriteMode: policyDecision.workerWriteMode,
    mode: access.mode,
    maxConcurrentWorkers: access.maxConcurrentWorkers,
    exclusiveCheckout: access.mode !== "enforced-read-only",
  };
}
