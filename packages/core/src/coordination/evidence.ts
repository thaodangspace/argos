/**
 * Pure observation and settlement reducer (spec 03 FR2–FR3).
 *
 * Every mutation takes the caller's `now` (the reducer never reads a clock), checks CAS
 * `expectedVersion`, dedupes by event id + canonical payload digest, refuses stale epoch/revision
 * results without producing evidence or spending retry budget, revokes derived evidence on a
 * negative observation, and rejects dependency cycles even when a dependency target has no item
 * record yet. It performs no I/O, network, database or executor call.
 */

import { z } from "zod";

import { ArgosError, type ArgosIssue } from "../errors.js";
import { canonicalJson, sha256Hex } from "../playbook/hash.js";
import { stageProducer } from "./policy.js";
import {
  ClaimSchema,
  DependencySchema,
  EvidenceSchema,
  IdSchema,
  MAX_ATTEMPTS,
  MAX_DEPENDENCIES,
  ObservationSchema,
  OperationSchema,
  StageAttemptSchema,
  StageSettlementSchema,
  WorkItemSchema,
  type Claim,
  type Dependency,
  type Evidence,
  type Observation,
  type Operation,
  type Reference,
  type StageAttempt,
  type StageSettlement,
  type WorkItem,
} from "./model.js";

// ------------------------------------------------------------------ state

export const RetryUsageSchema = z.record(z.string().min(1), z.number().int().min(0));

export const CoordinationStateSchema = z.strictObject({
  item: WorkItemSchema,
  evidence: z.array(EvidenceSchema),
  claims: z.array(ClaimSchema),
  attempts: z.array(StageAttemptSchema).max(MAX_ATTEMPTS),
  operations: z.array(OperationSchema),
  observationDigests: z.record(IdSchema, z.string().regex(/^[0-9a-f]{64}$/)),
  settlementDigests: z.record(IdSchema, z.string().regex(/^[0-9a-f]{64}$/)),
  retryUsage: RetryUsageSchema,
  updatedAt: z.number().int().min(0),
});

export type CoordinationState = z.infer<typeof CoordinationStateSchema>;

export interface CreateCoordinationStateOptions {
  readonly evidence?: readonly Evidence[];
  readonly claims?: readonly Claim[];
  readonly attempts?: readonly StageAttempt[];
  readonly operations?: readonly Operation[];
  readonly observationDigests?: Readonly<Record<string, string>>;
  readonly settlementDigests?: Readonly<Record<string, string>>;
  readonly retryUsage?: Readonly<Record<string, number>>;
  readonly updatedAt?: number;
}

export function createCoordinationState(
  itemInput: WorkItem,
  options: CreateCoordinationStateOptions = {},
): CoordinationState {
  const parsed = WorkItemSchema.safeParse(itemInput);
  if (!parsed.success) throw schemaRefusal("item", parsed.error);
  return {
    item: parsed.data,
    evidence: [...(options.evidence ?? [])],
    claims: [...(options.claims ?? [])],
    attempts: [...(options.attempts ?? [])],
    operations: [...(options.operations ?? [])],
    observationDigests: { ...(options.observationDigests ?? {}) },
    settlementDigests: { ...(options.settlementDigests ?? {}) },
    retryUsage: { ...(options.retryUsage ?? {}) },
    updatedAt: options.updatedAt ?? 0,
  };
}

// ------------------------------------------------------------------ result and helper types

export interface ReduceResult {
  readonly status: "applied" | "duplicate" | "noop" | "stale" | "conflict";
  readonly state: CoordinationState;
  readonly code?: string;
  readonly retryExhausted?: boolean;
  readonly retryUsage?: number;
  readonly cycle?: readonly string[];
}

export interface ReduceOptions {
  /** Fallback CAS version when the event does not carry `expectedVersion`. */
  readonly expectedVersion?: number;
  /** Policy retry budget for a failed settlement (default 0: no automatic retry). */
  readonly retryLimit?: number;
  /** Goal fact; a successful settlement of this fact marks the item `done`. */
  readonly goal?: string;
}

export const DependencyMutationSchema = z.strictObject({
  itemId: IdSchema.optional(),
  expectedVersion: z.number().int().min(0).optional(),
  dependencies: z.array(DependencySchema).max(MAX_DEPENDENCIES),
});

