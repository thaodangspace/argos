import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { isArgosError } from "../../src/errors.js";
import {
  EvidenceSchema,
  ObservationSchema,
  OperationKeySchema,
  ReferenceSchema,
  WorkItemSchema,
  deepFreeze,
} from "../../src/coordination/model.js";
import {
  MAX_POLICY_STAGES,
  MAX_STAGE_FACTS,
  MAX_STAGE_RESOURCES,
  normalizePolicy,
  policyHash,
  singleStagePolicy,
  stageProducer,
} from "../../src/coordination/policy.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../fixtures/coordination/pilot.json", import.meta.url),
    "utf8",
  ),
) as {
  policy: Record<string, unknown>;
  policyHash: string;
  evidence: unknown[];
  observations: unknown[];
};

function basePolicy(): Record<string, unknown> {
  return structuredClone(fixture.policy);
}

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(isArgosError(error)).toBe(true);
    return isArgosError(error) ? error.code : "";
  }
  throw new Error("expected the policy call to throw");
}

describe("coordination policy (FR1)", () => {
  it("normalizes the pilot policy and reproduces its documented canonical hash", () => {
    const policy = normalizePolicy(fixture.policy);
    expect(policyHash(policy)).toBe(fixture.policyHash);
    expect(policyHash(normalizePolicy(fixture.policy))).toBe(fixture.policyHash);
    expect(Object.isFrozen(policy)).toBe(true);
    expect(stageProducer("inspect")).toBe("stage:inspect");
  });

  it("hashes canonical JSON independent of object key order", () => {
    const left = basePolicy();
    const reordered = Object.fromEntries(
      Object.entries(left)
        .reverse()
        .map(([key, value]) => [key, value]),
    );
    expect(policyHash(normalizePolicy(left))).toBe(
      policyHash(normalizePolicy(reordered)),
    );
  });

  it("refuses templated commands, unknown keys and PR-derived paths", () => {
    const cases: Record<string, unknown>[] = [
      { ...basePolicy(), command: ["inspect-pr", "{{pr}}"] },
      { ...basePolicy(), argv: ["inspect-pr"] },
      { ...basePolicy(), cwd: "/srv/{{repo}}" },
      { ...basePolicy(), cwd: "/srv/$PR" },
      { ...basePolicy(), cwd: "relative/path" },
      { ...basePolicy(), cwd: "/srv/../escape" },
      { ...basePolicy(), cwd: "/srv/%PR%" },
      {
        ...basePolicy(),
        stages: [
          {
            id: "inspect",
            playbook: "inspect-{{pr}}",
            provides: ["inspection_ok"],
          },
        ],
        goal: "inspection_ok",
      },
      {
        ...basePolicy(),
        stages: [
          {
            id: "inspect",
            playbook: "inspect-pr",
            provides: ["inspection_ok"],
            resources: ["pr:{{id}}"],
          },
        ],
        goal: "inspection_ok",
      },
    ];
    for (const policy of cases) {
      expect(refusal(() => normalizePolicy(policy)), JSON.stringify(policy)).toBe(
        "invalid_request",
      );
    }
  });

  it("requires unique stage ids, one producer per fact, known requires and a produced goal", () => {
    const duplicateStage = basePolicy();
    duplicateStage["stages"] = [
      { id: "inspect", playbook: "inspect-pr", provides: ["a"] },
      { id: "inspect", playbook: "verify-pr", provides: ["b"] },
    ];
    duplicateStage["goal"] = "a";
    expect(refusal(() => normalizePolicy(duplicateStage))).toBe("invalid_request");

    const duplicateProducer = basePolicy();
    duplicateProducer["stages"] = [
      { id: "inspect", playbook: "inspect-pr", provides: ["same"] },
      { id: "verify", playbook: "verify-pr", provides: ["same"] },
    ];
    duplicateProducer["goal"] = "same";
    expect(refusal(() => normalizePolicy(duplicateProducer))).toBe("invalid_request");

    const unknownRequires = basePolicy();
    unknownRequires["stages"] = [
      { id: "verify", playbook: "verify-pr", provides: ["done"], requires: ["nope"] },
    ];
    unknownRequires["goal"] = "done";
    expect(refusal(() => normalizePolicy(unknownRequires))).toBe("invalid_request");

    const missingGoal = basePolicy();
    missingGoal["goal"] = "not_provided";
    expect(refusal(() => normalizePolicy(missingGoal))).toBe("invalid_request");
  });

  it("rejects stage cycles and self-requires regardless of YAML order", () => {
    const self = basePolicy();
    self["stages"] = [
      {
        id: "verify",
        playbook: "verify-pr",
        provides: ["checks_verified"],
        requires: ["checks_verified"],
      },
    ];
    self["goal"] = "checks_verified";
    expect(refusal(() => normalizePolicy(self))).toBe("invalid_request");

    const cyclic = basePolicy();
    cyclic["stages"] = [
      {
        id: "verify",
        playbook: "verify-pr",
        provides: ["checks_verified"],
        requires: ["inspection_ok"],
      },
      {
        id: "inspect",
        playbook: "inspect-pr",
        provides: ["inspection_ok"],
        requires: ["checks_verified"],
      },
    ];
    cyclic["goal"] = "checks_verified";
    expect(refusal(() => normalizePolicy(cyclic))).toBe("invalid_request");
  });

  it("rejects duplicate facts/resources/requires and enforces the policy limits", () => {
    const duplicateFact = basePolicy();
    duplicateFact["stages"] = [
      {
        id: "inspect",
        playbook: "inspect-pr",
        provides: ["inspection_ok", "inspection_ok"],
      },
    ];
    duplicateFact["goal"] = "inspection_ok";
    expect(refusal(() => normalizePolicy(duplicateFact))).toBe("invalid_request");

    const duplicateRequires = basePolicy();
    duplicateRequires["stages"] = [
      { id: "inspect", playbook: "inspect-pr", provides: ["inspection_ok"] },
      {
        id: "verify",
        playbook: "verify-pr",
        provides: ["checks_verified"],
        requires: ["inspection_ok", "inspection_ok"],
      },
    ];
    duplicateRequires["goal"] = "checks_verified";
    expect(refusal(() => normalizePolicy(duplicateRequires))).toBe("invalid_request");

    const duplicateResources = basePolicy();
    duplicateResources["stages"] = [
      {
        id: "inspect",
        playbook: "inspect-pr",
        provides: ["inspection_ok"],
        resources: ["repo:repo-alpha", "repo:repo-alpha"],
      },
    ];
    duplicateResources["goal"] = "inspection_ok";
    expect(refusal(() => normalizePolicy(duplicateResources))).toBe("invalid_request");

    const tooManyStages = basePolicy();
    tooManyStages["stages"] = Array.from({ length: MAX_POLICY_STAGES + 1 }, (_, index) => ({
      id: `stage-${index}`,
      playbook: "inspect-pr",
      provides: [`fact_${index}`],
    }));
    tooManyStages["goal"] = "fact_0";
    expect(refusal(() => normalizePolicy(tooManyStages))).toBe("invalid_request");

    const tooManyFacts = basePolicy();
    tooManyFacts["stages"] = [
      {
        id: "inspect",
        playbook: "inspect-pr",
        provides: Array.from({ length: MAX_STAGE_FACTS + 1 }, (_, index) => `fact_${index}`),
      },
    ];
    tooManyFacts["goal"] = "fact_0";
    expect(refusal(() => normalizePolicy(tooManyFacts))).toBe("invalid_request");

    const tooManyResources = basePolicy();
    tooManyResources["stages"] = [
      {
        id: "inspect",
        playbook: "inspect-pr",
        provides: ["inspection_ok"],
        resources: Array.from(
          { length: MAX_STAGE_RESOURCES + 1 },
          (_, index) => `repo:r-${index}`,
        ),
      },
    ];
    tooManyResources["goal"] = "inspection_ok";
    expect(refusal(() => normalizePolicy(tooManyResources))).toBe("invalid_request");
  });

  it("maps one ADR playbook to exactly one stage and refuses command fields", () => {
    const policy = singleStagePolicy({
      id: "pilot-pr-check-v1",
      namespace: "synthetic",
      repo: "repo-alpha",
      cwd: "/srv/repo-alpha",
      playbook: "inspect-pr",
      provides: ["inspection_ok"],
      resources: ["repo:repo-alpha"],
      maxRetries: 1,
    });
    expect(policy.stages).toHaveLength(1);
    expect(policy.stages[0]?.id).toBe("inspect-pr");
    expect(policy.stages[0]?.playbook).toBe("inspect-pr");
    expect(policy.stages[0]?.requires).toEqual([]);
    expect(policy.stages[0]?.maxRetries).toBe(1);
    expect(policy.goal).toBe("inspection_ok");
    expect(policyHash(policy)).toMatch(/^[0-9a-f]{64}$/);

    expect(
      refusal(() =>
        singleStagePolicy({
          id: "pilot-pr-check-v1",
          namespace: "synthetic",
          repo: "repo-alpha",
          cwd: "/srv/repo-alpha",
          playbook: "inspect-pr",
          provides: ["inspection_ok"],
          command: "inspect-pr --pr $PR",
        }),
      ),
    ).toBe("invalid_request");
  });
});

