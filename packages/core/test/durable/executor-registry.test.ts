/**
 * Executor registry and record freeze (FR1, FR2, FR5, FR6, FR7, FR17).
 *
 * Two recording fake executors stand in for two substrates: `paseo` (the host's `executor` option,
 * unchanged) and `hc` (an entry of `executors`). The suite proves the four properties the registry
 * exists for:
 *
 * - a run names its executor in `RunRecord`, and a `paseo` record keeps the key absent (byte
 *   identity is the contract);
 * - a step child is dispatched through the executor the record names;
 * - a restarted host keeps using it even when `defaultExecutor` changed, and never silently falls
 *   back to the default when the adapter is gone;
 * - an executor nobody registered refuses the start before any task, index entry, or worktree.
 */

import { describe, expect, it } from "vitest";
import { MemoryStorage } from "@earendil-works/pi-durable";

import type {
  AgentLaunch,
  AgentStatusInput,
  LaunchInput,
  StepAgentStatus,
  StepExecutor,
} from "../../src/durable/context.js";
import { ArgosHost } from "../../src/durable/host.js";
import { createRunRecord, hydrateRunRecord } from "../../src/engine/index.js";
import { playbook, step } from "../../src/engine/test-util.js";
import { isArgosError } from "../../src/errors.js";
import {
  DEFAULT_EXECUTOR_CAPABILITIES,
  DEFAULT_EXECUTOR_ID,
  EXECUTOR_IDS,
  ExecutorInfoSchema,
  PREFERRED_EXECUTOR_ID,
  executorIdFor,
  normalizeExecutorId,
} from "../../src/executor/model.js";
import type { TargetCatalog } from "../../src/paseo/model-catalog.js";
import type { PlaybookIR } from "../../src/playbook/ir.js";
import { toRunSummary } from "../../src/rpc/summary.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeExecutor } from "../fakes/executor.js";
import {
  afterPlaybook,
  drive,
  makeTempHome,
  singleStepPlaybook,
} from "./support.js";

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
}

/** Run a synchronous call and return what it threw (`undefined` when it did not). */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
    return undefined;
  } catch (cause) {
    return cause;
  }
}

/**
 * A `StepExecutor` that delegates to a {@link FakeExecutor} and counts what the step task asked
 * for. The counters are how the tests prove *which* substrate a child task called, including after
 * a host reopen (`status()` is the only call a resumed `await` makes).
 */
class RecordingExecutor implements StepExecutor {
  readonly calls = { launches: 0, polls: 0 };

  constructor(readonly fake: FakeExecutor) {}

  async launch(input: LaunchInput): Promise<AgentLaunch> {
    this.calls.launches += 1;
    return this.fake.launch(input);
  }

  async status(input: AgentStatusInput): Promise<StepAgentStatus> {
    this.calls.polls += 1;
    return this.fake.status(input);
  }
}

/** `a → b`: the chain a reopened host finishes, one step per dispatch. */
function chainPlaybook() {
  return playbook({
    id: "chain",
    steps: [step({ id: "a" }), step({ id: "b", needs: ["a"] })],
  });
}

/**
 * A playbook that pins its own substrate (FR4/FR2). The IR is what the loader produces for
 * `executor: hc`, so the host resolves the substrate from the definition rather than from a flag.
 */
function pinnedPlaybook(): PlaybookIR {
  return { ...singleStepPlaybook(), executor: "hc" };
}

describe("executor ids (FR1)", () => {
  it("normalizes aliases, trims, and ignores case", () => {
    expect(normalizeExecutorId("paseo")).toBe("paseo");
    expect(normalizeExecutorId("hc")).toBe("hc");
    expect(normalizeExecutorId("herdr")).toBe("hc");
    expect(normalizeExecutorId("herdr-core")).toBe("hc");
    expect(normalizeExecutorId("  Herdr-Core ")).toBe("hc");
    // The three spellings an operator reaches for all mean one substrate (FR1).
    expect(normalizeExecutorId("rex")).toBe("rex");
    expect(normalizeExecutorId("rex-server")).toBe("rex");
    expect(normalizeExecutorId("superlogical")).toBe("rex");
    expect(normalizeExecutorId(" REX-Server ")).toBe("rex");
    expect(executorIdFor("nope")).toBeUndefined();
  });

  it("refuses an unknown id as invalid_request for the caller-facing gate", () => {
    const error = thrownBy(() => normalizeExecutorId("nope"));
    expect(isArgosError(error) && error.code).toBe("invalid_request");
  });

  it("lists hc first, rex second, paseo last, and keeps the two meanings of \"default\" apart", () => {
    // Registry order: the preferred substrate is what an operator reads first (`/info`, doctor,
    // the startup line). `paseo` stays last because it is the entry every registry carries.
    expect([...EXECUTOR_IDS]).toEqual(["hc", "rex", "paseo"]);
    // Adding `rex` moved neither meaning of "default": a record may still only omit `paseo`.
    expect(PREFERRED_EXECUTOR_ID).toBe("hc");
    expect(DEFAULT_EXECUTOR_ID).toBe("paseo");
  });
});

