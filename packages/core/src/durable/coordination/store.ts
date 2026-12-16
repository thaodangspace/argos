/**
 * Durable coordination store (spec 03 Phase 2, FR1–FR4).
 *
 * One `CoordinationStore` wraps the host's `Harness` handful of commits. Every mutation is one
 * `harness.commit()`: it reads the index roster first, hydrates the indexed documents strictly,
 * checks observation id/digest, CAS version, epoch, dependency edges, global canonical resource
 * claims or dispatch id, then writes the item/evidence/inbox/index/audit documents together. A
 * refusal returns without writing; a corrupt stored row raises `invalid_request` (fail closed).
 *
 * Reads go through the index roster only — never a scan of pi-durable task rows and never SQL.
 * This module is internal to Phase 2: nothing here is exported from the durable subpath.
 */

import type { Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import { z } from "zod";

import { ArgosError } from "../../errors.js";
import { canonicalJson } from "../../playbook/hash.js";
import {
  CodeSchema,
  DependencySchema,
  IdSchema,
  ObservationSchema,
  OperationSchema,
  OperationStatusSchema,
  ResourceKeySchema,
  SafeTextSchema,
  StageAttemptSchema,
  StageIdSchema,
  StageSettlementSchema,
  WorkItemSchema,
  type Claim,
  type Dependency,
  type Evidence,
  type Observation,
  type Operation,
  type OperationKey,
  type OperationStatus,
  type StageAttempt,
  type WorkItem,
} from "../../coordination/model.js";
import {
  DependencyMutationSchema,
  createCoordinationState,
  findDependencyCycle,
  parseObservation,
  parseStageSettlement,
  parseWorkItem,
  payloadDigest,
  reduceDependencies,
  reduceObservation,
  reduceSettlement,
  type CoordinationState,
  type ReduceResult,
} from "../../coordination/evidence.js";
import { MAX_STAGE_RESOURCES } from "../../coordination/policy.js";
import {
  ClaimDocFamily,
  DispatchDocFamily,
  EvidenceDocFamily,
  InboxDocFamily,
  ItemDocFamily,
  OperationDocFamily,
  RunLinkDocFamily,
  canonicalizeResources,
  coordinationClaimId,
  hydrateClaimDoc,
  hydrateDispatchDoc,
  hydrateEvidenceDoc,
  hydrateInboxDoc,
  hydrateOperationDoc,
  hydrateRunLinkDoc,
  inboxDedupeKey,
  inboxIdForDedupe,
  operationKeyDigest,
  parseNewInboxInput,
  parseOperationInput,
  parseOperationKey,
  parseResourceAliases,
  resolveCanonicalResources,
  type CoordinationIndex,
  type InboxEntry,
  type ItemDoc,
  type NewInboxInput,
  type RunLink,
} from "./documents.js";
import {
  appendAudit,
  readAuditEntries,
  readEntitySnapshot,
  readFamilyInTx,
  readIndexInTx,
  readIndexSnapshot,
  readItemDocInTx,
  readItemDocSnapshot,
  writeFamilyInTx,
  writeIndexInTx,
  type AuditReadOptions,
  type AuditReadResult,
} from "./persistence.js";

// ------------------------------------------------------------------ result and input schemas

export interface StoreResult {
  readonly status: "applied" | "duplicate" | "conflict" | "noop" | "stale";
  readonly code?: string;
  readonly item?: WorkItem;
  readonly cycle?: readonly string[];
  readonly retryExhausted?: boolean;
  readonly retryUsage?: number;
  readonly inbox?: InboxEntry;
  readonly claim?: Claim;
  readonly claimIds?: readonly string[];
  readonly resource?: string;
  readonly ownerDispatchId?: string;
  readonly claimId?: string;
  readonly operation?: Operation;
  readonly operationId?: string;
}

export interface ApplyOptions {
  readonly expectedVersion?: number;
  readonly retryLimit?: number;
  readonly goal?: string;
  readonly inbox?: NewInboxInput;
}

export interface FixtureBatchInput {
  readonly namespace: string;
  readonly policyHash: string;
  readonly items: readonly WorkItem[];
  readonly observations: readonly Observation[];
  readonly now: number;
}

export interface FixtureBatchResult {
  readonly status: "applied" | "conflict";
  readonly code?: string;
  readonly message?: string;
  readonly registered: number;
  readonly observationsApplied: number;
}

class FixtureBatchRejection extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const AcquireClaimsInputSchema = z.strictObject({
  itemId: IdSchema,
  epoch: z.number().int().min(1),
  stageId: StageIdSchema,
  dispatchId: IdSchema,
  resources: z.array(ResourceKeySchema).min(1).max(MAX_STAGE_RESOURCES),
});

export type AcquireClaimsInput = z.infer<typeof AcquireClaimsInputSchema>;

const OperationUpdateSchema = z.strictObject({
  status: OperationStatusSchema,
  epoch: z.number().int().min(1).optional(),
  stageId: StageIdSchema.optional(),
  evidenceId: IdSchema.optional(),
  observationId: IdSchema.optional(),
  errorCode: CodeSchema.optional(),
  note: SafeTextSchema.optional(),
});

export type OperationUpdate = z.infer<typeof OperationUpdateSchema>;

function issuesText(error: z.ZodError): string {
  return error.issues
    .slice(0, 20)
    .map((issue) => `${issue.path.length === 0 ? "<root>" : issue.path.map(String).join(".")}: ${issue.message}`)
    .join("; ");
}

function parseStrict<T>(schema: z.ZodType<T>, what: string, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ArgosError(
      "invalid_request",
      `coordination ${what}: invalid value (${issuesText(parsed.error)})`,
    );
  }
  return parsed.data;
}

function assertNow(now: number): void {
  if (!Number.isInteger(now) || now < 0) {
    throw new ArgosError("invalid_request", "coordination store: now must be a whole epoch ms");
  }
}

// ------------------------------------------------------------------ index list helpers

function addUnique(list: string[], value: string): void {
  if (list.includes(value)) return;
  list.push(value);
  list.sort();
}

function removeValue(list: string[], value: string): void {
  const at = list.indexOf(value);
  if (at >= 0) list.splice(at, 1);
}

function addToRecordList(record: Record<string, string[]>, key: string, value: string): void {
  const list = record[key] ?? [];
  addUnique(list, value);
  record[key] = list;
}

