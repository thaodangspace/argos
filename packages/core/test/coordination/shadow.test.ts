import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";

import { ArgosError } from "../../src/errors.js";
import { normalizePolicy, policyHash } from "../../src/coordination/policy.js";
import { ArgosHost } from "../../src/durable/host.js";
import { CoordinationStore } from "../../src/durable/coordination/store.js";
import { FakeExecutor } from "../fakes/executor.js";
import { makeTempHome, waitForReal } from "../durable/support.js";
import {
  SHADOW_BASE,
  SHADOW_POLICY_HASH,
  openShadowHost,
  shadowPolicy,
  writeShadowCoordination,
} from "./shadow-support.js";

function errorCodeOf(error: unknown): string {
  return error instanceof ArgosError ? error.code : `<not ArgosError: ${String(error)}>`;
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return errorCodeOf(error);
  }
  return "<did not throw>";
}

async function openBare(home: string, mode: "off" | "shadow"): Promise<ArgosHost> {
  return ArgosHost.open({
    home,
    storage: new MemoryStorage(),
    executor: new FakeExecutor(),
    coordination: { mode },
  });
}

describe("coordination config off/shadow (spec 03 Phase 3 FR1/FR6)", () => {
  it("defaults to off without touching the operator home", async () => {
    const home = makeTempHome();
    const host = await openBare(home.home, "off");
    try {
      expect(host.coordinationMode).toBe("off");
      expect(await host.listItems()).toEqual([]);
      const results = await host.runShadowDiscovery();
      expect(results).toEqual([
        { status: "disabled", itemsConsidered: 0, observationsApplied: 0, predictions: [] },
      ]);
    } finally {
      await host.close();
      home.cleanup();
    }
  });

  it("validates allowlist, policy id/namespace/repo, and normalized policy hash", async () => {
    const home = makeTempHome();
    try {
      writeShadowCoordination(home.home, { policyHashOverride: "0".repeat(64) });
      const invalid = await codeOf(() => openBare(home.home, "shadow"));
      expect(invalid).toBe("invalid_request");
    } finally {
      home.cleanup();
    }
  });

  it("refuses a policy file that differs from the allowlisted hash without echoing values", async () => {
    const home = makeTempHome();
    try {
      const files = writeShadowCoordination(home.home);
      const policyPath = join(files.dir, "policies", "shadow-pr-check-v1.json");
      const policy = JSON.parse(readFileSync(policyPath, "utf8")) as Record<string, unknown>;
      policy["cwd"] = "relative-secret-value";
      writeFileSync(policyPath, JSON.stringify(policy));
      const error = await (async () => {
        try {
          await openBare(home.home, "shadow");
          return undefined;
        } catch (caught) {
          return caught;
        }
      })();
      expect(errorCodeOf(error)).toBe("invalid_request");
      expect(String(error)).not.toContain("relative-secret-value");
      expect(normalizePolicy(shadowPolicy()).id).toBe("shadow-pr-check-v1");
      expect(policyHash(shadowPolicy())).toBe(SHADOW_POLICY_HASH);
    } finally {
      home.cleanup();
    }
  });

  it("refuses an allowlist that escapes the coordination directory", async () => {
    const home = makeTempHome();
    try {
      const files = writeShadowCoordination(home.home);
      writeFileSync(
        join(files.dir, "allowlist.json"),
        JSON.stringify({
          policies: [
            {
              id: "shadow-pr-check-v1",
              namespace: "shadow-pilot",
              repo: "repo-alpha",
              policyHash: files.hash,
              file: "../escape.json",
            },
          ],
        }),
      );
      expect(await codeOf(() => openBare(home.home, "shadow"))).toBe("invalid_request");
    } finally {
      home.cleanup();
    }
  });
});

