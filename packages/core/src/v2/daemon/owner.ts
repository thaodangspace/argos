/**
 * Argos v2 daemon owner: one exclusive process per private home.
 *
 * Startup validates the private home and bounded endpoint path, acquires the OS-released lock
 * before touching SQLite or replacing stale endpoint metadata, prepares the per-home token,
 * opens the single durable host, restores/recovery hooks, listens on the private Unix socket and
 * only then publishes readiness metadata. Shutdown drains admission, waits for accepted requests,
 * closes storage while still holding the lock, removes only its own endpoint files and releases
 * the lock last.
 */

import { randomBytes } from "node:crypto";

import { ArgosV2Error, type V2ErrorCode } from "../errors.js";
import type { EventEnvelope, RunStateEnvelope } from "../contracts.js";
import type { GateDocumentValue, V2HistoryDocumentValue } from "../durable/documents.js";
import type { V2RunCheckoutDiagnostic } from "../durable/checkout.js";
import type { CheckoutAcknowledgementRecord } from "../durable/checkout.js";
import type { GateDecisionRecord, GateDecisionRequestOptions } from "../durable/gates.js";
import { createHcClient } from "../../hc/client.js";
import { normalizeHcRoutingEnv } from "../routing.js";
import { HC_PROTOCOL_GENERATION } from "../../hc/port.js";
import { createHcWorkerAdapter } from "../adapters/hc.js";
import { ensureV2StorageIdentity, openV2Home, type V2HomeIdentity } from "../home.js";
import {
  tryAcquireDaemonLock,
  type DaemonLockResult,
} from "../platform/lock.js";
import {
  daemonPaths,
  inspectDaemonEndpoint,
  removeDaemonMetadataIfOwned,
  removeDaemonSocketIfOwned,
  removeInspectedStaleEndpoint,
  validateDaemonSocketPath,
  writeDaemonMetadataAtomic,
  type DaemonPaths,
} from "../platform/socket.js";
import {
  createDaemonAuth,
  ensureDaemonToken,
} from "./auth.js";
import {
  DaemonLifecycle,
  V2_DAEMON_IDLE_EXIT_MS,
  type DaemonClock,
  type DaemonDrainReason,
} from "./lifecycle.js";
import {
  listenDaemonServer,
  type DaemonServerRuntime,
} from "./server.js";
import { V2Host, type V2HostOptions } from "../durable/host.js";

export {
  DaemonLifecycle,
  V2_DAEMON_IDLE_EXIT_MS,
};
export type {
  DaemonClock,
  DaemonDrainReason,
  DaemonLifecycleOptions,
  DaemonLifecycleState,
} from "./lifecycle.js";
export type { DaemonLockResult } from "../platform/lock.js";
export type { DaemonPaths, DaemonMetadata } from "../platform/socket.js";

export interface V2DaemonAdmissionRequest {
  readonly requestId: string;
  readonly source: string;
  readonly cwd: string;
  readonly input?: unknown;
  readonly options?: unknown;
}

export interface V2DaemonRun {
  readonly runId: string;
  readonly status: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly policy?: unknown;
  readonly deadlineAt?: number | null;
  readonly suspensionReason?: string | null;
}

/** Minimal host surface the daemon lifecycle needs; the production `V2Host` satisfies it. */
export interface V2DaemonHost {
  admit(request: V2DaemonAdmissionRequest): Promise<{ readonly runId: string; readonly status: string }>;
  getRun(runId: string): Promise<V2DaemonRun | undefined>;
  listRunIds(): Promise<string[]>;
  /** Durable run state for status/wait/public summary projections. */
  getRunState?(runId: string): Promise<RunStateEnvelope | undefined>;
  getHistory?(runId: string): Promise<V2HistoryDocumentValue | undefined>;
  listGates?(runId?: string): Promise<GateDocumentValue[]>;
  listRunGates?(runId: string): Promise<GateDocumentValue[]>;
  inspectRun?(runId: string): Promise<{
    readonly run: V2DaemonRun | undefined;
    readonly history: V2HistoryDocumentValue | undefined;
    readonly state: RunStateEnvelope | undefined;
    readonly gates: GateDocumentValue[];
    readonly events?: EventEnvelope[];
    readonly checkout?: V2RunCheckoutDiagnostic;
  }>;
  acknowledgeCheckout?(
    runId: string,
    attempt: string,
    generation: number,
    checkout: string,
  ): Promise<CheckoutAcknowledgementRecord>;
  decideGate?(
    runId: string,
    gateId: string,
    decision: string,
    options?: GateDecisionRequestOptions,
  ): Promise<GateDecisionRecord>;
  cancel?(runId: string): Promise<{ readonly runId: string; readonly status: string }>;
  resume?(runId: string): Promise<{ readonly runId: string; readonly status: string }>;
  subscribeWork?(listener: () => void): () => void;
  /** Optional recovery hook run after storage opens and before readiness. */
  recover?(): Promise<void> | void;
  /** Optional listener invoked when durable work state changes (idle-exit notification). */
  setWorkChangedListener?(listener: (() => void) | undefined): void;
  close(): Promise<void>;
}