function updateReverseDependencies(
  index: { reverseDependencies: Record<string, string[]> },
  itemId: string,
  oldDependencies: readonly Dependency[],
  newDependencies: readonly Dependency[],
): void {
  const oldTargets = new Set(oldDependencies.map((dependency) => dependency.itemId));
  const newTargets = new Set(newDependencies.map((dependency) => dependency.itemId));
  for (const target of oldTargets) {
    if (newTargets.has(target)) continue;
    const dependents = index.reverseDependencies[target];
    if (dependents === undefined) continue;
    removeValue(dependents, itemId);
    if (dependents.length === 0) delete index.reverseDependencies[target];
  }
  for (const target of newTargets) {
    if (oldTargets.has(target)) continue;
    addToRecordList(index.reverseDependencies, target, itemId);
  }
}

// ------------------------------------------------------------------ loaded state

export interface LoadedItemState {
  readonly doc: ItemDoc;
  readonly state: CoordinationState;
  readonly evidenceById: Map<string, Evidence>;
  readonly dispatchById: Map<string, StageAttempt>;
  readonly claimById: Map<string, Claim>;
  readonly operationById: Map<string, Operation>;
}

export async function loadItemStateInTx(
  tx: Tx,
  index: CoordinationIndex,
  itemId: string,
): Promise<LoadedItemState | undefined> {
  const doc = await readItemDocInTx(tx, index, itemId);
  if (doc === undefined) return undefined;
  const evidence: Evidence[] = [];
  for (const evidenceId of index.evidenceByItem[itemId] ?? []) {
    const entry = await readFamilyInTx(tx, EvidenceDocFamily, evidenceId, hydrateEvidenceDoc);
    if (entry.itemId !== itemId) {
      throw new ArgosError(
        "invalid_request",
        `coordination evidence ${JSON.stringify(evidenceId)} is indexed under another item`,
      );
    }
    evidence.push(entry);
  }
  const attempts: StageAttempt[] = [];
  for (const dispatchId of index.dispatchesByItem[itemId] ?? []) {
    const attempt = await readFamilyInTx(tx, DispatchDocFamily, dispatchId, hydrateDispatchDoc);
    if (attempt.itemId !== itemId) {
      throw new ArgosError(
        "invalid_request",
        `coordination dispatch ${JSON.stringify(dispatchId)} is indexed under another item`,
      );
    }
    attempts.push(attempt);
  }
  const claims: Claim[] = [];
  for (const claimId of index.claimsByItem[itemId] ?? []) {
    const claim = await readFamilyInTx(tx, ClaimDocFamily, claimId, hydrateClaimDoc);
    if (claim.itemId !== itemId) {
      throw new ArgosError(
        "invalid_request",
        `coordination claim ${JSON.stringify(claimId)} is indexed under another item`,
      );
    }
    claims.push(claim);
  }
  const operations: Operation[] = [];
  for (const operationId of index.operationsByItem[itemId] ?? []) {
    const operation = await readFamilyInTx(tx, OperationDocFamily, operationId, hydrateOperationDoc);
    if (operation.operationKey.itemId !== itemId) {
      throw new ArgosError(
        "invalid_request",
        `coordination operation ${JSON.stringify(operationId)} is indexed under another item`,
      );
    }
    operations.push(operation);
  }
  const state = createCoordinationState(doc.item, {
    evidence,
    claims,
    attempts,
    operations,
    observationDigests: doc.observationDigests,
    settlementDigests: doc.settlementDigests,
    retryUsage: doc.retryUsage,
    updatedAt: doc.updatedAt,
  });
  return {
    doc,
    state,
    evidenceById: new Map(evidence.map((entry) => [entry.id, entry] as const)),
    dispatchById: new Map(attempts.map((entry) => [entry.dispatchId, entry] as const)),
    claimById: new Map(claims.map((entry) => [entry.id, entry] as const)),
    operationById: new Map(operations.map((entry) => [entry.id, entry] as const)),
  };
}

// ------------------------------------------------------------------ result mapping

function mapReduceResult(reduced: ReduceResult, fallback: WorkItem): StoreResult {
  return {
    status: reduced.status,
    ...(reduced.code === undefined ? {} : { code: reduced.code }),
    item: reduced.state.item ?? fallback,
    ...(reduced.cycle === undefined ? {} : { cycle: reduced.cycle }),
    ...(reduced.retryExhausted === undefined ? {} : { retryExhausted: reduced.retryExhausted }),
    ...(reduced.retryUsage === undefined ? {} : { retryUsage: reduced.retryUsage }),
  };
}

function observationDigest(observation: { readonly expectedVersion?: number | undefined }): string {
  const payload: Record<string, unknown> = { ...observation };
  delete payload["expectedVersion"];
  return payloadDigest(payload);
}

function settlementDigest(settlement: { readonly expectedVersion?: number | undefined }): string {
  const payload: Record<string, unknown> = { ...settlement };
  delete payload["expectedVersion"];
  return payloadDigest(payload);
}

function assertObservationInbox(observationItemId: string, inbox: NewInboxInput | undefined): void {
  if (inbox === undefined) return;
  if (inbox.itemId !== observationItemId) {
    throw new ArgosError(
      "invalid_request",
      "coordination inbox entry must belong to the observed item",
    );
  }
}

// ------------------------------------------------------------------ transaction-scoped mutations

async function registerItemInTx(
  tx: Tx,
  index: CoordinationIndex,
  parsed: WorkItem,
  now: number,
): Promise<StoreResult> {
  if (index.items.includes(parsed.id)) {
    const doc = await readItemDocInTx(tx, index, parsed.id);
    if (doc !== undefined && canonicalJson(doc.item) === canonicalJson(parsed)) {
      return { status: "duplicate", item: doc.item };
    }
    return { status: "conflict", code: "item_exists", ...(doc === undefined ? {} : { item: doc.item }) };
  }
  const dependencies = parsed.dependencies ?? [];
  if (dependencies.length > 0) {
    const itemsById: Record<string, { id: string; dependencies?: readonly Dependency[] }> = {};
    for (const indexedId of index.items) {
      const existing = await readItemDocInTx(tx, index, indexedId);
      if (existing === undefined) continue;
      itemsById[indexedId] = {
        id: indexedId,
        ...(existing.item.dependencies === undefined
          ? {}
          : { dependencies: existing.item.dependencies }),
      };
    }
    const cycle = findDependencyCycle(parsed.id, dependencies, itemsById);
    if (cycle !== null) {
      return { status: "conflict", code: "dependency_cycle", cycle } as StoreResult;
    }
  }
  const doc: ItemDoc = {
    item: parsed,
    observationDigests: {},
    settlementDigests: {},
    retryUsage: {},
    updatedAt: now,
  };
  await writeFamilyInTx(tx, ItemDocFamily, parsed.id, doc);
  addUnique(index.items, parsed.id);
  updateReverseDependencies(index, parsed.id, [], parsed.dependencies ?? []);
  await appendAudit(tx, index, [
    {
      at: now,
      kind: "item_registered",
      itemId: parsed.id,
      revision: parsed.revision,
      epoch: parsed.epoch,
    },
  ]);
  return { status: "applied", item: parsed };
}

