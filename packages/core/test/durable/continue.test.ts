/**
 * Phase 5 — the durable continue protocol (FR13–FR17, FR19, FR21, FR23, FR25–FR27, FR29).
 *
 * A step that declares `continue: { max }` re-enters the **same** agent after the adapter reports
 * an outage (`continueReason: "outage"`), instead of settling the failed attempt. The contract the
 * cases below pin is deliberately executor-neutral:
 *
 * - commit-before-send: the counter (`continues`), the `running`-observation flag, and the send's
 *   timestamp land **before** `executor.continue`, so a crash can lose one send but never prompt a
 *   live agent twice; a **transient throw** instead restores the pre-send checkpoint (the budget is
 *   not spent and the resend reuses the same send index, which the daemon dedupes);
 * - budget: at most `max` sends, and a later send needs a `running` observation after the previous
 *   one (a dead send cannot burn the budget);
 * - one attempt: `requestId`, `agentId`, `attempt`, `label`, `deadlineAt`, and `retries` never move;
 * - audit without text: the receipt carries `{n, at}` and the run task writes one `continue`
 *   history event per entry (`detail = "outage -> <n>"`, `attempt` = the step task's attempt) in
 *   the settle commit; the ledger survives a local retry while the budget restarts;
 * - refusal before work: a substrate without `continue` refuses the policy
 *   (`executor_unavailable`) at every path that creates a task.
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";

import { ArgosHost } from "../../src/durable/host.js";
import type {
  AgentLaunch,
  AgentStatusInput,
  CollectResult,
  StepAgentStatus,
  StepExecutor,
} from "../../src/durable/context.js";
import type { StepCheckpoint } from "../../src/durable/tasks/step.js";
import { playbook, step } from "../../src/engine/test-util.js";
import { isArgosError, type ArgosError } from "../../src/errors.js";
import { CONTINUE_PROMPT } from "../../src/paseo/agent-step.js";
import type { PlaybookIR } from "../../src/playbook/ir.js";
import { loadPlaybook } from "../../src/playbook/index.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeExecutor, type FakeAgentResult } from "../fakes/executor.js";
import { makeTempRepo, type TempRepo } from "../support/git.js";
import { drive, makeTempHome, singleStepPlaybook } from "./support.js";

interface StepState {
  readonly status?: string;
  readonly until?: number;
  readonly checkpoint?: StepCheckpoint;
}

async function stepTask(
  host: ArgosHost,
  stepId: string,
): Promise<{ readonly id: string; readonly state: StepState } | undefined> {
  const inspection = await host.inspect();
  const task = inspection.tasks.find(
    (candidate) =>
      candidate.record.kind === "argos.step" &&
      (candidate.record.input as { stepId?: string }).stepId === stepId,
  );
  if (task === undefined) return undefined;
  return { id: String(task.record.id), state: task.record.state as StepState };
}

async function stepState(host: ArgosHost, stepId: string): Promise<StepState | undefined> {
  return (await stepTask(host, stepId))?.state;
}

async function runStatus(host: ArgosHost, runId: string): Promise<string | undefined> {
  return (await host.getRun(runId))?.record.status;
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  return isArgosError(error) ? error.code : undefined;
}

const OUTAGE: FakeAgentResult = { errorCode: "step_failed", continueReason: "outage" };
/** The adapter's classification only exists on a turn that reported usage (FR18/FR19). */
const OUTAGE_WITH_USAGE: FakeAgentResult = {
  errorCode: "step_failed",
  continueReason: "outage",
  usage: { inputTokens: 1_200, outputTokens: 640 },
};
const SUCCESS: FakeAgentResult = { outcome: "success" };

/** One agent step named `a`, with the continue policy under test. */
function continuePlaybook(options: {
  readonly max?: number;
  readonly pollMs?: number;
  readonly retries?: number;
} = {}): PlaybookIR {
  return playbook({
    id: "continue",
    steps: [
      step({
        id: "a",
        pollMs: options.pollMs ?? 1_000,
        continue: { max: options.max ?? 2 },
        ...(options.retries === undefined ? {} : { retries: options.retries }),
      }),
    ],
  });
}

