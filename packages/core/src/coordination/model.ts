/**
 * Pure coordination data model (spec 03 FR1–FR3).
 *
 * Every record here is plain JSON with a strict zod schema: an unknown key is a refusal, never a
 * silently dropped field. Nothing in this module reads a file, a clock, the network, SQLite, or an
 * executor; `policy.ts` validates policy graphs, `evidence.ts` reduces observations and
 * settlements, and `evaluate.ts` is the side-effect-free eligibility check.
 */

import { z } from "zod";

// ------------------------------------------------------------------ limits

export const MAX_ID_LENGTH = 128;
export const MAX_REASON_KEY_LENGTH = 160;
export const MAX_EXTERNAL_KEY_LENGTH = 256;
export const MAX_RESOURCE_KEY_LENGTH = 160;
export const MAX_STAGE_ID_LENGTH = 64;
export const MAX_FACT_LENGTH = 64;
export const MAX_BLOCKERS = 64;
export const MAX_DEPENDENCIES = 64;
export const MAX_BLOCKER_REPOS = 32;
export const MAX_RESOURCE_ALIASES = 64;
export const MAX_EVIDENCE_DERIVATIONS = 32;
export const MAX_EVIDENCE_IDS = 64;
export const MAX_ATTEMPTS = 10_000;

export const DEFAULT_PILOT_CAPACITY = 1;
export const DEFAULT_REPO_CAPACITY = 1;

// ------------------------------------------------------------------ patterns

export const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const POLICY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const REPO_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const STAGE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const PLAYBOOK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const FACT_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export const PRODUCER_PATTERN =
  /^(?:stage:[a-z0-9][a-z0-9-]{0,63}|external-adapter:[a-z0-9][a-z0-9._:-]{0,127})$/;
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
export const REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const RESOURCE_KEY_PATTERN = /^[a-z0-9][a-z0-9:._/-]{0,159}$/;
export const CODE_PATTERN = /^[a-z][a-z0-9_.:-]{0,63}$/;

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const TEMPLATE_PATTERN = /\{\{|\}\}|\$\{|<%|%>/;

export function isTemplateFree(value: string): boolean {
  return !TEMPLATE_PATTERN.test(value);
}

function noControl(value: string): boolean {
  return !CONTROL_PATTERN.test(value);
}

// ------------------------------------------------------------------ primitive schemas

export const Sha256Schema = z.string().regex(HEX_SHA256_PATTERN);
export const PolicyIdSchema = z.string().regex(POLICY_ID_PATTERN);
export const NamespaceSchema = z.string().regex(NAMESPACE_PATTERN);
export const RepoSchema = z.string().regex(REPO_PATTERN);
export const StageIdSchema = z.string().regex(STAGE_ID_PATTERN);
export const PlaybookIdSchema = z.string().regex(PLAYBOOK_ID_PATTERN);
export const FactNameSchema = z.string().regex(FACT_PATTERN);
export const ProducerSchema = z.string().regex(PRODUCER_PATTERN);
export const IdSchema = z
  .string()
  .min(1)
  .max(MAX_ID_LENGTH)
  .regex(ID_PATTERN)
  .refine((value) => noControl(value) && isTemplateFree(value));
export const RevisionSchema = z
  .string()
  .min(1)
  .max(MAX_ID_LENGTH)
  .regex(REVISION_PATTERN)
  .refine((value) => noControl(value) && isTemplateFree(value));
export const ResourceKeySchema = z
  .string()
  .min(1)
  .max(MAX_RESOURCE_KEY_LENGTH)
  .regex(RESOURCE_KEY_PATTERN)
  .refine((value) => noControl(value) && isTemplateFree(value));
export const CodeSchema = z.string().regex(CODE_PATTERN);

export const SafeTextSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => noControl(value));

export const ReasonKeySchema = z
  .string()
  .min(1)
  .max(MAX_REASON_KEY_LENGTH)
  .refine((value) => noControl(value));

export const ExternalKeySchema = z
  .string()
  .min(1)
  .max(MAX_EXTERNAL_KEY_LENGTH)
  .refine((value) => noControl(value) && isTemplateFree(value));

/**
 * An operator-fixed working directory. It must be absolute, NUL/control-free, free of template
 * markers, shell interpolation (`$`, `%`), angle placeholders and `..` segments: PR data never
 * chooses a path.
 */