export type DependencyMutation = z.infer<typeof DependencyMutationSchema>;

// ------------------------------------------------------------------ small helpers

function issuesFromZod(error: z.ZodError): ArgosIssue[] {
  return error.issues.slice(0, 20).map((issue) => ({
    path: issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)",
    message: issue.message,
  }));
}

function schemaRefusal(what: string, error: z.ZodError): ArgosError {
  const issues = issuesFromZod(error);
  const first = issues[0];
  return new ArgosError(
    "invalid_request",
    `coordination ${what}: ${first === undefined ? "invalid value" : first.message}`,
    { issues },
  );
}

function parseWith<T>(schema: z.ZodType<T>, what: string, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw schemaRefusal(what, parsed.error);
  return parsed.data;
}

function assertNow(now: number): void {
  if (!Number.isInteger(now) || now < 0) {
    throw new ArgosError("invalid_request", "coordination reducer: now must be a whole epoch ms");
  }
}

export function payloadDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/** Digest the semantic payload, excluding the CAS envelope `expectedVersion`. */
function observationPayloadDigest(observation: Observation): string {
  const payload: Record<string, unknown> = { ...observation };
  delete payload["expectedVersion"];
  return payloadDigest(payload);
}

function settlementPayloadDigest(settlement: StageSettlement): string {
  const payload: Record<string, unknown> = { ...settlement };
  delete payload["expectedVersion"];
  return payloadDigest(payload);
}

function result(
  status: ReduceResult["status"],
  state: CoordinationState,
  extra: Omit<ReduceResult, "status" | "state"> = {},
): ReduceResult {
  return { status, state, ...extra };
}

function withObservationDigest(
  state: CoordinationState,
  id: string,
  digest: string,
  now: number,
): CoordinationState {
  return {
    ...state,
    observationDigests: { ...state.observationDigests, [id]: digest },
    updatedAt: now,
  };
}

function withSettlementDigest(
  state: CoordinationState,
  id: string,
  digest: string,
  now: number,
): CoordinationState {
  return {
    ...state,
    settlementDigests: { ...state.settlementDigests, [id]: digest },
    updatedAt: now,
  };
}

function casVersion(
  inputExpected: number | undefined,
  optionExpected: number | undefined,
  item: WorkItem,
): number | undefined {
  const expected = inputExpected ?? optionExpected;
  if (expected === undefined) return undefined;
  return expected === item.version ? expected : -1;
}

function markStaleEvidence(
  evidence: readonly Evidence[],
  itemId: string,
  freshEpoch: number,
  now: number,
): Evidence[] {
  return evidence.map((entry) => {
    if (entry.itemId !== itemId || entry.epoch === freshEpoch) return entry;
    if (entry.status === "revoked" || entry.status === "stale") return entry;
    return { ...entry, status: "stale", staleAt: now };
  });
}

function markStaleAttempts(attempts: readonly StageAttempt[], itemId: string, now: number): StageAttempt[] {
  return attempts.map((entry) => {
    if (entry.itemId !== itemId || entry.status !== "active") return entry;
    return { ...entry, status: "stale", staleAt: now };
  });
}

function defaultReference(observation: Observation): Reference {
  if (observation.reference !== undefined) return observation.reference;
  if (observation.kind === "evidence_result") {
    return {
      type: "step-result",
      ...(observation.dispatchId === undefined ? {} : { dispatchId: observation.dispatchId }),
    };
  }
  return {
    type: "external-readback",
    ...(observation.dispatchId === undefined ? {} : { dispatchId: observation.dispatchId }),
  };
}

function evidenceFromObservation(
  observation: Observation,
  item: WorkItem,
  now: number,
): Evidence {
  const evidenceId = observation.evidenceIds?.[0] ?? `ev:${observation.id}`;
  const entry: Evidence = {
    id: evidenceId,
    itemId: item.id,
    epoch: item.epoch,
    revision: item.revision,
    fact: observation.fact!,
    producer: observation.producer!,
    ...(observation.dispatchId === undefined ? {} : { dispatchId: observation.dispatchId }),
    observationId: observation.id,
    observedAt: observation.observedAt,
    ...(observation.expiresAt === undefined ? {} : { expiresAt: observation.expiresAt }),
    ...(observation.derivedFrom === undefined ? {} : { derivedFrom: [...observation.derivedFrom] }),
    reference: defaultReference(observation),
  };
  return entry;
}

