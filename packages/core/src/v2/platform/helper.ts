/**
 * Host process launcher for the isolated Argos v2 helper.
 *
 * This is the only production module allowed to create operating-system processes. It owns the
 * private pipe lifecycle, bounded output capture, process-group teardown and the sampled
 * workload-tree RSS monitor for one helper launch. The platform supervisor in `supervised.ts`
 * builds the command/args and calls these primitives with a fixed minimal environment and no
 * inherited host descriptors beyond the single request pipe.
 */

import { writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";

import { V2_LIMITS } from "../contracts.js";

export interface ProcessTreeSnapshot {
  readonly ok: true;
  readonly rssBytes: number;
  readonly cpuMs: number;
  readonly processCount: number;
}

export interface ProcessTreeFailure {
  readonly ok: false;
  readonly error: string;
  readonly code?: string;
}

export interface NativeMonitorApi {
  sampleProcessTree(rootPid: number): ProcessTreeSnapshot | ProcessTreeFailure;
}

/** Native record/flock lock primitives exported by the packaged `native.c` addon. */
export interface NativeLockApi {
  lockFcntl(fd: number): number;
  unlockFcntl(fd: number): number;
  lockFlock(fd: number): number;
  unlockFlock(fd: number): number;
}

/** Complete addon surface: sampled workload-tree accounting plus home lock primitives. */
export interface NativeAddonApi extends NativeMonitorApi, NativeLockApi {}

export interface ManagedChildMonitorOptions {
  readonly addon: NativeMonitorApi;
  readonly memoryLimitBytes: number;
  readonly sampleIntervalMs: number;
  readonly cpuLimitMs: number | null;
}

export interface ManagedChildMonitorResult {
  readonly memoryLimitBytes: number;
  readonly sampleIntervalMs: number;
  readonly samples: number;
  readonly peakTreeRssBytes: number;
  readonly peakTreeCpuMs: number;
  readonly peakProcessCount: number;
  readonly memoryLimitTriggered: boolean;
  readonly cpuLimitMs: number | null;
  readonly failure?: string;
}

export interface ManagedChildOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
  /** Exactly one length-prefixed request frame written to `requestFd`. */
  readonly requestFrame: Uint8Array;
  /** 0 (helper stdin pipe) or 3 (private pipe fd). */
  readonly requestFd: 0 | 3;
  readonly timeoutMs: number;
  readonly monitor: ManagedChildMonitorOptions;
  /**
   * Optional activation barrier file. Created only after the first valid monitor sample so a
   * waiting helper (`--handshake`) cannot read its request before accounting is active.
   */
  readonly release?: { readonly path: string };
  /** Optional cancellation; aborts the whole process group and reports `aborted`. */
  readonly signal?: AbortSignal;
}

export interface ManagedChildResult {
  readonly stdout: Uint8Array;
  readonly stderr: string;
  readonly stdoutOverflow: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly spawnError: Error | null;
  readonly wallMs: number;
  readonly pid?: number;
  readonly aborted?: boolean;
  readonly monitor: ManagedChildMonitorResult;
}

const MAX_FRAME_BYTES = V2_LIMITS.maxFrameBytes;
const MAX_STDOUT_BYTES = MAX_FRAME_BYTES + 4 + 1;
const MAX_STDERR_BYTES = 64 * 1024;
const ROOT_EXIT_CONFIRM_MS = 50;

function monitorStateFrom(options: ManagedChildMonitorOptions): {
  readonly memoryLimitBytes: number;
  readonly sampleIntervalMs: number;
  readonly cpuLimitMs: number | null;
  samples: number;
  peakTreeRssBytes: number;
  peakTreeCpuMs: number;
  peakProcessCount: number;
  memoryLimitTriggered: boolean;
  failure?: string;
} {
  return {
    memoryLimitBytes: options.memoryLimitBytes,
    sampleIntervalMs: options.sampleIntervalMs,
    cpuLimitMs: options.cpuLimitMs,
    samples: 0,
    peakTreeRssBytes: 0,
    peakTreeCpuMs: 0,
    peakProcessCount: 0,
    memoryLimitTriggered: false,
  };
}

export function snapshotManagedMonitor(state: ManagedChildMonitorResult): ManagedChildMonitorResult {
  return { ...state };
}

/**
 * Spawn one helper under the requested confinement command, write its single request frame over a
 * private pipe, and enforce the parent wall watchdog and sampled workload-tree RSS monitor.
 */