interface Opened {
  readonly host: ArgosHost;
  readonly executor: FakeExecutor;
  readonly clock: FakeClock;
}

async function open(options: { readonly home?: string; readonly executor?: FakeExecutor } = {}): Promise<Opened> {
  const executor = options.executor ?? new FakeExecutor();
  const clock = new FakeClock();
  const host = await ArgosHost.open({
    ...(options.home === undefined ? { storage: new MemoryStorage() } : { home: options.home }),
    clock,
    executor,
  });
  return { host, executor, clock };
}

const homes: Array<{ cleanup(): void }> = [];
const repos: TempRepo[] = [];

/**
 * A `StepExecutor` whose `collect` parks on a gate. A terminal task keeps no checkpoint, so holding
 * the phase open is the only way to observe the `collect` checkpoint a step commits before settling
 * (used to prove a policy-less step keeps its bytes on an outage).
 */
class BlockedCollectExecutor implements StepExecutor {
  readonly fake = new FakeExecutor();
  readonly #gate: Promise<void>;
  #release: () => void = () => undefined;

  constructor() {
    this.#gate = new Promise<void>((resolve) => {
      this.#release = resolve;
    });
  }

  launch(input: Parameters<StepExecutor["launch"]>[0]): Promise<AgentLaunch> {
    return this.fake.launch(input);
  }

  status(input: AgentStatusInput): Promise<StepAgentStatus> {
    return this.fake.status(input);
  }

  async collect(): Promise<CollectResult> {
    await this.#gate;
    return {};
  }

  release(): void {
    this.#release();
  }
}

function tempHome(): string {
  const home = makeTempHome();
  homes.push(home);
  return home.home;
}

function tempRepo(): TempRepo {
  const repo = makeTempRepo();
  repos.push(repo);
  return repo;
}

afterEach(() => {
  while (homes.length > 0) homes.pop()?.cleanup();
  while (repos.length > 0) repos.pop()?.cleanup();
});

// ------------------------------------------------------------------ 1–3, 5–7: the protocol

