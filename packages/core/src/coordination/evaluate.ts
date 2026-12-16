/**
 * The pure eligibility evaluator (spec 03 FR3) shared by explain, shadow and the final claim
 * check. It reads no clock, no file, no network, no database and no executor, and returns every
 * stable blocking reason in deterministic order. `explain` is a snapshot, never a lease: the
 * caller must still re-run the same function inside its commit with fresh time and CAS checks.
 */

import { z } from "zod";

import { ArgosError } from "../errors.js";
import { canonicalJson } from "../playbook/hash.js";
import {
  BlockerSchema,
  ClaimSchema,
  DEFAULT_PILOT_CAPACITY,
  DEFAULT_REPO_CAPACITY,
  EvidenceSchema,
  IdSchema,
  OperationSchema,
  RepoSchema,
  ResourceAliasesSchema,
  ResourceKeySchema,
  StageAttemptSchema,
  StageIdSchema,
  WorkItemSchema,
  type Blocker,
  type Claim,
  type Dependency,
  type Evidence,
  type WorkItem,
} from "./model.js";
import {
  DEFAULT_RETRY_BUDGET,
  PolicySchema,
  policyHash,
  producerByFact,
  stageById,
  stageProducer,
  type StagePolicy,
} from "./policy.js";
import { findDependencyCycle, type DependencyNode } from "./evidence.js";

// ------------------------------------------------------------------ stable reason codes

export const REASON_CODES = [
  "stage_satisfied",
  "dispatch_active",
  "dependency_unmet",
  "dependency_cycle",
  "missing_evidence",
  "stale_evidence",
  "human_required",
  "repo_blocked",
  "resource_busy",
  "writer_unknown",
  "capacity_full",
  "retry_exhausted",
  "policy_mismatch",
  "item_terminal",
  "stage_unknown",
] as const;

export const ReasonCodeSchema = z.enum(REASON_CODES);
export type ReasonCode = z.infer<typeof ReasonCodeSchema>;

/** One blocking reason: stable code plus the identifiers that explain it (FR3). */
export const ReasonSchema = z.strictObject({
  code: ReasonCodeSchema,
  fact: z.string().max(64).optional(),
  itemId: IdSchema.optional(),
  stageId: StageIdSchema.optional(),
  dispatchId: IdSchema.optional(),
  resource: ResourceKeySchema.optional(),
  ownerDispatchId: IdSchema.optional(),
  claimId: IdSchema.optional(),
  operationId: IdSchema.optional(),
  reasonKey: z.string().max(160).optional(),
  repo: RepoSchema.optional(),
  scope: z.enum(["pilot", "repo"]).optional(),
  limit: z.number().int().min(1).optional(),
  active: z.number().int().min(0).optional(),
});

export type Reason = z.infer<typeof ReasonSchema>;

export interface Evaluation {
  readonly eligible: boolean;
  readonly reasons: readonly Reason[];
  readonly observedVersion: number;
  readonly epoch: number;
  readonly policyHash: string;
}

// ------------------------------------------------------------------ snapshot

export const CapacityEntrySchema = z.strictObject({
  limit: z.number().int().min(1),
  active: z.number().int().min(0),
});

export const SnapshotCapacitySchema = z.strictObject({
  pilot: CapacityEntrySchema.optional(),
  repo: CapacityEntrySchema.optional(),
});

export const CoordinationSnapshotSchema = z.strictObject({
  policy: PolicySchema,
  items: z.record(IdSchema, WorkItemSchema),
  evidence: z.array(EvidenceSchema),
  claims: z.array(ClaimSchema),
  blockers: z.array(BlockerSchema).optional(),
  attempts: z.array(StageAttemptSchema).optional(),
  operations: z.array(OperationSchema).optional(),
  resourceAliases: ResourceAliasesSchema.optional(),
  capacity: SnapshotCapacitySchema.optional(),
});

export type CoordinationSnapshot = z.infer<typeof CoordinationSnapshotSchema>;