describe("RunRecord.executor (FR5)", () => {
  it("omits the key for paseo and round-trips byte-for-byte", () => {
    const ir = singleStepPlaybook();
    const base = { id: "run-paseo", ir, inputs: {}, cwd: "/tmp/argos-executor", now: 10 };

    const implicit = createRunRecord(base);
    expect(Object.hasOwn(implicit, "executor")).toBe(false);
    expect(implicit.executor).toBeUndefined();

    const explicit = createRunRecord({ ...base, id: "run-paseo-explicit", executor: "paseo" });
    expect(Object.hasOwn(explicit, "executor")).toBe(false);

    // A record written before the registry existed hydrates unchanged, and "absent" means paseo.
    const json = JSON.stringify(implicit);
    expect(json).not.toContain('"executor"');
    const hydrated = hydrateRunRecord(json);
    expect(hydrated.executor).toBeUndefined();
    expect(hydrated.executor ?? "paseo").toBe("paseo");
    expect(JSON.stringify(hydrated)).toBe(json);
  });

  it("stores a non-default executor and round-trips it byte-for-byte", () => {
    const record = createRunRecord({
      id: "run-hc",
      ir: singleStepPlaybook(),
      inputs: {},
      cwd: "/tmp/argos-executor",
      now: 10,
      executor: "hc",
    });
    expect(record.executor).toBe("hc");

    const json = JSON.stringify(record);
    expect(JSON.parse(json)["executor"]).toBe("hc");
    expect(JSON.stringify(hydrateRunRecord(json))).toBe(json);
  });
});