async function applyObservationInTx(
  tx: Tx,
  index: CoordinationIndex,
  observation: Observation,
  digest: string,
  inbox: NewInboxInput | undefined,
  now: number,
  options: ApplyOptions,
): Promise<StoreResult> {
  const loaded = await loadItemStateInTx(tx, index, observation.itemId);
  if (loaded === undefined) return { status: "conflict", code: "item_unknown" } as StoreResult;

  const prior = loaded.doc.observationDigests[observation.id];
  if (prior !== undefined) {
    return prior === digest
      ? ({ status: "duplicate", item: loaded.doc.item } as StoreResult)
      : ({ status: "conflict", code: "observation_conflict", item: loaded.doc.item } as StoreResult);
  }

  const reduced = reduceObservation(loaded.state, observation, now, options);
  if (reduced.status === "duplicate" || reduced.status === "conflict") {
    return mapReduceResult(reduced, loaded.doc.item);
  }

  await persistStateInTx(tx, index, loaded, reduced.state, now);

  let inboxResult: InboxEntry | undefined;
  if (inbox !== undefined) {
    const written = await upsertInboxInTx(tx, index, inbox, now);
    inboxResult = written.entry;
    await appendAudit(tx, index, [
      {
        at: now,
        kind: written.status === "applied" ? "inbox_opened" : "inbox_seen",
        itemId: written.entry.itemId,
        revision: written.entry.revision,
        ...(written.entry.epoch === undefined ? {} : { epoch: written.entry.epoch }),
        ...(written.entry.stageId === undefined ? {} : { stageId: written.entry.stageId }),
        inboxId: written.entry.id,
        observationId: observation.id,
      },
    ]);
  }

  await appendAudit(tx, index, [
    {
      at: now,
      kind: `observation_${reduced.status}`,
      itemId: reduced.state.item.id,
      revision: reduced.state.item.revision,
      epoch: reduced.state.item.epoch,
      observationId: observation.id,
      ...(observation.dispatchId === undefined ? {} : { dispatchId: observation.dispatchId }),
      ...(observation.stageId === undefined ? {} : { stageId: observation.stageId }),
      ...(reduced.code === undefined ? {} : { code: reduced.code }),
      ...(observation.kind === undefined ? {} : { detail: observation.kind }),
    },
  ]);
  return {
    ...mapReduceResult(reduced, loaded.doc.item),
    ...(inboxResult === undefined ? {} : { inbox: inboxResult }),
  };
}

// ------------------------------------------------------------------ persisted state helpers

async function ensureAttemptLinkInTx(
  tx: Tx,
  index: CoordinationIndex,
  attempt: StageAttempt,
  now: number,
): Promise<void> {
  if (attempt.runId === undefined) return;
  const mapped = index.dispatchToRun[attempt.dispatchId];
  const reverse = index.runToDispatch[attempt.runId];
  if (mapped !== undefined && mapped !== attempt.runId) {
    throw new ArgosError(
      "invalid_request",
      `coordination dispatch ${JSON.stringify(attempt.dispatchId)} is already linked to another run`,
    );
  }
  if (reverse !== undefined && reverse !== attempt.dispatchId) {
    throw new ArgosError(
      "invalid_request",
      `coordination run ${JSON.stringify(attempt.runId)} is already linked to another dispatch`,
    );
  }
  if (mapped === undefined && reverse === undefined) {
    const link: RunLink = {
      runId: attempt.runId,
      dispatchId: attempt.dispatchId,
      itemId: attempt.itemId,
      epoch: attempt.epoch,
      revision: attempt.revision,
      stageId: attempt.stageId,
      attempt: attempt.attempt,
      ...(attempt.irHash === undefined ? {} : { irHash: attempt.irHash }),
      createdAt: now,
    };
    await writeFamilyInTx(tx, RunLinkDocFamily, link.runId, link);
    index.dispatchToRun[attempt.dispatchId] = attempt.runId;
    index.runToDispatch[attempt.runId] = attempt.dispatchId;
  } else {
    index.dispatchToRun[attempt.dispatchId] = attempt.runId;
    index.runToDispatch[attempt.runId] = attempt.dispatchId;
  }
}

async function persistStateInTx(
  tx: Tx,
  index: CoordinationIndex,
  loaded: LoadedItemState,
  state: CoordinationState,
  now: number,
): Promise<void> {
  const nextDoc: ItemDoc = {
    item: state.item,
    observationDigests: state.observationDigests,
    settlementDigests: state.settlementDigests,
    retryUsage: state.retryUsage,
    updatedAt: state.updatedAt,
  };
  if (canonicalJson(nextDoc) !== canonicalJson(loaded.doc)) {
    await writeFamilyInTx(tx, ItemDocFamily, state.item.id, nextDoc);
  }

  for (const entry of state.evidence) {
    const old = loaded.evidenceById.get(entry.id);
    if (old !== undefined && canonicalJson(old) === canonicalJson(entry)) continue;
    await writeFamilyInTx(tx, EvidenceDocFamily, entry.id, entry);
    addUnique(index.evidenceIds, entry.id);
    addToRecordList(index.evidenceByItem, entry.itemId, entry.id);
  }

  for (const attempt of state.attempts) {
    const old = loaded.dispatchById.get(attempt.dispatchId);
    if (old === undefined || canonicalJson(old) !== canonicalJson(attempt)) {
      await writeFamilyInTx(tx, DispatchDocFamily, attempt.dispatchId, attempt);
      addUnique(index.dispatchIds, attempt.dispatchId);
      addToRecordList(index.dispatchesByItem, attempt.itemId, attempt.dispatchId);
    }
    await ensureAttemptLinkInTx(tx, index, attempt, now);
  }
}