export interface V2DaemonHostOpenOptions {
  readonly home: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
  readonly clock: DaemonClock;
  readonly storage?: V2HostOptions["storage"];
  readonly artifactProvider?: V2HostOptions["artifactProvider"];
  readonly authenticate?: V2HostOptions["authenticate"];
  readonly adapters?: V2HostOptions["adapters"];
  readonly workerPollMs?: V2HostOptions["workerPollMs"];
}

export interface V2DaemonOwnerOptions {
  /** Explicit v2 home path; resolved/validated as a private 0700 directory. */
  readonly home: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
  readonly clock?: DaemonClock;
  readonly idleExitMs?: number;
  readonly storage?: V2HostOptions["storage"];
  readonly artifactProvider?: V2HostOptions["artifactProvider"];
  readonly authenticate?: V2HostOptions["authenticate"];
  /** Executor adapter ports registered into the durable host (Phase 10 hc adapter, tests). */
  readonly adapters?: V2HostOptions["adapters"];
  /** Poll interval for Phase 10 worker status checks. */
  readonly workerPollMs?: V2HostOptions["workerPollMs"];
  /** Injectable host opener (tests may supply a host fixture); defaults to `V2Host.open`. */
  readonly openHost?: (options: V2DaemonHostOpenOptions) => Promise<V2DaemonHost>;
  /** Injectable lock provider; defaults to the packaged native fcntl lock. */
  readonly acquireLock?: (
    lockPath: string,
    options: { readonly expectedUid?: number },
  ) => Promise<DaemonLockResult>;
  /** Optional active-work override; by default non-terminal runs in the host keep the owner up. */
  readonly hasActiveWork?: () => boolean | Promise<boolean>;
  /** Called after storage opens and before readiness is published (restore tasks/timers). */
  readonly recover?: (context: {
    readonly home: V2HomeIdentity;
    readonly host: V2DaemonHost;
  }) => void | Promise<void>;
}

export interface V2DaemonOwner {
  readonly pid: number;
  readonly home: V2HomeIdentity;
  readonly paths: DaemonPaths;
  readonly instanceId: string;
  readonly startedAt: number;
  readonly closed: Promise<void>;
  /** Request graceful drain/close and resolve after storage and endpoint cleanup. */
  stop(): Promise<void>;
  /** Wake the idle check after work state changed (future workflow phases call this). */
  notifyWorkChanged(): void;
}

export type StartDaemonOwnerResult =
  | { readonly kind: "owner"; readonly owner: V2DaemonOwner }
  | { readonly kind: "busy" }
  | {
      readonly kind: "refused";
      readonly error: { readonly code: V2ErrorCode; readonly message: string };
    };

function refused(error: unknown): Extract<StartDaemonOwnerResult, { readonly kind: "refused" }> {
  if (error instanceof ArgosV2Error) {
    return {
      kind: "refused",
      error: { code: error.code, message: error.message.slice(0, 300) },
    };
  }
  return {
    kind: "refused",
    error: { code: "internal_error", message: "the argos v2 daemon could not start" },
  };
}

/** Explicit empty executor registry keeps the daemon in workflow mode with deterministic suspension. */
function emptyAdapterRegistry(): NonNullable<V2HostOptions["adapters"]> {
  return Object.create(null) as NonNullable<V2HostOptions["adapters"]>;
}

/**
 * Default real executor discovery: register the `hc` worker adapter only when a core answers
 * `hello` with protocol generation 1 under this daemon's controlled environment. Missing,
 * unreachable or incompatible cores yield an explicit empty registry (never admission-only mode),
 * so dispatch parks the run as suspended with a deterministic unavailable outcome that an explicit
 * resume can recover once a reachable core is registered. An explicit `adapters` injection (tests
 * or a future registry) always wins and never probes hc.
 */