function addEvidence(evidence: readonly Evidence[], entry: Evidence): Evidence[] | null {
  const existing = evidence.find((candidate) => candidate.id === entry.id);
  if (existing === undefined) return [...evidence, entry];
  return canonicalJson(existing) === canonicalJson(entry) ? [...evidence] : null;
}

function staleCode(observation: Observation, item: WorkItem): string {
  return observation.epoch !== item.epoch ? "stale_epoch" : "stale_revision";
}

// ------------------------------------------------------------------ observation reducer

export function reduceObservation(
  stateInput: CoordinationState,
  observationInput: Observation,
  now: number,
  options: ReduceOptions = {},
): ReduceResult {
  assertNow(now);
  const state = stateInput;
  const observation = parseWith(ObservationSchema, "observation", observationInput);
  const digest = observationPayloadDigest(observation);

  // Observation id + payload dedupe happens before CAS: a retried observation whose item version
  // has already moved on is still the same no-op (or the same conflict), never a silent second
  // mutation.
  const prior = state.observationDigests[observation.id];
  if (prior !== undefined) {
    return prior === digest
      ? result("duplicate", state)
      : result("conflict", state, { code: "observation_conflict" });
  }

  if (observation.observedAt > now) {
    return result("conflict", state, { code: "observation_from_future" });
  }
  if (observation.itemId !== state.item.id) {
    return result("conflict", state, { code: "item_mismatch" });
  }

  const expected = casVersion(observation.expectedVersion, options.expectedVersion, state.item);
  if (expected === undefined) return result("conflict", state, { code: "version_required" });
  if (expected === -1) return result("conflict", state, { code: "version_conflict" });

  if (observation.kind === "recheck") {
    // A recheck asks for re-read only: no evidence, no retry-budget reset, no version bump.
    return result("noop", withObservationDigest(state, observation.id, digest, now));
  }

  if (observation.kind === "head_changed") {
    if (observation.epoch <= state.item.epoch) {
      return result(
        "stale",
        withObservationDigest(state, observation.id, digest, now),
        { code: "stale_epoch" },
      );
    }
    const item: WorkItem = {
      ...state.item,
      version: state.item.version + 1,
      revision: observation.revision,
      ...(observation.head === undefined ? {} : { head: observation.head }),
      epoch: observation.epoch,
    };
    return result("applied", {
      ...state,
      item,
      evidence: markStaleEvidence(state.evidence, item.id, item.epoch, now),
      attempts: markStaleAttempts(state.attempts, item.id, now),
      observationDigests: { ...state.observationDigests, [observation.id]: digest },
      updatedAt: now,
    });
  }

  if (observation.kind === "negative_observation") {
    if (observation.epoch !== state.item.epoch || observation.revision !== state.item.revision) {
      return result(
        "stale",
        withObservationDigest(state, observation.id, digest, now),
        { code: staleCode(observation, state.item) },
      );
    }
    if (observation.epochBump !== undefined && observation.epochBump <= state.item.epoch) {
      return result("conflict", state, { code: "epoch_conflict" });
    }
    const direct = new Set<string>(observation.invalidatesEvidenceIds ?? []);
    for (const entry of state.evidence) {
      if (entry.invalidatedByObservationId === observation.id) direct.add(entry.id);
    }
    // Derived evidence is invalidated transitively, independent of the array order in the state.
    let changed = true;
    while (changed) {
      changed = false;
      for (const entry of state.evidence) {
        if (direct.has(entry.id)) continue;
        if (entry.derivedFrom?.some((parent) => direct.has(parent)) === true) {
          direct.add(entry.id);
          changed = true;
        }
      }
    }
    const newEpoch = observation.epochBump ?? state.item.epoch;
    const evidence = state.evidence.map((entry) => {
      if (direct.has(entry.id)) {
        if (entry.status === "revoked" && entry.revokedAt !== undefined) return entry;
        return {
          ...entry,
          status: "revoked" as const,
          revokedAt: now,
          revokedByObservationId: observation.id,
          invalidatedByObservationId: entry.invalidatedByObservationId ?? observation.id,
        };
      }
      if (newEpoch !== state.item.epoch && entry.itemId === state.item.id && entry.epoch !== newEpoch) {
        if (entry.status === "revoked" || entry.status === "stale") return entry;
        return { ...entry, status: "stale" as const, staleAt: now };
      }
      return entry;
    });
    const item: WorkItem = {
      ...state.item,
      version: state.item.version + 1,
      ...(newEpoch === state.item.epoch ? {} : { epoch: newEpoch }),
    };
    return result("applied", {
      ...state,
      item,
      evidence,
      attempts:
        newEpoch === state.item.epoch ? state.attempts : markStaleAttempts(state.attempts, item.id, now),
      observationDigests: { ...state.observationDigests, [observation.id]: digest },
      updatedAt: now,
    });
  }

  if (observation.kind === "evidence_result" || observation.kind === "external_observation") {
    if (observation.epoch !== state.item.epoch || observation.revision !== state.item.revision) {
      return result(
        "stale",
        withObservationDigest(state, observation.id, digest, now),
        { code: staleCode(observation, state.item) },
      );
    }
    if (observation.outcome !== "verified") {
      // A non-verified result never creates evidence.
      return result("applied", {
        ...state,
        item: { ...state.item, version: state.item.version + 1 },
        observationDigests: { ...state.observationDigests, [observation.id]: digest },
        updatedAt: now,
      });
    }
    const entry = evidenceFromObservation(observation, state.item, now);
    const evidence = addEvidence(state.evidence, entry);
    if (evidence === null) return result("conflict", state, { code: "evidence_conflict" });
    return result("applied", {
      ...state,
      item: { ...state.item, version: state.item.version + 1 },
      evidence,
      observationDigests: { ...state.observationDigests, [observation.id]: digest },
      updatedAt: now,
    });
  }

  if (observation.kind === "api_error") {
    if (observation.epoch !== state.item.epoch || observation.revision !== state.item.revision) {
      return result(
        "stale",
        withObservationDigest(state, observation.id, digest, now),
        { code: staleCode(observation, state.item) },
      );
    }
    // An API error is neither success nor evidence the PR disappeared: no evidence is produced,
    // the item is not closed, and no operation is promoted to confirmed. Only the observation
    // ledger and CAS version advance.
    return result("applied", {
      ...state,
      item: { ...state.item, version: state.item.version + 1 },
      observationDigests: { ...state.observationDigests, [observation.id]: digest },
      updatedAt: now,
    });
  }

  return result("conflict", state, { code: "unsupported_observation" });
}

