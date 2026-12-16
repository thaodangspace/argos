import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  createCoordinationState,
  findDependencyCycle,
  parseObservation,
  parseWorkItem,
  payloadDigest,
  reduceDependencies,
  reduceObservation,
  reduceSettlement,
} from "../../src/coordination/evidence.js";
import {
  EvidenceSchema,
  StageSettlementSchema,
  type Dependency,
  type Evidence,
  type Observation,
  type StageSettlement,
  type WorkItem,
} from "../../src/coordination/model.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../fixtures/coordination/pilot.json", import.meta.url),
    "utf8",
  ),
) as {
  scenarios: Array<{ id: string; item: WorkItem; now: number }>;
  evidence: unknown[];
  observations: unknown[];
};

const BASE = 1_767_225_600_000;

function itemB(overrides: Partial<WorkItem> = {}): WorkItem {
  const source = fixture.scenarios.find((scenario) => scenario.id === "B_independent_eligible");
  if (source === undefined) throw new Error("fixture scenario missing");
  return parseWorkItem({ ...source.item, ...overrides });
}

function observation(overrides: Partial<Observation> = {}): Observation {
  return parseObservation({
    id: "obs-x",
    itemId: "item-b",
    epoch: 1,
    revision: "rev-b-1",
    head: "h1",
    kind: "evidence_result",
    observedAt: BASE,
    expectedVersion: 2,
    fact: "inspection_ok",
    outcome: "verified",
    producer: "stage:inspect",
    dispatchId: "dispatch-x",
    reference: { type: "step-result", dispatchId: "dispatch-x" },
    ...overrides,
  });
}

function settlement(overrides: Partial<StageSettlement> = {}): StageSettlement {
  return StageSettlementSchema.parse({
    id: "set-1",
    itemId: "item-b",
    epoch: 1,
    revision: "rev-b-1",
    stageId: "inspect",
    attempt: 1,
    dispatchId: "dispatch-x",
    status: "failed",
    expectedVersion: 2,
    ...overrides,
  });
}

function evidenceEntry(overrides: Partial<Evidence> = {}): Evidence {
  return EvidenceSchema.parse({
    id: "ev-base",
    itemId: "item-b",
    epoch: 1,
    revision: "rev-b-1",
    fact: "inspection_ok",
    producer: "stage:inspect",
    dispatchId: "dispatch-base",
    observationId: "obs-base",
    observedAt: BASE,
    reference: { type: "step-result", dispatchId: "dispatch-base" },
    ...overrides,
  });
}

function activeAttempt(item: WorkItem) {
  return {
    itemId: item.id,
    epoch: item.epoch,
    revision: item.revision,
    stageId: "inspect",
    attempt: 1,
    dispatchId: "dispatch-active",
    status: "active" as const,
    startedAt: BASE - 1000,
  };
}

