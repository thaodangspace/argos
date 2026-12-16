import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  BlockerSchema,
  EvidenceSchema,
  ClaimSchema,
  OperationSchema,
  ResourceAliasesSchema,
  deepFreeze,
  type Blocker,
  type Claim,
  type Evidence,
  type Operation,
  type StageAttempt,
  type WorkItem,
} from "../../src/coordination/model.js";
import { normalizePolicy, policyHash, type Policy } from "../../src/coordination/policy.js";
import { parseWorkItem } from "../../src/coordination/evidence.js";
import {
  CoordinationSnapshotSchema,
  evaluate,
  factSatisfied,
  goalSatisfied,
  rankCandidates,
  selectNextCandidate,
  type CoordinationSnapshot,
  type ReadinessCandidate,
} from "../../src/coordination/evaluate.js";

interface FixtureScenario {
  id: string;
  stage: string;
  now: number;
  item: unknown;
  activeEvidenceIds: string[];
  activeClaimIds: string[];
  activeOperationIds: string[];
  expected?: { eligible: boolean; reasons: unknown[] };
  sequence?: Array<{
    stage?: string;
    now: number;
    activeEvidenceIds: string[];
    eligible?: boolean;
    goalSatisfied?: boolean;
  }>;
}

const fixture = JSON.parse(
  readFileSync(
    new URL("../fixtures/coordination/pilot.json", import.meta.url),
    "utf8",
  ),
) as {
  policy: unknown;
  policyHash: string;
  resourceAliases: unknown;
  evidence: unknown[];
  claims: unknown[];
  observations: unknown[];
  operations: unknown[];
  scenarios: FixtureScenario[];
};

const policy = normalizePolicy(fixture.policy);
const aliases = ResourceAliasesSchema.parse(fixture.resourceAliases);
const evidenceById = new Map(
  fixture.evidence.map((entry) => {
    const parsed = EvidenceSchema.parse(entry);
    return [parsed.id, parsed] as const;
  }),
);
const claimsById = new Map(
  fixture.claims.map((entry) => {
    const parsed = ClaimSchema.parse(entry);
    return [parsed.id, parsed] as const;
  }),
);
const operationsById = new Map(
  fixture.operations.map((entry) => {
    const parsed = OperationSchema.parse(entry);
    return [parsed.id, parsed] as const;
  }),
);

function scenario(id: string): FixtureScenario {
  const found = fixture.scenarios.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`missing fixture scenario ${id}`);
  return found;
}

function scenarioItem(id: string): WorkItem {
  return parseWorkItem(scenario(id).item);
}

const baseItem = scenarioItem("B_independent_eligible");

function item(overrides: Partial<WorkItem> = {}): WorkItem {
  return parseWorkItem({ ...baseItem, ...overrides });
}

function evidence(overrides: Partial<Evidence> = {}): Evidence {
  const base = evidenceById.get("ev-b-inspect-r1");
  if (base === undefined) throw new Error("missing fixture evidence");
  return EvidenceSchema.parse({ ...base, ...overrides });
}

function blocker(overrides: Partial<Blocker> = {}): Blocker {
  return BlockerSchema.parse({
    code: "repo_blocked",
    scope: "repo",
    repo: "repo-alpha",
    ...overrides,
  });
}

function claim(overrides: Partial<Claim> = {}): Claim {
  return ClaimSchema.parse({
    id: "claim-test",
    resourceKey: "repo:repo-alpha",
    ownerDispatchId: "dispatch-owner",
    status: "held",
    itemId: "item-b",
    stageId: "inspect",
    epoch: 1,
    acquiredAt: 1,
    ...overrides,
  });
}

function attempt(overrides: Partial<StageAttempt> = {}): StageAttempt {
  return {
    itemId: "item-b",
    epoch: 1,
    revision: "rev-b-1",
    stageId: "inspect",
    attempt: 1,
    dispatchId: "dispatch-attempt",
    status: "active",
    ...overrides,
  };
}

