/**
 * Canonical finite JSON and the bounded length-prefixed frame used by the v2 evaluator/daemon
 * protocol.
 *
 * Canonical form: UTF-8 JSON with no insignificant whitespace; object keys sorted by JavaScript's
 * default string order (UTF-16 code units); arrays in their original order; finite numbers via
 * JSON.stringify (`-0` is `0`); only null, booleans, strings, finite numbers, arrays and plain
 * objects. Cycles, non-finite numbers, functions, symbols, bigints, undefined, accessors and
 * non-plain object instances are rejected. The same bytes are used for digests everywhere.
 */

import { createHash } from "node:crypto";

import { ArgosV2Error } from "./errors.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/** Maximum container nesting depth accepted for a canonical JSON value (root container is 1). */
export const JSON_MAX_DEPTH = 64;
/** Maximum JSON payload bytes in one length-prefixed frame (the 4-byte header is extra). */
export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;

export interface JsonValidationOptions {
  readonly maxDepth?: number;
  readonly maxBytes?: number;
}

function isPlainRecord(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function normalizeMaxDepth(value: number | undefined): number {
  if (value === undefined) return JSON_MAX_DEPTH;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ArgosV2Error("invalid_frame", "JSON maxDepth must be a non-negative safe integer");
  }
  return value;
}

/**
 * Canonical JSON text for a finite JSON value. The traversal rejects cycles on the active path
 * (shared acyclic subtrees are allowed) and enforces the depth ceiling while descending.
 */
export function canonicalJson(value: unknown, options: JsonValidationOptions = {}): string {
  const maxDepth = normalizeMaxDepth(options.maxDepth);
  const active = new WeakSet<object>();

  const walk = (current: unknown, depth: number): string => {
    if (current === null) return "null";
    const kind = typeof current;
    if (kind === "string") return JSON.stringify(current);
    if (kind === "number") {
      if (!Number.isFinite(current)) {
        throw new ArgosV2Error("non_finite_number", "numbers crossing the v2 contract must be finite");
      }
      return Object.is(current, -0) ? "0" : JSON.stringify(current);
    }
    if (kind === "boolean") return current === true ? "true" : "false";
    if (kind !== "object") {
      throw new ArgosV2Error("non_json_value", `values of type ${kind} are not finite JSON`);
    }
    if (depth >= maxDepth) {
      throw new ArgosV2Error(
        "depth_exceeded",
        `JSON nesting depth exceeds ${String(maxDepth)}`,
      );
    }
    const object = current as object;
    if (active.has(object)) {
      throw new ArgosV2Error("cycle_detected", "cyclic values are not finite JSON");
    }
    active.add(object);
    try {
      if (Array.isArray(current)) {
        const items: string[] = [];
        for (const item of current) items.push(walk(item, depth + 1));
        return `[${items.join(",")}]`;
      }
      if (!isPlainRecord(object)) {
        throw new ArgosV2Error("non_json_value", "only plain objects are finite JSON values");
      }
      if (Object.getOwnPropertySymbols(object).length > 0) {
        throw new ArgosV2Error("non_json_value", "symbol keys are not finite JSON");
      }
      const keys = Object.keys(object).sort();
      const fields: string[] = [];
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(object, key);
        if (descriptor === undefined || !("value" in descriptor)) {
          throw new ArgosV2Error("non_json_value", "accessor properties are not finite JSON");
        }
        fields.push(`${JSON.stringify(key)}:${walk(descriptor.value, depth + 1)}`);
      }
      return `{${fields.join(",")}}`;
    } finally {
      active.delete(object);
    }
  };

  return walk(value, 0);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function encodeUtf8(text: string): Uint8Array {
  return encoder.encode(text);
}

export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new ArgosV2Error("invalid_frame", "frame payload is not valid UTF-8");
  }
}

export function sha256HexBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256HexText(text: string): string {
  return sha256HexBytes(encodeUtf8(text));
}

export function canonicalJsonBytes(
  value: unknown,
  options: JsonValidationOptions = {},
): Uint8Array {
  const bytes = encodeUtf8(canonicalJson(value, options));
  if (options.maxBytes !== undefined && bytes.byteLength > options.maxBytes) {
    throw new ArgosV2Error(
      "json_too_large",
      `canonical JSON is ${String(bytes.byteLength)} bytes; cap is ${String(options.maxBytes)}`,
    );
  }
  return bytes;
}

export function canonicalJsonByteLength(
  value: unknown,
  options: JsonValidationOptions = {},
): number {
  return encodeUtf8(canonicalJson(value, options)).byteLength;
}

/** Lower-case hex SHA-256 of the canonical UTF-8 bytes. */
export function canonicalJsonDigest(value: unknown, options: JsonValidationOptions = {}): string {
  return sha256HexBytes(canonicalJsonBytes(value, options));
}

/** Validate finite JSON and return the same value (no truncation, no coercion). */
export function validateJsonValue(value: unknown, options: JsonValidationOptions = {}): JsonValue {
  const bytes = canonicalJsonBytes(value, options);
  if (options.maxBytes !== undefined && bytes.byteLength > options.maxBytes) {
    throw new ArgosV2Error(
      "json_too_large",
      `JSON value is ${String(bytes.byteLength)} bytes; cap is ${String(options.maxBytes)}`,
    );
  }
  return value as JsonValue;
}

/** Parse JSON text into finite JSON. Malformed input or an over-cap value is rejected whole. */
export function parseJson(text: string, options: JsonValidationOptions = {}): JsonValue {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new ArgosV2Error("invalid_json", "input is not valid JSON");
  }
  return validateJsonValue(parsed, options);
}

export interface FrameOptions extends JsonValidationOptions {
  readonly maxFrameBytes?: number;
}

/** Encode one value as `[4-byte big-endian UTF-8 length][canonical JSON bytes]`. */
export function encodeJsonFrame(
  value: unknown,
  options: FrameOptions = {},
): Uint8Array {
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 0) {
    throw new ArgosV2Error("invalid_frame", "frame cap must be a non-negative safe integer");
  }
  const payload = canonicalJsonBytes(value, options);
  if (payload.byteLength > maxFrameBytes) {
    throw new ArgosV2Error(
      "frame_too_large",
      `frame payload is ${String(payload.byteLength)} bytes; cap is ${String(maxFrameBytes)}`,
    );
  }
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(
    0,
    payload.byteLength,
    false,
  );
  frame.set(payload, 4);
  return frame;
}

/** Decode and parse one bounded length-prefixed canonical-JSON frame. */
export function decodeJsonFrame(
  frame: Uint8Array,
  options: FrameOptions = {},
): JsonValue {
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 0) {
    throw new ArgosV2Error("invalid_frame", "frame cap must be a non-negative safe integer");
  }
  if (frame.byteLength < 4) {
    throw new ArgosV2Error("invalid_frame", "frame is shorter than its 4-byte header");
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const declared = view.getUint32(0, false);
  if (declared > maxFrameBytes) {
    throw new ArgosV2Error(
      "frame_too_large",
      `frame declares ${String(declared)} bytes; cap is ${String(maxFrameBytes)}`,
    );
  }
  if (frame.byteLength - 4 !== declared) {
    throw new ArgosV2Error(
      "invalid_frame",
      `frame declares ${String(declared)} payload bytes but carries ${String(frame.byteLength - 4)}`,
    );
  }
  const text = decodeUtf8(frame.subarray(4));
  return parseJson(text, options);
}
