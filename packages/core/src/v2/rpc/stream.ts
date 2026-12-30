/**
 * Server-side streaming `events.watch` handler and bounded subscriber queue.
 *
 * The watch reads the run's public atomic snapshot (state cursor, history projection, gates and
 * retained events) and streams committed event envelopes strictly after the requested cursor, or
 * an explicit fresh snapshot when asked. Each connection has a bounded in-memory frame queue and a
 * slow peer is detached instead of blocking durable commits; the durable event window is bounded
 * independently and an expired cursor is refused with `cursor_expired`.
 */

import type { EventEnvelope, RunStateEnvelope } from "../contracts.js";
import {
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  type EventEnvelope as EventEnvelopeType,
} from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import type { GateDocumentValue, V2HistoryDocumentValue } from "../durable/documents.js";
import type { V2RunCheckoutDiagnostic } from "../durable/checkout.js";
import { selectEventWindow } from "../durable/events.js";
import {
  EventsWatchParamsSchema,
  WatchEndResultSchema,
  WatchSnapshotResultSchema,
  parseStrictResult,
  type WatchFrame,
} from "./protocol.js";
import type { V2RunRpcHost } from "./runs.js";
import { buildRunDetail, isTerminalRunStatus, type RunSummarySource } from "./summary.js";
import type { RunDetail } from "./protocol.js";

export const V2_WATCH_QUEUE_LIMIT = 32;
export const V2_WATCH_QUEUE_STALL_MS = 2_000;

export interface V2WatchRpcHost extends V2RunRpcHost {
  inspectRun?(runId: string): Promise<{
    readonly run: RunSummarySource | undefined;
    readonly history: V2HistoryDocumentValue | undefined;
    readonly state: RunStateEnvelope | undefined;
    readonly gates: GateDocumentValue[];
    readonly events?: EventEnvelopeType[];
    readonly checkout?: V2RunCheckoutDiagnostic;
  }>;
  getEvents?(runId: string): Promise<EventEnvelopeType[]>;
  listRunGates?(runId: string): Promise<GateDocumentValue[]>;
}

interface WatchSnapshot {
  readonly run: RunSummarySource | undefined;
  readonly history: V2HistoryDocumentValue | undefined;
  readonly state: RunStateEnvelope | undefined;
  readonly gates: GateDocumentValue[];
  readonly events: EventEnvelopeType[];
  readonly checkout?: V2RunCheckoutDiagnostic;
}

function sourceFromState(state: RunStateEnvelope): RunSummarySource {
  return {
    runId: state.runId,
    status: state.status,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    suspensionReason: state.suspensionReason,
  };
}

async function readWatchSnapshot(
  host: V2WatchRpcHost,
  runId: string,
): Promise<WatchSnapshot | undefined> {
  if (host.inspectRun !== undefined) {
    const inspection = await host.inspectRun(runId);
    if (inspection.state === undefined && inspection.run === undefined) return undefined;
    let events = inspection.events;
    if (events === undefined && host.getEvents !== undefined) {
      events = await host.getEvents(runId);
    }
    return {
      run: inspection.run,
      history: inspection.history,
      state: inspection.state,
      gates: inspection.gates,
      events: events ?? [],
      ...(inspection.checkout === undefined ? {} : { checkout: inspection.checkout }),
    };
  }
  if (host.getRunState === undefined) return undefined;
  const state = await host.getRunState(runId);
  if (state === undefined) return undefined;
  const gates = host.listRunGates === undefined ? [] : await host.listRunGates(runId);
  const events = host.getEvents === undefined ? [] : await host.getEvents(runId);
  return { run: undefined, history: undefined, state, gates, events };
}

export interface WatchStreamOptions {
  readonly signal?: AbortSignal;
  readonly emit: (frame: WatchFrame) => Promise<boolean> | boolean;
  readonly onDetach?: () => void;
  readonly queueLimit?: number;
  readonly stallMs?: number;
}

/** Bounded frame queue with a single asynchronous writer and explicit slow-peer detachment. */
export class BoundedWatchQueue {
  readonly #items: WatchFrame[] = [];
  readonly #emit: (frame: WatchFrame) => Promise<boolean> | boolean;
  readonly #limit: number;
  readonly #stallMs: number;
  readonly #onDetach: (() => void) | undefined;
  readonly #roomWaiters = new Set<() => void>();
  readonly #drainWaiters = new Set<() => void>();
  #pumping = false;
  #closed = false;
  #detached = false;

