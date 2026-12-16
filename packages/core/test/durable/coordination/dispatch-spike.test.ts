/**
 * Phase 2 transaction spike: real temp SQLite + ArgosHost start port.
 *
 * This suite is TEST ONLY. It proves that a dispatch commit (claims + intent + host
 * `RunStartPort.commitInTx` task/mirror/index + two-way run link + audit) is atomic under injected
 * failures after every stage, that no agent launches before commit success, that concurrent
 * resource and dispatch-id races leave one writer, and that the durable dispatch/run link survives
 * reopen past the 24 h idempotency receipt TTL.
 */

import { rmSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { StepExecutor } from "../../../src/durable/context.js";
import { ArgosHost } from "../../../src/durable/host.js";
import {
  commitDispatchAndRun,
  type DispatchCommitStage,
} from "../../../src/durable/coordination/dispatch.js";
import { coordinationDispatchId } from "../../../src/durable/coordination/documents.js";
import { CoordinationStore } from "../../../src/durable/coordination/store.js";
import type { PreparedRun } from "../../../src/durable/host-types.js";
import { FakeClock, flushMicrotasks } from "../../fakes/clock.js";
import { FakeExecutor } from "../../fakes/executor.js";
import { singleStepPlaybook } from "../support.js";
import { BASE, makeTempDirectory, sampleItem } from "./support.js";

interface SpikeHost {
  readonly host: ArgosHost;
  readonly store: CoordinationStore;
  readonly executor: StepExecutor;
  readonly clock: FakeClock;
}

async function openSpikeHost(
  home: string,
  clock: FakeClock,
  executor: StepExecutor,
): Promise<SpikeHost> {
  const host = await ArgosHost.open({ home, clock, executor });
  return { host, store: new CoordinationStore(host.harness, host.context), executor, clock };
}

async function prepareRun(
  host: ArgosHost,
  cwd: string,
  options: { readonly id: string; readonly clientRequestId?: string },
): Promise<PreparedRun> {
  const outcome = await host.startPort.prepare({
    ir: singleStepPlaybook({ pollMs: 60_000 }),
    inputs: {},
    cwd,
    id: options.id,
    ...(options.clientRequestId === undefined ? {} : { clientRequestId: options.clientRequestId }),
  });
  if (outcome.kind !== "prepared") {
    throw new Error("expected a fresh prepared run, got an idempotency fast-path receipt");
  }
  return outcome.prepared;
}

function dispatchOptions(
  spike: SpikeHost,
  prepared: PreparedRun,
  overrides: Partial<Parameters<typeof commitDispatchAndRun>[0]> = {},
): Parameters<typeof commitDispatchAndRun>[0] {
  return {
    store: spike.store,
    port: spike.host.startPort,
    prepared,
    itemId: "item-a",
    epoch: 1,
    revision: "rev-a-1",
    stageId: "inspect",
    attempt: 1,
    expectedVersion: 0,
    resources: ["repo:repo-alpha"],
    irHash: "c".repeat(64),
    now: BASE + 1,
    ...overrides,
  };
}

describe("coordination dispatch + RunStartPort commit spike (real SQLite)", () => {
  it("commits claims + intent + task/mirror/index + run link atomically and only resumes afterwards", async () => {
    const home = makeTempDirectory("argos-coord-spike-home-");
    const cwd = makeTempDirectory("argos-coord-spike-cwd-");
    const executor = new FakeExecutor();
    let spike: SpikeHost | undefined;
    try {
      spike = await openSpikeHost(home, new FakeClock(BASE), executor);
      await spike.store.registerItem(sampleItem(), BASE);
      const prepared = await prepareRun(spike.host, cwd, { id: "run-spike-1" });
      const stages: DispatchCommitStage[] = [];

      const result = await commitDispatchAndRun(
        dispatchOptions(spike, prepared, {
          observe: (stage) => {
            stages.push(stage);
            // No task may have launched inside the commit callback, before commit success.
            expect(executor.launchCalls).toHaveLength(0);
            if (stage === "link") {
              expect(spike!.store).toBeDefined();
            }
          },
        }),
      );

      expect(stages).toEqual(["lock", "task", "mirror", "index", "link"]);
      expect(result.status).toBe("applied");
      expect(result.runId).toBe("run-spike-1");
      expect(result.taskId).toBeDefined();
      expect(executor.launchCalls).toHaveLength(0);

      const dispatchId =
        result.dispatchId ??
        coordinationDispatchId("item-a", 1, "inspect", 1);
      const link = await spike.store.getRunLink("run-spike-1");
      expect(link).toMatchObject({
        runId: "run-spike-1",
        dispatchId,
        itemId: "item-a",
        epoch: 1,
        revision: "rev-a-1",
        stageId: "inspect",
        attempt: 1,
        taskId: result.taskId,
      });
      expect((await spike.store.getRunLinkByDispatch(dispatchId))?.runId).toBe("run-spike-1");
      expect(await spike.store.getDispatch(dispatchId)).toMatchObject({
        dispatchId,
        status: "active",
        runId: "run-spike-1",
      });

      const index = await spike.store.index();
      expect(index.dispatchIds).toEqual([dispatchId]);
      expect(index.dispatchToRun[dispatchId]).toBe("run-spike-1");
      expect(index.runToDispatch["run-spike-1"]).toBe(dispatchId);
      expect(index.claimIds).toHaveLength(2);
      expect(Object.keys(index.activeClaimsByResource).sort()).toEqual([
        "item:item-a",
        "repo:repo-alpha",
      ]);
      expect(await spike.store.getResourceClaim("repo:repo-alpha")).toMatchObject({
        ownerDispatchId: dispatchId,
        status: "held",
      });

      expect((await spike.host.inspect()).tasks).toHaveLength(1);
      expect(await spike.host.listRuns()).toHaveLength(1);

      await flushMicrotasks();
      expect(executor.launchCalls).toHaveLength(1);
      expect(executor.creations).toEqual(["argos:run-spike-1:a:1"]);
    } finally {
      await spike?.host.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("rolls back all-or-nothing after each lock/task/mirror/index/link failure, with no precommit launch", async () => {
    const stages: DispatchCommitStage[] = ["lock", "task", "mirror", "index", "link"];
    for (const stage of stages) {
      const home = makeTempDirectory("argos-coord-rollback-home-");
      const cwd = makeTempDirectory("argos-coord-rollback-cwd-");
      const executor = new FakeExecutor();
      let first: SpikeHost | undefined;
      let reopened: SpikeHost | undefined;
      try {
        first = await openSpikeHost(home, new FakeClock(BASE), executor);
        await first.store.registerItem(sampleItem(), BASE);
        const prepared = await prepareRun(first.host, cwd, { id: "run-rollback" });
        const dispatchId = coordinationDispatchId("item-a", 1, "inspect", 1);

        await expect(
          commitDispatchAndRun(
            dispatchOptions(first, prepared, {
              dispatchId,
              observe: (seen) => {
                if (seen === stage) throw new Error(`injected failure after ${stage}`);
              },
            }),
          ),
        ).rejects.toThrow(`injected failure after ${stage}`);

        expect(executor.launchCalls).toHaveLength(0);
        expect(executor.creations).toHaveLength(0);
        await first.host.close();

        const reopenExecutor = new FakeExecutor();
        reopened = await openSpikeHost(home, new FakeClock(BASE + 1_000), reopenExecutor);
        await flushMicrotasks();

        // Nothing from the rolled-back commit survived the reopen.
        expect((await reopened.host.inspect()).tasks).toHaveLength(0);
        expect(await reopened.host.listRuns()).toHaveLength(0);
        expect(reopenExecutor.launchCalls).toHaveLength(0);
        expect(reopenExecutor.creations).toHaveLength(0);

        const index = await reopened.store.index();
        expect(index.items).toEqual(["item-a"]);
        expect(index.claimIds).toEqual([]);
        expect(index.claimsByItem).toEqual({});
        expect(index.activeClaimsByResource).toEqual({});
        expect(index.dispatchIds).toEqual([]);
        expect(index.dispatchesByItem).toEqual({});
        expect(index.dispatchToRun).toEqual({});
        expect(index.runToDispatch).toEqual({});
        expect(await reopened.store.getRunLink("run-rollback")).toBeUndefined();
        expect(await reopened.store.getDispatch(dispatchId)).toBeUndefined();
        expect(await reopened.store.getResourceClaim("repo:repo-alpha")).toBeUndefined();
        expect(await reopened.store.getResourceClaim("item:item-a")).toBeUndefined();
        const audit = await reopened.store.readAudit({ limit: 64 });
        expect(
          audit.entries.some((entry) => entry.kind === "claim_acquired" || entry.kind === "dispatch_committed"),
        ).toBe(false);
      } finally {
        await reopened?.host.close();
        if (first !== undefined) await first.host.close().catch(() => undefined);
        rmSync(home, { recursive: true, force: true });
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  });

  it("races two dispatches for one canonical resource: one claim winner, no partial locks, no second task", async () => {
    const home = makeTempDirectory("argos-coord-race-res-home-");
    const cwd = makeTempDirectory("argos-coord-race-res-cwd-");
    const executor = new FakeExecutor();
    let spike: SpikeHost | undefined;
    try {
      spike = await openSpikeHost(home, new FakeClock(BASE), executor);
      await spike.store.registerItem(sampleItem({ id: "item-a" }), BASE);
      await spike.store.registerItem(
        sampleItem({ id: "item-b", externalKey: "bitbucket:workspace:repo-alpha:pr:102" }),
        BASE,
      );
      const preparedA = await prepareRun(spike.host, cwd, { id: "run-race-a" });
      const preparedB = await prepareRun(spike.host, cwd, { id: "run-race-b" });

      const [a, b] = await Promise.all([
        commitDispatchAndRun(
          dispatchOptions(spike, preparedA, {
            itemId: "item-a",
            dispatchId: "dispatch-race-a",
            resources: ["repo:shared-checkout"],
            now: BASE + 1,
          }),
        ),
        commitDispatchAndRun(
          dispatchOptions(spike, preparedB, {
            itemId: "item-b",
            dispatchId: "dispatch-race-b",
            resources: ["repo:shared-checkout"],
            now: BASE + 1,
          }),
        ),
      ]);

      const results = [a, b];
      expect(results.filter((entry) => entry.status === "applied")).toHaveLength(1);
      expect(results.filter((entry) => entry.status === "conflict")).toHaveLength(1);
      const winner = results.find((entry) => entry.status === "applied")!;
      const loser = results.find((entry) => entry.status === "conflict")!;
      expect(loser.code).toBe("resource_busy");
      expect(loser.resource).toBe("repo:shared-checkout");
      expect(loser.ownerDispatchId).toBe(winner.dispatchId);

      expect(await spike.host.listRuns()).toHaveLength(1);
      expect((await spike.host.inspect()).tasks).toHaveLength(1);
      await flushMicrotasks();
      expect(executor.creations).toHaveLength(1);

      const index = await spike.store.index();
      expect(index.dispatchIds).toEqual([winner.dispatchId]);
      expect(index.dispatchToRun[winner.dispatchId]).toBe(winner.runId);
      expect(index.claimIds).toHaveLength(2);
      expect(Object.keys(index.activeClaimsByResource).sort()).toEqual([
        `item:${winner.link!.itemId}`,
        "repo:shared-checkout",
      ]);
      expect(await spike.store.getRunLinkByDispatch(loser.dispatchId)).toBeUndefined();
      expect(await spike.store.getDispatch(loser.dispatchId)).toBeUndefined();
      expect(await spike.store.getRunLink(winner.runId!)).toMatchObject({
        dispatchId: winner.dispatchId,
      });
    } finally {
      await spike?.host.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("races two commits for the same dispatch id: one task/link, duplicate returns the same run", async () => {
    const home = makeTempDirectory("argos-coord-race-dispatch-home-");
    const cwd = makeTempDirectory("argos-coord-race-dispatch-cwd-");
    const executor = new FakeExecutor();
    let spike: SpikeHost | undefined;
    try {
      spike = await openSpikeHost(home, new FakeClock(BASE), executor);
      await spike.store.registerItem(sampleItem(), BASE);
      const preparedOne = await prepareRun(spike.host, cwd, { id: "run-dispatch-one" });
      const preparedTwo = await prepareRun(spike.host, cwd, { id: "run-dispatch-two" });
      const dispatchId = "dispatch-shared-id";

      const [first, second] = await Promise.all([
        commitDispatchAndRun(
          dispatchOptions(spike, preparedOne, {
            dispatchId,
            now: BASE + 1,
          }),
        ),
        commitDispatchAndRun(
          dispatchOptions(spike, preparedTwo, {
            dispatchId,
            now: BASE + 1,
          }),
        ),
      ]);

      const results = [first, second];
      expect(results.filter((entry) => entry.status === "applied")).toHaveLength(1);
      expect(results.filter((entry) => entry.status === "duplicate")).toHaveLength(1);
      expect(first.runId).toBeDefined();
      expect(second.runId).toBe(first.runId);
      expect(first.taskId).toBe(second.taskId);
      expect(first.runId).toBe(preparedOne.runId);
      expect(await spike.host.listRuns()).toHaveLength(1);
      expect((await spike.host.inspect()).tasks).toHaveLength(1);
      await flushMicrotasks();
      expect(executor.creations).toHaveLength(1);

      const index = await spike.store.index();
      expect(index.dispatchIds).toEqual([dispatchId]);
      expect(index.dispatchToRun[dispatchId]).toBe(first.runId);
      expect(index.runToDispatch[first.runId!]).toBe(dispatchId);
      expect(index.claimIds).toHaveLength(2);
      expect(await spike.store.getRunLink(preparedTwo.runId)).toBeUndefined();
      expect((await spike.store.getRunLinkByDispatch(dispatchId))?.runId).toBe(first.runId);
      expect((await spike.store.getDispatch(dispatchId))?.runId).toBe(first.runId);
    } finally {
      await spike?.host.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reopens past the 24 h receipt TTL with the durable dispatch/run link intact", async () => {
    const home = makeTempDirectory("argos-coord-ttl-home-");
    const cwd = makeTempDirectory("argos-coord-ttl-cwd-");
    const executor = new FakeExecutor();
    let first: SpikeHost | undefined;
    let reopened: SpikeHost | undefined;
    try {
      first = await openSpikeHost(home, new FakeClock(BASE), executor);
      await first.store.registerItem(sampleItem(), BASE);
      const prepared = await prepareRun(first.host, cwd, {
        id: "run-ttl",
        clientRequestId: "coord-req-ttl",
      });
      const dispatchId = coordinationDispatchId("item-a", 1, "inspect", 1);
      const result = await commitDispatchAndRun(
        dispatchOptions(first, prepared, { dispatchId, now: BASE + 1 }),
      );
      expect(result.status).toBe("applied");
      await first.host.close();

      const TTL_MS = 24 * 60 * 60 * 1000;
      const reopenExecutor = new FakeExecutor();
      reopened = await openSpikeHost(home, new FakeClock(BASE + TTL_MS + 60_000), reopenExecutor);

      // The HTTP idempotency receipt expired, so prepare would create a new run...
      const afterTtl = await reopened.host.startPort.prepare({
        ir: singleStepPlaybook({ pollMs: 60_000 }),
        inputs: {},
        cwd,
        id: "run-after-ttl",
        clientRequestId: "coord-req-ttl",
      });
      expect(afterTtl.kind).toBe("prepared");

      // ...but the durable link still resolves the original dispatch/run without scanning tasks.
      const link = await reopened.store.getRunLinkByDispatch(dispatchId);
      expect(link).toMatchObject({
        runId: "run-ttl",
        dispatchId,
        itemId: "item-a",
        taskId: result.taskId,
      });
      expect((await reopened.store.getRunLink("run-ttl"))?.dispatchId).toBe(dispatchId);
      expect((await reopened.store.getDispatch(dispatchId))?.runId).toBe("run-ttl");
      const index = await reopened.store.index();
      expect(index.dispatchToRun[dispatchId]).toBe("run-ttl");
      expect(index.runToDispatch["run-ttl"]).toBe(dispatchId);
    } finally {
      await reopened?.host.close();
      if (first !== undefined) await first.host.close().catch(() => undefined);
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
