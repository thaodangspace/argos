/**
 * Bounded structured worker-result framing and parser shared by v2 adapters.
 *
 * A terminal read window is not the full transcript: hc's `terminal.read` `complete: true` only
 * says the requested window was returned, not that earlier output was not discarded. A worker
 * result therefore carries an independently verifiable frame:
 *
 *   ARGOS_V2_RESULT_BEGIN bytes=<decimal UTF-8 byte length of body> sha256=<64 lower-case hex>
 *   <body: exactly the declared number of UTF-8 bytes of finite JSON>
 *   ARGOS_V2_RESULT_END
 *
 * (LF line endings; an optional trailing newline and surrounding whitespace are allowed, nothing
 * else may appear before or after the block). `bytes` and `sha256` are computed over the exact
 * body text between the marker lines. This lets the adapter reject a valid suffix whose prefix
 * was discarded, a truncated block, a block whose body is oversized, ambiguous multiple blocks,
 * malformed JSON, missing output and any surrounding prose without trusting window completeness.
 *
 * This is the exact fixture contract for Phase 11 hc worker programs: write only the framed block
 * to stdout, computing `bytes` as `Buffer.byteLength(body, "utf8")` and `sha256` as the lower-case
 * hex SHA-256 of those same UTF-8 bytes, with no prompt/command echo or other text in the read
 * window. Nested JSON objects/arrays are preserved verbatim and validated against the frozen
 * schema; every rejection throws `ArgosV2Error("invalid_output")` and is never truncated.
 */

import {
  SESSION_RESUME_ID_LIMIT,
  isBoundedSessionResumeId,
  type SchemaDescriptor,
} from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import {
  canonicalJsonByteLength,
  encodeUtf8,
  JSON_MAX_DEPTH,
  sha256HexBytes,
  type JsonValue,
} from "../json.js";
import type { V2PolicyLimits } from "../limits.js";

/** Exact opening marker line prefix and closing marker line of one framed worker result. */
export const WORKER_RESULT_FRAME_BEGIN = "ARGOS_V2_RESULT_BEGIN";
export const WORKER_RESULT_FRAME_END = "ARGOS_V2_RESULT_END";

const FRAME_HEADER_PATTERN =
  /^ARGOS_V2_RESULT_BEGIN bytes=([0-9]{1,9}) sha256=([0-9a-f]{64})$/u;

function invalidOutput(message: string): ArgosV2Error {
  const bounded = message.replaceAll("\0", " ").slice(0, 300);
  return new ArgosV2Error("invalid_output", bounded.length === 0 ? "worker result is invalid" : bounded);
}

/**
 * Build the exact Phase 11 fixture frame for a JSON body. The body is not rewritten; its UTF-8
 * byte length and SHA-256 are recorded so a bounded read window can be verified independently.
 */
export function encodeFramedStructuredResult(body: string): string {
  const bytes = encodeUtf8(body);
  return `${WORKER_RESULT_FRAME_BEGIN} bytes=${String(bytes.byteLength)} sha256=${sha256HexBytes(bytes)}\n${body}\n${WORKER_RESULT_FRAME_END}\n`;
}

function extractFramedResultText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw invalidOutput("worker result is missing");
  const lines = trimmed.split("\n");
  if (lines.length < 3) {
    throw invalidOutput("worker result is missing a complete framed block");
  }
  const beginLine = lines[0] ?? "";
  if (!beginLine.startsWith(WORKER_RESULT_FRAME_BEGIN)) {
    throw invalidOutput("worker result is missing its framed block beginning");
  }
  const header = FRAME_HEADER_PATTERN.exec(beginLine);
  if (header === null) {
    throw invalidOutput("worker result frame header is malformed");
  }
  const endLine = lines[lines.length - 1] ?? "";
  if (endLine !== WORKER_RESULT_FRAME_END) {
    throw invalidOutput("worker result frame is truncated or has trailing text");
  }
  const body = lines.slice(1, -1).join("\n");
  if (body.length === 0) throw invalidOutput("worker result is missing");
  const declaredBytes = Number(header[1]);
  const declaredSha256 = header[2] as string;
  const bodyBytes = encodeUtf8(body);
  if (declaredBytes <= 0 || bodyBytes.byteLength !== declaredBytes) {
    throw invalidOutput("worker result frame byte length does not match its verified body");
  }
  if (sha256HexBytes(bodyBytes) !== declaredSha256) {
    throw invalidOutput("worker result frame digest does not match its verified body");
  }
  return body;
}

function parseJsonValue(text: string): JsonValue {
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    throw invalidOutput("worker result is malformed JSON");
  }
}