describe("executor registry (FR2, FR6, FR7)", () => {
  it("dispatches to the registered executor and resumes on it after a reopen", async () => {
    const { home, cleanup } = makeTempHome();
    const clock = new FakeClock();
    const paseo = new RecordingExecutor(new FakeExecutor());
    const hc = new RecordingExecutor(new FakeExecutor());
    const runId = "run-executor-resume";

    const first = await ArgosHost.open({
      home,
      clock,
      executor: paseo,
      executors: { hc },
    });
    let pollsBeforeClose = 0;
    try {
      // `herdr-core` is an alias for `hc`: the record stores the canonical id (FR1).
      await first.startRun({
        ir: chainPlaybook(),
        inputs: {},
        cwd: "/tmp/argos-executor-resume",
        id: runId,
        executor: "herdr-core",
      });
      await drive(clock, () => hc.fake.agentsForStep("a").length === 1);

      const record = (await first.getRun(runId))?.record;
      expect(record?.executor).toBe("hc");
      expect(paseo.calls.launches).toBe(0);
      expect(paseo.fake.agents.size).toBe(0);
      pollsBeforeClose = hc.calls.polls;
      expect(pollsBeforeClose).toBeGreaterThan(0);

      // Step a is parked mid-`await`; step b has not been dispatched yet.
      expect(hc.fake.agentsForStep("b")).toHaveLength(0);
    } finally {
      await first.close();
    }

    // The operator restarts `argos serve` with the default back on paseo.
    const clock2 = new FakeClock(clock.now());
    const second = await ArgosHost.open({
      home,
      clock: clock2,
      executor: paseo,
      executors: { hc },
      defaultExecutor: "paseo",
    });
    try {
      // The resumed `await` still polls hc, and step b is dispatched through hc after the reopen.
      await drive(
        clock2,
        async () => {
          hc.fake.completeAll();
          const doc = await second.getRun(runId);
          return doc?.record.status === "completed" || doc?.record.status === "failed";
        },
        { stepMs: 3_000, maxRounds: 30 },
      );

      const finished = (await second.getRun(runId))?.record;
      expect(finished?.status).toBe("completed");
      expect(finished?.executor).toBe("hc");
      expect(hc.calls.polls).toBeGreaterThan(pollsBeforeClose);
      expect(paseo.calls.polls).toBe(0);
      // Exactly one launch per step, all on hc: the restarted child adopted nothing on paseo.
      expect(hc.calls.launches).toBe(2);
      expect(paseo.calls.launches).toBe(0);
      expect(hc.fake.creationsByStep()).toEqual({ a: 1, b: 1 });
      expect(paseo.fake.agents.size).toBe(0);
    } finally {
      await second.close();
      cleanup();
    }
  });

  it("takes the playbook's executor above the server default (FR2, FR4)", async () => {
    const clock = new FakeClock();
    const paseo = new RecordingExecutor(new FakeExecutor());
    const hc = new RecordingExecutor(new FakeExecutor());
    const host = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock,
      executor: paseo,
      executors: { hc },
      defaultExecutor: "paseo",
    });
    try {
      const runId = "run-playbook-executor";
      await host.startRun({
        ir: pinnedPlaybook(),
        inputs: {},
        cwd: "/tmp/argos-playbook-executor",
        id: runId,
      });
      await drive(clock, () => hc.fake.agentsForStep("a").length === 1);

      // The definition named `hc`, so the record says `hc` and the child went to the hc fake.
      expect((await host.getRun(runId))?.record.executor).toBe("hc");
      expect(hc.calls.launches).toBe(1);
      expect(paseo.calls.launches).toBe(0);
      expect(paseo.fake.agents.size).toBe(0);

      hc.fake.completeAll();
      await drive(
        clock,
        async () => (await host.getRun(runId))?.record.status === "completed",
        { stepMs: 3_000, maxRounds: 20 },
      );
      expect((await host.getRun(runId))?.record.status).toBe("completed");
      expect(hc.fake.creationsByStep()).toEqual({ a: 1 });
    } finally {
      await host.close();
    }
  });

  it("lets a request override the playbook's executor, and refuses one nobody registered", async () => {
    const clock = new FakeClock();
    const paseo = new RecordingExecutor(new FakeExecutor());
    const hc = new RecordingExecutor(new FakeExecutor());
    const host = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock,
      executor: paseo,
      executors: { hc },
      defaultExecutor: "hc",
    });
    try {
      // The flag wins silently — the point of an override (spec "Edge Cases").
      const runId = "run-override-playbook";
      await host.startRun({
        ir: pinnedPlaybook(),
        inputs: {},
        cwd: "/tmp/argos-override-playbook",
        id: runId,
        executor: "paseo",
      });
      await drive(clock, () => paseo.fake.agentsForStep("a").length === 1);
      expect((await host.getRun(runId))?.record.executor).toBeUndefined();
      expect(hc.calls.launches).toBe(0);
    } finally {
      await host.close();
    }

    // A host that never registered hc refuses the playbook's own substrate before anything exists.
    const bare = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock: new FakeClock(clock.now()),
      executor: paseo,
    });
    try {
      const error = await errorOf(
        bare.startRun({
          ir: pinnedPlaybook(),
          inputs: {},
          cwd: "/tmp/argos-playbook-executor-missing",
          id: "run-playbook-executor-missing",
        }),
      );
      expect(isArgosError(error) && error.code).toBe("executor_unavailable");
      expect(await bare.listRuns()).toEqual([]);
      expect((await bare.inspect()).tasks).toEqual([]);
    } finally {
      await bare.close();
    }
  });

  it("fails the run with executor_unavailable, not a fallback, when the adapter is gone", async () => {
    const { home, cleanup } = makeTempHome();
    const clock = new FakeClock();
    const paseo = new RecordingExecutor(new FakeExecutor());
    const hc = new RecordingExecutor(new FakeExecutor());
    const runId = "run-executor-missing";

    const first = await ArgosHost.open({
      home,
      clock,
      executor: paseo,
      executors: { hc },
    });
    let taskId = "";
    try {
      const started = await first.startRun({
        ir: chainPlaybook(),
        inputs: {},
        cwd: "/tmp/argos-executor-missing",
        id: runId,
        executor: "hc",
      });
      taskId = started.taskId;
      await drive(clock, () => hc.fake.agentsForStep("a").length === 1);
    } finally {
      await first.close();
    }

    // The restarted host does not register hc: the frozen id must not be replaced by the default.
    const clock2 = new FakeClock(clock.now());
    const second = await ArgosHost.open({
      home,
      clock: clock2,
      executor: paseo,
      defaultExecutor: "paseo",
    });
    try {
      await drive(
        clock2,
        async () => (await second.getRun(runId))?.record.status === "failed",
        { stepMs: 3_000, maxRounds: 30 },
      );

      const record = (await second.getRun(runId))?.record;
      expect(record?.status).toBe("failed");
      expect(record?.errorCode).toBe("executor_unavailable");
      expect(record?.steps["a"]?.errorCode).toBe("executor_unavailable");
      expect(record?.executor).toBe("hc");
      // The step failed; nothing fell back to the default executor.
      expect(paseo.calls.launches).toBe(0);
      expect(paseo.calls.polls).toBe(0);
      // A step failure is a completed task with an errorCode, never a task crash.
      expect(taskId).not.toBe("");
      const task = await second.getTaskRecord<unknown>(taskId);
      expect((task?.state as { status?: string } | undefined)?.status).toBe("terminal");
    } finally {
      await second.close();
      cleanup();
    }
  });

  it("copies the parent's executor into an after-task child run", async () => {
    const clock = new FakeClock();
    const paseo = new RecordingExecutor(new FakeExecutor());
    const hc = new RecordingExecutor(new FakeExecutor());
    const host = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock,
      executor: paseo,
      executors: { hc },
    });
    try {
      const { runId } = await host.startRun({
        ir: afterPlaybook(),
        inputs: {},
        cwd: "/tmp/argos-executor-after",
        id: "run-executor-after",
        executor: "hc",
      });
      await drive(clock, () => hc.fake.agentsForStep("main").length === 1);
      expect((await host.getRun(runId))?.record.executor).toBe("hc");

      hc.fake.complete(`argos:${runId}:main:1`);
      await drive(clock, () => hc.fake.agentsForStep("report-step").length === 1);

      const reportAgent = hc.fake.agentForStep("report-step");
      const child = await host.getRun(reportAgent.runId);
      expect(child?.record.playbookId).toBe("with-after/report");
      expect(child?.record.executor).toBe("hc");
      expect(paseo.calls.launches).toBe(0);
      expect(hc.calls.launches).toBe(2);

      // Settle the child so the parent's after bookkeeping reaches a terminal state.
      hc.fake.complete(reportAgent.requestId);
      await drive(
        clock,
        async () => (await host.getRun(runId))?.record.after["report"]?.status === "completed",
        { stepMs: 3_000, maxRounds: 20 },
      );
      const settled = await host.getRun(reportAgent.runId);
      expect(settled?.record.status).toBe("completed");
      expect(settled?.record.executor).toBe("hc");
    } finally {
      await host.close();
    }
  });

  it("refuses an unregistered executor before any task or index entry exists (FR6)", async () => {
    const clock = new FakeClock();
    const paseo = new RecordingExecutor(new FakeExecutor());
    const host = await ArgosHost.open({ storage: new MemoryStorage(), clock, executor: paseo });
    try {
      const ir = singleStepPlaybook();
      const args = { ir, inputs: {}, cwd: "/tmp/argos-executor-unknown" };

      // An id nobody knows, and a known id whose adapter this host never registered: both are
      // `executor_unavailable` at the host boundary (the 400/422 split is the RPC surface's job).
      // `rex` is a known id too (FR1), so it must read exactly like an unregistered `hc` (FR3).
      for (const executor of ["nope", "hc", "rex"]) {
        const error = await errorOf(
          host.startRun({ ...args, id: `run-${executor}`, executor }),
        );
        expect(isArgosError(error) && error.code, executor).toBe("executor_unavailable");
        if (isArgosError(error)) {
          // The refusal names the id it was asked for and the set this host actually carries.
          expect(error.message, executor).toContain(`executor ${JSON.stringify(executor)}`);
          expect(error.message, executor).toContain("registered executors: paseo");
        }
        // The dry check (`argos schedule add|edit`) inherits the same refusal.
        const dry = await errorOf(host.checkRunStart({ ...args, executor }));
        expect(isArgosError(dry) && dry.code, executor).toBe("executor_unavailable");
      }

      expect(await host.listRuns()).toEqual([]);
      expect((await host.inspect()).tasks).toEqual([]);
      // No run task, hence no worktree either: the refusal precedes the worktree step.
      expect(paseo.calls.launches).toBe(0);
    } finally {
      await host.close();
    }
  });

  it("keeps the record's executor on a retry and launches on it (FR15)", async () => {
    const clock = new FakeClock();
    const paseo = new RecordingExecutor(new FakeExecutor());
    const hc = new RecordingExecutor(new FakeExecutor());
    const host = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock,
      executor: paseo,
      executors: { hc },
    });
    try {
      const runId = "run-retry-hc";
      await host.startRun({
        ir: chainPlaybook(),
        inputs: {},
        cwd: "/tmp/argos-retry-hc",
        id: runId,
        executor: "hc",
      });
      await drive(clock, () => hc.fake.agentsForStep("a").length === 1);
      await drive(
        clock,
        async () => {
          hc.fake.completeAll();
          return (await host.getRun(runId))?.record.status === "completed";
        },
        { stepMs: 3_000, maxRounds: 30 },
      );
      expect((await host.getRun(runId))?.record.executor).toBe("hc");
      expect(hc.calls.launches).toBe(2);

      // FR15: a retry is the same run on the same frozen record — same `runId`, same substrate.
      const retried = await host.retryStep(runId, "b");
      expect(retried.runId).toBe(runId);
      expect((await host.getRun(runId))?.record.executor).toBe("hc");

      await drive(clock, () => hc.fake.agentsForStep("b").length === 2);
      await drive(
        clock,
        async () => {
          hc.fake.completeAll();
          return (await host.getRun(runId))?.record.status === "completed";
        },
        { stepMs: 3_000, maxRounds: 30 },
      );

      // The re-run step launched on hc; the default substrate was never asked.
      expect(hc.fake.agentsForStep("b")).toHaveLength(2);
      expect(paseo.calls.launches).toBe(0);
      expect(paseo.fake.agents.size).toBe(0);
      expect((await host.getRun(runId))?.record.executor).toBe("hc");
    } finally {
      await host.close();
    }
  });
});

