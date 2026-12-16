/**
 * Coordination document families and strict hydration (spec 03 Phase 2, FR1–FR4).
 *
 * Every value stored here is a complete JSON document with `checkpointWhen: () => true` (the
 * schedule-document convention): sessions are families keyed by the durable id, and the singleton
 * index is the only roster. Reads hydrate through the strict zod schema, so a hand-edited or
 * corrupt row fails closed with `invalid_request` instead of being silently repaired.
 *
 * The families are:
 * - `argos.coordination.item` keyed by item id: WorkItem + observation/settlement digests + retry usage
 * - `argos.coordination.evidence` keyed by evidence id
 * - `argos.coordination.dispatch` keyed by dispatch id: the StageAttempt / dispatch intent
 * - `argos.coordination.run` keyed by run id: the durable dispatch <-> run link
 * - `argos.coordination.claim` keyed by claim id: global canonical resource claims
 * - `argos.coordination.operation` keyed by operation id: planned/confirmed/unknown write operations
 * - `argos.coordination.inbox` keyed by dedupe key: durable human inbox
 * - `argos.coordination.audit` keyed by page number: paged, bounded audit
 * - `argos.coordination.index` singleton: item/dispatch/run/resource/reverse-dependency/inbox/operation indexes
 */

import { createHash } from "node:crypto";

import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineDoc,
  defineDocFamily,
  type JsonObject,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import { ArgosError } from "../../errors.js";
import { canonicalJson } from "../../playbook/hash.js";
import {
  BlockerScopeSchema,
  ClaimSchema,
  CodeSchema,
  EvidenceSchema,
  IdSchema,
  OperationKeySchema,
  OperationSchema,
  ReferenceSchema,
  ResourceAliasesSchema,
  ResourceKeySchema,
  RevisionSchema,
  SafeTextSchema,
  Sha256Schema,
  StageAttemptSchema,
  StageIdSchema,
  WorkItemSchema,
  type Claim,
  type Evidence,
  type Operation,
  type OperationKey,
  type StageAttempt,
  type WorkItem,
} from "../../coordination/model.js";

// ------------------------------------------------------------------ kinds

export const ARGOS_COORDINATION_ITEM_KIND = "argos.coordination.item";
export const ARGOS_COORDINATION_EVIDENCE_KIND = "argos.coordination.evidence";
export const ARGOS_COORDINATION_DISPATCH_KIND = "argos.coordination.dispatch";
export const ARGOS_COORDINATION_RUN_KIND = "argos.coordination.run";
export const ARGOS_COORDINATION_CLAIM_KIND = "argos.coordination.claim";
export const ARGOS_COORDINATION_OPERATION_KIND = "argos.coordination.operation";
export const ARGOS_COORDINATION_INBOX_KIND = "argos.coordination.inbox";
export const ARGOS_COORDINATION_AUDIT_KIND = "argos.coordination.audit";
export const ARGOS_COORDINATION_INDEX_KIND = "argos.coordination.index";

// ------------------------------------------------------------------ bounds

/** One audit page keeps this many entries; the index keeps at most {@link AUDIT_PAGE_LIMIT} pages. */
export const AUDIT_PAGE_SIZE = 16;
export const AUDIT_PAGE_LIMIT = 4;
/** A single audit read never returns more than this many entries. */
export const AUDIT_READ_LIMIT = AUDIT_PAGE_SIZE * AUDIT_PAGE_LIMIT;

// ------------------------------------------------------------------ item document

export const ItemDocSchema = z.strictObject({
  item: WorkItemSchema,
  observationDigests: z.record(IdSchema, Sha256Schema),
  settlementDigests: z.record(IdSchema, Sha256Schema),
  retryUsage: z.record(z.string().min(1), z.number().int().min(0)),
  updatedAt: z.number().int().min(0),
});

export type ItemDoc = z.infer<typeof ItemDocSchema>;

// ------------------------------------------------------------------ run link, inbox, audit, index

export const RunLinkSchema = z.strictObject({
  runId: IdSchema,
  dispatchId: IdSchema,
  itemId: IdSchema,
  epoch: z.number().int().min(1),
  revision: RevisionSchema,
  stageId: StageIdSchema,
  attempt: z.number().int().min(1),
  irHash: Sha256Schema.optional(),
  taskId: IdSchema.optional(),
  policyHash: Sha256Schema.optional(),
  createdAt: z.number().int().min(0),
  /** Set when the run document is removed/purged; the link and outcome stay durable. */
  purgedAt: z.number().int().min(0).optional(),
});