// ------------------------------------------------------------------ settlement reducer

function settlementAttempt(
  state: CoordinationState,
  settlement: StageSettlement,
  status: StageAttempt["status"],
  now: number,
): { attempts: StageAttempt[]; found: boolean } {
  let found = false;
  const attempts = state.attempts.map((entry) => {
    if (
      entry.dispatchId === settlement.dispatchId ||
      (entry.stageId === settlement.stageId && entry.attempt === settlement.attempt)
    ) {
      found = true;
      return {
        ...entry,
        status,
        settledAt: now,
        ...(status === "stale" ? { staleAt: now } : {}),
        ...(settlement.errorCode === undefined ? {} : { errorCode: settlement.errorCode }),
        ...(settlement.detail === undefined ? {} : { detail: settlement.detail }),
      };
    }
    return entry;
  });
  if (found) return { attempts, found: true };
  const created: StageAttempt = {
    itemId: settlement.itemId,
    epoch: settlement.epoch,
    revision: settlement.revision,
    stageId: settlement.stageId,
    attempt: settlement.attempt,
    dispatchId: settlement.dispatchId,
    ...(settlement.runId === undefined ? {} : { runId: settlement.runId }),
    ...(settlement.irHash === undefined ? {} : { irHash: settlement.irHash }),
    status,
    settledAt: now,
    ...(status === "stale" ? { staleAt: now } : {}),
    ...(settlement.errorCode === undefined ? {} : { errorCode: settlement.errorCode }),
    ...(settlement.detail === undefined ? {} : { detail: settlement.detail }),
  };
  return { attempts: [...attempts, created], found: false };
}

