/**
 * Phase 19 §9 scenario 1 with the installed candidate distribution: 20 simultaneous cold CLI
 * clients race to start one owner per disposable v2 home, admit one run per distinct request,
 * return one run id for duplicate payloads, reject a changed payload as request_conflict and
 * repeat the cold-start race after a graceful owner stop. Only the installed `argos` executable,
 * fresh private homes and worker-free workflows are used; no real hc core or v1 state is touched.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ReleaseHarness,
  loadInstalledCandidate,
  pidAlive,
  prepareV2Home,
  privateDir,
  psTable,
  releaseEnv,
  sleep,
  WORKER_FREE_WORKFLOW,
  type InstalledCandidate,
} from "./fixtures/release-support.js";

const harness = new ReleaseHarness();

afterEach(async () => {
  await harness.cleanup();
});

function writeWorkflow(project: string): void {
  writeFileSync(join(project, "workflow.ts"), WORKER_FREE_WORKFLOW, { mode: 0o600 });
}

function ownerProcesses(home: string): number[] {
  const pids: number[] = [];
  for (const line of psTable().split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    const args = match[2];
    if (!args.includes("__serve")) continue;
    if (!new RegExp(`--home ${home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:\\s|$)`, "u").test(args)) {
      continue;
    }
    pids.push(Number(match[1]));
  }
  return pids;
}

interface RunListItem {
  readonly runId: string;
  readonly status: string;
}

async function listRuns(
  candidate: InstalledCandidate,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<RunListItem[]> {
  const listed = await harness.runCli(candidate, ["ls", "--json"], { cwd, env });
  expect(listed.code, listed.stderr).toBe(0);
  return (JSON.parse(listed.stdout) as { readonly runs: RunListItem[] }).runs;
}

async function waitAllCompleted(
  candidate: InstalledCandidate,
  env: NodeJS.ProcessEnv,
  cwd: string,
  expectedRunIds: ReadonlySet<string>,
): Promise<RunListItem[]> {
  let runs: RunListItem[] = [];
  const deadline = Date.now() + 60_000;
  for (;;) {
    const result = await harness.runCli(candidate, ["ls", "--json"], { cwd, env });
    expect(result.code, result.stderr).toBe(0);
    runs = (JSON.parse(result.stdout) as { readonly runs: RunListItem[] }).runs;
    if (
      runs.length >= expectedRunIds.size &&
      [...expectedRunIds].every((runId) => runs.some((run) => run.runId === runId && run.status === "completed"))
    ) {
      return runs;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for runs to complete: ${JSON.stringify(runs)}`);
    }
    await sleep(50);
  }
}

async function stopOwner(
  candidate: InstalledCandidate,
  env: NodeJS.ProcessEnv,
  cwd: string,
  home: string,
): Promise<void> {
  const status = await harness.runCli(candidate, ["daemon", "status", "--json"], { cwd, env });
  expect(status.code, status.stderr).toBe(0);
  const current = JSON.parse(status.stdout) as { readonly running: boolean; readonly pid?: number };
  if (!current.running) return;
  expect(current.pid).toBeTypeOf("number");
  const pid = current.pid as number;
  harness.trackPid(pid);
  const stopped = await harness.runCli(candidate, ["daemon", "stop", "--json"], { cwd, env });
  expect(stopped.code, stopped.stderr).toBe(0);
  expect(JSON.parse(stopped.stdout)).toMatchObject({ running: false, stopped: true, pid });
  await harness.waitPidDead(pid);
  await harness.waitFor(() => ownerProcesses(home).length === 0, 10_000, "owner process exit");
  await harness.waitFor(
    () => !existsSync(join(home, "daemon.sock")),
    10_000,
    "daemon socket removal",
  );
  expect(pidAlive(pid)).toBe(false);
}

describe("Phase 19 installed cold-client concurrency", () => {
  it(
    "races 20 simultaneous cold installed clients to one owner across two cold starts, keeps idempotent duplicates and refuses changed payloads",
    async () => {
      const candidate = loadInstalledCandidate();
      const base = harness.makeRoot("argos-v2-p19-race-");
      const home = join(base, "v2home");
      const project = privateDir(join(base, "project"));
      writeWorkflow(project);
      prepareV2Home(home, project);
      const env = releaseEnv({ base, extra: { ARGOS_V2_HOME: home } });
      expect(existsSync(join(home, "argos.sqlite"))).toBe(false);
      expect(existsSync(join(home, "daemon.json"))).toBe(false);

      const runIdByRequest = new Map<string, string>();
      const round1 = Array.from({ length: 20 }, (_, index) => {
        const slot = index % 10;
        return {
          requestId: `p19-race-${String(slot)}`,
          goal: `goal-${String(slot)}`,
        };
      });
      const results = await Promise.all(
        round1.map((plan) =>
          harness.runCli(
            candidate,
            [
              "run",
              "workflow.ts",
              "--input-json",
              JSON.stringify({ goal: plan.goal }),
              "--request-id",
              plan.requestId,
              "--json",
            ],
            { cwd: project, env, timeoutMs: 180_000 },
          ),
        ),
      );
      for (const result of results) {
        expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
        const admitted = JSON.parse(result.stdout) as { readonly runId: string; readonly status: string };
        expect(admitted.runId).toMatch(/^[0-9A-Z]{26}$/u);
        expect(["queued", "running", "waiting", "completed"]).toContain(admitted.status);
      }
      for (let slot = 0; slot < 10; slot += 1) {
        const matches = results
          .map((result, index) => ({ result, index }))
          .filter(({ index }) => index % 10 === slot)
          .map(({ result }) => (JSON.parse(result.stdout) as { readonly runId: string }).runId);
        expect(new Set(matches).size, `slot ${String(slot)} returned multiple run ids`).toBe(1);
        runIdByRequest.set(`p19-race-${String(slot)}`, matches[0] as string);
      }
      expect(new Set(runIdByRequest.values()).size).toBe(10);

      const status = await harness.runCli(candidate, ["daemon", "status", "--json"], { cwd: project, env });
      expect(status.code, status.stderr).toBe(0);
      const owner = JSON.parse(status.stdout) as { readonly running: boolean; readonly pid: number };
      expect(owner.running).toBe(true);
      harness.trackPid(owner.pid);
      const metadata = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as {
        readonly pid: number;
        readonly instanceId: string;
      };
      expect(metadata.pid).toBe(owner.pid);
      const owners = ownerProcesses(home);
      expect(owners).toEqual([owner.pid]);
      expect(ownerProcesses(home)).toHaveLength(1);
      expect(new Set([metadata.instanceId]).size).toBe(1);

      const round1Runs = await waitAllCompleted(
        candidate,
        env,
        project,
        new Set(runIdByRequest.values()),
      );
      expect(round1Runs).toHaveLength(10);
      expect(new Set(round1Runs.map((run) => run.runId))).toEqual(new Set(runIdByRequest.values()));

      // Same request id with a changed payload is a conflict, not a second run.
      const conflict = await harness.runCli(
        candidate,
        [
          "run",
          "workflow.ts",
          "--input-json",
          JSON.stringify({ goal: "changed-payload" }),
          "--request-id",
          "p19-race-0",
          "--json",
        ],
        { cwd: project, env },
      );
      expect(conflict.code, conflict.stderr).toBe(2);
      expect(JSON.parse(conflict.stdout)).toMatchObject({ code: "request_conflict" });
      expect(await listRuns(candidate, env, project)).toHaveLength(10);

      // A new authenticated client retrieves the terminal value after the author process exited.
      const waited = await harness.runCli(
        candidate,
        ["wait", runIdByRequest.get("p19-race-0") as string, "--timeout", "30s", "--json"],
        { cwd: project, env },
      );
      expect(waited.code, waited.stderr).toBe(0);
      expect(JSON.parse(waited.stdout)).toMatchObject({
        runId: runIdByRequest.get("p19-race-0"),
        status: "completed",
        terminal: true,
        result: { goal: "goal-0" },
      });

      await stopOwner(candidate, env, project, home);

      // Repeat the 20-client cold race after the owner has stopped. The same request id from the
      // previous incarnation must still return its original run id after cold restart.
      const round2 = Array.from({ length: 20 }, (_, index) => {
        const slot = index % 5;
        return { requestId: `p19-cold2-${String(slot)}`, goal: `cold2-${String(slot)}` };
      });
      const round2Results = await Promise.all(
        round2.map((plan) =>
          harness.runCli(
            candidate,
            [
              "run",
              "workflow.ts",
              "--input-json",
              JSON.stringify({ goal: plan.goal }),
              "--request-id",
              plan.requestId,
              "--json",
            ],
            { cwd: project, env, timeoutMs: 180_000 },
          ),
        ),
      );
      for (const result of round2Results) {
        expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
      }
      for (let slot = 0; slot < 5; slot += 1) {
        const ids = round2Results
          .map((result, index) => ({ result, index }))
          .filter(({ index }) => index % 5 === slot)
          .map(({ result }) => (JSON.parse(result.stdout) as { readonly runId: string }).runId);
        expect(new Set(ids).size, `round2 slot ${String(slot)} returned multiple run ids`).toBe(1);
        const runId = ids[0] as string;
        expect(runIdByRequest.has(`p19-cold2-${String(slot)}`)).toBe(false);
        runIdByRequest.set(`p19-cold2-${String(slot)}`, runId);
      }
      const status2 = await harness.runCli(candidate, ["daemon", "status", "--json"], { cwd: project, env });
      expect(status2.code, status2.stderr).toBe(0);
      const owner2 = JSON.parse(status2.stdout) as { readonly running: boolean; readonly pid: number };
      expect(owner2.running).toBe(true);
      harness.trackPid(owner2.pid);
      expect(ownerProcesses(home)).toEqual([owner2.pid]);

      // Receipt survives the owner restart; no new run is created.
      const replay = await harness.runCli(
        candidate,
        [
          "run",
          "workflow.ts",
          "--input-json",
          JSON.stringify({ goal: "goal-0" }),
          "--request-id",
          "p19-race-0",
          "--json",
        ],
        { cwd: project, env },
      );
      expect(replay.code, replay.stderr).toBe(0);
      expect((JSON.parse(replay.stdout) as { readonly runId: string }).runId).toBe(
        runIdByRequest.get("p19-race-0"),
      );

      const round2Runs = await waitAllCompleted(
        candidate,
        env,
        project,
        new Set(runIdByRequest.values()),
      );
      expect(round2Runs).toHaveLength(15);
      await stopOwner(candidate, env, project, home);
    },
  );
});
