/**
 * Explicit terminal-only `run.wait` handler with durable state plus host wake notifications.
 *
 * One server call waits at most `V2_RUN_WAIT_MAX_SLICE_MS`; the CLI loops with its own absolute
 * timeout and never cancels the run. Durable state is always read first (after subscribing to
 * host work changes, so a concurrent transition cannot be lost); a completed run is the only
 * result that carries the terminal value.
 */

import { ArgosV2Error } from "../errors.js";
import {
  RunWaitParamsSchema,
  RunWaitResultSchema,
  V2_RUN_WAIT_MAX_SLICE_MS,
  parseStrictResult,
  type RunWaitResult,
} from "./protocol.js";
import type { V2RunRpcHost } from "./runs.js";
import { buildRunWaitResult, isTerminalRunStatus } from "./summary.js";

export interface WaitRunOptions {
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

function sleepFallback(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolveSleep, rejectSleep) => {
    let settled = false;
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error === undefined) resolveSleep();
      else rejectSleep(error);
    };
    const onAbort = (): void => {
      finish(new ArgosV2Error("daemon_unavailable", "the run wait was interrupted"));
    };
    const timer = setTimeout(() => finish(), Math.max(1, ms));
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Wait once up to the bounded slice for a terminal state using durable reads and host wakeups. */
export async function waitForRunTerminal(
  host: V2RunRpcHost,
  params: unknown,
  options: WaitRunOptions = {},
): Promise<RunWaitResult> {
  const parsed = parseStrictResult(
    RunWaitParamsSchema,
    params,
    "invalid_params",
    "run.wait params",
  );
  if (host.getRunState === undefined) {
    throw new ArgosV2Error("method_not_allowed", "this daemon host cannot wait on runs");
  }
  const getRunState = host.getRunState.bind(host);
  const now = options.now ?? (() => Date.now());
  const timeoutMs = Math.min(parsed.timeoutMs, V2_RUN_WAIT_MAX_SLICE_MS);
  const deadline = now() + timeoutMs;
  const hasSubscribe = typeof host.subscribeWork === "function";
  let woken = false;
  let wakeResolve: (() => void) | undefined;
  const unsubscribe =
    host.subscribeWork === undefined
      ? undefined
      : host.subscribeWork(() => {
          woken = true;
          const resolveWake = wakeResolve;
          wakeResolve = undefined;
          resolveWake?.();
        });

  const waitForWake = (waitMs: number): Promise<void> => {
    if (options.signal?.aborted === true) {
      return Promise.reject(new ArgosV2Error("daemon_unavailable", "the run wait was interrupted"));
    }
    if (!hasSubscribe) return sleepFallback(Math.min(waitMs, 50), options.signal);
    return new Promise<void>((resolveWake, rejectWake) => {
      let settled = false;
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        if (wakeResolve === onNotify) wakeResolve = undefined;
        if (error === undefined) resolveWake();
        else rejectWake(error);
      };
      const onNotify = (): void => finish();
      const onAbort = (): void => {
        finish(new ArgosV2Error("daemon_unavailable", "the run wait was interrupted"));
      };
      wakeResolve = onNotify;
      const timer = setTimeout(() => finish(), Math.max(1, waitMs));
      timer.unref?.();
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  try {
    for (;;) {
      if (options.signal?.aborted === true) {
        throw new ArgosV2Error("daemon_unavailable", "the run wait was interrupted");
      }
      woken = false;
      const state = await getRunState(parsed.runId);
      if (state === undefined) {
        throw new ArgosV2Error("run_unknown", "no run has that id", { runId: parsed.runId });
      }
      if (isTerminalRunStatus(state.status)) {
        return parseStrictResult(
          RunWaitResultSchema,
          buildRunWaitResult(state),
          "internal_error",
          "run.wait result",
        );
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        return parseStrictResult(
          RunWaitResultSchema,
          buildRunWaitResult(state),
          "internal_error",
          "run.wait result",
        );
      }
      if (woken) continue;
      await waitForWake(remaining);
    }
  } finally {
    unsubscribe?.();
  }
}