export type RunLink = z.infer<typeof RunLinkSchema>;

export const InboxEntrySchema = z.strictObject({
  id: IdSchema,
  dedupeKey: Sha256Schema,
  itemId: IdSchema,
  revision: RevisionSchema,
  epoch: z.number().int().min(1).optional(),
  stageId: StageIdSchema.optional(),
  reasonKey: z.string().min(1).max(160).refine((value) => !/[\u0000-\u001f\u007f]/.test(value)),
  code: CodeSchema.optional(),
  scope: BlockerScopeSchema.optional(),
  note: SafeTextSchema.optional(),
  provenance: ReferenceSchema.optional(),
  openedAt: z.number().int().min(0),
  lastSeenAt: z.number().int().min(0),
  status: z.enum(["open", "resolved"]),
  resolvedAt: z.number().int().min(0).optional(),
});

export type InboxEntry = z.infer<typeof InboxEntrySchema>;

export const NewInboxInputSchema = z.strictObject({
  itemId: IdSchema,
  revision: RevisionSchema,
  epoch: z.number().int().min(1).optional(),
  stageId: StageIdSchema.optional(),
  reasonKey: z.string().min(1).max(160).refine((value) => !/[\u0000-\u001f\u007f]/.test(value)),
  code: CodeSchema.optional(),
  scope: BlockerScopeSchema.optional(),
  note: SafeTextSchema.optional(),
  provenance: ReferenceSchema.optional(),
});

export type NewInboxInput = z.infer<typeof NewInboxInputSchema>;

export const AuditEntrySchema = z.strictObject({
  seq: z.number().int().min(1),
  at: z.number().int().min(0),
  kind: CodeSchema,
  itemId: IdSchema.optional(),
  revision: RevisionSchema.optional(),
  epoch: z.number().int().min(1).optional(),
  stageId: StageIdSchema.optional(),
  attempt: z.number().int().min(1).optional(),
  dispatchId: IdSchema.optional(),
  runId: IdSchema.optional(),
  claimId: IdSchema.optional(),
  resourceKey: ResourceKeySchema.optional(),
  operationId: IdSchema.optional(),
  evidenceId: IdSchema.optional(),
  observationId: IdSchema.optional(),
  inboxId: IdSchema.optional(),
  code: CodeSchema.optional(),
  detail: SafeTextSchema.optional(),
  provenance: ReferenceSchema.optional(),
});

export type AuditEntry = z.infer<typeof AuditEntrySchema>;
export type AuditInput = Omit<AuditEntry, "seq">;

export const AuditPageSchema = z.strictObject({
  page: z.number().int().min(1),
  entries: z.array(AuditEntrySchema).max(AUDIT_PAGE_SIZE),
});

export type AuditPage = z.infer<typeof AuditPageSchema>;

export const AuditIndexSchema = z.strictObject({
  nextSeq: z.number().int().min(1),
  nextPage: z.number().int().min(1),
  pages: z.array(z.number().int().min(1)),
  droppedPages: z.number().int().min(0),
});

export type AuditIndex = z.infer<typeof AuditIndexSchema>;

export const CoordinationIndexSchema = z.strictObject({
  items: z.array(IdSchema),
  evidenceByItem: z.record(IdSchema, z.array(IdSchema)),
  evidenceIds: z.array(IdSchema),
  dispatchesByItem: z.record(IdSchema, z.array(IdSchema)),
  dispatchIds: z.array(IdSchema),
  dispatchToRun: z.record(IdSchema, IdSchema),
  runToDispatch: z.record(IdSchema, IdSchema),
  claimsByItem: z.record(IdSchema, z.array(IdSchema)),
  claimIds: z.array(IdSchema),
  claimIdsByResource: z.record(ResourceKeySchema, z.array(IdSchema)),
  activeClaimsByResource: z.record(ResourceKeySchema, IdSchema),
  operationsByItem: z.record(IdSchema, z.array(IdSchema)),
  operationIds: z.array(IdSchema),
  operationsByKey: z.record(Sha256Schema, IdSchema),
  inboxByItem: z.record(IdSchema, z.array(IdSchema)),
  inboxIds: z.array(IdSchema),
  inboxByDedupe: z.record(Sha256Schema, IdSchema),
  reverseDependencies: z.record(IdSchema, z.array(IdSchema)),
  resourceAliases: ResourceAliasesSchema,
  audit: AuditIndexSchema,
});

