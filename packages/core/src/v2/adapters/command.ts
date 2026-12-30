/**
 * Built-in local command adapter for operator-approved `ctx.exec` commands.
 *
 * Commands are spawned directly from the frozen policy argv with no shell, inside the authorized
 * project root, and only their bounded output tail is retained. A command launch is a local side
 * effect that cannot be adopted or safely replayed after a daemon restart: any untracked attempt
 * reports `uncertain`, which suspends the run without relaunching it. Nonzero exits are ordinary
 * settled results; a failed start is a confirmed pre-creation failure.
 */

import { constants as osConstants } from "node:os";

import {
  EXEC_OUTPUT_TAIL_BYTES,
  buildExecResult,
  normalizeExecCommandArgs,
} from "../contracts.js";
import { sha256HexText } from "../json.js";
import { spawnLocalCommand, type LocalCommandProcess } from "../platform/helper.js";
import type {
  WorkerAdapterCapabilities,
  WorkerAdoptionResult,
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
  WorkerAttemptOutcome,
  WorkerCleanupResult,
  WorkerHandle,
  WorkerLaunchResult,
  WorkerStatusResult,
} from "./port.js";

export const COMMAND_WORKER_EXECUTOR = "command" as const;

/** Stable nonsecret route digest for the in-daemon local command runner. */
export const COMMAND_ROUTING_IDENTITY = sha256HexText("argos/v2/command-local");

export const COMMAND_WORKER_CAPABILITIES: WorkerAdapterCapabilities = Object.freeze({
  executor: COMMAND_WORKER_EXECUTOR,
  identity: "labels",
  adoption: "verified-unique",
  status: "poll",
  result: "structured-json",
  cleanup: "kill-then-remove",
  metering: "none",
  accessModes: Object.freeze(["read-only", "shared-checkout"] as const),
  enforcesReadOnly: false,
  enforcesWorktreeIsolation: false,
});

export interface CommandWorkerAdapterOptions {
  /** Environment source for spawned commands; defaults to the daemon process environment. */
  readonly env?: NodeJS.ProcessEnv;
  /** Wall-clock source recording actual completion time; defaults to `Date.now`. */
  readonly now?: () => number;
}

interface CommandRecord {
  readonly process: LocalCommandProcess;
  readonly handle: WorkerHandle;
  readonly tailLimit: number;
}

/**
 * Daemon command environment: inherits the daemon's already allowlisted environment but never
 * forwards any `ARGOS_*` variable (including a token if one were ever injected in-process).
 */
export function commandEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of Object.keys(source).sort()) {
    if (/^ARGOS_/iu.test(key)) continue;
    const value = source[key];
    if (typeof value !== "string" || value.includes("\0")) continue;
    env[key] = value;
  }
  return env;
}

function signalNumber(signal: NodeJS.Signals | null): number | null {
  if (signal === null) return null;
  const value = (osConstants.signals as Record<string, number | undefined>)[signal];
  return typeof value === "number" ? value : null;
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  const number = signalNumber(signal);
  return Math.max(0, Math.min(255, number === null ? 1 : 128 + number));
}

