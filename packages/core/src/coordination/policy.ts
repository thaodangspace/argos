/**
 * Policy validation and normalized hashing (spec 03 FR1).
 *
 * A policy is operator-owned host configuration, never a playbook and never PR data: strict keys
 * refuse `command`, `argv`, `script` or any other templated execution knob, `cwd` must be fixed
 * and absolute, and every internal fact has exactly one stage producer. Validation is pure — the
 * caller reads `$ARGOS_HOME/coordination/` itself (Phase 3), this module only accepts the parsed
 * value.
 */

import { z } from "zod";

import { ArgosError, type ArgosIssue } from "../errors.js";
import { canonicalJson, sha256Hex } from "../playbook/hash.js";
import {
  CwdSchema,
  FactNameSchema,
  MAX_DEPENDENCIES,
  MAX_FACT_LENGTH,
  MAX_ID_LENGTH,
  MAX_RESOURCE_KEY_LENGTH,
  MAX_STAGE_ID_LENGTH,
  NamespaceSchema,
  PlaybookIdSchema,
  PolicyIdSchema,
  RepoSchema,
  ResourceKeySchema,
  StageIdSchema,
  deepFreeze,
} from "./model.js";

// ------------------------------------------------------------------ limits

export const MAX_POLICY_STAGES = 64;
export const MAX_STAGE_FACTS = 64;
export const MAX_STAGE_RESOURCES = 64;
export const MAX_POLICY_FACTS = 128;
export const MAX_POLICY_RESOURCES = 256;
export const MAX_RETRIES_PER_STAGE = 100;

export const DEFAULT_RETRY_BUDGET = 0;

export { MAX_FACT_LENGTH, MAX_ID_LENGTH, MAX_RESOURCE_KEY_LENGTH, MAX_STAGE_ID_LENGTH };

// ------------------------------------------------------------------ schemas

export const StagePolicySchema = z.strictObject({
  id: StageIdSchema,
  playbook: PlaybookIdSchema,
  provides: z.array(FactNameSchema).min(1).max(MAX_STAGE_FACTS),
  requires: z.array(FactNameSchema).max(MAX_DEPENDENCIES).optional(),
  resources: z.array(ResourceKeySchema).max(MAX_STAGE_RESOURCES).optional(),
  maxRetries: z.number().int().min(0).max(MAX_RETRIES_PER_STAGE).optional(),
});

export type StagePolicy = z.infer<typeof StagePolicySchema>;

export const PolicyLimitsSchema = z.strictObject({
  pilot: z.number().int().min(1).max(100).optional(),
  repo: z.number().int().min(1).max(100).optional(),
});

export type PolicyLimits = z.infer<typeof PolicyLimitsSchema>;

export const PolicySchema = z.strictObject({
  id: PolicyIdSchema,
  namespace: NamespaceSchema,
  repo: RepoSchema,
  cwd: CwdSchema,
  stages: z.array(StagePolicySchema).min(1).max(MAX_POLICY_STAGES),
  goal: FactNameSchema,
  executor: z.enum(["paseo", "hc", "rex"]).optional(),
  limits: PolicyLimitsSchema.optional(),
});

export type Policy = z.infer<typeof PolicySchema>;

export const SingleStagePolicySpecSchema = z.strictObject({
  id: PolicyIdSchema,
  namespace: NamespaceSchema,
  repo: RepoSchema,
  cwd: CwdSchema,
  stageId: StageIdSchema.optional(),
  playbook: PlaybookIdSchema,
  provides: z.array(FactNameSchema).min(1).max(MAX_STAGE_FACTS),
  resources: z.array(ResourceKeySchema).max(MAX_STAGE_RESOURCES).optional(),
  goal: FactNameSchema.optional(),
  executor: z.enum(["paseo", "hc", "rex"]).optional(),
  maxRetries: z.number().int().min(0).max(MAX_RETRIES_PER_STAGE).optional(),
});

export type SingleStagePolicySpec = z.infer<typeof SingleStagePolicySpecSchema>;

// ------------------------------------------------------------------ refusal helpers

