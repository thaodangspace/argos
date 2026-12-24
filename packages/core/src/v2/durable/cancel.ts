/**
 * Durable launch/cancellation serialization and post-fence worker reconciliation.
 *
 * Authorization + crossing commit + adapter launch invocation all run inside one per-run
 * serializer, and cancellation commits its durable fence through the same serializer. Therefore a
 * launch cannot begin after the cancellation fence commits, while an already-invoked launch is
 * considered in flight and reconciled afterwards. Reconciliation is best effort and always records
 * unresolved cleanup explicitly; cancellation never claims a remote rollback.
 */

import type { WorkerAttemptAdapter, WorkerAttemptIdentity } from "../adapters/port.js";
import type { RunDocumentValue, V2HistoryDocumentValue, V2WorkerAttemptState } from "./documents.js";
import {
  reconcileWorkerCleanup,
  type ReconcileWorkerCleanupResult,
  type WorkerAttemptEnvironment,
} from "./worker.js";

/** Per-run async serializer shared by dispatch launch initiation and cancellation fences. */
export class RunLaunchFence {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let releaseCurrent: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(
      () => current,
      () => current,
    );
    this.#tails.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      releaseCurrent?.();
      if (this.#tails.get(key) === tail) {
        this.#tails.delete(key);
      }
    }
  }
}

export interface CancelReconcileInput {
  readonly environment: WorkerAttemptEnvironment;
  readonly runId: string;
  readonly adapterFor: (executor: string) => WorkerAttemptAdapter | undefined;
  readonly requestFor: (
    run: RunDocumentValue,
    history: V2HistoryDocumentValue,
    attempt: V2WorkerAttemptState,
  ) => WorkerAttemptIdentity | null;
  readonly withLaunchFence: <T>(runId: string, fn: () => Promise<T>) => Promise<T>;
  readonly isLaunchInFlight?: (launchId: string) => boolean;
}

/**
 * Reconcile every crossed or identified worker attempt after the cancellation fence committed.
 * A proved absence is recorded as cleaned; ambiguity, missing adapter or cleanup refusal is
 * recorded as an unresolved worker without changing the terminal cancelled status.
 */
export async function reconcileCancelledRun(
  input: CancelReconcileInput,
): Promise<ReconcileWorkerCleanupResult> {
  return await reconcileWorkerCleanup({
    environment: input.environment,
    runId: input.runId,
    adapterFor: input.adapterFor,
    requestFor: input.requestFor,
    includeActive: true,
    withLaunchFence: input.withLaunchFence,
    ...(input.isLaunchInFlight === undefined ? {} : { isLaunchInFlight: input.isLaunchInFlight }),
  });
}