/**
 * FR1–FR3/FR12: `rex` as a third registered executor. Nothing in the host is rex-specific — the
 * point is that the generic machinery carries it: the id is accepted, the record freezes it, the
 * read model publishes it, and its descriptor is the documented `rex` capability row with the agent
 * roster as `templates`.
 */
describe("rex as a registered executor (FR1–FR3, FR12)", () => {
  const REX_VERSION = "0.1.0-preview.25";

  it("freezes rex in the record and publishes it in the summary and /info", async () => {
    const clock = new FakeClock();
    const paseo = new RecordingExecutor(new FakeExecutor());
    const rex = new RecordingExecutor(new FakeExecutor());
    const host = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock,
      executor: paseo,
      executors: { rex },
      executorInfo: { rex: { reachable: true, version: REX_VERSION, templates: ["rex/claude"] } },
    });
    try {
      const runId = "run-rex-registered";
      await host.startRun({
        ir: singleStepPlaybook(),
        inputs: {},
        cwd: "/tmp/argos-rex-registered",
        id: runId,
        // The alias spelling a caller may send; the record stores the canonical id (FR1).
        executor: "rex-server",
      });
      await drive(clock, () => rex.fake.agentsForStep("a").length === 1);

      const run = await host.getRun(runId);
      if (run === undefined) throw new Error("expected the run document");
      expect(run.record.executor).toBe("rex");
      expect(paseo.calls.launches).toBe(0);
      expect(paseo.fake.agents.size).toBe(0);

      // FR3: the public read model carries the id, so `argos ls --json` and the UI show it.
      expect(toRunSummary(run).executor).toBe("rex");

      // FR12: the descriptor `GET /info` publishes — version, roster, documented capabilities.
      const published = host.executors.find((entry) => entry.id === "rex");
      expect(published).toMatchObject({
        id: "rex",
        default: false,
        reachable: true,
        version: REX_VERSION,
        templates: ["rex/claude"],
      });
      expect(published?.capabilities).toEqual(DEFAULT_EXECUTOR_CAPABILITIES.rex);
      // Like `hc`: no `outputSchema` channel, so declared outputs use the fenced fallback.
      expect(published?.capabilities.structuredOutput).toBe(false);
      expect(() => ExecutorInfoSchema.parse(published)).not.toThrow();
      // Registry order, and `rex` is never the default (the server's default is not rex).
      expect(host.executors.map((entry) => entry.id)).toEqual(["rex", "paseo"]);
      expect(host.executors.find((entry) => entry.default)?.id).toBe("paseo");
    } finally {
      await host.close();
    }
  });

  it("honours the request and playbook the same way it does for hc", async () => {
    const clock = new FakeClock();
    const rex = new RecordingExecutor(new FakeExecutor());
    const host = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock,
      executor: new RecordingExecutor(new FakeExecutor()),
      executors: { rex },
      defaultExecutor: "rex",
    });
    try {
      // A server whose default is rex starts a plain run on it and freezes the id.
      const runId = "run-rex-default";
      await host.startRun({
        ir: singleStepPlaybook(),
        inputs: {},
        cwd: "/tmp/argos-rex-default",
        id: runId,
      });
      await drive(clock, () => rex.fake.agentsForStep("a").length === 1);
      expect((await host.getRun(runId))?.record.executor).toBe("rex");
      expect(host.executors.find((entry) => entry.default)?.id).toBe("rex");
    } finally {
      await host.close();
    }
  });
});

