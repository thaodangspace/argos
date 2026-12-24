/**
 * Argos v2 daemon lifecycle: attached clients and active work keep the owner alive; five minutes
 * with neither enters a drain serialized with admission. A drain rejects new work while letting
 * already accepted requests finish, and never cancels durable runs.
 */

import { ArgosV2Error } from "../errors.js";

export const V2_DAEMON_IDLE_EXIT_MS = 5 * 60 * 1000;

export interface DaemonClock {
  now(): number;
  setTimer?(
    callback: () => void,
    delayMs: number,
    options: { readonly background: boolean },
  ): (() => void) | undefined;
}

export type DaemonLifecycleState = "starting" | "ready" | "draining" | "stopped";
export type DaemonDrainReason = "idle" | "stop";

export interface DaemonLifecycleOptions {
  readonly clock: DaemonClock;
  readonly idleExitMs?: number;
  readonly isActiveWork: () => boolean | Promise<boolean>;
  readonly onDrain?: (reason: DaemonDrainReason) => void;
}

export class DaemonLifecycle {
  readonly #clock: DaemonClock;
  readonly #idleExitMs: number;
  readonly #isActiveWork: () => boolean | Promise<boolean>;
  readonly #onDrain: ((reason: DaemonDrainReason) => void) | undefined;
  #state: DaemonLifecycleState = "starting";
  #clients = 0;
  #inFlight = 0;
  #idleCancel: (() => void) | undefined;
  #idleDeadlineAt: number | undefined;
  #checkingIdle = false;
  #activityGeneration = 0;
  #drainWaiters: Array<() => void> = [];

  constructor(options: DaemonLifecycleOptions) {
    const idleExitMs = options.idleExitMs ?? V2_DAEMON_IDLE_EXIT_MS;
    if (!Number.isSafeInteger(idleExitMs) || idleExitMs < 0) {
      throw new ArgosV2Error("invalid_request", "idleExitMs must be a non-negative safe integer");
    }
    this.#clock = options.clock;
    this.#idleExitMs = idleExitMs;
    this.#isActiveWork = options.isActiveWork;
    this.#onDrain = options.onDrain;
  }

  get state(): DaemonLifecycleState {
    return this.#state;
  }

  get draining(): boolean {
    return this.#state === "draining";
  }

  get ready(): boolean {
    return this.#state === "ready";
  }