function issuesFromZod(error: z.ZodError): ArgosIssue[] {
  return error.issues.slice(0, 20).map((issue) => ({
    path: issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)",
    message: issue.message,
  }));
}

function refusal(message: string, issues?: readonly ArgosIssue[]): ArgosError {
  return new ArgosError(
    "invalid_request",
    `coordination policy: ${message}`,
    issues === undefined ? {} : { issues },
  );
}


// ------------------------------------------------------------------ validation

export function stageProducer(stageId: string): string {
  return `stage:${stageId}`;
}

export function factsProvidedBy(policy: Policy, stageId: string): readonly string[] {
  return policy.stages.find((stage) => stage.id === stageId)?.provides ?? [];
}

export function stageById(policy: Policy, stageId: string): StagePolicy | undefined {
  return policy.stages.find((stage) => stage.id === stageId);
}

/** Internal fact -> the single stage id that produces it. Throws if there is no provider. */
export function factsByProvider(policy: Policy): Readonly<Record<string, string>> {
  const providers: Record<string, string> = {};
  for (const stage of policy.stages) {
    for (const fact of stage.provides) providers[fact] = stage.id;
  }
  return providers;
}

/** Internal fact -> its canonical stage producer string (`stage:<id>`). */
export function producerByFact(policy: Policy): Readonly<Record<string, string>> {
  const providers = factsByProvider(policy);
  const result: Record<string, string> = {};
  for (const [fact, stageId] of Object.entries(providers)) result[fact] = stageProducer(stageId);
  return result;
}

function findStageCycle(
  stages: readonly StagePolicy[],
  provider: Readonly<Record<string, string>>,
): string[] | null {
  const stageIds = stages.map((stage) => stage.id).sort();
  const stageById = new Map(stages.map((stage) => [stage.id, stage] as const));
  const state = new Map<string, 0 | 1 | 2>();
  const path: string[] = [];

  const visit = (stageId: string): string[] | null => {
    const seen = state.get(stageId) ?? 0;
    if (seen === 1) {
      const index = path.indexOf(stageId);
      return [...path.slice(index), stageId];
    }
    if (seen === 2) return null;
    state.set(stageId, 1);
    path.push(stageId);
    const stage = stageById.get(stageId);
    const requires = [...(stage?.requires ?? [])].sort();
    for (const fact of requires) {
      const next = provider[fact];
      if (next === undefined) continue;
      const cycle = visit(next);
      if (cycle !== null) return cycle;
    }
    path.pop();
    state.set(stageId, 2);
    return null;
  };

  for (const stageId of stageIds) {
    const cycle = visit(stageId);
    if (cycle !== null) return cycle;
  }
  return null;
}

function checkPolicy(policy: Policy): void {
  const stageIds = new Set<string>();
  const stageFacts: string[] = [];
  const resourceKeys = new Set<string>();

  for (const stage of policy.stages) {
    if (stageIds.has(stage.id)) throw refusal(`duplicate stage id "${stage.id}"`);
    stageIds.add(stage.id);

    const provided = new Set<string>();
    for (const fact of stage.provides) {
      if (provided.has(fact)) {
        throw refusal(`stage "${stage.id}" provides fact "${fact}" more than once`);
      }
      provided.add(fact);
      stageFacts.push(fact);
    }

    const requires = new Set<string>();
    for (const fact of stage.requires ?? []) {
      if (requires.has(fact)) {
        throw refusal(`stage "${stage.id}" requires fact "${fact}" more than once`);
      }
      requires.add(fact);
    }

    const resources = new Set<string>();
    for (const resource of stage.resources ?? []) {
      if (resources.has(resource)) {
        throw refusal(`stage "${stage.id}" declares resource "${resource}" more than once`);
      }
      resources.add(resource);
      resourceKeys.add(resource);
    }
  }

  if (stageFacts.length > MAX_POLICY_FACTS) {
    throw refusal(`policy declares more than ${MAX_POLICY_FACTS} facts`);
  }
  if (resourceKeys.size > MAX_POLICY_RESOURCES) {
    throw refusal(`policy declares more than ${MAX_POLICY_RESOURCES} distinct resources`);
  }

  const provider: Record<string, string> = {};
  for (const stage of policy.stages) {
    for (const fact of stage.provides) {
      const existing = provider[fact];
      if (existing !== undefined) {
        throw refusal(
          `fact "${fact}" has producers "${existing}" and "${stage.id}"; exactly one is required`,
        );
      }
      provider[fact] = stage.id;
    }
  }

  for (const stage of policy.stages) {
    const requires = stage.requires ?? [];
    const own = new Set(stage.provides);
    for (const fact of requires) {
      if (own.has(fact)) {
        throw refusal(`stage "${stage.id}" requires its own fact "${fact}"`);
      }
      if (provider[fact] === undefined) {
        throw refusal(
          `stage "${stage.id}" requires fact "${fact}", which no stage produces`,
        );
      }
    }
  }

  if (provider[policy.goal] === undefined) {
    throw refusal(`goal fact "${policy.goal}" is not produced by any stage`);
  }

  const cycle = findStageCycle(policy.stages, provider);
  if (cycle !== null) {
    throw refusal(`stage dependency cycle: ${cycle.join(" -> ")}`);
  }
}

