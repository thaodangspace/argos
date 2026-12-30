/**
 * Argos v2 E2E-only supervised helper runner (macOS + Linux).
 *
 * This is trusted test probe code, not production code. It launches the probe helper as a separate
 * Node helper process with a fixed minimal environment, a fresh private work directory, a bounded
 * single-use request/response frame, a pre-execution activation barrier and the sampled
 * workload-tree RSS/CPU monitor. Source is trusted like production supervised helpers; no OS
 * sandbox, namespace, chroot, seccomp or root privilege is used.
 *
 * Nothing here opens v1 state or uses real credentials.
 */

import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_FRAME_BYTES = 1024 * 1024;
export const MAX_SOURCE_BYTES = 256 * 1024;
export const MAX_RESULT_BYTES = 64 * 1024;
export const EVAL_TIMEOUT_MS = 1_000;
export const EVAL_HEAP_LIMIT_MB = 64;
export const COMPILE_HEAP_LIMIT_MB = 128;
export const COMPILE_TIMEOUT_MS = 30_000;
/**
 * Operator-approved sampled total-RSS threshold for the workload tree (helper plus compiler/eval
 * descendants) under decision B. This is a sampled monitor, not a hard cap: transient overshoot is
 * possible and interval occurrence is not guaranteed. The entire tree is killed on observed
 * excess; unavailable or incomplete accounting fails closed. An explicit hard-only requirement is
 * still refused by `probeHardTreeRssCapability` before launch.
 */
export const WORKLOAD_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
export const EVAL_CPU_LIMIT_MS = 2_000;
export const EVAL_PARENT_WATCHDOG_MS = 5_000;
export const RESOURCE_SAMPLE_INTERVAL_MS = 20;

/** Stable refusal code for approved execution when no hard aggregate-RSS mechanism is proven. */
export const HARD_TREE_RSS_CAP_REFUSAL_CODE = "hard_tree_rss_cap_unsupported" as const;

export interface HardTreeRssCapability {
  readonly supported: boolean;
  readonly platform: string;
  readonly mechanism: null;
  readonly code?: typeof HARD_TREE_RSS_CAP_REFUSAL_CODE;
  readonly reason: string;
}

/**
 * Conservative preflight for the operator-approved hard 256 MiB total-RSS ceiling across the whole
 * workload tree (helper plus compiler/evaluator descendants). Only a proven unprivileged kernel hard
 * aggregate mechanism may return `supported: true`. macOS has no cgroup memory controller and Linux
 * cgroup v2 memory limits require root or a delegated writable hierarchy (unprivileged cgroup2
 * mount returns EPERM and memory.max is root-owned); per-process rlimits are not aggregate.
 * Per-process limits, heap ceilings, cgroup charge and VM size are not substitutes. Sampling is
 * diagnostic only and is never an approved fallback.
 */
export function probeHardTreeRssCapability(platform: NodeJS.Platform = process.platform): HardTreeRssCapability {
  if (platform === "darwin") {
    return {
      supported: false,
      platform,
      mechanism: null,
      code: HARD_TREE_RSS_CAP_REFUSAL_CODE,
      reason:
        "macOS provides no unprivileged kernel hard aggregate-RSS limit for a workload tree " +
        "(no cgroup memory controller; per-process rlimits are not aggregate)",
    };
  }
  if (platform === "linux") {
    return {
      supported: false,
      platform,
      mechanism: null,
      code: HARD_TREE_RSS_CAP_REFUSAL_CODE,
      reason:
        "Linux cgroup v2 memory limits require root or a delegated writable cgroup hierarchy " +
        "(unprivileged cgroup2 mount returns EPERM and memory.max is not writable); per-process rlimits are not aggregate",
    };
  }
  return {
    supported: false,
    platform,
    mechanism: null,
    code: HARD_TREE_RSS_CAP_REFUSAL_CODE,
    reason: `no proven unprivileged hard aggregate-RSS mechanism exists for ${platform}`,
  };
}

/** The only variables the helper receives; the launcher strips everything else. */
export const PROBE_MINIMUM_ENV = Object.freeze({ LANG: "C", LC_ALL: "C", TZ: "UTC" }) satisfies Readonly<Record<string, string>>;

export type ProbeMode = "compile" | "eval" | "env";

export interface ProbeError {
  readonly code: string;
  readonly message: string;
  readonly diagnostics?: readonly string[];
}

export interface HelperMetrics {
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly maxRssBytes: number;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
}

export interface CompilerStats {
  readonly files?: number;
  readonly lines?: number;
  readonly memoryUsedK?: number;
  readonly totalTimeS?: number;
}

export interface CompileValue {
  readonly compiled: string;
  readonly stats?: CompilerStats;
  /** The variable names the helper configures for the pinned compiler child (never values). */
  readonly compilerEnvConfiguredKeys?: readonly string[];
}

export interface RuntimeCalls {
  readonly agentCalls?: number;
  readonly gateCalls?: number;
  readonly parallelCalls?: number;
  readonly maxWorkers?: number;
}

export interface EvalValue {
  readonly value: unknown;
  readonly calls: RuntimeCalls | null;
}

export interface EnvProbeValue {
  readonly platform: string;
  readonly node: string;
  readonly uid: number | null;
  readonly observedEnvKeys: readonly string[];
  readonly observedEnvValues: Readonly<Record<string, string | null>>;
  readonly observedEnvTokenPresent: boolean;
  readonly inheritedFdAttempts: readonly { readonly ok: boolean; readonly error?: string }[];
}

export interface FrameSizes {
  readonly requestPayloadBytes: number;
  readonly requestFrameBytes: number;
  readonly responsePayloadBytes: number;
  readonly responseFrameBytes: number;
}

export interface ProbeResourceMetrics {
  /** Sampled total RSS threshold for the entire workload tree (helper + compiler/eval descendants). */
  readonly memoryLimitBytes: number;
  readonly sampleIntervalMs: number;
  readonly samples: number;
  readonly peakTreeRssBytes: number;
  readonly peakTreeCpuMs: number;
  readonly peakProcessCount: number;
  readonly memoryLimitTriggered: boolean;
  readonly cpuLimitMs: number | null;
  readonly cpuLimitTriggered: boolean;
  readonly monitor: "native-sampled-process-tree";
}

