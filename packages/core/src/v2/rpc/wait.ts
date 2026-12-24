/**
 * Explicit `run.wait` handler with durable state plus host wake notifications.
 *
 * One server call waits at most `V2_RUN_WAIT_MAX_SLICE_MS`; the CLI loops with its own absolute
 * timeout and never cancels the run. The subscription is registered before the atomic snapshot is
 * read, so a transition that commits during the read is delivered as a catch-up wake rather than
 * lost: the snapshot carries state, high-water cursor and pending gates together, and every later
 * transition wakes the loop to re-read. Terminal, suspended and (with `gate-or-terminal`) pending
 * gate states return immediately; a completed run is the only result that carries the terminal
 * value.
 */

import { ArgosV2Error } from "../errors.js";
import type { GateDocumentValue } from "../durable/documents.js";
import {
  RunWaitParamsSchema,
  RunWaitResultSchema,
  V2_RUN_WAIT_MAX_SLICE_MS,
  parseStrictResult,
  type RunWaitResult,
} from "./protocol.js";
import type { V2RunRpcHost } from "./runs.js";
import {
  buildRunWaitResult,
  gateSummaryFromDocument,
  isTerminalRunStatus,
} from "./summary.js";
import type { GateSummary } from "./protocol.js";
import type { RunStateEnvelope } from "../contracts.js";

export interface WaitRunOptions {
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

interface WaitSnapshot {
  readonly state: RunStateEnvelope;
  readonly pendingGates: GateSummary[];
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

function gateSummaries(gates: readonly GateDocumentValue[]): GateSummary[] {
  return gates.map(gateSummaryFromDocument);
}

async function readWaitSnapshot(
  host: V2RunRpcHost,
  runId: string,
): Promise<WaitSnapshot | undefined> {
  if (host.inspectRun !== undefined) {
    const inspection = await host.inspectRun(runId);
    if (inspection.state === undefined && inspection.run === undefined) return undefined;
    if (inspection.state === undefined) {
      throw new ArgosV2Error("invalid_run_state", "the run has no workflow state");
    }
    return {
      state: inspection.state,
      pendingGates: gateSummaries(inspection.gates),
    };
  }
  if (host.getRunState === undefined) {
    throw new ArgosV2Error("method_not_allowed", "this daemon host cannot wait on runs");
  }
  const state = await host.getRunState(runId);
  if (state === undefined) return undefined;
  const gates = host.listRunGates === undefined ? [] : await host.listRunGates(runId);
  return {
    state,
    pendingGates: gateSummaries(gates),
  };
}

/** Wait once up to the bounded slice for a matching state using durable reads and host wakeups. */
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
  const until = parsed.until ?? "terminal";
  if (host.inspectRun === undefined && host.getRunState === undefined) {
    throw new ArgosV2Error("method_not_allowed", "this daemon host cannot wait on runs");
  }
  const now = options.now ?? (() => Date.now());
  const timeoutMs = Math.min(parsed.timeoutMs, V2_RUN_WAIT_MAX_SLICE_MS);
  const deadline = now() + timeoutMs;
  const hasSubscribe = typeof host.subscribeWork === "function";
  let woken = false;
  let wakeResolve: (() => void) | undefined;
  // Register the subscription before reading any state: a transition committed while the atomic
  // snapshot is being read sets `woken` and the loop re-reads instead of sleeping past it.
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
      const snapshot = await readWaitSnapshot(host, parsed.runId);
      if (snapshot === undefined) {
        throw new ArgosV2Error("run_unknown", "no run has that id", { runId: parsed.runId });
      }
      const { state, pendingGates } = snapshot;
      const matched =
        isTerminalRunStatus(state.status) ||
        state.status === "suspended" ||
        (until === "gate-or-terminal" && pendingGates.some((gate) => gate.status === "pending"));
      const buildResult = (): RunWaitResult =>
        parseStrictResult(
          RunWaitResultSchema,
          buildRunWaitResult(
            state,
            until === "gate-or-terminal" || state.status === "suspended"
              ? { pendingGates }
              : {},
          ),
          "internal_error",
          "run.wait result",
        );
      if (matched) return buildResult();
      const remaining = deadline - now();
      if (remaining <= 0) return buildResult();
      if (woken) continue;
      await waitForWake(remaining);
    }
  } finally {
    unsubscribe?.();
  }
}