export const CwdSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => noControl(value))
  .refine((value) => isTemplateFree(value))
  .refine((value) => !/[~$%<>]/.test(value))
  .refine((value) => value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value))
  .refine((value) => !value.split(/[\\/]/).includes(".."));

export const ResourceAliasSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => noControl(value) && !/\{\{|\}\}|\$\{/.test(value));

export const ResourceAliasesSchema = z.record(
  ResourceKeySchema,
  z.array(ResourceAliasSchema).max(MAX_RESOURCE_ALIASES),
);

// ------------------------------------------------------------------ reference

/**
 * A reference is a small, typed pointer to the source of an observation. It may name an id, a
 * target resource, a verified revision or a build; it never carries credentials, prompts, diffs,
 * transcripts or raw API responses. The strict object plus the secret scan below keep that closed.
 */
export const ReferenceSchema = z
  .strictObject({
    type: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z][a-z0-9-]{0,63}$/),
    dispatchId: IdSchema.optional(),
    target: ResourceKeySchema.optional(),
    verifiedRevision: RevisionSchema.optional(),
    build: IdSchema.optional(),
    observationId: IdSchema.optional(),
  })
  .superRefine((value, context) => {
    for (const [key, child] of Object.entries(value)) {
      if (typeof child !== "string") continue;
      if (/(?:bearer\s|secret|password|token=|api[-_]?key|-----begin)/i.test(child)) {
        context.addIssue({
          code: "custom",
          path: [key],
          message: "reference must not contain secret material",
        });
      }
    }
  });

export type Reference = z.infer<typeof ReferenceSchema>;

// ------------------------------------------------------------------ item records

export const BlockerScopeSchema = z.enum(["item", "repo", "cross_repo", "unknown"]);
export type BlockerScope = z.infer<typeof BlockerScopeSchema>;

export const BlockerSchema = z.strictObject({
  code: CodeSchema,
  scope: BlockerScopeSchema,
  itemId: IdSchema.optional(),
  repo: RepoSchema.optional(),
  repos: z.array(RepoSchema).max(MAX_BLOCKER_REPOS).optional(),
  reasonKey: ReasonKeySchema.optional(),
  fact: FactNameSchema.optional(),
  producer: ProducerSchema.optional(),
  note: SafeTextSchema.optional(),
});

export type Blocker = z.infer<typeof BlockerSchema>;

export const DependencySchema = z.strictObject({
  itemId: IdSchema,
  fact: FactNameSchema,
  producer: ProducerSchema,
  onRevision: z.union([z.literal("current"), RevisionSchema]).optional(),
  onEpoch: z.union([z.literal("current"), z.number().int().min(1)]).optional(),
});

export type Dependency = z.infer<typeof DependencySchema>;

export const WORK_ITEM_STATES = [
  "new",
  "blocked",
  "ready",
  "running",
  "done",
  "failed",
  "cancelled",
] as const;
export const WorkItemStateSchema = z.enum(WORK_ITEM_STATES);
export type WorkItemState = z.infer<typeof WorkItemStateSchema>;

export const WorkItemSchema = z.strictObject({
  id: IdSchema,
  namespace: NamespaceSchema,
  externalKey: ExternalKeySchema,
  revision: RevisionSchema,
  head: RevisionSchema.optional(),
  epoch: z.number().int().min(1),
  version: z.number().int().min(0),
  policyHash: Sha256Schema,
  state: WorkItemStateSchema,
  blockers: z.array(BlockerSchema).max(MAX_BLOCKERS).optional(),
  dependencies: z.array(DependencySchema).max(MAX_DEPENDENCIES).optional(),
  readySince: z.number().int().min(0).optional(),
});

export type WorkItem = z.infer<typeof WorkItemSchema>;

// ------------------------------------------------------------------ attempts, evidence, claims, operations

export const STAGE_ATTEMPT_STATUSES = [
  "active",
  "succeeded",
  "failed",
  "stale",
  "cancelled",
] as const;
export const StageAttemptStatusSchema = z.enum(STAGE_ATTEMPT_STATUSES);
export type StageAttemptStatus = z.infer<typeof StageAttemptStatusSchema>;

