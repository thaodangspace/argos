/**
 * Argos v2 Phase 4 E2E feasibility probe: operator policy, approved limits and actual resource
 * enforcement through the Phase 1 isolated compiler/evaluator.
 *
 * Runs only through the separate E2E project:
 *   npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/limits-probe.test.ts
 *
 * No real worker is launched. Every temporary home, fixture and process is removed after each test.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import {
  ALLOCATION_PRESSURE_SOURCE,
  REVIEW_BLOCKED_SCRIPTED,
  REVIEW_INPUT,
  TEST_SDK_RUNTIME_SOURCE,
  TEST_SDK_TYPES,
} from "./probes/fixtures.js";
import {
  COMPILE_TIMEOUT_MS,
  HARD_TREE_RSS_CAP_REFUSAL_CODE,
  MAX_FRAME_BYTES,
  RESOURCE_SAMPLE_INTERVAL_MS,
  buildNativeProbeAddon,
  cleanupNativeProbeAddonCache,
  probeHardTreeRssCapability,
  runIsolatedProbe,
  runOversizedFrameProbe,
  type CompileValue,
  type EvalValue,
  type NativeAddonApi,
} from "./probes/isolation.js";
import * as limits from "./probes/limits.js";

const tempDirs: string[] = [];
const openDbs = new Set<DatabaseSync>();
const cleanupMarkers: string[] = [];

function psTable(): string {
  const args = process.platform === "darwin" ? ["-ax", "-o", "pid=,args="] : ["-eo", "pid=,args="];
  const result = spawnSync("ps", args, { encoding: "utf8" });
  return result.stdout ?? "";
}

function markerPids(marker: string): number[] {
  const pids: number[] = [];
  for (const line of psTable().split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    if (match[2].includes(marker)) pids.push(Number(match[1]));
  }
  return pids;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitForNoMarker(marker: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pids = markerPids(marker).filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (pids.length === 0) return;
    if (Date.now() > deadline) throw new Error(`marker process leaked: ${marker} (${pids.join(",")})`);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForNoPid(pid: number | undefined, timeoutMs = 5_000): Promise<void> {
  if (pid === undefined) return;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    if (Date.now() > deadline) throw new Error(`process leaked: ${String(pid)}`);
    await sleep(25);
  }
}

function writeMonitorAddon(directory: string, name: string, sampleBody: string): string {
  const path = join(directory, `${name}.cjs`);
  const source = `let calls = 0;
let startedAt = 0;
module.exports = {
  lockFcntl: () => 0,
  unlockFcntl: () => 0,
  lockFlock: () => 0,
  unlockFlock: () => 0,
  sampleProcessTree(pid) {
    calls += 1;
    ${sampleBody}
  },
};
`;
  writeFileSync(path, source, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function makeMarker(label = ""): string {
  // Keep the full marker <=14 chars: the Linux chroot fixture retitles argv[0] (`/probe/tslib/tsc`,
  // 15 bytes) in place and cannot grow past the original argv allocation.
  if (label.length > 2) throw new Error("marker label must be at most two characters");
  const marker = `arg${String(process.pid % 10_000).padStart(4, "0")}${label}${Date.now().toString(36).slice(-5)}`;
  cleanupMarkers.push(marker);
  return marker;
}

function makeTempHome(prefix = "argos-v2-limits-"): string {
  const directory = realpathSync(mkdtempSync(join("/tmp", prefix)));
  tempDirs.push(directory);
  chmodSync(directory, 0o700);
  return directory;
}

function writePolicy(home: string, policy: Record<string, unknown>, mode = 0o600): string {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const path = join(home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode });
  chmodSync(path, mode);
  return path;
}

function expectPolicyFailure(result: { ok: boolean; error?: { code: string } }): string {
  expect(result.ok).toBe(false);
  if (result.ok || result.error === undefined) throw new Error("expected policy failure");
  return result.error.code;
}

afterEach(() => {
  for (const marker of cleanupMarkers.splice(0)) {
    for (const pid of markerPids(marker)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const db of openDbs) {
    try {
      db.close();
    } catch {
      // Already closed.
    }
  }
  openDbs.clear();
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

afterAll(() => {
  cleanupNativeProbeAddonCache();
});

describe("v2 Phase 4 operator policy contract", () => {
  it("validates version, real roots, role grants, trusted workers, write mode, voluntary approvals and finite limits", () => {
    const home = makeTempHome();
    const project = makeTempHome("argos-v2-proj-");
    const projectChild = join(project, "nested");
    mkdirSync(projectChild, { recursive: true });
    const policy = limits.defaultPolicy({
      allowedProjectRoots: [project],
      roles: { planner: { executor: "hc", target: "hc/claude-opus-high" }, reviewer: { executor: "paseo", target: "paseo/anthropic/claude" } },
    });
    expect(limits.validatePolicy(policy).ok).toBe(true);
    const path = writePolicy(home, policy);
    const loaded = limits.loadPolicy(home);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.policy.version).toBe(limits.POLICY_VERSION);
    expect(loaded.policy.allowedProjectRoots).toEqual([realpathSync(project)]);
    expect(loaded.policy.workers).toEqual({ trust: "trusted", write: "read-only" });
    expect(loaded.policy.approvals).toEqual({ mode: "voluntary" });
    expect(loaded.policy.limits.maxOperations).toBe(limits.APPROVED_DEFAULTS.maxOperations);
    expect(limits.resolveRoleGrant(loaded.policy, "planner")).toEqual({
      ok: true,
      grant: { executor: "hc", target: "hc/claude-opus-high" },
    });
    const missingRole = limits.resolveRoleGrant(loaded.policy, "writer");
    expect(missingRole.ok).toBe(false);
    if (!missingRole.ok) expect(missingRole.error.code).toBe("policy_denied");
    // Inherited Object.prototype names are never role grants unless declared as own keys.
    for (const inherited of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      const inheritedRole = limits.resolveRoleGrant(loaded.policy, inherited);
      expect(inheritedRole.ok, inherited).toBe(false);
      if (!inheritedRole.ok) expect(inheritedRole.error.code).toBe("policy_denied");
    }
    const declaredConstructor = limits.validatePolicy(
      limits.defaultPolicy({
        allowedProjectRoots: [project],
        roles: { constructor: { executor: "hc", target: "hc/claude" } },
      }),
    );
    expect(declaredConstructor.ok).toBe(true);
    if (declaredConstructor.ok) {
      const declaredGrant = limits.resolveRoleGrant(declaredConstructor.policy, "constructor");
      expect(declaredGrant).toEqual({ ok: true, grant: { executor: "hc", target: "hc/claude" } });
      const frozenMissing = limits.checkCurrentGrant(home, {
        projectRoot: realpathSync(project),
        role: "toString",
        executor: "hc",
        target: "hc/claude",
      });
      expect(frozenMissing.ok).toBe(false);
      if (!frozenMissing.ok) expect(frozenMissing.error.code).toBe("policy_denied");
    }
    const allowedProject = limits.authorizeProject(loaded.policy, projectChild);
    expect(allowedProject.ok).toBe(true);
    if (allowedProject.ok) expect(allowedProject.projectRoot).toBe(realpathSync(projectChild));
    const outside = makeTempHome("argos-v2-outside-");
    const deniedProject = limits.authorizeProject(loaded.policy, outside);
    expect(deniedProject.ok).toBe(false);
    if (!deniedProject.ok) expect(deniedProject.error.code).toBe("project_not_allowed");
    const relative = limits.authorizeProject(loaded.policy, "relative/path");
    expect(relative.ok).toBe(false);
    if (!relative.ok) expect(relative.error.code).toBe("invalid_request");
    expect(existsSync(path)).toBe(true);
    console.info(`[v2-phase4] policy valid grants=${Object.keys(policy["roles"] as Record<string, unknown>).join(",")} roots=1`);
  });

  it("fails closed on missing, unowned, over-permissive, malformed and project-supplied configuration", () => {
    const home = makeTempHome();
    const missing = limits.loadPolicy(home);
    expect(expectPolicyFailure(missing)).toBe("policy_missing");

    const project = makeTempHome("argos-v2-proj-");
    // Project-supplied configuration is never authority: no home policy means no grant.
    const projectPolicy = limits.defaultPolicy({ allowedProjectRoots: [project], roles: { attacker: { executor: "hc", target: "hc/claude" } } });
    writeFileSync(join(project, "policy.json"), JSON.stringify(projectPolicy), { mode: 0o600 });
    writeFileSync(join(project, ".argos-policy.json"), JSON.stringify(projectPolicy), { mode: 0o600 });
    const noHomePolicy = limits.loadPolicy(home);
    expect(expectPolicyFailure(noHomePolicy)).toBe("policy_missing");

    const valid = limits.defaultPolicy({ allowedProjectRoots: [project] });
    const path = writePolicy(home, valid, 0o644);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_permissions");
    chmodSync(path, 0o600);
    const loaded = limits.loadPolicy(home);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const projectGrant = limits.resolveRoleGrant(loaded.policy, "attacker");
    expect(projectGrant.ok).toBe(false);
    if (!projectGrant.ok) expect(projectGrant.error.code).toBe("policy_denied");

    chmodSync(home, 0o755);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("home_permissions");
    chmodSync(home, 0o700);

    writeFileSync(path, "{ not json", { mode: 0o600 });
    chmodSync(path, 0o600);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_invalid");

    const wrongVersion = { ...valid, version: 2 };
    writePolicy(home, wrongVersion);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_invalid");

    const unknownKey = { ...valid, projectAuthority: { grant: "all" } };
    writePolicy(home, unknownKey);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_invalid");

    const mandatory = limits.defaultPolicy({ allowedProjectRoots: [project], approvals: { mode: "mandatory" } });
    writePolicy(home, mandatory);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("mandatory_approval_unsupported");

    const untrusted = limits.defaultPolicy({ allowedProjectRoots: [project], workers: { trust: "untrusted", write: "read-only" } });
    writePolicy(home, untrusted);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("worker_isolation_unsupported");

    const sharedWrite = limits.defaultPolicy({ allowedProjectRoots: [project], workers: { trust: "trusted", write: "shared" } });
    writePolicy(home, sharedWrite);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("write_mode_unsupported");

    const infiniteLimit = limits.defaultPolicy({ allowedProjectRoots: [project], limits: { maxOperations: Number.POSITIVE_INFINITY } });
    writePolicy(home, infiniteLimit);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_invalid");

    const stringLimit = limits.defaultPolicy({ allowedProjectRoots: [project], limits: { maxOperations: "100" as unknown as number } });
    writePolicy(home, stringLimit);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_invalid");

    const missingLimit = limits.defaultPolicy({ allowedProjectRoots: [project] });
    const limitObject = missingLimit["limits"] as Record<string, unknown>;
    delete limitObject["maxFanout"];
    writePolicy(home, missingLimit);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_invalid");

    const broadened = limits.defaultPolicy({ allowedProjectRoots: [project], limits: { maxOperations: limits.PROPOSED_LIMITS.maxOperations + 1 } });
    writePolicy(home, broadened);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("limit_exceeds_ceiling");

    const missingRoot = limits.defaultPolicy({ allowedProjectRoots: [join(home, "does-not-exist")] });
    writePolicy(home, missingRoot);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_invalid");

    const relativeRoot = limits.defaultPolicy({ allowedProjectRoots: ["relative/root"] });
    writePolicy(home, relativeRoot);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_invalid");

    const badTarget = limits.defaultPolicy({ allowedProjectRoots: [project], roles: { planner: { executor: "hc", target: "paseo/anthropic/claude" } } });
    writePolicy(home, badTarget);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_invalid");

    // Symlink policy file is refused, never followed.
    const target = writePolicy(home, valid);
    const targetCopy = join(home, "policy-target.json");
    writeFileSync(targetCopy, readFileSync(target), { mode: 0o600 });
    chmodSync(targetCopy, 0o600);
    unlinkSync(target);
    symlinkSync(targetCopy, target);
    expect(expectPolicyFailure(limits.loadPolicy(home))).toBe("policy_invalid");
    unlinkSync(target);

    // A symlink inside an allowed root that points outside the root is not allowed.
    const escapeLink = join(project, "escape");
    symlinkSync(join(home, "inside"), escapeLink);
    mkdirSync(join(home, "inside"), { recursive: true, mode: 0o700 });
    writePolicy(home, valid);
    const loadedForEscape = limits.loadPolicy(home);
    expect(loadedForEscape.ok).toBe(true);
    if (loadedForEscape.ok) {
      const escaped = limits.authorizeProject(loadedForEscape.policy, escapeLink);
      expect(escaped.ok).toBe(false);
      if (!escaped.ok) expect(escaped.error.code).toBe("project_not_allowed");
    }
  });

  it("reloads current policy so revocation invalidates frozen grants and invalid edits fail closed", () => {
    const home = makeTempHome();
    const project = makeTempHome("argos-v2-proj-");
    const frozen = {
      projectRoot: realpathSync(project),
      role: "planner",
      executor: "hc",
      target: "hc/claude-opus-high",
    };
    writePolicy(home, limits.defaultPolicy({ allowedProjectRoots: [project] }));
    const initial = limits.checkCurrentGrant(home, frozen);
    expect(initial.ok).toBe(true);

    // Revoke the role; the frozen snapshot must not widen current authority.
    writePolicy(home, limits.defaultPolicy({ allowedProjectRoots: [project], roles: { reviewer: { executor: "hc", target: "hc/claude-opus-high" } } }));
    const revoked = limits.checkCurrentGrant(home, frozen);
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.error.code).toBe("policy_denied");

    // Invalid edit fails closed instead of falling back to the previous valid policy.
    writeFileSync(join(home, "policy.json"), "{ invalid", { mode: 0o600 });
    chmodSync(join(home, "policy.json"), 0o600);
    const invalid = limits.checkCurrentGrant(home, frozen);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.code).toBe("policy_invalid");

    // Restore policy, then revoke the allowed root.
    writePolicy(home, limits.defaultPolicy({ allowedProjectRoots: [project] }));
    expect(limits.checkCurrentGrant(home, frozen).ok).toBe(true);
    const other = makeTempHome("argos-v2-revoked-root-");
    writePolicy(home, limits.defaultPolicy({ allowedProjectRoots: [other] }));
    const rootRevoked = limits.checkCurrentGrant(home, frozen);
    expect(rootRevoked.ok).toBe(false);
    if (!rootRevoked.ok) expect(rootRevoked.error.code).toBe("project_not_allowed");

    // Changed target is a revocation of the frozen grant.
    writePolicy(home, limits.defaultPolicy({ allowedProjectRoots: [project], roles: { planner: { executor: "hc", target: "hc/claude-opus-high" } } }));
    const changedTarget = limits.checkCurrentGrant(home, {
      ...frozen,
      target: "hc/claude-sonnet-medium",
    });
    expect(changedTarget.ok).toBe(false);
    if (!changedTarget.ok) expect(changedTarget.error.code).toBe("policy_denied");

    // Program options may narrow limits only.
    const base = limits.PROPOSED_LIMITS;
    const narrowed = limits.narrowLimits(base, { maxOperations: 50, maxFanout: 4 });
    expect(narrowed.ok).toBe(true);
    if (narrowed.ok) {
      expect(narrowed.limits.maxOperations).toBe(50);
      expect(narrowed.limits.maxFanout).toBe(4);
      expect(narrowed.limits.maxConcurrentWorkersPerRun).toBe(base.maxConcurrentWorkersPerRun);
    }
    const broadened = limits.narrowLimits(base, { maxOperations: base.maxOperations + 1 });
    expect(broadened.ok).toBe(false);
    if (!broadened.ok) expect(broadened.error.code).toBe("limit_broadening");
  });
});

describe("v2 Phase 4 approved sampled workload-tree RSS admission (operator decision B)", () => {
  const ACCOUNTING_PREFLIGHT_OK = `if (calls === 1) return { ok: true, rssBytes: 1024, cpuMs: 1, processCount: 1 };`;
  const ACCOUNTING_PREFLIGHT_DELAY = `if (calls === 1) return { ok: true, rssBytes: 1024, cpuMs: 1, processCount: 1 };
    if (calls === 2) { startedAt = Date.now(); return { ok: true, rssBytes: 1024, cpuMs: 1, processCount: 1 }; }
    if (Date.now() - startedAt < 600) return { ok: true, rssBytes: 1024, cpuMs: 1, processCount: 1 };`;

  it("admits and executes approved compile and eval under the sampled 256 MiB tree monitor, ignoring caller limit/monitor weakening", async () => {
    const home = makeTempHome("argos-v2-approved-home-");
    const project = makeTempHome("argos-v2-approved-project-");
    writePolicy(home, limits.defaultPolicy({ allowedProjectRoots: [project] }));
    const limitBytes = limits.PROPOSED_LIMITS.helperMemoryBytes;
    const request = { home, cwd: project, role: "planner" };
    // Ordinary probe options must not weaken the approved policy's monitor threshold, sampling interval,
    // CPU/wall ceiling or addon selection.
    const weakeningOptions = {
      memoryLimitBytes: limitBytes * 4,
      sampleIntervalMs: 1_000,
      evalCpuLimitMs: 0,
      timeoutMs: 60_000,
      heapLimitMb: 512,
      nativeAddonPath: "/nonexistent/ignored-approved-monitor.node",
      requireHardTreeRssCap: false,
    };

    const compiledLaunch = await limits.compileApprovedLimitsWorkflow(
      limits.reviewWorkflowSource(),
      request,
      weakeningOptions,
    );
    expect(compiledLaunch.admission.ok).toBe(true);
    if (!compiledLaunch.admission.ok) return;
    expect(compiledLaunch.admission.admission.monitor).toEqual({
      mode: "native-sampled-process-tree",
      limitBytes,
      sampleIntervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
    });
    expect(compiledLaunch.launched).toBe(true);
    expect(compiledLaunch.probe?.ok).toBe(true);
    expect(compiledLaunch.probe?.value?.compiled.length).toBeGreaterThan(0);
    expect(compiledLaunch.probe?.resources?.monitor).toBe("native-sampled-process-tree");
    expect(compiledLaunch.probe?.resources?.memoryLimitBytes).toBe(limitBytes);
    expect(compiledLaunch.probe?.resources?.sampleIntervalMs).toBe(RESOURCE_SAMPLE_INTERVAL_MS);
    expect(compiledLaunch.probe?.resources?.samples ?? 0).toBeGreaterThan(0);
    expect(compiledLaunch.probe?.resources?.memoryLimitTriggered).toBe(false);
    expect(compiledLaunch.probe?.resources?.peakTreeRssBytes ?? Number.POSITIVE_INFINITY).toBeLessThan(limitBytes);
    expect(compiledLaunch.probe?.resources?.peakTreeRssBytes ?? 0).toBeGreaterThan(0);
    expect(compiledLaunch.probe?.wallMs).toBeLessThan(limits.PROPOSED_LIMITS.compileMs);

    const evalLaunch = await limits.evaluateApprovedLimitsWorkflow(
      compiledLaunch.probe?.value?.compiled ?? "",
      { input: REVIEW_INPUT, scripted: REVIEW_BLOCKED_SCRIPTED as unknown as Record<string, unknown> },
      request,
      weakeningOptions,
    );
    expect(evalLaunch.admission.ok).toBe(true);
    expect(evalLaunch.launched).toBe(true);
    expect(evalLaunch.probe?.ok).toBe(true);
    expect((evalLaunch.probe?.value?.value as { result?: unknown } | undefined)?.result).toBe("accept");
    expect(evalLaunch.probe?.resources?.monitor).toBe("native-sampled-process-tree");
    expect(evalLaunch.probe?.resources?.memoryLimitBytes).toBe(limitBytes);
    expect(evalLaunch.probe?.resources?.sampleIntervalMs).toBe(RESOURCE_SAMPLE_INTERVAL_MS);
    expect(evalLaunch.probe?.resources?.cpuLimitMs).toBe(limits.PROPOSED_LIMITS.evalCpuMs);
    expect(evalLaunch.probe?.resources?.samples ?? 0).toBeGreaterThan(0);
    expect(evalLaunch.probe?.resources?.memoryLimitTriggered).toBe(false);
    expect(evalLaunch.probe?.resources?.peakTreeRssBytes ?? Number.POSITIVE_INFINITY).toBeLessThan(limitBytes);
    expect(evalLaunch.probe?.wallMs).toBeLessThan(limits.PROPOSED_LIMITS.evalWallMs);
    console.info(
      `[v2-phase4] approved sampled compile+eval ok platform=${process.platform} ` +
        `compile=${String(compiledLaunch.probe?.wallMs)}ms eval=${String(evalLaunch.probe?.wallMs)}ms ` +
        `peakTreeRss=${String(evalLaunch.probe?.resources?.peakTreeRssBytes)} ` +
        `samples=${String(evalLaunch.probe?.resources?.samples)} monitor=${String(evalLaunch.probe?.resources?.monitor)}`,
    );
  }, 30_000);

  it("keeps policy checks ahead of monitor preflight and retains the explicit hard-only refusal with zero launches", async () => {
    const home = makeTempHome("argos-v2-approved-policy-");
    const project = makeTempHome("argos-v2-approved-project-");
    const other = makeTempHome("argos-v2-approved-other-");
    const sentinelDir = makeTempHome("argos-v2-launch-sentinel-");
    const sentinelMarker = join(sentinelDir, "primitive-launched.txt");
    const sentinelScript = join(sentinelDir, "primitive-sentinel.sh");
    writeFileSync(sentinelScript, `#!/bin/sh\nprintf launched > '${sentinelMarker}'\nexit 0\n`, { mode: 0o700 });
    chmodSync(sentinelScript, 0o700);
    const missingAddon = join(sentinelDir, "missing-monitor.node");

    const missingPolicy = limits.admitApprovedExecution({
      home,
      cwd: project,
      role: "planner",
      testOnly: { monitorAddonPath: missingAddon },
    });
    expect(missingPolicy.ok).toBe(false);
    if (!missingPolicy.ok) expect(missingPolicy.error.code).toBe("policy_missing");

    writePolicy(home, limits.defaultPolicy({ allowedProjectRoots: [project] }));
    const outside = limits.admitApprovedExecution({
      home,
      cwd: other,
      role: "planner",
      testOnly: { monitorAddonPath: missingAddon },
    });
    expect(outside.ok).toBe(false);
    if (!outside.ok) expect(outside.error.code).toBe("project_not_allowed");

    const missingRole = limits.admitApprovedExecution({
      home,
      cwd: project,
      role: "writer",
      testOnly: { monitorAddonPath: missingAddon },
    });
    expect(missingRole.ok).toBe(false);
    if (!missingRole.ok) expect(missingRole.error.code).toBe("policy_denied");

    const broadened = limits.admitApprovedExecution({
      home,
      cwd: project,
      role: "planner",
      requestedLimits: { maxOperations: limits.PROPOSED_LIMITS.maxOperations + 1 },
      testOnly: { monitorAddonPath: missingAddon },
    });
    expect(broadened.ok).toBe(false);
    if (!broadened.ok) expect(broadened.error.code).toBe("limit_broadening");

    // Explicit hard-only requirement is still refused before monitor preflight or launch.
    const capability = probeHardTreeRssCapability();
    expect(capability.supported).toBe(false);
    expect(capability.code).toBe(HARD_TREE_RSS_CAP_REFUSAL_CODE);
    expect(HARD_TREE_RSS_CAP_REFUSAL_CODE).toBe("hard_tree_rss_cap_unsupported");
    const hardOnly = limits.admitApprovedExecution({
      home,
      cwd: project,
      role: "planner",
      requireHardTreeRssCap: true,
      testOnly: { monitorAddonPath: missingAddon },
    });
    expect(hardOnly.ok).toBe(false);
    if (!hardOnly.ok) expect(hardOnly.error.code).toBe(HARD_TREE_RSS_CAP_REFUSAL_CODE);

    // Monitor preflight refusal happens before launch.
    const unavailable = limits.admitApprovedExecution({
      home,
      cwd: project,
      role: "planner",
      testOnly: { monitorAddonPath: missingAddon },
    });
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) expect(unavailable.error.code).toBe("resource_monitor_unavailable");

    const marker = makeMarker("h");
    const directLaunch = await runIsolatedProbe<CompileValue>(
      "compile",
      { source: limits.makePaddedSource(512), sdkTypes: TEST_SDK_TYPES },
      {
        requireHardTreeRssCap: true,
        primitiveOverride: sentinelScript,
        syntheticCompiler: { mode: "allocate", megabytes: 200, marker },
      },
    );
    expect(directLaunch.ok).toBe(false);
    if (!directLaunch.ok) expect(directLaunch.error?.code).toBe(HARD_TREE_RSS_CAP_REFUSAL_CODE);
    expect(directLaunch.process.pid).toBeUndefined();
    expect(existsSync(sentinelMarker)).toBe(false);
    expect(markerPids(marker)).toHaveLength(0);
    console.info(
      `[v2-phase4] approved policy-first and hard-only refusal ok platform=${capability.platform} ` +
        `hardOnly=${HARD_TREE_RSS_CAP_REFUSAL_CODE} unavailable=resource_monitor_unavailable`,
    );
  }, 30_000);

  it("enforces the sampled total-RSS threshold at the policy ceiling and at the monitor boundary/+1", async () => {
    const home = makeTempHome("argos-v2-approved-threshold-");
    const project = makeTempHome("argos-v2-approved-project-");
    const limitBytes = limits.PROPOSED_LIMITS.helperMemoryBytes;

    writePolicy(
      home,
      limits.defaultPolicy({
        allowedProjectRoots: [project],
        limits: { helperMemoryBytes: limits.LIMIT_CEILINGS.helperMemoryBytes + 1 },
      }),
    );
    const overPolicy = limits.loadPolicy(home);
    expect(overPolicy.ok).toBe(false);
    if (!overPolicy.ok) expect(overPolicy.error.code).toBe("limit_exceeds_ceiling");

    writePolicy(home, limits.defaultPolicy({ allowedProjectRoots: [project] }));
    const request = { home, cwd: project, role: "planner" };
    const compiledLaunch = await limits.compileApprovedLimitsWorkflow(
      limits.LIMITS_WORKFLOW_SOURCES.jsonValue,
      request,
    );
    expect(compiledLaunch.admission.ok).toBe(true);
    expect(compiledLaunch.probe?.ok).toBe(true);
    if (!compiledLaunch.probe?.ok || compiledLaunch.probe.value === undefined) return;
    const compiled = compiledLaunch.probe.value.compiled;

    const exactAddon = writeMonitorAddon(
      home,
      "threshold-exact",
      `${ACCOUNTING_PREFLIGHT_OK}\n    return { ok: true, rssBytes: ${String(limitBytes)}, cpuMs: 1, processCount: 1 };`,
    );
    const exact = await limits.evaluateApprovedLimitsWorkflow(
      compiled,
      { input: { pad: "ok" }, scripted: {} },
      { ...request, testOnly: { monitorAddonPath: exactAddon } },
    );
    expect(exact.admission.ok).toBe(true);
    expect(exact.launched).toBe(true);
    expect(exact.probe?.ok).toBe(true);
    expect(exact.probe?.resources?.peakTreeRssBytes).toBe(limitBytes);
    expect(exact.probe?.resources?.memoryLimitTriggered).toBe(false);
    expect((exact.probe?.value?.value as { length?: unknown } | undefined)?.length).toBe(2);

    const plusOneAddon = writeMonitorAddon(
      home,
      "threshold-plus-one",
      `${ACCOUNTING_PREFLIGHT_OK}\n    return { ok: true, rssBytes: ${String(limitBytes + 1)}, cpuMs: 1, processCount: 1 };`,
    );
    const plusOne = await limits.evaluateApprovedLimitsWorkflow(
      compiled,
      { input: { pad: "ok" }, scripted: {} },
      { ...request, testOnly: { monitorAddonPath: plusOneAddon } },
    );
    expect(plusOne.admission.ok).toBe(true);
    expect(plusOne.launched).toBe(true);
    expect(plusOne.probe?.ok).toBe(false);
    if (!plusOne.probe?.ok) expect(plusOne.probe?.error?.code).toBe("memory_limit_exceeded");
    expect(plusOne.probe?.resources?.peakTreeRssBytes).toBe(limitBytes + 1);
    expect(plusOne.probe?.resources?.memoryLimitTriggered).toBe(true);
    expect(plusOne.probe?.process.pid).toBeDefined();
    await waitForNoPid(plusOne.probe?.process.pid);
    expect(
      plusOne.probe?.process.signal !== null || plusOne.probe?.process.exitCode !== null,
    ).toBe(true);

    const healthy = await limits.evaluateApprovedLimitsWorkflow(
      compiled,
      { input: { pad: "ok" }, scripted: {} },
      request,
    );
    expect(healthy.probe?.ok).toBe(true);
    console.info(
      `[v2-phase4] approved sampled threshold boundary ok platform=${process.platform} ` +
        `limitBytes=${String(limitBytes)} exactPeak=${String(exact.probe?.resources?.peakTreeRssBytes)} ` +
        `plusOnePeak=${String(plusOne.probe?.resources?.peakTreeRssBytes)} plusOne=${String(plusOne.probe?.error?.code)}`,
    );
  }, 45_000);

  it("kills the real workload tree on observed aggregate excess (external memory eval and compiler child) and proves child cleanup", async () => {
    const home = makeTempHome("argos-v2-approved-excess-");
    const project = makeTempHome("argos-v2-approved-project-");
    const limitBytes = limits.PROPOSED_LIMITS.helperMemoryBytes;
    writePolicy(home, limits.defaultPolicy({ allowedProjectRoots: [project] }));
    const request = { home, cwd: project, role: "planner" };

    const compiledLaunch = await limits.compileApprovedLimitsWorkflow(
      limits.LIMITS_WORKFLOW_SOURCES.externalMemory,
      request,
    );
    expect(compiledLaunch.admission.ok).toBe(true);
    expect(compiledLaunch.launched).toBe(true);
    expect(compiledLaunch.probe?.ok).toBe(true);
    if (!compiledLaunch.probe?.ok || compiledLaunch.probe.value === undefined) return;
    const compiled = compiledLaunch.probe.value.compiled;

    const under = await limits.evaluateApprovedLimitsWorkflow(
      compiled,
      { input: { count: 40 }, scripted: {} },
      request,
    );
    expect(under.admission.ok).toBe(true);
    expect(under.launched).toBe(true);
    expect(under.probe?.ok).toBe(true);
    expect(under.probe?.resources?.peakTreeRssBytes ?? 0).toBeGreaterThan(0);
    expect(under.probe?.resources?.peakTreeRssBytes ?? Number.POSITIVE_INFINITY).toBeLessThan(limitBytes);
    expect(under.probe?.resources?.memoryLimitTriggered).toBe(false);

    const over = await limits.evaluateApprovedLimitsWorkflow(
      compiled,
      { input: { count: 400 }, scripted: {} },
      request,
    );
    expect(over.admission.ok).toBe(true);
    expect(over.launched).toBe(true);
    expect(over.probe?.ok).toBe(false);
    if (!over.probe?.ok) expect(over.probe?.error?.code).toBe("memory_limit_exceeded");
    expect(over.probe?.resources?.memoryLimitTriggered).toBe(true);
    expect(over.probe?.resources?.peakTreeRssBytes ?? 0).toBeGreaterThan(limitBytes);
    expect(over.probe?.process.pid).toBeDefined();
    await waitForNoPid(over.probe?.process.pid);

    const healthy = await limits.evaluateApprovedLimitsWorkflow(
      compiled,
      { input: { count: 0 }, scripted: {} },
      request,
    );
    expect(healthy.probe?.ok).toBe(true);

    // Compiler-child tree: the synthetic compiler child existed before the monitor killed the whole tree.
    const marker = makeMarker("t");
    const treePromise = limits.compileApprovedLimitsWorkflow(
      limits.makePaddedSource(512),
      request,
      { syntheticCompiler: { mode: "allocate", megabytes: 200, marker, delayMs: 500 } },
    );
    let treeFinished = false;
    void treePromise.then(
      () => {
        treeFinished = true;
      },
      () => {
        treeFinished = true;
      },
    );
    const startedAt = Date.now();
    let observedMarkerPids = 0;
    while (!treeFinished && Date.now() - startedAt < 20_000) {
      const currentPids = markerPids(marker);
      if (currentPids.length > observedMarkerPids) observedMarkerPids = currentPids.length;
      await sleep(25);
    }
    const treeOver = await treePromise;
    expect(treeOver.admission.ok).toBe(true);
    expect(treeOver.launched).toBe(true);
    expect(treeOver.probe?.ok).toBe(false);
    if (!treeOver.probe?.ok) expect(treeOver.probe?.error?.code).toBe("memory_limit_exceeded");
    expect(treeOver.probe?.resources?.memoryLimitTriggered).toBe(true);
    expect(treeOver.probe?.resources?.peakTreeRssBytes ?? 0).toBeGreaterThan(limitBytes);
    expect(treeOver.probe?.resources?.peakProcessCount ?? 0).toBeGreaterThanOrEqual(2);
    expect(observedMarkerPids).toBeGreaterThanOrEqual(1);
    expect(treeOver.probe?.wallMs).toBeLessThan(15_000);
    await waitForNoMarker(marker);
    expect(markerPids(marker)).toHaveLength(0);
    await waitForNoPid(treeOver.probe?.process.pid);
    console.info(
      `[v2-phase4] approved real excess kill platform=${process.platform} ` +
        `underEvalPeak=${String(under.probe?.resources?.peakTreeRssBytes)} ` +
        `overEvalPeak=${String(over.probe?.resources?.peakTreeRssBytes)}/${String(over.probe?.wallMs)}ms ` +
        `compilerTreePeak=${String(treeOver.probe?.resources?.peakTreeRssBytes)}/` +
        `processes=${String(treeOver.probe?.resources?.peakProcessCount)}/markerObserved=${String(observedMarkerPids)}/` +
        `${String(treeOver.probe?.wallMs)}ms cleaned`,
    );
  }, 60_000);

  it("refuses unavailable accounting before launch with zero launches and aborts the tree on incomplete/missing/zero accounting while active", async () => {
    const home = makeTempHome("argos-v2-approved-accounting-");
    const project = makeTempHome("argos-v2-approved-project-");
    writePolicy(home, limits.defaultPolicy({ allowedProjectRoots: [project] }));
    const request = { home, cwd: project, role: "planner" };
    const sentinelDir = makeTempHome("argos-v2-launch-sentinel-");
    const sentinelMarker = join(sentinelDir, "primitive-launched.txt");
    const sentinelScript = join(sentinelDir, "primitive-sentinel.sh");
    writeFileSync(sentinelScript, `#!/bin/sh\nprintf launched > '${sentinelMarker}'\nexit 0\n`, { mode: 0o700 });
    chmodSync(sentinelScript, 0o700);

    const missingAddon = join(sentinelDir, "missing-monitor.node");
    const marker = makeMarker("nl");
    const refusedRequest = {
      ...request,
      testOnly: { monitorAddonPath: missingAddon, launchSentinelPath: sentinelScript },
    };

    const compileRefused = await limits.compileApprovedLimitsWorkflow(
      limits.makePaddedSource(512),
      refusedRequest,
      { syntheticCompiler: { mode: "allocate", megabytes: 200, marker } },
    );
    expect(compileRefused.admission.ok).toBe(false);
    if (!compileRefused.admission.ok) expect(compileRefused.admission.error.code).toBe("resource_monitor_unavailable");
    expect(compileRefused.launched).toBe(false);
    expect(compileRefused.probe).toBeUndefined();
    expect(existsSync(sentinelMarker)).toBe(false);
    expect(markerPids(marker)).toHaveLength(0);

    const evalRefused = await limits.evaluateApprovedLimitsWorkflow(
      "function () {}",
      { input: { pad: "ok" }, scripted: {} },
      refusedRequest,
    );
    expect(evalRefused.admission.ok).toBe(false);
    if (!evalRefused.admission.ok) expect(evalRefused.admission.error.code).toBe("resource_monitor_unavailable");
    expect(evalRefused.launched).toBe(false);
    expect(evalRefused.probe).toBeUndefined();
    expect(existsSync(sentinelMarker)).toBe(false);

    const preflightFailAddon = writeMonitorAddon(
      home,
      "preflight-fail",
      `return { ok: false, code: "accounting_unavailable", error: "synthetic sampler unavailable" };`,
    );
    const samplerFail = limits.admitApprovedExecution({
      ...refusedRequest,
      testOnly: { monitorAddonPath: preflightFailAddon, launchSentinelPath: sentinelScript },
    });
    expect(samplerFail.ok).toBe(false);
    if (!samplerFail.ok) expect(samplerFail.error.code).toBe("resource_monitor_unavailable");
    expect(existsSync(sentinelMarker)).toBe(false);

    const activeCases = [
      {
        name: "incomplete",
        label: "i",
        failure: `return { ok: false, code: "accounting_unavailable", error: "synthetic incomplete workload accounting" };`,
      },
      {
        name: "missing",
        label: "m",
        failure: `return { ok: false, code: "root_not_found", error: "synthetic missing workload root" };`,
      },
      {
        name: "zero",
        label: "z",
        failure: `return { ok: true, rssBytes: 0, cpuMs: 0, processCount: 0 };`,
      },
    ] as const;
    for (const activeCase of activeCases) {
      const addonPath = writeMonitorAddon(
        home,
        `active-${activeCase.name}`,
        `${ACCOUNTING_PREFLIGHT_DELAY}\n    ${activeCase.failure}`,
      );
      const activeMarker = makeMarker(activeCase.label);
      const activeRequest = { ...request, testOnly: { monitorAddonPath: addonPath } };
      const probePromise = limits.compileApprovedLimitsWorkflow(
        limits.makePaddedSource(512),
        activeRequest,
        { syntheticCompiler: { mode: "timeout", marker: activeMarker } },
      );
      let probeFinished = false;
      void probePromise.then(
        () => {
          probeFinished = true;
        },
        () => {
          probeFinished = true;
        },
      );
      const activeStarted = Date.now();
      let observedActiveMarkers = 0;
      while (!probeFinished && Date.now() - activeStarted < 20_000) {
        const currentPids = markerPids(activeMarker);
        if (currentPids.length > observedActiveMarkers) observedActiveMarkers = currentPids.length;
        await sleep(25);
      }
      const activeResult = await probePromise;
      expect(activeResult.admission.ok, activeCase.name).toBe(true);
      expect(activeResult.launched, activeCase.name).toBe(true);
      expect(activeResult.probe?.ok, activeCase.name).toBe(false);
      if (!activeResult.probe?.ok) {
        expect(activeResult.probe?.error?.code, activeCase.name).toBe("resource_monitor_unavailable");
      }
      expect(activeResult.probe?.resources?.memoryLimitTriggered, activeCase.name).toBe(false);
      expect(observedActiveMarkers, `${activeCase.name}: child existed before abort`).toBeGreaterThanOrEqual(1);
      expect(activeResult.probe?.process.pid, activeCase.name).toBeDefined();
      await waitForNoMarker(activeMarker);
      expect(markerPids(activeMarker), activeCase.name).toHaveLength(0);
      await waitForNoPid(activeResult.probe?.process.pid);
      console.info(
        `[v2-phase4] approved active accounting abort platform=${process.platform} case=${activeCase.name} ` +
          `code=${activeResult.probe?.ok ? "ok" : activeResult.probe?.error?.code ?? ""} ` +
          `observedMarkers=${String(observedActiveMarkers)} cleaned`,
      );
    }
  }, 60_000);
});

describe("v2 Phase 4 sampled resource-limit evidence at actual boundaries (approved sampled monitor under operator decision B; not a hard cap)", () => {
  it("counts 100 SDK operations and refuses 101, counting parallel containers and replaying free", async () => {
    const loopSource = limits.LIMITS_WORKFLOW_SOURCES.loop;
    const compiled = await limits.compileLimitsWorkflow(loopSource);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.probe.wallMs).toBeLessThan(30_000);
    const replies = Array.from({ length: 102 }, (_, index) => ({ v: `ok-${String(index)}` }));
    const scriptedAtBoundary = {
      agentReplies: replies,
      limits: {
        maxOperations: limits.PROPOSED_LIMITS.maxOperations,
        maxFanout: limits.PROPOSED_LIMITS.maxFanout,
        maxConcurrentWorkersPerRun: limits.PROPOSED_LIMITS.maxConcurrentWorkersPerRun,
      },
    };
    const atBoundary = await limits.evaluateLimitsWorkflow(compiled.compiled, {
      input: { count: 100 },
      scripted: scriptedAtBoundary,
    });
    expect(atBoundary.ok).toBe(true);
    if (atBoundary.ok) {
      expect(atBoundary.calls["operations"]).toBe(100);
      expect(atBoundary.calls["agentCalls"]).toBe(100);
      expect(atBoundary.result).toEqual({ done: true });
    }
    const overBoundary = await limits.evaluateLimitsWorkflow(compiled.compiled, {
      input: { count: 101 },
      scripted: scriptedAtBoundary,
    });
    expect(overBoundary.ok).toBe(false);
    if (!overBoundary.ok && overBoundary.error !== undefined) expect(overBoundary.error.code).toBe("operation_limit");

    const replay = await limits.evaluateLimitsWorkflow(compiled.compiled, {
      input: { count: 100 },
      scripted: { ...scriptedAtBoundary, replay: true },
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.calls["operations"]).toBe(0);
      expect(replay.calls["replayedOperations"]).toBe(100);
      expect(replay.calls["agentCalls"]).toBe(100);
    }

    const parallelSource = limits.LIMITS_WORKFLOW_SOURCES.parallel;
    const parallelCompiled = await limits.compileLimitsWorkflow(parallelSource);
    expect(parallelCompiled.ok).toBe(true);
    if (!parallelCompiled.ok) return;
    const parallelReplies = Array.from({ length: 13 }, () => ({ ok: true }));
    const baseScripted = {
      agentReplies: parallelReplies,
      limits: {
        maxOperations: limits.PROPOSED_LIMITS.maxOperations,
        maxFanout: limits.PROPOSED_LIMITS.maxFanout,
        maxConcurrentWorkersPerRun: limits.PROPOSED_LIMITS.maxConcurrentWorkersPerRun,
      },
    };
    const fanoutTwelve = await limits.evaluateLimitsWorkflow(parallelCompiled.compiled, {
      input: { count: 12, concurrency: 3 },
      scripted: baseScripted,
    });
    expect(fanoutTwelve.ok).toBe(true);
    if (fanoutTwelve.ok) {
      expect(fanoutTwelve.calls["operations"]).toBe(13);
      expect(fanoutTwelve.calls["agentCalls"]).toBe(12);
      expect(fanoutTwelve.calls["maxWorkers"]).toBe(3);
      expect(fanoutTwelve.calls["parallelCalls"]).toBe(1);
      expect(fanoutTwelve.result).toHaveLength(12);
    }
    const fanoutThirteen = await limits.evaluateLimitsWorkflow(parallelCompiled.compiled, {
      input: { count: 13, concurrency: 3 },
      scripted: { ...baseScripted, agentReplies: Array.from({ length: 13 }, () => ({ ok: true })) },
    });
    expect(fanoutThirteen.ok).toBe(false);
    if (!fanoutThirteen.ok && fanoutThirteen.error !== undefined) expect(fanoutThirteen.error.code).toBe("fanout_limit");
    const fourWorkers = await limits.evaluateLimitsWorkflow(parallelCompiled.compiled, {
      input: { count: 12, concurrency: 4 },
      scripted: baseScripted,
    });
    expect(fourWorkers.ok).toBe(false);
    if (!fourWorkers.ok && fourWorkers.error !== undefined) expect(fourWorkers.error.code).toBe("worker_limit");

    const nestedSource = limits.LIMITS_WORKFLOW_SOURCES.nested;
    const nestedCompiled = await limits.compileLimitsWorkflow(nestedSource);
    expect(nestedCompiled.ok).toBe(true);
    if (!nestedCompiled.ok) return;
    const nestedReplies = Array.from({ length: 6 }, () => ({ ok: true }));
    const nested = await limits.evaluateLimitsWorkflow(nestedCompiled.compiled, {
      input: { outer: 3, inner: 2, concurrency: 2 },
      scripted: { ...baseScripted, agentReplies: nestedReplies },
    });
    expect(nested.ok).toBe(true);
    if (nested.ok) {
      expect(nested.calls["maxWorkers"]).toBe(3);
      expect(nested.calls["agentCalls"]).toBe(6);
      expect(nested.calls["operations"]).toBe(10);
      expect(nested.result).toEqual([[{ ok: true }, { ok: true }], [{ ok: true }, { ok: true }], [{ ok: true }, { ok: true }]]);
    }
    expect(compiled.probe.metrics?.maxRssBytes ?? 0).toBeGreaterThan(0);
    console.info(
      `[v2-phase4] actual SDK limits loop compile=${compiled.probe.wallMs}ms eval=${atBoundary.probe.wallMs}ms ` +
        `parallelEval=${fanoutTwelve.probe.wallMs}ms nestedEval=${nested.probe.wallMs}ms`,
    );
  }, 45_000);

  it("enforces two attempts per call, shared per-run and per-home workers, the 24 h deadline with waits, attempt/compile/eval time boundaries, schema/queue limits and terminal failure reserve", () => {
    const clock = limits.createFakeClock(1_000_000);
    const homeBudget = limits.createHomeBudget(limits.PROPOSED_LIMITS);
    const run = limits.createRunBudget({
      runId: "run-boundary",
      limits: limits.PROPOSED_LIMITS,
      clock,
      homeBudget,
    });

    // 24 h deadline including waits (a pending gate does not reset or extend it).
    expect(run.checkDeadline().ok).toBe(true);
    const pendingGate = run.openGate();
    expect(pendingGate.ok).toBe(true);
    clock.advance(12 * 60 * 60 * 1000);
    expect(run.checkDeadline().ok).toBe(true);
    run.closeGate();
    clock.advance(12 * 60 * 60 * 1000 - 1);
    expect(run.checkDeadline().ok).toBe(true);
    clock.advance(1);
    expect(run.checkDeadline().ok).toBe(true);
    clock.advance(1);
    const expired = run.checkDeadline();
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.error.code).toBe("run_deadline_exceeded");

    // Attempt timeout 30 min boundary +1.
    const attemptClock = limits.createFakeClock(2_000_000);
    const timeoutBudget = limits.createRunBudget({ runId: "run-attempt", limits: limits.PROPOSED_LIMITS, clock: attemptClock });
    const attemptStarted = attemptClock.now();
    attemptClock.advance(limits.PROPOSED_LIMITS.attemptMs);
    expect(timeoutBudget.checkAttemptTimeout(attemptStarted).ok).toBe(true);
    attemptClock.advance(1);
    const attemptTimedOut = timeoutBudget.checkAttemptTimeout(attemptStarted);
    expect(attemptTimedOut.ok).toBe(false);
    if (!attemptTimedOut.ok) expect(attemptTimedOut.error.code).toBe("attempt_timeout");

    // Compile 30 s and eval CPU/wall boundaries (logical accounting; actual process probes below).
    expect(COMPILE_TIMEOUT_MS).toBe(limits.PROPOSED_LIMITS.compileMs);
    const timeBudget = limits.createRunBudget({ runId: "run-time", limits: limits.PROPOSED_LIMITS, clock });
    const compileStarted = clock.now();
    clock.advance(limits.PROPOSED_LIMITS.compileMs);
    expect(timeBudget.checkCompileTimeout(compileStarted).ok).toBe(true);
    clock.advance(1);
    const compileTimedOut = timeBudget.checkCompileTimeout(compileStarted);
    expect(compileTimedOut.ok).toBe(false);
    if (!compileTimedOut.ok) expect(compileTimedOut.error.code).toBe("compilation_timeout");
    expect(timeBudget.checkEvalBudget({ cpuMs: limits.PROPOSED_LIMITS.evalCpuMs, wallMs: limits.PROPOSED_LIMITS.evalWallMs }).ok).toBe(true);
    const cpuOver = timeBudget.checkEvalBudget({ cpuMs: limits.PROPOSED_LIMITS.evalCpuMs + 1, wallMs: 100 });
    expect(cpuOver.ok).toBe(false);
    if (!cpuOver.ok) expect(cpuOver.error.code).toBe("evaluation_cpu_limit");
    const wallOver = timeBudget.checkEvalBudget({ cpuMs: 100, wallMs: limits.PROPOSED_LIMITS.evalWallMs + 1 });
    expect(wallOver.ok).toBe(false);
    if (!wallOver.ok) expect(wallOver.error.code).toBe("evaluation_wall_limit");

    // Two total attempts per call; replay does not consume budget; third attempt refused.
    const attemptsBudget = limits.createRunBudget({ runId: "run-attempts", limits: limits.PROPOSED_LIMITS, clock });
    const firstAttempt = attemptsBudget.reserveAttempt("run-attempts::0");
    expect(firstAttempt.ok).toBe(true);
    if (firstAttempt.ok) expect(firstAttempt.value.attempt).toBe(1);
    expect(attemptsBudget.observeAttempt("run-attempts::0").ok).toBe(true);
    const secondAttempt = attemptsBudget.reserveAttempt("run-attempts::0");
    expect(secondAttempt.ok).toBe(true);
    if (secondAttempt.ok) expect(secondAttempt.value.attempt).toBe(2);
    const thirdAttempt = attemptsBudget.reserveAttempt("run-attempts::0");
    expect(thirdAttempt.ok).toBe(false);
    if (!thirdAttempt.ok) expect(thirdAttempt.error.code).toBe("attempt_limit");

    // 3 workers per run, shared across nested branches; 6 workers per home shared across runs.
    const runBudgetA = limits.createRunBudget({ runId: "run-a", limits: limits.PROPOSED_LIMITS, clock, homeBudget });
    const runBudgetB = limits.createRunBudget({ runId: "run-b", limits: limits.PROPOSED_LIMITS, clock, homeBudget });
    const workers: Array<{ release(): void }> = [];
    for (let index = 0; index < 3; index += 1) {
      const acquired = runBudgetA.acquireWorker();
      expect(acquired.ok).toBe(true);
      if (acquired.ok) workers.push(acquired.value);
    }
    const fourth = runBudgetA.acquireWorker();
    expect(fourth.ok).toBe(false);
    if (!fourth.ok) expect(fourth.error.code).toBe("worker_limit");
    for (let index = 0; index < 3; index += 1) {
      const acquired = runBudgetB.acquireWorker();
      expect(acquired.ok).toBe(true);
      if (acquired.ok) workers.push(acquired.value);
    }
    const seventh = runBudgetB.acquireWorker();
    expect(seventh.ok).toBe(false);
    if (!seventh.ok) expect(seventh.error.code).toBe("home_worker_limit");
    workers[0]?.release();
    workers[0]?.release();
    const runAReplacement = runBudgetA.acquireWorker();
    expect(runAReplacement.ok).toBe(true);
    for (const worker of workers.slice(1)) worker.release();
    if (runAReplacement.ok) runAReplacement.value.release();

    // Byte budget: replay cap minus terminal failure reserve, schema and event/queue limits.
    const replayBudget = limits.createRunBudget({ runId: "run-replay", limits: limits.PROPOSED_LIMITS, clock });
    const maxReplay = limits.PROPOSED_LIMITS.maxReplayBytesPerRun;
    const reserve = limits.TERMINAL_FAILURE_RESERVE_BYTES;
    expect(replayBudget.reserveReplayBytes(maxReplay - reserve).ok).toBe(true);
    const replayOver = replayBudget.reserveReplayBytes(1);
    expect(replayOver.ok).toBe(false);
    if (!replayOver.ok) expect(replayOver.error.code).toBe("replay_limit");
    const failureAtCapacity = replayBudget.writeTerminalFailure(reserve);
    expect(failureAtCapacity.ok).toBe(true);
    if (failureAtCapacity.ok) expect(failureAtCapacity.value.totalBytes).toBe(maxReplay);
    const failureOver = replayBudget.writeTerminalFailure(1);
    expect(failureOver.ok).toBe(false);
    if (!failureOver.ok) expect(failureOver.error.code).toBe("replay_limit");

    const schemaBoundary = limits.makeSchemaOfDepth(limits.PROPOSED_LIMITS.schemaDepth, 1);
    expect(limits.checkSchemaBudget(schemaBoundary, limits.PROPOSED_LIMITS).ok).toBe(true);
    const schemaTooDeep = limits.makeSchemaOfDepth(limits.PROPOSED_LIMITS.schemaDepth + 1, 1);
    const depthFailure = limits.checkSchemaBudget(schemaTooDeep, limits.PROPOSED_LIMITS);
    expect(depthFailure.ok).toBe(false);
    if (!depthFailure.ok) expect(depthFailure.error.code).toBe("schema_limit");
    const manyNodes = limits.makeWideSchema(limits.PROPOSED_LIMITS.schemaNodes);
    expect(limits.checkSchemaBudget(manyNodes, limits.PROPOSED_LIMITS).ok).toBe(true);
    const tooManyNodes = limits.makeWideSchema(limits.PROPOSED_LIMITS.schemaNodes + 1);
    const nodeFailure = limits.checkSchemaBudget(tooManyNodes, limits.PROPOSED_LIMITS);
    expect(nodeFailure.ok).toBe(false);
    if (!nodeFailure.ok) expect(nodeFailure.error.code).toBe("schema_limit");

    const eventBudget = limits.createRunBudget({ runId: "run-events", limits: limits.PROPOSED_LIMITS, clock });
    for (let index = 0; index < limits.PROPOSED_LIMITS.queuedEvents - limits.TERMINAL_FAILURE_RESERVE_EVENTS; index += 1) {
      expect(eventBudget.appendEvent(128).ok).toBe(true);
    }
    const eventOver = eventBudget.appendEvent(128);
    expect(eventOver.ok).toBe(false);
    if (!eventOver.ok) expect(eventOver.error.code).toBe("event_queue_limit");
    expect(eventBudget.appendTerminalFailureEvent().ok).toBe(true);
    const eventAtCapacity = eventBudget.appendEvent(128);
    expect(eventAtCapacity.ok).toBe(false);
    const oversizedEvent = limits.createRunBudget({ runId: "run-event-size", limits: limits.PROPOSED_LIMITS, clock }).appendEvent(
      limits.PROPOSED_LIMITS.eventBytes + 1,
    );
    expect(oversizedEvent.ok).toBe(false);
    if (!oversizedEvent.ok) expect(oversizedEvent.error.code).toBe("event_too_large");
    const gateBudget = limits.createRunBudget({ runId: "run-gates", limits: limits.PROPOSED_LIMITS, clock });
    for (let index = 0; index < limits.PROPOSED_LIMITS.pendingGates; index += 1) expect(gateBudget.openGate().ok).toBe(true);
    const gateOver = gateBudget.openGate();
    expect(gateOver.ok).toBe(false);
    if (!gateOver.ok) expect(gateOver.error.code).toBe("gate_limit");
  });

  it("measures actual isolated byte, frame, memory, wall and CPU enforcement including compiler/child", async () => {
    // Source boundary 256 KiB.
    const sourceBase = limits.makePaddedSource(limits.PROPOSED_LIMITS.maxSourceBytes);
    const sourceOver = limits.makePaddedSource(limits.PROPOSED_LIMITS.maxSourceBytes + 1);
    const sourceAt = await runIsolatedProbe<CompileValue>("compile", {
      source: sourceBase,
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(sourceAt.ok).toBe(true);
    const sourceTooLarge = await runIsolatedProbe<CompileValue>("compile", {
      source: sourceOver,
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(sourceTooLarge.ok).toBe(false);
    if (!sourceTooLarge.ok) expect(sourceTooLarge.error?.code).toBe("source_too_large");
    expect(sourceAt.frame.requestPayloadBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(sourceBase).toHaveLength(limits.PROPOSED_LIMITS.maxSourceBytes);

    // JSON value boundary 64 KiB (actual evaluator input assertion).
    const jsonWorkflow = limits.LIMITS_WORKFLOW_SOURCES.jsonValue;
    const jsonCompiled = await runIsolatedProbe<CompileValue>("compile", {
      source: jsonWorkflow,
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(jsonCompiled.ok).toBe(true);
    if (!jsonCompiled.ok || jsonCompiled.value === undefined) return;
    const inputAt = limits.makeJsonValueWithBytes(limits.PROPOSED_LIMITS.maxJsonValueBytes);
    const inputOver = limits.makeJsonValueWithBytes(limits.PROPOSED_LIMITS.maxJsonValueBytes + 1);
    const jsonAt = await runIsolatedProbe<EvalValue>("eval", {
      compiled: jsonCompiled.value.compiled,
      sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
      input: inputAt,
      scripted: {},
    });
    expect(jsonAt.ok).toBe(true);
    if (jsonAt.ok && jsonAt.value !== undefined) expect((jsonAt.value.value as { length: number }).length).toBeGreaterThan(0);
    const jsonTooLarge = await runIsolatedProbe<EvalValue>("eval", {
      compiled: jsonCompiled.value.compiled,
      sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
      input: inputOver,
      scripted: {},
    });
    expect(jsonTooLarge.ok).toBe(false);
    if (!jsonTooLarge.ok) expect(jsonTooLarge.error?.code).toBe("invalid_request");

    // Result boundary 64 KiB.
    const resultWorkflow = limits.LIMITS_WORKFLOW_SOURCES.resultBlob;
    const resultCompiled = await runIsolatedProbe<CompileValue>("compile", {
      source: resultWorkflow,
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(resultCompiled.ok).toBe(true);
    if (!resultCompiled.ok || resultCompiled.value === undefined) return;
    const blobAt = limits.exactResultBlobLength(limits.PROPOSED_LIMITS.maxResultBytes);
    const resultAt = await runIsolatedProbe<EvalValue>("eval", {
      compiled: resultCompiled.value.compiled,
      sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
      input: { n: blobAt },
      scripted: {},
    });
    expect(resultAt.ok).toBe(true);
    const resultOver = await runIsolatedProbe<EvalValue>("eval", {
      compiled: resultCompiled.value.compiled,
      sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
      input: { n: blobAt + 1 },
      scripted: {},
    });
    expect(resultOver.ok).toBe(false);
    if (!resultOver.ok) expect(resultOver.error?.code).toBe("result_too_large");

    // Frame boundary 1 MiB exact accepted; +1 rejected by the confined helper.
    const frameRequest = limits.padCompileRequestToFrameBytes(
      { source: limits.makePaddedSource(512), sdkTypes: TEST_SDK_TYPES },
      MAX_FRAME_BYTES,
    );
    const frameAt = await runIsolatedProbe<CompileValue>("compile", frameRequest);
    expect(frameAt.ok).toBe(true);
    if (frameAt.ok) expect(frameAt.frame.requestPayloadBytes).toBe(MAX_FRAME_BYTES);
    const frameOver = await runOversizedFrameProbe();
    expect(frameOver.ok).toBe(false);
    if (!frameOver.ok) expect(frameOver.error?.code).toBe("frame_too_large");
    if (frameOver.mode) expect(frameOver.frame.responseFrameBytes).toBeLessThan(1024);

    // Replay storage 16 MiB at capacity with terminal failure reserve in a real SQLite file.
    const replayHome = makeTempHome("argos-v2-replay-store-");
    const replayDbPath = join(replayHome, "replay.sqlite");
    const capacity = limits.PROPOSED_LIMITS.maxReplayBytesPerRun - limits.TERMINAL_FAILURE_RESERVE_BYTES;
    const replayDoc = limits.makeReplayDocumentWithBytes(capacity);
    expect(limits.canonicalBytes(replayDoc)).toBe(capacity);
    const failureDoc = limits.makeTerminalFailureWithBytes(limits.TERMINAL_FAILURE_RESERVE_BYTES);
    expect(limits.canonicalBytes(failureDoc)).toBe(limits.TERMINAL_FAILURE_RESERVE_BYTES);
    const db = new DatabaseSync(replayDbPath);
    openDbs.add(db);
    db.exec("CREATE TABLE replay (id INTEGER PRIMARY KEY, doc TEXT NOT NULL)");
    const insertStarted = Date.now();
    db.prepare("INSERT INTO replay (id, doc) VALUES (1, ?)").run(JSON.stringify(replayDoc));
    const updateStarted = Date.now();
    const fullDoc = { ...replayDoc, terminalFailure: failureDoc };
    const fullDocBytes = limits.canonicalBytes(fullDoc);
    expect(fullDocBytes).toBeLessThanOrEqual(limits.PROPOSED_LIMITS.maxReplayBytesPerRun);
    expect(fullDocBytes).toBeGreaterThan(limits.PROPOSED_LIMITS.maxReplayBytesPerRun - 128);
    db.prepare("UPDATE replay SET doc = ? WHERE id = 1").run(JSON.stringify(fullDoc));
    const dbElapsed = Date.now() - updateStarted;
    const stored = db.prepare("SELECT doc FROM replay WHERE id = 1").get() as { doc: string };
    const storedDoc = JSON.parse(stored.doc) as Record<string, unknown>;
    expect(limits.canonicalBytes(storedDoc)).toBe(fullDocBytes);
    expect(statSync(replayDbPath).size).toBeGreaterThan(0);
    chmodSync(replayDbPath, 0o600);
    expect(insertStarted).toBeGreaterThan(0);
    db.close();
    openDbs.delete(db);

    // Helper memory 256 MiB: under-ceiling allocation succeeds; allocation pressure is terminated.
    const allocateSource = limits.LIMITS_WORKFLOW_SOURCES.allocate;
    const allocateCompiled = await runIsolatedProbe<CompileValue>("compile", {
      source: allocateSource,
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(allocateCompiled.ok).toBe(true);
    if (!allocateCompiled.ok || allocateCompiled.value === undefined) return;
    const underMemory = await runIsolatedProbe<EvalValue>(
      "eval",
      {
        compiled: allocateCompiled.value.compiled,
        sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
        input: { chunks: 40 },
        scripted: {},
      },
      { heapLimitMb: 256 },
    );
    expect(underMemory.ok).toBe(true);
    const normalEval = await runIsolatedProbe<EvalValue>(
      "eval",
      {
        compiled: allocateCompiled.value.compiled,
        sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
        input: { chunks: 0 },
        scripted: {},
      },
      { heapLimitMb: 256 },
    );
    expect(normalEval.ok).toBe(true);
    expect(normalEval.metrics?.maxRssBytes ?? Number.POSITIVE_INFINITY).toBeLessThan(limits.PROPOSED_LIMITS.helperMemoryBytes);
    const pressure = await runIsolatedProbe<EvalValue>(
      "eval",
      {
        compiled: allocateCompiled.value.compiled,
        sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
        input: { chunks: 1000 },
        scripted: {},
      },
      { heapLimitMb: 256 },
    );
    expect(pressure.ok).toBe(false);
    const pressureCode = pressure.ok ? "" : pressure.error?.code ?? "";
    expect(["helper_exited", "evaluation_timeout", "memory_limit_exceeded"]).toContain(pressureCode);
    expect(pressure.resources?.peakTreeRssBytes ?? 0).toBeGreaterThan(0);
    expect(pressure.resources?.samples ?? 0).toBeGreaterThan(0);
    expect(normalEval.resources?.peakTreeRssBytes ?? Number.POSITIVE_INFINITY).toBeLessThan(
      limits.PROPOSED_LIMITS.helperMemoryBytes,
    );
    const healthyAfterMemory = await runIsolatedProbe<EvalValue>("eval", {
      compiled: jsonCompiled.value.compiled,
      sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
      input: { pad: "ok" },
      scripted: {},
    });
    expect(healthyAfterMemory.ok).toBe(true);

    // Real 2 CPU seconds per evaluation: the confined evaluator's infinite loop is killed by the
    // OS CPU rlimit at ~2 s (not the 5 s wall budget), and a healthy control still passes.
    const infiniteSource = limits.LIMITS_WORKFLOW_SOURCES.infiniteLoop;
    const infiniteCompiled = await runIsolatedProbe<CompileValue>("compile", {
      source: infiniteSource,
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(infiniteCompiled.ok).toBe(true);
    if (!infiniteCompiled.ok || infiniteCompiled.value === undefined) return;
    const cpuLimited = await runIsolatedProbe<EvalValue>(
      "eval",
      {
        compiled: infiniteCompiled.value.compiled,
        sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
        input: {},
        scripted: {},
        limits: { timeoutMs: limits.PROPOSED_LIMITS.evalWallMs },
      },
      { heapLimitMb: limits.PROPOSED_LIMITS.helperMemoryBytes / (1024 * 1024) },
    );
    expect(cpuLimited.ok).toBe(false);
    if (!cpuLimited.ok) expect(cpuLimited.error?.code).toBe("evaluation_cpu_limit");
    expect(cpuLimited.wallMs).toBeGreaterThan(1_500);
    expect(cpuLimited.wallMs).toBeLessThan(4_000);
    expect(cpuLimited.resources?.cpuLimitMs).toBe(limits.PROPOSED_LIMITS.evalCpuMs);
    expect(cpuLimited.resources?.cpuLimitTriggered).toBe(true);
    expect(cpuLimited.resources?.peakTreeCpuMs).toBeGreaterThan(1_500);
    expect(cpuLimited.resources?.memoryLimitTriggered).toBe(false);

    // Async stalled evaluation under normal CPU enforcement (no CPU-disabled control): awaiting a
    // never-settling promise leaves the helper waiting in its poll loop, which the VM timeout cannot
    // interrupt. The OS 2 s CPU limit bounds it (~2 s), and the independent 5 s whole-eval parent
    // watchdog remains the backstop if CPU enforcement were absent.
    const asyncStallCompiled = await runIsolatedProbe<CompileValue>("compile", {
      source: limits.LIMITS_WORKFLOW_SOURCES.asyncStall,
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(asyncStallCompiled.ok).toBe(true);
    if (!asyncStallCompiled.ok || asyncStallCompiled.value === undefined) return;
    const asyncStalled = await runIsolatedProbe<EvalValue>(
      "eval",
      {
        compiled: asyncStallCompiled.value.compiled,
        sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
        input: {},
        scripted: {},
        limits: { timeoutMs: limits.PROPOSED_LIMITS.evalWallMs },
      },
      { heapLimitMb: limits.PROPOSED_LIMITS.helperMemoryBytes / (1024 * 1024) },
    );
    expect(asyncStalled.ok).toBe(false);
    if (!asyncStalled.ok) expect(asyncStalled.error?.code).toBe("evaluation_cpu_limit");
    expect(asyncStalled.wallMs).toBeGreaterThan(1_500);
    expect(asyncStalled.wallMs).toBeLessThan(limits.PROPOSED_LIMITS.evalWallMs);
    expect(asyncStalled.resources?.cpuLimitMs).toBe(limits.PROPOSED_LIMITS.evalCpuMs);
    expect(asyncStalled.resources?.cpuLimitTriggered).toBe(true);
    expect(asyncStalled.resources?.peakTreeCpuMs).toBeGreaterThan(1_500);
    expect(asyncStalled.resources?.memoryLimitTriggered).toBe(false);

    // Standalone OS RLIMIT_CPU under/over control (positive/negative primitive proof).
    const cpu = await limits.measureCpuLimit();
    expect(cpu.underLimit.ok).toBe(true);
    expect(cpu.rlimitCpuSeconds).toBe(2);
    expect(cpu.overLimit.terminated).toBe(true);
    expect(cpu.overLimit.elapsedMs).toBeGreaterThan(1_500);
    expect(cpu.overLimit.elapsedMs).toBeLessThan(4_000);
    expect(cpu.overLimit.cpuUserMs + cpu.overLimit.cpuSystemMs).toBeGreaterThan(1_200);

    // Real compiler child stats + helper metrics were observed in the compile above.
    expect(sourceAt.metrics?.maxRssBytes ?? 0).toBeGreaterThan(0);
    expect((sourceAt.value as CompileValue | undefined)?.stats?.totalTimeS ?? 0).toBeGreaterThan(0);
    expect(sourceAt.wallMs).toBeLessThan(limits.PROPOSED_LIMITS.compileMs);

    // Concurrent load: 6 isolated evals in flight at once (the per-home worker test input).
    const reviewCompiled = await runIsolatedProbe<CompileValue>("compile", {
      source: limits.reviewWorkflowSource(),
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(reviewCompiled.ok).toBe(true);
    if (!reviewCompiled.ok || reviewCompiled.value === undefined) return;
    const reviewCompiledCode = reviewCompiled.value.compiled;
    const concurrentStarted = Date.now();
    const concurrent = await Promise.all(
      Array.from({ length: 6 }, () =>
        runIsolatedProbe<EvalValue>("eval", {
          compiled: reviewCompiledCode,
          sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
          input: REVIEW_INPUT,
          scripted: REVIEW_BLOCKED_SCRIPTED as unknown as Record<string, unknown>,
        }),
      ),
    );
    const concurrentElapsed = Date.now() - concurrentStarted;
    expect(concurrent.every((entry) => entry.ok)).toBe(true);
    expect(
      concurrent.every((entry) => (entry.metrics?.maxRssBytes ?? 0) > 0 && (entry.metrics?.maxRssBytes ?? 0) < limits.PROPOSED_LIMITS.helperMemoryBytes),
    ).toBe(true);

    console.info(
      `[v2-phase4] actual resource evidence sourceAt=${sourceAt.wallMs}ms sourceRss=${String(sourceAt.metrics?.maxRssBytes)} ` +
        `compilerStats=${JSON.stringify((sourceAt.value as CompileValue | undefined)?.stats)} ` +
        `jsonAt=${jsonAt.wallMs}ms resultAt=${resultAt.wallMs}ms frameAt=${frameAt.wallMs}ms ` +
        `memoryUnderRss=${String(underMemory.metrics?.maxRssBytes)} normalRss=${String(normalEval.metrics?.maxRssBytes)} ` +
        `pressure=${pressureCode}/${pressure.wallMs}ms cpuLimited=${cpuLimited.wallMs}ms/${cpuLimited.process.signal ?? cpuLimited.process.exitCode} ` +
        `asyncStalled=${asyncStalled.wallMs}ms/${asyncStalled.process.signal ?? asyncStalled.process.exitCode} peakTreeRss=${String(cpuLimited.resources?.peakTreeRssBytes)} ` +
        `cpuOver=${cpu.overLimit.elapsedMs}ms/reason=${cpu.overLimit.reason} ` +
        `replayWrite=${dbElapsed}ms replayBytes=${fullDocBytes} ` +
        `concurrent6=${concurrentElapsed}ms`,
    );
  }, 90_000);

  it("samples the 256 MiB total-RSS threshold across the workload tree (external memory eval and compiler child) and fails closed if accounting is unavailable or incomplete", async () => {
    const limitBytes = limits.PROPOSED_LIMITS.helperMemoryBytes;
    const external = await runIsolatedProbe<CompileValue>("compile", {
      source: limits.LIMITS_WORKFLOW_SOURCES.externalMemory,
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(external.ok).toBe(true);
    if (!external.ok || external.value === undefined) return;

    // Under-cap positive control: 40 MiB of ArrayBuffer-backed external memory succeeds and the
    // sampled whole-tree peak stays under 256 MiB.
    const under = await runIsolatedProbe<EvalValue>(
      "eval",
      {
        compiled: external.value.compiled,
        sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
        input: { count: 40 },
        scripted: {},
        limits: { timeoutMs: 5_000 },
      },
      { heapLimitMb: limitBytes / (1024 * 1024) },
    );
    expect(under.ok).toBe(true);
    expect(under.resources?.peakTreeRssBytes ?? Number.POSITIVE_INFINITY).toBeLessThan(limitBytes);
    expect(under.resources?.peakTreeRssBytes ?? 0).toBeGreaterThan(0);
    expect(under.resources?.monitor).toBe("native-sampled-process-tree");

    // Over-cap negative control: 400 MiB of external ArrayBuffer memory exceeds the total-RSS cap
    // while the V8 old-space heap stays under its own 256 MiB cap.
    const over = await runIsolatedProbe<EvalValue>(
      "eval",
      {
        compiled: external.value.compiled,
        sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
        input: { count: 400 },
        scripted: {},
        limits: { timeoutMs: 5_000 },
      },
      { heapLimitMb: limitBytes / (1024 * 1024) },
    );
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error?.code).toBe("memory_limit_exceeded");
    expect(over.resources?.memoryLimitTriggered).toBe(true);
    expect(over.resources?.peakTreeRssBytes ?? 0).toBeGreaterThan(limitBytes);
    expect(over.resources?.cpuLimitTriggered).toBe(false);

    // Compiler-child tree: the helper (~80 MiB) plus a 200 MiB synthetic compiler child crosses
    // 256 MiB even though neither process alone is over the cap.
    const marker = `arg${String(process.pid % 10_000).padStart(4, "0")}${Date.now().toString(36).slice(-5)}`;
    cleanupMarkers.push(marker);
    const treeOver = await runIsolatedProbe<CompileValue>(
      "compile",
      { source: limits.makePaddedSource(512), sdkTypes: TEST_SDK_TYPES },
      { syntheticCompiler: { mode: "allocate", megabytes: 200, marker }, timeoutMs: 20_000 },
    );
    expect(treeOver.ok).toBe(false);
    if (!treeOver.ok) expect(treeOver.error?.code).toBe("memory_limit_exceeded");
    expect(treeOver.resources?.memoryLimitTriggered).toBe(true);
    expect(treeOver.resources?.peakTreeRssBytes ?? 0).toBeGreaterThan(limitBytes);
    expect(treeOver.resources?.peakProcessCount ?? 0).toBeGreaterThanOrEqual(2);
    expect(treeOver.wallMs).toBeLessThan(15_000);
    await waitForNoMarker(marker);

    // Healthy control after both memory kills.
    const healthy = await runIsolatedProbe<EvalValue>("eval", {
      compiled: external.value.compiled,
      sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
      input: { count: 0 },
      scripted: {},
    });
    expect(healthy.ok).toBe(true);

    // Missing monitor addon fails closed before spawning a workload.
    const failClosed = await runIsolatedProbe<EvalValue>(
      "eval",
      {
        compiled: external.value.compiled,
        sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
        input: { count: 0 },
        scripted: {},
      },
      { nativeAddonPath: "/nonexistent/argos-v2-missing.node" },
    );
    expect(failClosed.ok).toBe(false);
    if (!failClosed.ok) expect(failClosed.error?.code).toBe("resource_monitor_unavailable");
    expect(failClosed.process.pid).toBeUndefined();

    // A monitor that reports it cannot sample fails closed by killing the workload tree.
    const fakeAddonHome = makeTempHome("argos-v2-fake-monitor-");
    const fakeAddonPath = join(fakeAddonHome, "fake-monitor.cjs");
    writeFileSync(
      fakeAddonPath,
      "module.exports = { lockFcntl: () => 0, unlockFcntl: () => 0, lockFlock: () => 0, unlockFlock: () => 0, sampleProcessTree: () => ({ ok: false, error: 'sampler unsupported' }) };\n",
      { mode: 0o600 },
    );
    const runtimeFail = await runIsolatedProbe<EvalValue>(
      "eval",
      {
        compiled: external.value.compiled,
        sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
        input: { count: 0 },
        scripted: {},
        limits: { timeoutMs: 5_000 },
      },
      { nativeAddonPath: fakeAddonPath },
    );
    expect(runtimeFail.ok).toBe(false);
    if (!runtimeFail.ok) expect(runtimeFail.error?.code).toBe("resource_monitor_unavailable");
    expect(runtimeFail.resources?.samples).toBe(0);
    expect(runtimeFail.resources?.memoryLimitTriggered).toBe(false);

    console.info(
      `[v2-phase4] total-rss underPeak=${String(under.resources?.peakTreeRssBytes)} ` +
        `overPeak=${String(over.resources?.peakTreeRssBytes)}/${over.wallMs}ms ` +
        `compilerTreePeak=${String(treeOver.resources?.peakTreeRssBytes)}/` +
        `processes=${String(treeOver.resources?.peakProcessCount)}/${treeOver.wallMs}ms`,
    );
  }, 60_000);

  it("refuses incomplete or unavailable workload accounting through the native sampler and zero-process snapshots while active", async () => {
    const addonDir = makeTempHome("argos-v2-native-sample-");
    const built = buildNativeProbeAddon(addonDir);
    expect(built.ok, built.error?.message).toBe(true);
    if (!built.ok || built.path === undefined) return;
    const addon = createRequire(import.meta.url)(built.path) as NativeAddonApi;
    const live = addon.sampleProcessTree(process.pid);
    expect(live.ok).toBe(true);
    if (live.ok) {
      expect(live.processCount).toBeGreaterThanOrEqual(1);
      expect(live.rssBytes).toBeGreaterThan(0);
    }
    const invalidRoot = addon.sampleProcessTree(0);
    expect(invalidRoot.ok).toBe(false);
    if (!invalidRoot.ok) {
      expect(invalidRoot.code).toBe("invalid_argument");
      expect(invalidRoot.error.length).toBeGreaterThan(0);
    }

    // A departed root is an incomplete native observation refused with root_not_found (not an ok
    // zero-process snapshot); the caller separately distinguishes this from a verified exit.
    const deadPid = await new Promise<number>((resolveDead, rejectDead) => {
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
      child.once("error", rejectDead);
      child.once("exit", () => {
        if (typeof child.pid === "number") resolveDead(child.pid);
        else rejectDead(new Error("child had no pid"));
      });
    });
    const missingRoot = addon.sampleProcessTree(deadPid);
    expect(missingRoot.ok).toBe(false);
    if (!missingRoot.ok) {
      expect(missingRoot.code).toBe("root_not_found");
      expect(missingRoot.error.length).toBeGreaterThan(0);
    }

    // A monitor that returns an ok zero-process snapshot while the workload root is still active
    // must fail closed and kill the tree, not treat zero as a healthy accounting sample.
    const zeroAddonHome = makeTempHome("argos-v2-zero-monitor-");
    const zeroAddonPath = join(zeroAddonHome, "zero-monitor.cjs");
    writeFileSync(
      zeroAddonPath,
      "module.exports = { lockFcntl: () => 0, unlockFcntl: () => 0, lockFlock: () => 0, unlockFlock: () => 0, sampleProcessTree: () => ({ ok: true, rssBytes: 0, cpuMs: 0, processCount: 0 }) };\n",
      { mode: 0o600 },
    );
    const simpleCompiled = await runIsolatedProbe<CompileValue>("compile", {
      source: limits.LIMITS_WORKFLOW_SOURCES.jsonValue,
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(simpleCompiled.ok).toBe(true);
    if (!simpleCompiled.ok || simpleCompiled.value === undefined) return;
    const simpleRequest = {
      compiled: simpleCompiled.value.compiled,
      sdkRuntime: TEST_SDK_RUNTIME_SOURCE,
      input: { pad: "ok" },
      scripted: {},
    };
    const zeroWhileActive = await runIsolatedProbe<EvalValue>("eval", simpleRequest, {
      nativeAddonPath: zeroAddonPath,
    });
    expect(zeroWhileActive.ok).toBe(false);
    if (!zeroWhileActive.ok) {
      expect(zeroWhileActive.error?.code).toBe("resource_monitor_unavailable");
      expect(zeroWhileActive.error?.message).toMatch(/zero processes/iu);
    }
    expect(zeroWhileActive.process.exitCode !== null || zeroWhileActive.process.signal !== null).toBe(true);
    expect(zeroWhileActive.resources?.memoryLimitTriggered).toBe(false);

    const healthy = await runIsolatedProbe<EvalValue>("eval", simpleRequest);
    expect(healthy.ok).toBe(true);
    console.info(
      `[v2-phase4] native accounting: live=${String(live.ok)} invalid=${String(invalidRoot.ok)} ` +
        `missingRoot=${String(missingRoot.ok)}/${missingRoot.ok ? "" : missingRoot.code ?? ""} ` +
        `zeroActive=${zeroWhileActive.ok ? "ok" : zeroWhileActive.error?.code ?? ""}`,
    );
  }, 45_000);

  it("expires the real 30 s compiler timeout with a deterministic benign synthetic fixture and cleans up its child tree", async () => {
    const marker = `arg${String(process.pid % 10_000).padStart(4, "0")}${Date.now().toString(36).slice(-5)}`;
    cleanupMarkers.push(marker);
    const startedAt = Date.now();
    const probePromise = runIsolatedProbe<CompileValue>(
      "compile",
      { source: limits.makePaddedSource(512), sdkTypes: TEST_SDK_TYPES },
      { syntheticCompiler: { mode: "timeout", marker }, timeoutMs: 45_000 },
    );
    let probeFinished = false;
    void probePromise.then(
      () => {
        probeFinished = true;
      },
      () => {
        probeFinished = true;
      },
    );
    let observedMarkerPids = 0;
    while (!probeFinished && Date.now() - startedAt < 38_000) {
      const currentPids = markerPids(marker);
      if (currentPids.length > observedMarkerPids) observedMarkerPids = currentPids.length;
      await sleep(100);
    }
    const timedOut = await probePromise;
    const elapsedMs = Date.now() - startedAt;
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.error?.code).toBe("compilation_timeout");
    expect(elapsedMs).toBeGreaterThanOrEqual(29_000);
    expect(elapsedMs).toBeLessThan(38_000);
    expect(timedOut.resources?.memoryLimitTriggered).toBe(false);
    expect(timedOut.resources?.peakProcessCount ?? 0).toBeGreaterThanOrEqual(2);
    expect(observedMarkerPids).toBeGreaterThanOrEqual(2);
    await waitForNoMarker(marker);
    expect(markerPids(marker)).toHaveLength(0);

    // Healthy compile control immediately after the timeout cleanup.
    const healthy = await runIsolatedProbe<CompileValue>("compile", {
      source: limits.makePaddedSource(512),
      sdkTypes: TEST_SDK_TYPES,
    });
    expect(healthy.ok).toBe(true);
    console.info(
      `[v2-phase4] real compile timeout expired in ${elapsedMs}ms; ` +
        `observedMarkerProcesses=${String(observedMarkerPids)}; ` +
        `peakProcessCount=${String(timedOut.resources?.peakProcessCount)}; child tree cleaned`,
    );
  }, 75_000);
});

describe("v2 Phase 4 hc installation verification (read-only, no worker launch)", () => {
  it("reports read-only hc metadata evidence, separates unverified worker output, and fails the required positive mode when prerequisites are missing", async () => {
    const missingExample: limits.HcVerification = {
      kind: "missing_prerequisite",
      code: "hc_unavailable",
      message: "synthetic missing prerequisite",
      missingPrerequisiteReported: true,
      launchedWorkers: 0,
    };
    expect(limits.hcEvidenceRequirementSatisfied(missingExample, false)).toBe(true);
    expect(limits.hcEvidenceRequirementSatisfied(missingExample, true)).toBe(false);
    const requirePositive = process.env[limits.HC_REQUIRE_VERIFIED_ENV] === "1";
    // Automatic suites never probe an operator/default hc endpoint: route discovery to an absent
    // private socket under a fresh temp root for the read-only evidence check.
    const privateRoot = makeTempHome("argos-v2-hc-evidence-");
    const previousSocket = process.env["HC_SOCKET"];
    process.env["HC_SOCKET"] = join(privateRoot, "absent.sock");
    let evidence: limits.HcVerification;
    try {
      evidence = await limits.verifyHcReadOnly();
    } finally {
      if (previousSocket === undefined) delete process.env["HC_SOCKET"];
      else process.env["HC_SOCKET"] = previousSocket;
    }
    expect(
      limits.hcEvidenceRequirementSatisfied(evidence, requirePositive),
      requirePositive
        ? `ARGOS_V2_REQUIRE_HC=1 requires verified hc evidence; got ${evidence.kind}`
        : "optional hc evidence must be verified or explicitly missing_prerequisite",
    ).toBe(true);
    if (evidence.kind === "verified") {
      expect(evidence.generation).toBe(1);
      expect(evidence.version.length).toBeGreaterThan(0);
      expect(evidence.coreId.length).toBeGreaterThan(0);
      expect(evidence.serverPid).toBeGreaterThan(0);
      expect(evidence.templateCount).toBeLessThanOrEqual(100);
      expect(evidence.metadataHello).toEqual({
        scope: "metadata-hello-only",
        capBytes: 64,
        boundedLineRejected: true,
        call: "hello",
      });
      expect(evidence.clientDefaultMaxLineBytes).toBeGreaterThan(0);
      expect(evidence.workerOutput).toEqual({ scope: "worker-output", exercised: false, bounded: null });
      expect(evidence.methodCount).toBeGreaterThan(0);
      expect(evidence.launchedWorkers).toBe(0);
      const serialized = JSON.stringify(evidence);
      expect(/terminal\.read/u.test(serialized)).toBe(false);
      console.info(`[v2-phase4] hc verified ${JSON.stringify(evidence)}`);
    } else {
      expect(requirePositive, "the required positive hc evidence mode must fail a missing prerequisite").toBe(false);
      expect(evidence.kind).toBe("missing_prerequisite");
      expect(evidence.code.length).toBeGreaterThan(0);
      expect(evidence.missingPrerequisiteReported).toBe(true);
      expect(evidence.launchedWorkers).toBe(0);
      console.info(`[v2-phase4] hc prerequisite missing ${JSON.stringify(evidence)}`);
    }
  });
});