/**
 * FR16: `ExecutorInfo.templates` is the live roster of an executor whose catalog *is* a roster.
 * Additive on the wire (an older server omits it, and `paseo` never carries it), sorted and capped
 * where it is published — never rejected.
 */
describe("GET /info templates (FR16)", () => {
  const PASEO_CAPABILITIES = {
    structuredOutput: true,
    quota: true,
    interactiveBlocked: false,
    scheduleSafe: true,
  };
  const HC_CAPABILITIES = {
    structuredOutput: false,
    quota: false,
    interactiveBlocked: true,
    scheduleSafe: true,
  };

  it("keeps the roster optional on the schema, and accepts a producer that fills it", () => {
    const without = ExecutorInfoSchema.parse({
      id: "paseo",
      default: true,
      reachable: true,
      capabilities: PASEO_CAPABILITIES,
    });
    expect(Object.hasOwn(without, "templates")).toBe(false);

    const withRoster = ExecutorInfoSchema.parse({
      id: "hc",
      default: false,
      reachable: true,
      capabilities: HC_CAPABILITIES,
      templates: ["hc/smoke"],
    });
    expect(withRoster.templates).toEqual(["hc/smoke"]);
  });

  it("publishes a descriptor's roster sorted and capped at 100, and never for paseo", async () => {
    // 101 entries, newest first, so both the sort and the truncation are observable.
    const templates = Array.from(
      { length: 101 },
      (_unused, index) => `hc/t${String(100 - index).padStart(3, "0")}`,
    );
    const clock = new FakeClock();
    const host = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock,
      executor: new RecordingExecutor(new FakeExecutor()),
      executors: { hc: new RecordingExecutor(new FakeExecutor()) },
      executorInfo: { hc: { reachable: true, templates } },
    });
    try {
      const [hcInfo, paseoInfo] = host.executors;
      expect(hcInfo?.id).toBe("hc");
      expect(hcInfo?.templates).toHaveLength(100);
      expect(hcInfo?.templates).toEqual([...templates].sort().slice(0, 100));
      // The published descriptor is what the RPC contract accepts.
      expect(() => ExecutorInfoSchema.parse(hcInfo)).not.toThrow();
      // Registry order (`hc` first), and a roster never leaks onto paseo's provider/model matrix.
      expect(paseoInfo?.id).toBe("paseo");
      expect(paseoInfo).not.toHaveProperty("templates");
    } finally {
      await host.close();
    }
  });
});