export function reduceSettlement(
  stateInput: CoordinationState,
  settlementInput: StageSettlement,
  now: number,
  options: ReduceOptions = {},
): ReduceResult {
  assertNow(now);
  const state = stateInput;
  const settlement = parseWith(StageSettlementSchema, "settlement", settlementInput);
  const digest = settlementPayloadDigest(settlement);

  const prior = state.settlementDigests[settlement.id];
  if (prior !== undefined) {
    return prior === digest
      ? result("duplicate", state)
      : result("conflict", state, { code: "settlement_conflict" });
  }
  if (settlement.itemId !== state.item.id) {
    return result("conflict", state, { code: "item_mismatch" });
  }
  const expected = casVersion(settlement.expectedVersion, options.expectedVersion, state.item);
  if (expected === undefined) return result("conflict", state, { code: "version_required" });
  if (expected === -1) return result("conflict", state, { code: "version_conflict" });

  if (settlement.epoch !== state.item.epoch || settlement.revision !== state.item.revision) {
    // A stale result must not create evidence, spend retry budget or release the claim. If the
    // matching attempt was still active, mark it stale so an operator can reconcile it.
    const stale = settlementAttempt(state, settlement, "stale", now);
    return result(
      "stale",
      {
        ...state,
        attempts: stale.attempts,
        settlementDigests: { ...state.settlementDigests, [settlement.id]: digest },
        updatedAt: now,
      },
      { code: settlement.epoch !== state.item.epoch ? "stale_epoch" : "stale_revision" },
    );
  }

  if (settlement.status === "stale") {
    const settled = settlementAttempt(state, settlement, "stale", now);
    return result(
      "stale",
      {
        ...state,
        attempts: settled.attempts,
        settlementDigests: { ...state.settlementDigests, [settlement.id]: digest },
        updatedAt: now,
      },
      { code: "stale_result" },
    );
  }

  const attemptStatus: StageAttempt["status"] =
    settlement.status === "succeeded"
      ? "succeeded"
      : settlement.status === "failed"
        ? "failed"
        : "cancelled";
  const settled = settlementAttempt(state, settlement, attemptStatus, now);

  let evidence = state.evidence;
  let retryUsage = state.retryUsage;
  let retryExhausted: boolean | undefined;
  let usage: number | undefined;

  if (settlement.status === "failed") {
    const key = `${settlement.epoch}:${settlement.stageId}`;
    usage = (state.retryUsage[key] ?? 0) + 1;
    retryUsage = { ...state.retryUsage, [key]: usage };
    const limit = options.retryLimit ?? settlement.maxRetries ?? 0;
    retryExhausted = usage > limit;
  }

  if (settlement.status === "succeeded" && settlement.fact !== undefined) {
    const reference: Reference =
      settlement.reference ?? {
        type: "step-result",
        dispatchId: settlement.dispatchId,
      };
    const entry: Evidence = {
      id: settlement.evidenceId ?? `ev:${settlement.id}`,
      itemId: state.item.id,
      epoch: state.item.epoch,
      revision: state.item.revision,
      fact: settlement.fact,
      producer: settlement.producer ?? stageProducer(settlement.stageId),
      dispatchId: settlement.dispatchId,
      observationId: settlement.observationId ?? settlement.id,
      observedAt: now,
      ...(settlement.expiresAt === undefined ? {} : { expiresAt: settlement.expiresAt }),
      ...(settlement.derivedFrom === undefined ? {} : { derivedFrom: [...settlement.derivedFrom] }),
      reference,
    };
    const nextEvidence = addEvidence(evidence, entry);
    if (nextEvidence === null) return result("conflict", state, { code: "evidence_conflict" });
    evidence = nextEvidence;
  }

  let nextState: WorkItem["state"] = state.item.state;
  if (settlement.status === "succeeded") {
    if (options.goal !== undefined && settlement.fact === options.goal) nextState = "done";
    else if (state.item.state === "running") nextState = "ready";
  } else if (settlement.status === "failed") {
    nextState = retryExhausted === true ? "failed" : "blocked";
  } else if (settlement.status === "cancelled") {
    nextState = "cancelled";
  }

  const item: WorkItem = {
    ...state.item,
    version: state.item.version + 1,
    state: nextState,
  };
  const next: CoordinationState = {
    ...state,
    item,
    evidence,
    attempts: settled.attempts,
    retryUsage,
    settlementDigests: { ...state.settlementDigests, [settlement.id]: digest },
    updatedAt: now,
  };
  return result("applied", next, {
    ...(retryExhausted === undefined ? {} : { retryExhausted }),
    ...(usage === undefined ? {} : { retryUsage: usage }),
  });
}