  get clients(): number {
    return this.#clients;
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  get idleExitMs(): number {
    return this.#idleExitMs;
  }

  get idleDeadlineAt(): number | undefined {
    return this.#idleDeadlineAt;
  }

  markReady(): void {
    if (this.#state !== "starting") return;
    this.#state = "ready";
    this.#scheduleIdleCheck();
  }

  attachClient(): () => void {
    this.#activityGeneration += 1;
    this.#clients += 1;
    this.#cancelIdleTimer();
    let detached = false;
    return (): void => {
      if (detached) return;
      detached = true;
      this.#activityGeneration += 1;
      if (this.#clients > 0) this.#clients -= 1;
      if (this.#clients === 0) this.#scheduleIdleCheck(true);
    };
  }

  /**
   * Synchronously admit one request into the lifecycle. While draining, work methods are
   * refused with `lock_unavailable`; already accepted requests keep running to completion.
   */
  beginRequest(options: { readonly work?: boolean } = {}): () => void {
    if (this.#state === "draining" && options.work === true) {
      throw new ArgosV2Error("lock_unavailable", "the daemon is draining and rejects new work");
    }
    if (this.#state === "stopped") {
      throw new ArgosV2Error("lock_unavailable", "the daemon is stopped");
    }
    this.#activityGeneration += 1;
    this.#inFlight += 1;
    this.#cancelIdleTimer();
    let finished = false;
    return (): void => {
      if (finished) return;
      finished = true;
      this.#activityGeneration += 1;
      if (this.#inFlight > 0) this.#inFlight -= 1;
      if (this.#inFlight === 0) {
        if (this.#state === "draining") this.#resolveDrainWaiters();
        if (this.#state === "ready") this.#scheduleIdleCheck(true);
      }
    };
  }

  /** Enter graceful drain immediately; used by explicit stop and by the serialized idle check. */
  beginStop(): void {
    if (this.#state === "stopped") return;
    this.#activityGeneration += 1;
    this.#state = "draining";
    this.#cancelIdleTimer();
    if (this.#inFlight === 0) this.#resolveDrainWaiters();
  }

  async checkActiveWork(): Promise<boolean> {
    try {
      return await this.#isActiveWork();
    } catch {
      // Unknown work state keeps the owner alive; the next lifecycle notification rechecks.
      return true;
    }
  }

  async checkIdle(): Promise<boolean> {
    if (this.#state !== "ready" || this.#clients > 0 || this.#inFlight > 0 || this.#checkingIdle) {
      return false;
    }
    const generation = this.#activityGeneration;
    this.#checkingIdle = true;
    let active: boolean;
    try {
      active = await this.checkActiveWork();
    } finally {
      this.#checkingIdle = false;
    }
    if (this.#state !== "ready") return false;
    if (this.#clients > 0 || this.#inFlight > 0 || this.#activityGeneration !== generation) {
      // Activity crossed the async check: a fresh full grace period starts from now.
      this.#scheduleIdleCheck(true);
      return false;
    }
    if (active) {
      this.#scheduleIdleCheck(true);
      return false;
    }
    this.#cancelIdleTimer();
    this.#state = "draining";
    this.#idleDeadlineAt = undefined;
    this.#onDrain?.("idle");
    return true;
  }

  notifyWorkChanged(): void {
    this.#activityGeneration += 1;
    if (this.#state === "ready") this.#scheduleIdleCheck(true);
  }

  whenDrained(): Promise<void> {
    if (this.#state === "draining" && this.#inFlight === 0) return Promise.resolve();
    if (this.#state === "stopped") return Promise.resolve();
    return new Promise<void>((resolveWait) => {
      this.#drainWaiters.push(resolveWait);
    });
  }

  close(): void {
    this.#activityGeneration += 1;
    this.#state = "stopped";
    this.#cancelIdleTimer();
    this.#resolveDrainWaiters();
  }

  #resolveDrainWaiters(): void {
    const waiters = this.#drainWaiters;
    this.#drainWaiters = [];
    for (const waiter of waiters) waiter();
  }

  #cancelIdleTimer(): void {
    this.#idleDeadlineAt = undefined;
    if (this.#idleCancel !== undefined) {
      const cancel = this.#idleCancel;
      this.#idleCancel = undefined;
      try {
        cancel();
      } catch {
        // The clock may already have fired the timer.
      }
    }
  }

  #scheduleIdleCheck(reset = false): void {
    if (this.#state !== "ready" || this.#clients > 0 || this.#inFlight > 0) {
      return;
    }
    if (reset) this.#cancelIdleTimer();
    if (this.#checkingIdle) return;
    if (this.#idleCancel !== undefined) return;
    if (this.#idleExitMs === 0) {
      // Zero only exists for deterministic tests: check on a later turn, not inside a request.
      this.#idleDeadlineAt = this.#clock.now();
      this.#idleCancel = this.#armTimer(() => {
        this.#idleCancel = undefined;
        this.#idleDeadlineAt = undefined;
        void this.checkIdle();
      }, 0);
      return;
    }
    this.#idleDeadlineAt = this.#clock.now() + this.#idleExitMs;
    this.#idleCancel = this.#armTimer(() => {
      this.#idleCancel = undefined;
      this.#idleDeadlineAt = undefined;
      void this.checkIdle();
    }, this.#idleExitMs);
  }

  #armTimer(callback: () => void, delayMs: number): () => void {
    if (this.#clock.setTimer !== undefined) {
      const cancel = this.#clock.setTimer(callback, delayMs, { background: true });
      return cancel ?? (() => undefined);
    }
    const timer = setTimeout(callback, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }
}