describe("shadow discovery (spec 03 Phase 3 FR3/FR6, ADR 02 P1)", () => {
  it("records observations and predictions in the shadow namespace, with no run, task, gate, claim, or dispatch", async () => {
    const home = makeTempHome();
    const fixture = await openShadowHost(home.home);
    try {
      // An unrelated active-namespace item must never be touched by shadow discovery.
      const store = fixture.store();
      const activePolicy = fixture.files.hash;
      await store.registerItem(
        {
          id: "active-item",
          namespace: "active-ns",
          externalKey: "bitbucket:workspace:repo-alpha:pr:999",
          revision: "rev-active-1",
          epoch: 1,
          version: 0,
          policyHash: activePolicy,
          state: "ready",
        },
        SHADOW_BASE,
      );

      const results = await fixture.host.runShadowDiscovery();
      expect(results).toHaveLength(1);
      const result = results[0]!;
      expect(result.status).toBe("ok");
      expect(result.policyId).toBe("shadow-pr-check-v1");
      expect(result.policyHash).toBe(SHADOW_POLICY_HASH);
      expect(result.namespace).toBe("shadow-pilot");
      expect(result.itemsConsidered).toBe(3);
      expect(result.observationsApplied).toBe(1);

      const items = await fixture.host.listItems();
      expect(items.map((item) => item.id)).toContain("item-b");
      expect(items.find((item) => item.id === "item-b")).toMatchObject({
        namespace: "shadow-pilot",
        revision: "rev-item-b-1",
        epoch: 1,
        version: 1,
        state: "ready",
      });
      // The active namespace item is isolated from shadow reads and untouched.
      expect(items.find((item) => item.id === "active-item")).toBeUndefined();
      expect(await store.getItem("active-item")).toMatchObject({ version: 0 });
      expect(await store.listEvidence("active-item")).toEqual([]);

      const bVerify = result.predictions.find(
        (entry) => entry.itemId === "item-b" && entry.stageId === "verify",
      );
      expect(bVerify?.evaluation.eligible).toBe(true);
      const aVerify = result.predictions.find(
        (entry) => entry.itemId === "item-a" && entry.stageId === "verify",
      );
      expect(aVerify?.evaluation.eligible).toBe(false);
      expect(aVerify?.evaluation.reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "missing_evidence", fact: "inspection_ok" }),
          expect.objectContaining({ code: "human_required" }),
        ]),
      );
      const cInspect = result.predictions.find(
        (entry) => entry.itemId === "item-c" && entry.stageId === "inspect",
      );
      expect(cInspect?.evaluation.eligible).toBe(false);
      expect(cInspect?.evaluation.reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "dependency_unmet", itemId: "item-a", fact: "merged" }),
        ]),
      );
      expect(result.selected).toEqual({ itemId: "item-b", stageId: "verify" });

      // Shadow never launches a processing run, opens a gate, or claims a resource.
      expect(fixture.executor.launchCalls).toHaveLength(0);
      expect(await fixture.host.listRuns()).toEqual([]);
      expect((await fixture.host.inspect()).tasks).toEqual([]);
      const index = await store.index();
      expect(index.claimIds).toEqual([]);
      expect(index.dispatchIds).toEqual([]);
      const record = await fixture.host.getShadowDiscovery("shadow-pr-check-v1");
      expect(record?.result).toBe("ok");
      expect(record?.predictions).toHaveLength(result.predictions.length);
    } finally {
      await fixture.cleanup();
      home.cleanup();
    }
  });

  it("replays the same fixture as a no-op and keeps the prediction stable", async () => {
    const home = makeTempHome();
    const fixture = await openShadowHost(home.home);
    try {
      const first = (await fixture.host.runShadowDiscovery())[0]!;
      const second = (await fixture.host.runShadowDiscovery())[0]!;
      expect(second.status).toBe("ok");
      expect(second.observationsApplied).toBe(0);
      expect(second.predictions).toEqual(first.predictions);
      const item = await fixture.host.listItems();
      expect(item.find((entry) => entry.id === "item-b")?.version).toBe(1);
      const evidence = await fixture.store().listEvidence("item-b");
      expect(evidence).toHaveLength(1);
    } finally {
      await fixture.cleanup();
      home.cleanup();
    }
  });

  it("surfaces an API failure distinctly from an empty list, keeps items open, and creates no evidence", async () => {
    const home = makeTempHome();
    const fixture = await openShadowHost(home.home);
    try {
      const ok = (await fixture.host.runShadowDiscovery())[0]!;
      expect(ok.status).toBe("ok");
      const evidenceBefore = await fixture.store().listEvidence("item-b");
      const stateBefore = (await fixture.host.listItems()).find((item) => item.id === "item-a");

      writeFileSync(
        fixture.files.snapshotPath,
        readFileSync(
          new URL("../fixtures/coordination/shadow-api-error.json", import.meta.url),
        ),
      );
      const failed = (await fixture.host.runShadowDiscovery())[0]!;
      expect(failed.status).toBe("api_error");
      expect(failed.error).toEqual({
        code: "adapter_unavailable",
        message: "fixture snapshot unavailable",
      });
      expect(failed.predictions).toEqual([]);
      expect(failed.itemsConsidered).toBe(3);

      // Existing items are not closed and no evidence is produced; state stays the same.
      const after = await fixture.host.listItems();
      expect(after.find((item) => item.id === "item-a")).toMatchObject({
        state: stateBefore?.state,
        revision: stateBefore?.revision,
        epoch: stateBefore?.epoch,
      });
      expect(await fixture.store().listEvidence("item-b")).toHaveLength(evidenceBefore.length);
      const record = await fixture.host.getShadowDiscovery("shadow-pr-check-v1");
      expect(record?.result).toBe("api_error");

      // An ok snapshot with no items is a different result from an API error.
      writeFileSync(
        fixture.files.snapshotPath,
        JSON.stringify({
          schemaVersion: 1,
          policyId: "shadow-pr-check-v1",
          observedAt: SHADOW_BASE + 9000,
          result: "ok",
          items: [],
          observations: [],
        }),
      );
      const empty = (await fixture.host.runShadowDiscovery())[0]!;
      expect(empty.status).toBe("ok");
      expect(empty.error).toBeUndefined();
      expect(empty.predictions.length).toBeGreaterThan(0);
    } finally {
      await fixture.cleanup();
      home.cleanup();
    }
  });

  it("replays rare fixtures: head H1 -> H2 -> H1 stays stale and a revoked source blocks derived evidence", async () => {
    const headHome = makeTempHome();
    const headFixture = await openShadowHost(headHome.home, { snapshotFile: "shadow-head-cycle.json" });
    try {
      const result = (await headFixture.host.runShadowDiscovery())[0]!;
      expect(result.status).toBe("ok");
      const item = (await headFixture.host.listItems()).find((entry) => entry.id === "item-b")!;
      expect(item.epoch).toBe(3);
      expect(item.revision).toBe("rev-item-b-3");
      const verify = result.predictions.find((entry) => entry.stageId === "verify")!;
      expect(verify.evaluation.eligible).toBe(false);
      expect(verify.evaluation.reasons).toEqual([
        { code: "stale_evidence", fact: "inspection_ok" },
      ]);
      const evidence = await headFixture.store().listEvidence("item-b");
      expect(evidence[0]).toMatchObject({ epoch: 1, status: "stale" });
    } finally {
      await headFixture.cleanup();
      headHome.cleanup();
    }

    const revokedHome = makeTempHome();
    const revokedFixture = await openShadowHost(revokedHome.home, {
      snapshotFile: "shadow-ci-revoked.json",
    });
    try {
      const result = (await revokedFixture.host.runShadowDiscovery())[0]!;
      const item = (await revokedFixture.host.listItems()).find((entry) => entry.id === "item-b")!;
      expect(item.epoch).toBe(2);
      const verify = result.predictions.find((entry) => entry.stageId === "verify")!;
      expect(verify.evaluation.eligible).toBe(false);
      expect(verify.evaluation.reasons).toEqual([
        { code: "stale_evidence", fact: "inspection_ok" },
      ]);
      const evidence = await revokedFixture.store().listEvidence("item-b");
      expect(evidence[0]).toMatchObject({ status: "revoked" });
    } finally {
      await revokedFixture.cleanup();
      revokedHome.cleanup();
    }
  });
});