/**
 * FR20: `ExecutorInfo.revisions` is the negotiated protocol revision pair. Additive like the roster:
 * an executor with no revisioned protocol — and an older server — omits it, and a consumer reads
 * absent as "cannot tell".
 */
describe("GET /info revisions (FR20)", () => {
  it("keeps the revisions optional on the schema", () => {
    const without = ExecutorInfoSchema.parse({
      id: "paseo",
      default: true,
      reachable: true,
      capabilities: DEFAULT_EXECUTOR_CAPABILITIES.paseo,
    });
    expect(Object.hasOwn(without, "revisions")).toBe(false);

    const negotiated = ExecutorInfoSchema.parse({
      id: "rex",
      default: false,
      reachable: true,
      capabilities: DEFAULT_EXECUTOR_CAPABILITIES.rex,
      revisions: { api: 24, server: 25 },
    });
    expect(negotiated.revisions).toEqual({ api: 24, server: 25 });
  });

  it("publishes a descriptor's revisions and omits the key for an executor that reports none", async () => {
    const clock = new FakeClock();
    const host = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock,
      executor: new RecordingExecutor(new FakeExecutor()),
      executors: { rex: new RecordingExecutor(new FakeExecutor()) },
      // `api` is what calls are made with; `server` is the server's own newest.
      executorInfo: { rex: { reachable: true, revisions: { api: 24, server: 25 } } },
    });
    try {
      const [rexInfo, paseoInfo] = host.executors;
      expect(rexInfo?.revisions).toEqual({ api: 24, server: 25 });
      expect(() => ExecutorInfoSchema.parse(rexInfo)).not.toThrow();
      expect(paseoInfo?.id).toBe("paseo");
      expect(paseoInfo).not.toHaveProperty("revisions");
    } finally {
      await host.close();
    }
  });
});