export function spawnManagedChild(options: ManagedChildOptions): Promise<ManagedChildResult> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    let settled = false;
    let monitorTimer: ReturnType<typeof setInterval> | undefined;
    let monitorDecisionTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
    const state = monitorStateFrom(options.monitor);
    let released = options.release === undefined;

    const clearTimers = (): void => {
      if (watchdogTimer !== undefined) {
        clearTimeout(watchdogTimer);
        watchdogTimer = undefined;
      }
      if (monitorDecisionTimer !== undefined) {
        clearTimeout(monitorDecisionTimer);
        monitorDecisionTimer = undefined;
      }
      if (monitorTimer !== undefined) {
        clearInterval(monitorTimer);
        monitorTimer = undefined;
      }
    };

    const clearAbort = (): void => {
      if (options.signal !== undefined && onAbort !== undefined) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };
    let onAbort: (() => void) | undefined;
    const finish = (result: ManagedChildResult): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      clearAbort();
      resolvePromise(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(options.command, [...options.args], {
        env: { ...options.env },
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        stdio: options.requestFd === 3 ? ["ignore", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
        detached: true,
      });
    } catch (error) {
      finish({
        stdout: Buffer.alloc(0),
        stderr: "",
        stdoutOverflow: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: error instanceof Error ? error : new Error(String(error)),
        wallMs: Date.now() - started,
        aborted: false,
        monitor: snapshotManagedMonitor(state),
      });
      return;
    }

    const pid = child.pid;
    const killGroup = (): void => {
      if (typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // The process group may already be gone.
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // The child may already be gone.
      }
    };

    let stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutOverflow = false;
    let stderr = "";
    let timedOut = false;
    let spawnError: Error | null = null;
    let childExited = false;
    let aborted = false;

    const rootExitVerified = (): boolean => {
      if (childExited || child.exitCode !== null || child.signalCode !== null) return true;
      if (typeof pid !== "number" || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    };

    child.once("exit", () => {
      childExited = true;
    });

    onAbort = (): void => {
      if (settled || aborted) return;
      aborted = true;
      clearTimers();
      killGroup();
    };
    if (options.signal !== undefined) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (!aborted) {
      watchdogTimer = setTimeout(() => {
        timedOut = true;
        killGroup();
      }, options.timeoutMs);
    }

    const stopMonitor = (): void => {
      if (monitorTimer !== undefined) {
        clearInterval(monitorTimer);
        monitorTimer = undefined;
      }
    };
    const failMonitor = (message: string): void => {
      state.failure = message;
      stopMonitor();
      killGroup();
    };
    const sample = (): void => {
      if (settled || typeof pid !== "number" || pid <= 0) return;
      if (state.memoryLimitTriggered || state.failure !== undefined) return;
      let snapshot: ProcessTreeSnapshot | ProcessTreeFailure;
      try {
        snapshot = options.monitor.addon.sampleProcessTree(pid);
      } catch {
        failMonitor("native sampler threw");
        return;
      }
      if (!snapshot.ok) {
        if (rootExitVerified()) {
          stopMonitor();
          return;
        }
        if (snapshot.code === "root_not_found") {
          stopMonitor();
          monitorDecisionTimer = setTimeout(() => {
            monitorDecisionTimer = undefined;
            if (settled || state.memoryLimitTriggered || state.failure !== undefined) return;
            if (rootExitVerified()) return;
            failMonitor("root process is not present in the process snapshot");
          }, ROOT_EXIT_CONFIRM_MS);
          return;
        }
        failMonitor("native sampler reported unavailable accounting");
        return;
      }
      if (
        !Number.isFinite(snapshot.rssBytes) ||
        !Number.isFinite(snapshot.cpuMs) ||
        !Number.isInteger(snapshot.processCount) ||
        snapshot.rssBytes < 0 ||
        snapshot.cpuMs < 0
      ) {
        if (rootExitVerified()) {
          stopMonitor();
          return;
        }
        failMonitor("native sampler returned a malformed process tree snapshot");
        return;
      }
      if (snapshot.processCount <= 0) {
        if (rootExitVerified()) {
          stopMonitor();
          return;
        }
        failMonitor("native sampler reported zero processes while the workload root was still active");
        return;
      }
      state.samples += 1;
      if (snapshot.rssBytes > state.peakTreeRssBytes) state.peakTreeRssBytes = snapshot.rssBytes;
      if (snapshot.cpuMs > state.peakTreeCpuMs) state.peakTreeCpuMs = snapshot.cpuMs;
      if (snapshot.processCount > state.peakProcessCount) state.peakProcessCount = snapshot.processCount;
      if (snapshot.rssBytes > state.memoryLimitBytes) {
        state.memoryLimitTriggered = true;
        stopMonitor();
        killGroup();
        return;
      }
      if (!released && options.release !== undefined) {
        try {
          writeFileSync(options.release.path, "go\n", { mode: 0o600 });
          released = true;
        } catch {
          failMonitor("helper activation barrier could not be released");
        }
      }
    };
    if (!aborted) {
      sample();
      monitorTimer = setInterval(sample, options.monitor.sampleIntervalMs);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutOverflow) return;
      if (stdoutBytes + chunk.length > MAX_STDOUT_BYTES) {
        stdoutOverflow = true;
        killGroup();
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length >= MAX_STDERR_BYTES) return;
      const text = chunk.toString("utf8");
      stderr += text.slice(0, MAX_STDERR_BYTES - stderr.length);
    });

    const finalizeSpawnError = (error: Error): void => {
      spawnError = error;
      clearTimers();
      if (monitorTimer !== undefined) clearInterval(monitorTimer);
      killGroup();
      finish({
        stdout: Buffer.alloc(0),
        stderr,
        stdoutOverflow: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError,
        wallMs: Date.now() - started,
        aborted,
        ...(typeof pid === "number" ? { pid } : {}),
        monitor: snapshotManagedMonitor(state),
      });
    };
    child.once("error", finalizeSpawnError);

    const requestStream =
      options.requestFd === 3
        ? (child.stdio[3] as { end?: (chunk?: Uint8Array) => void; on?: (event: string, listener: () => void) => void } | null | undefined)
        : child.stdin;
    requestStream?.on?.("error", () => {
      // A helper that rejects an oversized frame may close before the parent finishes writing.
    });
    if (typeof pid === "number") {
      try {
        requestStream?.end?.(options.requestFrame);
      } catch {
        // Reported through the child's exit path.
      }
    }

    child.once("close", (code, signal) => {
      clearTimers();
      if (typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Group already gone; best-effort cleanup after close.
        }
      }
      const stdout = stdoutOverflow ? Buffer.alloc(0) : Buffer.concat(stdoutChunks);
      stdoutChunks = [];
      finish({
        stdout,
        stderr,
        stdoutOverflow,
        exitCode: code,
        signal,
        timedOut,
        spawnError,
        wallMs: Date.now() - started,
        aborted,
        ...(typeof pid === "number" ? { pid } : {}),
        monitor: snapshotManagedMonitor(state),
      });
    });
  });
}