function snapshot(parts: {
  policy?: Policy;
  items?: Record<string, WorkItem>;
  evidence?: Evidence[];
  claims?: Claim[];
  blockers?: Blocker[];
  attempts?: StageAttempt[];
  operations?: Operation[];
  capacity?: {
    pilot?: { limit: number; active: number };
    repo?: { limit: number; active: number };
  };
}): CoordinationSnapshot {
  const parsed = CoordinationSnapshotSchema.safeParse({
    policy: parts.policy ?? policy,
    items: parts.items ?? {},
    evidence: parts.evidence ?? [],
    claims: parts.claims ?? [],
    blockers: parts.blockers ?? [],
    attempts: parts.attempts ?? [],
    operations: parts.operations ?? [],
    resourceAliases: aliases,
    ...(parts.capacity === undefined ? {} : { capacity: parts.capacity }),
  });
  if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
  return parsed.data;
}

function fixtureSnapshot(id: string, extraItems: Record<string, WorkItem> = {}): CoordinationSnapshot {
  const frame = scenario(id);
  const itemRecord = parseWorkItem(frame.item);
  return snapshot({
    items: { [itemRecord.id]: itemRecord, ...extraItems },
    evidence: frame.activeEvidenceIds
      .map((evidenceId) => evidenceById.get(evidenceId))
      .filter((entry): entry is Evidence => entry !== undefined),
    claims: frame.activeClaimIds
      .map((claimId) => claimsById.get(claimId))
      .filter((entry): entry is Claim => entry !== undefined),
    operations: frame.activeOperationIds
      .map((operationId) => operationsById.get(operationId))
      .filter((entry): entry is Operation => entry !== undefined),
  });
}

describe("evaluate fixture parity and reason shape", () => {
  it("reproduces the pilot fixture's policy hash and illustrative scenario reasons", () => {
    expect(policyHash(policy)).toBe(fixture.policyHash);
    const exact = [
      "A_waiting_human",
      "B_independent_eligible",
      "C_needs_A_merge",
      "C_after_A_merged",
      "checkout_contention",
      "head_H1_H2_H1_stale",
      "api_failure",
      "inspect_then_verify_goal",
      "cross_subject_evidence",
    ];
    const itemA = scenarioItem("A_waiting_human");
    const itemC = scenarioItem("C_needs_A_merge");
    const itemCAfter = scenarioItem("C_after_A_merged");
    const items = {
      [itemA.id]: itemA,
      [itemC.id]: itemC,
      ...(itemCAfter.id === itemC.id ? {} : { [itemCAfter.id]: itemCAfter }),
    };
    for (const id of exact) {
      const frame = scenario(id);
      const current = parseWorkItem(frame.item);
      const mergedItems = { ...items, ...(id === "C_after_A_merged" ? { [itemC.id]: itemCAfter } : {}) };
      const extra: Record<string, WorkItem> = {};
      for (const [key, value] of Object.entries(mergedItems)) {
        if (key !== current.id) extra[key] = value;
      }
      const result = evaluate(current, frame.stage, fixtureSnapshot(id, extra), frame.now);
      expect(result.eligible, id).toBe(frame.expected?.eligible);
      expect(result.reasons, id).toEqual(frame.expected?.reasons);
      expect(result.observedVersion).toBe(current.version);
      expect(result.epoch).toBe(current.epoch);
      expect(result.policyHash).toBe(fixture.policyHash);
    }
  });

  it("keeps the ci_revoked scenario blocked and its goal stale (fixture expected field is illustrative)", () => {
    const frame = scenario("ci_revoked");
    const current = parseWorkItem(frame.item);
    const result = evaluate(current, frame.stage, fixtureSnapshot("ci_revoked"), frame.now);
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual([{ code: "stale_evidence", fact: "inspection_ok" }]);
    expect(goalSatisfied(current, fixtureSnapshot("ci_revoked"), frame.now)).toBe(false);
  });
});