function validateAgainstSchema(value: unknown, schema: SchemaDescriptor, path: string): void {
  switch (schema.kind) {
    case "string":
      if (typeof value !== "string") throw invalidOutput(`${path}: worker result must be a string`);
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw invalidOutput(`${path}: worker result must be a finite number`);
      }
      return;
    case "boolean":
      if (typeof value !== "boolean") throw invalidOutput(`${path}: worker result must be a boolean`);
      return;
    case "array": {
      if (!Array.isArray(value)) throw invalidOutput(`${path}: worker result must be an array`);
      if (schema.max !== null && value.length > schema.max) {
        throw invalidOutput(`${path}: worker result array exceeds its frozen maximum`);
      }
      for (let index = 0; index < value.length; index += 1) {
        validateAgainstSchema(value[index], schema.item, `${path}[${String(index)}]`);
      }
      return;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw invalidOutput(`${path}: worker result must be an object`);
      }
      const record = value as Record<string, unknown>;
      const expected = Object.keys(schema.shape).sort();
      const expectedSet = new Set(expected);
      for (const key of Object.keys(record)) {
        if (!expectedSet.has(key)) {
          throw invalidOutput(`${path}: worker result contains an unexpected property`);
        }
      }
      for (const key of expected) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) {
          throw invalidOutput(`${path}.${key}: worker result property is required`);
        }
        const child = schema.shape[key];
        if (child === undefined) continue;
        validateAgainstSchema(record[key], child, `${path}.${key}`);
      }
      return;
    }
  }
}

/**
 * Verify one complete framed result from a bounded terminal read window and validate its JSON
 * value against the frozen schema. Throws `ArgosV2Error("invalid_output")` for every rejection;
 * never truncates and never treats the window as proof of the full transcript.
 */
export function parseBoundedStructuredResult(
  text: unknown,
  schema: SchemaDescriptor,
  limits: Pick<V2PolicyLimits, "maxResultBytes" | "schemaDepth" | "schemaNodes">,
): JsonValue {
  if (typeof text !== "string") throw invalidOutput("worker result text is missing");
  const bytes = encodeUtf8(text).byteLength;
  if (bytes > limits.maxResultBytes) {
    throw invalidOutput(`worker result text exceeds the frozen ${String(limits.maxResultBytes)} byte bound`);
  }
  const candidate = extractFramedResultText(text);
  if (encodeUtf8(candidate).byteLength > limits.maxResultBytes) {
    throw invalidOutput(`worker result body exceeds the frozen ${String(limits.maxResultBytes)} byte bound`);
  }
  const value = parseJsonValue(candidate);
  let valueBytes: number;
  try {
    valueBytes = canonicalJsonByteLength(value, { maxDepth: JSON_MAX_DEPTH });
  } catch {
    throw invalidOutput("worker result is not finite bounded structured JSON");
  }
  if (valueBytes > limits.maxResultBytes) {
    throw invalidOutput(`worker result exceeds the frozen ${String(limits.maxResultBytes)} byte bound`);
  }
  validateAgainstSchema(value, schema, "result");
  return value;
}

export type BoundedSessionResult =
  | { readonly kind: "settled"; readonly value: JsonValue; readonly sessionResumeId: string }
  | { readonly kind: "session_lost" };

/**
 * Parse one framed session-send result. Session-capable templates return either
 * `{"resume":"<private id>","output":<schema value>}` or `{"sessionLost":true}`; the resume ID
 * is returned separately and never included in the workflow result or an error message.
 */
export function parseBoundedSessionResult(
  text: unknown,
  schema: SchemaDescriptor,
  limits: Pick<V2PolicyLimits, "maxResultBytes" | "schemaDepth" | "schemaNodes">,
): BoundedSessionResult {
  if (typeof text !== "string") throw invalidOutput("worker session result text is missing");
  const bytes = encodeUtf8(text).byteLength;
  if (bytes > limits.maxResultBytes) {
    throw invalidOutput(`worker result text exceeds the frozen ${String(limits.maxResultBytes)} byte bound`);
  }
  const candidate = extractFramedResultText(text);
  if (encodeUtf8(candidate).byteLength > limits.maxResultBytes) {
    throw invalidOutput(`worker result body exceeds the frozen ${String(limits.maxResultBytes)} byte bound`);
  }
  const value = parseJsonValue(candidate);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidOutput("worker session result must be a JSON object");
  }
  const record = value as Record<string, JsonValue>;
  const keys = Object.keys(record).sort();
  if (keys.length === 1 && keys[0] === "sessionLost") {
    if (record["sessionLost"] !== true) {
      throw invalidOutput("worker sessionLost marker must be true");
    }
    return { kind: "session_lost" };
  }
  if (keys.length !== 2 || keys[0] !== "output" || keys[1] !== "resume") {
    throw invalidOutput("worker session result must contain exactly resume and output");
  }
  const resume = record["resume"];
  if (!isBoundedSessionResumeId(resume)) {
    throw invalidOutput(
      `worker session resume id must be 1..${String(SESSION_RESUME_ID_LIMIT)} NUL-free characters`,
    );
  }
  const output = record["output"] as JsonValue;
  let valueBytes: number;
  try {
    valueBytes = canonicalJsonByteLength(output, { maxDepth: JSON_MAX_DEPTH });
  } catch {
    throw invalidOutput("worker session output is not finite bounded structured JSON");
  }
  if (valueBytes > limits.maxResultBytes) {
    throw invalidOutput(`worker result exceeds the frozen ${String(limits.maxResultBytes)} byte bound`);
  }
  validateAgainstSchema(output, schema, "result");
  return { kind: "settled", value: output, sessionResumeId: resume };
}
