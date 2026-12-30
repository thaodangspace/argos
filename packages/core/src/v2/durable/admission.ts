/**
 * Pure preparation and validation steps for Argos v2 admission.
 *
 * Everything here runs before the creation commit except the explicit recheck of the receipt and
 * authentication inside that commit. The submitted source, project identity, canonical input and
 * canonical request options produce the home-scoped request digest; the operator policy supplies
 * the authorization and effective (narrowed) limits; the isolated artifact supplies the input
 * schema and frozen versions. No submitted value is ever included in an error message.
 */

import {
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  validateEventEnvelope,
  validateSchemaDescriptor,
  type ArtifactEnvelope,
  type EventEnvelope,
  type SchemaDescriptor,
} from "../contracts.js";
import { ArgosV2Error, isArgosV2Error } from "../errors.js";
import {
  canonicalJson,
  canonicalJsonByteLength,
  canonicalJsonBytes,
  decodeUtf8,
  encodeUtf8,
  JSON_MAX_DEPTH,
  parseJson,
  sha256HexBytes,
  type JsonValue,
} from "../json.js";
import {
  assertCostCapSupported,
  narrowLimits,
  TERMINAL_FAILURE_RESERVE_EVENTS,
  V2_POLICY_LIMIT_CEILINGS,
  type V2PolicyLimits,
} from "../limits.js";
import {
  authorizeProject,
  type ProjectAuthorization,
  type V2PolicyValue,
} from "../policy.js";
import { requestDigestFor, requestSourceDigest } from "./receipts.js";

export interface AdmitWorkflowRequest {
  readonly requestId: string;
  readonly source: string;
  readonly cwd: string;
  readonly input?: unknown;
  readonly options?: unknown;
  /** Earlier immutable run whose settled operation prefix may be reused (issue #57). */
  readonly continueFrom?: string;
}

export interface AdmittedRun {
  readonly runId: string;
  readonly status: string;
}

export type AdmissionAuthenticator = (request: AdmitWorkflowRequest) => void | Promise<void>;

export type ArtifactProvider = (source: string) => Promise<ArtifactEnvelope>;

export interface PreparedAdmissionRequest {
  readonly requestId: string;
  readonly source: string;
  readonly sourceSha256: string;
  readonly projectRoot: string;
  readonly projectMatchedRoot: string;
  readonly input: JsonValue;
  readonly submittedOptions: JsonValue;
  readonly requestedLimits: Readonly<Record<string, number>>;
  readonly requireCostCap: boolean;
  readonly sourceBytes: number;
  readonly inputBytes: number;
  readonly continueFrom?: string;
  readonly requestDigest: string;
}