export const StageAttemptSchema = z.strictObject({
  itemId: IdSchema,
  epoch: z.number().int().min(1),
  revision: RevisionSchema,
  stageId: StageIdSchema,
  attempt: z.number().int().min(1),
  dispatchId: IdSchema,
  runId: IdSchema.optional(),
  irHash: Sha256Schema.optional(),
  status: StageAttemptStatusSchema,
  startedAt: z.number().int().min(0).optional(),
  settledAt: z.number().int().min(0).optional(),
  staleAt: z.number().int().min(0).optional(),
  errorCode: CodeSchema.optional(),
  detail: SafeTextSchema.optional(),
});

export type StageAttempt = z.infer<typeof StageAttemptSchema>;

export const EVIDENCE_STATUSES = ["active", "revoked", "stale"] as const;
export const EvidenceStatusSchema = z.enum(EVIDENCE_STATUSES);
export type EvidenceStatus = z.infer<typeof EvidenceStatusSchema>;

export const EvidenceSchema = z
  .strictObject({
    id: IdSchema,
    itemId: IdSchema,
    epoch: z.number().int().min(1),
    revision: RevisionSchema,
    fact: FactNameSchema,
    producer: ProducerSchema,
    dispatchId: IdSchema.optional(),
    observationId: IdSchema.optional(),
    observedAt: z.number().int().min(0),
    expiresAt: z.number().int().min(0).optional(),
    derivedFrom: z.array(IdSchema).max(MAX_EVIDENCE_DERIVATIONS).optional(),
    invalidatedByObservationId: IdSchema.optional(),
    revokedByObservationId: IdSchema.optional(),
    revokedAt: z.number().int().min(0).optional(),
    staleAt: z.number().int().min(0).optional(),
    status: EvidenceStatusSchema.optional(),
    verified: z.boolean().optional(),
    reference: ReferenceSchema,
  })
  .superRefine((value, context) => {
    if (value.dispatchId === undefined && value.observationId === undefined) {
      context.addIssue({
        code: "custom",
        path: ["observationId"],
        message: "evidence needs a dispatchId or an observationId",
      });
    }
  });

export type Evidence = z.infer<typeof EvidenceSchema>;

export const CLAIM_STATUSES = ["held", "quarantined", "released"] as const;
export const ClaimStatusSchema = z.enum(CLAIM_STATUSES);
export type ClaimStatus = z.infer<typeof ClaimStatusSchema>;

export const ClaimSchema = z.strictObject({
  id: IdSchema,
  resourceKey: ResourceKeySchema,
  aliasesUsed: z.array(ResourceAliasSchema).max(MAX_RESOURCE_ALIASES).optional(),
  ownerDispatchId: IdSchema,
  status: ClaimStatusSchema,
  itemId: IdSchema,
  stageId: StageIdSchema,
  epoch: z.number().int().min(1),
  acquiredAt: z.number().int().min(0).optional(),
  quarantinedAt: z.number().int().min(0).optional(),
  releasedAt: z.number().int().min(0).optional(),
  reason: CodeSchema.optional(),
});

export type Claim = z.infer<typeof ClaimSchema>;

export const OperationStatusSchema = z.enum(["planned", "confirmed", "unknown"]);
export type OperationStatus = z.infer<typeof OperationStatusSchema>;

export const OperationKeySchema = z.strictObject({
  itemId: IdSchema,
  revision: RevisionSchema,
  action: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9_-]{0,63}$/),
  target: ResourceKeySchema,
});

export type OperationKey = z.infer<typeof OperationKeySchema>;

export const OperationSchema = z.strictObject({
  id: IdSchema,
  operationKey: OperationKeySchema,
  status: OperationStatusSchema,
  at: z.number().int().min(0),
  stageId: StageIdSchema.optional(),
  epoch: z.number().int().min(1).optional(),
  evidenceId: IdSchema.optional(),
  observationId: IdSchema.optional(),
  errorCode: CodeSchema.optional(),
  note: SafeTextSchema.optional(),
});

export type Operation = z.infer<typeof OperationSchema>;

// ------------------------------------------------------------------ observations and settlements

export const OBSERVATION_KINDS = [
  "evidence_result",
  "external_observation",
  "negative_observation",
  "head_changed",
  "api_error",
  "recheck",
] as const;
export const ObservationKindSchema = z.enum(OBSERVATION_KINDS);
export type ObservationKind = z.infer<typeof ObservationKindSchema>;