// ------------------------------------------------------------------ normalized policy + hash

/**
 * Validate and normalize a policy value. Unknown keys, templated commands/paths, duplicate
 * producers, unknown required facts, unreachable goals and cycles are `invalid_request`; the
 * returned value is deep-frozen so a snapshot cannot drift.
 */
export function normalizePolicy(input: unknown): Policy {
  const parsed = PolicySchema.safeParse(input);
  if (!parsed.success) {
    const issues = issuesFromZod(parsed.error);
    const first = issues[0];
    throw refusal(
      first === undefined ? "invalid value" : `invalid ${first.path}: ${first.message}`,
      issues,
    );
  }
  checkPolicy(parsed.data);
  return deepFreeze(parsed.data);
}

export function parsePolicy(input: unknown): Policy {
  return normalizePolicy(input);
}

/**
 * FR1 normalized policy hash: sha256 over canonical JSON (keys sorted at every depth, arrays kept
 * in order). The fixture's documented hash is the hash of exactly this normalized object.
 */
export function policyHash(policy: Policy): string {
  return sha256Hex(canonicalJson(policy));
}

export function policyHasValidHash(policy: Policy, expectedHash: string): boolean {
  return policyHash(policy) === expectedHash;
}

/**
 * ADR 02 single-playbook mapping: one existing ADR playbook maps to exactly one stage with one
 * fixed playbook, its fixed resources and no internal `requires` (external item dependencies stay
 * item-level declarations). A command or templated path is refused by the strict spec schema.
 */
export function singleStagePolicy(input: unknown): Policy {
  const parsed = SingleStagePolicySpecSchema.safeParse(input);
  if (!parsed.success) {
    const issues = issuesFromZod(parsed.error);
    const first = issues[0];
    throw refusal(
      first === undefined ? "invalid single-stage policy" : `invalid ${first.path}: ${first.message}`,
      issues,
    );
  }
  const spec = parsed.data;
  const goal = spec.goal ?? spec.provides[0];
  if (goal === undefined || !spec.provides.includes(goal)) {
    throw refusal(`goal fact "${goal ?? ""}" must be provided by the single stage`);
  }
  const stage = {
    id: spec.stageId ?? spec.playbook,
    playbook: spec.playbook,
    provides: [...spec.provides],
    requires: [] as string[],
    resources: [...(spec.resources ?? [])],
    ...(spec.maxRetries === undefined ? {} : { maxRetries: spec.maxRetries }),
  };
  const policy: Record<string, unknown> = {
    id: spec.id,
    namespace: spec.namespace,
    repo: spec.repo,
    cwd: spec.cwd,
    stages: [stage],
    goal,
  };
  if (spec.executor !== undefined) policy["executor"] = spec.executor;
  return normalizePolicy(policy);
}
