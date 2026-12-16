/**
 * Durable shadow prediction document (spec 03 Phase 3).
 *
 * Keyed by policy id, one document holds the newest discovery outcome and its stage predictions.
 * It lives outside the coordination index on purpose: shadow predictions are diagnostic evidence,
 * never dispatch authority, and a corrupt or missing document fails closed only when read.
 */

import type { JsonValue } from "@earendil-works/chord/json";
import { defineDocFamily, type JsonObject } from "@earendil-works/pi-durable";
import { z } from "zod";

import { ArgosError } from "../../errors.js";
import { CodeSchema, IdSchema, PolicyIdSchema, RepoSchema, SafeTextSchema, Sha256Schema, StageIdSchema, NamespaceSchema } from "../../coordination/model.js";
import { ReasonSchema } from "../../coordination/evaluate.js";

export const ARGOS_COORDINATION_SHADOW_KIND = "argos.coordination.shadow";
export const SHADOW_RECORD_SCHEMA_VERSION = 1 as const;

export const ShadowErrorSchema = z.strictObject({
  code: CodeSchema,
  message: SafeTextSchema.optional(),
});
export type ShadowError = z.infer<typeof ShadowErrorSchema>;

export const ShadowEvaluationSchema = z.strictObject({
  eligible: z.boolean(),
  reasons: z.array(ReasonSchema),
  observedVersion: z.number().int().min(0),
  epoch: z.number().int().min(1),
  policyHash: Sha256Schema,
});
export type ShadowEvaluation = z.infer<typeof ShadowEvaluationSchema>;

export const ShadowPredictionSchema = z.strictObject({
  itemId: IdSchema,
  stageId: StageIdSchema,
  evaluation: ShadowEvaluationSchema,
});
export type ShadowPrediction = z.infer<typeof ShadowPredictionSchema>;

export const ShadowSelectionSchema = z.strictObject({
  itemId: IdSchema,
  stageId: StageIdSchema,
});
export type ShadowSelection = z.infer<typeof ShadowSelectionSchema>;

export const ShadowRecordSchema = z.strictObject({
  schemaVersion: z.literal(SHADOW_RECORD_SCHEMA_VERSION),
  policyId: PolicyIdSchema,
  policyHash: Sha256Schema,
  namespace: NamespaceSchema,
  repo: RepoSchema,
  mode: z.literal("shadow"),
  observedAt: z.number().int().min(0),
  result: z.enum(["ok", "api_error"]),
  error: ShadowErrorSchema.optional(),
  itemsConsidered: z.number().int().min(0),
  observationsApplied: z.number().int().min(0),
  predictions: z.array(ShadowPredictionSchema),
  selected: ShadowSelectionSchema.optional(),
});
export type ShadowRecord = z.infer<typeof ShadowRecordSchema>;

function initialFromSeed(seed: JsonValue): JsonObject {
  if (seed === null || typeof seed !== "object" || Array.isArray(seed)) return {};
  return JSON.parse(JSON.stringify(seed)) as JsonObject;
}

export const ShadowRecordDocFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: ARGOS_COORDINATION_SHADOW_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: initialFromSeed,
  checkpointWhen: () => true,
});

function issuesText(error: z.ZodError): string {
  return error.issues
    .slice(0, 20)
    .map((issue) => {
      const path = issue.path.length === 0 ? "<root>" : issue.path.map(String).join(".");
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

export function hydrateShadowRecord(value: unknown): ShadowRecord {
  const parsed = ShadowRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw new ArgosError(
      "invalid_request",
      `stored coordination shadow record does not match its schema (${issuesText(parsed.error)})`,
    );
  }
  return parsed.data;
}