export const ReadinessCandidateSchema = z.strictObject({
  item: WorkItemSchema,
  stageId: StageIdSchema,
  readySince: z.number().int().min(0),
});

export type ReadinessCandidate = z.infer<typeof ReadinessCandidateSchema>;

export interface CandidateEvaluation {
  readonly candidate: ReadinessCandidate;
  readonly evaluation: Evaluation;
}

export function parseCoordinationSnapshot(input: unknown): CoordinationSnapshot {
  const parsed = CoordinationSnapshotSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new ArgosError(
      "invalid_request",
      `coordination snapshot: ${first === undefined ? "invalid value" : `${first.path.join(".")}: ${first.message}`}`,
    );
  }
  return parsed.data;
}

// ------------------------------------------------------------------ reason sorting/dedupe

const REASON_KEY_ORDER = [
  "code",
  "fact",
  "itemId",
  "stageId",
  "dispatchId",
  "resource",
  "ownerDispatchId",
  "claimId",
  "operationId",
  "reasonKey",
  "repo",
  "scope",
  "limit",
  "active",
] as const;

function reasonKey(reason: Reason): string {
  return REASON_KEY_ORDER.map((field) => {
    const value = reason[field];
    return value === undefined ? "" : String(value);
  }).join("\u0000");
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function orderedReasons(reasons: readonly Reason[]): Reason[] {
  const sorted = [...reasons].sort((a, b) => compareText(reasonKey(a), reasonKey(b)));
  const seen = new Set<string>();
  const unique: Reason[] = [];
  for (const reason of sorted) {
    const key = canonicalJson(reason);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(reason);
  }
  return unique;
}

// ------------------------------------------------------------------ evidence checks

function evidenceIsActive(entry: Evidence, now: number): boolean {
  if (entry.status === "revoked" || entry.status === "stale") return false;
  if (entry.revokedByObservationId !== undefined || entry.revokedAt !== undefined) return false;
  if (entry.invalidatedByObservationId !== undefined) return false;
  if (entry.verified === false) return false;
  if (entry.expiresAt !== undefined && now >= entry.expiresAt) return false;
  return true;
}

function evidenceMatches(
  entry: Evidence,
  itemId: string,
  fact: string,
  producer: string,
  epoch: number,
  revision: string,
  now: number,
): boolean {
  return (
    entry.itemId === itemId &&
    entry.fact === fact &&
    entry.producer === producer &&
    entry.epoch === epoch &&
    entry.revision === revision &&
    evidenceIsActive(entry, now)
  );
}

/** Whether a fact is verified for the item's current revision and epoch. */
export function factSatisfied(
  item: WorkItem,
  fact: string,
  producer: string,
  snapshot: CoordinationSnapshot,
  now: number,
): boolean {
  return snapshot.evidence.some((entry) =>
    evidenceMatches(entry, item.id, fact, producer, item.epoch, item.revision, now),
  );
}

/** Whether the policy goal fact is verified on the item's current epoch/revision. */
export function goalSatisfied(
  item: WorkItem,
  snapshot: CoordinationSnapshot,
  now: number,
): boolean {
  const provider = producerByFact(snapshot.policy)[snapshot.policy.goal];
  if (provider === undefined) return false;
  return factSatisfied(item, snapshot.policy.goal, provider, snapshot, now);
}

// ------------------------------------------------------------------ resources

function resolveAliases(
  key: string,
  aliases: Readonly<Record<string, readonly string[]>> | undefined,
): readonly string[] {
  if (aliases === undefined) return [key];
  if (aliases[key] !== undefined) return [key];
  const canonical: string[] = [];
  for (const candidate of Object.keys(aliases).sort()) {
    if (aliases[candidate]?.includes(key) === true) canonical.push(candidate);
  }
  return canonical.length === 0 ? [key] : canonical;
}

function stageResources(stage: StagePolicy, itemId: string): readonly string[] {
  return [...new Set([...(stage.resources ?? []), `item:${itemId}`])];
}

// ------------------------------------------------------------------ blockers

function blockerAffectsRepo(blocker: Blocker, repo: string): boolean {
  if (blocker.scope === "repo") {
    return blocker.repo === repo || blocker.repos?.includes(repo) === true;
  }
  if (blocker.scope === "cross_repo") {
    if (blocker.repo !== undefined) return blocker.repo === repo;
    if (blocker.repos !== undefined) return blocker.repos.includes(repo);
    return true;
  }
  if (blocker.scope === "unknown") return true;
  return false;
}

function blockerReasons(item: WorkItem, repo: string, blockers: readonly Blocker[]): Reason[] {
  const reasons: Reason[] = [];
  for (const blocker of blockers) {
    const clearlyItem =
      blocker.scope === "item" && blocker.itemId !== undefined && blocker.itemId === item.id;

    if (blocker.code === "human_required") {
      if (clearlyItem) {
        reasons.push({
          code: "human_required",
          itemId: item.id,
          ...(blocker.reasonKey === undefined ? {} : { reasonKey: blocker.reasonKey }),
        });
      } else if (
        blocker.scope !== "item" ||
        blocker.itemId === undefined ||
        blocker.itemId === item.id
      ) {
        if (blockerAffectsRepo(blocker, repo) || (blocker.scope === "item" && blocker.itemId === undefined)) {
          reasons.push({
            code: "repo_blocked",
            repo,
            ...(blocker.reasonKey === undefined ? {} : { reasonKey: blocker.reasonKey }),
          });
        }
      }
      continue;
    }

    if (blocker.code === "dependency_unmet") {
      if (blocker.scope === "item" && blocker.itemId !== undefined && blocker.fact !== undefined) {
        reasons.push({ code: "dependency_unmet", itemId: blocker.itemId, fact: blocker.fact });
      } else if (blockerAffectsRepo(blocker, repo)) {
        reasons.push({
          code: "repo_blocked",
          repo,
          ...(blocker.reasonKey === undefined ? {} : { reasonKey: blocker.reasonKey }),
        });
      } else if (blocker.scope === "unknown") {
        reasons.push({
          code: "repo_blocked",
          repo,
          ...(blocker.reasonKey === undefined ? {} : { reasonKey: blocker.reasonKey }),
        });
      }
      continue;
    }

    if (blocker.scope === "repo" || blocker.scope === "cross_repo" || blocker.scope === "unknown") {
      if (blockerAffectsRepo(blocker, repo)) {
        reasons.push({
          code: "repo_blocked",
          repo,
          ...(blocker.reasonKey === undefined ? {} : { reasonKey: blocker.reasonKey }),
        });
      }
    } else if (clearlyItem || blocker.scope === "item") {
      // Only a clearly item-scoped human_required narrows to an item. Any other blocker is
      // treated conservatively as blocking the related repo.
      reasons.push({
        code: "repo_blocked",
        repo,
        ...(blocker.reasonKey === undefined ? {} : { reasonKey: blocker.reasonKey }),
      });
    }
  }
  return reasons;
}

/**
 * Blockers owned by another item are shared only when their scope says so (repo,
 * cross_repo, unknown), or when a clearly item-scoped human_required names the evaluated
 * item. An item-scoped blocker on another item belongs to that item and must not leak to an
 * unrelated item.
 */
function sharedBlockerReasons(item: WorkItem, repo: string, blockers: readonly Blocker[]): Reason[] {
  const reasons: Reason[] = [];
  for (const blocker of blockers) {
    if (blocker.code === "human_required") {
      if (blocker.scope === "item") {
        if (blocker.itemId === item.id) {
          reasons.push({
            code: "human_required",
            itemId: item.id,
            ...(blocker.reasonKey === undefined ? {} : { reasonKey: blocker.reasonKey }),
          });
        } else if (blocker.itemId === undefined) {
          reasons.push({
            code: "repo_blocked",
            repo,
            ...(blocker.reasonKey === undefined ? {} : { reasonKey: blocker.reasonKey }),
          });
        }
      } else if (blockerAffectsRepo(blocker, repo)) {
        reasons.push({
          code: "repo_blocked",
          repo,
          ...(blocker.reasonKey === undefined ? {} : { reasonKey: blocker.reasonKey }),
        });
      }
      continue;
    }
    if (blocker.scope === "repo" || blocker.scope === "cross_repo" || blocker.scope === "unknown") {
      if (blockerAffectsRepo(blocker, repo)) {
        reasons.push({
          code: "repo_blocked",
          repo,
          ...(blocker.reasonKey === undefined ? {} : { reasonKey: blocker.reasonKey }),
        });
      }
    }
  }
  return reasons;
}

// ------------------------------------------------------------------ dependency checks

function dependencySatisfied(
  itemId: string,
  dependency: Dependency,
  snapshot: CoordinationSnapshot,
  now: number,
): boolean {
  const target = snapshot.items[dependency.itemId];
  if (target === undefined) return false;
  if (target.state === "failed" || target.state === "cancelled") return false;
  const expectedRevision =
    dependency.onRevision === undefined || dependency.onRevision === "current"
      ? target.revision
      : dependency.onRevision;
  const expectedEpoch =
    dependency.onEpoch === undefined || dependency.onEpoch === "current"
      ? target.epoch
      : dependency.onEpoch;
  return snapshot.evidence.some((entry) =>
    evidenceMatches(
      entry,
      dependency.itemId,
      dependency.fact,
      dependency.producer,
      expectedEpoch,
      expectedRevision,
      now,
    ),
  );
}

// ------------------------------------------------------------------ evaluator

/**
 * Evaluate one item/stage against a frozen snapshot at the caller-supplied `now`.
 *
 * The reason list is complete and deterministically sorted; an empty list means "eligible in
 * this snapshot", never a lock or a dispatch lease.
 */
export function evaluate(
  item: WorkItem,
  stageRef: string | StagePolicy,
  snapshot: CoordinationSnapshot,
  now: number,
): Evaluation {
  const reasons: Reason[] = [];
  const stageId = typeof stageRef === "string" ? stageRef : stageRef.id;
  const policy = snapshot.policy;
  const stage = stageById(policy, stageId);
  const observedVersion = item.version;
  const epoch = item.epoch;
  const itemPolicyHash = item.policyHash;

  if (policyHash(policy) !== itemPolicyHash) {
    reasons.push({ code: "policy_mismatch", itemId: item.id });
  } else if (item.namespace !== policy.namespace) {
    reasons.push({ code: "policy_mismatch", itemId: item.id });
  }

  if (item.state === "done" || item.state === "cancelled" || item.state === "failed") {
    reasons.push({ code: "item_terminal", itemId: item.id });
  }

  if (stage === undefined) {
    reasons.push({ code: "stage_unknown", stageId });
  } else {
    // 1. stage already succeeded in this epoch/revision, one active dispatch per item, retry
    //    budget.
    const currentStageEvidence = snapshot.evidence.filter(
      (entry) =>
        entry.itemId === item.id &&
        entry.epoch === item.epoch &&
        entry.revision === item.revision &&
        entry.producer === stageProducer(stageId) &&
        stage.provides.includes(entry.fact),
    );
    const stageEvidence = currentStageEvidence.some((entry) => evidenceIsActive(entry, now));
    const stageEvidenceInvalidated = currentStageEvidence.some(
      (entry) => !evidenceIsActive(entry, now),
    );
    const stageAttemptSucceeded =
      !stageEvidenceInvalidated &&
      (snapshot.attempts ?? []).some(
        (attempt) =>
          attempt.itemId === item.id &&
          attempt.stageId === stageId &&
          attempt.epoch === item.epoch &&
          attempt.revision === item.revision &&
          attempt.status === "succeeded",
      );
    if (stageEvidence || stageAttemptSucceeded) {
      reasons.push({ code: "stage_satisfied", stageId });
    }

    const activeAttempts = (snapshot.attempts ?? [])
      .filter(
        (attempt) =>
          attempt.itemId === item.id &&
          (attempt.status === "active" || attempt.status === "stale"),
      )
      .sort((a, b) => {
        const stageOrder = compareText(a.stageId, b.stageId);
        return stageOrder !== 0 ? stageOrder : compareText(a.dispatchId, b.dispatchId);
      });
    const activeAttempt = activeAttempts[0];
    if (activeAttempt !== undefined) {
      reasons.push({
        code: "dispatch_active",
        stageId: activeAttempt.stageId,
        dispatchId: activeAttempt.dispatchId,
      });
    } else if (item.state === "running") {
      reasons.push({ code: "dispatch_active", stageId, itemId: item.id });
    }

    const failedAttempts = (snapshot.attempts ?? []).filter(
      (attempt) =>
        attempt.itemId === item.id &&
        attempt.stageId === stageId &&
        attempt.epoch === item.epoch &&
        attempt.revision === item.revision &&
        attempt.status === "failed",
    ).length;
    if (failedAttempts > (stage.maxRetries ?? DEFAULT_RETRY_BUDGET)) {
      reasons.push({ code: "retry_exhausted", stageId });
    }

    // 2. Item/repo/cross-repo blockers: the evaluated item's own blockers, the snapshot-wide
    //    list, and shared blockers carried by other items in the snapshot.
    const otherItemBlockers = Object.entries(snapshot.items)
      .filter(([id]) => id !== item.id)
      .flatMap(([, other]) =>
        other.namespace === policy.namespace && other.policyHash === item.policyHash
          ? [...(other.blockers ?? [])]
          : [],
      );
    reasons.push(
      ...blockerReasons(item, policy.repo, [...(item.blockers ?? []), ...(snapshot.blockers ?? [])]),
      ...sharedBlockerReasons(item, policy.repo, otherItemBlockers),
    );

    // Dependencies: unknown item, failed/cancelled dependency, missing or stale fact, or a cycle
    // all block. `done` alone never satisfies a `merged` dependency.
    const dependencies = item.dependencies ?? [];
    const itemsById: Record<string, DependencyNode> = {};
    for (const [id, candidate] of Object.entries(snapshot.items)) {
      itemsById[id] = {
        id,
        ...(candidate.dependencies === undefined ? {} : { dependencies: candidate.dependencies }),
      };
    }
    const cycle = findDependencyCycle(item.id, dependencies, itemsById);
    if (cycle !== null) {
      reasons.push({ code: "dependency_cycle", itemId: cycle[0] ?? item.id });
    }
    for (const dependency of dependencies) {
      if (!dependencySatisfied(item.id, dependency, snapshot, now)) {
        reasons.push({
          code: "dependency_unmet",
          itemId: dependency.itemId,
          fact: dependency.fact,
        });
      }
    }

    // 3. Every stage `requires` fact must be current-epoch/current-revision evidence from the
    //    unique internal producer for the correct subject; stale/expired/revoked is stale.
    const producers = producerByFact(policy);
    for (const fact of stage.requires ?? []) {
      const requiredProducer = producers[fact];
      if (requiredProducer !== undefined && factSatisfied(item, fact, requiredProducer, snapshot, now)) {
        continue;
      }
      const subjectCandidates = snapshot.evidence.filter(
        (entry) => entry.itemId === item.id && entry.fact === fact,
      );
      const producerCandidates = subjectCandidates.filter(
        (entry) => requiredProducer !== undefined && entry.producer === requiredProducer,
      );
      if (producerCandidates.length === 0) {
        reasons.push({ code: "missing_evidence", fact });
      } else {
        reasons.push({ code: "stale_evidence", fact });
      }
    }

    // 4. All resources (canonical + alias-resolved) and capacity.
    const aliases = snapshot.resourceAliases;
    const claimBuckets = new Map<string, Claim[]>();
    for (const claim of snapshot.claims) {
      for (const canonical of resolveAliases(claim.resourceKey, aliases)) {
        const bucket = claimBuckets.get(canonical) ?? [];
        bucket.push(claim);
        claimBuckets.set(canonical, bucket);
      }
    }
    let hasWriterUnknown = false;
    for (const declared of stageResources(stage, item.id)) {
      for (const canonical of resolveAliases(declared, aliases)) {
        const claims = (claimBuckets.get(canonical) ?? [])
          .slice()
          .sort((a, b) => compareText(a.id, b.id));
        for (const claim of claims) {
          if (claim.status === "released") continue;
          reasons.push({
            code: "resource_busy",
            resource: canonical,
            ownerDispatchId: claim.ownerDispatchId,
          });
          if (claim.status === "quarantined") {
            hasWriterUnknown = true;
            reasons.push({ code: "writer_unknown", resource: canonical, claimId: claim.id });
          }
        }
      }
    }
    if (!hasWriterUnknown) {
      const unknownOperations = (snapshot.operations ?? [])
        .filter(
          (operation) =>
            operation.status === "unknown" &&
            operation.operationKey.itemId === item.id &&
            operation.operationKey.revision === item.revision,
        )
        .sort((a, b) => compareText(a.id, b.id));
      for (const operation of unknownOperations) {
        reasons.push({
          code: "writer_unknown",
          resource: operation.operationKey.target,
          operationId: operation.id,
        });
      }
    }

    const pilotLimit = snapshot.capacity?.pilot?.limit ?? policy.limits?.pilot ?? DEFAULT_PILOT_CAPACITY;
    const pilotActive = snapshot.capacity?.pilot?.active ?? 0;
    if (pilotActive >= pilotLimit) {
      reasons.push({
        code: "capacity_full",
        scope: "pilot",
        limit: pilotLimit,
        active: pilotActive,
      });
    }
    const repoLimit = snapshot.capacity?.repo?.limit ?? policy.limits?.repo ?? DEFAULT_REPO_CAPACITY;
    const repoActive = snapshot.capacity?.repo?.active ?? 0;
    if (repoActive >= repoLimit) {
      reasons.push({
        code: "capacity_full",
        scope: "repo",
        resource: `repo:${policy.repo}`,
        limit: repoLimit,
        active: repoActive,
      });
    }
  }

  const ordered = orderedReasons(reasons);
  return {
    eligible: ordered.length === 0,
    reasons: ordered,
    observedVersion,
    epoch,
    policyHash: itemPolicyHash,
  };
}

// ------------------------------------------------------------------ deterministic readiness/selection

function candidateOrderKey(candidate: ReadinessCandidate): string {
  return [
    String(candidate.readySince).padStart(16, "0"),
    candidate.item.id,
    candidate.stageId,
    String(candidate.item.version).padStart(12, "0"),
    candidate.item.revision,
  ].join("\u0000");
}

/**
 * Rank every queued candidate deterministically: oldest `readySince` first, then item id, then
 * stage id. Blocked candidates are evaluated (so callers can explain them) and skipped by
 * selection; a missing lock never resets `readySince` because this function does not mutate it.
 */
export function rankCandidates(
  candidates: readonly ReadinessCandidate[],
  snapshot: CoordinationSnapshot,
  now: number,
): CandidateEvaluation[] {
  return [...candidates]
    .sort((a, b) => compareText(candidateOrderKey(a), candidateOrderKey(b)))
    .map((candidate) => ({
      candidate,
      evaluation: evaluate(candidate.item, candidate.stageId, snapshot, now),
    }));
}

export const evaluateCandidates = rankCandidates;

/** Pick the oldest eligible candidate, skipping every blocked one. */
export function selectNextCandidate(
  candidates: readonly ReadinessCandidate[],
  snapshot: CoordinationSnapshot,
  now: number,
): CandidateEvaluation | null {
  for (const entry of rankCandidates(candidates, snapshot, now)) {
    if (entry.evaluation.eligible) return entry;
  }
  return null;
}
