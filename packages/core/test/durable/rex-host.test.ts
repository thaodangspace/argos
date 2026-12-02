/**
 * The `rex` adapter through the **real** `ArgosHost` (plan Phase 2 verification 6, FR2/FR18).
 *
 * The adapter suites drive `createRexStepExecutor` directly; this one proves the durable wiring:
 * a two-step playbook is dispatched through the host with a `rex` agent executor and the in-memory
 * port fake, the run record freezes `executor: "rex"`, and a host that restarts mid-step adopts the
 * block its earlier lifetime created (no second `session.new_block` for that step).
 *
 * **No longer gated.** Phase 2 wrote this suite with `describe.skipIf` because `rex` was not an
 * executor id yet; Phase 3 added it (`src/executor/model.ts`), so the body runs for real: the host
 * resolves the id, `ExecutorIdSchema` hydrates a record that carries it, and the registry order it
 * relies on is pinned in `executor-registry.test.ts`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { StepExecutor } from "../../src/durable/context.js";
import { ArgosHost } from "../../src/durable/host.js";
import { playbook, step } from "../../src/engine/test-util.js";
import type { TargetCatalog } from "../../src/paseo/model-catalog.js";
import type { PlaybookIR } from "../../src/playbook/ir.js";
import { createRexStepExecutor } from "../../src/rex/agent-step.js";
import { RexCatalog } from "../../src/rex/catalog.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeExecutor } from "../fakes/executor.js";
import { FakeRexPort } from "../fakes/rex.js";
import { drive, makeTempHome } from "./support.js";

/** `a → b`, both plain rex steps: nothing is declared, so each settles on the exit code. */
function rexPlaybook(): PlaybookIR {
  const agent = { provider: "rex", model: "claude", labels: {} };
  const ir = playbook({
    id: "rex-host",
    steps: [step({ id: "a", agent }), step({ id: "b", needs: ["a"], agent })],
  });
  // The playbook pins its own substrate, which is how the loader renders `executor: rex`.
  return { ...ir, executor: "rex" };
}

/** Write the one agent definition the playbook targets into a temp `$ARGOS_HOME`. */
function installAgent(home: string): RexCatalog {
  const directory = join(home, "rex", "agents");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "claude.json"),
    JSON.stringify({ argv: ["claude", "--print"], input: "terminal" }),
  );
  return RexCatalog.load(home);
}

/** The two registry maps, narrowed to the one id this suite registers. */
function rexRegistry(executor: StepExecutor): { readonly rex: StepExecutor } {
  return { rex: executor };
}

function rexCatalogs(catalog: TargetCatalog): { readonly rex: TargetCatalog } {
  return { rex: catalog };
}

describe("rex through the durable host (Phase 2)", () => {
  it("runs a two-step playbook on rex and resumes on the frozen substrate", async () => {
    // A reopen needs a storage that outlives `close()`: `MemoryStorage` refuses use once closed,
    // and every other reopen test in this suite uses a temp `$ARGOS_HOME` for the same reason.
    const { home, cleanup } = makeTempHome();
    const catalog = installAgent(home);
    const port = new FakeRexPort();
    const clock = new FakeClock();
    const runId = "run-rex-host";

    const first = await ArgosHost.open({
      home,
      clock,
      // The host always carries a `paseo` entry; these runs never reach it.
      executor: new FakeExecutor(),
      executors: rexRegistry(createRexStepExecutor({ port, catalog })),
      catalogs: rexCatalogs(catalog),
    });
    let firstBlock = "";
    try {
      await first.startRun({
        ir: rexPlaybook(),
        inputs: {},
        cwd: "/tmp/argos-rex-host",
        id: runId,
      });
      await drive(clock, () => port.newBlocks.length === 1, { stepMs: 250, maxRounds: 10 });

      const record = (await first.getRun(runId))?.record;
      expect(record?.executor).toBe("rex");
      expect(record?.steps["a"]?.status).toBe("running");
      // Step a is parked mid-`await`; step b has not been dispatched.
      expect(port.newBlocks).toHaveLength(1);
      expect(record?.steps["b"]?.status).toBe("pending");
      const created = port.blocks()[0];
      if (created === undefined) throw new Error("expected step a's block");
      firstBlock = created.block_id;
      expect(created.label).toContain("-a-");
    } finally {
      await first.close();
    }

    // A second lifetime on the same storage resumes the very same attempt.
    const clock2 = new FakeClock(clock.now());
    const second = await ArgosHost.open({
      home,
      clock: clock2,
      executor: new FakeExecutor(),
      executors: rexRegistry(createRexStepExecutor({ port, catalog })),
      catalogs: rexCatalogs(catalog),
    });
    try {
      await drive(
        clock2,
        async () => {
          // The resumed `await` polls the block the first lifetime created — it adopts it, never
          // launching a second agent for step a. (The report is idempotent once it settles.)
          if (port.blockFor(firstBlock) !== undefined) {
            port.reportStatus(firstBlock, { state: "done" });
          }
          return port.newBlocks.length === 2;
        },
        { stepMs: 1_000, maxRounds: 20 },
      );
      // Step a kept its one block; step b was dispatched by the second lifetime.
      expect(port.newBlocks.filter((block) => (block.label ?? "").includes("-a-"))).toHaveLength(1);
      const stepB = port.blocks().find((block) => block.label.includes("-b-"));
      if (stepB === undefined) throw new Error("expected step b's block");
      port.reportStatus(stepB.block_id, { state: "done" });

      await drive(
        clock2,
        async () => (await second.getRun(runId))?.record.status === "completed",
        { stepMs: 1_000, maxRounds: 30 },
      );

      const finished = (await second.getRun(runId))?.record;
      expect(finished?.status).toBe("completed");
      expect(finished?.executor).toBe("rex");
      expect(finished?.steps["a"]?.attempts).toHaveLength(1);
      expect(finished?.steps["b"]?.attempts).toHaveLength(1);
      // One `session.new_block` per step across both lifetimes, and one close per settled attempt.
      expect(port.newBlocks).toHaveLength(2);
      expect(new Set(port.newBlocks.map((block) => block.label)).size).toBe(2);
      expect(port.closes).toHaveLength(2);
    } finally {
      await second.close();
      cleanup();
    }
  });
});
