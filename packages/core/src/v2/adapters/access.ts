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
import type { WorkerWriteMode } from "../policy.js";
import type { WorkerAdapterCapabilities } from "./port.js";

export type SharedWorkerAccessMode =
  | "enforced-read-only"
  | "serialized-read-only"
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