// ------------------------------------------------------------------ dependency cycles

export interface DependencyNode {
  readonly id?: string;
  readonly dependencies?: readonly Dependency[];
}

/**
 * Build the dependency adjacency from known items and the proposed dependency list. A target with
 * no item record is still a node (a leaf): when that item appears later it can close a cycle, and
 * self-edges or cycles through known items are refused even if the old edge pointed at an item
 * that did not exist when it was written.
 */
function buildAdjacency(
  itemId: string,
  proposed: readonly Dependency[],
  itemsById: Readonly<Record<string, DependencyNode>>,
): Map<string, string[]> {
  const adjacency = new Map<string, string[]>();
  for (const [id, node] of Object.entries(itemsById)) {
    const deps = (node.dependencies ?? []).map((dependency) => dependency.itemId);
    adjacency.set(id, [...new Set(deps)].sort());
  }
  adjacency.set(itemId, [...new Set(proposed.map((dependency) => dependency.itemId))].sort());
  for (const deps of adjacency.values()) {
    for (const target of deps) {
      if (!adjacency.has(target)) adjacency.set(target, []);
    }
  }
  return adjacency;
}

export function findDependencyCycle(
  itemId: string,
  proposed: readonly Dependency[],
  itemsById: Readonly<Record<string, DependencyNode>> = {},
): readonly string[] | null {
  const adjacency = buildAdjacency(itemId, proposed, itemsById);
  const state = new Map<string, 0 | 1 | 2>();
  const path: string[] = [];

  const visit = (current: string): readonly string[] | null => {
    const seen = state.get(current) ?? 0;
    if (seen === 1) {
      const index = path.indexOf(current);
      return [...path.slice(index), current];
    }
    if (seen === 2) return null;
    state.set(current, 1);
    path.push(current);
    for (const target of adjacency.get(current) ?? []) {
      const cycle = visit(target);
      if (cycle !== null) return cycle;
    }
    path.pop();
    state.set(current, 2);
    return null;
  };

  for (const node of [...adjacency.keys()].sort()) {
    const cycle = visit(node);
    if (cycle !== null) return cycle;
  }
  return null;
}

export function reduceDependencies(
  stateInput: CoordinationState,
  mutationInput: DependencyMutation,
  now: number,
  itemsById: Readonly<Record<string, DependencyNode>> = {},
): ReduceResult {
  assertNow(now);
  const state = stateInput;
  const mutation = parseWith(DependencyMutationSchema, "dependency mutation", mutationInput);
  if (mutation.itemId !== undefined && mutation.itemId !== state.item.id) {
    return result("conflict", state, { code: "item_mismatch" });
  }
  const expected = casVersion(mutation.expectedVersion, undefined, state.item);
  if (expected === undefined) return result("conflict", state, { code: "version_required" });
  if (expected === -1) return result("conflict", state, { code: "version_conflict" });

  const seen = new Set<string>();
  for (const dependency of mutation.dependencies) {
    const key = canonicalJson(dependency);
    if (seen.has(key)) return result("conflict", state, { code: "duplicate_dependency" });
    seen.add(key);
  }

  const cycle = findDependencyCycle(state.item.id, mutation.dependencies, itemsById);
  if (cycle !== null) {
    return result("conflict", state, { code: "dependency_cycle", cycle });
  }

  const item: WorkItem = {
    ...state.item,
    version: state.item.version + 1,
    dependencies: mutation.dependencies.map((dependency) => ({ ...dependency })),
  };
  return result("applied", { ...state, item, updatedAt: now });
}

// ------------------------------------------------------------------ schema parsing exports

export function parseObservation(input: unknown): Observation {
  return parseWith(ObservationSchema, "observation", input);
}

export function parseStageSettlement(input: unknown): StageSettlement {
  return parseWith(StageSettlementSchema, "settlement", input);
}

export function parseWorkItem(input: unknown): WorkItem {
  return parseWith(WorkItemSchema, "item", input);
}

export function parseCoordinationState(input: unknown): CoordinationState {
  return parseWith(CoordinationStateSchema, "state", input);
}