async function upsertInboxInTx(
  tx: Tx,
  index: CoordinationIndex,
  input: NewInboxInput,
  now: number,
): Promise<{ readonly status: "applied" | "duplicate"; readonly entry: InboxEntry; readonly changed: boolean }> {
  const digest = inboxDedupeKey(input.itemId, input.revision, input.reasonKey);
  const existingId = index.inboxByDedupe[digest];
  if (existingId !== undefined) {
    const existing = await readFamilyInTx(tx, InboxDocFamily, existingId, hydrateInboxDoc);
    if (existing.dedupeKey !== digest) {
      throw new ArgosError(
        "invalid_request",
        `coordination inbox ${JSON.stringify(existingId)} has a mismatched dedupe key`,
      );
    }
    const lastSeenAt = Math.max(existing.lastSeenAt, now);
    if (lastSeenAt === existing.lastSeenAt) {
      return { status: "duplicate", entry: existing, changed: false };
    }
    const entry: InboxEntry = { ...existing, lastSeenAt };
    await writeFamilyInTx(tx, InboxDocFamily, entry.id, entry);
    return { status: "duplicate", entry, changed: true };
  }

  const id = inboxIdForDedupe(digest);
  if (index.inboxIds.includes(id)) {
    throw new ArgosError(
      "invalid_request",
      `coordination inbox id ${JSON.stringify(id)} already exists for another key`,
    );
  }
  const entry: InboxEntry = {
    id,
    dedupeKey: digest,
    itemId: input.itemId,
    revision: input.revision,
    ...(input.epoch === undefined ? {} : { epoch: input.epoch }),
    ...(input.stageId === undefined ? {} : { stageId: input.stageId }),
    reasonKey: input.reasonKey,
    ...(input.code === undefined ? {} : { code: input.code }),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    ...(input.note === undefined ? {} : { note: input.note }),
    ...(input.provenance === undefined ? {} : { provenance: input.provenance }),
    openedAt: now,
    lastSeenAt: now,
    status: "open",
  };
  await writeFamilyInTx(tx, InboxDocFamily, entry.id, entry);
  addUnique(index.inboxIds, entry.id);
  index.inboxByDedupe[digest] = entry.id;
  addToRecordList(index.inboxByItem, entry.itemId, entry.id);
  return { status: "applied", entry, changed: true };
}

// ------------------------------------------------------------------ store

export class CoordinationStore {
  readonly harness: Harness;
  readonly context: Context;

  constructor(harness: Harness, context: Context) {
    this.harness = harness;
    this.context = context;
  }

  // ---------------------------------------------------------------- index

  async index() {
    return await readIndexSnapshot(this.harness, this.context);
  }