  constructor(options: {
    readonly limit: number;
    readonly stallMs: number;
    readonly emit: (frame: WatchFrame) => Promise<boolean> | boolean;
    readonly onDetach?: () => void;
  }) {
    this.#limit = Math.max(1, options.limit);
    this.#stallMs = Math.max(1, options.stallMs);
    this.#emit = options.emit;
    this.#onDetach = options.onDetach;
  }

  get detached(): boolean {
    return this.#detached;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get size(): number {
    return this.#items.length;
  }

  #releaseRoom(): void {
    for (const notify of [...this.#roomWaiters]) {
      this.#roomWaiters.delete(notify);
      notify();
    }
  }

  #releaseDrain(): void {
    if (this.#items.length > 0 || this.#pumping) return;
    for (const notify of [...this.#drainWaiters]) {
      this.#drainWaiters.delete(notify);
      notify();
    }
  }

  detach(): void {
    if (this.#detached) return;
    this.#detached = true;
    this.#closed = true;
    this.#items.length = 0;
    this.#releaseRoom();
    this.#releaseDrain();
    this.#onDetach?.();
  }

  close(): void {
    this.#closed = true;
    this.#releaseRoom();
    this.#releaseDrain();
  }

  /** Enqueue one frame, waiting for bounded capacity; a stalled writer detaches the peer. */
  async enqueue(frame: WatchFrame): Promise<boolean> {
    if (this.#closed || this.#detached) return false;
    while (this.#items.length >= this.#limit) {
      if (this.#closed || this.#detached) return false;
      const room = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          this.#roomWaiters.delete(onRoom);
          resolve(false);
        }, this.#stallMs);
        timer.unref?.();
        const onRoom = (): void => {
          clearTimeout(timer);
          resolve(!this.#closed && !this.#detached);
        };
        this.#roomWaiters.add(onRoom);
      });
      if (!room) {
        this.detach();
        return false;
      }
    }
    this.#items.push(frame);
    void this.#pump();
    return true;
  }

  async #pump(): Promise<void> {
    if (this.#pumping || this.#closed || this.#detached) return;
    this.#pumping = true;
    try {
      while (this.#items.length > 0 && !this.#closed && !this.#detached) {
        const frame = this.#items.shift() as WatchFrame;
        this.#releaseRoom();
        let ok = false;
        try {
          ok = await this.#emit(frame);
        } catch {
          ok = false;
        }
        if (!ok) {
          this.detach();
          return;
        }
      }
    } finally {
      this.#pumping = false;
      this.#releaseRoom();
      this.#releaseDrain();
    }
  }

  async flush(): Promise<void> {
    if (this.#items.length === 0 && !this.#pumping) return;
    await new Promise<void>((resolve) => {
      if (this.#items.length === 0 && !this.#pumping) {
        resolve();
        return;
      }
      this.#drainWaiters.add(resolve);
    });
  }
}

function endFrame(state: RunStateEnvelope): WatchFrame {
  return parseStrictResult(
    WatchEndResultSchema,
    {
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "watch_end",
      runId: state.runId,
      status: state.status,
      cursor: state.cursor,
      terminal: isTerminalRunStatus(state.status),
    },
    "internal_error",
    "watch end frame",
  );
}

function snapshotFrame(
  source: RunSummarySource,
  state: RunStateEnvelope,
  history: V2HistoryDocumentValue | undefined,
  gates: readonly GateDocumentValue[],
  checkout: V2RunCheckoutDiagnostic | undefined,
  now: number,
): WatchFrame {
  const detail: RunDetail = buildRunDetail(source, state, history, gates, checkout, now);
  return parseStrictResult(
    WatchSnapshotResultSchema,
    {
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "snapshot",
      run: detail,
    },
    "internal_error",
    "watch snapshot frame",
  );
}

/** Stream retained events (or one fresh snapshot) and follow committed transitions. */
export async function streamRunWatch(
  host: V2WatchRpcHost,
  params: unknown,
  options: WatchStreamOptions,
): Promise<void> {
  const parsed = parseStrictResult(EventsWatchParamsSchema, params, "invalid_params", "events.watch params");
  if (host.inspectRun === undefined && host.getRunState === undefined) {
    throw new ArgosV2Error("method_not_allowed", "this daemon host cannot watch runs");
  }
  const signal = options.signal;
  const emit = async (frame: WatchFrame): Promise<boolean> => {
    if (signal?.aborted === true) return false;
    return await options.emit(frame);
  };

  let notified = false;
  let wakeResolve: (() => void) | undefined;
  const unsubscribe =
    host.subscribeWork === undefined
      ? undefined
      : host.subscribeWork(() => {
          notified = true;
          const resolveWake = wakeResolve;
          wakeResolve = undefined;
          resolveWake?.();
        });

  const waitForWake = (): Promise<void> => {
    if (signal?.aborted === true) return Promise.resolve();
    return new Promise<void>((resolveWake) => {
      const finish = (): void => {
        signal?.removeEventListener("abort", finish);
        if (wakeResolve === finish) wakeResolve = undefined;
        resolveWake();
      };
      wakeResolve = finish;
      signal?.addEventListener("abort", finish, { once: true });
      if (notified || signal?.aborted === true) finish();
    });
  };

  try {
    const initial = await readWatchSnapshot(host, parsed.runId);
    if (initial === undefined || (initial.state === undefined && initial.run === undefined)) {
      throw new ArgosV2Error("run_unknown", "no run has that id", { runId: parsed.runId });
    }
    if (initial.state === undefined) {
      throw new ArgosV2Error("invalid_run_state", "the run has no workflow state");
    }
    const state = initial.state;
    const source = initial.run ?? sourceFromState(state);
    let cursor = state.cursor;

    if (parsed.snapshot === true) {
      const ok = await emit(
        snapshotFrame(
          source,
          state,
          initial.history,
          initial.gates,
          initial.checkout,
          host.now?.() ?? Date.now(),
        ),
      );
      if (!ok) return;
    } else {
      const selection = selectEventWindow(initial.events, state.cursor, parsed.after);
      if (selection.kind === "expired") {
        throw new ArgosV2Error(
          "cursor_expired",
          "the requested event cursor is older than the retained event window; request a fresh snapshot",
          { runId: parsed.runId },
        );
      }
      for (const event of selection.events) {
        const ok = await emit(event);
        if (!ok) return;
        cursor = event.cursor;
      }
      if (parsed.after !== undefined) cursor = Math.max(parsed.after, cursor);
      else if (selection.events.length === 0) cursor = state.cursor;
    }

    if (isTerminalRunStatus(state.status)) {
      await emit(endFrame(state));
      return;
    }

    const queue = new BoundedWatchQueue({
      limit: options.queueLimit ?? V2_WATCH_QUEUE_LIMIT,
      stallMs: options.stallMs ?? V2_WATCH_QUEUE_STALL_MS,
      emit,
      ...(options.onDetach === undefined ? {} : { onDetach: options.onDetach }),
    });
    let stopped = false;
    let ended = false;

    const syncOnce = async (): Promise<void> => {
      const snapshot = await readWatchSnapshot(host, parsed.runId);
      if (snapshot === undefined || snapshot.state === undefined) {
        throw new ArgosV2Error("run_unknown", "no run has that id", { runId: parsed.runId });
      }
      const latest = snapshot.state;
      const selection = selectEventWindow(snapshot.events, latest.cursor, cursor);
      if (selection.kind === "expired") {
        throw new ArgosV2Error(
          "cursor_expired",
          "the event cursor expired while streaming; request a fresh snapshot",
          { runId: parsed.runId },
        );
      }
      for (const event of selection.events) {
        if (signal?.aborted === true || queue.closed) {
          stopped = true;
          return;
        }
        const ok = await queue.enqueue(event);
        if (!ok) {
          stopped = true;
          return;
        }
        cursor = event.cursor;
      }
      if (isTerminalRunStatus(latest.status)) {
        const ok = await queue.enqueue(endFrame(latest));
        if (!ok) {
          stopped = true;
          return;
        }
        await queue.flush();
        ended = true;
        stopped = true;
      }
    };

    try {
      for (;;) {
        if (stopped || queue.closed || signal?.aborted === true) break;
        if (notified) {
          notified = false;
          await syncOnce();
          continue;
        }
        await waitForWake();
      }
    } finally {
      if (!ended) queue.close();
    }
  } finally {
    unsubscribe?.();
  }
}
