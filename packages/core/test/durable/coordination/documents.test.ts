import { describe, expect, it } from "vitest";

import { isArgosError } from "../../../src/errors.js";
import {
  ClaimSchema,
  EvidenceSchema,
  IdSchema,
  OperationSchema,
  StageAttemptSchema,
  type Claim,
  type Evidence,
  type Operation,
  type StageAttempt,
} from "../../../src/coordination/model.js";
import {
  AUDIT_PAGE_SIZE,
  canonicalizeResources,
  coordinationClaimId,
  coordinationDispatchId,
  emptyIndex,
  hydrateAuditPageDoc,
  hydrateClaimDoc,
  hydrateCoordinationIndex,
  hydrateDispatchDoc,
  hydrateEvidenceDoc,
  hydrateInboxDoc,
  hydrateItemDoc,
  hydrateOperationDoc,
  hydrateRunLinkDoc,
  inboxDedupeKey,
  inboxIdForDedupe,
  operationKeyDigest,
  resolveCanonicalResources,
  type AuditPage,
  type InboxEntry,
  type ItemDoc,
  type RunLink,
} from "../../../src/durable/coordination/documents.js";
import { BASE, POLICY_HASH, sampleItem } from "./support.js";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return isArgosError(error) ? error.code : `<not ArgosError: ${String(error)}>`;
  }
  return "<did not throw>";
}

function goodItem(): ItemDoc {
  return {
    item: sampleItem(),
    observationDigests: { "obs-a-inspect": "a".repeat(64) },
    settlementDigests: { "settle-a": "b".repeat(64) },
    retryUsage: { "1:inspect": 0 },
    updatedAt: BASE,
  };
}

function goodEvidence(): Evidence {
  return EvidenceSchema.parse({
    id: "ev-a-inspect",
    itemId: "item-a",
    epoch: 1,
    revision: "rev-a-1",
    fact: "inspection_ok",
    producer: "stage:inspect",
    dispatchId: "dispatch-a-inspect-1",
    observationId: "obs-a-inspect",
    observedAt: BASE,
    reference: { type: "step-result", dispatchId: "dispatch-a-inspect-1" },
  });
}

function goodDispatch(): StageAttempt {
  return StageAttemptSchema.parse({
    itemId: "item-a",
    epoch: 1,
    revision: "rev-a-1",
    stageId: "inspect",
    attempt: 1,
    dispatchId: "dispatch-a-inspect-1",
    irHash: "c".repeat(64),
    status: "active",
    startedAt: BASE,
  });
}

function goodRunLink(): RunLink {
  return {
    runId: "run-a-inspect-1",
    dispatchId: "dispatch-a-inspect-1",
    itemId: "item-a",
    epoch: 1,
    revision: "rev-a-1",
    stageId: "inspect",
    attempt: 1,
    taskId: "42",
    irHash: "c".repeat(64),
    createdAt: BASE,
  };
}

function goodClaim(): Claim {
  return ClaimSchema.parse({
    id: "claim-a",
    resourceKey: "repo:repo-alpha",
    aliasesUsed: ["checkout:va/repo-alpha"],
    ownerDispatchId: "dispatch-a-inspect-1",
    status: "held",
    itemId: "item-a",
    stageId: "inspect",
    epoch: 1,
    acquiredAt: BASE,
  });
}

function goodOperation(): Operation {
  return OperationSchema.parse({
    id: "op-a-comment",
    operationKey: {
      itemId: "item-a",
      revision: "rev-a-1",
      action: "comment",
      target: "pr:repo-alpha:101",
    },
    status: "unknown",
    at: BASE,
    stageId: "inspect",
    epoch: 1,
    errorCode: "executor_unreachable",
  });
}

function goodInbox(): InboxEntry {
  const digest = inboxDedupeKey("item-a", "rev-a-1", "approve:#101");
  return {
    id: inboxIdForDedupe(digest),
    dedupeKey: digest,
    itemId: "item-a",
    revision: "rev-a-1",
    epoch: 1,
    stageId: "inspect",
    reasonKey: "approve:#101",
    code: "human_required",
    scope: "item",
    provenance: { type: "step-result", dispatchId: "dispatch-a-inspect-1" },
    openedAt: BASE,
    lastSeenAt: BASE,
    status: "open",
  };
}

function goodAuditPage(): AuditPage {
  return {
    page: 1,
    entries: [
      {
        seq: 1,
        at: BASE,
        kind: "item_registered",
        itemId: "item-a",
        revision: "rev-a-1",
        epoch: 1,
      },
    ],
  };
}

