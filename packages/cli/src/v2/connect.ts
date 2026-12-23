/**
 * Single auto-start Argos v2 daemon client for future `run`/gate commands.
 *
 * `ensureV2Daemon` probes without spawning; only confirmed absence spawns one detached installed
 * CLI candidate through `spawn.ts`. All racers join the single lock winner inside one monotonic
 * 10 s readiness deadline and return `daemon_unavailable` on timeout. `callV2Daemon` reuses the
 * same RPC request id across transport retries so admission idempotency survives a lost reply.
 */

import { ArgosV2Error, isArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import {
  V2_DAEMON_READINESS_TIMEOUT_MS,
  V2_DAEMON_REQUEST_TIMEOUT_MS,
  V2_WORK_METHODS,
  createRpcRequestId,
  daemonCallOnce,
  daemonProbe,
  monotonicNowMs,
  type DaemonClientOptions,
  type DaemonHelloResult,
  type DaemonPaths,
  type JsonValue,
  type RpcMethod,
  type V2HomeIdentity,
} from "@thaodangspace/argos-core/v2/rpc";

import { resolveDaemonHomePath } from "@thaodangspace/argos-core/v2/rpc";
import { spawnDaemonDetached } from "./spawn.js";

export { V2_DAEMON_READINESS_TIMEOUT_MS, V2_DAEMON_REQUEST_TIMEOUT_MS };

export interface EnsureDaemonOptions {
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
  readonly readinessTimeoutMs?: number;
  readonly onCandidateSpawned?: (pid: number | undefined) => void;
}

export interface EnsureDaemonResult {
  readonly hello: DaemonHelloResult;
  readonly identity: V2HomeIdentity;
  readonly paths: DaemonPaths;
  readonly startedCandidate: boolean;
  readonly waitedMs: number;
}

export interface CallDaemonOptions extends EnsureDaemonOptions {
  /** Total call/retry budget after readiness (default `V2_DAEMON_REQUEST_TIMEOUT_MS`). */
  readonly timeoutMs?: number;
  /** Reuse a fixed RPC envelope id (tests/future deterministic retry). */
  readonly rpcRequestId?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
}

function timeoutError(timeoutMs: number, lastCode?: string): ArgosV2Error {
  const detail = lastCode === undefined ? "" : ` (last: ${lastCode})`;
  return new ArgosV2Error(
    "daemon_unavailable",
    `no argos v2 daemon became ready within ${String(timeoutMs)} ms${detail}`,
  );
}

/** Ensure one daemon is ready; passive callers must use the RPC client directly instead. */
export async function ensureV2Daemon(
  options: EnsureDaemonOptions = {},
): Promise<EnsureDaemonResult> {
  const timeoutMs = options.readinessTimeoutMs ?? V2_DAEMON_READINESS_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ArgosV2Error("invalid_request", "readinessTimeoutMs must be a positive finite number");
  }
  const startedAt = monotonicNowMs();
  const deadline = startedAt + timeoutMs;
  const waitedMs = (): number => Math.max(0, Math.round(monotonicNowMs() - startedAt));
  // Resolve/validate the lexical home before any spawn so a bad override never forks a child.
  const homePath = resolveDaemonHomePath({
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  let spawned = false;
  let lastCode: string | undefined;

  for (;;) {
    if (monotonicNowMs() >= deadline) throw timeoutError(timeoutMs, lastCode);
    let probe;
    try {
      probe = await daemonProbe({
        home: homePath,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }),
        deadlineMs: deadline,
      });
    } catch (error) {
      throw isArgosV2Error(error)
        ? error
        : new ArgosV2Error("daemon_unavailable", "the daemon readiness probe failed");
    }
    if (probe.kind === "ready") {
      if (monotonicNowMs() > deadline) throw timeoutError(timeoutMs, "ETIMEDOUT");
      return {
        hello: probe.hello,
        identity: probe.identity,
        paths: probe.paths,
        startedCandidate: spawned,
        waitedMs: waitedMs(),
      };
    }
    if (probe.kind === "fatal") {
      throw new ArgosV2Error(probe.code, probe.message);
    }
    if (probe.kind === "absent" && !spawned) {
      try {
        const candidate = spawnDaemonDetached({
          homePath,
          ...(options.env === undefined ? {} : { env: options.env }),
        });
        spawned = true;
        options.onCandidateSpawned?.(candidate.pid);
      } catch (error) {
        if (isArgosV2Error(error)) throw error;
        throw new ArgosV2Error("daemon_unavailable", "the daemon candidate could not be spawned");
      }
      continue;
    }
    lastCode = probe.code;
    const remaining = deadline - monotonicNowMs();
    if (remaining <= 0) throw timeoutError(timeoutMs, lastCode);
    await sleep(Math.min(25, remaining));
  }
}

