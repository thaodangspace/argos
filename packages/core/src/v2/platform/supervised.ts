/**
 * Production supervisor for the Argos v2 workflow helper (macOS and Linux only).
 *
 * Each compile, schema extraction or replay runs in a separate Node helper process launched
 * directly from the host with a fixed minimal environment, a per-run private tool/work directory,
 * a bounded single-use request/response channel and a pre-execution monitor barrier: the helper
 * cannot read its request until the sampled workload-tree RSS monitor has produced a valid first
 * sample. The launch keeps V8 heap, wall/compiler time, evaluation CPU limit and process-group
 * cleanup, while failing closed when monitoring or pinned assets are unavailable.
 *
 * Planned admission freezes artifacts, versions and history; this supervisor never reinterprets
 * durable data and keeps the pinned compiler path explicit. The helper runs with operator
 * authority: workflow source is trusted (`node:vm` is only for deterministic replay).
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { V2_LIMITS } from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import {
  spawnManagedChild,
  type ManagedChildResult,
} from "./helper.js";
import {
  isExecutableFile,
  prepareMonitoredAddon,
  requireRegularAsset,
} from "./native.js";

const MAX_FRAME_BYTES = V2_LIMITS.maxFrameBytes;
const COMPILE_HEAP_LIMIT_MB = 128;
const EVAL_HEAP_LIMIT_MB = 64;
const RESOURCE_SAMPLE_INTERVAL_MS = 20;
const COMPILE_PARENT_TIMEOUT_MS = V2_LIMITS.compileMs + 15_000;
const EVAL_PARENT_WATCHDOG_MS = V2_LIMITS.evalWallMs;

const MIN_ENV = Object.freeze({ LANG: "C", LC_ALL: "C", TZ: "UTC" }) satisfies Readonly<Record<string, string>>;

const platformDir = dirname(fileURLToPath(import.meta.url));
const assetsDir = resolve(platformDir, "../../../assets/v2");
const helperAssetPath = join(assetsDir, "helper.mjs");

const REAL_NODE = ((): string => {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
})();

export type IsolatedHelperMode = "compile" | "schema" | "replay";

export interface CompilerConfinementAsset {
  readonly libDir: string;
  readonly binary: string;
  readonly version: string;
}

export interface IsolatedHelperLaunch {
  readonly mode: IsolatedHelperMode;
  readonly requestFrame: Uint8Array;
  readonly compiler?: CompilerConfinementAsset;
  /** Optional cancellation; aborts the supervised helper process group. */
  readonly signal?: AbortSignal;
}

export interface IsolatedHelperExecution {
  readonly mode: IsolatedHelperMode;
  readonly stdout: Uint8Array;
}