describe("acceptance truth tables A1–A3, A7", () => {
  it("A1: an unverified inspect cannot open verify; only the right subject/revision/epoch does", () => {
    const target = parseWorkItem({
      ...scenarioItem("A_waiting_human"),
      state: "ready",
      blockers: [],
    });
    const empty = snapshot({ items: { [target.id]: target } });
    const first = evaluate(target, "verify", empty, 1_767_225_900_000);
    expect(first.eligible).toBe(false);
    expect(first.reasons).toEqual([{ code: "missing_evidence", fact: "inspection_ok" }]);

    // #483's fact (another subject) does not open #482.
    const otherSubject = snapshot({
      items: { [target.id]: target },
      evidence: [evidence()],
    });
    expect(evaluate(target, "verify", otherSubject, 1_767_225_900_000).reasons).toEqual([
      { code: "missing_evidence", fact: "inspection_ok" },
    ]);

    // Same subject but an untrusted/wrong producer is not verified source evidence.
    const wrongProducer = snapshot({
      items: { [target.id]: target },
      evidence: [
        evidence({
          itemId: target.id,
          revision: target.revision,
          epoch: target.epoch,
          producer: "external-adapter:untrusted",
        }),
      ],
    });
    expect(evaluate(target, "verify", wrongProducer, 1_767_225_900_000).reasons).toEqual([
      { code: "missing_evidence", fact: "inspection_ok" },
    ]);

    // Correct producer but stale epoch/revision is stale, not missing.
    const stale = snapshot({
      items: { [target.id]: target },
      evidence: [
        evidence({
          itemId: target.id,
          revision: "rev-old",
          epoch: target.epoch,
        }),
      ],
    });
    expect(evaluate(target, "verify", stale, 1_767_225_900_000).reasons).toEqual([
      { code: "stale_evidence", fact: "inspection_ok" },
    ]);

    const valid = snapshot({
      items: { [target.id]: target },
      evidence: [
        evidence({
          itemId: target.id,
          revision: target.revision,
          epoch: target.epoch,
          expiresAt: 1_767_225_900_001,
        }),
      ],
    });
    expect(evaluate(target, "verify", valid, 1_767_225_900_000).reasons).toEqual([]);
  });

  it("A2: A -> B -> A never revives old evidence and expiry/revocation has an exact boundary", () => {
    const current = item({ epoch: 3, revision: "rev-b-3", head: "h1", version: 6 });
    const oldEpoch = snapshot({
      items: { [current.id]: current },
      evidence: [evidence({ epoch: 1, revision: "rev-b-1" })],
    });
    expect(evaluate(current, "verify", oldEpoch, 1_767_226_860_000).reasons).toEqual([
      { code: "stale_evidence", fact: "inspection_ok" },
    ]);

    const currentEpoch = snapshot({
      items: { [current.id]: current },
      evidence: [evidence({ epoch: 3, revision: "rev-b-3", id: "ev-current" })],
    });
    expect(evaluate(current, "verify", currentEpoch, 1_767_226_860_000).eligible).toBe(true);

    const expiring = item({ epoch: 1, revision: "rev-b-1", version: 2 });
    const expirySnapshot = snapshot({
      items: { [expiring.id]: expiring },
      evidence: [evidence({ itemId: expiring.id, revision: expiring.revision, epoch: 1, expiresAt: 5_000 })],
    });
    expect(evaluate(expiring, "verify", expirySnapshot, 4_999).eligible).toBe(true);
    expect(evaluate(expiring, "verify", expirySnapshot, 5_000).reasons).toEqual([
      { code: "stale_evidence", fact: "inspection_ok" },
    ]);
    expect(evaluate(expiring, "verify", expirySnapshot, 5_001).reasons).toEqual([
      { code: "stale_evidence", fact: "inspection_ok" },
    ]);

    const revoked = snapshot({
      items: { [expiring.id]: expiring },
      evidence: [
        evidence({
          itemId: expiring.id,
          revision: expiring.revision,
          epoch: 1,
          invalidatedByObservationId: "obs-revoked",
        }),
      ],
    });
    expect(evaluate(expiring, "verify", revoked, 1_000).reasons).toEqual([
      { code: "stale_evidence", fact: "inspection_ok" },
    ]);
  });

  it("A3: A waits for a human, B is independent, C waits for A's verified merge", () => {
    const waiting = scenarioItem("A_waiting_human");
    const independent = scenarioItem("B_independent_eligible");
    const dependent = scenarioItem("C_needs_A_merge");
    const dependentAfter = scenarioItem("C_after_A_merged");

    const items = {
      [waiting.id]: waiting,
      [independent.id]: independent,
      [dependent.id]: dependent,
    };

    const waitingResult = evaluate(waiting, "verify", fixtureSnapshot("A_waiting_human", items), scenario("A_waiting_human").now);
    expect(waitingResult.eligible).toBe(false);
    expect(waitingResult.reasons).toEqual([
      { code: "human_required", itemId: "item-a", reasonKey: "approve:#101@h1abc123456" },
    ]);

    const independentResult = evaluate(independent, "verify", fixtureSnapshot("B_independent_eligible", items), scenario("B_independent_eligible").now);
    expect(independentResult.eligible).toBe(true);
    expect(independentResult.reasons).toEqual([]);

    // checks_verified and done are not merged.
    const notMerged = evaluate(dependent, "inspect", fixtureSnapshot("C_needs_A_merge", items), scenario("C_needs_A_merge").now);
    expect(notMerged.eligible).toBe(false);
    expect(notMerged.reasons).toEqual([
      { code: "dependency_unmet", itemId: "item-a", fact: "merged" },
    ]);

    const afterMerge = evaluate(
      dependentAfter,
      "inspect",
      fixtureSnapshot("C_after_A_merged", items),
      scenario("C_after_A_merged").now,
    );
    expect(afterMerge.eligible).toBe(true);

    // A done item with only checks_verified still does not satisfy a merged dependency.
    const doneA = item({
      id: "item-a",
      revision: "rev-a-1",
      epoch: 1,
      version: 5,
      state: "done",
      blockers: [],
      dependencies: [],
    });
    const depDoneC = parseWorkItem({
      ...dependent,
      blockers: [],
      dependencies: [
        {
          itemId: "item-a",
          fact: "merged",
          producer: "external-adapter:bitbucket-merge-readback",
          onRevision: "current",
          onEpoch: "current",
        },
      ],
      state: "ready",
    });
    const checksOnly = evidenceById.get("ev-a-checks");
    if (checksOnly === undefined) throw new Error("missing ev-a-checks");
    const doneNotMerged = snapshot({
      items: { [doneA.id]: doneA, [depDoneC.id]: depDoneC },
      evidence: [checksOnly],
    });
    expect(evaluate(depDoneC, "inspect", doneNotMerged, 1_767_228_400_000).reasons).toEqual([
      { code: "dependency_unmet", itemId: "item-a", fact: "merged" },
    ]);
    // checks_verified can satisfy the checks goal while `merged` stays false.
    expect(goalSatisfied(doneA, doneNotMerged, 1_767_228_400_000)).toBe(true);
    expect(factSatisfied(doneA, "merged", "external-adapter:bitbucket-merge-readback", doneNotMerged, 1_767_228_400_000)).toBe(false);
  });

  it("A3: a repo-wide blocker blocks A, B and C; an item human blocker narrows only to that item", () => {
    const waiting = parseWorkItem({
      ...scenarioItem("A_waiting_human"),
      blockers: [],
    });
    const independent = scenarioItem("B_independent_eligible");
    const dependent = parseWorkItem({
      ...scenarioItem("C_needs_A_merge"),
      blockers: [],
    });
    const repoBlocked = snapshot({
      items: { [waiting.id]: waiting, [independent.id]: independent, [dependent.id]: dependent },
      blockers: [blocker({ reasonKey: "runner-offline" })],
    });
    for (const [current, stage, now] of [
      [waiting, "verify", 1_767_226_200_000],
      [independent, "verify", 1_767_226_080_000],
      [dependent, "inspect", 1_767_226_300_000],
    ] as const) {
      const result = evaluate(current, stage, repoBlocked, now);
      expect(result.eligible).toBe(false);
      expect(result.reasons).toContainEqual({
        code: "repo_blocked",
        repo: "repo-alpha",
        reasonKey: "runner-offline",
      });
    }

    // An unclear human_required scope blocks the repo conservatively.
    const unclear = snapshot({
      items: { [waiting.id]: waiting },
      blockers: [
        blocker({
          code: "human_required",
          scope: "unknown",
          itemId: "item-b",
          reasonKey: "approve:#101@h1",
        }),
      ],
    });
    expect(evaluate(waiting, "verify", unclear, 1_767_226_200_000).reasons).toEqual([
      { code: "missing_evidence", fact: "inspection_ok" },
      { code: "repo_blocked", repo: "repo-alpha", reasonKey: "approve:#101@h1" },
    ]);

    // A clearly item-scoped human blocker on A does not block B.
    const waitingInspect = evidenceById.get("ev-a-inspect");
    if (waitingInspect === undefined) throw new Error("missing ev-a-inspect");
    const itemOnly = snapshot({
      items: { [waiting.id]: waiting, [independent.id]: independent },
      evidence: [
        waitingInspect,
        evidence({ itemId: independent.id, revision: independent.revision, epoch: 1 }),
      ],
      blockers: [blocker({ code: "human_required", scope: "item", itemId: "item-a", reasonKey: "approve" })],
    });
    expect(evaluate(waiting, "verify", itemOnly, 1_767_226_200_000).reasons).toEqual([
      { code: "human_required", itemId: "item-a", reasonKey: "approve" },
    ]);
    expect(
      evaluate(independent, "verify", itemOnly, 1_767_226_080_000).eligible,
    ).toBe(true);
  });

  it("A7: dependency cycles, missing dependencies, wrong stage evidence and policy drift are refused", () => {
    const a = item({ id: "item-a", dependencies: [] });
    const b = item({ id: "item-b", dependencies: [] });
    const cyclicSnapshot = snapshot({
      items: {
        [a.id]: item({
          ...a,
          dependencies: [{ itemId: "item-b", fact: "merged", producer: "external-adapter:bitbucket-merge-readback" }],
        }),
        [b.id]: item({
          ...b,
          dependencies: [{ itemId: "item-a", fact: "inspection_ok", producer: "stage:inspect" }],
        }),
      },
    });
    const cyclic = evaluate(
      cyclicSnapshot.items["item-a"]!,
      "inspect",
      cyclicSnapshot,
      1_000,
    );
    expect(cyclic.eligible).toBe(false);
    expect(cyclic.reasons.some((reason) => reason.code === "dependency_cycle")).toBe(true);

    // Missing target item blocks even when a matching fact record is present.
    const merged = evidenceById.get("ev-a-merged");
    if (merged === undefined) throw new Error("missing ev-a-merged");
    const c = parseWorkItem({
      ...dependentTemplate(),
      blockers: [],
    });
    const missingItem = snapshot({
      items: { [c.id]: c },
      evidence: [merged],
    });
    expect(evaluate(c, "inspect", missingItem, 1_767_228_200_000).reasons).toEqual([
      { code: "dependency_unmet", itemId: "item-a", fact: "merged" },
    ]);
    const targetA = item({ id: "item-a", revision: "rev-a-1", epoch: 1, version: 4, state: "blocked" });
    const presentItem = snapshot({
      items: { [c.id]: c, [targetA.id]: targetA },
      evidence: [merged],
    });
    expect(evaluate(c, "inspect", presentItem, 1_767_228_200_000).eligible).toBe(true);

    const drift = item({ policyHash: "0".repeat(64) });
    expect(evaluate(drift, "inspect", snapshot({ items: { [drift.id]: drift } }), 1).reasons).toEqual([
      { code: "policy_mismatch", itemId: drift.id },
    ]);
    const terminal = item({ state: "done" });
    expect(evaluate(terminal, "inspect", snapshot({ items: { [terminal.id]: terminal } }), 1).reasons).toEqual([
      { code: "item_terminal", itemId: terminal.id },
    ]);
    expect(evaluate(baseItem, "missing-stage", snapshot({ items: { [baseItem.id]: baseItem } }), 1).reasons).toEqual([
      { code: "stage_unknown", stageId: "missing-stage" },
    ]);
  });
});

