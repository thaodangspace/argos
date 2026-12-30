/**
 * Operator limits for Argos v2.
 *
 * All limits are finite positive integers bounded by the approved/proposed ceilings in
 * `contracts.ts`. Program options may narrow the effective limits only. The approved defaults
 * (100 operations, 12 fan-out, 3 concurrent workers per run, 2 attempts per call and a 24-hour
 * active-work run deadline whose clock pauses only during a gate-only wait) are the ceiling form
 * of those keys.
 */

import {
  TERMINAL_FAILURE_RESERVE_BYTES,
  TERMINAL_FAILURE_RESERVE_EVENTS,
  V2_LIMITS,
  type SchemaDescriptor,
  type V2LimitKey,
} from "./contracts.js";
import { ArgosV2Error } from "./errors.js";
import { canonicalJsonByteLength, JSON_MAX_DEPTH } from "./json.js";

export { TERMINAL_FAILURE_RESERVE_BYTES, TERMINAL_FAILURE_RESERVE_EVENTS };
export type { V2LimitKey };

/** Sorted list of every required policy limit key. */
export const V2_POLICY_LIMIT_KEYS: readonly V2LimitKey[] = Object.keys(V2_LIMITS).sort() as V2LimitKey[];

/** Operator ceilings (also the approved/proposed maximum policy values). */
export const V2_POLICY_LIMIT_CEILINGS: Readonly<Record<V2LimitKey, number>> = V2_LIMITS;

export type V2PolicyLimits = { readonly [K in V2LimitKey]: number };

/** The five defaults already approved by the plan; every other value is synthetic until locked. */
export const V2_APPROVED_DEFAULTS = Object.freeze({
  maxOperations: 100,
  maxFanout: 12,
  maxConcurrentWorkersPerRun: 3,
  maxAttemptsPerCall: 2,
  runDeadlineMs: 86_400_000,
} as const);

export const V2_PROPOSED_LIMITS: V2PolicyLimits = Object.freeze({
  maxOperations: V2_LIMITS.maxOperations,
  maxFanout: V2_LIMITS.maxFanout,
  maxConcurrentWorkersPerRun: V2_LIMITS.maxConcurrentWorkersPerRun,
  maxAttemptsPerCall: V2_LIMITS.maxAttemptsPerCall,
  runDeadlineMs: V2_LIMITS.runDeadlineMs,
  maxWorkersPerHome: V2_LIMITS.maxWorkersPerHome,
  maxSourceBytes: V2_LIMITS.maxSourceBytes,
  maxJsonValueBytes: V2_LIMITS.maxJsonValueBytes,
  maxFrameBytes: V2_LIMITS.maxFrameBytes,
  maxResultBytes: V2_LIMITS.maxResultBytes,
  maxReplayBytesPerRun: V2_LIMITS.maxReplayBytesPerRun,
  schemaDepth: V2_LIMITS.schemaDepth,
  schemaNodes: V2_LIMITS.schemaNodes,
  schemaBytes: V2_LIMITS.schemaBytes,
  eventBytes: V2_LIMITS.eventBytes,
  queuedEvents: V2_LIMITS.queuedEvents,
  pendingGates: V2_LIMITS.pendingGates,
  helperMemoryBytes: V2_LIMITS.helperMemoryBytes,
  evalCpuMs: V2_LIMITS.evalCpuMs,
  evalWallMs: V2_LIMITS.evalWallMs,
  compileMs: V2_LIMITS.compileMs,
  attemptMs: V2_LIMITS.attemptMs,
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function assertExactKeys(record: Record<string, unknown>, expected: readonly string[]): void {
  const keys = Object.keys(record);
  const wanted = [...expected].sort();
  if (keys.length !== wanted.length) {
    throw new ArgosV2Error("policy_invalid", "limit keys must match the required limit set exactly");
  }
  const sorted = [...keys].sort();
  for (let index = 0; index < sorted.length; index += 1) {
    if (sorted[index] !== wanted[index]) {
      throw new ArgosV2Error("policy_invalid", "limit keys must match the required limit set exactly");
    }
  }
}

/** Validate a complete operator limits object against the finite ceilings. */
export function validatePolicyLimits(raw: unknown): V2PolicyLimits {
  if (!isPlainRecord(raw)) {
    throw new ArgosV2Error("policy_invalid", "limits must be a JSON object");
  }
  assertExactKeys(raw, V2_POLICY_LIMIT_KEYS);
  const limits: Record<string, number> = {};
  for (const key of V2_POLICY_LIMIT_KEYS) {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
      throw new ArgosV2Error("policy_invalid", `limits.${key} must be a finite positive integer`);
    }
    if (value > V2_POLICY_LIMIT_CEILINGS[key]) {
      throw new ArgosV2Error(
        "limit_exceeds_ceiling",
        `limits.${key} is ${String(value)}; the ceiling is ${String(V2_POLICY_LIMIT_CEILINGS[key])}`,
      );
    }
    limits[key] = value;
  }
  return Object.freeze(limits) as unknown as V2PolicyLimits;
}

/** Narrow the policy limits; a requested value above the policy limit is `limit_broadening`. */
export function narrowLimits(base: V2PolicyLimits, requested: unknown): V2PolicyLimits {
  if (requested === undefined) return Object.freeze({ ...base });
  if (!isPlainRecord(requested)) {
    throw new ArgosV2Error("policy_invalid", "requested limits must be a JSON object");
  }
  const merged: Record<string, number> = { ...base };
  for (const key of Object.keys(requested)) {
    if (!(V2_POLICY_LIMIT_KEYS as readonly string[]).includes(key)) {
      throw new ArgosV2Error("policy_invalid", "requested limits contain an unknown limit key");
    }
    const limitKey = key as V2LimitKey;
    const value = requested[key];
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
      throw new ArgosV2Error("policy_invalid", `limit ${key} must be a finite positive integer`);
    }
    if (value > base[limitKey]) {
      throw new ArgosV2Error(
        "limit_broadening",
        `requested ${key}=${String(value)} exceeds the policy limit ${String(base[limitKey])}`,
      );
    }
    merged[limitKey] = value;
  }
  return Object.freeze(merged) as unknown as V2PolicyLimits;
}