describe("continue in the same agent (FR16/FR17/FR21/FR23/FR26)", () => {
  it("sends once, keeps one attempt, and records the running observation", async () => {
    const { host, executor, clock } = await open();
    try {
      const runId = "run-continue-1";
      const requestId = `argos:${runId}:a:1`;
      await host.startRun({
        ir: continuePlaybook(),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });

      await drive(clock, () => executor.agents.size === 1, { stepMs: 1_000 });
      await drive(
        clock,
        async () => (await stepState(host, "a"))?.checkpoint?.phase === "await",
        { stepMs: 10, maxRounds: 20 },
      );
      const agent = executor.agentForStep("a");
      const awaiting = await stepState(host, "a");
      const deadlineAt = awaiting?.checkpoint?.deadlineAt;
      executor.scriptStatus(requestId, [OUTAGE, "running", SUCCESS]);

      // The outage: the step commits `continues: 1` and then sends, keeping every identity.
      await drive(
        clock,
        async () => ((await stepState(host, "a"))?.checkpoint?.continues ?? 0) === 1,
        { stepMs: 1_000 },
      );
      const sending = await stepState(host, "a");
      expect(sending?.status).toBe("sleeping");
      expect(sending?.checkpoint).toMatchObject({
        phase: "await",
        continues: 1,
        continueObservedRunning: false,
        polls: 0,
        requestId,
        agentId: agent.agentId,
        attempt: 1,
      });
      // A continue never extends the wall clock or mints a retry.
      expect(sending?.checkpoint?.deadlineAt).toBe(deadlineAt);
      expect(sending?.checkpoint?.continueAt).toHaveLength(1);
      expect(executor.continueCalls).toHaveLength(1);
      expect(executor.continueCalls[0]).toMatchObject({
        requestId,
        agentId: agent.agentId,
        sendIndex: 1,
        text: CONTINUE_PROMPT,
      });

      // The next `running` poll proves the send landed; the flag flips, the counter does not.
      await drive(
        clock,
        async () => (await stepState(host, "a"))?.checkpoint?.continueObservedRunning === true,
        { stepMs: 1_000 },
      );
      expect((await stepState(host, "a"))?.checkpoint?.continues).toBe(1);

      await drive(clock, async () => (await runStatus(host, runId)) === "completed", {
        stepMs: 1_000,
        maxRounds: 20,
      });
      const record = (await host.getRun(runId))?.record;
      expect(record?.status).toBe("completed");
      expect(record?.steps["a"]?.attempts).toHaveLength(1);
      expect(record?.steps["a"]?.attempts[0]).toMatchObject({
        n: 1,
        requestId,
        agentId: agent.agentId,
        continues: 1,
        outcome: "completed",
      });
      expect(executor.creationsByStep()).toEqual({ a: 1 });

      const continues = ((await host.getHistory(runId))?.events ?? []).filter(
        (event) => event.type === "continue",
      );
      expect(continues).toHaveLength(1);
      expect(continues[0]).toMatchObject({ stepId: "a", detail: "outage -> 1" });
      expect(continues[0]?.at).toBe(sending?.checkpoint?.continueAt?.[0]);
    } finally {
      await host.close();
    }
  });

  it("sends twice after a second running observation and appends two history events", async () => {
    const { host, executor, clock } = await open();
    try {
      const runId = "run-continue-2";
      const requestId = `argos:${runId}:a:1`;
      await host.startRun({
        ir: continuePlaybook({ max: 2 }),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });
      await drive(clock, () => executor.agents.size === 1, { stepMs: 1_000 });
      executor.scriptStatus(requestId, [OUTAGE, "running", OUTAGE, "running", SUCCESS]);

      await drive(clock, async () => (await runStatus(host, runId)) === "completed", {
        stepMs: 1_000,
        maxRounds: 40,
      });

      expect((await host.getRun(runId))?.record.steps["a"]?.attempts).toHaveLength(1);
      expect((await host.getRun(runId))?.record.steps["a"]?.attempts[0]?.continues).toBe(2);
      expect(executor.continueCalls.map((call) => call.sendIndex)).toEqual([1, 2]);
      expect(new Set(executor.continueCalls.map((call) => call.requestId))).toEqual(new Set([requestId]));
      expect(new Set(executor.continueCalls.map((call) => call.agentId)).size).toBe(1);

      const continues = ((await host.getHistory(runId))?.events ?? []).filter(
        (event) => event.type === "continue",
      );
      expect(continues.map((event) => event.detail)).toEqual(["outage -> 1", "outage -> 2"]);
      expect(continues.every((event) => event.stepId === "a")).toBe(true);
      expect(continues.map((event) => event.attempt)).toEqual([1, 1]);
      expect(continues[1]?.at).toBeGreaterThanOrEqual(continues[0]?.at ?? 0);
    } finally {
      await host.close();
    }
  });

  it("keeps every send of the attempt chain across a local retry", async () => {
    const { host, executor, clock } = await open();
    try {
      const runId = "run-continue-retry";
      const first = `argos:${runId}:a:1`;
      const retried = `${first}.1`;
      await host.startRun({
        ir: continuePlaybook({ retries: 1 }),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });
      await drive(clock, () => executor.agents.size === 1, { stepMs: 1_000 });
      // One continue, then a schema-invalid result: the retry starts a fresh attempt with a fresh
      // budget but must keep the ledger of sends that already happened.
      executor.scriptStatus(first, [OUTAGE, "running", { errorCode: "invalid_output" }]);

      await drive(clock, () => executor.agents.size === 2, { stepMs: 1_000, maxRounds: 30 });
      expect(executor.callsForStep("a")).toEqual([first, retried]);
      executor.scriptStatus(retried, [OUTAGE, "running", SUCCESS]);

      await drive(clock, async () => (await runStatus(host, runId)) === "completed", {
        stepMs: 1_000,
        maxRounds: 40,
      });

      const record = (await host.getRun(runId))?.record;
      expect(record?.status).toBe("completed");
      // One dispatch: the local retry is not a second `attempts[]` entry, but both sends count.
      expect(record?.steps["a"]?.attempts).toHaveLength(1);
      expect(record?.steps["a"]?.attempts[0]?.continues).toBe(2);
      // A retry's budget restarts at 1 (a new agent's `messageId` key), while the ledger keeps the
      // step-wide position.
      expect(executor.continueCalls.map((call) => [call.requestId, call.sendIndex])).toEqual([
        [first, 1],
        [retried, 1],
      ]);

      const continues = ((await host.getHistory(runId))?.events ?? []).filter(
        (event) => event.type === "continue",
      );
      expect(continues.map((event) => event.detail)).toEqual(["outage -> 1", "outage -> 2"]);
      // FR26: the event names the step task's attempt — the settlement carries the local attempt
      // that reported the receipts (the second one, after the `invalid_output` retry).
      expect(continues.map((event) => event.attempt)).toEqual([2, 2]);
    } finally {
      await host.close();
    }
  });

  it("parks without spending the budget when the send is unreachable, then resends the same index", async () => {
    const { host, executor, clock } = await open();
    try {
      const runId = "run-continue-3";
      const requestId = `argos:${runId}:a:1`;
      await host.startRun({
        ir: continuePlaybook(),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });
      await drive(clock, () => executor.agents.size === 1, { stepMs: 1_000 });
      executor.failContinue(requestId, "paseo_unreachable", 1);
      // The agent still reports the outage after the lost send, so a resend is what recovers it.
      executor.scriptStatus(requestId, [OUTAGE, OUTAGE, "running", SUCCESS]);

      await drive(clock, () => executor.continueCalls.length === 1, { stepMs: 1_000 });
      // The throw is not a step failure and the send spends nothing: the pre-send checkpoint stands,
      // so the budget and the ledger are exactly what they were before the call.
      await drive(
        clock,
        async () => {
          const current = await stepState(host, "a");
          return executor.continueCalls.length === 1 && current?.checkpoint?.continues === undefined;
        },
        { stepMs: 1, maxRounds: 40 },
      );
      const parked = await stepState(host, "a");
      expect(parked?.status).toBe("sleeping");
      expect(parked?.checkpoint?.continues).toBeUndefined();
      expect(parked?.checkpoint?.continueAt).toBeUndefined();
      expect(parked?.checkpoint?.continueObservedRunning).toBeUndefined();
      expect(await runStatus(host, runId)).toBe("running");
      expect((await host.getRun(runId))?.record.steps["a"]?.status).toBe("running");

      await drive(clock, async () => (await runStatus(host, runId)) === "completed", {
        stepMs: 1_000,
        maxRounds: 40,
      });
      // One logical send, retried with the *same* index and text: the daemon dedupes
      // `<requestId>#1` + text, so the ambiguous "write landed, reply lost" case cannot double-send.
      expect(executor.continueCalls.map((call) => call.sendIndex)).toEqual([1, 1]);
      expect(executor.continueCalls.map((call) => call.text)).toEqual([
        CONTINUE_PROMPT,
        CONTINUE_PROMPT,
      ]);
      const record = (await host.getRun(runId))?.record;
      expect(record?.status).toBe("completed");
      expect(record?.steps["a"]?.attempts).toHaveLength(1);
      expect(record?.steps["a"]?.attempts[0]).toMatchObject({ continues: 1, outcome: "completed" });
      const continues = ((await host.getHistory(runId))?.events ?? []).filter(
        (event) => event.type === "continue",
      );
      expect(continues).toHaveLength(1);
      expect(continues[0]).toMatchObject({ stepId: "a", attempt: 1, detail: "outage -> 1" });
    } finally {
      await host.close();
    }
  });

  it("completes with max: 1 when one transient send failure is followed by a successful resend", async () => {
    // The regression this rule exists for: before the pre-send rollback, the lost send spent the
    // whole budget and the still-outageing agent ended in `step_failed`.
    const { host, executor, clock } = await open();
    try {
      const runId = "run-continue-max-retry";
      const requestId = `argos:${runId}:a:1`;
      await host.startRun({
        ir: continuePlaybook({ max: 1 }),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });
      await drive(clock, () => executor.agents.size === 1, { stepMs: 1_000 });
      executor.failContinue(requestId, "executor_unreachable", 1);
      executor.scriptStatus(requestId, [OUTAGE, OUTAGE, "running", SUCCESS]);

      await drive(clock, async () => (await runStatus(host, runId)) === "completed", {
        stepMs: 1_000,
        maxRounds: 40,
      });
      const record = (await host.getRun(runId))?.record;
      expect(record?.status).toBe("completed");
      expect(record?.steps["a"]?.errorCode).toBeUndefined();
      expect(record?.steps["a"]?.attempts).toHaveLength(1);
      expect(record?.steps["a"]?.attempts[0]?.continues).toBe(1);
      expect(executor.continueCalls.map((call) => call.sendIndex)).toEqual([1, 1]);
      expect(executor.creationsByStep()).toEqual({ a: 1 });
      expect(
        ((await host.getHistory(runId))?.events ?? []).filter((event) => event.type === "continue"),
      ).toHaveLength(1);
    } finally {
      await host.close();
    }
  });

  it("does not resend after a crash between the commit and the send", async () => {
    const home = tempHome();
    const executor = new FakeExecutor();
    const first = await open({ home, executor });
    const runId = "run-continue-crash";
    const requestId = `argos:${runId}:a:1`;
    try {
      await first.host.startRun({
        ir: continuePlaybook(),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });
      await drive(first.clock, () => executor.agents.size === 1, { stepMs: 1_000 });
      executor.blockContinue(requestId);
      executor.scriptStatus(requestId, [OUTAGE, "running", SUCCESS]);

      // The commit landed, the send is in flight: kill the host inside that window.
      await drive(first.clock, () => executor.continueCalls.length === 1, { stepMs: 1_000 });
      const crashed = await stepState(first.host, "a");
      expect(crashed?.checkpoint?.continues).toBe(1);
      expect(crashed?.checkpoint?.continueObservedRunning).toBe(false);
      await first.host.close();
    } catch (error) {
      await first.host.close();
      throw error;
    }

    // Reopen on the same home: the step re-enters `await` and must not send `<requestId>#1` again.
    const second = await open({ home, executor });
    try {
      const resumed = await stepState(second.host, "a");
      expect(resumed?.checkpoint?.continues).toBe(1);
      expect(resumed?.checkpoint?.continueObservedRunning).toBe(false);
      expect(executor.continueCalls).toHaveLength(1);

      await drive(second.clock, async () => (await runStatus(second.host, runId)) === "completed", {
        stepMs: 1_000,
        maxRounds: 40,
      });
      expect(executor.continueCalls).toHaveLength(1);
      expect((await second.host.getRun(runId))?.record.steps["a"]?.attempts).toHaveLength(1);
      expect((await second.host.getRun(runId))?.record.steps["a"]?.attempts[0]?.continues).toBe(1);
    } finally {
      await second.host.close();
    }
  });

  it("makes no second send when a repeated outage follows without a running observation", async () => {
    const { host, executor, clock } = await open();
    try {
      const runId = "run-continue-repeat";
      const requestId = `argos:${runId}:a:1`;
      await host.startRun({
        ir: continuePlaybook({ max: 2 }),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });
      await drive(clock, () => executor.agents.size === 1, { stepMs: 1_000 });
      executor.scriptStatus(requestId, [OUTAGE, OUTAGE]);

      await drive(clock, async () => (await runStatus(host, runId)) === "failed", {
        stepMs: 1_000,
        maxRounds: 20,
      });
      expect(executor.continueCalls).toHaveLength(1);
      const record = (await host.getRun(runId))?.record;
      expect(record?.steps["a"]?.errorCode).toBe("step_failed");
      expect(record?.steps["a"]?.attempts).toHaveLength(1);
      expect(record?.steps["a"]?.attempts[0]?.continues).toBe(1);
    } finally {
      await host.close();
    }
  });

  it("fails step_failed when max: 1 is spent and the agent reports another outage", async () => {
    const { host, executor, clock } = await open();
    try {
      const runId = "run-continue-max";
      const requestId = `argos:${runId}:a:1`;
      await host.startRun({
        ir: continuePlaybook({ max: 1 }),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });
      await drive(clock, () => executor.agents.size === 1, { stepMs: 1_000 });
      executor.scriptStatus(requestId, [OUTAGE, "running", OUTAGE]);

      await drive(clock, async () => (await runStatus(host, runId)) === "failed", {
        stepMs: 1_000,
        maxRounds: 30,
      });
      expect(executor.continueCalls).toHaveLength(1);
      const record = (await host.getRun(runId))?.record;
      expect(record?.status).toBe("failed");
      expect(record?.steps["a"]?.errorCode).toBe("step_failed");
      expect(record?.steps["a"]?.attempts).toHaveLength(1);
      expect(record?.steps["a"]?.attempts[0]?.continues).toBe(1);
      expect(
        ((await host.getHistory(runId))?.events ?? []).filter((event) => event.type === "continue"),
      ).toHaveLength(1);
    } finally {
      await host.close();
    }
  });

  it("behaves exactly as today when the policy is absent", async () => {
    const { host, executor, clock } = await open();
    try {
      const runId = "run-continue-absent";
      const requestId = `argos:${runId}:a:1`;
      await host.startRun({
        ir: singleStepPlaybook({ pollMs: 1_000 }),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });
      await drive(clock, () => executor.agents.size === 1, { stepMs: 1_000 });
      executor.scriptStatus(requestId, [OUTAGE]);

      await drive(clock, async () => (await runStatus(host, runId)) === "failed", {
        stepMs: 1_000,
        maxRounds: 20,
      });
      const record = (await host.getRun(runId))?.record;
      expect(record?.status).toBe("failed");
      expect(record?.steps["a"]?.errorCode).toBe("step_failed");
      expect(record?.steps["a"]?.attempts).toHaveLength(1);
      expect(record?.steps["a"]?.attempts[0]?.continues).toBeUndefined();
      expect(executor.continueCalls).toEqual([]);
      expect(
        ((await host.getHistory(runId))?.events ?? []).filter((event) => event.type === "continue"),
      ).toEqual([]);
    } finally {
      await host.close();
    }
  });

  it("stores no continue field on a policy-less step's terminal checkpoint", async () => {
    // The adapter now classifies an outage with `continueReason`; a step that did not opt in must
    // keep exactly the checkpoint bytes it wrote before the field existed (FR25).
    const executor = new BlockedCollectExecutor();
    const clock = new FakeClock();
    const host = await ArgosHost.open({ storage: new MemoryStorage(), clock, executor });
    try {
      const runId = "run-continue-absent-checkpoint";
      const requestId = `argos:${runId}:a:1`;
      await host.startRun({
        ir: singleStepPlaybook({ pollMs: 1_000 }),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });
      await drive(clock, () => executor.fake.agents.size === 1, { stepMs: 1_000 });
      executor.fake.scriptStatus(requestId, [OUTAGE_WITH_USAGE]);

      // `collect` parks, so the committed done checkpoint is still readable.
      await drive(
        clock,
        async () => (await stepState(host, "a"))?.checkpoint?.phase === "collect",
        { stepMs: 1_000, maxRounds: 20 },
      );
      const checkpoint = (await stepState(host, "a"))?.checkpoint;
      expect(checkpoint?.status).toMatchObject({ state: "done", errorCode: "step_failed" });
      expect(checkpoint?.continues).toBeUndefined();
      expect(checkpoint?.continueAt).toBeUndefined();
      expect(checkpoint?.continueReason).toBeUndefined();
      // The classification was not copied into the stored status either.
      expect(JSON.stringify(checkpoint)).not.toContain("continueReason");

      executor.release();
      await drive(clock, async () => (await runStatus(host, runId)) === "failed", {
        stepMs: 1_000,
        maxRounds: 20,
      });
      const record = (await host.getRun(runId))?.record;
      expect(record?.status).toBe("failed");
      expect(record?.steps["a"]?.errorCode).toBe("step_failed");
      expect(record?.steps["a"]?.attempts[0]?.continues).toBeUndefined();
      expect(
        ((await host.getHistory(runId))?.events ?? []).filter((event) => event.type === "continue"),
      ).toEqual([]);
    } finally {
      executor.release();
      await host.close();
    }
  });

  it("never stores the prompt text in the record, checkpoint, history, or receipt", async () => {
    // The durable send carries the adapter's public constant (the fake records the bytes).
    const { host, executor, clock } = await open();
    try {
      const runId = "run-continue-text";
      const requestId = `argos:${runId}:a:1`;
      await host.startRun({
        ir: continuePlaybook(),
        inputs: {},
        cwd: "/tmp/argos-continue",
        id: runId,
      });
      await drive(clock, () => executor.agents.size === 1, { stepMs: 1_000 });
      executor.scriptStatus(requestId, [OUTAGE, "running", SUCCESS]);

      await drive(
        clock,
        async () => ((await stepState(host, "a"))?.checkpoint?.continues ?? 0) === 1,
        { stepMs: 1_000 },
      );
      const live = await stepTask(host, "a");
      expect(live).toBeDefined();
      // The send really carried the constant (the adapter forwards `text` byte for byte).
      expect(executor.continueCalls[0]?.text).toBe(CONTINUE_PROMPT);
      expect(JSON.stringify(live?.state.checkpoint)).not.toContain(CONTINUE_PROMPT);

      await drive(clock, async () => (await runStatus(host, runId)) === "completed", {
        stepMs: 1_000,
        maxRounds: 20,
      });

      const runDoc = await host.getRun(runId);
      expect(JSON.stringify(runDoc)).not.toContain(CONTINUE_PROMPT);
      expect(JSON.stringify(await host.getHistory(runId))).not.toContain(CONTINUE_PROMPT);
      if (live !== undefined) {
        expect(JSON.stringify(await host.getTaskRecord(live.id))).not.toContain(CONTINUE_PROMPT);
      }
    } finally {
      await host.close();
    }
  });
});