function dependentTemplate(): WorkItem {
  return scenarioItem("C_needs_A_merge");
}

describe("evaluate reasons, resources, capacity and deterministic selection", () => {
  it("reports stage_satisfied, dispatch_active and retry_exhausted deterministically", () => {
    const satisfied = snapshot({
      items: { [baseItem.id]: baseItem },
      evidence: [evidence({ itemId: baseItem.id, revision: baseItem.revision, epoch: 1 })],
    });
    expect(evaluate(baseItem, "inspect", satisfied, 1_767_226_000_000).reasons).toEqual([
      { code: "stage_satisfied", stageId: "inspect" },
    ]);

    const active = snapshot({
      items: { [baseItem.id]: baseItem },
      attempts: [attempt({ stageId: "verify", dispatchId: "dispatch-live" })],
    });
    expect(evaluate(baseItem, "inspect", active, 1_767_226_000_000).reasons).toEqual([
      { code: "dispatch_active", stageId: "verify", dispatchId: "dispatch-live" },
    ]);

    const failed = snapshot({
      items: { [baseItem.id]: baseItem },
      attempts: [attempt({ status: "failed" })],
    });
    expect(evaluate(baseItem, "inspect", failed, 1_767_226_000_000).reasons).toEqual([
      { code: "retry_exhausted", stageId: "inspect" },
    ]);

    const retryPolicy = normalizePolicy({
      ...structuredClone(fixture.policy as Record<string, unknown>),
      stages: [
        { id: "inspect", playbook: "inspect-pr", provides: ["inspection_ok"], maxRetries: 1 },
        { id: "verify", playbook: "verify-pr", provides: ["checks_verified"], requires: ["inspection_ok"] },
      ],
      goal: "checks_verified",
    });
    const retryItem = item({ policyHash: policyHash(retryPolicy) });
    const oneFailure = snapshot({
      policy: retryPolicy,
      items: { [retryItem.id]: retryItem },
      attempts: [attempt({ status: "failed" })],
    });
    expect(evaluate(retryItem, "inspect", oneFailure, 1_000).eligible).toBe(true);
    const twoFailures = snapshot({
      policy: retryPolicy,
      items: { [retryItem.id]: retryItem },
      attempts: [
        attempt({ status: "failed", attempt: 1, dispatchId: "d1" }),
        attempt({ status: "failed", attempt: 2, dispatchId: "d2" }),
      ],
    });
    expect(evaluate(retryItem, "inspect", twoFailures, 1_000).reasons).toEqual([
      { code: "retry_exhausted", stageId: "inspect" },
    ]);
  });

  it("resolves resource aliases and distinguishes held, quarantined and released claims", () => {
    const base = { items: { [baseItem.id]: baseItem }, evidence: [] as Evidence[] };
    const held = snapshot({
      ...base,
      claims: [claim({ resourceKey: "checkout:va/repo-alpha" })],
    });
    expect(evaluate(baseItem, "inspect", held, 1_000).reasons).toEqual([
      { code: "resource_busy", resource: "repo:repo-alpha", ownerDispatchId: "dispatch-owner" },
    ]);

    const quarantined = snapshot({
      ...base,
      claims: [claim({ id: "claim-q", status: "quarantined", reason: "writer_unknown" })],
    });
    expect(evaluate(baseItem, "inspect", quarantined, 1_000).reasons).toEqual([
      { code: "resource_busy", resource: "repo:repo-alpha", ownerDispatchId: "dispatch-owner" },
      { code: "writer_unknown", resource: "repo:repo-alpha", claimId: "claim-q" },
    ]);

    const released = snapshot({
      ...base,
      claims: [claim({ status: "released" })],
    });
    expect(evaluate(baseItem, "inspect", released, 1_000).eligible).toBe(true);
  });

  it("enforces pilot and repo capacity and reports all reasons in stable order", () => {
    const full = snapshot({
      items: { [baseItem.id]: baseItem },
      evidence: [],
      blockers: [blocker()],
      claims: [claim()],
      capacity: { pilot: { limit: 1, active: 1 }, repo: { limit: 1, active: 1 } },
    });
    const result = evaluate(item({ blockers: [blocker({ code: "human_required", scope: "item", itemId: "item-b", reasonKey: "need-human" })] }), "verify", full, 1_000);
    const codes = result.reasons.map((reason) => reason.code);
    expect(codes).toEqual([...codes].sort());
    expect(result.reasons).toEqual([
      { code: "capacity_full", scope: "pilot", limit: 1, active: 1 },
      { code: "capacity_full", scope: "repo", resource: "repo:repo-alpha", limit: 1, active: 1 },
      { code: "human_required", itemId: "item-b", reasonKey: "need-human" },
      { code: "missing_evidence", fact: "inspection_ok" },
      { code: "repo_blocked", repo: "repo-alpha" },
      { code: "resource_busy", resource: "repo:repo-alpha", ownerDispatchId: "dispatch-owner" },
    ]);

    const available = snapshot({
      items: { [baseItem.id]: baseItem },
      evidence: [evidence({ itemId: baseItem.id, revision: baseItem.revision, epoch: 1 })],
      capacity: { pilot: { limit: 1, active: 0 }, repo: { limit: 1, active: 0 } },
    });
    expect(evaluate(baseItem, "verify", available, 1_767_226_080_000).eligible).toBe(true);

    // Shuffling the snapshot arrays does not change the sorted reason list.
    const shuffled = snapshot({
      items: { [baseItem.id]: baseItem },
      evidence: [],
      blockers: [blocker()],
      claims: [claim({ id: "claim-z" }), claim({ id: "claim-a" })],
      capacity: { pilot: { limit: 1, active: 1 }, repo: { limit: 1, active: 1 } },
    });
    expect(evaluate(baseItem, "inspect", shuffled, 1_000).reasons).toEqual(
      evaluate(baseItem, "inspect", full, 1_000).reasons,
    );
  });

  it("ranks queued candidates by readySince/item/stage and skips blocked ones without resetting time", () => {
    const waiting = scenarioItem("A_waiting_human");
    const dependent = scenarioItem("C_needs_A_merge");
    const independent = scenarioItem("B_independent_eligible");
    const other = item({ id: "item-d", externalKey: "synthetic:repo-alpha:pr:104", blockers: [], dependencies: [] });
    const items = {
      [waiting.id]: waiting,
      [dependent.id]: dependent,
      [independent.id]: independent,
      [other.id]: other,
    };

    const candidates: ReadinessCandidate[] = [
      { item: independent, stageId: "verify", readySince: 30 },
      { item: waiting, stageId: "verify", readySince: 10 },
      { item: dependent, stageId: "inspect", readySince: 20 },
      { item: other, stageId: "inspect", readySince: 25 },
    ];
    const snapshotForQueue = snapshot({
      items,
      evidence: [evidence({ itemId: independent.id, revision: independent.revision, epoch: 1 })],
      capacity: { pilot: { limit: 1, active: 0 } },
    });

    const ranked = rankCandidates(candidates, snapshotForQueue, 1_767_226_200_000);
    expect(ranked.map((entry) => [entry.candidate.readySince, entry.candidate.item.id])).toEqual([
      [10, "item-a"],
      [20, "item-c"],
      [25, "item-d"],
      [30, "item-b"],
    ]);
    expect(ranked[0]?.evaluation.eligible).toBe(false);
    expect(ranked[1]?.evaluation.eligible).toBe(false);
    expect(ranked[3]?.evaluation.eligible).toBe(true);

    const selected = selectNextCandidate(candidates, snapshotForQueue, 1_767_226_200_000);
    expect(selected?.candidate.item.id).toBe("item-d");
    expect(selected?.candidate.readySince).toBe(25);
    // No candidate was mutated and blocked waits keep their readySince.
    expect(candidates.map((candidate) => candidate.readySince)).toEqual([30, 10, 20, 25]);

    const full = snapshot({
      items,
      evidence: [evidence({ itemId: independent.id, revision: independent.revision, epoch: 1 })],
      capacity: { pilot: { limit: 1, active: 1 } },
    });
    expect(selectNextCandidate(candidates, full, 1_767_226_200_000)).toBeNull();
  });

  it("is a pure function of item, stage, snapshot and now", () => {
    const frame = scenario("B_independent_eligible");
    const current = parseWorkItem(frame.item);
    const frozen = deepFreeze(fixtureSnapshot("B_independent_eligible"));
    const first = evaluate(current, "verify", frozen, frame.now);
    const second = evaluate(current, "verify", frozen, frame.now);
    expect(second).toEqual(first);
    expect(frozen.evidence).toHaveLength(2);
  });
});
