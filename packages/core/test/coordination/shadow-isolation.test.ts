import { writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ArgosError } from "../../src/errors.js";
import { evaluate, parseCoordinationSnapshot } from "../../src/coordination/evaluate.js";
import {
  ObservationSchema,
  WorkItemSchema,
  type Observation,
  type WorkItem,
} from "../../src/coordination/model.js";
import { makeTempHome } from "../durable/support.js";
import {
  SHADOW_BASE,
  SHADOW_POLICY_HASH,
  openShadowHost,
  shadowPolicy,
} from "./shadow-support.js";

function shadowItem(id: string, overrides: Record<string, unknown> = {}): WorkItem {
  return WorkItemSchema.parse({
    id,
    namespace: "shadow-pilot",
    externalKey: `bitbucket:workspace:repo-alpha:pr:${id}`,
    revision: `rev-${id}-1`,
    head: "h1",
    epoch: 1,
    version: 0,
    policyHash: SHADOW_POLICY_HASH,
    state: "ready",
    ...overrides,
  });
}

function inspectObservation(
  id: string,
  itemId: string,
  overrides: Record<string, unknown> = {},
): Observation {
  return ObservationSchema.parse({
    id,
    itemId,
    epoch: 1,
    revision: `rev-${itemId}-1`,
    kind: "evidence_result",
    fact: "inspection_ok",
    outcome: "verified",
    producer: "stage:inspect",
    dispatchId: `dispatch-${itemId}-inspect-1`,
    observedAt: SHADOW_BASE + 100,
    expectedVersion: 0,
    evidenceIds: [`ev-${itemId}-inspect`],
    reference: { type: "step-result", dispatchId: `dispatch-${itemId}-inspect-1` },
    stageId: "inspect",
    ...overrides,
  });
}

function writeSnapshot(path: string, snapshot: unknown): void {
  writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof ArgosError ? error.code : `<not ArgosError: ${String(error)}>`;
  }
  return "<did not throw>";
}