export const ObservationOutcomeSchema = z.enum([
  "verified",
  "revoked",
  "applied",
  "unknown",
  "succeeded",
  "failed",
  "cancelled",
  "stale",
]);
export type ObservationOutcome = z.infer<typeof ObservationOutcomeSchema>;

/** One adapter observation/event. `now` is supplied to the reducer, never read from a clock. */
export const ObservationSchema = z
  .strictObject({
    id: IdSchema,
    itemId: IdSchema,
    epoch: z.number().int().min(1),
    revision: RevisionSchema,
    head: RevisionSchema.optional(),
    kind: ObservationKindSchema,
    observedAt: z.number().int().min(0),
    expectedVersion: z.number().int().min(0).optional(),
    fact: FactNameSchema.optional(),
    outcome: ObservationOutcomeSchema.optional(),
    producer: ProducerSchema.optional(),
    dispatchId: IdSchema.optional(),
    stageId: StageIdSchema.optional(),
    attempt: z.number().int().min(1).optional(),
    runId: IdSchema.optional(),
    irHash: Sha256Schema.optional(),
    evidenceIds: z.array(IdSchema).max(MAX_EVIDENCE_DERIVATIONS).optional(),
    invalidatesEvidenceIds: z.array(IdSchema).max(MAX_EVIDENCE_IDS).optional(),
    derivedFrom: z.array(IdSchema).max(MAX_EVIDENCE_DERIVATIONS).optional(),
    expiresAt: z.number().int().min(0).optional(),
    reference: ReferenceSchema.optional(),
    epochBump: z.number().int().min(1).optional(),
    errorCode: CodeSchema.optional(),
    note: SafeTextSchema.optional(),
  })
  .superRefine((value, context) => {
    if (value.kind === "evidence_result" || value.kind === "external_observation") {
      for (const field of ["fact", "producer", "outcome"] as const) {
        if (value[field] === undefined) {
          context.addIssue({
            code: "custom",
            path: [field],
            message: `${value.kind} requires ${field}`,
          });
        }
      }
    }
    if (value.kind === "negative_observation" && value.outcome !== "revoked") {
      context.addIssue({
        code: "custom",
        path: ["outcome"],
        message: "negative_observation requires outcome revoked",
      });
    }
    if (value.kind === "head_changed" && value.head === undefined) {
      context.addIssue({
        code: "custom",
        path: ["head"],
        message: "head_changed requires head",
      });
    }
    if (value.kind === "api_error" && value.outcome !== "unknown") {
      context.addIssue({
        code: "custom",
        path: ["outcome"],
        message: "api_error requires outcome unknown",
      });
    }
  });

export type Observation = z.infer<typeof ObservationSchema>;

export const SETTLEMENT_STATUSES = ["succeeded", "failed", "stale", "cancelled"] as const;
export const SettlementStatusSchema = z.enum(SETTLEMENT_STATUSES);
export type SettlementStatus = z.infer<typeof SettlementStatusSchema>;

/** One stage attempt settlement handed to the reducer by a reconciler. */
export const StageSettlementSchema = z.strictObject({
  id: IdSchema,
  itemId: IdSchema,
  epoch: z.number().int().min(1),
  revision: RevisionSchema,
  stageId: StageIdSchema,
  attempt: z.number().int().min(1),
  dispatchId: IdSchema,
  runId: IdSchema.optional(),
  irHash: Sha256Schema.optional(),
  status: SettlementStatusSchema,
  expectedVersion: z.number().int().min(0).optional(),
  fact: FactNameSchema.optional(),
  producer: ProducerSchema.optional(),
  evidenceId: IdSchema.optional(),
  observationId: IdSchema.optional(),
  reference: ReferenceSchema.optional(),
  expiresAt: z.number().int().min(0).optional(),
  derivedFrom: z.array(IdSchema).max(MAX_EVIDENCE_DERIVATIONS).optional(),
  errorCode: CodeSchema.optional(),
  maxRetries: z.number().int().min(0).max(100).optional(),
  detail: SafeTextSchema.optional(),
});

export type StageSettlement = z.infer<typeof StageSettlementSchema>;

// ------------------------------------------------------------------ normalization helpers

/**
 * Deep-freeze a plain JSON value. The loader/validator and reducer outputs are immutable values so
 * a caller cannot mutate a snapshot another evaluation sees.
 */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}
