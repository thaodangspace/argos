/**
 * Argos v2 Phase 2 named barriers (E2E probe only).
 *
 * `createNamedBarriers()` is the in-process named barrier used to pause a task phase exactly before a
 * commit (for a concurrent fence) or immediately after an injected commit abort. `spawnOwnerProcess()`
 * runs a separate file-backed owner process and exchanges named IPC barriers with it; the parent waits
 * for a named barrier and may then `SIGKILL` the owner immediately before or after a commit. No delay
 * is ever used to choose a kill point.
 */

import { spawn, type ChildProcess } from "node:child_process";

export const BARRIER_MESSAGE_KIND = "argos.v2.barrier";
export const RELEASE_MESSAGE_KIND = "argos.v2.barrier.release";

export interface NamedBarriers {
  /** Wait at a named barrier and return once the other side releases it. */
  arrive(name: string, detail?: string): Promise<void>;
  /** Resolve when the other side arrives at `name`, with its optional detail. */
  waitFor(name: string, timeoutMs?: number): Promise<string | undefined>;
  /** Release a waiter at `name`. */
  release(name: string): void;
}

interface BarrierEntry {
  readonly arrived: Promise<string | undefined>;
  readonly resolveArrived: (detail: string | undefined) => void;
  readonly released: Promise<void>;
  readonly resolveReleased: () => void;
}

function entryFor(entries: Map<string, BarrierEntry>, name: string): BarrierEntry {
  const existing = entries.get(name);
  if (existing !== undefined) return existing;
  let resolveArrived!: (detail: string | undefined) => void;
  let resolveReleased!: () => void;
  const arrived = new Promise<string | undefined>((resolve) => {
    resolveArrived = resolve;
  });
  const released = new Promise<void>((resolve) => {
    resolveReleased = resolve;
  });
  const entry: BarrierEntry = { arrived, resolveArrived, released, resolveReleased };
  entries.set(name, entry);
  return entry;
}

/** In-process named barriers: no timers are used to synchronize, only to fail a hung wait. */
export function createNamedBarriers(): NamedBarriers {
  const entries = new Map<string, BarrierEntry>();
  return {
    async arrive(name, detail) {
      const entry = entryFor(entries, name);
      entry.resolveArrived(detail);
      await entry.released;
    },
    async waitFor(name, timeoutMs = 30_000) {
      const entry = entryFor(entries, name);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await new Promise<string | undefined>((resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`timed out waiting for named barrier ${JSON.stringify(name)}`));
          }, timeoutMs);
          entry.arrived.then(resolve, reject);
        });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    release(name) {
      entryFor(entries, name).resolveReleased();
    },
  };
}

export interface SpawnOwnerOptions {
  /** Absolute path to an executable entry (Node 26 executes the `.ts` owner probe directly). */
  readonly entryPath: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /** Safety timeout only; the barrier is the synchronization, never the clock. */
  readonly barrierTimeoutMs?: number;
}

export interface OwnerExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface OwnerProcess {
  readonly child: ChildProcess;
  /** Resolve when the owner announces `name`; rejects if it exits or the safety timeout expires. */
  waitForBarrier(name: string, timeoutMs?: number): Promise<string | undefined>;
  releaseBarrier(name: string): void;
  /** `SIGKILL` the owner immediately (idempotent) and wait for its exit record. */
  killOwner(): Promise<OwnerExit>;
  readonly exited: Promise<OwnerExit>;
  /** Captured stderr; the owner never logs workflow values, source, or secrets. */
  stderr(): string;
}

interface PendingBarrier {
  readonly name: string;
  readonly resolve: (detail: string | undefined) => void;
  readonly reject: (error: Error) => void;
}

function parseBarrierMessage(message: unknown): { readonly name: string; readonly detail?: string } | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const record = message as { kind?: unknown; name?: unknown; detail?: unknown };
  if (record.kind !== BARRIER_MESSAGE_KIND || typeof record.name !== "string") return undefined;
  return {
    name: record.name,
    ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
  };
}

export function spawnOwnerProcess(options: SpawnOwnerOptions): OwnerProcess {
  const child = spawn(process.execPath, [options.entryPath, ...options.args], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderrText = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf8");
  });
  const arrived = new Map<string, string | undefined>();
  const pending: PendingBarrier[] = [];
  let settled = false;
  let exitRecord: OwnerExit | undefined;
  const exited = new Promise<OwnerExit>((resolve) => {
    child.once("exit", (code, signal) => {
      settled = true;
      exitRecord = { code, signal };
      for (const waiter of pending.splice(0)) {
        waiter.reject(
          new Error(
            `owner exited before barrier ${JSON.stringify(waiter.name)} (code=${String(code)}, signal=${String(signal)}); stderr: ${stderrText}`,
          ),
        );
      }
      resolve(exitRecord);
    });
  });
  child.on("message", (message: unknown) => {
    const parsed = parseBarrierMessage(message);
    if (parsed === undefined) return;
    arrived.set(parsed.name, parsed.detail);
    const index = pending.findIndex((waiter) => waiter.name === parsed.name);
    if (index >= 0) {
      const [waiter] = pending.splice(index, 1);
      waiter?.resolve(parsed.detail);
    }
  });
  child.once("error", (error) => {
    for (const waiter of pending.splice(0)) waiter.reject(error);
  });
  const timeout = options.barrierTimeoutMs ?? 30_000;

  return {
    child,
    async waitForBarrier(name, timeoutMs = timeout) {
      if (arrived.has(name)) return arrived.get(name);
      if (settled) {
        throw new Error(
          `owner already exited before barrier ${JSON.stringify(name)}; stderr: ${stderrText}`,
        );
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await new Promise<string | undefined>((resolve, reject) => {
          const waiter: PendingBarrier = { name, resolve, reject };
          pending.push(waiter);
          timer = setTimeout(() => {
            const index = pending.indexOf(waiter);
            if (index >= 0) pending.splice(index, 1);
            reject(
              new Error(
                `timed out waiting for owner barrier ${JSON.stringify(name)}; stderr: ${stderrText}`,
              ),
            );
          }, timeoutMs);
        });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    releaseBarrier(name) {
      if (!child.connected) return;
      child.send({ kind: RELEASE_MESSAGE_KIND, name });
    },
    async killOwner() {
      if (child.exitCode !== null || child.signalCode !== null) return exited;
      child.kill("SIGKILL");
      return exited;
    },
    exited,
    stderr: () => stderrText,
  };
}