export interface PrepareAdmissionInput {
  readonly request: AdmitWorkflowRequest;
  readonly project: ProjectAuthorization;
  readonly homeIdentity: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function isWellFormedUnicode(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** Request ids are bounded, NUL-free identifiers; nothing else is inferred from them. */
export function validateRequestId(requestId: unknown): string {
  if (
    typeof requestId !== "string" ||
    requestId.length === 0 ||
    requestId.length > 128 ||
    requestId.includes("\0")
  ) {
    throw new ArgosV2Error("invalid_request", "requestId must be 1..128 NUL-free characters");
  }
  return requestId;
}

function normalizeSubmittedInput(rawInput: unknown): { readonly input: JsonValue; readonly bytes: number } {
  const value = rawInput === undefined ? {} : rawInput;
  let bytes: Uint8Array;
  try {
    bytes = canonicalJsonBytes(value, {
      maxDepth: JSON_MAX_DEPTH,
      maxBytes: V2_POLICY_LIMIT_CEILINGS.maxJsonValueBytes,
    });
  } catch (error) {
    if (isArgosV2Error(error) && error.code === "json_too_large") throw error;
    throw new ArgosV2Error("invalid_request", "input must be a finite JSON value within the policy byte cap");
  }
  try {
    return {
      input: parseJson(decodeUtf8(bytes), {
        maxDepth: JSON_MAX_DEPTH,
        maxBytes: V2_POLICY_LIMIT_CEILINGS.maxJsonValueBytes,
      }),
      bytes: bytes.byteLength,
    };
  } catch (error) {
    if (isArgosV2Error(error) && error.code === "json_too_large") throw error;
    throw new ArgosV2Error("invalid_request", "input must be a finite JSON value within the policy byte cap");
  }
}

interface NormalizedOptions {
  readonly submitted: JsonValue;
  readonly requestedLimits: Readonly<Record<string, number>>;
  readonly requireCostCap: boolean;
}

/**
 * Normalize the canonical submitted options against the absolute protocol ceilings only. Current
 * policy limits are applied separately for new admissions so a repeat of an unchanged payload
 * after the operator tightens policy limits still matches its prior receipt.
 */
function normalizeSubmittedOptions(rawOptions: unknown): NormalizedOptions {
  const options = rawOptions === undefined ? {} : rawOptions;
  if (!isPlainRecord(options)) {
    throw new ArgosV2Error("invalid_request", "admission options must be a JSON object");
  }
  for (const key of Object.keys(options)) {
    if (key !== "limits" && key !== "requireCostCap") {
      throw new ArgosV2Error("invalid_request", "unknown admission option");
    }
  }
  const requireCostCapRaw = Object.prototype.hasOwnProperty.call(options, "requireCostCap")
    ? options["requireCostCap"]
    : undefined;
  if (requireCostCapRaw !== undefined && typeof requireCostCapRaw !== "boolean") {
    throw new ArgosV2Error("invalid_request", "requireCostCap must be a boolean");
  }
  const requireCostCap = requireCostCapRaw === true;

  const requestedLimits: Record<string, number> = {};
  const rawLimits = Object.prototype.hasOwnProperty.call(options, "limits") ? options["limits"] : undefined;
  if (rawLimits !== undefined) {
    if (!isPlainRecord(rawLimits)) {
      throw new ArgosV2Error("invalid_request", "admission options.limits must be a JSON object");
    }
    narrowLimits(V2_POLICY_LIMIT_CEILINGS, rawLimits);
    for (const key of Object.keys(rawLimits).sort()) {
      const value = rawLimits[key];
      if (typeof value === "number") requestedLimits[key] = value;
    }
  }
  const submitted: JsonValue = { limits: requestedLimits, requireCostCap };
  return { submitted, requestedLimits, requireCostCap };
}

/**
 * Apply current operator policy limits and unsupported-cap checks to a previously prepared
 * canonical submission. Used before compiling and again at the creation commit after async work.
 */
export function resolveNewAdmissionLimits(
  prepared: PreparedAdmissionRequest,
  policy: V2PolicyValue,
): V2PolicyLimits {
  assertCostCapSupported(prepared.requireCostCap);
  const effectiveLimits = narrowLimits(policy.limits, prepared.requestedLimits);
  if (prepared.sourceBytes > effectiveLimits.maxSourceBytes) {
    throw new ArgosV2Error(
      "source_too_large",
      `workflow source is ${String(prepared.sourceBytes)} bytes; cap is ${String(effectiveLimits.maxSourceBytes)}`,
    );
  }
  if (prepared.inputBytes > effectiveLimits.maxJsonValueBytes) {
    throw new ArgosV2Error(
      "json_too_large",
      `canonical input is ${String(prepared.inputBytes)} bytes; cap is ${String(effectiveLimits.maxJsonValueBytes)}`,
    );
  }
  return effectiveLimits;
}

/**
 * Validate the request envelope, authorize nothing here (the caller already loaded policy and
 * authorized the project), normalize submitted input/options, narrow limits and compute the
 * home-scoped request digest. No compiler or storage access happens here.
 */
export function prepareAdmissionRequest(input: PrepareAdmissionInput): PreparedAdmissionRequest {
  const { request, project, homeIdentity } = input;
  if (!isPlainRecord(request)) {
    throw new ArgosV2Error("invalid_request", "admission request must be an object");
  }
  const requestId = validateRequestId(request.requestId);
  if (typeof request.source !== "string") {
    throw new ArgosV2Error("invalid_request", "workflow source must be text");
  }
  if (!isWellFormedUnicode(request.source)) {
    throw new ArgosV2Error("invalid_request", "workflow source is not valid UTF-8 text");
  }
  const continueFrom = validateContinueFrom(request.continueFrom);
  const sourceBytes = encodeUtf8(request.source).byteLength;
  const normalizedOptions = normalizeSubmittedOptions(request.options);
  if (sourceBytes > V2_POLICY_LIMIT_CEILINGS.maxSourceBytes) {
    throw new ArgosV2Error(
      "source_too_large",
      `workflow source is ${String(sourceBytes)} bytes; cap is ${String(V2_POLICY_LIMIT_CEILINGS.maxSourceBytes)}`,
    );
  }
  const normalizedInput = normalizeSubmittedInput(request.input);
  const sourceSha256 = requestSourceDigest(request.source);
  const requestDigest = requestDigestFor({
    homeIdentity,
    sourceSha256,
    projectRoot: project.projectRoot,
    input: normalizedInput.input,
    options: normalizedOptions.submitted,
    ...(continueFrom === undefined ? {} : { continueFrom }),
  });
  return {
    requestId,
    source: request.source,
    sourceSha256,
    projectRoot: project.projectRoot,
    projectMatchedRoot: project.matchedRoot,
    input: normalizedInput.input,
    submittedOptions: normalizedOptions.submitted,
    requestedLimits: normalizedOptions.requestedLimits,
    requireCostCap: normalizedOptions.requireCostCap,
    sourceBytes,
    inputBytes: normalizedInput.bytes,
    ...(continueFrom === undefined ? {} : { continueFrom }),
    requestDigest,
  };
}

function validateContinueFrom(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 128 ||
    value.includes("\0")
  ) {
    throw new ArgosV2Error(
      "invalid_request",
      "continueFrom must be a 1..128 character NUL-free run id",
    );
  }
  return value;
}

/** Authorize the caller's cwd against the loaded policy. */
export function authorizeAdmissionProject(
  policy: V2PolicyValue,
  cwd: unknown,
): ProjectAuthorization {
  if (typeof cwd !== "string") {
    throw new ArgosV2Error("invalid_request", "cwd must be an absolute NUL-free path");
  }
  return authorizeProject(policy, cwd);
}

/** Verify the isolated artifact's source is byte-for-byte the submitted source. */
export function verifyArtifactSource(artifact: ArtifactEnvelope, source: string): void {
  const sourceSha = sha256HexBytes(encodeUtf8(source));
  if (artifact.source.content !== source || artifact.source.sha256 !== sourceSha) {
    throw new ArgosV2Error(
      "digest_mismatch",
      "the isolated artifact source does not match the submitted source bytes",
    );
  }
}

function inputFailure(path: string, detail: string): never {
  throw new ArgosV2Error("invalid_request", `${path}: ${detail}`.slice(0, 500));
}

function validateAgainstDescriptor(value: JsonValue, schema: SchemaDescriptor, path: string): void {
  switch (schema.kind) {
    case "string":
      if (typeof value !== "string") inputFailure(path, "must be a string");
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) inputFailure(path, "must be a finite number");
      return;
    case "boolean":
      if (typeof value !== "boolean") inputFailure(path, "must be a boolean");
      return;
    case "array": {
      if (!Array.isArray(value)) inputFailure(path, "must be an array");
      if (schema.max !== null && value.length > schema.max) {
        inputFailure(path, `array length exceeds ${String(schema.max)}`);
      }
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (item === undefined && index >= value.length) break;
        validateAgainstDescriptor(item as JsonValue, schema.item, `${path}[${String(index)}]`);
      }
      return;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        inputFailure(path, "must be an object");
      }
      const record = value as Record<string, JsonValue>;
      const expected = Object.keys(schema.shape).sort();
      const actual = Object.keys(record);
      const expectedSet = new Set(expected);
      for (const key of actual) {
        if (!expectedSet.has(key)) inputFailure(path, "contains an unexpected property");
      }
      for (const key of expected) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) {
          inputFailure(`${path}.${key}`, "is required");
        }
        const child = schema.shape[key];
        if (child === undefined) continue;
        validateAgainstDescriptor(record[key] as JsonValue, child, `${path}.${key}`);
      }
      return;
    }
  }
}

