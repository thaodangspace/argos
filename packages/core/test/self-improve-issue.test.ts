import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { next, type EngineEvent } from "../src/engine/index.js";
import { makeRecord } from "../src/engine/test-util.js";
import { loadPlaybook } from "../src/playbook/load.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const ir = loadPlaybook(root, "self-improve-issue");
const publication = `base=${"a".repeat(40)} head=${"b".repeat(40)} https://github.com/thaodangspace/argos/pull/42`;

function pilot(candidate = true) {
  let time = 1_000;
  const selection = next(makeRecord(ir), { type: "tick", now: time });
  let result = next(selection.record, {
    type: "stepSettled", stepId: "select_issue", endedAt: ++time, outcome: "success",
    outputs: { stdout: JSON.stringify({
      dryRun: true,
      candidate: candidate ? { number: 41, url: "https://github.com/thaodangspace/argos/issues/41" } : null,
    }) + "\n" },
  });
  if (candidate) {
    expectDispatch(result, "create_worktree", 1);
    result = next(result.record, { type: "stepSettled", stepId: "create_worktree", endedAt: ++time, outcome: "success" });
  }
  function advance(event: EngineEvent) {
    result = next(result.record, event);
    return result;
  }
  return {
    current: () => result,
    settle(stepId: string, outcome = "success") {
      return advance({ type: "stepSettled", stepId, endedAt: ++time, outcome });
    },
    decide(gateId: string, decision: string, comment?: string) {
      ++time;
      return advance({ type: "gateDecided", gateId, decision, decidedAt: time, now: time, ...(comment === undefined ? {} : { comment }) });
    },
  };
}

function expectDispatch(result: ReturnType<typeof next>, stepId: string, attempt: number) {
  expect(result.effects).toContainEqual(expect.objectContaining({ type: "dispatchStep", stepId, attempt }));
}

describe("manual self-improvement worker", () => {
  it("pins the executor, worktree base, exact models, and read-only planner and reviewer", () => {
    expect(ir).toMatchObject({
      executor: "paseo",
      isolation: { mode: "none" },
      steps: [
        { id: "select_issue", kind: "script" },
        { id: "has_candidate", kind: "branch" },
        { id: "create_worktree", kind: "worktree", worktree: { base: "main" } },
        { id: "brief", kind: "gate" },
        { id: "plan", role: { readonly: true }, agent: { provider: "pi", model: "openai-codex/gpt-6.2-sol", thinking: "medium" } },
        { id: "implement", agent: { provider: "pi", model: "opencode-go/deepseek-v4.1-flash", thinking: "high" } },
        { id: "publish_pr", kind: "gate" },
        { id: "review", role: { readonly: true }, agent: { provider: "pi", model: "openai-codex/gpt-6.2-sol", thinking: "medium" } },
      ],
    });
    expect(ir.steps).toHaveLength(8);
  });

  it("ends without dispatching worktree creation when no candidate is reported", () => {
    const { record, effects } = pilot(false).current();
    expect(record).toMatchObject({ status: "completed", outcome: "no_issue" });
    expect(record.steps["create_worktree"]?.attempts).toEqual([]);
    expect(effects).not.toContainEqual(expect.objectContaining({ type: "dispatchStep" }));
  });

  it("waits for the brief and publication, carries the candidate identity to review, then stops without a merge step", () => {
    const run = pilot();
    expect(run.current().record.status).toBe("waiting");
    expectDispatch(run.decide("brief:1", "ready"), "plan", 1);
    expectDispatch(run.settle("plan"), "implement", 1);
    const gate = run.settle("implement");
    expect(gate.record.status).toBe("waiting");
    expect(gate.record.steps["review"]?.status).toBe("pending");
    const published = run.decide("publish_pr:1", "published", publication);
    expectDispatch(published, "review", 1);
    expect(published.record.steps["review"]?.feedback).toContain(publication);
    expect(run.settle("review", "approved").record).toMatchObject({ status: "completed", outcome: "approved" });
  });

  it("loops only the implementation/publish/review steps three times, then opens a human gate", () => {
    const run = pilot();
    run.decide("brief:1", "ready");
    run.settle("plan");
    for (let attempt = 1; attempt <= 4; attempt++) {
      run.settle("implement");
      expectDispatch(run.decide(`publish_pr:${attempt}`, "published", publication), "review", attempt);
      const review = run.settle("review", "changes_requested");
      if (attempt <= 3) expectDispatch(review, "implement", attempt + 1);
    }
    const { record, effects } = run.current();
    expect(record.status).toBe("waiting");
    expect(record.loops["review->implement"]).toBe(3);
    expect(record.steps["plan"]?.attempts).toHaveLength(1);
    expect(effects).toContainEqual(expect.objectContaining({ type: "openGate", stepId: "review", kind: "loop_limit" }));
  });

  it("can stop without approval when the reviewer needs human judgment", () => {
    const run = pilot();
    run.decide("brief:1", "ready");
    run.settle("plan");
    run.settle("implement");
    run.decide("publish_pr:1", "published", publication);
    expect(run.settle("review", "needs_human").record).toMatchObject({ status: "completed", outcome: "needs_human" });
  });
});