export type CoordinationIndex = z.infer<typeof CoordinationIndexSchema>;

export function emptyIndex(): CoordinationIndex {
  return {
    items: [],
    evidenceByItem: {},
    evidenceIds: [],
    dispatchesByItem: {},
    dispatchIds: [],
    dispatchToRun: {},
    runToDispatch: {},
    claimsByItem: {},
    claimIds: [],
    claimIdsByResource: {},
    activeClaimsByResource: {},
    operationsByItem: {},
    operationIds: [],
    operationsByKey: {},
    inboxByItem: {},
    inboxIds: [],
    inboxByDedupe: {},
    reverseDependencies: {},
    resourceAliases: {},
    audit: { nextSeq: 1, nextPage: 1, pages: [], droppedPages: 0 },
  };
}

// ------------------------------------------------------------------ family tokens

function initialFromSeed(seed: JsonValue): JsonObject {
  if (seed === null || typeof seed !== "object" || Array.isArray(seed)) return {};
  return copyJsonValue(seed) as JsonObject;
}

export const ItemDocFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: ARGOS_COORDINATION_ITEM_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: initialFromSeed,
  checkpointWhen: () => true,
});

export const EvidenceDocFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: ARGOS_COORDINATION_EVIDENCE_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: initialFromSeed,
  checkpointWhen: () => true,
});

export const DispatchDocFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: ARGOS_COORDINATION_DISPATCH_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: initialFromSeed,
  checkpointWhen: () => true,
});

export const RunLinkDocFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: ARGOS_COORDINATION_RUN_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: initialFromSeed,
  checkpointWhen: () => true,
});

export const ClaimDocFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: ARGOS_COORDINATION_CLAIM_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: initialFromSeed,
  checkpointWhen: () => true,
});

export const OperationDocFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: ARGOS_COORDINATION_OPERATION_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: initialFromSeed,
  checkpointWhen: () => true,
});

export const InboxDocFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: ARGOS_COORDINATION_INBOX_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: initialFromSeed,
  checkpointWhen: () => true,
});

export const AuditPageDocFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: ARGOS_COORDINATION_AUDIT_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: initialFromSeed,
  checkpointWhen: () => true,
});

export const CoordinationIndexDoc = defineDoc<JsonObject>({
  kind: ARGOS_COORDINATION_INDEX_KIND,
  version: 1,
  scope: "session",
  initial: () => copyJsonValue(emptyIndex()) as JsonObject,
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ hydration (fail closed)

function issuesText(error: z.ZodError): string {
  return error.issues
    .slice(0, 20)
    .map((issue) => `${issue.path.length === 0 ? "<root>" : issue.path.join(".")}: ${issue.message}`)
    .join("; ");
}

function hydrate<T>(schema: z.ZodType<T>, what: string, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ArgosError(
      "invalid_request",
      `stored coordination ${what} does not match its schema (${issuesText(parsed.error)})`,
    );
  }
  return parsed.data;
}

export function hydrateItemDoc(value: unknown): ItemDoc {
  return hydrate(ItemDocSchema, "item document", value);
}

export function hydrateEvidenceDoc(value: unknown): Evidence {
  return hydrate(EvidenceSchema, "evidence document", value);
}

export function hydrateDispatchDoc(value: unknown): StageAttempt {
  return hydrate(StageAttemptSchema, "dispatch document", value);
}

export function hydrateRunLinkDoc(value: unknown): RunLink {
  return hydrate(RunLinkSchema, "run link document", value);
}

export function hydrateClaimDoc(value: unknown): Claim {
  return hydrate(ClaimSchema, "claim document", value);
}

export function hydrateOperationDoc(value: unknown): Operation {
  return hydrate(OperationSchema, "operation document", value);
}

export function hydrateInboxDoc(value: unknown): InboxEntry {
  return hydrate(InboxEntrySchema, "inbox document", value);
}

export function hydrateAuditPageDoc(value: unknown): AuditPage {
  return hydrate(AuditPageSchema, "audit page document", value);
}

export function hydrateCoordinationIndex(value: unknown): CoordinationIndex {
  return hydrate(CoordinationIndexSchema, "index document", value);
}

export function parseNewInboxInput(value: unknown): NewInboxInput {
  return hydrate(NewInboxInputSchema, "inbox input", value);
}

export function parseOperationInput(value: unknown): Operation {
  return hydrate(OperationSchema, "operation", value);
}

export function parseOperationKey(value: unknown): OperationKey {
  return hydrate(OperationKeySchema, "operation key", value);
}

// ------------------------------------------------------------------ JSON helpers

/** Copy a typed value to strict JSON, dropping `undefined` object properties. */
export function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => (entry === undefined ? null : toJsonValue(entry)));
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      out[key] = toJsonValue(entry);
    }
    return out;
  }
  return null;
}