/** Validate the canonical submitted input against the frozen artifact schema and detach it. */
export function validateAdmissionInput(input: JsonValue, descriptor: unknown): JsonValue {
  const schema = validateSchemaDescriptor(descriptor);
  validateAgainstDescriptor(input, schema, "input");
  try {
    return parseJson(canonicalJson(input, { maxDepth: JSON_MAX_DEPTH }), {
      maxDepth: JSON_MAX_DEPTH,
    });
  } catch {
    throw new ArgosV2Error("invalid_request", "input must be a finite JSON value");
  }
}

/** Build the single `run_admitted` event committed with admission, respecting event limits. */
export function createInitialAdmissionEvent(
  runId: string,
  at: number,
  limits: V2PolicyLimits,
): EventEnvelope {
  if (limits.queuedEvents < 1 + TERMINAL_FAILURE_RESERVE_EVENTS) {
    throw new ArgosV2Error(
      "event_queue_limit",
      "the event queue has no room for the initial event plus its terminal failure reserve",
    );
  }
  const raw = {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "event" as const,
    runId,
    cursor: 1,
    at,
    event: { kind: "run_admitted" as const },
  };
  const event = validateEventEnvelope(raw);
  const bytes = canonicalJsonByteLength(event, { maxDepth: JSON_MAX_DEPTH });
  if (bytes > limits.eventBytes) {
    throw new ArgosV2Error(
      "event_too_large",
      `initial event is ${String(bytes)} bytes; cap is ${String(limits.eventBytes)}`,
    );
  }
  return event;
}