/**
 * Auto-starting RPC call used by every future run/gate command. The same RPC envelope id is sent
 * on each transport retry; server-side request ids in params are left untouched.
 */
export async function callV2Daemon(
  method: RpcMethod,
  params: unknown,
  options: CallDaemonOptions = {},
): Promise<JsonValue> {
  await ensureV2Daemon(options);
  const requestId = options.rpcRequestId ?? createRpcRequestId();
  const callTimeoutMs = options.timeoutMs ?? V2_DAEMON_REQUEST_TIMEOUT_MS;
  if (!Number.isFinite(callTimeoutMs) || callTimeoutMs <= 0) {
    throw new ArgosV2Error("invalid_request", "timeoutMs must be a positive finite number");
  }
  const deadline = monotonicNowMs() + callTimeoutMs;
  let lastCode: string | undefined;
  for (;;) {
    if (monotonicNowMs() >= deadline) throw timeoutError(callTimeoutMs, lastCode);
    let attempt;
    try {
      attempt = await daemonCallOnce(
        {
          ...(options.home === undefined ? {} : { home: options.home }),
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }),
          deadlineMs: deadline,
        },
        method,
        params,
        { id: requestId },
      );
    } catch (error) {
      throw isArgosV2Error(error)
        ? error
        : new ArgosV2Error("daemon_unavailable", "the daemon request failed");
    }
    if (attempt.kind === "ok") return attempt.result;
    if (attempt.kind === "rpc_error") {
      // An explicit pre-admission drain refusal for work is retryable on a reconnected daemon;
      // all other refusals are final and never retried or reinterpreted.
      if (V2_WORK_METHODS.has(method) && attempt.error.code === "lock_unavailable") {
        lastCode = attempt.error.code;
      } else {
        throw new ArgosV2Error(
          attempt.error.code,
          attempt.error.message,
          attempt.error.runId === undefined ? {} : { runId: attempt.error.runId },
        );
      }
    } else if (attempt.kind === "fatal") {
      throw new ArgosV2Error(attempt.code, attempt.message);
    } else {
      lastCode = attempt.code;
    }
    const remaining = deadline - monotonicNowMs();
    if (remaining <= 0) throw timeoutError(callTimeoutMs, lastCode);
    if (
      attempt.kind === "absent" ||
      (attempt.kind === "retry" && attempt.code === "daemon_unavailable") ||
      (attempt.kind === "rpc_error" && attempt.error.code === "lock_unavailable")
    ) {
      // A daemon vanished, drained or crossed readiness before admission: reconnect/auto-start
      // within the remaining original deadline, reusing the same envelope and request ids.
      await ensureV2Daemon({
        ...(options.home === undefined ? {} : { home: options.home }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }),
        readinessTimeoutMs: Math.min(V2_DAEMON_READINESS_TIMEOUT_MS, Math.max(1, Math.floor(remaining))),
      });
      continue;
    }
    await sleep(Math.min(25, remaining));
  }
}

export type { DaemonClientOptions };
