import { describe, expect, it } from "vitest";

import { ArgosHost } from "../../src/durable/host.js";
import { playbook, step } from "../../src/engine/test-util.js";
import type { ArchiveIR, PlaybookIR } from "../../src/playbook/ir.js";
import { createAgentStepExecutor } from "../../src/paseo/agent-step.js";
import { ModelCatalog } from "../../src/paseo/model-catalog.js";
import { FakeClock } from "../fakes/clock.js";
import { FakePaseoPort, type FakePaseoResult } from "../fakes/paseo.js";
import { drive, makeTempHome } from "../durable/support.js";

/** One agent step that can end on `done` (routine) or `needs_human` (a person must look). */
function archivePlaybook(archive?: ArchiveIR): PlaybookIR {
  const ir = playbook({
    id: "archive",
    steps: [
      step({
        id: "work",
        agent: { provider: "claude", model: "opus", labels: {} },
        prompt: "Do the work.",
        outputs: { note: { type: "string", required: true } },
        outcomes: ["done", "needs_human"],
        on: { done: { kind: "complete" }, needs_human: { kind: "complete" } },
        pollMs: 1_000,
      }),
    ],
  });
  return archive === undefined ? ir : { ...ir, archive };
}

const ON_SUCCESS: ArchiveIR = { agents: "on_success", keepOutcomes: ["needs_human"] };

async function runOnce(ir: PlaybookIR, result: FakePaseoResult) {
  const { home, cleanup } = makeTempHome();
  const port = new FakePaseoPort();
  port.completeOnCreate = () => result;
  const clock = new FakeClock();
  const executor = createAgentStepExecutor({ port, now: () => clock.now() });
  const catalog = await ModelCatalog.load(port);
  const host = await ArgosHost.open({ home, clock, executor, modelCatalog: catalog });
  try {
    const { runId } = await host.startRun({ ir, inputs: {}, cwd: "/tmp/argos-archive" });
    await drive(
      clock,
      async () => {
        const status = (await host.getRun(runId))?.record.status;
        return status === "completed" || status === "failed";
      },
      { stepMs: 1_000, maxRounds: 20 },
    );
    const doc = await host.getRun(runId);
    const agentIds = [...port.agents.keys()];
    return { port, doc, agentIds };
  } finally {
    await host.close();
    cleanup();
  }
}

describe("session archive policy (ArchiveIR)", () => {
  it("archives the session of an attempt that ends on a routine outcome", async () => {
    const { port, doc, agentIds } = await runOnce(archivePlaybook(ON_SUCCESS), {
      output: { note: "ok", outcome: "done" },
    });
    expect(doc?.record.status).toBe("completed");
    expect(doc?.record.steps["work"]?.outcome).toBe("done");
    expect(agentIds).toHaveLength(1);
    expect(port.archiveCalls).toEqual(agentIds);
    expect(port.agents.get(agentIds[0] ?? "")?.archived).toBe(true);
  });

  it("keeps the session when the outcome is one a person must look at", async () => {
    const { port, doc } = await runOnce(archivePlaybook(ON_SUCCESS), {
      output: { note: "blocked on a decision", outcome: "needs_human" },
    });
    expect(doc?.record.steps["work"]?.outcome).toBe("needs_human");
    expect(port.archiveCalls).toEqual([]);
  });

  it("keeps the session of a failed attempt", async () => {
    const { port, doc } = await runOnce(archivePlaybook(ON_SUCCESS), {
      output: { outcome: "done" },
    });
    expect(doc?.record.steps["work"]?.errorCode).toBe("invalid_output");
    expect(port.archiveCalls).toEqual([]);
  });

  it("archives nothing when the playbook declares no policy", async () => {
    const { port, doc } = await runOnce(archivePlaybook(), {
      output: { note: "ok", outcome: "done" },
    });
    expect(doc?.record.status).toBe("completed");
    expect(port.archiveCalls).toEqual([]);
  });

  it("still completes the step when the daemon refuses the archive", async () => {
    const { home, cleanup } = makeTempHome();
    const port = new FakePaseoPort();
    port.completeOnCreate = () => ({ output: { note: "ok", outcome: "done" } });
    port.archive = async () => {
      throw new Error("daemon refused");
    };
    const clock = new FakeClock();
    const executor = createAgentStepExecutor({ port, now: () => clock.now() });
    const catalog = await ModelCatalog.load(port);
    const host = await ArgosHost.open({ home, clock, executor, modelCatalog: catalog });
    try {
      const { runId } = await host.startRun({
        ir: archivePlaybook(ON_SUCCESS),
        inputs: {},
        cwd: "/tmp/argos-archive",
      });
      await drive(clock, async () => (await host.getRun(runId))?.record.status === "completed", {
        stepMs: 1_000,
        maxRounds: 20,
      });
      expect((await host.getRun(runId))?.record.steps["work"]?.outcome).toBe("done");
    } finally {
      await host.close();
      cleanup();
    }
  });
});