describe("explain, show, history, inbox, and recheck (spec 03 Phase 3 FR6)", () => {
  it("explains from the fresh snapshot and rejects unknown items with item_unknown", async () => {
    const home = makeTempHome();
    const fixture = await openShadowHost(home.home);
    try {
      await fixture.host.runShadowDiscovery();
      const eligible = await fixture.host.explainItemStage("item-b", "verify", SHADOW_BASE + 2000);
      expect(eligible).toMatchObject({
        eligible: true,
        observedVersion: 1,
        epoch: 1,
        policyHash: SHADOW_POLICY_HASH,
        reasons: [],
      });
      const blocked = await fixture.host.explainItemStage("item-a", "verify", SHADOW_BASE + 2000);
      expect(blocked.eligible).toBe(false);
      expect(blocked.reasons.map((reason) => reason.code)).toContain("missing_evidence");
      expect(blocked.reasons.map((reason) => reason.code)).toContain("human_required");
      const unknownStage = await fixture.host.explainItemStage("item-b", "missing", SHADOW_BASE);
      expect(unknownStage.reasons).toEqual([{ code: "stage_unknown", stageId: "missing" }]);
      await expect(fixture.host.explainItemStage("nope", "verify", SHADOW_BASE)).rejects.toMatchObject({
        code: "item_unknown",
      });
    } finally {
      await fixture.cleanup();
      home.cleanup();
    }
  });

  it("shows item stages/evidence/claims and links history revision -> epoch -> stage -> dispatch", async () => {
    const home = makeTempHome();
    const fixture = await openShadowHost(home.home);
    try {
      await fixture.host.runShadowDiscovery();
      const detail = await fixture.host.getItemDetail("item-b", SHADOW_BASE + 2000);
      expect(detail).toBeDefined();
      expect(detail?.policy).toMatchObject({ id: "shadow-pr-check-v1", goal: "checks_verified" });
      expect(detail?.stages.map((stage) => stage.stageId)).toEqual(["inspect", "verify"]);
      expect(detail?.evidence).toHaveLength(1);
      expect(detail?.evidence[0]).toMatchObject({
        id: "ev-b-inspect",
        revision: "rev-item-b-1",
        epoch: 1,
        producer: "stage:inspect",
      });
      expect(detail?.claims).toEqual([]);
      expect(detail?.inbox).toEqual([]);

      const history = await fixture.host.getItemHistory("item-b");
      expect(history).toBeDefined();
      const kinds = history?.events.map((event) => event.kind) ?? [];
      expect(kinds).toContain("item_registered");
      expect(kinds).toContain("observation_applied");
      const observationEvent = history?.events.find((event) => event.kind === "observation_applied");
      expect(observationEvent).toMatchObject({
        revision: "rev-item-b-1",
        epoch: 1,
        stageId: "inspect",
        dispatchId: "dispatch-b-inspect-1",
        observationId: "obs-b-inspect",
      });
    } finally {
      await fixture.cleanup();
      home.cleanup();
    }
  });

  it("recheck enforces version/revision/epoch CAS with 409 conflicts and writes no approval or evidence", async () => {
    const home = makeTempHome();
    const fixture = await openShadowHost(home.home);
    try {
      await fixture.host.runShadowDiscovery();
      const before = await fixture.store().getEvidence("ev-b-inspect");
      const current = (await fixture.host.listItems()).find((item) => item.id === "item-b")!;
      expect(current.version).toBe(1);

      const requested = await fixture.host.recheckItem(
        "item-b",
        { version: 1, revision: "rev-item-b-1", epoch: 1 },
        SHADOW_BASE + 3000,
      );
      expect(requested).toMatchObject({
        itemId: "item-b",
        status: "requested",
        version: 1,
        revision: "rev-item-b-1",
        epoch: 1,
        requestedAt: SHADOW_BASE + 3000,
      });
      // The item and its evidence are unchanged: recheck is not an approval and creates no fact.
      expect((await fixture.host.listItems()).find((item) => item.id === "item-b")).toMatchObject({
        version: 1,
        state: "ready",
      });
      expect(await fixture.store().getEvidence("ev-b-inspect")).toEqual(before);

      const duplicate = await fixture.host.recheckItem(
        "item-b",
        { version: 1, revision: "rev-item-b-1", epoch: 1 },
        SHADOW_BASE + 3000,
      );
      expect(duplicate.status).toBe("duplicate");

      for (const [input, reason] of [
        [{ version: 0, revision: "rev-item-b-1", epoch: 1 }, "version_conflict"],
        [{ version: 1, revision: "rev-other", epoch: 1 }, "revision_conflict"],
        [{ version: 1, revision: "rev-item-b-1", epoch: 2 }, "epoch_conflict"],
      ] as const) {
        await expect(fixture.host.recheckItem("item-b", input, SHADOW_BASE + 3002)).rejects.toMatchObject({
          code: "coordination_conflict",
          reason,
        });
      }
      expect((await fixture.host.listItems()).find((item) => item.id === "item-b")?.version).toBe(1);
      await expect(
        fixture.host.recheckItem("missing", { version: 0, revision: "rev", epoch: 1 }, SHADOW_BASE),
      ).rejects.toMatchObject({ code: "item_unknown" });
    } finally {
      await fixture.cleanup();
      home.cleanup();
    }
  });
});