describe("observation reducer (FR2)", () => {
  it("uses injected now, CAS version, payload dedupe and stale retry semantics", () => {
    const item = itemB();
    const initial = createCoordinationState(item, { updatedAt: BASE - 1 });
    const obs = observation();
    const { expectedVersion: _envelopeVersion, ...payload } = obs;
    const digest = payloadDigest(payload);

    const missingVersion = reduceObservation(initial, observation({ expectedVersion: undefined }), BASE);
    expect(missingVersion.status).toBe("conflict");
    expect(missingVersion.code).toBe("version_required");

    const wrongVersion = reduceObservation(initial, observation({ expectedVersion: 1 }), BASE);
    expect(wrongVersion.status).toBe("conflict");
    expect(wrongVersion.code).toBe("version_conflict");
    expect(wrongVersion.state).toBe(initial);

    const future = reduceObservation(initial, observation({ observedAt: BASE + 1 }), BASE);
    expect(future.status).toBe("conflict");
    expect(future.code).toBe("observation_from_future");

    const applied = reduceObservation(initial, obs, BASE + 5);
    expect(applied.status).toBe("applied");
    expect(applied.state.updatedAt).toBe(BASE + 5);
    expect(applied.state.item.version).toBe(3);
    expect(applied.state.observationDigests[obs.id]).toBe(digest);
    expect(applied.state.evidence).toHaveLength(1);
    expect(applied.state.evidence[0]?.id).toBe("ev:obs-x");
    expect(initial.item.version).toBe(2);

    // Same id + same semantic payload is a duplicate even after the item version has moved on.
    const duplicate = reduceObservation(applied.state, obs, BASE + 10);
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.state).toBe(applied.state);
    const duplicateNewEnvelope = reduceObservation(
      applied.state,
      observation({ expectedVersion: 99 }),
      BASE + 10,
    );
    expect(duplicateNewEnvelope.status).toBe("duplicate");

    // Same id + different payload is a conflict, never a second mutation.
    const changedPayload = observation({ fact: "checks_verified" });
    const conflict = reduceObservation(applied.state, changedPayload, BASE + 10);
    expect(conflict.status).toBe("conflict");
    expect(conflict.code).toBe("observation_conflict");
    expect(conflict.state).toBe(applied.state);
  });

  it("rejects stale evidence results without evidence or a version bump", () => {
    const initial = createCoordinationState(itemB({ version: 3 }), { updatedAt: BASE });
    const head = observation({
      id: "obs-head-h2",
      kind: "head_changed",
      epoch: 2,
      revision: "rev-b-2",
      head: "h2",
      outcome: "applied",
      fact: undefined,
      producer: undefined,
      dispatchId: undefined,
      reference: undefined,
      expectedVersion: 3,
    });
    const moved = reduceObservation(initial, head, BASE + 10);
    expect(moved.status).toBe("applied");
    expect(moved.state.item.epoch).toBe(2);
    expect(moved.state.item.revision).toBe("rev-b-2");

    const stale = reduceObservation(
      moved.state,
      observation({ expectedVersion: 4, id: "obs-old-result" }),
      BASE + 20,
    );
    expect(stale.status).toBe("stale");
    expect(stale.code).toBe("stale_epoch");
    expect(stale.state.item.version).toBe(4);
    expect(stale.state.evidence).toHaveLength(0);

    const staleRevision = reduceObservation(
      initial,
      observation({
        expectedVersion: 3,
        id: "obs-old-rev",
        epoch: 1,
        revision: "rev-old",
      }),
      BASE + 20,
    );
    expect(staleRevision.status).toBe("stale");
    expect(staleRevision.code).toBe("stale_revision");
    expect(staleRevision.state.evidence).toHaveLength(0);

  });

  it("A -> B -> A creates new revisions and epochs and never restores old evidence", () => {
    let state = createCoordinationState(itemB());
    const first = observation({
      id: "obs-h1-inspect",
      evidenceIds: ["ev-h1-inspect"],
      expectedVersion: 2,
    });
    const applied = reduceObservation(state, first, BASE + 1);
    expect(applied.status).toBe("applied");
    state = applied.state;
    expect(state.evidence[0]?.status).toBeUndefined();

    const toH2 = reduceObservation(
      state,
      observation({
        id: "obs-head-h2",
        kind: "head_changed",
        epoch: 2,
        revision: "rev-b-2",
        head: "h2",
        outcome: "applied",
        fact: undefined,
        producer: undefined,
        dispatchId: undefined,
        reference: undefined,
        expectedVersion: state.item.version,
      }),
      BASE + 10,
    );
    expect(toH2.status).toBe("applied");
    state = toH2.state;
    expect(state.evidence[0]?.status).toBe("stale");
    expect(state.item.epoch).toBe(2);

    const backToH1 = reduceObservation(
      state,
      observation({
        id: "obs-head-h1",
        kind: "head_changed",
        epoch: 3,
        revision: "rev-b-3",
        head: "h1",
        outcome: "applied",
        fact: undefined,
        producer: undefined,
        dispatchId: undefined,
        reference: undefined,
        expectedVersion: state.item.version,
      }),
      BASE + 20,
    );
    expect(backToH1.status).toBe("applied");
    state = backToH1.state;
    expect(state.item.head).toBe("h1");
    expect(state.item.epoch).toBe(3);
    expect(state.evidence[0]?.status).toBe("stale");

    // Even with a head matching the evidence, the old epoch cannot produce evidence again.
    const oldObservationRetry = reduceObservation(
      state,
      observation({
        id: "obs-h1-inspect-again",
        epoch: 1,
        revision: "rev-b-1",
        expectedVersion: state.item.version,
      }),
      BASE + 30,
    );
    expect(oldObservationRetry.status).toBe("stale");
    expect(oldObservationRetry.state.evidence).toHaveLength(1);
  });

  it("revokes direct and transitively derived evidence and bumps the epoch on demand", () => {
    const item = itemB();
    const evidence = [
      evidenceEntry({ id: "ev-base", fact: "ci_approved" }),
      evidenceEntry({
        id: "ev-derived-1",
        fact: "checks_verified",
        derivedFrom: ["ev-base"],
      }),
      evidenceEntry({
        id: "ev-derived-2",
        fact: "checks_verified",
        derivedFrom: ["ev-derived-1"],
      }),
    ];
    const attempt = activeAttempt(item);
    const claim = {
      id: "claim-b",
      resourceKey: "repo:repo-alpha",
      ownerDispatchId: "dispatch-x",
      status: "held" as const,
      itemId: item.id,
      stageId: "inspect",
      epoch: 1,
      acquiredAt: BASE,
    };
    const state = createCoordinationState(item, { evidence, attempts: [attempt], claims: [claim] });
    const negative = observation({
      id: "obs-revoke",
      kind: "negative_observation",
      outcome: "revoked",
      fact: "ci_approved",
      producer: "external-adapter:ci-readback",
      dispatchId: undefined,
      reference: undefined,
      invalidatesEvidenceIds: ["ev-base"],
      epochBump: 4,
      expectedVersion: 2,
    });
    const reduced = reduceObservation(state, negative, BASE + 50);
    expect(reduced.status).toBe("applied");
    expect(reduced.state.item.epoch).toBe(4);
    expect(reduced.state.evidence.map((entry) => entry.status)).toEqual([
      "revoked",
      "revoked",
      "revoked",
    ]);
    for (const entry of reduced.state.evidence) {
      expect(entry.revokedAt).toBe(BASE + 50);
      expect(entry.revokedByObservationId).toBe("obs-revoke");
    }
    expect(reduced.state.attempts[0]?.status).toBe("stale");
    // The claim is never released implicitly by revocation.
    expect(reduced.state.claims).toEqual([claim]);
  });

  it("revokes evidence named by invalidatedByObservationId without relying on array order", () => {
    // The negative observation directly names ev-parent via invalidatedByObservationId.
    const direct = reduceObservation(
      createCoordinationState(itemB(), {
        evidence: [
          evidenceEntry({ id: "ev-parent", invalidatedByObservationId: "obs-revoke-2" }),
          evidenceEntry({ id: "ev-child", derivedFrom: ["ev-parent"] }),
        ],
      }),
      observation({
        id: "obs-revoke-2",
        kind: "negative_observation",
        outcome: "revoked",
        fact: "inspection_ok",
        producer: "external-adapter:ci-readback",
        dispatchId: undefined,
        reference: undefined,
        invalidatesEvidenceIds: [],
        expectedVersion: 2,
      }),
      BASE,
    );
    expect(direct.status).toBe("applied");
    expect(direct.state.evidence.map((entry) => entry.status)).toEqual(["revoked", "revoked"]);
  });

  it("rejects a negative observation epoch bump that does not advance", () => {
    const reduced = reduceObservation(
      createCoordinationState(itemB()),
      observation({
        id: "obs-bad-bump",
        kind: "negative_observation",
        outcome: "revoked",
        fact: "inspection_ok",
        producer: "external-adapter:ci-readback",
        dispatchId: undefined,
        reference: undefined,
        invalidatesEvidenceIds: [],
        epochBump: 1,
        expectedVersion: 2,
      }),
      BASE,
    );
    expect(reduced.status).toBe("conflict");
    expect(reduced.code).toBe("epoch_conflict");
  });

  it("treats an API error as neither success nor disappearance and produces no evidence", () => {
    const item = itemB();
    const state = createCoordinationState(item);
    const reduced = reduceObservation(
      state,
      observation({
        id: "obs-api-error",
        kind: "api_error",
        outcome: "unknown",
        fact: undefined,
        producer: undefined,
        dispatchId: undefined,
        reference: undefined,
        errorCode: "external_api_unavailable",
        expectedVersion: 2,
      }),
      BASE + 100,
    );
    expect(reduced.status).toBe("applied");
    expect(reduced.state.evidence).toHaveLength(0);
    expect(reduced.state.item.state).toBe("ready");
    expect(reduced.state.item.state).not.toBe("done");
    expect(reduced.state.item.state).not.toBe("cancelled");
  });

  it("recheck is a no-op that does not reset retry usage and old rechecks conflict", () => {
    const failed = reduceSettlement(
      createCoordinationState(itemB()),
      settlement(),
      BASE + 10,
    );
    expect(failed.status).toBe("applied");
    const before = failed.state;
    const recheck = reduceObservation(
      before,
      observation({
        id: "obs-recheck",
        kind: "recheck",
        outcome: undefined,
        fact: undefined,
        producer: undefined,
        dispatchId: undefined,
        reference: undefined,
        expectedVersion: before.item.version,
      }),
      BASE + 20,
    );
    expect(recheck.status).toBe("noop");
    expect(recheck.state.item.version).toBe(before.item.version);
    expect(recheck.state.retryUsage).toEqual(before.retryUsage);

    const oldRecheck = reduceObservation(
      before,
      observation({
        id: "obs-recheck-old",
        kind: "recheck",
        outcome: undefined,
        fact: undefined,
        producer: undefined,
        dispatchId: undefined,
        reference: undefined,
        expectedVersion: before.item.version - 1,
      }),
      BASE + 20,
    );
    expect(oldRecheck.status).toBe("conflict");
    expect(oldRecheck.code).toBe("version_conflict");
  });
});