describe("coordination documents: strict hydration round-trip", () => {
  it("round-trips every document family and index through its hydrator", () => {
    expect(hydrateItemDoc(goodItem())).toEqual(goodItem());
    expect(hydrateEvidenceDoc(goodEvidence())).toEqual(goodEvidence());
    expect(hydrateDispatchDoc(goodDispatch())).toEqual(goodDispatch());
    expect(hydrateRunLinkDoc(goodRunLink())).toEqual(goodRunLink());
    expect(hydrateClaimDoc(goodClaim())).toEqual(goodClaim());
    expect(hydrateOperationDoc(goodOperation())).toEqual(goodOperation());
    expect(hydrateInboxDoc(goodInbox())).toEqual(goodInbox());
    expect(hydrateAuditPageDoc(goodAuditPage())).toEqual(goodAuditPage());
    const index = emptyIndex();
    index.items.push("item-a");
    index.resourceAliases["repo:repo-alpha"] = ["checkout:va/repo-alpha"];
    expect(hydrateCoordinationIndex(index)).toEqual(index);
  });

  it("refuses unknown keys and wrong shapes in every family (fail closed)", () => {
    const bad: [string, () => unknown][] = [
      ["item", () => ({ ...goodItem(), surprise: true })],
      ["item wrong type", () => ({ ...goodItem(), updatedAt: "now" })],
      ["item nested unknown", () => ({ ...goodItem(), item: { ...goodItem().item, extra: 1 } })],
      ["evidence", () => ({ ...goodEvidence(), surprise: true })],
      ["evidence wrong type", () => ({ ...goodEvidence(), epoch: "1" })],
      ["dispatch", () => ({ ...goodDispatch(), surprise: true })],
      ["dispatch wrong status", () => ({ ...goodDispatch(), status: "launched" })],
      ["run link", () => ({ ...goodRunLink(), surprise: true })],
      ["run link wrong attempt", () => ({ ...goodRunLink(), attempt: 0 })],
      ["claim", () => ({ ...goodClaim(), surprise: true })],
      ["claim wrong status", () => ({ ...goodClaim(), status: "lost" })],
      ["operation", () => ({ ...goodOperation(), surprise: true })],
      ["operation wrong status", () => ({ ...goodOperation(), status: "done" })],
      ["inbox", () => ({ ...goodInbox(), surprise: true })],
      ["inbox wrong status", () => ({ ...goodInbox(), status: "closed" })],
      ["audit page", () => ({ ...goodAuditPage(), surprise: true })],
      [
        "audit page too large",
        () => ({
          page: 1,
          entries: Array.from({ length: AUDIT_PAGE_SIZE + 1 }, (_unused, index) => ({
            seq: index + 1,
            at: BASE,
            kind: "item_registered",
          })),
        }),
      ],
      ["index", () => ({ ...emptyIndex(), surprise: true })],
      ["index wrong type", () => ({ ...emptyIndex(), items: [1] })],
      ["index missing audit", () => {
        const { audit: _drop, ...rest } = emptyIndex();
        return rest;
      }],
    ];
    const hydrators: [string, (value: unknown) => unknown][] = [
      ["item", hydrateItemDoc],
      ["item wrong type", hydrateItemDoc],
      ["item nested unknown", hydrateItemDoc],
      ["evidence", hydrateEvidenceDoc],
      ["evidence wrong type", hydrateEvidenceDoc],
      ["dispatch", hydrateDispatchDoc],
      ["dispatch wrong status", hydrateDispatchDoc],
      ["run link", hydrateRunLinkDoc],
      ["run link wrong attempt", hydrateRunLinkDoc],
      ["claim", hydrateClaimDoc],
      ["claim wrong status", hydrateClaimDoc],
      ["operation", hydrateOperationDoc],
      ["operation wrong status", hydrateOperationDoc],
      ["inbox", hydrateInboxDoc],
      ["inbox wrong status", hydrateInboxDoc],
      ["audit page", hydrateAuditPageDoc],
      ["audit page too large", hydrateAuditPageDoc],
      ["index", hydrateCoordinationIndex],
      ["index wrong type", hydrateCoordinationIndex],
      ["index missing audit", hydrateCoordinationIndex],
    ];
    expect(hydrators.map(([name]) => name)).toEqual(bad.map(([name]) => name));
    for (const [name, build] of bad) {
      const hydrate = hydrators.find(([label]) => label === name)?.[1];
      expect(hydrate).toBeDefined();
      expect(codeOf(() => hydrate!(build())), name).toBe("invalid_request");
    }
  });
});

describe("coordination keys and canonical resources", () => {
  it("derives deterministic ids and operation/inbox digests", () => {
    const item = IdSchema.parse("item-a");
    const dispatchA = coordinationDispatchId(item, 1, "inspect", 1);
    const dispatchB = coordinationDispatchId(item, 1, "inspect", 1);
    expect(dispatchA).toBe(dispatchB);
    expect(dispatchA).toMatch(/^dispatch-[0-9a-f]{32}$/);
    expect(coordinationDispatchId(item, 2, "inspect", 1)).not.toBe(dispatchA);
    expect(coordinationDispatchId(item, 1, "verify", 1)).not.toBe(dispatchA);
    expect(coordinationDispatchId(item, 1, "inspect", 2)).not.toBe(dispatchA);

    expect(coordinationClaimId(dispatchA, "repo:repo-alpha")).toBe(
      coordinationClaimId(dispatchA, "repo:repo-alpha"),
    );
    const key = goodOperation().operationKey;
    expect(operationKeyDigest(key)).toMatch(/^[0-9a-f]{64}$/);
    expect(inboxDedupeKey("item-a", "rev-a-1", "approve:#101")).toMatch(/^[0-9a-f]{64}$/);
    expect(inboxIdForDedupe(inboxDedupeKey("item-a", "rev-a-1", "approve:#101"))).toMatch(
      /^inbox-[0-9a-f]{32}$/,
    );
    expect(POLICY_HASH).toHaveLength(64);
  });

  it("resolves aliases to canonical whole-home resources and keeps canonical keys stable", () => {
    const aliases = {
      "repo:repo-alpha": ["checkout:va/repo-alpha", "playbook:inspect-pr"],
      "pr:repo-alpha:101": ["bitbucket:pullrequest:repo-alpha:101", "item:item-a"],
    };
    expect(resolveCanonicalResources("repo:repo-alpha", aliases)).toEqual(["repo:repo-alpha"]);
    expect(resolveCanonicalResources("checkout:va/repo-alpha", aliases)).toEqual(["repo:repo-alpha"]);
    expect(resolveCanonicalResources("unknown:key", aliases)).toEqual(["unknown:key"]);
    expect(
      canonicalizeResources(
        ["repo:repo-alpha", "checkout:va/repo-alpha", "playbook:inspect-pr", "other:key"],
        aliases,
      ),
    ).toEqual(["other:key", "repo:repo-alpha"]);
  });
});
