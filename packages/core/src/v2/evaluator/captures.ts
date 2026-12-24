/**
 * Immutable parallel input capture helpers for Argos v2.
 *
 * Each parallel branch receives its own deep-frozen JSON copy of the ordered input item so branch
 * code can never mutate a sibling's capture or the frozen replay argument. Non-JSON values, cycles
 * and values above the per-item byte cap are rejected rather than coerced or truncated.
 */

import { ArgosV2Error } from "../errors.js";
import { JSON_MAX_DEPTH, validateJsonValue, type JsonValue } from "../json.js";

export interface FreezeParallelCapturesOptions {
  /** Per-item canonical JSON byte ceiling; defaults to the protocol JSON value cap. */
  readonly maxItemBytes?: number;
}

function freezeJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((entry) => freezeJson(entry))) as JsonValue;
  }
  if (typeof value === "object" && value !== null) {
    const frozen: Record<string, JsonValue> = {};
    for (const key of Object.keys(value)) {
      const entry = (value as Record<string, JsonValue>)[key];
      if (entry !== undefined) frozen[key] = freezeJson(entry);
    }
    return Object.freeze(frozen) as JsonValue;
  }
  return value;
}

/** Validate and deep-freeze each ordered parallel item as finite JSON. */
export function freezeOrderedParallelInputs(
  items: unknown,
  options: FreezeParallelCapturesOptions = {},
): readonly JsonValue[] {
  if (!Array.isArray(items)) {
    throw new ArgosV2Error("invalid_command", "parallel items must be an array");
  }
  const maxBytes = options.maxItemBytes ?? 65_536;
  const frozen: JsonValue[] = [];
  for (const item of items) {
    let validated: JsonValue;
    try {
      validated = validateJsonValue(item, { maxDepth: JSON_MAX_DEPTH, maxBytes });
    } catch (error) {
      if (error instanceof ArgosV2Error) throw error;
      throw new ArgosV2Error("invalid_command", "parallel item is not finite bounded JSON");
    }
    frozen.push(freezeJson(validated));
  }
  return Object.freeze(frozen);
}