function firstExecutable(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Run one bounded helper request in a fresh supervised Node helper process. The request frame is
 * never inspected in the host process: source policy, compilation, schema extraction and replay
 * all happen inside the helper. Fails closed on unsupported platform, missing helper asset,
 * missing pinned compiler asset or unavailable workload-tree accounting before any launch.
 */
export async function runIsolatedHelper(input: IsolatedHelperLaunch): Promise<IsolatedHelperExecution> {
  if (input.mode !== "compile" && input.mode !== "schema" && input.mode !== "replay") {
    throw new ArgosV2Error("invalid_request", "unsupported helper mode");
  }
  if (!(input.requestFrame instanceof Uint8Array)) {
    throw new ArgosV2Error("invalid_request", "helper request frame must be bytes");
  }
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    throw new ArgosV2Error("unsupported_platform", `the supervised helper is not implemented for ${platform}`);
  }
  requireRegularAsset(helperAssetPath, "isolation_unavailable", "supervised helper");
  const isCompile = input.mode === "compile";
  if (isCompile) {
    if (input.compiler === undefined) {
      throw new ArgosV2Error("isolation_unavailable", "the pinned compiler asset is required for compile");
    }
    if (!isExecutableFile(input.compiler.binary) || !existsSync(input.compiler.libDir)) {
      throw new ArgosV2Error("isolation_unavailable", "the pinned compiler asset is unavailable");
    }
  }
  if (!isExecutableFile(REAL_NODE)) {
    throw new ArgosV2Error("isolation_unavailable", "the Node executable is unavailable");
  }
  const cpuLauncher = isCompile
    ? null
    : (() => {
        const shell = firstExecutable(["/bin/sh", "/usr/bin/sh"]);
        if (shell === null) {
          throw new ArgosV2Error("isolation_unavailable", "the shell is unavailable for the CPU limit launcher");
        }
        const env = firstExecutable(["/usr/bin/env", "/bin/env"]);
        if (env === null) {
          throw new ArgosV2Error("isolation_unavailable", "the environment sanitizer (/usr/bin/env) is unavailable");
        }
        return { shell, env };
      })();
  const compiler = isCompile ? (input.compiler ?? null) : null;
  // Pre-execution monitor barrier: fail closed before creating or launching any helper process.
  const addon = prepareMonitoredAddon();
  // Each launch gets a fresh private tool/work directory removed in the finally cleanup.
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-helper-")));
  try {
    chmodSync(tempRoot, 0o700);
    const workDir = join(tempRoot, "work");
    const toolDir = join(tempRoot, "tool");
    mkdirSync(workDir, { mode: 0o700 });
    mkdirSync(toolDir, { mode: 0o700 });
    copyFileSync(helperAssetPath, join(toolDir, "helper.mjs"));
    chmodSync(join(toolDir, "helper.mjs"), 0o600);
    writeFileSync(join(toolDir, "package.json"), '{"type":"module"}\n', { mode: 0o600 });

    const heap = isCompile ? COMPILE_HEAP_LIMIT_MB : EVAL_HEAP_LIMIT_MB;
    const nodeArgs = [
      `--max-old-space-size=${String(heap)}`,
      join(toolDir, "helper.mjs"),
      `--mode=${input.mode}`,
      `--work-dir=${workDir}`,
      "--input-fd=0",
      "--handshake",
    ];
    if (compiler !== null) nodeArgs.push(`--compiler=${compiler.binary}`);
    const cpuSeconds = Math.ceil(V2_LIMITS.evalCpuMs / 1000);
    const minimumEnvArgs = Object.entries(MIN_ENV).map(([key, value]) => `${key}=${value}`);
    const result = await spawnManagedChild({
      command: cpuLauncher !== null ? cpuLauncher.shell : REAL_NODE,
      args:
        cpuLauncher !== null
          ? [
              "-c",
              `ulimit -t ${String(cpuSeconds)} || exit 125; exec "$@"`,
              "sh",
              cpuLauncher.env,
              "-i",
              ...minimumEnvArgs,
              REAL_NODE,
              ...nodeArgs,
            ]
          : nodeArgs,
      env: { ...MIN_ENV },
      cwd: workDir,
      requestFrame: input.requestFrame,
      requestFd: 0,
      timeoutMs: isCompile ? COMPILE_PARENT_TIMEOUT_MS : EVAL_PARENT_WATCHDOG_MS,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      release: { path: join(workDir, ".go") },
      monitor: {
        addon,
        memoryLimitBytes: V2_LIMITS.helperMemoryBytes,
        sampleIntervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
        cpuLimitMs: isCompile ? null : V2_LIMITS.evalCpuMs,
      },
    });
    return interpretManagedChildResult(input.mode, result);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/**
 * Interpret one managed-child result. A frame is accepted only when the child exited cleanly with
 * status 0 and no terminating signal; a valid-looking frame followed by a non-zero exit or signal
 * is never accepted.
 */
export function interpretManagedChildResult(
  mode: IsolatedHelperMode,
  result: ManagedChildResult,
): IsolatedHelperExecution {
  if (result.aborted === true) {
    throw new ArgosV2Error("operation_failed", "the helper was cancelled");
  }
  if (result.spawnError !== null) {
    throw new ArgosV2Error("isolation_unavailable", "the helper could not be started");
  }
  if (result.monitor.failure !== undefined) {
    throw new ArgosV2Error("resource_monitor_unavailable", "the workload-tree monitor failed closed");
  }
  if (result.monitor.memoryLimitTriggered) {
    throw new ArgosV2Error(
      "memory_limit_exceeded",
      `the workload tree exceeded its ${String(result.monitor.memoryLimitBytes)} byte sampled total-RSS threshold`,
    );
  }
  const cpuLimitMs = result.monitor.cpuLimitMs;
  const cpuTriggered =
    cpuLimitMs !== null &&
    !result.timedOut &&
    (result.signal === "SIGXCPU" ||
      result.exitCode === 128 + 24 ||
      (result.signal === "SIGKILL" && result.monitor.peakTreeCpuMs >= cpuLimitMs * 0.75));
  if (cpuTriggered) {
    throw new ArgosV2Error(
      "evaluation_cpu_limit",
      `the evaluation exceeded its ${String(cpuLimitMs)} ms OS CPU limit`,
    );
  }
  if (result.timedOut) {
    throw new ArgosV2Error(
      mode === "compile" ? "compilation_timeout" : "evaluation_wall_limit",
      mode === "compile"
        ? "compilation exceeded its wall limit"
        : mode === "schema"
          ? "schema extraction exceeded its wall limit"
          : "workflow evaluation exceeded its wall limit",
    );
  }
  if (result.exitCode === 125 && result.stdout.length < 4) {
    throw new ArgosV2Error("resource_limit_unavailable", "the launcher could not install the OS CPU limit (fail closed)");
  }
  if (result.stdoutOverflow) {
    throw new ArgosV2Error("frame_too_large", "helper response exceeded the parent frame bound");
  }
  if (result.signal !== null || result.exitCode !== 0) {
    throw new ArgosV2Error(
      "helper_exited",
      `helper did not exit cleanly (code ${String(result.exitCode)}, signal ${String(result.signal)})`,
    );
  }
  if (result.stdout.length < 4) {
    throw new ArgosV2Error(
      "helper_exited",
      `helper exited (code ${String(result.exitCode)}, signal ${String(result.signal)}) without a response frame`,
    );
  }
  return { mode, stdout: result.stdout };
}

/** Maximum IPC frame size accepted on the private helper channel. */
export const HELPER_MAX_FRAME_BYTES = MAX_FRAME_BYTES;

/** Helper-side profile asset path (also used by negative tests that inspect packaged assets). */
export const HELPER_ASSET_PATH = helperAssetPath;
