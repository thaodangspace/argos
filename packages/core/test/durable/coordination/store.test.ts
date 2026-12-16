import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineDoc,
  defineDocFamily,
  type JsonObject,
} from "@earendil-works/pi-durable";

import { describe, expect, it } from "vitest";

import { isArgosError } from "../../../src/errors.js";
import {
  ARGOS_COORDINATION_ITEM_KIND,
  ARGOS_COORDINATION_INDEX_KIND,
  AUDIT_PAGE_LIMIT,
  AUDIT_PAGE_SIZE,
  writeDraft,
} from "../../../src/durable/coordination/documents.js";
import {
  BASE,
  STORAGE_KINDS,
  dependency,
  makeFixture,
  sampleItem,
  sampleObservation,
  sampleSettlement,
  type HostFixture,
  type StorageKind,
} from "./support.js";

const RawItemFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: ARGOS_COORDINATION_ITEM_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => JSON.parse(JSON.stringify(seed)) as JsonObject,
  checkpointWhen: () => true,
});

const RawIndexDoc = defineDoc<JsonObject>({
  kind: ARGOS_COORDINATION_INDEX_KIND,
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

async function errorCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return isArgosError(error) ? error.code : `<not ArgosError: ${String(error)}>`;
  }
  return "<did not throw>";
}