export interface ProbeProcessInfo {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stderr: string;
}

export interface ProbeResult<T = unknown> {
  readonly ok: boolean;
  readonly mode: string;
  readonly value?: T;
  readonly error?: ProbeError;
  readonly metrics?: HelperMetrics;
  readonly frame: FrameSizes;
  readonly wallMs: number;
  readonly process: ProbeProcessInfo;
  /** Sampling/limit evidence for the whole workload tree (parent-measured). */
  readonly resources?: ProbeResourceMetrics;
  /** Per-run marker carried in the helper argv so the E2E test can prove no process leaked. */
  readonly marker?: string;
}

export interface IsolatedProbeOptions {
  /** Test-only platform override (used to exercise the unsupported-host refusal). */
  readonly platformOverride?: NodeJS.Platform;
  /** Parent wall watchdog; defaults are 45 s compile, 15 s other modes. */
  readonly timeoutMs?: number;
  /** V8 old-space ceiling in MiB. */
  readonly heapLimitMb?: number;
  /** Total-RSS threshold for the sampled monitor (default 256 MiB; not a hard cap). */
  readonly memoryLimitBytes?: number;
  /** Sampling interval for the parent tree monitor (default 20 ms). */
  readonly sampleIntervalMs?: number;
  /** Eval CPU limit in ms (default 2000); installed as RLIMIT_CPU, not only sampled. */
  readonly evalCpuLimitMs?: number;
  /** Test-only override for the compiled native addon path (fail-closed path tests). */
  readonly nativeAddonPath?: string;
  /** Test-only deterministic benign compiler fixture (30 s timeout and tree-memory proofs). */
  readonly syntheticCompiler?: {
    readonly mode: "timeout" | "allocate";
    readonly megabytes?: number;
    readonly marker: string;
    /** Optional pre-allocation delay (ms) so the benign child can be observed before excess. */
    readonly delayMs?: number;
  };
  /**
   * Explicit hard-only requirement gate (retained for callers that demand a proven unprivileged
   * hard aggregate-RSS mechanism): refuse before resolving primitives, building monitors or
   * spawning when none exists. Approved execution under operator decision B uses the sampled
   * workload-tree monitor and does not set this; there is no unmonitored fallback.
   */
  readonly requireHardTreeRssCap?: boolean;
}

export interface CompileProbeRequest {
  readonly source: string;
  readonly sdkTypes: string;
  readonly extraFiles?: readonly { readonly path: string; readonly contents: string }[];
}

export interface EvalProbeRequest {
  readonly compiled: string;
  readonly sdkRuntime: string;
  readonly input: unknown;
  readonly scripted: Record<string, unknown>;
  readonly limits?: { readonly timeoutMs?: number };
}

export interface EnvProbeRequest {
  readonly tokenEnvName?: string;
  readonly inheritedFd?: number;
}

const probesDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(probesDir, "../../../../../..");
const helperSourcePath = join(probesDir, "helper.ts");
const REAL_NODE = ((): string => {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
})();

interface CompilerLocation {
  readonly libDir: string;
  readonly binary: string;
}

export interface NativeAddonApi {
  lockFcntl(fd: number): number;
  unlockFcntl(fd: number): number;
  lockFlock(fd: number): number;
  unlockFlock(fd: number): number;
  sampleProcessTree(rootPid: number):
    | { readonly ok: true; readonly rssBytes: number; readonly cpuMs: number; readonly processCount: number }
    | { readonly ok: false; readonly error: string; readonly code?: string };
}

export interface NativeAddonBuildResult {
  readonly ok: boolean;
  readonly path?: string;
  readonly error?: ProbeError;
}

function findNodeIncludeDir(): string | null {
  const candidates: string[] = [];
  const nodedir = (process.config.variables as Record<string, unknown>)["nodedir"];
  if (typeof nodedir === "string" && nodedir.length > 0) {
    candidates.push(join(nodedir, "include", "node"));
  }
  candidates.push(
    resolve(dirname(process.execPath), "..", "include", "node"),
    join(dirname(process.execPath), "include", "node"),
    "/usr/local/include/node",
    "/opt/homebrew/include/node",
    "/usr/include/node",
  );
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "node_api.h"))) return candidate;
  }
  return null;
}