async function discoverDefaultHcAdapter(
  env: NodeJS.ProcessEnv | undefined,
): Promise<NonNullable<V2HostOptions["adapters"]>> {
  normalizeHcRoutingEnv(env ?? process.env);
  // Use the client's default per-call timeout: declared hc readers may launch concurrently, and
  // hc can serialize terminal creation beyond one second without proving the launch failed.
  const client = createHcClient({
    ...(env === undefined ? {} : { env }),
  });
  try {
    const hello = await client.hello();
    if (hello.generation !== HC_PROTOCOL_GENERATION) {
      await client.close();
      return emptyAdapterRegistry();
    }
    return { hc: createHcWorkerAdapter({ port: client }) };
  } catch {
    try {
      await client.close();
    } catch {
      // Already closed.
    }
    return emptyAdapterRegistry();
  }
}

async function defaultOpenHost(options: V2DaemonHostOpenOptions): Promise<V2DaemonHost> {
  const adapters =
    options.adapters === undefined
      ? await discoverDefaultHcAdapter(options.env)
      : options.adapters;
  const host = await V2Host.open({
    home: options.home,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }),
    clock: options.clock,
    ...(options.storage === undefined ? {} : { storage: options.storage }),
    ...(options.artifactProvider === undefined ? {} : { artifactProvider: options.artifactProvider }),
    ...(adapters === undefined ? {} : { adapters }),
    ...(options.workerPollMs === undefined ? {} : { workerPollMs: options.workerPollMs }),
    authenticate: options.authenticate ?? (() => undefined),
  });
  return host as unknown as V2DaemonHost;
}