describe("settlement reducer (FR2/FR5)", () => {
  it("dedupes settlements by id + payload and enforces CAS", () => {
    const state = createCoordinationState(itemB());
    const event = settlement();
    const applied = reduceSettlement(state, event, BASE);
    expect(applied.status).toBe("applied");
    const duplicate = reduceSettlement(applied.state, event, BASE + 1);
    expect(duplicate.status).toBe("duplicate");
    const conflict = reduceSettlement(
      applied.state,
      settlement({ status: "succeeded", expectedVersion: applied.state.item.version }),
      BASE + 2,
    );
    expect(conflict.status).toBe("conflict");
    expect(conflict.code).toBe("settlement_conflict");
    const wrongVersion = reduceSettlement(state, settlement({ id: "set-2", expectedVersion: 1 }), BASE);
    expect(wrongVersion.status).toBe("conflict");
    expect(wrongVersion.code).toBe("version_conflict");
  });

  it("marks an old-epoch settlement stale, spends no retry budget and keeps claims", () => {
    const item = itemB({ version: 3, epoch: 2 });
    const state = createCoordinationState(item, {
      attempts: [activeAttempt(item)],
      claims: [
        {
          id: "claim-b",
          resourceKey: "repo:repo-alpha",
          ownerDispatchId: "dispatch-x",
          status: "held",
          itemId: item.id,
          stageId: "inspect",
          epoch: 1,
          acquiredAt: BASE,
        },
      ],
    });
    const stale = reduceSettlement(
      state,
      settlement({ id: "set-old", epoch: 1, revision: "rev-old", expectedVersion: 3 }),
      BASE + 5,
    );
    expect(stale.status).toBe("stale");
    expect(stale.code).toBe("stale_epoch");
    expect(stale.state.item.version).toBe(3);
    expect(stale.state.item.epoch).toBe(2);
    expect(stale.state.retryUsage).toEqual({});
    expect(stale.state.claims).toHaveLength(1);
    expect(stale.state.attempts).toHaveLength(1);
    expect(stale.state.attempts[0]?.status).toBe("stale");
  });

  it("tracks retry budget across failures and never resets it on recheck", () => {
    let state = createCoordinationState(itemB());
    const first = reduceSettlement(
      state,
      settlement({ id: "set-f1", attempt: 1, dispatchId: "d1", maxRetries: 2 }),
      BASE + 1,
    );
    expect(first.status).toBe("applied");
    expect(first.retryUsage).toBe(1);
    expect(first.retryExhausted).toBe(false);
    expect(first.state.item.state).toBe("blocked");
    expect(first.state.retryUsage["1:inspect"]).toBe(1);
    state = first.state;

    // A recheck between failures does not reset the budget.
    const recheck = reduceObservation(
      state,
      observation({
        id: "obs-recheck-mid",
        kind: "recheck",
        outcome: undefined,
        fact: undefined,
        producer: undefined,
        dispatchId: undefined,
        reference: undefined,
        expectedVersion: state.item.version,
      }),
      BASE + 2,
    );
    expect(recheck.status).toBe("noop");
    state = recheck.state;

    const second = reduceSettlement(
      state,
      settlement({
        id: "set-f2",
        attempt: 2,
        dispatchId: "d2",
        maxRetries: 2,
        expectedVersion: state.item.version,
      }),
      BASE + 3,
    );
    expect(second.retryUsage).toBe(2);
    expect(second.retryExhausted).toBe(false);
    state = second.state;

    const third = reduceSettlement(
      state,
      settlement({
        id: "set-f3",
        attempt: 3,
        dispatchId: "d3",
        maxRetries: 2,
        expectedVersion: state.item.version,
      }),
      BASE + 4,
    );
    expect(third.retryUsage).toBe(3);
    expect(third.retryExhausted).toBe(true);
    expect(third.state.item.state).toBe("failed");
  });

  it("defaults to no automatic retry and marks a successful goal settlement done", () => {
    const state = createCoordinationState(itemB());
    const failed = reduceSettlement(
      state,
      settlement({ id: "set-default-fail", expectedVersion: 2 }),
      BASE + 1,
    );
    expect(failed.retryExhausted).toBe(true);
    expect(failed.state.item.state).toBe("failed");

    const succeeded = reduceSettlement(
      state,
      settlement({
        id: "set-success",
        status: "succeeded",
        stageId: "verify",
        fact: "checks_verified",
        expectedVersion: 2,
      }),
      BASE + 10,
      { goal: "checks_verified" },
    );
    expect(succeeded.status).toBe("applied");
    expect(succeeded.state.item.state).toBe("done");
    expect(succeeded.state.evidence).toHaveLength(1);
    expect(succeeded.state.evidence[0]?.fact).toBe("checks_verified");
    expect(succeeded.state.evidence[0]?.producer).toBe("stage:verify");
  });

  it("returns stale for an explicit stale result without evidence or retry use", () => {
    const state = createCoordinationState(itemB(), { attempts: [activeAttempt(itemB())] });
    const stale = reduceSettlement(
      state,
      settlement({ id: "set-stale", status: "stale", expectedVersion: 2 }),
      BASE + 7,
    );
    expect(stale.status).toBe("stale");
    expect(stale.code).toBe("stale_result");
    expect(stale.state.retryUsage).toEqual({});
    expect(stale.state.evidence).toHaveLength(0);
    expect(stale.state.attempts[0]?.status).toBe("stale");
  });
});