// ------------------------------------------------------------------ 8: FR27, before any task

/** A registered substrate that cannot continue (models an older server / a non-Paseo adapter). */
class NoContinueExecutor implements StepExecutor {
  constructor(readonly fake: FakeExecutor) {}

  launch(input: Parameters<StepExecutor["launch"]>[0]): Promise<AgentLaunch> {
    return this.fake.launch(input);
  }

  status(input: AgentStatusInput): Promise<StepAgentStatus> {
    return this.fake.status(input);
  }

  // Deliberately no `continue`.
}

/** A clean git repository whose `pinned` playbook declares the policy (and worktree isolation). */
function policyRepo(): { repo: TempRepo; ir: PlaybookIR } {
  const repo = tempRepo();
  const yaml = `title: Pinned
executor: hc
isolation: worktree
steps:
  - id: work
    prompt: Do the work.
    continue: { max: 2 }
after:
  - id: cleanup
    trigger: manual
    steps:
      - id: cleanup-step
        prompt: Clean up.
        continue: { max: 1 }
`;
  const dir = join(repo.repo, ".argos", "playbooks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pinned.yaml"), yaml);
  repo.git(["add", ".argos"]);
  repo.git(["commit", "--quiet", "-m", "pinned playbook"]);
  repo.git(["push", "--quiet"]);
  return { repo, ir: loadPlaybook(repo.repo, "pinned") };
}

