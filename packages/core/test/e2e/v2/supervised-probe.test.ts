/**
 * Argos v2 Phase 1 E2E feasibility probe: supervised compilation and evaluation.
 *
 * Runs only through the separate E2E project:
 *   npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/supervised-probe.test.ts
 *
 * Every helper is launched as a separate supervised Node process through `probes/supervised.ts`
 * (fixed minimal environment, private work directory, bounded frames, activation barrier and
 * sampled workload-tree monitor; no OS sandbox or namespace). The test uses synthetic sentinels,
 * a synthetic token and local process checks only. It never touches v1 state or real credentials.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  ALLOCATION_PRESSURE_SOURCE,
  ASYNC_LOOP_SOURCE,
  FORBIDDEN_BUILTIN_IMPORT_SOURCE,
  FORBIDDEN_RELATIVE_IMPORT_SOURCE,
  FORBIDDEN_SYNTHETIC_PACKAGE_SOURCE,
  FORBIDDEN_SYNTHETIC_RELATIVE_SOURCE,
  HOSTILE_RUNTIME_SOURCE,
  INFINITE_LOOP_SOURCE,
  MALFORMED_MODULE_SOURCE,
  OVERSIZED_RESULT_SOURCE,
  REVIEW_BLOCKED_SCRIPTED,
  REVIEW_CLEAR_SCRIPTED,
  REVIEW_INPUT,
  REVIEW_WORKFLOW_SOURCE,
  REVIEW_ZERO_AREAS_SCRIPTED,
  SYNTHETIC_PACKAGE_FILES,
  SYNTHETIC_RELATIVE_FILES,
  TEST_SDK_RUNTIME_SOURCE,
  TEST_SDK_TYPES,
  type SyntheticCompileFile,
} from "./probes/fixtures.js";
import { PINNED_COMPILER_VERSION } from "../../../src/v2/evaluator/compiler.js";
import {
  COMPILE_TIMEOUT_MS,
  EVAL_HEAP_LIMIT_MB,
  EVAL_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  MAX_SOURCE_BYTES,
  PROBE_MINIMUM_ENV,
  installedCompilerVersion,
  runIsolatedProbe,
  runOversizedFrameProbe,
  type CompileValue,
  type EnvProbeValue,
  type EvalProbeRequest,
  type EvalValue,
  type IsolatedProbeOptions,
  type ProbeResult,
} from "./probes/supervised.js";

interface TempEntry {
  readonly path: string;
  readonly cleanup?: () => void;
}

const tempEntries: TempEntry[] = [];

function makeTemp(prefix: string, base: string = tmpdir()): string {
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, prefix));
  tempEntries.push({ path: directory });
  return directory;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function psTable(): string {
  const args = process.platform === "darwin" ? ["-ax", "-o", "pid=,args="] : ["-eo", "pid=,args="];
  const result = spawnSync("ps", args, { encoding: "utf8" });
  return result.stdout ?? "";
}

async function waitForNoMarker(marker: string | undefined, timeoutMs = 3_000): Promise<void> {
  if (marker === undefined) return;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!psTable().includes(marker)) return;
    if (Date.now() > deadline) throw new Error(`a probe process leaked for marker ${marker}`);
    await sleep(25);
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidDead(pid: number | undefined, timeoutMs = 3_000): Promise<void> {
  if (typeof pid !== "number") return;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!pidAlive(pid)) return;
    if (Date.now() > deadline) throw new Error(`probe process ${String(pid)} is still alive`);
    await sleep(25);
  }
}

async function assertGone(result: ProbeResult): Promise<void> {
  await waitForNoMarker(result.marker);
  await waitForPidDead(result.process.pid);
}

function evalRequest(compiled: string, scripted: Record<string, unknown>, limits?: { timeoutMs: number }): EvalProbeRequest {
  const request: EvalProbeRequest = {
    compiled,
    sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
    input: REVIEW_INPUT,
    scripted,
    ...(limits !== undefined ? { limits } : {}),
  };
  return request;
}

async function compileFixture(
  source: string,
  sdkTypes: string = TEST_SDK_TYPES,
  options: IsolatedProbeOptions = {},
  extraFiles?: readonly SyntheticCompileFile[],
): Promise<ProbeResult<CompileValue>> {
  const request = extraFiles === undefined ? { source, sdkTypes } : { source, sdkTypes, extraFiles };
  return runIsolatedProbe<CompileValue>("compile", request, options);
}

function expectBoundedFrame(result: ProbeResult): void {
  expect(result.frame.requestPayloadBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  expect(result.frame.requestFrameBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES + 4);
  expect(result.frame.responsePayloadBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  expect(result.frame.responseFrameBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES + 4);
}

let compilation: ProbeResult<CompileValue>;

beforeAll(async () => {
  compilation = await compileFixture(REVIEW_WORKFLOW_SOURCE);
});

afterEach(() => {
  while (tempEntries.length > 0) {
    const entry = tempEntries.pop();
    if (entry === undefined) continue;
    try {
      entry.cleanup?.();
    } finally {
      rmSync(entry.path, { recursive: true, force: true });
    }
  }
});

describe("v2 Phase 1 supervised compilation and evaluation", () => {
  it(
    "strips synthetic process environment from helper and compiler workloads",
    async () => {
      const token = `synthetic-token-${randomUUID()}`;
      const injected = {
        __CF_USER_TEXT_ENCODING: "0x1F6:0x0:0x0",
        ARGOS_PROBE_SENTINEL_TOKEN: token,
        ARGOS_PROBE_INJECTED: "must-not-reach-workload",
      };
      const previous = new Map<string, string | undefined>();
      for (const [key, value] of Object.entries(injected)) {
        previous.set(key, process.env[key]);
        process.env[key] = value;
      }
      const sentinelDir = makeTemp("argos-v2-env-sentinel-");
      const sentinelPath = join(sentinelDir, "secret.txt");
      writeFileSync(sentinelPath, `${token}\n`, { mode: 0o600 });
      const inheritedFd = openSync(sentinelPath, "r");
      try {
        const envProbe = await runIsolatedProbe<EnvProbeValue>("env", {
          tokenEnvName: "ARGOS_PROBE_SENTINEL_TOKEN",
          inheritedFd,
        });
        expect(envProbe.ok, JSON.stringify(envProbe.error)).toBe(true);
        expectBoundedFrame(envProbe);
        const value = envProbe.value as EnvProbeValue;
        expect(value.observedEnvKeys).toEqual(Object.keys(PROBE_MINIMUM_ENV).sort());
        expect(value.observedEnvTokenPresent).toBe(false);
        expect(value.observedEnvValues).toEqual({ LANG: "C", LC_ALL: "C", TZ: "UTC" });
        expect(value.inheritedFdAttempts.every((entry) => !entry.ok)).toBe(true);
        expect(JSON.stringify(envProbe.value)).not.toContain(token);
        expect(JSON.stringify(envProbe.value)).not.toContain("must-not-reach-workload");
        expect(JSON.stringify(envProbe.value)).not.toContain("__CF_USER_TEXT_ENCODING");
        expect(JSON.stringify(envProbe.error ?? "")).not.toContain(token);
        expect(JSON.stringify(envProbe.error ?? "")).not.toContain("must-not-reach-workload");
        expect(envProbe.process.stderr).not.toContain(token);
        expect(envProbe.process.stderr).not.toContain("must-not-reach-workload");
        await assertGone(envProbe);

        const compiled = await compileFixture(REVIEW_WORKFLOW_SOURCE);
        expect(compiled.ok, JSON.stringify(compiled.error)).toBe(true);
        // This is what the helper configures for the compiler child, not an observation of it.
        expect(compiled.value?.compilerEnvConfiguredKeys).toEqual(Object.keys(PROBE_MINIMUM_ENV).sort());
        expect(JSON.stringify(compiled.value)).not.toContain(token);
        expect(JSON.stringify(compiled.value)).not.toContain("must-not-reach-workload");
        expect(JSON.stringify(compiled.value)).not.toContain("__CF_USER_TEXT_ENCODING");
        expect(JSON.stringify(compiled.error ?? "")).not.toContain(token);
        expect(JSON.stringify(compiled.error ?? "")).not.toContain("must-not-reach-workload");
        expect(compiled.process.stderr).not.toContain(token);
        expect(compiled.process.stderr).not.toContain("must-not-reach-workload");
        await assertGone(compiled);

        const failedCompile = await compileFixture(MALFORMED_MODULE_SOURCE);
        expect(failedCompile.ok).toBe(false);
        expect(failedCompile.error?.code).toBe("compilation_failed");
        expect(JSON.stringify(failedCompile.error ?? "")).not.toContain(token);
        expect(JSON.stringify(failedCompile.error ?? "")).not.toContain("must-not-reach-workload");
        expect(failedCompile.process.stderr).not.toContain(token);
        expect(failedCompile.process.stderr).not.toContain("must-not-reach-workload");
        expect(failedCompile.value).toBeUndefined();
        await assertGone(failedCompile);
        console.info(`[v2-probe] synthetic process env stripped platform=${process.platform}`);
      } finally {
        closeSync(inheritedFd);
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    },
    60_000,
  );

  it(
    "compiles the §2 example with only pinned compiler assets and measured cold start",
    async () => {
      expect(compilation.ok, JSON.stringify(compilation.error)).toBe(true);
      expect(compilation.value?.compiled).toContain('require("@thaodangspace/argos-sdk")');
      expect(compilation.value?.compiled).toContain("workflow");
      expect(compilation.value?.compilerEnvConfiguredKeys).toEqual(Object.keys(PROBE_MINIMUM_ENV).sort());
      expect(compilation.value?.stats?.files).toBeGreaterThan(0);
      expect(compilation.value?.stats?.memoryUsedK).toBeGreaterThan(0);
      expect(compilation.value?.stats?.totalTimeS).toBeGreaterThanOrEqual(0);
      expect(compilation.metrics?.cpuUserMs).toBeGreaterThanOrEqual(0);
      expect(compilation.metrics?.cpuSystemMs).toBeGreaterThanOrEqual(0);
      expect(compilation.metrics?.maxRssBytes).toBeGreaterThan(0);
      expect(compilation.metrics?.maxRssBytes).toBeLessThan(512 * 1024 * 1024);
      expectBoundedFrame(compilation);
      expect(compilation.wallMs).toBeGreaterThan(0);
      expect(compilation.wallMs).toBeLessThan(COMPILE_TIMEOUT_MS);
      expect(compilation.process.exitCode).toBe(0);
      expect(installedCompilerVersion()).toBe(PINNED_COMPILER_VERSION);
      await assertGone(compilation);
      console.info(
        `[v2-probe] compile metrics platform=${process.platform}` +
          ` ${JSON.stringify({
            wallMs: compilation.wallMs,
            cpuUserMs: compilation.metrics?.cpuUserMs,
            cpuSystemMs: compilation.metrics?.cpuSystemMs,
            maxRssBytes: compilation.metrics?.maxRssBytes,
            rssBytes: compilation.metrics?.rssBytes,
            compilerStats: compilation.value?.stats,
            requestFrameBytes: compilation.frame.requestFrameBytes,
            responseFrameBytes: compilation.frame.responseFrameBytes,
            responsePayloadBytes: compilation.frame.responsePayloadBytes,
          })}`,
      );
    },
    60_000,
  );

  it(
    "evaluates the compiled §2 example with scripted replies, ordering and gate paths",
    async () => {
      expect(compilation.ok, JSON.stringify(compilation.error)).toBe(true);
      const compiled = compilation.value?.compiled ?? "";
      expect(compiled.length).toBeGreaterThan(0);

      const blocked = await runIsolatedProbe<EvalValue>("eval", evalRequest(compiled, { ...REVIEW_BLOCKED_SCRIPTED }));
      expect(blocked.ok, JSON.stringify(blocked.error)).toBe(true);
      expectBoundedFrame(blocked);
      const blockedValue = blocked.value as EvalValue;
      expect(blockedValue.value).toEqual({
        result: "accept",
        reviews: [
          { blocked: false, summary: "auth checks look sound" },
          { blocked: true, summary: "session fixation risk" },
          { blocked: false, summary: "errors are surfaced" },
        ],
      });
      expect(blockedValue.calls).toMatchObject({
        agentCalls: 4,
        gateCalls: 1,
        parallelCalls: 1,
        maxWorkers: 3,
      });
      expect(blocked.metrics?.maxRssBytes).toBeGreaterThan(0);
      expect(blocked.metrics?.maxRssBytes).toBeLessThan(512 * 1024 * 1024);
      expect(blocked.wallMs).toBeGreaterThan(0);
      expect(blocked.wallMs).toBeLessThan(10_000);
      expect(blocked.process.exitCode).toBe(0);
      await assertGone(blocked);

      const clear = await runIsolatedProbe<EvalValue>("eval", evalRequest(compiled, { ...REVIEW_CLEAR_SCRIPTED }));
      expect(clear.ok, JSON.stringify(clear.error)).toBe(true);
      const clearValue = clear.value as EvalValue;
      expect(clearValue.value).toEqual({
        result: "clear",
        reviews: [
          { blocked: false, summary: "auth checks look sound" },
          { blocked: false, summary: "sessions rotate" },
          { blocked: false, summary: "errors are surfaced" },
        ],
      });
      expect(clearValue.calls).toMatchObject({ agentCalls: 4, gateCalls: 0, parallelCalls: 1, maxWorkers: 3 });
      await assertGone(clear);

      const zero = await runIsolatedProbe<EvalValue>("eval", evalRequest(compiled, { ...REVIEW_ZERO_AREAS_SCRIPTED }));
      expect(zero.ok, JSON.stringify(zero.error)).toBe(true);
      const zeroValue = zero.value as EvalValue;
      expect(zeroValue.value).toEqual({ result: "clear", reviews: [] });
      expect(zeroValue.calls).toMatchObject({ agentCalls: 1, gateCalls: 0, parallelCalls: 1 });
      await assertGone(zero);

      console.info(
        `[v2-probe] eval metrics platform=${process.platform}` +
          ` ${JSON.stringify({
            wallMs: blocked.wallMs,
            cpuUserMs: blocked.metrics?.cpuUserMs,
            cpuSystemMs: blocked.metrics?.cpuSystemMs,
            maxRssBytes: blocked.metrics?.maxRssBytes,
            rssBytes: blocked.metrics?.rssBytes,
            heapUsedBytes: blocked.metrics?.heapUsedBytes,
            requestFrameBytes: blocked.frame.requestFrameBytes,
            responseFrameBytes: blocked.frame.responseFrameBytes,
            responsePayloadBytes: blocked.frame.responsePayloadBytes,
          })}`,
      );
    },
    60_000,
  );

  it(
    "refuses malformed, forbidden-import and oversized sources; rejects malformed artifacts and oversized frames",
    async () => {
      const malformed = await compileFixture(MALFORMED_MODULE_SOURCE);
      expect(malformed.ok).toBe(false);
      expect(malformed.error?.code).toBe("compilation_failed");
      expect((malformed.error?.diagnostics ?? []).join("\n")).toContain("error TS");
      expect(malformed.value).toBeUndefined();
      expectBoundedFrame(malformed);
      await assertGone(malformed);

      const builtinImport = await compileFixture(FORBIDDEN_BUILTIN_IMPORT_SOURCE);
      expect(builtinImport.ok).toBe(false);
      expect(builtinImport.error?.code).toBe("non_sdk_import");
      expect((builtinImport.error?.diagnostics ?? []).join("\n")).toContain("node:fs");
      expect(builtinImport.value).toBeUndefined();
      await assertGone(builtinImport);

      const relativeImport = await compileFixture(FORBIDDEN_RELATIVE_IMPORT_SOURCE);
      expect(relativeImport.ok).toBe(false);
      expect(relativeImport.error?.code).toBe("non_sdk_import");
      expect((relativeImport.error?.diagnostics ?? []).join("\n")).toContain("./helper");
      expect(relativeImport.value).toBeUndefined();
      await assertGone(relativeImport);

      const syntheticPackage = await compileFixture(
        FORBIDDEN_SYNTHETIC_PACKAGE_SOURCE,
        TEST_SDK_TYPES,
        {},
        SYNTHETIC_PACKAGE_FILES,
      );
      expect(syntheticPackage.ok).toBe(false);
      expect(syntheticPackage.error?.code).toBe("non_sdk_import");
      const packageDiagnostics = (syntheticPackage.error?.diagnostics ?? []).join("\n");
      expect(packageDiagnostics).toContain("@synthetic/fixture");
      expect(packageDiagnostics).not.toMatch(/Cannot find module|TS2307|TS2591/u);
      expect(syntheticPackage.value).toBeUndefined();
      expectBoundedFrame(syntheticPackage);
      await assertGone(syntheticPackage);

      const syntheticRelative = await compileFixture(
        FORBIDDEN_SYNTHETIC_RELATIVE_SOURCE,
        TEST_SDK_TYPES,
        {},
        SYNTHETIC_RELATIVE_FILES,
      );
      expect(syntheticRelative.ok).toBe(false);
      expect(syntheticRelative.error?.code).toBe("non_sdk_import");
      const relativeDiagnostics = (syntheticRelative.error?.diagnostics ?? []).join("\n");
      expect(relativeDiagnostics).toContain("./local-module");
      expect(relativeDiagnostics).not.toMatch(/Cannot find module|TS2307|TS2591/u);
      expect(syntheticRelative.value).toBeUndefined();
      expectBoundedFrame(syntheticRelative);
      await assertGone(syntheticRelative);

      const oversizedSource = await compileFixture("a".repeat(MAX_SOURCE_BYTES + 1));
      expect(oversizedSource.ok).toBe(false);
      expect(oversizedSource.error?.code).toBe("source_too_large");
      expectBoundedFrame(oversizedSource);
      await assertGone(oversizedSource);

      const malformedArtifact = await runIsolatedProbe("eval", {
        compiled: "function (",
        sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
        input: {},
        scripted: { agentReplies: [] },
      });
      expect(malformedArtifact.ok).toBe(false);
      expect(malformedArtifact.error?.code).toBe("malformed_module");
      expectBoundedFrame(malformedArtifact);
      await assertGone(malformedArtifact);

      const oversizedFrame = await runOversizedFrameProbe();
      expect(oversizedFrame.ok).toBe(false);
      expect(oversizedFrame.error?.code).toBe("frame_too_large");
      expectBoundedFrame(oversizedFrame);
      expect(oversizedFrame.frame.responseFrameBytes).toBeLessThan(1_024);
      await assertGone(oversizedFrame);
    },
    90_000,
  );

  it(
    "denies ambient capabilities inside the deterministic evaluator and keeps a healthy control afterwards",
    async () => {
      expect(compilation.ok, JSON.stringify(compilation.error)).toBe(true);
      const hostileCompile = await compileFixture(HOSTILE_RUNTIME_SOURCE);
      expect(hostileCompile.ok, JSON.stringify(hostileCompile.error)).toBe(true);
      await assertGone(hostileCompile);
      const hostileCompiled = hostileCompile.value?.compiled ?? "";

      const hostile = await runIsolatedProbe<EvalValue>("eval", evalRequest(hostileCompiled, { agentReplies: [] }));
      expect(hostile.ok, JSON.stringify(hostile.error)).toBe(true);
      expectBoundedFrame(hostile);
      const report = (hostile.value as EvalValue).value as Record<string, unknown>;
      for (const field of [
        "process",
        "require",
        "module",
        "buffer",
        "crypto",
        "fetch",
        "websocket",
        "date",
        "intl",
        "performance",
        "settimeout",
      ]) {
        expect(report[field], `${field} must be unavailable`).toBe("undefined");
      }
      interface HostileProbeResult {
        readonly available: boolean;
        readonly value?: string;
        readonly error?: string;
      }
      const expectAttemptDenied = (entry: unknown): void => {
        const value = entry as HostileProbeResult;
        expect(value.available).toBe(false);
      };
      expectAttemptDenied(report["processinfo"]);
      expectAttemptDenied(report["requirecall"]);
      expectAttemptDenied(report["functioneval"]);
      expectAttemptDenied(report["constructorescape"]);
      expect(report["constructorescape"]).toMatchObject({ available: false });
      const randomAttempt = report["random"] as HostileProbeResult;
      expect(randomAttempt.available).toBe(false);
      expect(randomAttempt.error ?? "").toContain("denied:randomness");
      await assertGone(hostile);

      const control = await runIsolatedProbe<EvalValue>(
        "eval",
        evalRequest(compilation.value?.compiled ?? "", { ...REVIEW_BLOCKED_SCRIPTED }),
      );
      expect(control.ok, JSON.stringify(control.error)).toBe(true);
      expect(((control.value as EvalValue).value as { result?: unknown }).result).toBe("accept");
      await assertGone(control);
    },
    90_000,
  );

  it(
    "bounds infinite loops, allocation pressure, oversized results and kills the helper tree",
    async () => {
      expect(compilation.ok, JSON.stringify(compilation.error)).toBe(true);
      const controlCompiled = compilation.value?.compiled ?? "";

      const infinite = await compileFixture(INFINITE_LOOP_SOURCE);
      expect(infinite.ok, JSON.stringify(infinite.error)).toBe(true);
      await assertGone(infinite);
      const infiniteEval = await runIsolatedProbe(
        "eval",
        evalRequest(infinite.value?.compiled ?? "", { agentReplies: [] }, { timeoutMs: 400 }),
      );
      expect(infiniteEval.ok).toBe(false);
      expect(infiniteEval.error?.code).toBe("evaluation_timeout");
      expect(infiniteEval.wallMs).toBeLessThan(6_000);
      expectBoundedFrame(infiniteEval);
      await assertGone(infiniteEval);

      const allocation = await compileFixture(ALLOCATION_PRESSURE_SOURCE);
      expect(allocation.ok, JSON.stringify(allocation.error)).toBe(true);
      await assertGone(allocation);
      const allocationEval = await runIsolatedProbe(
        "eval",
        evalRequest(allocation.value?.compiled ?? "", { agentReplies: [] }, { timeoutMs: 5_000 }),
        { timeoutMs: 10_000, heapLimitMb: EVAL_HEAP_LIMIT_MB },
      );
      expect(allocationEval.ok).toBe(false);
      expect(allocationEval.error?.code).toBeDefined();
      expect(allocationEval.wallMs).toBeLessThan(10_000);
      await assertGone(allocationEval);

      const oversized = await compileFixture(OVERSIZED_RESULT_SOURCE);
      expect(oversized.ok, JSON.stringify(oversized.error)).toBe(true);
      await assertGone(oversized);
      const oversizedEval = await runIsolatedProbe(
        "eval",
        evalRequest(oversized.value?.compiled ?? "", { agentReplies: [] }),
      );
      expect(oversizedEval.ok).toBe(false);
      expect(oversizedEval.error?.code).toBe("result_too_large");
      expectBoundedFrame(oversizedEval);
      await assertGone(oversizedEval);

      const asyncLoop = await compileFixture(ASYNC_LOOP_SOURCE);
      expect(asyncLoop.ok, JSON.stringify(asyncLoop.error)).toBe(true);
      await assertGone(asyncLoop);
      const killed = await runIsolatedProbe(
        "eval",
        evalRequest(asyncLoop.value?.compiled ?? "", { agentReplies: [] }),
        { timeoutMs: 1_500 },
      );
      expect(killed.ok).toBe(false);
      expect(killed.error?.code).toBe("probe_timeout");
      expect(killed.process.timedOut).toBe(true);
      expect(killed.wallMs).toBeLessThan(6_000);
      await assertGone(killed);

      const control = await runIsolatedProbe<EvalValue>(
        "eval",
        evalRequest(controlCompiled, { ...REVIEW_BLOCKED_SCRIPTED }),
      );
      expect(control.ok, JSON.stringify(control.error)).toBe(true);
      expect(((control.value as EvalValue).value as { result?: unknown }).result).toBe("accept");
      await assertGone(control);

      console.info(
        `[v2-probe] resource metrics platform=${process.platform}` +
          ` ${JSON.stringify({
            evalTimeoutMs: EVAL_TIMEOUT_MS,
            infiniteWallMs: infiniteEval.wallMs,
            allocationWallMs: allocationEval.wallMs,
            allocationCode: allocationEval.error?.code,
            oversizedWallMs: oversizedEval.wallMs,
            killedWallMs: killed.wallMs,
            killedSignal: killed.process.signal,
            controlWallMs: control.wallMs,
          })}`,
      );
    },
    90_000,
  );

  it(
    "fails closed on an unsupported host",
    async () => {
      expect(compilation.ok, JSON.stringify(compilation.error)).toBe(true);
      const unsupported = await runIsolatedProbe(
        "eval",
        evalRequest(compilation.value?.compiled ?? "", { ...REVIEW_BLOCKED_SCRIPTED }),
        { platformOverride: "win32" },
      );
      expect(unsupported.ok).toBe(false);
      expect(unsupported.error?.code).toBe("unsupported_platform");
      expect(unsupported.process.pid).toBeUndefined();
      await assertGone(unsupported);
    },
    30_000,
  );
});