/**
 * FR18/D14: a `model_unavailable` names the install command when — and only when — every missing
 * target is a machine-level `hc/<template>`. A Paseo target's message stays byte-identical, since
 * its catalog comes from the daemon.
 */
describe("model_unavailable hint (FR18)", () => {
  function catalogOf(missing: readonly string[]): TargetCatalog {
    return { missingTargets: () => missing };
  }

  it("appends the install command when every missing target is an hc template", async () => {
    const clock = new FakeClock();
    const host = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock,
      executor: new RecordingExecutor(new FakeExecutor()),
      executors: { hc: new RecordingExecutor(new FakeExecutor()) },
      catalogs: { hc: catalogOf(["hc/smoke"]) },
    });
    try {
      const error = await errorOf(
        host.startRun({
          ir: pinnedPlaybook(),
          inputs: {},
          cwd: "/tmp/argos-hc-hint",
          id: "run-hc-hint",
        }),
      );
      expect(isArgosError(error) && error.code).toBe("model_unavailable");
      expect((error as Error).message).toBe(
        "playbook single: unknown provider/model target(s): hc/smoke; check providers.snapshot(); install it with `argos hc templates install`",
      );
      // The refusal still precedes every task and index entry.
      expect(await host.listRuns()).toEqual([]);
    } finally {
      await host.close();
    }
  });

  it("leaves a Paseo message byte-identical and stays silent on a mixed set", async () => {
    const paseo = new RecordingExecutor(new FakeExecutor());
    const paseoHost = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock: new FakeClock(),
      executor: paseo,
      modelCatalog: catalogOf(["claude/ghost"]),
    });
    try {
      const error = await errorOf(
        paseoHost.startRun({
          ir: singleStepPlaybook(),
          inputs: {},
          cwd: "/tmp/argos-paseo-hint",
          id: "run-paseo-hint",
        }),
      );
      expect(isArgosError(error) && error.code).toBe("model_unavailable");
      expect((error as Error).message).toBe(
        "playbook single: unknown provider/model target(s): claude/ghost; check providers.snapshot()",
      );
    } finally {
      await paseoHost.close();
    }

    // One Paseo target in the set: installing an hc pack would not fix it, so the hint stays away.
    const mixed = await ArgosHost.open({
      storage: new MemoryStorage(),
      clock: new FakeClock(),
      executor: new RecordingExecutor(new FakeExecutor()),
      executors: { hc: new RecordingExecutor(new FakeExecutor()) },
      catalogs: { hc: catalogOf(["claude/ghost", "hc/smoke"]) },
    });
    try {
      const error = await errorOf(
        mixed.startRun({
          ir: pinnedPlaybook(),
          inputs: {},
          cwd: "/tmp/argos-mixed-hint",
          id: "run-mixed-hint",
        }),
      );
      expect((error as Error).message).toBe(
        "playbook single: unknown provider/model target(s): claude/ghost, hc/smoke; check providers.snapshot()",
      );
    } finally {
      await mixed.close();
    }
  });
});