describe("coordination strict data schemas", () => {
  it("parses every fixture policy/evidence/observation record", () => {
    normalizePolicy(fixture.policy);
    for (const entry of fixture.evidence) EvidenceSchema.parse(entry);
    for (const observation of fixture.observations) ObservationSchema.parse(observation);
  });

  it("refuses unknown keys, missing evidence sources and reference secrets", () => {
    const item = {
      id: "item-a",
      namespace: "synthetic",
      externalKey: "synthetic:repo-alpha:pr:101",
      revision: "rev-a-1",
      head: "a1",
      epoch: 1,
      version: 4,
      policyHash: fixture.policyHash,
      state: "ready",
      blockers: [],
      dependencies: [],
      command: "rm -rf /",
    };
    expect(WorkItemSchema.safeParse(item).success).toBe(false);

    const baseEvidence = {
      id: "ev-x",
      itemId: "item-a",
      epoch: 1,
      revision: "rev-a-1",
      fact: "inspection_ok",
      producer: "stage:inspect",
      observationId: "obs-x",
      observedAt: 1,
      reference: { type: "step-result", dispatchId: "dispatch-x" },
    };
    expect(EvidenceSchema.safeParse(baseEvidence).success).toBe(true);
    expect(
      EvidenceSchema.safeParse({ ...baseEvidence, observationId: undefined }).success,
    ).toBe(false);
    expect(EvidenceSchema.safeParse({ ...baseEvidence, token: "secret" }).success).toBe(false);
    expect(
      ReferenceSchema.safeParse({
        type: "external-readback",
        target: "pr:repo-alpha:101",
        authorization: "Bearer abc",
      }).success,
    ).toBe(false);
    expect(
      ReferenceSchema.safeParse({ type: "external-readback", target: "Bearer abc" }).success,
    ).toBe(false);

    expect(
      OperationKeySchema.safeParse({
        itemId: "item-a",
        revision: "rev-a-1",
        action: "comment",
        target: "pr:repo-alpha:101",
        runId: "run-a",
        attempt: 1,
      }).success,
    ).toBe(false);
  });

  it("keeps a deep-frozen value immutable", () => {
    const value = deepFreeze({ nested: { id: "a" } });
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.nested)).toBe(true);
  });
});
