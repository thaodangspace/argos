/**
 * Phase 19 §9 scenario 8 with the installed candidate distribution: coexistence beside a
 * disposable fake v1 home, plus refused v2-home aliases. Every v1 artifact is synthetic (token,
 * serve.pid, SQLite database with pending run and schedule, side files, worktree marker), snapshotted
 * with paths/modes/contents before and after. Only the dedicated v2 subtree may change; no v1
 * command, timer or TCP listener starts. No real user home or v1 installation is touched.
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ReleaseHarness,
  V1_SENTINEL_TOKEN,
  createV1Sentinel,
  fileMode,
  loadInstalledCandidate,
  pidAlive,
  prepareV2Home,
  privateDir,
  psTable,
  releaseEnv,
  sleep,
  snapshotTree,
  tcpListenersForPid,
  WORKER_FREE_WORKFLOW,
  type InstalledCandidate,
} from "./fixtures/release-support.js";

const harness = new ReleaseHarness();

afterEach(async () => {
  await harness.cleanup();
});

function writeWorkflow(project: string): void {
  writeFileSync(join(project, "workflow.ts"), WORKER_FREE_WORKFLOW, { mode: 0o600 });
  chmodSync(join(project, "workflow.ts"), 0o600);
}

function processArgsContainingHome(home: string): string[] {
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`--home ${escaped}(?:\\s|$)`, "u");
  const matches: string[] = [];
  for (const line of psTable().split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    if (pattern.test(match[2])) matches.push(line.trim());
  }
  return matches;
}

function ownerPidsForHome(home: string): number[] {
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`--home ${escaped}(?:\\s|$)`, "u");
  const pids: number[] = [];
  for (const line of psTable().split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    if (!match[2].includes("__serve")) continue;
    if (pattern.test(match[2])) pids.push(Number(match[1]));
  }
  return pids;
}

async function stopRunningOwner(
  candidate: InstalledCandidate,
  env: NodeJS.ProcessEnv,
  cwd: string,
  home: string,
): Promise<number> {
  const status = await harness.runCli(candidate, ["daemon", "status", "--json"], { cwd, env });
  expect(status.code, status.stderr).toBe(0);
  const parsed = JSON.parse(status.stdout) as { readonly running: boolean; readonly pid?: number };
  if (!parsed.running) return 0;
  const pid = parsed.pid as number;
  harness.trackPid(pid);
  const stopped = await harness.runCli(candidate, ["daemon", "stop", "--json"], { cwd, env });
  expect(stopped.code, stopped.stderr).toBe(0);
  expect(JSON.parse(stopped.stdout)).toMatchObject({ running: false, stopped: true, pid });
  await harness.waitPidDead(pid);
  await harness.waitFor(() => ownerPidsForHome(home).length === 0, 10_000, "owner exit");
  await harness.waitFor(() => !existsSync(join(home, "daemon.sock")), 10_000, "socket cleanup");
  return pid;
}

describe("Phase 19 installed coexistence and home boundaries", () => {
  it(
    "installs beside a disposable fake v1 home: only the dedicated v2 subtree changes and no v1 command, timer or listener starts",
    async () => {
      const candidate = loadInstalledCandidate();
      const base = harness.makeRoot("argos-v2-p19-coex-");
      const homeRoot = privateDir(join(base, "home"));
      const v1SentinelHome = join(homeRoot, ".argos");
      const sentinel = createV1Sentinel(v1SentinelHome);
      const project = privateDir(join(base, "project"));
      writeWorkflow(project);

      const env = releaseEnv({ base, home: homeRoot });
      const defaultV2Home = join(v1SentinelHome, "v2");
      prepareV2Home(defaultV2Home, project);
      const beforeV1 = snapshotTree(v1SentinelHome, { exclude: (rel) => rel === "v2" });
      const beforeV2 = snapshotTree(defaultV2Home);
      const beforeProject = snapshotTree(project);
      const beforeV1Token = readFileSync(join(v1SentinelHome, "token"), "utf8");
      const beforeDbHash = beforeV1.find((entry) => entry.path === "argos.sqlite")?.sha256;
      expect(beforeV1Token.trim()).toBe(V1_SENTINEL_TOKEN);
      expect(beforeDbHash).toBeDefined();
      expect(beforeV1.some((entry) => entry.path === "pending-run.json")).toBe(true);
      expect(beforeV1.some((entry) => entry.path === "schedule.json")).toBe(true);

      // Legacy v1 commands are retired: each fails as an unknown v2 command without starting a
      // process, creating state or mutating the fake v1 database/token/lock/schedule.
      const legacyCommands: ReadonlyArray<readonly string[]> = [
        ["serve", "--port", "7676"],
        ["schedule", "ls"],
        ["schedule", "add", "sentinel", "--cron", "* * * * *"],
        ["doctor"],
        ["chart"],
        ["hc", "templates", "list"],
        ["rex", "agents", "ls"],
        ["worktree", "gc"],
        ["db", "stats"],
        ["fork", "sentinel-pending-run", "step"],
        ["retry", "sentinel-pending-run", "step"],
        ["rm", "sentinel-pending-run"],
      ];
      for (const args of legacyCommands) {
        const result = await harness.runCli(candidate, args, { cwd: project, env });
        expect(result.code, `${args.join(" ")}: ${result.stderr}`).toBe(2);
        expect(result.stderr).toContain(`unknown v2 command: ${args[0]}`);
        expect(result.stdout).toBe("");
      }
      expect(snapshotTree(v1SentinelHome, { exclude: (rel) => rel === "v2" })).toEqual(beforeV1);
      expect(snapshotTree(defaultV2Home)).toEqual(beforeV2);
      expect(ownerPidsForHome(defaultV2Home)).toEqual([]);
      expect(processArgsContainingHome(v1SentinelHome)).toEqual([]);

      // Installed CLI/SDK work without UI or manual server startup on the default v2 home inside
      // the v1 home's conventional private `v2` child.
      const submitted = await harness.runCli(
        candidate,
        [
          "run",
          "workflow.ts",
          "--input-json",
          '{"goal":"coexists-with-v1"}',
          "--request-id",
          "p19-coex-default",
          "--json",
        ],
        { cwd: project, env },
      );
      expect(submitted.code, submitted.stderr).toBe(0);
      const admitted = JSON.parse(submitted.stdout) as { readonly runId: string };
      const waited = await harness.runCli(
        candidate,
        ["wait", admitted.runId, "--timeout", "30s", "--json"],
        { cwd: project, env },
      );
      expect(waited.code, waited.stderr).toBe(0);
      expect(JSON.parse(waited.stdout)).toMatchObject({
        runId: admitted.runId,
        status: "completed",
        terminal: true,
        result: { goal: "coexists-with-v1" },
      });

      const status = await harness.runCli(candidate, ["daemon", "status", "--json"], { cwd: project, env });
      expect(status.code, status.stderr).toBe(0);
      const running = JSON.parse(status.stdout) as {
        readonly running: boolean;
        readonly pid: number;
        readonly home: string;
      };
      expect(running.running).toBe(true);
      expect(running.home).toBe(defaultV2Home);
      harness.trackPid(running.pid);
      expect(ownerPidsForHome(defaultV2Home)).toEqual([running.pid]);
      expect(ownerPidsForHome(v1SentinelHome)).toEqual([]);
      expect(processArgsContainingHome(v1SentinelHome)).toEqual([]);
      // No TCP listener is opened by the v2 owner (only its private Unix socket in the v2 home).
      expect(tcpListenersForPid(running.pid)).toEqual([]);
      const socket = join(defaultV2Home, "daemon.sock");
      expect(existsSync(socket)).toBe(true);
      expect(lstatSync(socket).isSocket()).toBe(true);

      // Only the dedicated v2 subtree changed; parent v1 dir mode/content, sentinel files and
      // project source remain byte-identical. The v1 schedule (due in the past) did not fire.
      const afterV1 = snapshotTree(v1SentinelHome, { exclude: (rel) => rel === "v2" });
      expect(afterV1).toEqual(beforeV1);
      expect(snapshotTree(project)).toEqual(beforeProject);
      expect(readFileSync(join(v1SentinelHome, "token"), "utf8")).toBe(beforeV1Token);
      expect(readFileSync(sentinel.database)).toBeTruthy();
      expect(fileMode(v1SentinelHome)).toBe("0700");
      expect(fileMode(defaultV2Home)).toBe("0700");
      for (const file of [
        "argos-v2-identity.json",
        "argos.sqlite",
        "daemon.token",
        "daemon.json",
      ]) {
        expect(fileMode(join(defaultV2Home, file)), file).toBe("0600");
      }
      expect(readFileSync(join(defaultV2Home, "daemon.token"), "utf8").trim()).not.toBe(
        V1_SENTINEL_TOKEN,
      );
      const v2Files = snapshotTree(defaultV2Home).map((entry) => entry.path);
      expect(v2Files).toContain("argos.sqlite");
      expect(v2Files).toContain("daemon.sock");
      expect(v2Files).not.toContain("token");
      expect(v2Files).not.toContain("serve.pid");

      await stopRunningOwner(candidate, env, project, defaultV2Home);
      expect(snapshotTree(v1SentinelHome, { exclude: (rel) => rel === "v2" })).toEqual(beforeV1);
    },
  );

  it(
    "runs on a custom v2 home and refuses v1/default aliases, marker homes, symlinks and non-private homes without changing sentinel state",
    async () => {
      const candidate = loadInstalledCandidate();
      const base = harness.makeRoot("argos-v2-p19-alias-");
      const homeRoot = privateDir(join(base, "home"));
      const v1Home = privateDir(join(base, "v1-sentinel"));
      createV1Sentinel(v1Home);
      const project = privateDir(join(base, "project"));
      writeWorkflow(project);
      const customHome = join(base, "custom-v2");
      prepareV2Home(customHome, project);
      const baseEnv = releaseEnv({ base, home: homeRoot });

      const beforeV1 = snapshotTree(v1Home);
      const beforeDefault = snapshotTree(homeRoot);
      const beforeCustom = snapshotTree(customHome);

      const customEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        ARGOS_HOME: v1Home,
        ARGOS_V2_HOME: customHome,
      };
      const submitted = await harness.runCli(
        candidate,
        [
          "run",
          "workflow.ts",
          "--input-json",
          '{"goal":"custom-coexistence"}',
          "--request-id",
          "p19-coex-custom",
          "--json",
        ],
        { cwd: project, env: customEnv },
      );
      expect(submitted.code, submitted.stderr).toBe(0);
      const admitted = JSON.parse(submitted.stdout) as { readonly runId: string };
      const waited = await harness.runCli(
        candidate,
        ["wait", admitted.runId, "--timeout", "30s", "--json"],
        { cwd: project, env: customEnv },
      );
      expect(waited.code, waited.stderr).toBe(0);
      expect(JSON.parse(waited.stdout)).toMatchObject({
        runId: admitted.runId,
        status: "completed",
        result: { goal: "custom-coexistence" },
      });
      const status = await harness.runCli(candidate, ["daemon", "status", "--json"], {
        cwd: project,
        env: customEnv,
      });
      expect(status.code, status.stderr).toBe(0);
      const running = JSON.parse(status.stdout) as { readonly running: boolean; readonly pid: number };
      expect(running.running).toBe(true);
      harness.trackPid(running.pid);
      expect(tcpListenersForPid(running.pid)).toEqual([]);
      expect(snapshotTree(v1Home)).toEqual(beforeV1);
      expect(snapshotTree(homeRoot)).toEqual(beforeDefault);
      expect(existsSync(join(homeRoot, ".argos"))).toBe(false);
      expect(existsSync(join(v1Home, "v2"))).toBe(false);
      expect(fileMode(customHome)).toBe("0700");
      await stopRunningOwner(candidate, customEnv, project, customHome);
      expect(snapshotTree(v1Home)).toEqual(beforeV1);
      const afterCustom = snapshotTree(customHome);

      // Refused aliases must fail before creating storage or spawning a live owner.
      const markerHome = join(base, "marker-home");
      privateDir(markerHome);
      writeFileSync(join(markerHome, "token"), `${V1_SENTINEL_TOKEN}\n`, { mode: 0o600 });
      chmodSync(join(markerHome, "token"), 0o600);
      const beforeMarker = snapshotTree(markerHome);

      const symlinkTarget = privateDir(join(base, "symlink-target"));
      prepareV2Home(symlinkTarget, project);
      const symlinkHome = join(base, "symlink-home");
      symlinkSync(symlinkTarget, symlinkHome, "dir");
      const beforeSymlinkTarget = snapshotTree(symlinkTarget);

      const nonPrivateHome = join(base, "non-private-home");
      prepareV2Home(nonPrivateHome, project);
      chmodSync(nonPrivateHome, 0o755);
      const beforeNonPrivate = snapshotTree(nonPrivateHome);

      const refusedCases: Array<{
        readonly label: string;
        readonly env: NodeJS.ProcessEnv;
        readonly expectedCode: string;
      }> = [
        {
          label: "exact ARGOS_HOME sentinel",
          env: { ...baseEnv, ARGOS_HOME: v1Home, ARGOS_V2_HOME: v1Home },
          expectedCode: "home_invalid",
        },
        {
          label: "non-dedicated descendant of v1 home",
          env: {
            ...baseEnv,
            ARGOS_HOME: v1Home,
            ARGOS_V2_HOME: join(v1Home, "worktrees", "sentinel-pending-run"),
          },
          expectedCode: "home_invalid",
        },
        {
          label: "descendant below conventional v1/v2",
          env: { ...baseEnv, ARGOS_HOME: v1Home, ARGOS_V2_HOME: join(v1Home, "v2", "extra") },
          expectedCode: "home_invalid",
        },
        {
          label: "ancestor of v1 home",
          env: { ...baseEnv, ARGOS_HOME: v1Home, ARGOS_V2_HOME: base },
          expectedCode: "home_invalid",
        },
        {
          label: "default v1 home ($HOME/.argos)",
          env: { ...baseEnv, ARGOS_V2_HOME: join(homeRoot, ".argos") },
          expectedCode: "home_invalid",
        },
        {
          label: "existing home containing a v1 token marker",
          env: { ...baseEnv, ARGOS_HOME: v1Home, ARGOS_V2_HOME: markerHome },
          expectedCode: "home_invalid",
        },
        {
          label: "symlinked v2 home",
          env: { ...baseEnv, ARGOS_HOME: v1Home, ARGOS_V2_HOME: symlinkHome },
          expectedCode: "home_invalid",
        },
        {
          label: "non-private mode 0755 v2 home",
          env: { ...baseEnv, ARGOS_HOME: v1Home, ARGOS_V2_HOME: nonPrivateHome },
          expectedCode: "home_permissions",
        },
      ];
      for (const [index, refused] of refusedCases.entries()) {
        const result = await harness.runCli(
          candidate,
          [
            "run",
            "workflow.ts",
            "--input-json",
            JSON.stringify({ goal: `refused-${String(index)}` }),
            "--request-id",
            `p19-refused-${String(index)}`,
            "--json",
          ],
          { cwd: project, env: refused.env },
        );
        expect(result.code, `${refused.label}: ${result.stdout}${result.stderr}`).toBe(3);
        const error = JSON.parse(result.stdout) as { readonly code: string; readonly message: string };
        expect(error.code, refused.label).toBe(refused.expectedCode);
        expect(error.message.length, refused.label).toBeLessThanOrEqual(400);
        expect(snapshotTree(v1Home), refused.label).toEqual(beforeV1);
        expect(snapshotTree(homeRoot), refused.label).toEqual(beforeDefault);
        expect(snapshotTree(markerHome), refused.label).toEqual(beforeMarker);
        expect(snapshotTree(symlinkTarget), refused.label).toEqual(beforeSymlinkTarget);
        expect(snapshotTree(nonPrivateHome), refused.label).toEqual(beforeNonPrivate);
        expect(existsSync(join(homeRoot, ".argos")), refused.label).toBe(false);
        expect(ownerPidsForHome(base), refused.label).toEqual([]);
        expect(ownerPidsForHome(v1Home), refused.label).toEqual([]);
        for (const pid of ownerPidsForHome(customHome)) {
          expect(pidAlive(pid), refused.label).toBe(false);
        }
        expect(snapshotTree(customHome), refused.label).toEqual(afterCustom);
      }
      expect(readFileSync(join(v1Home, "token"), "utf8").trim()).toBe(V1_SENTINEL_TOKEN);
      await sleep(50);
      expect(ownerPidsForHome(base)).toEqual([]);
    },
  );
});