  async listItems(): Promise<WorkItem[]> {
    const index = await this.index();
    const items: WorkItem[] = [];
    for (const itemId of index.items) {
      const doc = await readItemDocSnapshot(this.harness, this.context, index, itemId);
      if (doc !== undefined) items.push(doc.item);
    }
    return items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async getItemDoc(itemId: string): Promise<ItemDoc | undefined> {
    const index = await this.index();
    return await readItemDocSnapshot(this.harness, this.context, index, itemId);
  }

  async getItem(itemId: string): Promise<WorkItem | undefined> {
    const doc = await this.getItemDoc(itemId);
    return doc?.item;
  }

  async readItemState(itemId: string): Promise<CoordinationState | undefined> {
    const index = await this.index();
    const doc = await readItemDocSnapshot(this.harness, this.context, index, itemId);
    if (doc === undefined) return undefined;
    const evidence: Evidence[] = [];
    for (const evidenceId of index.evidenceByItem[itemId] ?? []) {
      const entry = await readEntitySnapshot(
        this.harness,
        this.context,
        EvidenceDocFamily,
        evidenceId,
        hydrateEvidenceDoc,
        "evidence",
      );
      if (entry !== undefined) evidence.push(entry);
    }
    const attempts: StageAttempt[] = [];
    for (const dispatchId of index.dispatchesByItem[itemId] ?? []) {
      const attempt = await readEntitySnapshot(
        this.harness,
        this.context,
        DispatchDocFamily,
        dispatchId,
        hydrateDispatchDoc,
        "dispatch",
      );
      if (attempt !== undefined) attempts.push(attempt);
    }
    const claims: Claim[] = [];
    for (const claimId of index.claimsByItem[itemId] ?? []) {
      const claim = await readEntitySnapshot(
        this.harness,
        this.context,
        ClaimDocFamily,
        claimId,
        hydrateClaimDoc,
        "claim",
      );
      if (claim !== undefined) claims.push(claim);
    }
    const operations: Operation[] = [];
    for (const operationId of index.operationsByItem[itemId] ?? []) {
      const operation = await readEntitySnapshot(
        this.harness,
        this.context,
        OperationDocFamily,
        operationId,
        hydrateOperationDoc,
        "operation",
      );
      if (operation !== undefined) operations.push(operation);
    }
    return createCoordinationState(doc.item, {
      evidence,
      claims,
      attempts,
      operations,
      observationDigests: doc.observationDigests,
      settlementDigests: doc.settlementDigests,
      retryUsage: doc.retryUsage,
      updatedAt: doc.updatedAt,
    });
  }

  async getEvidence(evidenceId: string): Promise<Evidence | undefined> {
    const index = await this.index();
    if (!index.evidenceIds.includes(evidenceId)) return undefined;
    return await readEntitySnapshot(
      this.harness,
      this.context,
      EvidenceDocFamily,
      evidenceId,
      hydrateEvidenceDoc,
      "evidence",
    );
  }

  async listEvidence(itemId: string): Promise<Evidence[]> {
    const index = await this.index();
    const entries: Evidence[] = [];
    for (const evidenceId of index.evidenceByItem[itemId] ?? []) {
      const entry = await readEntitySnapshot(
        this.harness,
        this.context,
        EvidenceDocFamily,
        evidenceId,
        hydrateEvidenceDoc,
        "evidence",
      );
      if (entry !== undefined) entries.push(entry);
    }
    return entries;
  }

  async getClaim(claimId: string): Promise<Claim | undefined> {
    const index = await this.index();
    if (!index.claimIds.includes(claimId)) return undefined;
    return await readEntitySnapshot(
      this.harness,
      this.context,
      ClaimDocFamily,
      claimId,
      hydrateClaimDoc,
      "claim",
    );
  }

  async listClaims(): Promise<Claim[]> {
    const index = await this.index();
    const claims: Claim[] = [];
    for (const claimId of index.claimIds) {
      const claim = await readEntitySnapshot(
        this.harness,
        this.context,
        ClaimDocFamily,
        claimId,
        hydrateClaimDoc,
        "claim",
      );
      if (claim !== undefined) claims.push(claim);
    }
    return claims;
  }

  /** The active (held/quarantined) claim covering a declared resource key or alias. */
  async getResourceClaim(declaredKey: string): Promise<Claim | undefined> {
    const index = await this.index();
    const canonicalKeys = resolveCanonicalResources(declaredKey, index.resourceAliases);
    for (const canonical of canonicalKeys) {
      const claimId = index.activeClaimsByResource[canonical];
      if (claimId === undefined) continue;
      const claim = await readEntitySnapshot(
        this.harness,
        this.context,
        ClaimDocFamily,
        claimId,
        hydrateClaimDoc,
        "claim",
      );
      if (claim !== undefined && claim.status !== "released") return claim;
    }
    return undefined;
  }

  async getDispatch(dispatchId: string): Promise<StageAttempt | undefined> {
    const index = await this.index();
    if (!index.dispatchIds.includes(dispatchId)) return undefined;
    return await readEntitySnapshot(
      this.harness,
      this.context,
      DispatchDocFamily,
      dispatchId,
      hydrateDispatchDoc,
      "dispatch",
    );
  }

  async listDispatches(itemId?: string): Promise<StageAttempt[]> {
    const index = await this.index();
    const ids = itemId === undefined ? index.dispatchIds : (index.dispatchesByItem[itemId] ?? []);
    const attempts: StageAttempt[] = [];
    for (const dispatchId of ids) {
      const attempt = await readEntitySnapshot(
        this.harness,
        this.context,
        DispatchDocFamily,
        dispatchId,
        hydrateDispatchDoc,
        "dispatch",
      );
      if (attempt !== undefined) attempts.push(attempt);
    }
    return attempts;
  }

  async getRunLink(runId: string): Promise<RunLink | undefined> {
    const index = await this.index();
    if (index.runToDispatch[runId] === undefined) return undefined;
    return await readEntitySnapshot(
      this.harness,
      this.context,
      RunLinkDocFamily,
      runId,
      hydrateRunLinkDoc,
      "run link",
    );
  }

  async getRunLinkByDispatch(dispatchId: string): Promise<RunLink | undefined> {
    const index = await this.index();
    const runId = index.dispatchToRun[dispatchId];
    if (runId === undefined) return undefined;
    return await this.getRunLink(runId);
  }

  async getOperation(operationId: string): Promise<Operation | undefined> {
    const index = await this.index();
    if (!index.operationIds.includes(operationId)) return undefined;
    return await readEntitySnapshot(
      this.harness,
      this.context,
      OperationDocFamily,
      operationId,
      hydrateOperationDoc,
      "operation",
    );
  }

  async getOperationByKey(keyInput: OperationKey): Promise<Operation | undefined> {
    const key = parseOperationKey(keyInput);
    const index = await this.index();
    const operationId = index.operationsByKey[operationKeyDigest(key)];
    if (operationId === undefined) return undefined;
    return await this.getOperation(operationId);
  }

  async getInbox(inboxId: string): Promise<InboxEntry | undefined> {
    const index = await this.index();
    if (!index.inboxIds.includes(inboxId)) return undefined;
    return await readEntitySnapshot(
      this.harness,
      this.context,
      InboxDocFamily,
      inboxId,
      hydrateInboxDoc,
      "inbox",
    );
  }

  async listInbox(itemId?: string): Promise<InboxEntry[]> {
    const index = await this.index();
    const ids = itemId === undefined ? index.inboxIds : (index.inboxByItem[itemId] ?? []);
    const entries: InboxEntry[] = [];
    for (const inboxId of ids) {
      const entry = await readEntitySnapshot(
        this.harness,
        this.context,
        InboxDocFamily,
        inboxId,
        hydrateInboxDoc,
        "inbox",
      );
      if (entry !== undefined) entries.push(entry);
    }
    return entries;
  }

  async findInbox(
    itemId: string,
    revision: string,
    reasonKey: string,
  ): Promise<InboxEntry | undefined> {
    const index = await this.index();
    const digest = inboxDedupeKey(itemId, revision, reasonKey);
    const inboxId = index.inboxByDedupe[digest];
    if (inboxId === undefined) return undefined;
    return await this.getInbox(inboxId);
  }

  async readAudit(options: AuditReadOptions = {}): Promise<AuditReadResult> {
    const index = await this.index();
    return await readAuditEntries(this.harness, this.context, index, options);
  }

  // ---------------------------------------------------------------- item mutations

  async registerItem(itemInput: unknown, now: number): Promise<StoreResult> {
    assertNow(now);
    const parsed = parseWorkItem(itemInput);
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      const result = await registerItemInTx(tx, index, parsed, now);
      if (result.status === "applied") await writeIndexInTx(tx, index);
      return result;
    }, this.context);
  }

  async applyObservation(
    observationInput: unknown,
    now: number,
    options: ApplyOptions = {},
  ): Promise<StoreResult> {
    assertNow(now);
    const observation = parseObservation(observationInput);
    const inbox =
      options.inbox === undefined ? undefined : parseNewInboxInput(options.inbox);
    assertObservationInbox(observation.itemId, inbox);
    const digest = observationDigest(observation);

    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      const result = await applyObservationInTx(
        tx,
        index,
        observation,
        digest,
        inbox,
        now,
        options,
      );
      if (result.status === "applied" || result.status === "noop" || result.status === "stale") {
        await writeIndexInTx(tx, index);
      }
      return result;
    }, this.context);
  }

  /**
   * Apply one shadow fixture batch (new registrations and observations) in a single transaction.
   * Any rejected item or observation throws so the commit rolls back every earlier write; the
   * caller gets a conflict result instead of a partial publish.
   */
  async applyFixtureBatch(input: FixtureBatchInput): Promise<FixtureBatchResult> {
    assertNow(input.now);
    const items = input.items.map((value) => parseWorkItem(value));
    const observations = input.observations.map((value) => parseObservation(value));
    try {
      return await this.harness.commit(async (tx): Promise<FixtureBatchResult> => {
        const index = await readIndexInTx(tx);
        let registered = 0;
        let observationsApplied = 0;
        let mutated = false;

        for (const item of items) {
          if (item.namespace !== input.namespace || item.policyHash !== input.policyHash) {
            throw new FixtureBatchRejection(
              "fixture_invalid",
              `fixture item ${item.id} does not belong to policy namespace/hash`,
            );
          }
          if (index.items.includes(item.id)) {
            const doc = await readItemDocInTx(tx, index, item.id);
            if (doc === undefined) {
              throw new FixtureBatchRejection(
                "fixture_conflict",
                `fixture item ${item.id} is indexed but its document is missing`,
              );
            }
            const prior = doc.item;
            if (prior.namespace !== input.namespace || prior.policyHash !== input.policyHash) {
              throw new FixtureBatchRejection(
                "fixture_conflict",
                `fixture item ${item.id} collides with an item outside policy namespace/hash`,
              );
            }
            if (prior.externalKey !== item.externalKey) {
              throw new FixtureBatchRejection(
                "fixture_conflict",
                `fixture item ${item.id} collides with an item for another externalKey`,
              );
            }
            if (prior.version === 0 && canonicalJson(prior) !== canonicalJson(item)) {
              throw new FixtureBatchRejection(
                "fixture_conflict",
                `fixture item ${item.id} collides with a different stored item`,
              );
            }
            continue;
          }
          const result = await registerItemInTx(tx, index, item, input.now);
          if (result.status === "conflict") {
            throw new FixtureBatchRejection(
              result.code ?? "fixture_conflict",
              `fixture item ${item.id} could not be registered`,
            );
          }
          if (result.status === "applied") {
            registered += 1;
            mutated = true;
          }
        }

        for (const raw of observations) {
          const doc = await readItemDocInTx(tx, index, raw.itemId);
          if (doc === undefined) {
            throw new FixtureBatchRejection(
              "item_unknown",
              `observation ${raw.id} names an unknown item`,
            );
          }
          if (doc.item.namespace !== input.namespace || doc.item.policyHash !== input.policyHash) {
            throw new FixtureBatchRejection(
              "fixture_conflict",
              `observation ${raw.id} targets an item outside policy namespace/hash`,
            );
          }
          const observation: Observation = {
            ...raw,
            ...(raw.expectedVersion === undefined
              ? { expectedVersion: doc.item.version }
              : {}),
          };
          const digest = observationDigest(observation);
          const result = await applyObservationInTx(
            tx,
            index,
            observation,
            digest,
            undefined,
            input.now,
            {},
          );
          if (result.status === "conflict") {
            throw new FixtureBatchRejection(
              result.code ?? "observation_conflict",
              `observation ${raw.id} conflicted`,
            );
          }
          if (result.status === "applied" || result.status === "noop") observationsApplied += 1;
          if (
            result.status === "applied" ||
            result.status === "noop" ||
            result.status === "stale"
          ) {
            mutated = true;
          }
        }

        if (mutated) await writeIndexInTx(tx, index);
        return { status: "applied", registered, observationsApplied };
      }, this.context);
    } catch (error) {
      if (error instanceof FixtureBatchRejection) {
        return {
          status: "conflict",
          code: error.code,
          message: error.message,
          registered: 0,
          observationsApplied: 0,
        };
      }
      throw error;
    }
  }

  async applySettlement(
    settlementInput: unknown,
    now: number,
    options: ApplyOptions = {},
  ): Promise<StoreResult> {
    assertNow(now);
    const settlement = parseStageSettlement(settlementInput);
    const digest = settlementDigest(settlement);
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      const loaded = await loadItemStateInTx(tx, index, settlement.itemId);
      if (loaded === undefined) return { status: "conflict", code: "item_unknown" } as StoreResult;

      const prior = loaded.doc.settlementDigests[settlement.id];
      if (prior !== undefined) {
        return prior === digest
          ? ({ status: "duplicate", item: loaded.doc.item } as StoreResult)
          : ({ status: "conflict", code: "settlement_conflict", item: loaded.doc.item } as StoreResult);
      }
      const reduced = reduceSettlement(loaded.state, settlement, now, options);
      if (reduced.status === "duplicate" || reduced.status === "conflict") {
        return mapReduceResult(reduced, loaded.doc.item);
      }
      await persistStateInTx(tx, index, loaded, reduced.state, now);
      await appendAudit(tx, index, [
        {
          at: now,
          kind: `settlement_${reduced.status}`,
          itemId: reduced.state.item.id,
          revision: reduced.state.item.revision,
          epoch: reduced.state.item.epoch,
          stageId: settlement.stageId,
          attempt: settlement.attempt,
          dispatchId: settlement.dispatchId,
          ...(settlement.runId === undefined ? {} : { runId: settlement.runId }),
          ...(reduced.code === undefined ? {} : { code: reduced.code }),
        },
      ]);
      await writeIndexInTx(tx, index);
      return mapReduceResult(reduced, loaded.doc.item);
    }, this.context);
  }

  async setDependencies(
    itemId: string,
    dependenciesInput: unknown,
    expectedVersion: number,
    now: number,
    options: { readonly expectedEpoch?: number } = {},
  ): Promise<StoreResult> {
    assertNow(now);
    const mutation = parseStrict(
      DependencyMutationSchema,
      "dependency mutation",
      { itemId, expectedVersion, dependencies: dependenciesInput },
    );
    if (mutation.itemId !== itemId) {
      throw new ArgosError("invalid_request", "coordination dependency mutation: item mismatch");
    }
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      const loaded = await loadItemStateInTx(tx, index, itemId);
      if (loaded === undefined) return { status: "conflict", code: "item_unknown" } as StoreResult;
      if (options.expectedEpoch !== undefined && loaded.state.item.epoch !== options.expectedEpoch) {
        return { status: "conflict", code: "epoch_conflict", item: loaded.state.item };
      }

      const itemsById: Record<string, { id: string; dependencies?: readonly Dependency[] }> = {};
      for (const indexedId of index.items) {
        if (indexedId === itemId) continue;
        const doc = await readItemDocInTx(tx, index, indexedId);
        if (doc === undefined) continue;
        itemsById[indexedId] = {
          id: indexedId,
          ...(doc.item.dependencies === undefined ? {} : { dependencies: doc.item.dependencies }),
        };
      }
      itemsById[itemId] = { id: itemId, dependencies: loaded.state.item.dependencies ?? [] };

      const reduced = reduceDependencies(loaded.state, mutation, now, itemsById);
      if (reduced.status !== "applied") return mapReduceResult(reduced, loaded.doc.item);

      const oldDependencies = loaded.state.item.dependencies ?? [];
      const newDependencies = reduced.state.item.dependencies ?? [];
      updateReverseDependencies(index, itemId, oldDependencies, newDependencies);
      const nextDoc: ItemDoc = {
        ...loaded.doc,
        item: reduced.state.item,
        updatedAt: now,
      };
      await writeFamilyInTx(tx, ItemDocFamily, itemId, nextDoc);
      await appendAudit(tx, index, [
        {
          at: now,
          kind: "dependencies_updated",
          itemId,
          revision: reduced.state.item.revision,
          epoch: reduced.state.item.epoch,
        },
      ]);
      await writeIndexInTx(tx, index);
      return mapReduceResult(reduced, loaded.doc.item);
    }, this.context);
  }

  // ---------------------------------------------------------------- inbox mutations

  async recordInbox(input: unknown, now: number): Promise<StoreResult> {
    assertNow(now);
    const parsed = parseNewInboxInput(input);
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      const written = await upsertInboxInTx(tx, index, parsed, now);
      if (written.changed) {
        await appendAudit(tx, index, [
          {
            at: now,
            kind: written.status === "applied" ? "inbox_opened" : "inbox_seen",
            itemId: written.entry.itemId,
            revision: written.entry.revision,
            ...(written.entry.epoch === undefined ? {} : { epoch: written.entry.epoch }),
            ...(written.entry.stageId === undefined ? {} : { stageId: written.entry.stageId }),
            inboxId: written.entry.id,
          },
        ]);
        await writeIndexInTx(tx, index);
      }
      return { status: written.status, inbox: written.entry };
    }, this.context);
  }

  async resolveInbox(inboxId: string, now: number): Promise<StoreResult> {
    assertNow(now);
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      if (!index.inboxIds.includes(inboxId)) {
        return { status: "conflict", code: "inbox_unknown" } as StoreResult;
      }
      const existing = await readFamilyInTx(tx, InboxDocFamily, inboxId, hydrateInboxDoc);
      if (existing.status === "resolved") {
        return { status: "duplicate", inbox: existing } as StoreResult;
      }
      const entry: InboxEntry = { ...existing, status: "resolved", resolvedAt: now };
      await writeFamilyInTx(tx, InboxDocFamily, inboxId, entry);
      await appendAudit(tx, index, [
        {
          at: now,
          kind: "inbox_resolved",
          itemId: entry.itemId,
          revision: entry.revision,
          ...(entry.epoch === undefined ? {} : { epoch: entry.epoch }),
          ...(entry.stageId === undefined ? {} : { stageId: entry.stageId }),
          inboxId: entry.id,
        },
      ]);
      await writeIndexInTx(tx, index);
      return { status: "applied", inbox: entry };
    }, this.context);
  }

  // ---------------------------------------------------------------- resource claims

  async setResourceAliases(input: unknown, now: number): Promise<StoreResult> {
    assertNow(now);
    const aliases = parseResourceAliases(input);
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      index.resourceAliases = aliases;
      await appendAudit(tx, index, [{ at: now, kind: "resource_aliases_updated" }]);
      await writeIndexInTx(tx, index);
      return { status: "applied" } as StoreResult;
    }, this.context);
  }

  async acquireClaims(inputInput: unknown, now: number): Promise<StoreResult> {
    assertNow(now);
    const input = parseStrict(AcquireClaimsInputSchema, "claim request", inputInput);
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      if (!index.items.includes(input.itemId)) {
        return { status: "conflict", code: "item_unknown" } as StoreResult;
      }
      const canonicalKeys = canonicalizeResources(input.resources, index.resourceAliases);
      if (canonicalKeys.length === 0) {
        return { status: "conflict", code: "invalid_resources" } as StoreResult;
      }

      const existingOwned: string[] = [];
      const toCreate: string[] = [];
      for (const canonical of canonicalKeys) {
        const activeId = index.activeClaimsByResource[canonical];
        if (activeId !== undefined) {
          const active = await readFamilyInTx(tx, ClaimDocFamily, activeId, hydrateClaimDoc);
          if (active.status !== "released") {
            if (active.ownerDispatchId === input.dispatchId && active.status === "held") {
              existingOwned.push(activeId);
              continue;
            }
            return {
              status: "conflict",
              code: "resource_busy",
              resource: canonical,
              ownerDispatchId: active.ownerDispatchId,
              claimId: active.id,
            } as StoreResult;
          }
        }
        const claimId = coordinationClaimId(input.dispatchId, canonical);
        if (index.claimIds.includes(claimId)) {
          const existing = await readFamilyInTx(tx, ClaimDocFamily, claimId, hydrateClaimDoc);
          if (existing.ownerDispatchId === input.dispatchId && existing.status === "held") {
            if (index.activeClaimsByResource[canonical] === undefined) {
              index.activeClaimsByResource[canonical] = claimId;
            }
            existingOwned.push(claimId);
            continue;
          }
          return {
            status: "conflict",
            code: existing.status === "quarantined" ? "resource_busy" : "claim_conflict",
            resource: canonical,
            ownerDispatchId: existing.ownerDispatchId,
            claimId: existing.id,
          } as StoreResult;
        }
        toCreate.push(canonical);
      }

      if (existingOwned.length > 0 && (toCreate.length > 0 || existingOwned.length !== canonicalKeys.length)) {
        return {
          status: "conflict",
          code: "claim_conflict",
          item: (await readItemDocInTx(tx, index, input.itemId))?.item,
        } as StoreResult;
      }
      if (toCreate.length === 0) {
        const first = existingOwned[0];
        const claim = first === undefined ? undefined : await readFamilyInTx(tx, ClaimDocFamily, first, hydrateClaimDoc);
        return {
          status: "duplicate",
          claimIds: existingOwned,
          ...(claim === undefined ? {} : { claim }),
        } as StoreResult;
      }

      const claimIds: string[] = [];
      const auditEntries = [];
      for (const canonical of toCreate) {
        const claimId = coordinationClaimId(input.dispatchId, canonical);
        const original = input.resources.find((declared) =>
          resolveCanonicalResources(declared, index.resourceAliases).includes(canonical),
        );
        const claim: Claim = {
          id: claimId,
          resourceKey: canonical,
          ...(original === undefined || original === canonical ? {} : { aliasesUsed: [original] }),
          ownerDispatchId: input.dispatchId,
          status: "held",
          itemId: input.itemId,
          stageId: input.stageId,
          epoch: input.epoch,
          acquiredAt: now,
        };
        await writeFamilyInTx(tx, ClaimDocFamily, claimId, claim);
        addUnique(index.claimIds, claimId);
        addToRecordList(index.claimsByItem, input.itemId, claimId);
        addToRecordList(index.claimIdsByResource, canonical, claimId);
        index.activeClaimsByResource[canonical] = claimId;
        claimIds.push(claimId);
        auditEntries.push({
          at: now,
          kind: "claim_acquired",
          itemId: input.itemId,
          epoch: input.epoch,
          stageId: input.stageId,
          dispatchId: input.dispatchId,
          claimId,
          resourceKey: canonical,
        });
      }
      await appendAudit(tx, index, auditEntries);
      await writeIndexInTx(tx, index);
      return { status: "applied", claimIds } as StoreResult;
    }, this.context);
  }

  async quarantineClaim(claimId: string, reasonInput: string, now: number): Promise<StoreResult> {
    assertNow(now);
    const reason = parseStrict(CodeSchema, "claim quarantine reason", reasonInput);
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      if (!index.claimIds.includes(claimId)) {
        return { status: "conflict", code: "claim_unknown" } as StoreResult;
      }
      const existing = await readFamilyInTx(tx, ClaimDocFamily, claimId, hydrateClaimDoc);
      if (existing.status === "quarantined") {
        return { status: "duplicate", claim: existing } as StoreResult;
      }
      if (existing.status === "released") {
        return { status: "conflict", code: "claim_released", claim: existing } as StoreResult;
      }
      const claim: Claim = {
        ...existing,
        status: "quarantined",
        quarantinedAt: now,
        reason,
      };
      await writeFamilyInTx(tx, ClaimDocFamily, claimId, claim);
      await appendAudit(tx, index, [
        {
          at: now,
          kind: "claim_quarantined",
          itemId: claim.itemId,
          epoch: claim.epoch,
          stageId: claim.stageId,
          dispatchId: claim.ownerDispatchId,
          claimId,
          resourceKey: claim.resourceKey,
          code: reason,
        },
      ]);
      await writeIndexInTx(tx, index);
      return { status: "applied", claim } as StoreResult;
    }, this.context);
  }

  async releaseClaim(
    claimId: string,
    now: number,
    options: { readonly reason?: string; readonly confirmedStopped?: boolean } = {},
  ): Promise<StoreResult> {
    assertNow(now);
    const reason = options.reason === undefined ? undefined : parseStrict(CodeSchema, "claim release reason", options.reason);
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      if (!index.claimIds.includes(claimId)) {
        return { status: "conflict", code: "claim_unknown" } as StoreResult;
      }
      const existing = await readFamilyInTx(tx, ClaimDocFamily, claimId, hydrateClaimDoc);
      if (existing.status === "released") {
        return { status: "duplicate", claim: existing } as StoreResult;
      }
      if (existing.status === "quarantined" && options.confirmedStopped !== true) {
        return { status: "conflict", code: "writer_unknown", claim: existing } as StoreResult;
      }
      const claim: Claim = {
        ...existing,
        status: "released",
        releasedAt: now,
        ...(reason === undefined ? {} : { reason }),
      };
      await writeFamilyInTx(tx, ClaimDocFamily, claimId, claim);
      if (index.activeClaimsByResource[claim.resourceKey] === claimId) {
        delete index.activeClaimsByResource[claim.resourceKey];
      }
      await appendAudit(tx, index, [
        {
          at: now,
          kind: "claim_released",
          itemId: claim.itemId,
          epoch: claim.epoch,
          stageId: claim.stageId,
          dispatchId: claim.ownerDispatchId,
          claimId,
          resourceKey: claim.resourceKey,
          ...(reason === undefined ? {} : { code: reason }),
        },
      ]);
      await writeIndexInTx(tx, index);
      return { status: "applied", claim } as StoreResult;
    }, this.context);
  }

  // ---------------------------------------------------------------- operations

  async recordOperation(operationInput: unknown, now: number): Promise<StoreResult> {
    assertNow(now);
    const operation = parseOperationInput(operationInput);
    const keyDigest = operationKeyDigest(operation.operationKey);
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      const existingId = index.operationsByKey[keyDigest];
      if (existingId !== undefined) {
        const existing = await readFamilyInTx(tx, OperationDocFamily, existingId, hydrateOperationDoc);
        if (canonicalJson(existing.operationKey) !== canonicalJson(operation.operationKey)) {
          throw new ArgosError(
            "invalid_request",
            `coordination operation ${JSON.stringify(existingId)} has a mismatched operation key`,
          );
        }
        return { status: "duplicate", operation: existing, operationId: existing.id } as StoreResult;
      }
      if (index.operationIds.includes(operation.id)) {
        return { status: "conflict", code: "operation_conflict" } as StoreResult;
      }
      await writeFamilyInTx(tx, OperationDocFamily, operation.id, operation);
      addUnique(index.operationIds, operation.id);
      index.operationsByKey[keyDigest] = operation.id;
      addToRecordList(index.operationsByItem, operation.operationKey.itemId, operation.id);
      await appendAudit(tx, index, [
        {
          at: now,
          kind: "operation_recorded",
          itemId: operation.operationKey.itemId,
          revision: operation.operationKey.revision,
          ...(operation.epoch === undefined ? {} : { epoch: operation.epoch }),
          ...(operation.stageId === undefined ? {} : { stageId: operation.stageId }),
          operationId: operation.id,
          resourceKey: operation.operationKey.target,
          code: operation.status,
        },
      ]);
      await writeIndexInTx(tx, index);
      return { status: "applied", operation, operationId: operation.id } as StoreResult;
    }, this.context);
  }

  async setOperationStatus(
    operationId: string,
    updateInput: unknown,
    now: number,
  ): Promise<StoreResult> {
    assertNow(now);
    const update = parseStrict(OperationUpdateSchema, "operation update", updateInput);
    return await this.harness.commit(async (tx) => {
      const index = await readIndexInTx(tx);
      if (!index.operationIds.includes(operationId)) {
        return { status: "conflict", code: "operation_unknown" } as StoreResult;
      }
      const existing = await readFamilyInTx(tx, OperationDocFamily, operationId, hydrateOperationDoc);
      const merged: Operation = {
        ...existing,
        status: update.status as OperationStatus,
        ...(update.epoch === undefined ? {} : { epoch: update.epoch }),
        ...(update.stageId === undefined ? {} : { stageId: update.stageId }),
        ...(update.evidenceId === undefined ? {} : { evidenceId: update.evidenceId }),
        ...(update.observationId === undefined ? {} : { observationId: update.observationId }),
        ...(update.errorCode === undefined ? {} : { errorCode: update.errorCode }),
        ...(update.note === undefined ? {} : { note: update.note }),
        at: now,
      };
      const parsed = parseStrict(OperationSchema, "operation", merged);
      if (canonicalJson(parsed) === canonicalJson(existing)) {
        return { status: "duplicate", operation: existing, operationId } as StoreResult;
      }
      await writeFamilyInTx(tx, OperationDocFamily, operationId, parsed);
      await appendAudit(tx, index, [
        {
          at: now,
          kind: "operation_updated",
          itemId: parsed.operationKey.itemId,
          revision: parsed.operationKey.revision,
          ...(parsed.epoch === undefined ? {} : { epoch: parsed.epoch }),
          ...(parsed.stageId === undefined ? {} : { stageId: parsed.stageId }),
          operationId: parsed.id,
          resourceKey: parsed.operationKey.target,
          code: parsed.status,
        },
      ]);
      await writeIndexInTx(tx, index);
      return { status: "applied", operation: parsed, operationId } as StoreResult;
    }, this.context);
  }
}

export type { StoreResult as CoordinationStoreResult };