async function hostHasActiveWork(host: V2DaemonHost): Promise<boolean> {
  try {
    const ids = await host.listRunIds();
    for (const runId of ids) {
      const run = await host.getRun(runId);
      if (run === undefined) continue;
      if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

export async function startDaemonOwner(
  options: V2DaemonOwnerOptions,
): Promise<StartDaemonOwnerResult> {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return {
      kind: "refused",
      error: { code: "unsupported_platform", message: `unsupported platform ${process.platform}` },
    };
  }
  try {
    normalizeHcRoutingEnv(options.env ?? process.env);
  } catch (error) {
    return refused(error);
  }
  let homeIdentity: V2HomeIdentity;
  try {
    homeIdentity = openV2Home({
      home: options.home,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }),
      create: true,
    });
  } catch (error) {
    return refused(error);
  }
  const paths = daemonPaths(homeIdentity.realPath);
  const pathCheck = validateDaemonSocketPath(paths.socketPath, process.platform);
  if (!pathCheck.ok) {
    return {
      kind: "refused",
      error: {
        code: pathCheck.code ?? "invalid_request",
        message: pathCheck.message ?? "the daemon socket path exceeds its platform bound",
      },
    };
  }

  const acquireLock = options.acquireLock ?? tryAcquireDaemonLock;
  let lockResult: DaemonLockResult;
  try {
    lockResult = await acquireLock(paths.lockPath, { expectedUid: homeIdentity.uid });
  } catch (error) {
    return refused(error);
  }
  if (lockResult.kind === "busy") return { kind: "busy" };
  if (lockResult.kind === "unavailable") {
    return {
      kind: "refused",
      error: { code: lockResult.code, message: lockResult.message.slice(0, 300) },
    };
  }
  const lock = lockResult.lock;
  let lockReleased = false;
  const releaseLock = async (): Promise<void> => {
    if (lockReleased) return;
    lockReleased = true;
    await lock.release();
  };

  const clock: DaemonClock = options.clock ?? { now: () => Date.now() };
  const startedAt = clock.now();
  const instanceId = randomBytes(8).toString("hex");
  let host: V2DaemonHost | undefined;
  let server: DaemonServerRuntime | undefined;
  let lifecycle: DaemonLifecycle | undefined;
  let metadataAttempted = false;
  let closing: Promise<void> | undefined;
  let resolveClosed: (() => void) | undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const initiateClose = (): Promise<void> => {
    if (closing !== undefined) return closing;
    closing = (async () => {
      try {
        lifecycle?.beginStop();
        if (lifecycle !== undefined) await lifecycle.whenDrained();
        let socketIdentity: string | undefined;
        if (server !== undefined) {
          socketIdentity = server.socketIdentity;
          try {
            await server.close();
          } catch {
            // A stalled or already-broken socket must not block shutdown.
          }
          server = undefined;
        }
        // Keep the home lock held until storage has been closed; release it last.
        if (host !== undefined) {
          host.setWorkChangedListener?.(undefined);
          try {
            await host.close();
          } catch {
            // Continue endpoint cleanup and lock release after a storage close attempt.
          }
          host = undefined;
        }
        if (metadataAttempted) {
          removeDaemonMetadataIfOwned(paths, { pid: process.pid, instanceId });
        }
        if (socketIdentity !== undefined) {
          removeDaemonSocketIfOwned(paths, socketIdentity);
        }
        lifecycle?.close();
      } finally {
        try {
          await releaseLock();
        } finally {
          resolveClosed?.();
        }
      }
    })();
    return closing;
  };

  try {
    // Verify the existing storage identity (or create the positive marker for a new home) under
    // the exclusive home lock before inspecting, removing or cleaning any home entry. A foreign
    // or markerless existing database is refused with every unrelated file/socket preserved.
    ensureV2StorageIdentity(homeIdentity, homeIdentity.uid);
    const inspection = await inspectDaemonEndpoint(paths);
    if (inspection.kind === "refused") {
      await releaseLock();
      return refused(inspection.error);
    }
    removeInspectedStaleEndpoint(paths, inspection);

    const token = ensureDaemonToken(paths, homeIdentity.uid);
    const auth = createDaemonAuth(homeIdentity, token);

    const open = options.openHost ?? defaultOpenHost;
    host = await open({
      home: homeIdentity.realPath,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }),
      clock,
      ...(options.storage === undefined ? {} : { storage: options.storage }),
      ...(options.artifactProvider === undefined
        ? {}
        : { artifactProvider: options.artifactProvider }),
      ...(options.authenticate === undefined ? {} : { authenticate: options.authenticate }),
      ...(options.adapters === undefined ? {} : { adapters: options.adapters }),
      ...(options.workerPollMs === undefined ? {} : { workerPollMs: options.workerPollMs }),
    });
    const openedHost = host;
    await openedHost.recover?.();
    await options.recover?.({ home: homeIdentity, host: openedHost });

    lifecycle = new DaemonLifecycle({
      clock,
      ...(options.idleExitMs === undefined ? {} : { idleExitMs: options.idleExitMs }),
      isActiveWork: async (): Promise<boolean> => {
        if (options.hasActiveWork !== undefined) return await options.hasActiveWork();
        return await hostHasActiveWork(openedHost);
      },
      onDrain: () => {
        void initiateClose();
      },
    });
    const runningLifecycle = lifecycle;
    openedHost.setWorkChangedListener?.(() => runningLifecycle.notifyWorkChanged());
    const runningServer = await listenDaemonServer({
      home: homeIdentity,
      paths,
      host: openedHost,
      auth,
      lifecycle: runningLifecycle,
      clock,
      instanceId,
      startedAt,
      onStopRequested: () => {
        void initiateClose();
      },
    });
    server = runningServer;

    metadataAttempted = true;
    writeDaemonMetadataAtomic(paths, {
      version: 1,
      protocol: 1,
      home: homeIdentity.realPath,
      homeIdentity: homeIdentity.identity,
      socket: paths.socketPath,
      pid: process.pid,
      instanceId,
      startedAt,
    });
    runningLifecycle.markReady();

    const owner: V2DaemonOwner = {
      pid: process.pid,
      home: homeIdentity,
      paths,
      instanceId,
      startedAt,
      closed,
      stop: async (): Promise<void> => {
        runningLifecycle.beginStop();
        void initiateClose();
        await closed;
      },
      notifyWorkChanged: (): void => {
        runningLifecycle.notifyWorkChanged();
      },
    };
    return { kind: "owner", owner };
  } catch (error) {
    // Cleanup on failure: close storage/server first, remove only our own endpoint files, then
    // release the lock last. No metadata is replaced after a live/foreign endpoint refusal.
    try {
      if (server !== undefined) await server.close();
    } catch {
      // Best effort.
    }
    try {
      if (host !== undefined) await host.close();
    } catch {
      // Best effort.
    }
    if (metadataAttempted) {
      removeDaemonMetadataIfOwned(paths, { pid: process.pid, instanceId });
    }
    if (server !== undefined) {
      removeDaemonSocketIfOwned(paths, server.socketIdentity);
    }
    lifecycle?.close();
    await releaseLock();
    return refused(error);
  }
}