/**
 * Current policy can only tighten a frozen run's limits: the effective value is the smaller of
 * the frozen and current values for every key. A later grant never broadens a frozen run.
 */
export function tightenLimits(frozen: V2PolicyLimits, current: V2PolicyLimits): V2PolicyLimits {
  const merged: Record<string, number> = {};
  for (const key of V2_POLICY_LIMIT_KEYS) {
    merged[key] = Math.min(frozen[key], current[key]);
  }
  return Object.freeze(merged) as unknown as V2PolicyLimits;
}

/**
 * Apply an optional per-call attempt timeout to already-tightened effective limits. A call may
 * only narrow the frozen policy `attemptMs`; a larger request is `limit_broadening`. Current
 * policy tightening still wins, so the resulting attempt limit is the minimum of both.
 */
export function narrowCallAttemptLimit(
  frozen: V2PolicyLimits,
  effective: V2PolicyLimits,
  timeoutMs: number | undefined,
): V2PolicyLimits {
  if (timeoutMs === undefined) return effective;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new ArgosV2Error(
      "invalid_command",
      "call timeoutMs must be a positive safe integer in milliseconds",
    );
  }
  if (timeoutMs > frozen.attemptMs) {
    throw new ArgosV2Error(
      "limit_broadening",
      `call timeoutMs=${String(timeoutMs)} exceeds the policy attemptMs ${String(frozen.attemptMs)}`,
    );
  }
  if (timeoutMs >= effective.attemptMs) return effective;
  return Object.freeze({ ...effective, attemptMs: timeoutMs });
}

/**
 * A required dollar/cost cap is unenforceable because adapters do not report usage; refuse it
 * rather than estimating usage. A non-boolean request is malformed.
 */
export function assertCostCapSupported(requireCostCap: unknown): void {
  if (requireCostCap === undefined || requireCostCap === false) return;
  if (requireCostCap === true) {
    throw new ArgosV2Error(
      "resource_limit_unavailable",
      "a required cost cap cannot be enforced because adapters do not report usage",
    );
  }
  throw new ArgosV2Error("invalid_request", "requireCostCap must be a boolean");
}

/** Enforce the operator's schema depth/node/byte limits in addition to the contract ceilings. */
export function enforceSchemaLimits(descriptor: SchemaDescriptor, limits: V2PolicyLimits): void {
  let nodes = 0;
  const visit = (node: SchemaDescriptor): { readonly depth: number; readonly nodes: number } => {
    nodes += 1;
    if (node.kind === "array") {
      const child = visit(node.item);
      return { depth: child.depth + 1, nodes: child.nodes };
    }
    if (node.kind === "object") {
      let depth = 0;
      let count = 0;
      for (const key of Object.keys(node.shape)) {
        const child = node.shape[key];
        if (child === undefined) continue;
        const visited = visit(child);
        depth = Math.max(depth, visited.depth);
        count += visited.nodes;
      }
      return { depth: depth + 1, nodes: count };
    }
    return { depth: 1, nodes: 0 };
  };
  const built = visit(descriptor);
  if (built.depth > limits.schemaDepth) {
    throw new ArgosV2Error(
      "schema_limit",
      `schema depth ${String(built.depth)} exceeds ${String(limits.schemaDepth)}`,
    );
  }
  if (nodes > limits.schemaNodes) {
    throw new ArgosV2Error(
      "schema_limit",
      `schema nodes ${String(nodes)} exceed ${String(limits.schemaNodes)}`,
    );
  }
  const bytes = canonicalJsonByteLength(descriptor, { maxDepth: JSON_MAX_DEPTH });
  if (bytes > limits.schemaBytes) {
    throw new ArgosV2Error(
      "schema_limit",
      `schema descriptor is ${String(bytes)} bytes; cap is ${String(limits.schemaBytes)}`,
    );
  }
}