describe("shadow isolation adversarial cases", () => {
  it("rejects a fixture item that collides with an existing foreign item without publishing the batch", async () => {
    const home = makeTempHome();
    const fixture = await openShadowHost(home.home);
    try {
      const store = fixture.store();
      await store.registerItem(
        {
          id: "item-a",
          namespace: "active-ns",
          externalKey: "bitbucket:workspace:repo-alpha:pr:active",
          revision: "rev-active-1",
          epoch: 1,
          version: 0,
          policyHash: SHADOW_POLICY_HASH,
          state: "ready",
        },
        SHADOW_BASE,
      );
      const auditBefore = await store.readAudit({ limit: 100 });

      const result = (await fixture.host.runShadowDiscovery())[0]!;
      expect(result.status).toBe("api_error");
      expect(result.error?.code).toBe("fixture_conflict");

      expect(await store.getItem("item-a")).toMatchObject({
        namespace: "active-ns",
        version: 0,
      });
      expect(await store.getItem("item-b")).toBeUndefined();
      expect(await store.getItem("item-c")).toBeUndefined();
      expect(await store.listEvidence("item-a")).toEqual([]);
      expect((await store.index()).items).toEqual(["item-a"]);
      expect((await store.readAudit({ limit: 100 })).entries.length).toBe(
        auditBefore.entries.length,
      );
      expect(await fixture.host.listItems()).toEqual([]);
    } finally {
      await fixture.cleanup();
      home.cleanup();
    }
  });

  it("rejects a fixture observation targeting a foreign item, leaves it untouched, and hides foreign reads", async () => {
    const home = makeTempHome();
    const fixture = await openShadowHost(home.home);
    try {
      const store = fixture.store();
      await store.registerItem(
        {
          id: "active-item",
          namespace: "active-ns",
          externalKey: "bitbucket:workspace:repo-alpha:pr:999",
          revision: "rev-active-item-1",
          epoch: 1,
          version: 0,
          policyHash: SHADOW_POLICY_HASH,
          state: "ready",
        },
        SHADOW_BASE,
      );
      const foreignApplied = await store.applyObservation(
        inspectObservation("obs-active-inspect", "active-item"),
        SHADOW_BASE + 101,
        {
          inbox: {
            itemId: "active-item",
            revision: "rev-active-item-1",
            epoch: 1,
            stageId: "inspect",
            reasonKey: "foreign-approval",
            code: "human_required",
            scope: "item",
            note: "foreign item waits for a person",
          },
        },
      );
      expect(foreignApplied.status).toBe("applied");
      const foreignItemBefore = await store.getItem("active-item");
      const foreignEvidenceBefore = await store.listEvidence("active-item");
      expect(foreignEvidenceBefore).toHaveLength(1);
      expect(await store.listInbox("active-item")).toHaveLength(1);
      const auditBefore = await store.readAudit({ limit: 100 });

      writeSnapshot(fixture.files.snapshotPath, {
        schemaVersion: 1,
        policyId: "shadow-pr-check-v1",
        observedAt: SHADOW_BASE + 1000,
        result: "ok",
        items: [shadowItem("item-x")],
        observations: [
          inspectObservation("obs-foreign-target", "active-item", {
            expectedVersion: 1,
            evidenceIds: ["ev-foreign-target"],
          }),
        ],
      });

      const result = (await fixture.host.runShadowDiscovery())[0]!;
      expect(result.status).toBe("api_error");
      expect(result.error?.code).toBe("fixture_conflict");
      expect(result.predictions).toEqual([]);

      // The foreign item and its evidence/inbox are untouched and no fixture item was registered.
      expect(await store.getItem("active-item")).toEqual(foreignItemBefore);
      expect(await store.listEvidence("active-item")).toEqual(foreignEvidenceBefore);
      expect(await store.getItem("item-x")).toBeUndefined();
      expect((await store.readAudit({ limit: 100 })).entries.length).toBe(
        auditBefore.entries.length,
      );
      expect(await store.listInbox("active-item")).toHaveLength(1);

      // Shadow read APIs never expose a foreign-namespace item, its history, inbox, or recheck.
      expect(await fixture.host.listItems()).toEqual([]);
      expect(await fixture.host.getItemDetail("active-item")).toBeUndefined();
      expect(await fixture.host.getItemHistory("active-item")).toBeUndefined();
      expect(await fixture.host.listInbox()).toEqual([]);
      expect(
        await codeOf(() =>
          fixture.host.explainItemStage("active-item", "verify", SHADOW_BASE + 1000),
        ),
      ).toBe("item_unknown");
      expect(
        await codeOf(() =>
          fixture.host.recheckItem(
            "active-item",
            { version: 1, revision: "rev-active-item-1", epoch: 1 },
            SHADOW_BASE + 1000,
          ),
        ),
      ).toBe("item_unknown");
    } finally {
      await fixture.cleanup();
      home.cleanup();
    }
  });

  it("shares a repo blocker carried by another item across the repo without leaking an item blocker", async () => {
    const snapshot = parseCoordinationSnapshot({
      policy: shadowPolicy(),
      items: {
        "item-a": shadowItem("item-a"),
        "item-b": shadowItem("item-b", {
          blockers: [
            {
              code: "repo_blocked",
              scope: "repo",
              repo: "repo-alpha",
              reasonKey: "runner-offline",
            },
          ],
        }),
        "item-c": shadowItem("item-c", {
          blockers: [
            {
              code: "human_required",
              scope: "item",
              itemId: "item-c",
              reasonKey: "approve-c",
            },
          ],
        }),
      },
      evidence: [],
      claims: [],
    });
    const independent = evaluate(
      snapshot.items["item-a"]!,
      "inspect",
      snapshot,
      SHADOW_BASE + 1000,
    );
    expect(independent.eligible).toBe(false);
    expect(independent.reasons).toEqual([
      { code: "repo_blocked", repo: "repo-alpha", reasonKey: "runner-offline" },
    ]);

    const home = makeTempHome();
    const fixture = await openShadowHost(home.home);
    try {
      writeSnapshot(fixture.files.snapshotPath, {
        schemaVersion: 1,
        policyId: "shadow-pr-check-v1",
        observedAt: SHADOW_BASE + 1000,
        result: "ok",
        items: [
          shadowItem("item-a"),
          shadowItem("item-b", {
            state: "blocked",
            blockers: [
              {
                code: "repo_blocked",
                scope: "repo",
                repo: "repo-alpha",
                reasonKey: "runner-offline",
              },
            ],
          }),
          shadowItem("item-c"),
        ],
        observations: [],
      });
      const result = (await fixture.host.runShadowDiscovery())[0]!;
      expect(result.status).toBe("ok");
      for (const itemId of ["item-a", "item-b", "item-c"]) {
        const prediction = result.predictions.find(
          (entry) => entry.itemId === itemId && entry.stageId === "inspect",
        );
        expect(prediction).toBeDefined();
        expect(prediction?.evaluation.eligible).toBe(false);
        expect(prediction?.evaluation.reasons).toEqual(
          expect.arrayContaining([
            { code: "repo_blocked", repo: "repo-alpha", reasonKey: "runner-offline" },
          ]),
        );
      }
      expect(result.selected).toBeUndefined();
    } finally {
      await fixture.cleanup();
      home.cleanup();
    }
  });

  it("rolls back the whole fixture batch when a later observation is invalid", async () => {
    const home = makeTempHome();
    const fixture = await openShadowHost(home.home);
    try {
      const store = fixture.store();
      const auditBefore = await store.readAudit({ limit: 100 });
      const conflicts = await store.applyFixtureBatch({
        namespace: "shadow-pilot",
        policyHash: SHADOW_POLICY_HASH,
        items: [shadowItem("item-r"), shadowItem("item-s")],
        observations: [
          inspectObservation("obs-r-inspect", "item-r"),
          inspectObservation("obs-s-invalid", "item-s", { expectedVersion: 99 }),
        ],
        now: SHADOW_BASE + 1000,
      });
      expect(conflicts).toMatchObject({
        status: "conflict",
        code: "version_conflict",
        registered: 0,
        observationsApplied: 0,
      });

      expect(await store.listItems()).toEqual([]);
      expect(await store.getItem("item-r")).toBeUndefined();
      expect(await store.getItem("item-s")).toBeUndefined();
      expect(await store.listEvidence("item-r")).toEqual([]);
      expect(await store.listEvidence("item-s")).toEqual([]);
      const index = await store.index();
      expect(index.items).toEqual([]);
      expect(index.evidenceIds).toEqual([]);
      expect(index.evidenceByItem).toEqual({});
      expect((await store.readAudit({ limit: 100 })).entries).toEqual(auditBefore.entries);

      const valid = await store.applyFixtureBatch({
        namespace: "shadow-pilot",
        policyHash: SHADOW_POLICY_HASH,
        items: [shadowItem("item-r")],
        observations: [inspectObservation("obs-r-inspect", "item-r")],
        now: SHADOW_BASE + 1000,
      });
      expect(valid).toMatchObject({
        status: "applied",
        registered: 1,
        observationsApplied: 1,
      });
      expect(await store.getItem("item-r")).toMatchObject({ version: 1 });
      expect((await store.listEvidence("item-r")).map((entry) => entry.id)).toEqual([
        "ev-item-r-inspect",
      ]);
    } finally {
      await fixture.cleanup();
      home.cleanup();
    }
  });
});