/** Create the per-host local command adapter; its in-memory process table is never persisted. */
export function createCommandWorkerAdapter(
  options: CommandWorkerAdapterOptions = {},
): WorkerAttemptAdapter {
  const envSource = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const records = new Map<string, CommandRecord>();
  const adapter: WorkerAttemptAdapter = {
    executor: COMMAND_WORKER_EXECUTOR,
    capabilities: COMMAND_WORKER_CAPABILITIES,
    routingIdentity: COMMAND_ROUTING_IDENTITY,
    async adopt(): Promise<WorkerAdoptionResult> {
      return {
        status: "uncertain",
        reason: "a local command launch cannot be adopted after a lost reply or restart",
      };
    },
    async launch(request: WorkerAttemptIdentity): Promise<WorkerLaunchResult> {
      if (request.command === undefined) {
        return {
          status: "failed",
          failure: {
            code: "operation_failed",
            message: "the frozen command definition is unavailable",
          },
          confirmed: true,
          retryable: false,
        };
      }
      try {
        normalizeExecCommandArgs(request.args);
      } catch {
        return {
          status: "failed",
          failure: { code: "invalid_command", message: "command arguments are invalid" },
          confirmed: true,
          retryable: false,
        };
      }
      const tailLimit = Math.max(
        0,
        Math.min(EXEC_OUTPUT_TAIL_BYTES, Math.floor(request.limits.maxResultBytes) - 128),
      );
      let process: LocalCommandProcess;
      try {
        process = spawnLocalCommand({
          argv: request.command.argv,
          cwd: request.projectRoot,
          env: commandEnvironment(envSource),
          maxTailBytes: Math.max(1, tailLimit),
          now,
        });
      } catch {
        return {
          status: "failed",
          failure: { code: "operation_failed", message: "the command could not be started" },
          confirmed: true,
          retryable: false,
        };
      }
      const readiness = await process.ready;
      if (!readiness.ok || readiness.pid === undefined) {
        return {
          status: "failed",
          failure: { code: "operation_failed", message: "the command could not be started" },
          confirmed: true,
          retryable: false,
        };
      }
      const handle: WorkerHandle = {
        address: `command:${String(readiness.pid)}`,
        name: null,
        target: null,
        projectRoot: request.projectRoot,
      };
      records.set(request.launchId, { process, handle, tailLimit });
      return { status: "launched", handle };
    },
    async status(request: WorkerAttemptIdentity, handle: WorkerHandle): Promise<WorkerStatusResult> {
      const record = records.get(request.launchId);
      if (record === undefined || record.handle.address !== handle.address) {
        return {
          status: "uncertain",
          reason: "the local command process is not tracked after restart or lost state",
        };
      }
      if (!record.process.isExited()) return { status: "running" };
      const info = record.process.exitInfo();
      if (info === null || info.spawnError) {
        return {
          status: "uncertain",
          reason: "the local command exit state is unavailable",
        };
      }
      return {
        status: "terminal",
        exitCode: info.code,
        signal: signalNumber(info.signal),
        reason: null,
        protocolState: "exited",
        ok: true,
        completedAt: info.completedAt,
      };
    },
    async result(
      request: WorkerAttemptIdentity,
      handle: WorkerHandle,
    ): Promise<WorkerAttemptOutcome> {
      const record = records.get(request.launchId);
      if (record === undefined || record.handle.address !== handle.address) {
        return {
          status: "failed",
          failure: {
            code: "operation_failed",
            message: "the local command result is unavailable after restart",
          },
          confirmed: true,
          retryable: false,
        };
      }
      const info = record.process.exitInfo();
      if (info === null || info.spawnError) {
        return {
          status: "failed",
          failure: {
            code: "operation_failed",
            message: "the local command result is unavailable",
          },
          confirmed: true,
          retryable: false,
        };
      }
      const exitCode = info.code !== null ? info.code : signalExitCode(info.signal);
      const tail = record.process.snapshotTail(record.tailLimit);
      return {
        status: "settled",
        value: buildExecResult(
          exitCode,
          tail.text,
          tail.truncated,
          request.limits.maxResultBytes,
        ) as unknown as import("../json.js").JsonValue,
      };
    },
    async cleanup(
      request: WorkerAttemptIdentity,
      handle: WorkerHandle,
    ): Promise<WorkerCleanupResult> {
      const record = records.get(request.launchId);
      if (record === undefined || record.handle.address !== handle.address) {
        return {
          status: "unresolved",
          reason: "the local command process is not tracked; termination is unverified",
        };
      }
      if (!record.process.isExited()) {
        record.process.kill();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            record.process.closed,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 5_000);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      const exited = record.process.isExited();
      if (!exited) {
        return {
          status: "unresolved",
          reason: "the local command did not confirm termination after being killed",
        };
      }
      records.delete(request.launchId);
      return { status: "cleaned" };
    },
  };
  return adapter;
}