export interface SyncCommandOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly input?: string;
  readonly timeoutMs: number;
  readonly maxBuffer: number;
}

export interface SyncCommandResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

/**
 * Fixed environment for trusted host probes. Nothing is inherited from `process.env`, so a caller
 * cannot smuggle Git routing/config overrides (`GIT_DIR`, `GIT_WORK_TREE`, global config, etc.)
 * into the probe. `PATH` lists only system directories for the fixed absolute executable.
 */
export const SANITIZED_HOST_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: "/usr/bin:/bin",
  HOME: "/nonexistent",
  XDG_CONFIG_HOME: "/nonexistent",
  LANG: "C",
  LC_ALL: "C",
  TZ: "UTC",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
});

export interface SanitizedHostCommandOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly maxBuffer: number;
}

/**
 * Run one bounded trusted host tool with a fixed sanitized environment and no shell. Only
 * absolute fixed executables are passed by the platform caller; output and time are bounded.
 */
export function spawnSanitizedHostCommand(
  options: SanitizedHostCommandOptions,
): SyncCommandResult {
  return spawnSyncCommand({
    command: options.command,
    args: options.args,
    env: SANITIZED_HOST_ENV,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    timeoutMs: options.timeoutMs,
    maxBuffer: options.maxBuffer,
  });
}

/**
 * Run one bounded asset-inspection or native-build helper synchronously without a shell. Used only
 * for trusted host assets (`otool`, `ldd`, the local C compiler for the native monitor addon).
 */
export function spawnSyncCommand(options: SyncCommandOptions): SyncCommandResult {
  const result = spawnSync(options.command, [...options.args], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: { ...options.env } }),
    ...(options.input === undefined ? {} : { input: options.input }),
    encoding: "utf8",
    timeout: options.timeoutMs,
    maxBuffer: options.maxBuffer,
    killSignal: "SIGKILL",
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out: {
    status: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    errorCode?: string;
    errorMessage?: string;
  } = {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
  if (result.error !== undefined) {
    const error = result.error as NodeJS.ErrnoException;
    if (typeof error.code === "string") out.errorCode = error.code;
    out.errorMessage = error.message.slice(0, 400);
  }
  return out;
}

// ------------------------------------------------------------------ operator-approved local commands

export interface LocalCommandExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly spawnError: boolean;
  /** Wall-clock time the process exited and its stdio closed (or the spawn failed). */
  readonly completedAt: number;
}

export interface LocalCommandReadiness {
  readonly ok: boolean;
  readonly pid?: number;
}

/**
 * One directly spawned (no shell) local command process with a bounded end-of-output tail. The
 * process runs in its own process group so timeout/cancel cleanup can terminate its children;
 * only the tail bytes are retained in memory and no host descriptors leak into it.
 */