async function withFixture(
  kind: StorageKind,
  run: (fixture: HostFixture) => Promise<void>,
): Promise<void> {
  const fixture = await makeFixture(kind);
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

for (const kind of STORAGE_KINDS) {
  describe(`coordination store (${kind})`, () => {
    it("atomically applies an observation with id/digest dedupe, CAS, evidence, inbox, index, and audit", async () => {
      await withFixture(kind, async (fixture) => {
        const { store } = fixture;
        expect((await store.registerItem(sampleItem(), BASE)).status).toBe("applied");

        const observation = sampleObservation();
        const inbox = {
          itemId: "item-a",
          revision: "rev-a-1",
          epoch: 1,
          stageId: "inspect",
          reasonKey: "approve:#101@h1",
          code: "human_required",
          scope: "item" as const,
          note: "waiting for a person",
        };
        const applied = await store.applyObservation(observation, BASE + 1, { inbox });
        expect(applied.status).toBe("applied");
        expect(applied.item?.version).toBe(1);
        expect(applied.inbox?.status).toBe("open");

        expect(await store.getItem("item-a")).toMatchObject({ version: 1, epoch: 1 });
        const evidence = await store.getEvidence("ev:obs-a-inspect");
        expect(evidence).toMatchObject({
          itemId: "item-a",
          fact: "inspection_ok",
          producer: "stage:inspect",
          epoch: 1,
          revision: "rev-a-1",
        });
        expect((await store.listEvidence("item-a")).map((entry) => entry.id)).toEqual([
          "ev:obs-a-inspect",
        ]);
        const index = await store.index();
        expect(index.evidenceIds).toEqual(["ev:obs-a-inspect"]);
        expect(index.evidenceByItem["item-a"]).toEqual(["ev:obs-a-inspect"]);
        const inboxEntry = await store.findInbox("item-a", "rev-a-1", "approve:#101@h1");
        expect(inboxEntry).toMatchObject({ status: "open", openedAt: BASE + 1, lastSeenAt: BASE + 1 });
        expect((await store.listInbox("item-a")).map((entry) => entry.id)).toEqual([
          inboxEntry?.id,
        ]);

        // The same id + payload is a duplicate even when the envelope expectedVersion differs.
        expect((await store.applyObservation({ ...observation, expectedVersion: 999 }, BASE + 2)).status).toBe(
          "duplicate",
        );
        // The same id + a different payload is a conflict and writes nothing.
        const conflict = await store.applyObservation({ ...observation, note: "changed" }, BASE + 3);
        expect(conflict.status).toBe("conflict");
        expect(conflict.code).toBe("observation_conflict");
        expect(await store.getEvidence("ev:new-from-conflict")).toBeUndefined();

        // CAS failure writes no observation digest and no evidence.
        const wrongVersion = sampleObservation({
          id: "obs-wrong-version",
          fact: "checks_verified",
          producer: "stage:verify",
          dispatchId: "dispatch-a-verify-1",
          expectedVersion: 0,
          reference: { type: "step-result", dispatchId: "dispatch-a-verify-1" },
        });
        const cas = await store.applyObservation(wrongVersion, BASE + 4);
        expect(cas.status).toBe("conflict");
        expect(cas.code).toBe("version_conflict");
        expect(await store.getEvidence("ev:obs-wrong-version")).toBeUndefined();
        expect((await store.readItemState("item-a"))?.observationDigests["obs-wrong-version"]).toBeUndefined();

        // Stale epoch/revision stores the digest (for idempotent replay) but produces no evidence.
        const stale = sampleObservation({
          id: "obs-stale-epoch",
          epoch: 2,
          revision: "rev-a-2",
          expectedVersion: 1,
          reference: { type: "step-result", dispatchId: "dispatch-stale" },
        });
        const staleResult = await store.applyObservation(stale, BASE + 5);
        expect(staleResult.status).toBe("stale");
        expect(staleResult.code).toBe("stale_epoch");
        expect(await store.getEvidence("ev:obs-stale-epoch")).toBeUndefined();
        expect((await store.readItemState("item-a"))?.observationDigests["obs-stale-epoch"]).toBeDefined();
        expect((await store.applyObservation(stale, BASE + 6)).status).toBe("duplicate");

        const audit = await store.readAudit({ limit: 50 });
        expect(audit.entries.map((entry) => entry.kind)).toEqual(
          expect.arrayContaining(["item_registered", "observation_applied", "observation_stale", "inbox_opened"]),
        );
        expect(audit.entries[0]?.seq).toBeGreaterThan(audit.entries[1]?.seq ?? 0);
      });
    });

    it("persists head-changed stale marking and negative observation transitive revocation", async () => {
      await withFixture(kind, async ({ store }) => {
        await store.registerItem(sampleItem(), BASE);
        const parent = await store.applyObservation(
          sampleObservation({
            id: "obs-parent",
            expectedVersion: 0,
            evidenceIds: ["ev-parent"],
          }),
          BASE + 1,
        );
        expect(parent.status).toBe("applied");
        const child = await store.applyObservation(
          sampleObservation({
            id: "obs-child",
            expectedVersion: 1,
            fact: "checks_verified",
            producer: "stage:verify",
            dispatchId: "dispatch-a-verify-1",
            evidenceIds: ["ev-child"],
            derivedFrom: ["ev-parent"],
            reference: { type: "step-result", dispatchId: "dispatch-a-verify-1" },
          }),
          BASE + 2,
        );
        expect(child.status).toBe("applied");
        expect((await store.getEvidence("ev-child"))?.derivedFrom).toEqual(["ev-parent"]);

        const revoke = await store.applyObservation(
          sampleObservation({
            id: "obs-revoke",
            kind: "negative_observation",
            outcome: "revoked",
            expectedVersion: 2,
            invalidatesEvidenceIds: ["ev-parent"],
            note: "CI approval revoked",
          }),
          BASE + 3,
        );
        expect(revoke.status).toBe("applied");
        expect(revoke.item?.version).toBe(3);
        expect(await store.getEvidence("ev-parent")).toMatchObject({
          status: "revoked",
          revokedByObservationId: "obs-revoke",
        });
        expect(await store.getEvidence("ev-child")).toMatchObject({
          status: "revoked",
          invalidatedByObservationId: "obs-revoke",
        });

        const head = await store.applyObservation(
          sampleObservation({
            id: "obs-head-h2",
            kind: "head_changed",
            head: "h2",
            epoch: 2,
            revision: "rev-a-2",
            expectedVersion: 3,
            observedAt: BASE + 4,
          }),
          BASE + 5,
        );
        expect(head.status).toBe("applied");
        expect(head.item).toMatchObject({ epoch: 2, revision: "rev-a-2", head: "h2", version: 4 });
        // The earlier epoch's evidence stays revoked; it never revives on H1 -> H2 -> H1 return.
        expect((await store.getEvidence("ev-parent"))?.status).toBe("revoked");
        expect((await store.getEvidence("ev-child"))?.status).toBe("revoked");
      });
    });

    it("rejects dependency cycles even when the target item is created later, and maintains reverse deps", async () => {
      await withFixture(kind, async ({ store }) => {
        await store.registerItem(sampleItem({ id: "item-a" }), BASE);
        await store.registerItem(
          sampleItem({ id: "item-b", externalKey: "bitbucket:workspace:repo-alpha:pr:102" }),
          BASE,
        );
        const linked = await store.setDependencies("item-b", [dependency("item-a")], 0, BASE + 1);
        expect(linked.status).toBe("applied");
        expect(linked.item?.version).toBe(1);
        expect((await store.getItem("item-b"))?.dependencies).toEqual([dependency("item-a")]);
        expect((await store.index()).reverseDependencies["item-a"]).toEqual(["item-b"]);

        await store.registerItem(
          sampleItem({
            id: "item-c",
            externalKey: "bitbucket:workspace:repo-alpha:pr:103",
            dependencies: [dependency("item-d")],
          }),
          BASE + 2,
        );
        const reverse = (await store.index()).reverseDependencies;
        expect(reverse["item-d"]).toEqual(["item-c"]);

        const closing = await store.registerItem(
          sampleItem({
            id: "item-d",
            externalKey: "bitbucket:workspace:repo-alpha:pr:104",
            dependencies: [dependency("item-c")],
          }),
          BASE + 3,
        );
        expect(closing.status).toBe("conflict");
        expect(closing.code).toBe("dependency_cycle");
        expect(closing.cycle).not.toBeNull();
        expect(await store.getItem("item-d")).toBeUndefined();
        expect((await store.index()).reverseDependencies["item-c"]).toBeUndefined();

        const duplicate = await store.setDependencies(
          "item-b",
          [dependency("item-a"), dependency("item-a")],
          1,
          BASE + 4,
        );
        expect(duplicate.status).toBe("conflict");
        expect(duplicate.code).toBe("duplicate_dependency");
        expect((await store.getItem("item-b"))?.version).toBe(1);

        const epochConflict = await store.setDependencies("item-b", [], 1, BASE + 5, {
          expectedEpoch: 99,
        });
        expect(epochConflict.status).toBe("conflict");
        expect(epochConflict.code).toBe("epoch_conflict");

        const removed = await store.setDependencies("item-b", [], 1, BASE + 6);
        expect(removed.status).toBe("applied");
        expect(removed.item?.version).toBe(2);
        expect((await store.index()).reverseDependencies["item-a"]).toBeUndefined();
      });
    });

    it("locks global canonical resources, resolves aliases, locks all-or-none, and preserves released claims", async () => {
      await withFixture(kind, async ({ store }) => {
        await store.registerItem(sampleItem({ id: "item-a" }), BASE);
        await store.registerItem(
          sampleItem({ id: "item-b", externalKey: "bitbucket:workspace:repo-alpha:pr:102" }),
          BASE,
        );
        await store.setResourceAliases(
          {
            "repo:repo-alpha": ["checkout:va/repo-alpha", "playbook:inspect-pr"],
            "pr:repo-alpha:101": ["bitbucket:pullrequest:repo-alpha:101", "item:item-a"],
          },
          BASE,
        );

        const acquired = await store.acquireClaims(
          {
            itemId: "item-a",
            epoch: 1,
            stageId: "inspect",
            dispatchId: "dispatch-a",
            resources: ["repo:repo-alpha"],
          },
          BASE + 1,
        );
        expect(acquired.status).toBe("applied");
        expect(acquired.claimIds).toHaveLength(1);
        const claimId = acquired.claimIds![0]!;
        expect(await store.getClaim(claimId)).toMatchObject({
          resourceKey: "repo:repo-alpha",
          status: "held",
          ownerDispatchId: "dispatch-a",
        });
        expect((await store.getResourceClaim("checkout:va/repo-alpha"))?.id).toBe(claimId);

        // A second item asking through an alias gets resource_busy and no partial claim on the
        // free resource in the same request.
        const busy = await store.acquireClaims(
          {
            itemId: "item-b",
            epoch: 1,
            stageId: "inspect",
            dispatchId: "dispatch-b",
            resources: ["state:free-resource", "checkout:va/repo-alpha"],
          },
          BASE + 2,
        );
        expect(busy.status).toBe("conflict");
        expect(busy.code).toBe("resource_busy");
        expect(busy.resource).toBe("repo:repo-alpha");
        expect(busy.ownerDispatchId).toBe("dispatch-a");
        const afterBusy = await store.index();
        expect(afterBusy.claimIds).toEqual([claimId]);
        expect(afterBusy.activeClaimsByResource["state:free-resource"]).toBeUndefined();
        expect(afterBusy.activeClaimsByResource["repo:repo-alpha"]).toBe(claimId);

        // Replaying the same dispatch/resource is a duplicate, not a second claim.
        const duplicate = await store.acquireClaims(
          {
            itemId: "item-a",
            epoch: 1,
            stageId: "inspect",
            dispatchId: "dispatch-a",
            resources: ["repo:repo-alpha"],
          },
          BASE + 3,
        );
        expect(duplicate.status).toBe("duplicate");
        expect(duplicate.claimIds).toEqual([claimId]);

        const quarantined = await store.quarantineClaim(claimId, "writer_unknown", BASE + 4);
        expect(quarantined.status).toBe("applied");
        expect(quarantined.claim?.status).toBe("quarantined");
        expect((await store.getResourceClaim("repo:repo-alpha"))?.status).toBe("quarantined");

        const unconfirmed = await store.releaseClaim(claimId, BASE + 5, { reason: "operator" });
        expect(unconfirmed.status).toBe("conflict");
        expect(unconfirmed.code).toBe("writer_unknown");
        expect((await store.getClaim(claimId))?.status).toBe("quarantined");

        const released = await store.releaseClaim(claimId, BASE + 6, {
          reason: "operator_reconciled",
          confirmedStopped: true,
        });
        expect(released.status).toBe("applied");
        expect(released.claim?.status).toBe("released");
        expect(await store.getResourceClaim("repo:repo-alpha")).toBeUndefined();
        // Released claim document and provenance are preserved.
        expect((await store.getClaim(claimId))?.releasedAt).toBe(BASE + 6);

        const next = await store.acquireClaims(
          {
            itemId: "item-b",
            epoch: 1,
            stageId: "inspect",
            dispatchId: "dispatch-b",
            resources: ["repo:repo-alpha"],
          },
          BASE + 7,
        );
        expect(next.status).toBe("applied");
        expect(next.claimIds?.[0]).not.toBe(claimId);
        expect((await store.listClaims()).map((entry) => entry.id)).toEqual(
          expect.arrayContaining([claimId, next.claimIds![0]!]),
        );
      });
    });

    it("persists settlement evidence, attempt, dispatch/run link, and never releases claims automatically", async () => {
      await withFixture(kind, async ({ store }) => {
        await store.registerItem(sampleItem(), BASE);
        await store.acquireClaims(
          {
            itemId: "item-a",
            epoch: 1,
            stageId: "inspect",
            dispatchId: "dispatch-a-inspect-1",
            resources: ["repo:repo-alpha"],
          },
          BASE,
        );
        const settled = await store.applySettlement(
          sampleSettlement({ expectedVersion: 0 }),
          BASE + 1,
          { goal: "inspection_ok" },
        );
        expect(settled.status).toBe("applied");
        expect(settled.item).toMatchObject({ state: "done", version: 1 });
        expect(await store.getEvidence("ev-settle-inspect")).toMatchObject({
          fact: "inspection_ok",
          producer: "stage:inspect",
          dispatchId: "dispatch-a-inspect-1",
        });
        expect(await store.getDispatch("dispatch-a-inspect-1")).toMatchObject({
          status: "succeeded",
          runId: "run-a-inspect-1",
        });
        const link = await store.getRunLink("run-a-inspect-1");
        expect(link).toMatchObject({
          dispatchId: "dispatch-a-inspect-1",
          itemId: "item-a",
          stageId: "inspect",
          attempt: 1,
        });
        expect((await store.getRunLinkByDispatch("dispatch-a-inspect-1"))?.runId).toBe(
          "run-a-inspect-1",
        );
        const index = await store.index();
        expect(index.dispatchToRun["dispatch-a-inspect-1"]).toBe("run-a-inspect-1");
        expect(index.runToDispatch["run-a-inspect-1"]).toBe("dispatch-a-inspect-1");

        // A terminal run is not proof the writer stopped: the claim remains active.
        const claim = await store.getResourceClaim("repo:repo-alpha");
        expect(claim?.status).toBe("held");
        expect(claim?.ownerDispatchId).toBe("dispatch-a-inspect-1");

        // Replaying the settlement is a duplicate and writes nothing.
        expect((await store.applySettlement(sampleSettlement(), BASE + 2)).status).toBe("duplicate");

        // A failed settlement records retry usage and fails at its default budget (0 retries).
        await store.registerItem(
          sampleItem({ id: "item-b", externalKey: "bitbucket:workspace:repo-alpha:pr:102" }),
          BASE,
        );
        const failed = await store.applySettlement(
          sampleSettlement({
            id: "settle-b-1",
            itemId: "item-b",
            dispatchId: "dispatch-b-inspect-1",
            runId: "run-b-inspect-1",
            fact: undefined,
            producer: undefined,
            evidenceId: undefined,
            reference: undefined,
            expectedVersion: 0,
            status: "failed",
            errorCode: "step_failed",
            stageId: "inspect",
          }),
          BASE + 3,
          { retryLimit: 0 },
        );
        expect(failed.status).toBe("applied");
        expect(failed.retryExhausted).toBe(true);
        expect(failed.retryUsage).toBe(1);
        expect(failed.item).toMatchObject({ state: "failed", version: 1 });
      });
    });

    it("dedupes inbox entries, resolves them, and makes observation+inbox atomic", async () => {
      await withFixture(kind, async ({ store }) => {
        await store.registerItem(sampleItem(), BASE);
        const first = await store.recordInbox(
          {
            itemId: "item-a",
            revision: "rev-a-1",
            epoch: 1,
            reasonKey: "approve:#101@h1",
            code: "human_required",
            scope: "item",
          },
          BASE,
        );
        expect(first.status).toBe("applied");
        const inboxId = first.inbox!.id;

        const second = await store.recordInbox(
          {
            itemId: "item-a",
            revision: "rev-a-1",
            epoch: 1,
            reasonKey: "approve:#101@h1",
            code: "human_required",
            scope: "item",
            note: "seen again",
          },
          BASE + 100,
        );
        expect(second.status).toBe("duplicate");
        expect(second.inbox).toMatchObject({
          id: inboxId,
          openedAt: BASE,
          lastSeenAt: BASE + 100,
        });
        expect(await store.listInbox("item-a")).toHaveLength(1);
        expect((await store.index()).inboxIds).toEqual([inboxId]);

        const resolved = await store.resolveInbox(inboxId, BASE + 200);
        expect(resolved.status).toBe("applied");
        expect(resolved.inbox).toMatchObject({ status: "resolved", resolvedAt: BASE + 200 });
        expect((await store.resolveInbox(inboxId, BASE + 201)).status).toBe("duplicate");

        // A conflicting observation must not open a new inbox entry in the same commit.
        const badObs = sampleObservation({ id: "obs-bad", expectedVersion: 99 });
        const refused = await store.applyObservation(badObs, BASE + 300, {
          inbox: { itemId: "item-a", revision: "rev-a-1", reasonKey: "approve:#bad" },
        });
        expect(refused.status).toBe("conflict");
        expect(await store.findInbox("item-a", "rev-a-1", "approve:#bad")).toBeUndefined();

        // A stale observation (digest recorded) with an inbox option writes both atomically.
        const staleObs = sampleObservation({
          id: "obs-stale-with-inbox",
          epoch: 2,
          revision: "rev-a-2",
          expectedVersion: 0,
        });
        const stale = await store.applyObservation(staleObs, BASE + 400, {
          inbox: { itemId: "item-a", revision: "rev-a-2", reasonKey: "review:#101" },
        });
        expect(stale.status).toBe("stale");
        expect(stale.inbox?.status).toBe("open");
        expect(await store.findInbox("item-a", "rev-a-2", "review:#101")).toBeDefined();
      });
    });

    it("dedupes operations by operation key (no run/attempt) and preserves unknown operations", async () => {
      await withFixture(kind, async ({ store }) => {
        await store.registerItem(sampleItem(), BASE);
        const operation = {
          id: "op-a-comment",
          operationKey: {
            itemId: "item-a",
            revision: "rev-a-1",
            action: "comment",
            target: "pr:repo-alpha:101",
          },
          status: "planned" as const,
          at: BASE,
          stageId: "inspect",
          epoch: 1,
        };
        const recorded = await store.recordOperation(operation, BASE);
        expect(recorded.status).toBe("applied");
        expect(recorded.operationId).toBe("op-a-comment");

        // A retry with a different operation id and different stage/epoch under the same
        // operation key returns the original intent and does not duplicate.
        const retried = await store.recordOperation(
          {
            ...operation,
            id: "op-a-comment-retry",
            stageId: "verify",
            epoch: 2,
          },
          BASE + 1,
        );
        expect(retried.status).toBe("duplicate");
        expect(retried.operationId).toBe("op-a-comment");
        expect(await store.getOperation("op-a-comment-retry")).toBeUndefined();
        expect((await store.index()).operationIds).toEqual(["op-a-comment"]);

        const unknown = await store.setOperationStatus(
          "op-a-comment",
          { status: "unknown", errorCode: "executor_unreachable", note: "response lost" },
          BASE + 2,
        );
        expect(unknown.status).toBe("applied");
        expect(unknown.operation).toMatchObject({
          status: "unknown",
          errorCode: "executor_unreachable",
        });
        expect((await store.getOperationByKey(operation.operationKey))?.status).toBe("unknown");

        const confirmed = await store.setOperationStatus(
          "op-a-comment",
          { status: "confirmed", note: "readback verified" },
          BASE + 3,
        );
        expect(confirmed.status).toBe("applied");
        expect(confirmed.operation?.status).toBe("confirmed");
        const audit = await store.readAudit({ limit: 20 });
        expect(audit.entries.some((entry) => entry.kind === "operation_updated")).toBe(true);
      });
    });

    it("bounds and pages audit while preserving blockers, claims, uncertain operations, and provenance", async () => {
      await withFixture(kind, async ({ store }) => {
        await store.registerItem(
          sampleItem({
            blockers: [
              {
                code: "human_required",
                scope: "item",
                itemId: "item-a",
                reasonKey: "approve:#101@h1",
              },
            ],
          }),
          BASE,
        );
        await store.applyObservation(
          sampleObservation({
            id: "obs-with-provenance",
            evidenceIds: ["ev-provenance"],
          }),
          BASE + 1,
        );
        await store.acquireClaims(
          {
            itemId: "item-a",
            epoch: 1,
            stageId: "inspect",
            dispatchId: "dispatch-a",
            resources: ["repo:repo-alpha"],
          },
          BASE + 2,
        );
        await store.recordOperation(
          {
            id: "op-unknown",
            operationKey: {
              itemId: "item-a",
              revision: "rev-a-1",
              action: "merge",
              target: "pr:repo-alpha:101",
            },
            status: "unknown",
            at: BASE + 3,
          },
          BASE + 3,
        );

        const filler = AUDIT_PAGE_SIZE * AUDIT_PAGE_LIMIT + 20;
        for (let index = 0; index < filler; index += 1) {
          await store.recordInbox(
            {
              itemId: "item-a",
              revision: `rev-${index}`,
              epoch: 1,
              reasonKey: `fill:${index}`,
              code: "human_required",
              scope: "item",
            },
            BASE + 10 + index,
          );
        }

        const index = await store.index();
        expect(index.audit.pages.length).toBeLessThanOrEqual(AUDIT_PAGE_LIMIT);
        expect(index.audit.pages.length).toBe(AUDIT_PAGE_LIMIT);
        expect(index.audit.droppedPages).toBeGreaterThan(0);

        const page = await store.readAudit({ limit: 10 });
        expect(page.entries).toHaveLength(10);
        expect(page.truncated).toBe(true);
        expect(page.pagesRetained).toBeLessThanOrEqual(AUDIT_PAGE_LIMIT);
        expect(page.droppedPages).toBeGreaterThan(0);
        for (let position = 1; position < page.entries.length; position += 1) {
          expect(page.entries[position]!.seq).toBeLessThan(page.entries[position - 1]!.seq);
        }
        const older = await store.readAudit({
          limit: 5,
          beforeSeq: page.entries[page.entries.length - 1]!.seq,
        });
        expect(older.entries.every((entry) => entry.seq < page.entries[page.entries.length - 1]!.seq)).toBe(
          true,
        );
        expect(older.entries.length).toBeGreaterThan(0);

        // Essential state is not stored only in audit and survives audit page trimming.
        expect((await store.getItem("item-a"))?.blockers).toEqual([
          {
            code: "human_required",
            scope: "item",
            itemId: "item-a",
            reasonKey: "approve:#101@h1",
          },
        ]);
        expect(await store.getEvidence("ev-provenance")).toMatchObject({
          reference: { type: "step-result", dispatchId: "dispatch-a-inspect-1" },
        });
        expect((await store.getResourceClaim("repo:repo-alpha"))?.status).toBe("held");
        expect((await store.getOperation("op-unknown"))?.status).toBe("unknown");
        expect((await store.getResourceClaim("repo:repo-alpha"))?.ownerDispatchId).toBe("dispatch-a");
      });
    });

    it("fails closed with invalid_request on a corrupt item or index row", async () => {
      await withFixture(kind, async (fixture) => {
        const { store, host } = fixture;
        await store.registerItem(sampleItem(), BASE);
        await host.harness.commit(async (tx) => {
          const draft = await tx.doc(RawItemFamily, "item-a", {});
          writeDraft(draft, { item: { broken: true }, extra: "hand-edited" });
        }, host.context);

        expect(await errorCode(() => store.getItem("item-a"))).toBe("invalid_request");
        expect(await errorCode(() => store.readItemState("item-a"))).toBe("invalid_request");
        expect(
          await errorCode(() => store.applyObservation(sampleObservation(), BASE + 1)),
        ).toBe("invalid_request");
      });

      await withFixture(kind, async (fixture) => {
        const { store, host } = fixture;
        await store.registerItem(sampleItem(), BASE);
        await host.harness.commit(async (tx) => {
          const draft = await tx.doc(RawIndexDoc);
          writeDraft(draft, { items: "not-an-array", surprise: true });
        }, host.context);
        expect(await errorCode(() => store.index())).toBe("invalid_request");
        expect(await errorCode(() => store.listItems())).toBe("invalid_request");
      });
    });
  });
}