describe("short shadow discovery through an existing overlap: skip schedule (isolated test)", () => {
  it("triggers on started and skipped_overlap fires without launching a processing playbook", async () => {
    const home = makeTempHome();
    const repo = makeTempHome();
    try {
      mkdirSync(join(repo.home, ".argos", "playbooks"), { recursive: true });
      writeFileSync(
        join(repo.home, ".argos", "playbooks", "shadow-discovery.yaml"),
        ["title: Shadow discovery", "steps:", "  - id: wait", "    kind: delay", "    delay: 5m", ""].join("\n"),
        "utf8",
      );
      const fixture = await openShadowHost(home.home, { scheduleId: "shadow-discovery" });
      try {
        await fixture.host.addSchedule({
          id: "shadow-discovery",
          playbookId: "shadow-discovery",
          cwd: repo.home,
          cron: "* * * * *",
          tz: "UTC",
          overlap: "skip",
        });
        // First fire starts only the discovery delay run (no gate, no agent/script launch); the
        // schedule fire event triggers shadow discovery in the separate shadow namespace.
        await fixture.clock.advance(61_000);
        await waitForReal(async () => {
          const record = await fixture.host.getShadowDiscovery("shadow-pr-check-v1");
          const schedule = await fixture.host.getSchedule("shadow-discovery");
          return record?.result === "ok" && schedule?.lastFire?.status === "started";
        });
        const runs = await fixture.host.listRuns();
        expect(runs).toHaveLength(1);
        expect(runs[0]?.record.playbookId).toBe("shadow-discovery");
        expect(runs[0]?.record.gates).toEqual([]);
        expect(fixture.executor.launchCalls).toHaveLength(0);
        expect((await fixture.host.inspect()).tasks.map((task) => task.record.kind).sort()).toEqual([
          "argos.delay",
          "argos.run",
        ]);

        // The next fire is skipped by overlap: skip while the delay run is live, and that skipped
        // fire is also a discovery tick (the API error fixture proves the second trigger ran).
        writeFileSync(
          fixture.files.snapshotPath,
          readFileSync(
            new URL("../fixtures/coordination/shadow-api-error.json", import.meta.url),
          ),
        );
        await fixture.clock.advance(60_000);
        await waitForReal(async () => {
          const record = await fixture.host.getShadowDiscovery("shadow-pr-check-v1");
          const schedule = await fixture.host.getSchedule("shadow-discovery");
          return record?.result === "api_error" && schedule?.lastFire?.status === "skipped_overlap";
        });
        expect((await fixture.host.listRuns())).toHaveLength(1);
        expect(fixture.executor.launchCalls).toHaveLength(0);
        expect((await fixture.host.listItems()).map((item) => item.namespace)).toEqual(
          expect.arrayContaining(["shadow-pilot"]),
        );
        expect(new Set((await fixture.host.listItems()).map((item) => item.namespace))).toEqual(
          new Set(["shadow-pilot"]),
        );
      } finally {
        await fixture.cleanup();
      }
    } finally {
      repo.cleanup();
      home.cleanup();
    }
  }, 20_000);
});