function findNativeCompilerDriver(): string | null {
  const override = process.env["CC"];
  if (override !== undefined && override.trim().length > 0 && isExecutableFile(override.trim())) {
    return override.trim();
  }
  const candidates = ["/usr/bin/cc", "/usr/bin/clang", "/usr/bin/gcc"];
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const pathEnv = process.env["PATH"] ?? "";
  for (const directory of pathEnv.split(":")) {
    if (directory.length === 0) continue;
    for (const name of ["cc", "clang", "gcc"]) {
      const candidate = join(directory, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Compile the E2E-only `native.c` addon with the platform compiler and Node headers. Returns a
 * refusal (never a fake fallback) when the toolchain or source asset is unavailable.
 */
export function buildNativeProbeAddon(outputDirectory: string): NativeAddonBuildResult {
  const source = join(probesDir, "native.c");
  if (!existsSync(source)) {
    return {
      ok: false,
      error: { code: "resource_monitor_unavailable", message: `native probe addon source is missing: ${source}` },
    };
  }
  const includeDir = findNodeIncludeDir();
  if (includeDir === null) {
    return {
      ok: false,
      error: { code: "resource_monitor_unavailable", message: "Node-API headers (node_api.h) are unavailable" },
    };
  }
  const driver = findNativeCompilerDriver();
  if (driver === null) {
    return {
      ok: false,
      error: { code: "resource_monitor_unavailable", message: "a C compiler (cc/clang/gcc) is unavailable" },
    };
  }
  mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
  const output = join(outputDirectory, "argos_v2_probe_native.node");
  const args = [
    ...(process.platform === "darwin"
      ? ["-dynamiclib", "-undefined", "dynamic_lookup"]
      : ["-shared"]),
    "-O2",
    "-fPIC",
    "-I",
    includeDir,
    "-o",
    output,
    source,
  ];
  const compiled = spawnSync(driver, args, {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C", LC_ALL: "C", TZ: "UTC" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (compiled.error !== undefined || compiled.status !== 0 || !existsSync(output)) {
    try {
      rmSync(output, { force: true });
    } catch {
      // Nothing was emitted.
    }
    const detail = `${compiled.stderr ?? ""} ${compiled.error?.message ?? ""}`.trim().slice(0, 400);
    return {
      ok: false,
      error: {
        code: "resource_monitor_unavailable",
        message: `could not compile the native probe addon: ${detail || `exit ${String(compiled.status)}`}`,
      },
    };
  }
  chmodSync(output, 0o600);
  return { ok: true, path: output };
}

function loadNativeAddon(path: string): NativeAddonApi | string {
  try {
    if (!existsSync(path) || !lstatSync(path).isFile()) return `native addon file is unavailable: ${path}`;
    const require = createRequire(import.meta.url);
    const loaded = require(path) as Partial<NativeAddonApi>;
    const required: readonly (keyof NativeAddonApi)[] = [
      "lockFcntl",
      "unlockFcntl",
      "lockFlock",
      "unlockFlock",
      "sampleProcessTree",
    ];
    for (const key of required) {
      if (typeof loaded[key] !== "function") return `native addon is missing ${key}`;
    }
    return loaded as NativeAddonApi;
  } catch (error) {
    return error instanceof Error ? error.message.slice(0, 300) : "native addon failed to load";
  }
}

let cachedMonitorAddon: { readonly path: string; readonly api: NativeAddonApi } | undefined;
let cachedMonitorAddonDir: string | undefined;
let monitorAddonExitRegistered = false;

/** Remove the process-wide compiled addon cache (tests call it in afterAll; exit also cleans). */
export function cleanupNativeProbeAddonCache(): void {
  if (cachedMonitorAddonDir !== undefined) {
    try {
      rmSync(cachedMonitorAddonDir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
    cachedMonitorAddonDir = undefined;
  }
  cachedMonitorAddon = undefined;
}

function monitorAddonFor(
  options: { readonly nativeAddonPath?: string } = {},
): { readonly ok: true; readonly addon: NativeAddonApi } | { readonly ok: false; readonly error: ProbeError } {
  if (options.nativeAddonPath !== undefined) {
    const loaded = loadNativeAddon(options.nativeAddonPath);
    if (typeof loaded === "string") {
      return { ok: false, error: { code: "resource_monitor_unavailable", message: loaded } };
    }
    return { ok: true, addon: loaded };
  }
  if (cachedMonitorAddon !== undefined) return { ok: true, addon: cachedMonitorAddon.api };
  const directory = mkdtempSync(join(tmpdir(), "argos-v2-native-"));
  chmodSync(directory, 0o700);
  cachedMonitorAddonDir = directory;
  if (!monitorAddonExitRegistered) {
    monitorAddonExitRegistered = true;
    process.once("exit", () => cleanupNativeProbeAddonCache());
  }
  const built = buildNativeProbeAddon(directory);
  if (!built.ok || built.path === undefined) {
    cleanupNativeProbeAddonCache();
    return {
      ok: false,
      error: built.error ?? { code: "resource_monitor_unavailable", message: "native probe addon build failed" },
    };
  }
  const loaded = loadNativeAddon(built.path);
  if (typeof loaded === "string") {
    cleanupNativeProbeAddonCache();
    return { ok: false, error: { code: "resource_monitor_unavailable", message: loaded } };
  }
  // The addon is mapped into this process once loaded; unlink the temp artifact immediately so a
  // worker killed without running exit hooks cannot leave a native file behind. POSIX keeps the
  // mapped library alive until the process exits.
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // The exit hook still cleans the directory if the unlink failed.
  }
  cachedMonitorAddonDir = undefined;
  cachedMonitorAddon = { path: built.path, api: loaded };
  return { ok: true, addon: loaded };
}

export interface RssMonitorPreflightResult {
  readonly ok: boolean;
  readonly error?: ProbeError;
}

/**
 * Pre-launch accounting preflight for approved execution: load/build the native tree sampler and
 * prove it can observe a live process tree (this process). It never spawns a compiler or workload.
 * Any build/load/sample/validation failure refuses before any workload launch.
 */
export function preflightWorkloadRssMonitor(
  options: { readonly nativeAddonPath?: string } = {},
): RssMonitorPreflightResult {
  const monitorAddon = monitorAddonFor(options);
  if (!monitorAddon.ok) return { ok: false, error: monitorAddon.error };
  let snapshot: ReturnType<NativeAddonApi["sampleProcessTree"]>;
  try {
    snapshot = monitorAddon.addon.sampleProcessTree(process.pid);
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "resource_monitor_unavailable",
        message: `the workload tree monitor preflight threw: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
  if (!snapshot.ok) {
    return {
      ok: false,
      error: {
        code: "resource_monitor_unavailable",
        message: `the workload tree monitor preflight could not sample accounting: ${snapshot.error}`,
      },
    };
  }
  if (
    !Number.isFinite(snapshot.rssBytes) ||
    !Number.isFinite(snapshot.cpuMs) ||
    !Number.isInteger(snapshot.processCount) ||
    snapshot.rssBytes < 0 ||
    snapshot.cpuMs < 0 ||
    snapshot.processCount <= 0
  ) {
    return {
      ok: false,
      error: {
        code: "resource_monitor_unavailable",
        message: "the workload tree monitor preflight returned a malformed or zero-process snapshot",
      },
    };
  }
  return { ok: true };
}

interface SyntheticCompilerFixture {
  readonly location: CompilerLocation;
  readonly root: string;
}

function createSyntheticCompilerFixture(
  platform: "darwin" | "linux",
  spec: NonNullable<IsolatedProbeOptions["syntheticCompiler"]>,
): { readonly ok: true; readonly fixture: SyntheticCompilerFixture } | { readonly ok: false; readonly error: ProbeError } {
  if (!/^[A-Za-z0-9._-]{1,80}$/u.test(spec.marker)) {
    return { ok: false, error: { code: "invalid_request", message: "synthetic compiler marker must be a bounded token" } };
  }
  const megabytes = spec.megabytes ?? 0;
  if (spec.mode === "allocate" && (!Number.isInteger(megabytes) || megabytes < 1 || megabytes > 1024)) {
    return { ok: false, error: { code: "invalid_request", message: "synthetic compiler megabytes must be 1..1024" } };
  }
  const delayMs = spec.delayMs ?? 0;
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 10_000) {
    return { ok: false, error: { code: "invalid_request", message: "synthetic compiler delayMs must be 0..10000" } };
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-compiler-")));
  chmodSync(root, 0o700);
  const binary = join(root, "tsc");
  if (platform === "darwin") {
    const interpreter = REAL_NODE;
    const markerLiteral = JSON.stringify(spec.marker);
    const childScript = `process.title = ${markerLiteral}; setInterval(() => {}, 1000);`;
    const body =
      spec.mode === "timeout"
        ? [
            `process.title = ${markerLiteral};`,
            "const { spawn } = require('node:child_process');",
            `const child = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });`,
            "void child;",
            "setInterval(() => {}, 1000);",
            "",
          ].join("\n")
        : [
            `process.title = ${markerLiteral};`,
            `const megabytes = ${String(megabytes)};`,
            `const delayMs = ${String(delayMs)};`,
            "const buffers = [];",
            "function allocate() {",
            "  for (let index = 0; index < megabytes; index += 1) {",
            "    buffers.push(Buffer.alloc(1024 * 1024, index & 255));",
            "  }",
            "}",
            "if (delayMs > 0) {",
            "  setTimeout(allocate, delayMs);",
            "} else {",
            "  allocate();",
            "}",
            "setInterval(() => {}, 1000);",
            "",
          ].join("\n");
    try {
      writeFileSync(binary, `#!${interpreter}\n${body}`, { mode: 0o755 });
      chmodSync(binary, 0o755);
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      return {
        ok: false,
        error: {
          code: "resource_monitor_unavailable",
          message: `could not create the synthetic compiler fixture: ${error instanceof Error ? error.message : "unknown"}`,
        },
      };
    }
    return { ok: true, fixture: { location: { libDir: root, binary }, root } };
  }
  // Linux: compile a native benign fixture. It overwrites argv[0] with the bounded marker so ps can
  // prove child cleanup, then either forks a quiet child or holds touched memory and pauses.
  const driver = findNativeCompilerDriver();
  if (driver === null) {
    rmSync(root, { recursive: true, force: true });
    return {
      ok: false,
      error: { code: "resource_monitor_unavailable", message: "a C compiler is unavailable for the synthetic compiler fixture" },
    };
  }
  const markerC = spec.marker.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const source = [
    "#include <stdlib.h>",
    "#include <string.h>",
    "#include <time.h>",
    "#include <unistd.h>",
    "#include <sys/types.h>",
    "#define FIXTURE_MARKER \"" + markerC + "\"",
    "static void retitle(int argc, char **argv) {",
    "  if (argc > 0 && argv[0] != NULL) {",
    "    size_t len = strlen(argv[0]);",
    "    size_t mlen = strlen(FIXTURE_MARKER);",
    "    size_t n = mlen < len ? mlen : len - 1;",
    "    if (n > 0) { memcpy(argv[0], FIXTURE_MARKER, n); argv[0][n] = '\\0'; }",
    "  }",
    "}",
    "int main(int argc, char **argv) {",
    "  retitle(argc, argv);",
    spec.mode === "timeout"
      ? "  pid_t child = fork(); if (child == 0) { for (;;) pause(); } for (;;) pause();"
      : `  if (${String(delayMs)} > 0) { struct timespec ts; ts.tv_sec = ${String(Math.floor(delayMs / 1000))}; ts.tv_nsec = ${String((delayMs % 1000) * 1_000_000)}L; nanosleep(&ts, NULL); } size_t bytes = (size_t)${String(megabytes)} * 1024u * 1024u; char *p = (char *)malloc(bytes); if (p == NULL) return 3; for (size_t i = 0; i < bytes; i += 4096u) p[i] = (char)(i & 255); for (;;) pause();`,
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const compiled = spawnSync(driver, ["-O2", "-x", "c", "-o", binary, "-"], {
    input: source,
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C", LC_ALL: "C", TZ: "UTC" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (compiled.error !== undefined || compiled.status !== 0 || !existsSync(binary)) {
    rmSync(root, { recursive: true, force: true });
    return {
      ok: false,
      error: {
        code: "resource_monitor_unavailable",
        message: `could not compile the synthetic compiler fixture: ${(compiled.stderr ?? compiled.error?.message ?? "").slice(0, 300)}`,
      },
    };
  }
  chmodSync(binary, 0o755);
  return { ok: true, fixture: { location: { libDir: root, binary }, root } };
}

interface MonitorState {
  readonly memoryLimitBytes: number;
  readonly sampleIntervalMs: number;
  readonly cpuLimitMs: number | null;
  samples: number;
  peakTreeRssBytes: number;
  peakTreeCpuMs: number;
  peakProcessCount: number;
  memoryTriggered: boolean;
  failure?: string;
}

interface ChildRun {
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly stdoutOverflow: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly spawnError: Error | null;
  readonly wallMs: number;
  readonly pid?: number;
  readonly marker: string;
  readonly monitor?: MonitorState;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function firstExecutable(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function resolveCompiler(platform: "darwin" | "linux"): CompilerLocation | null {
  const pkgDir = join(repoRoot, "node_modules", "@typescript", `typescript-${platform}-${process.arch}`, "lib");
  const binary = join(pkgDir, "tsc");
  if (!isExecutableFile(binary)) return null;
  const libDts = join(pkgDir, "lib.d.ts");
  if (!existsSync(libDts)) return null;
  return { libDir: pkgDir, binary };
}

function encodeRequestFrame(payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function runChild(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly request: Buffer | null;
  readonly rawHeaderBytes?: number;
  readonly requestFd?: 0 | 3;
  readonly timeoutMs: number;
  readonly marker: string;
  /** Activation barrier file created only after the first valid monitor sample. */
  readonly release?: { readonly path: string };
  readonly monitor?: {
    readonly addon: NativeAddonApi;
    readonly memoryLimitBytes: number;
    readonly sampleIntervalMs: number;
    readonly cpuLimitMs: number | null;
  };
}): Promise<ChildRun> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (result: ChildRun): void => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    let monitorState: MonitorState | undefined;
    if (input.monitor !== undefined) {
      monitorState = {
        memoryLimitBytes: input.monitor.memoryLimitBytes,
        sampleIntervalMs: input.monitor.sampleIntervalMs,
        cpuLimitMs: input.monitor.cpuLimitMs,
        samples: 0,
        peakTreeRssBytes: 0,
        peakTreeCpuMs: 0,
        peakProcessCount: 0,
        memoryTriggered: false,
      };
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(input.command, [...input.args], {
        env: input.env,
        cwd: input.cwd,
        stdio: input.requestFd === 3 ? ["ignore", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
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
        marker: input.marker,
        ...(monitorState === undefined ? {} : { monitor: monitorState }),
      });
      return;
    }
    const pid = child.pid;
    const killGroup = (): void => {
      if (typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // The group may already be gone.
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
    const stderrLimit = 64 * 1024;
    let timedOut = false;
    let spawnError: Error | null = null;
    let monitorTimer: ReturnType<typeof setInterval> | undefined;
    let monitorDecisionTimer: ReturnType<typeof setTimeout> | undefined;
    let released = input.release === undefined;
    let childExited = false;
    const clearTimers = (): void => {
      clearTimeout(watchdogTimer);
      if (monitorDecisionTimer !== undefined) {
        clearTimeout(monitorDecisionTimer);
        monitorDecisionTimer = undefined;
      }
      if (monitorTimer !== undefined) {
        clearInterval(monitorTimer);
        monitorTimer = undefined;
      }
    };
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
    const watchdogTimer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, input.timeoutMs);
    const monitorInput = input.monitor;
    if (monitorState !== undefined && monitorInput !== undefined) {
      const stopMonitor = (): void => {
        if (monitorTimer !== undefined) {
          clearInterval(monitorTimer);
          monitorTimer = undefined;
        }
      };
      const failMonitor = (message: string): void => {
        if (monitorState === undefined) return;
        monitorState.failure = message;
        stopMonitor();
        killGroup();
      };
      const sample = (): void => {
        if (settled || typeof pid !== "number" || pid <= 0) return;
        if (monitorState.memoryTriggered || monitorState.failure !== undefined) {
          return;
        }
        let snapshot: ReturnType<NativeAddonApi["sampleProcessTree"]>;
        try {
          snapshot = monitorInput.addon.sampleProcessTree(pid);
        } catch (error) {
          failMonitor(`native sampler threw: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        if (!snapshot.ok) {
          if (rootExitVerified()) {
            // Verified exit of the workload root (child exit event or no such process): a missing
            // snapshot after exit is not missing accounting while the workload is active.
            stopMonitor();
            return;
          }
          if (snapshot.code === "root_not_found") {
            // A root that disappeared between spawn and the exit event is a verified exit once the
            // child exit is observed; a root that is alive but unobservable is missing accounting
            // and fails closed after the short confirmation window.
            stopMonitor();
            monitorDecisionTimer = setTimeout(() => {
              monitorDecisionTimer = undefined;
              if (settled || monitorState.memoryTriggered || monitorState.failure !== undefined) return;
              if (rootExitVerified()) return;
              failMonitor(snapshot.error.length > 0 ? snapshot.error : "root process is not present in the process snapshot");
            }, 50);
            return;
          }
          failMonitor(snapshot.error.length > 0 ? snapshot.error : "native sampler reported unavailable accounting");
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
        monitorState.samples += 1;
        if (snapshot.rssBytes > monitorState.peakTreeRssBytes) monitorState.peakTreeRssBytes = snapshot.rssBytes;
        if (snapshot.cpuMs > monitorState.peakTreeCpuMs) monitorState.peakTreeCpuMs = snapshot.cpuMs;
        if (snapshot.processCount > monitorState.peakProcessCount) monitorState.peakProcessCount = snapshot.processCount;
        if (snapshot.rssBytes > monitorState.memoryLimitBytes) {
          monitorState.memoryTriggered = true;
          stopMonitor();
          killGroup();
          return;
        }
        if (!released && input.release !== undefined) {
          try {
            writeFileSync(input.release.path, "go\n", { mode: 0o600 });
            released = true;
          } catch {
            failMonitor("helper activation barrier could not be released");
          }
        }
      };
      sample();
      monitorTimer = setInterval(sample, monitorInput.sampleIntervalMs);
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutOverflow) return;
      if (stdoutBytes + chunk.length > MAX_FRAME_BYTES + 4 + 1) {
        stdoutOverflow = true;
        killGroup();
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length >= stderrLimit) return;
      const text = chunk.toString("utf8");
      stderr += text.slice(0, stderrLimit - stderr.length);
    });
    child.once("error", (error) => {
      spawnError = error;
      clearTimers();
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
        ...(typeof pid === "number" ? { pid } : {}),
        marker: input.marker,
        ...(monitorState === undefined ? {} : { monitor: monitorState }),
      });
    });
    child.stdin?.on("error", () => {
      // The helper may reject an oversized frame and close before the parent finishes writing.
    });
    const requestStream = input.requestFd === 3
      ? (child.stdio[3] as { end?: (chunk?: Buffer) => void; on?: (event: string, listener: () => void) => void } | null | undefined)
      : child.stdin;
    requestStream?.on?.("error", () => {
      // The helper may reject an oversized frame and close before the parent finishes writing.
    });
    if (typeof pid === "number") {
      try {
        if (input.rawHeaderBytes !== undefined) {
          const header = Buffer.allocUnsafe(4);
          header.writeUInt32BE(input.rawHeaderBytes, 0);
          requestStream?.end?.(header);
        } else if (input.request !== null) {
          requestStream?.end?.(encodeRequestFrame(input.request));
        } else {
          requestStream?.end?.();
        }
      } catch {
        // Reported through the exit path.
      }
    }
    child.once("close", (code, signal) => {
      clearTimers();
      if (typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Group already gone; cleanup is best-effort after close.
        }
      }
      const stdout = stdoutOverflow ? Buffer.alloc(0) : Buffer.concat(stdoutChunks);
      stdoutChunks = [];
      const result: ChildRun = {
        stdout,
        stderr,
        stdoutOverflow,
        exitCode: code,
        signal,
        timedOut,
        spawnError,
        wallMs: Date.now() - started,
        ...(typeof pid === "number" ? { pid } : {}),
        marker: input.marker,
        ...(monitorState === undefined ? {} : { monitor: monitorState }),
      };
      finish(result);
    });
  });
}

function parseHelperMetrics(value: unknown): HelperMetrics | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const fields = ["rssBytes", "heapUsedBytes", "maxRssBytes", "cpuUserMs", "cpuSystemMs"] as const;
  const parsed: Record<string, number> = {};
  for (const field of fields) {
    const entry = record[field];
    if (typeof entry !== "number" || !Number.isFinite(entry)) return null;
    parsed[field] = entry;
  }
  return {
    rssBytes: parsed["rssBytes"] ?? 0,
    heapUsedBytes: parsed["heapUsedBytes"] ?? 0,
    maxRssBytes: parsed["maxRssBytes"] ?? 0,
    cpuUserMs: parsed["cpuUserMs"] ?? 0,
    cpuSystemMs: parsed["cpuSystemMs"] ?? 0,
  };
}

function parseError(value: unknown): ProbeError | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record["code"] !== "string" || typeof record["message"] !== "string") return null;
  const diagnosticsRaw = record["diagnostics"];
  const diagnostics = Array.isArray(diagnosticsRaw)
    ? diagnosticsRaw.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  return {
    code: record["code"],
    message: record["message"],
    ...(diagnostics !== undefined ? { diagnostics } : {}),
  };
}

interface DecodedResponse {
  readonly ok: boolean;
  readonly mode: string;
  readonly value?: unknown;
  readonly error?: ProbeError;
  readonly metrics?: HelperMetrics;
}

function decodeHelperFrame(stdout: Buffer): DecodedResponse | ProbeError {
  if (stdout.length < 4) {
    return { code: "helper_exited", message: `helper produced no complete response frame (${String(stdout.length)} bytes)` };
  }
  const length = stdout.readUInt32BE(0);
  if (length > MAX_FRAME_BYTES) return { code: "frame_too_large", message: `helper response declared ${String(length)} bytes` };
  if (stdout.length !== length + 4) {
    return { code: "malformed_response", message: `helper response frame length mismatch (header ${String(length)}, bytes ${String(stdout.length - 4)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.subarray(4).toString("utf8"));
  } catch {
    return { code: "malformed_response", message: "helper response was not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { code: "malformed_response", message: "helper response was not an object" };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record["ok"] !== "boolean" || typeof record["mode"] !== "string") {
    return { code: "malformed_response", message: "helper response lacked ok/mode" };
  }
  const metrics = parseHelperMetrics(record["metrics"]);
  if (record["ok"]) {
    return {
      ok: true,
      mode: record["mode"],
      value: record["result"],
      ...(metrics !== null ? { metrics } : {}),
    };
  }
  const error = parseError(record["error"]);
  if (error === null) return { code: "malformed_response", message: "helper refusal lacked a valid error" };
  return {
    ok: false,
    mode: record["mode"],
    error,
    ...(metrics !== null ? { metrics } : {}),
  };
}

function resultFromRun(mode: string, run: ChildRun, requestPayloadBytes: number, requestFrameBytes: number): ProbeResult {
  const processInfo: ProbeProcessInfo = {
    ...(run.pid !== undefined ? { pid: run.pid } : {}),
    exitCode: run.exitCode,
    signal: run.signal,
    timedOut: run.timedOut,
    stderr: run.stderr,
  };
  const monitor = run.monitor;
  const cpuLimitMs = monitor === undefined ? null : monitor.cpuLimitMs;
  const cpuTriggered =
    cpuLimitMs !== null &&
    monitor !== undefined &&
    !monitor.memoryTriggered &&
    !run.timedOut &&
    (run.signal === "SIGXCPU" ||
      // A POSIX shell parent reports the child's SIGXCPU (24) as exit code 128 + 24.
      run.exitCode === 128 + 24 ||
      (run.signal === "SIGKILL" && monitor.peakTreeCpuMs >= cpuLimitMs * 0.75));
  const resources: ProbeResourceMetrics | undefined =
    monitor === undefined
      ? undefined
      : {
          memoryLimitBytes: monitor.memoryLimitBytes,
          sampleIntervalMs: monitor.sampleIntervalMs,
          samples: monitor.samples,
          peakTreeRssBytes: monitor.peakTreeRssBytes,
          peakTreeCpuMs: monitor.peakTreeCpuMs,
          peakProcessCount: monitor.peakProcessCount,
          memoryLimitTriggered: monitor.memoryTriggered,
          cpuLimitMs,
          cpuLimitTriggered: cpuTriggered,
          monitor: "native-sampled-process-tree",
        };
  const emptyFrame: FrameSizes = {
    requestPayloadBytes,
    requestFrameBytes,
    responsePayloadBytes: 0,
    responseFrameBytes: 0,
  };
  const refused = (error: ProbeError): ProbeResult => ({
    ok: false,
    mode,
    error,
    frame: emptyFrame,
    wallMs: run.wallMs,
    process: processInfo,
    ...(resources === undefined ? {} : { resources }),
    marker: run.marker,
  });
  if (run.spawnError !== null) {
    return refused({ code: "isolation_unavailable", message: run.spawnError.message });
  }
  if (monitor?.failure !== undefined) {
    return refused({
      code: "resource_monitor_unavailable",
      message: `the workload tree monitor failed closed: ${monitor.failure}`,
    });
  }
  if (monitor?.memoryTriggered === true) {
    return refused({
      code: "memory_limit_exceeded",
      message: `the workload tree exceeded its ${String(monitor.memoryLimitBytes)} byte sampled total-RSS threshold`,
    });
  }
  if (cpuTriggered) {
    return refused({
      code: "evaluation_cpu_limit",
      message: `the evaluation exceeded its ${String(cpuLimitMs)} ms OS CPU limit`,
    });
  }
  if (run.timedOut) {
    return refused({ code: "probe_timeout", message: `helper exceeded the parent wall watchdog` });
  }
  if (run.exitCode === 125 && run.stdout.length < 4) {
    return refused({
      code: "resource_limit_unavailable",
      message: "the launcher could not install the OS CPU limit (fail closed)",
    });
  }
  if (run.stdoutOverflow) {
    return refused({ code: "frame_too_large", message: "helper response exceeded the parent frame bound" });
  }
  if (run.stdout.length < 4) {
    return refused({
      code: "helper_exited",
      message: `helper exited (code ${String(run.exitCode)}, signal ${String(run.signal)}) without a response frame`,
    });
  }
  const decoded = decodeHelperFrame(run.stdout);
  if (!("ok" in decoded)) {
    const frame: FrameSizes = {
      requestPayloadBytes,
      requestFrameBytes,
      responsePayloadBytes: Math.max(0, run.stdout.length - 4),
      responseFrameBytes: run.stdout.length,
    };
    return {
      ok: false,
      mode,
      error: decoded,
      frame,
      wallMs: run.wallMs,
      process: processInfo,
      ...(resources === undefined ? {} : { resources }),
      marker: run.marker,
    };
  }
  const responsePayloadBytes = Math.max(0, run.stdout.length - 4);
  const frame: FrameSizes = {
    requestPayloadBytes,
    requestFrameBytes,
    responsePayloadBytes,
    responseFrameBytes: run.stdout.length,
  };
  const base = {
    ok: decoded.ok,
    mode: decoded.mode,
    frame,
    wallMs: run.wallMs,
    process: processInfo,
    ...(resources === undefined ? {} : { resources }),
    marker: run.marker,
    ...(decoded.metrics !== undefined ? { metrics: decoded.metrics } : {}),
  };
  if (decoded.ok) {
    return { ...base, ...(decoded.value !== undefined ? { value: decoded.value } : {}) };
  }
  return { ...base, error: decoded.error ?? { code: "helper_error", message: "unknown helper failure" } };
}

function refusal(mode: string, code: string, message: string): ProbeResult {
  return {
    ok: false,
    mode,
    error: { code, message },
    frame: { requestPayloadBytes: 0, requestFrameBytes: 0, responsePayloadBytes: 0, responseFrameBytes: 0 },
    wallMs: 0,
    process: { exitCode: null, signal: null, timedOut: false, stderr: "" },
  };
}

function modeTimeout(mode: ProbeMode): number {
  if (mode === "compile") return 45_000;
  if (mode === "eval") return EVAL_PARENT_WATCHDOG_MS;
  return 15_000;
}

function effectiveProbeTimeout(mode: ProbeMode, options: IsolatedProbeOptions): number {
  const requested = options.timeoutMs ?? modeTimeout(mode);
  // One independent whole-eval parent watchdog (5 s) even when a test passes a larger override;
  // the OS CPU limit and helper VM timeout are separate controls, not substitutes for it.
  return mode === "eval" ? Math.min(requested, EVAL_PARENT_WATCHDOG_MS) : requested;
}

function resourceLimitsFor(
  mode: ProbeMode,
  options: IsolatedProbeOptions,
): { readonly ok: true; readonly memoryLimitBytes: number; readonly sampleIntervalMs: number; readonly cpuLimitMs: number | null } | { readonly ok: false; readonly error: ProbeError } {
  const memoryLimitBytes = options.memoryLimitBytes ?? WORKLOAD_MEMORY_LIMIT_BYTES;
  if (!Number.isInteger(memoryLimitBytes) || memoryLimitBytes < 1) {
    return { ok: false, error: { code: "invalid_request", message: "memoryLimitBytes must be a positive integer" } };
  }
  const sampleIntervalMs = options.sampleIntervalMs ?? RESOURCE_SAMPLE_INTERVAL_MS;
  if (!Number.isInteger(sampleIntervalMs) || sampleIntervalMs < 1 || sampleIntervalMs > 1_000) {
    return { ok: false, error: { code: "invalid_request", message: "sampleIntervalMs must be 1..1000" } };
  }
  const rawCpuLimit = mode === "eval" ? (options.evalCpuLimitMs ?? EVAL_CPU_LIMIT_MS) : null;
  if (rawCpuLimit !== null && (!Number.isInteger(rawCpuLimit) || rawCpuLimit < 0)) {
    return { ok: false, error: { code: "invalid_request", message: "evalCpuLimitMs must be a non-negative integer" } };
  }
  // 0 is a test-only control that isolates the wall budget from the CPU ceiling; the eval CPU
  // default remains 2000 ms. Compile mode never installs a CPU limit.
  const cpuLimitMs = rawCpuLimit === 0 ? null : rawCpuLimit;
  return {
    ok: true,
    memoryLimitBytes,
    sampleIntervalMs,
    cpuLimitMs,
  };
}

async function runDirectSupervised(
  mode: ProbeMode,
  request: Buffer | null,
  options: IsolatedProbeOptions,
  rawHeaderBytes: number | undefined,
): Promise<ProbeResult> {
  if (!isExecutableFile(REAL_NODE)) return refusal(mode, "isolation_unavailable", "the Node executable is unavailable");
  if (!existsSync(helperSourcePath)) return refusal(mode, "isolation_unavailable", "the probe helper source is unavailable");
  const limits = resourceLimitsFor(mode, options);
  if (!limits.ok) return refusal(mode, limits.error.code, limits.error.message);
  let cpuLauncher: { readonly shell: string; readonly env: string } | null = null;
  if (mode === "eval" && limits.cpuLimitMs !== null) {
    const shell = firstExecutable(["/bin/sh", "/usr/bin/sh"]);
    if (shell === null) return refusal(mode, "isolation_unavailable", "the shell is unavailable for the CPU limit launcher");
    const env = firstExecutable(["/usr/bin/env", "/bin/env"]);
    if (env === null) return refusal(mode, "isolation_unavailable", "the environment sanitizer (/usr/bin/env) is unavailable");
    cpuLauncher = { shell, env };
  }
  const monitorAddon = monitorAddonFor(options);
  if (!monitorAddon.ok) return refusal(mode, monitorAddon.error.code, monitorAddon.error.message);
  let fixtureRoot: string | undefined;
  let tempRoot: string | undefined;
  try {
    let compiler: CompilerLocation | null = null;
    if (mode === "compile") {
      if (options.syntheticCompiler !== undefined) {
        const fixture = createSyntheticCompilerFixture(
          process.platform === "darwin" ? "darwin" : "linux",
          options.syntheticCompiler,
        );
        if (!fixture.ok) return refusal(mode, fixture.error.code, fixture.error.message);
        fixtureRoot = fixture.fixture.root;
        compiler = fixture.fixture.location;
      } else {
        compiler = resolveCompiler(process.platform === "darwin" ? "darwin" : "linux");
      }
      if (compiler === null) {
        return refusal(mode, "isolation_unavailable", "the pinned TypeScript compiler asset is unavailable");
      }
    }
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-probe-")));
    chmodSync(tempRoot, 0o700);
    const workDir = join(tempRoot, "work");
    mkdirSync(workDir, { mode: 0o700 });
    const heap = options.heapLimitMb ?? (mode === "compile" ? COMPILE_HEAP_LIMIT_MB : EVAL_HEAP_LIMIT_MB);
    const marker = `argos-v2-probe-${randomUUID()}`;
    const nodeArgs = [
      `--max-old-space-size=${String(heap)}`,
      helperSourcePath,
      `--mode=${mode}`,
      `--work-dir=${workDir}`,
      "--input-fd=0",
      "--handshake",
    ];
    if (compiler !== null) nodeArgs.push(`--compiler=${compiler.binary}`);
    nodeArgs.push(`--probe-marker=${marker}`);
    const minimumEnvArgs = Object.entries(PROBE_MINIMUM_ENV).map(([key, value]) => `${key}=${value}`);
    const cpuSeconds = limits.cpuLimitMs === null ? 0 : Math.ceil(limits.cpuLimitMs / 1000);
    const run = await runChild({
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
      env: { ...PROBE_MINIMUM_ENV },
      cwd: workDir,
      request,
      ...(rawHeaderBytes !== undefined ? { rawHeaderBytes } : {}),
      timeoutMs: effectiveProbeTimeout(mode, options),
      marker,
      release: { path: join(workDir, ".go") },
      monitor: {
        addon: monitorAddon.addon,
        memoryLimitBytes: limits.memoryLimitBytes,
        sampleIntervalMs: limits.sampleIntervalMs,
        cpuLimitMs: limits.cpuLimitMs,
      },
    });
    const payloadBytes = request === null ? 0 : request.length;
    const frameBytes = request === null ? (rawHeaderBytes !== undefined ? 4 : 0) : request.length + 4;
    return resultFromRun(mode, run, payloadBytes, frameBytes);
  } finally {
    if (tempRoot !== undefined) rmSync(tempRoot, { recursive: true, force: true });
    if (fixtureRoot !== undefined) rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

/**
 * Run one mode in a supervised helper process. Refuses with `isolation_unavailable` when a pinned
 * asset is missing, and `unsupported_platform` on non-darwin/non-linux hosts.
 */
export async function runIsolatedProbe<T = unknown>(
  mode: ProbeMode,
  request: unknown,
  options: IsolatedProbeOptions = {},
): Promise<ProbeResult<T>> {
  const platform = options.platformOverride ?? process.platform;
  if (options.requireHardTreeRssCap === true) {
    // Explicit hard-only requirement (not used by approved decision-B sampled execution).
    const capability = probeHardTreeRssCapability(platform);
    if (!capability.supported) {
      return refusal(mode, HARD_TREE_RSS_CAP_REFUSAL_CODE, capability.reason) as ProbeResult<T>;
    }
  }
  if (platform !== "darwin" && platform !== "linux") {
    return refusal(mode, "unsupported_platform", `the supervised helper is not implemented for ${platform}`) as ProbeResult<T>;
  }
  if (platform !== process.platform) {
    return refusal(mode, "unsupported_platform", `cannot run a ${platform} helper on ${process.platform}`) as ProbeResult<T>;
  }
  let payload: Buffer | null = null;
  if (request !== null) {
    const serialized = JSON.stringify(request);
    if (typeof serialized !== "string") return refusal(mode, "invalid_request", "request is not finite JSON") as ProbeResult<T>;
    payload = Buffer.from(serialized, "utf8");
  }
  if (payload !== null && payload.length > MAX_FRAME_BYTES) {
    return refusal(mode, "frame_too_large", "request exceeds the frame cap") as ProbeResult<T>;
  }
  const result = await runDirectSupervised(mode, payload, options, undefined);
  return result as ProbeResult<T>;
}

/**
 * Exercise the helper's bounded input frame path: declare a frame larger than the cap without
 * buffering a matching payload. The supervised helper must reject it with `frame_too_large`.
 */
export async function runOversizedFrameProbe(options: IsolatedProbeOptions = {}): Promise<ProbeResult> {
  const platform = options.platformOverride ?? process.platform;
  if (options.requireHardTreeRssCap === true) {
    // Explicit hard-only requirement (not used by approved decision-B sampled execution).
    const capability = probeHardTreeRssCapability(platform);
    if (!capability.supported) return refusal("eval", HARD_TREE_RSS_CAP_REFUSAL_CODE, capability.reason);
  }
  if (platform !== "darwin" && platform !== "linux") return refusal("eval", "unsupported_platform", `unsupported platform ${platform}`);
  if (platform !== process.platform) return refusal("eval", "unsupported_platform", `cannot run a ${platform} helper on ${process.platform}`);
  return runDirectSupervised("eval", null, options, MAX_FRAME_BYTES + 1);
}

/** Read the installed pinned compiler version for the feasibility record (no project resolution). */
export function installedCompilerVersion(): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "node_modules", "typescript", "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}