export interface LocalCommandProcess {
  readonly ready: Promise<LocalCommandReadiness>;
  readonly closed: Promise<LocalCommandExitInfo>;
  kill(): void;
  isExited(): boolean;
  exitInfo(): LocalCommandExitInfo | null;
  snapshotTail(maxBytes: number): { readonly text: string; readonly truncated: boolean };
}

export interface SpawnLocalCommandOptions {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly maxTailBytes: number;
  /** Clock used to record actual completion time; defaults to `Date.now`. */
  readonly now?: () => number;
}

export function spawnLocalCommand(options: SpawnLocalCommandOptions): LocalCommandProcess {
  const executable = options.argv[0] ?? "";
  const args = options.argv.slice(1);
  const maxTail = Math.max(1, Math.floor(options.maxTailBytes));
  const now = options.now ?? (() => Date.now());
  let chunks: Buffer[] = [];
  let retainedBytes = 0;
  let totalBytes = 0;
  let exited = false;
  let rootExited = false;
  let exitState: LocalCommandExitInfo | null = null;
  let spawnReady = false;
  let resolveReady: ((value: LocalCommandReadiness) => void) | undefined;
  let resolveClosed: ((value: LocalCommandExitInfo) => void) | undefined;
  const ready = new Promise<LocalCommandReadiness>((resolve) => {
    resolveReady = resolve;
  });
  const closed = new Promise<LocalCommandExitInfo>((resolve) => {
    resolveClosed = resolve;
  });
  let pid: number | undefined;

  const settleReady = (value: LocalCommandReadiness): void => {
    if (spawnReady) return;
    spawnReady = true;
    resolveReady?.(value);
  };
  const settleClosed = (value: Omit<LocalCommandExitInfo, "completedAt">): void => {
    if (exitState !== null) return;
    exitState = { ...value, completedAt: now() };
    exited = true;
    settleReady(
      exitState.spawnError ? { ok: false } : { ok: true, ...(pid === undefined ? {} : { pid }) },
    );
    resolveClosed?.(exitState);
  };
  const append = (chunk: Buffer): void => {
    totalBytes += chunk.length;
    if (chunk.length >= maxTail) {
      chunks = [Buffer.from(chunk.subarray(chunk.length - maxTail))];
      retainedBytes = maxTail;
      return;
    }
    chunks.push(Buffer.from(chunk));
    retainedBytes += chunk.length;
    while (retainedBytes > maxTail && chunks.length > 0) {
      const excess = retainedBytes - maxTail;
      const first = chunks[0] as Buffer;
      if (first.length <= excess) {
        chunks.shift();
        retainedBytes -= first.length;
      } else {
        chunks[0] = first.subarray(excess);
        retainedBytes -= excess;
      }
    }
  };
  const kill = (): void => {
    // Never signal the numeric PID/PGID after the root exits: the OS may already have recycled
    // either identifier. Cleanup still waits for `closed` before releasing a checkout.
    if (rootExited || exitState !== null) return;
    if (typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // The process group may already be gone.
      }
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The child may already be gone.
      }
    }
  };

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(executable, args, {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      shell: false,
    });
  } catch {
    settleReady({ ok: false });
    settleClosed({ code: null, signal: null, spawnError: true });
    return {
      ready,
      closed,
      kill,
      isExited: () => true,
      exitInfo: () => exitState,
      snapshotTail: () => ({ text: "", truncated: false }),
    };
  }
  pid = child.pid;
  // The child is detached and may outlive a graceful daemon stop; never keep the daemon's event
  // loop alive solely because a long-running approved command is still on its stdio pipes.
  child.unref();
  (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
  (child.stderr as unknown as { unref?: () => void } | null)?.unref?.();
  child.once("spawn", () => {
    settleReady({ ok: true, ...(pid === undefined ? {} : { pid }) });
  });
  child.once("exit", () => {
    rootExited = true;
  });
  child.stdout?.on("data", (chunk: Buffer) => append(chunk));
  child.stderr?.on("data", (chunk: Buffer) => append(chunk));
  child.once("error", () => {
    kill();
    settleClosed({ code: null, signal: null, spawnError: true });
  });
  child.once("close", (code, signal) => {
    settleClosed({ code, signal, spawnError: false });
  });

  return {
    ready,
    closed,
    kill,
    isExited: () => exited,
    exitInfo: () => exitState,
    snapshotTail(maxBytes: number): { readonly text: string; readonly truncated: boolean } {
      const joined = Buffer.concat(chunks, retainedBytes);
      const limit = Math.max(0, Math.min(Math.floor(maxBytes), maxTail));
      const slice = joined.length > limit ? joined.subarray(joined.length - limit) : joined;
      let start = 0;
      while (start < slice.length && start < 3 && ((slice[start] as number) & 0xc0) === 0x80) {
        start += 1;
      }
      return {
        text: slice.subarray(start).toString("utf8"),
        truncated: totalBytes > limit,
      };
    },
  };
}
