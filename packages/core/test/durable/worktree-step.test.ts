import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ArgosHost } from "../../src/durable/host.js";
import { createRunWorktree } from "../../src/git/worktree.js";
import { loadPlaybook } from "../../src/playbook/load.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeExecutor } from "../fakes/executor.js";
import { makeTempRepo } from "../support/git.js";
import { driveIo, makeTempHome } from "./support.js";

const yaml = `
inputs:
  candidate: { type: boolean, required: true }
steps:
  - id: check
    branch:
      cases:
        - name: empty
          if: { inputs.candidate: false }
          end: no_issue
        - name: ready
  - id: permit
    needs: [check]
    gate: Continue to worktree?
    choices: [ready]
  - id: isolate
    needs: [permit]
    worktree: { base: main }
  - id: implement
    needs: [isolate]
    prompt: Implement the issue.
`;

function writePlaybook(repo: string, text = yaml): void {
  const dir = join(repo, ".argos", "playbooks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "deferred.yaml"), text);
}

async function scenario() {
  const repo = makeTempRepo();
  const { home, cleanup } = makeTempHome();
  writePlaybook(repo.repo);
  repo.git(["add", ".argos"]);
  repo.git(["commit", "--quiet", "-m", "deferred workflow"]);
  repo.git(["push", "--quiet", "origin", "main"]);
  const clock = new FakeClock();
  const executor = new FakeExecutor({ completeAfterPolls: 1 });
  const open = () => ArgosHost.open({ home, clock, executor });
  return {
    repo, home, clock, executor, open,
    ir: loadPlaybook(repo.repo, "deferred"),
    cleanup: () => { cleanup(); repo.cleanup(); },
  };
}

describe("deferred worktree validation", () => {
  it.each([
    ["eager isolation", `isolation: worktree\n${yaml}`, /deferred worktree.*eager/],
    ["unordered work", yaml.replace("    needs: [isolate]\n", ""), /must be ordered.*isolate/],
    ["conditional creation", yaml.replace("    worktree: { base: main }", "    worktree: {}\n    when: { inputs.candidate: true }"), /worktree step does not take `when`/],
    ["two worktrees", `${yaml}  - id: again\n    needs: [implement]\n    kind: worktree\n`, /only one worktree/],
  ])("rejects %s", (_name, text, error) => {
    const { home, cleanup } = makeTempHome();
    try {
      writePlaybook(home, text);
      expect(() => loadPlaybook(home, "deferred")).toThrow(error);
    } finally {
      cleanup();
    }
  });
});

describe("deferred worktree execution", () => {
  it("ends before touching Git on the no-issue path, even in a dirty checkout", async () => {
    const s = await scenario();
    const host = await s.open();
    try {
      writeFileSync(join(s.repo.repo, "untracked.txt"), "dirty\n");
      const { runId } = await host.startRun({ id: "no-issue", ir: s.ir, cwd: s.repo.repo, inputs: { candidate: false } });
      await driveIo(s.clock, async () => (await host.getRun(runId))?.record.status === "completed");
      const record = (await host.getRun(runId))?.record;
      expect(record?.outcome).toBe("no_issue");
      expect(record?.worktree).toBeUndefined();
      expect(existsSync(join(s.home, "worktrees"))).toBe(false);
      expect(s.executor.launchCalls).toEqual([]);
    } finally {
      await host.close();
      s.cleanup();
    }
  });

  it.each([false, true])("uses one worktree for dependent agents after reopen (already cut: %s)", async (alreadyCut) => {
    const s = await scenario();
    let host = await s.open();
    try {
      const { runId } = await host.startRun({ id: "selected", ir: s.ir, cwd: s.repo.repo, inputs: { candidate: true } });
      await driveIo(s.clock, async () => (await host.getRun(runId))?.record.status === "waiting");
      const path = join(s.home, "worktrees", runId);
      expect(existsSync(path)).toBe(false);
      expect((await host.getRun(runId))?.record.worktree).toBeUndefined();
      expect(s.executor.launchCalls).toEqual([]);
      // Model the checkout surviving a lost creation receipt before resuming the run.
      if (alreadyCut) await createRunWorktree({ repo: s.repo.repo, home: s.home, runId, base: "main" });
      await host.close();
      host = await s.open();
      await host.decideGate(runId, "permit:1", "ready");
      await driveIo(s.clock, async () => (await host.getRun(runId))?.record.status === "completed", { maxRounds: 400 });
      const record = (await host.getRun(runId))?.record;
      expect(record?.worktree).toEqual({ path, branch: `argos/${runId}`, baseSha: s.repo.git(["rev-parse", "HEAD"]) });
      expect(record?.steps["isolate"]?.status).toBe("completed");
      expect(s.executor.agentForStep("implement").cwd).toBe(path);
      expect(s.repo.git(["worktree", "list", "--porcelain"]).match(/branch refs\/heads\/argos\/selected/g)).toHaveLength(1);
    } finally {
      await host.close();
      s.cleanup();
    }
  });

  it("refuses an eager override and fails closed on a dirty source at the creation step", async () => {
    const s = await scenario();
    const host = await s.open();
    try {
      const request = { ir: s.ir, cwd: s.repo.repo, inputs: { candidate: true } };
      await expect(host.startRun({ ...request, isolation: { mode: "worktree" } })).rejects.toMatchObject({ code: "invalid_request" });
      const { runId } = await host.startRun(request);
      await driveIo(s.clock, async () => (await host.getRun(runId))?.record.status === "waiting");
      writeFileSync(join(s.repo.repo, "untracked.txt"), "dirty\n");
      await host.decideGate(runId, "permit:1", "ready");
      await driveIo(s.clock, async () => (await host.getRun(runId))?.record.status === "failed");
      const record = (await host.getRun(runId))?.record;
      expect(record?.errorCode).toBe("worktree_base_dirty");
      expect(record?.worktree).toBeUndefined();
      expect(s.executor.launchCalls).toEqual([]);
    } finally {
      await host.close();
      s.cleanup();
    }
  });
});
