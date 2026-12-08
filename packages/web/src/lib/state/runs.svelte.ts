/** The live run list: SSE supplies the full list on connect and reconnect, then sends deltas. */

import type { RunSummary } from "@thaodangspace/argos-core/rpc/contracts";
import type { PanelError } from "@thaodangspace/argos-core/view";

import { toApiError, type ArgosApi } from "../api.js";
import { subscribeEvents, type EventStatus, type EventSubscription } from "../events.js";
import { mergeRun, replaceRuns } from "./reducers.js";

export const SNAPSHOT_GRACE_MS = 5_000;
const FALLBACK_RETRY_MS = 10_000;

type SnapshotWait = { timer?: ReturnType<typeof setTimeout> };

export class RunsStore {
  runs = $state<RunSummary[]>([]);
  status = $state<EventStatus>("connecting");
  error = $state<PanelError | null>(null);
  loading = $state(false);
  /** The first successful read happened: the empty state is real, not "not loaded yet". */
  loaded = $state(false);

  #subscription: EventSubscription | undefined;
  #snapshotWait: SnapshotWait | undefined;
  #pendingRead: { streamed: Map<string, RunSummary> } | undefined;

  applySnapshot(runs: readonly RunSummary[]): void {
    this.runs = replaceRuns(runs);
    this.loaded = true;
    this.error = null;
  }

  applyRun(run: RunSummary): void {
    this.#pendingRead?.streamed.set(run.id, run);
    this.runs = mergeRun(this.runs, run);
  }

  /** An explicit refresh (e.g. after a mutation) still reads through HTTP. */
  async load(api: ArgosApi): Promise<void> {
    await this.#readRuns(api);
  }

  /** False only for a current read that failed and can be retried. */
  async #readRuns(api: ArgosApi): Promise<boolean> {
    const pending = { streamed: new Map<string, RunSummary>() };
    this.#pendingRead = pending;
    this.loading = true;
    try {
      const runs = await api.listRuns();
      if (this.#pendingRead !== pending) return true;
      // Keep deltas that arrived in flight, while letting HTTP fill in the rest of the list.
      if (pending.streamed.size === 0) {
        this.applySnapshot(runs);
      } else {
        const merged = new Map(runs.map((run) => [run.id, run]));
        for (const [id, run] of pending.streamed) merged.set(id, run);
        this.applySnapshot([...merged.values()]);
      }
      return true;
    } catch (error) {
      if (this.#pendingRead !== pending) return true;
      const failure = toApiError(error);
      this.error = { code: failure.code, message: failure.message };
      return false;
    } finally {
      if (this.#pendingRead === pending) this.#discardRead();
    }
  }

  #discardRead(): void {
    this.#pendingRead = undefined;
    this.loading = false;
  }

  #waitForSnapshot(api: ArgosApi): void {
    if (this.#snapshotWait !== undefined) return;
    const wait: SnapshotWait = {};
    this.#snapshotWait = wait;
    const schedule = (delayMs: number): void => {
      wait.timer = setTimeout(async () => {
        delete wait.timer;
        if (this.#snapshotWait !== wait) return;
        const settled = await this.#readRuns(api);
        // A successful fallback is enough. On failure, retry so a restarted server's HTTP 401
        // can still trigger the normal session reload (EventSource does not expose HTTP status).
        if (!settled && this.#snapshotWait === wait) schedule(FALLBACK_RETRY_MS);
      }, delayMs);
    };
    schedule(SNAPSHOT_GRACE_MS);
  }

  #cancelSnapshotWait(): void {
    clearTimeout(this.#snapshotWait?.timer);
    this.#snapshotWait = undefined;
  }

  /** Start one stream; don't read over HTTP unless its snapshot fails to arrive. Idempotent. */
  start(api: ArgosApi): void {
    if (this.#subscription !== undefined) return;
    this.status = "connecting";
    this.#waitForSnapshot(api);
    this.#subscription = subscribeEvents({
      onSnapshot: (runs) => {
        this.#cancelSnapshotWait();
        this.#discardRead();
        this.applySnapshot(runs);
      },
      onRun: (run) => {
        this.applyRun(run);
      },
      onStatus: (status) => {
        this.status = status;
        if (status === "reconnecting") this.#waitForSnapshot(api);
      },
    });
  }

  stop(): void {
    this.#cancelSnapshotWait();
    this.#discardRead();
    this.#subscription?.close();
    this.#subscription = undefined;
  }
}