describe("a substrate that cannot continue is refused before any task (FR27)", () => {
  it("refuses startRun and the schedule dry check with executor_unavailable", async () => {
    const { repo, ir } = policyRepo();
    const home = tempHome();
    const host = await ArgosHost.open({
      home,
      clock: new FakeClock(),
      executor: new FakeExecutor(),
      executors: { hc: new NoContinueExecutor(new FakeExecutor()) },
    });
    try {
      expect(await codeOf(host.startRun({ ir, inputs: {}, cwd: repo.repo }))).toBe(
        "executor_unavailable",
      );
      expect((await host.inspect()).tasks).toEqual([]);
      expect(await host.listRuns()).toEqual([]);
      expect(existsSync(join(home, "worktrees"))).toBe(false);

      expect(
        await codeOf(
          host.addSchedule({
            playbookId: "pinned",
            cwd: repo.repo,
            cron: "* * * * *",
            tz: "UTC",
            executor: "hc",
          }),
        ),
      ).toBe("executor_unavailable");
      expect(await host.listSchedules()).toEqual([]);
      expect(await host.listRuns()).toEqual([]);
      expect(existsSync(join(home, "worktrees"))).toBe(false);
    } finally {
      await host.close();
    }
  });

  it("refuses forkRun, retryStep, and an after-task child on the terminal parent", async () => {
    const { repo, ir } = policyRepo();
    const home = tempHome();
    const runId = "run-policy-parent";

    // First lifetime: a substrate that *can* continue starts and finishes the run.
    const hc = new FakeExecutor();
    const clock = new FakeClock();
    const first = await ArgosHost.open({
      home,
      clock,
      executor: new FakeExecutor(),
      executors: { hc },
    });
    try {
      await first.startRun({ ir, inputs: {}, cwd: repo.repo, id: runId });
      await drive(clock, () => hc.agents.size === 1, { stepMs: 1_000 });
      hc.completeAll();
      await drive(
        clock,
        async () => (await runStatus(first, runId)) === "completed",
        { stepMs: 1_000, maxRounds: 20 },
      );
      expect((await first.getRun(runId))?.record.status).toBe("completed");
    } finally {
      await first.close();
    }
    const worktrees = readdirSync(join(home, "worktrees"));
    expect(worktrees).toEqual([runId]);

    // Second lifetime: the same id is registered but cannot continue.
    const second = await ArgosHost.open({
      home,
      clock: new FakeClock(),
      executor: new FakeExecutor(),
      executors: { hc: new NoContinueExecutor(new FakeExecutor()) },
    });
    try {
      const runsBefore = (await second.listRuns()).length;
      expect(await codeOf(second.startRun({ ir, inputs: {}, cwd: repo.repo, id: "run-new" }))).toBe(
        "executor_unavailable",
      );
      expect(await codeOf(second.forkRun(runId, "work", { id: "run-fork" }))).toBe(
        "executor_unavailable",
      );
      expect(await codeOf(second.retryStep(runId, "work"))).toBe("executor_unavailable");
      expect(await codeOf(second.startAfterTask(runId, "cleanup"))).toBe("executor_unavailable");

      expect((await second.listRuns()).length).toBe(runsBefore);
      expect(readdirSync(join(home, "worktrees"))).toEqual(worktrees);
      // A task that did get created would be visible here (the execution tasks are terminal, but
      // none was created at all: the inspection shows only the live parent run task).
      const kinds = (await second.inspect()).tasks.map((task) => task.record.kind);
      expect(kinds).not.toContain("argos.step");
    } finally {
      await second.close();
    }
  });
});