export function copyJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(toJsonValue(value))) as T;
}

/**
 * Replace a Chord draft's top-level keys with the supplied JSON value. Optional keys that the new
 * value drops are deleted, so a strict stored schema never keeps a stale field.
 */
export function writeDraft(draft: object, value: unknown): void {
  const target = draft as Record<string, unknown>;
  const source = toJsonValue(value) as Record<string, JsonValue>;
  for (const key of Object.keys(target)) {
    if (!(key in source)) delete target[key];
  }
  for (const [key, entry] of Object.entries(source)) {
    target[key] = entry;
  }
}

/** Plain JSON view of a Chord draft (drops the tracking proxy). */
export function plainDraft(draft: object): unknown {
  return JSON.parse(JSON.stringify(draft)) as unknown;
}

/** Detach a snapshot value for zod hydration. */
export function plainSnapshot(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

// ------------------------------------------------------------------ keys and deterministic ids

export function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function operationKeyDigest(key: OperationKey): string {
  return sha256Text(canonicalJson(key));
}

export function inboxDedupeKey(itemId: string, revision: string, reasonKey: string): string {
  return sha256Text(canonicalJson([itemId, revision, reasonKey]));
}

export function inboxIdForDedupe(digest: string): string {
  return `inbox-${digest.slice(0, 32)}`;
}

/** Stable dispatch id for `(item, epoch, stage, attempt)`, so a retry looks up the same intent. */
export function coordinationDispatchId(
  itemId: string,
  epoch: number,
  stageId: string,
  attempt: number,
): string {
  return `dispatch-${sha256Text(canonicalJson([itemId, epoch, stageId, attempt])).slice(0, 32)}`;
}

export function coordinationClaimId(dispatchId: string, resourceKey: string): string {
  return `claim-${sha256Text(canonicalJson([dispatchId, resourceKey])).slice(0, 32)}`;
}

export function auditPageKey(page: number): string {
  return `page:${String(page).padStart(10, "0")}`;
}

export function claimOwnerId(dispatchId: string, resourceKey: string): string {
  return coordinationClaimId(dispatchId, resourceKey);
}

export function parseResourceAliases(value: unknown): Record<string, string[]> {
  return hydrate(ResourceAliasesSchema, "resource aliases", value);
}

// ------------------------------------------------------------------ canonical resources

/**
 * Resolve one declared resource to every canonical whole-home key it names. A key that is itself
 * canonical stays just that key; an alias maps to its sorted canonical keys (same rule as
 * `evaluate`). Locking every canonical match fails closed when an alias is ambiguous.
 */
export function resolveCanonicalResources(
  resourceKey: string,
  aliases: Readonly<Record<string, readonly string[]>>,
): string[] {
  if (Object.prototype.hasOwnProperty.call(aliases, resourceKey)) return [resourceKey];
  const matches: string[] = [];
  for (const canonical of Object.keys(aliases).sort()) {
    if (aliases[canonical]?.includes(resourceKey) === true) matches.push(canonical);
  }
  return matches.length === 0 ? [resourceKey] : matches;
}

export function canonicalizeResources(
  declared: readonly string[],
  aliases: Readonly<Record<string, readonly string[]>>,
): string[] {
  const resolved = new Set<string>();
  for (const key of declared) {
    for (const canonical of resolveCanonicalResources(key, aliases)) resolved.add(canonical);
  }
  return [...resolved].sort();
}