describe("dependency graph reducer", () => {
  it("finds self-cycles and cycles through a dependency whose item did not exist yet", () => {
    const self = findDependencyCycle("item-a", [
      { itemId: "item-a", fact: "merged", producer: "external-adapter:bitbucket-merge-readback" },
    ]);
    expect(self).not.toBeNull();
    expect(self?.[0]).toBe("item-a");

    const stateA = createCoordinationState(itemB({ id: "item-a", dependencies: [] }));
    const depOnMissingB: Dependency[] = [
      {
        itemId: "item-b",
        fact: "merged",
        producer: "external-adapter:bitbucket-merge-readback",
      },
    ];
    // item-b does not exist yet: the edge is accepted and remains a leaf.
    const added = reduceDependencies(
      stateA,
      { expectedVersion: stateA.item.version, dependencies: depOnMissingB },
      BASE,
    );
    expect(added.status).toBe("applied");
    const withA = added.state;

    // Later item-b appears and tries to depend back on item-a; now the cycle is rejected even
    // though the first edge pointed at a missing item when it was written.
    const stateB = createCoordinationState(itemB({ id: "item-b", dependencies: [] }));
    const cycle = reduceDependencies(
      stateB,
      {
        expectedVersion: stateB.item.version,
        dependencies: [
          {
            itemId: "item-a",
            fact: "inspection_ok",
            producer: "stage:inspect",
          },
        ],
      },
      BASE + 10,
      {
        "item-a": {
          id: "item-a",
          ...(withA.item.dependencies === undefined
            ? {}
            : { dependencies: withA.item.dependencies }),
        },
      },
    );
    expect(cycle.status).toBe("conflict");
    expect(cycle.code).toBe("dependency_cycle");
    expect(cycle.cycle).toContain("item-b");
    expect(cycle.cycle).toContain("item-a");
    expect(stateB.item.version).toBe(2);
  });

  it("enforces CAS, rejects duplicate dependencies and keeps a missing target a leaf", () => {
    const state = createCoordinationState(itemB());
    const dep: Dependency = {
      itemId: "item-missing",
      fact: "merged",
      producer: "external-adapter:bitbucket-merge-readback",
    };
    const accepted = reduceDependencies(
      state,
      { expectedVersion: 2, dependencies: [dep] },
      BASE,
    );
    expect(accepted.status).toBe("applied");
    expect(accepted.state.item.version).toBe(3);
    expect(accepted.state.item.dependencies).toEqual([dep]);

    const wrongVersion = reduceDependencies(
      state,
      { expectedVersion: 1, dependencies: [dep] },
      BASE,
    );
    expect(wrongVersion.status).toBe("conflict");
    expect(wrongVersion.code).toBe("version_conflict");

    const duplicate = reduceDependencies(
      state,
      { expectedVersion: 2, dependencies: [dep, dep] },
      BASE,
    );
    expect(duplicate.status).toBe("conflict");
    expect(duplicate.code).toBe("duplicate_dependency");

    const mismatch = reduceDependencies(
      state,
      { itemId: "item-other", expectedVersion: 2, dependencies: [] },
      BASE,
    );
    expect(mismatch.status).toBe("conflict");
    expect(mismatch.code).toBe("item_mismatch");
  });
});
