/**
 * Home-scoped request receipts and the submitted-payload digest.
 *
 * The digest covers only the submitted source bytes, the canonical real project identity, the
 * canonical submitted input and submitted request options, scoped by the concrete v2 home
 * identity. It deliberately excludes compiler output, SDK/compiler versions and the current
 * policy snapshot, so a retry is compared against the receipt rather than a fresh compile or a
 * policy edit. Receipts are retained for the lifetime of the run (no TTL, no retirement here).
 */

import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";

import { ArgosV2Error } from "../errors.js";
import {
  canonicalJsonDigest,
  JSON_MAX_DEPTH,
  encodeUtf8,
  sha256HexBytes,
  type JsonValue,
} from "../json.js";
import {
  GateReceiptDocumentFamily,
  ReceiptDocumentFamily,
  type GateReceiptDocumentValue,
  type ReceiptDocumentValue,
} from "./documents.js";
import { gateDecisionDigest, validateGateReceiptDocument } from "./gates.js";

export { gateDecisionDigest } from "./gates.js";

/** Digest of the exact submitted source UTF-8 bytes (BOM included). */
export function requestSourceDigest(source: string): string {
  return sha256HexBytes(encodeUtf8(source));
}

/** Composite home-scoped receipt key: `<homeIdentity>:<requestId>`. */
export function receiptKey(homeIdentity: string, requestId: string): string {
  return `${homeIdentity}:${requestId}`;
}

/** Canonical home-scoped digest of the submitted request payload. */
export function requestDigestFor(input: {
  readonly homeIdentity: string;
  readonly sourceSha256: string;
  readonly projectRoot: string;
  readonly input: JsonValue;
  readonly options: JsonValue;
  readonly continueFrom?: string;
}): string {
  return canonicalJsonDigest(
    {
      home: input.homeIdentity,
      project: input.projectRoot,
      source: input.sourceSha256,
      input: input.input,
      options: input.options,
      // Omitted for legacy payloads so their persisted receipt digests verify unchanged.
      ...(input.continueFrom === undefined ? {} : { continueFrom: input.continueFrom }),
    },
    { maxDepth: JSON_MAX_DEPTH },
  );
}

/** Whether a stored receipt belongs to this home and this exact submitted payload. */
export function receiptMatches(
  receipt: Readonly<ReceiptDocumentValue>,
  homeIdentity: string,
  requestDigest: string,
): boolean {
  return receipt.homeIdentity === homeIdentity && receipt.requestDigest === requestDigest;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function invalidReceipt(message: string): never {
  throw new ArgosV2Error("invalid_run_state", `stored request receipt is invalid: ${message}`);
}

function boundedString(value: unknown, label: string, max: number): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    value.includes("\0")
  ) {
    invalidReceipt(`${label} must be a bounded NUL-free string`);
  }
  return value;
}

function digestString(value: unknown, label: string): string {
  const digest = boundedString(value, label, 64);
  if (!/^[0-9a-f]{64}$/u.test(digest)) invalidReceipt(`${label} is invalid`);
  return digest;
}

/** Validate one stored request receipt and its home/request identity. */
export function validateReceiptDocument(
  raw: unknown,
  expected: { readonly requestId?: string; readonly homeIdentity?: string } = {},
): ReceiptDocumentValue {
  if (!isPlainRecord(raw)) invalidReceipt("document must be an object");
  const requestId = boundedString(raw["requestId"], "requestId", 128);
  if (expected.requestId !== undefined && requestId !== expected.requestId) {
    invalidReceipt("requestId mismatch");
  }
  const homeIdentity = boundedString(raw["homeIdentity"], "homeIdentity", 128);
  if (expected.homeIdentity !== undefined && homeIdentity !== expected.homeIdentity) {
    invalidReceipt("homeIdentity mismatch");
  }
  const requestDigest = digestString(raw["requestDigest"], "requestDigest");
  const runId = boundedString(raw["runId"], "runId", 128);
  const rootTaskId = boundedString(raw["rootTaskId"], "rootTaskId", 64);
  if (!/^[0-9]{1,20}$/u.test(rootTaskId) || Number(rootTaskId) <= 0) {
    invalidReceipt("rootTaskId is invalid");
  }
  const artifactDigest = digestString(raw["artifactDigest"], "artifactDigest");
  const createdAt = raw["createdAt"];
  if (
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt) ||
    !Number.isInteger(createdAt) ||
    createdAt < 0
  ) {
    invalidReceipt("createdAt must be a non-negative integer");
  }
  return {
    requestId,
    homeIdentity,
    requestDigest,
    runId,
    rootTaskId,
    artifactDigest,
    createdAt,
  };
}

/** Cross-check a receipt against the trusted run document and frozen artifact source digest. */
export function verifyReceiptTrustedRecord(input: {
  readonly receipt: Readonly<ReceiptDocumentValue>;
  readonly run: {
    readonly runId: string;
    readonly rootTaskId: string;
    readonly requestId: string;
    readonly requestDigest: string;
    readonly homeIdentity: string;
    readonly artifactDigest: string;
    readonly projectRoot: string;
    readonly input: JsonValue;
    readonly submittedOptions: JsonValue;
    readonly continueFrom?: string;
  };
  readonly sourceSha256: string;
}): void {
  const { receipt, run } = input;
  if (
    receipt.runId !== run.runId ||
    receipt.rootTaskId !== run.rootTaskId ||
    receipt.requestId !== run.requestId ||
    receipt.homeIdentity !== run.homeIdentity ||
    receipt.artifactDigest !== run.artifactDigest
  ) {
    invalidReceipt("receipt identity does not match the trusted run record");
  }
  if (
    typeof run.projectRoot !== "string" ||
    !run.projectRoot.startsWith("/") ||
    !/^[0-9a-f]{64}$/u.test(input.sourceSha256)
  ) {
    invalidReceipt("trusted run record or artifact source digest is invalid");
  }
  let recomputed: string;
  try {
    recomputed = requestDigestFor({
      homeIdentity: receipt.homeIdentity,
      sourceSha256: input.sourceSha256,
      projectRoot: run.projectRoot,
      input: run.input,
      options: run.submittedOptions,
      ...(run.continueFrom === undefined ? {} : { continueFrom: run.continueFrom }),
    });
  } catch {
    invalidReceipt("trusted run record payload cannot be digest-checked");
  }
  if (recomputed !== receipt.requestDigest || recomputed !== run.requestDigest) {
    invalidReceipt("receipt payload digest does not match the trusted run record");
  }
}

/** Read the current home-scoped receipt snapshot; an absent/seed receipt reads as undefined. */
export async function readReceiptSnapshot(
  harness: Harness,
  context: Context,
  homeIdentity: string,
  requestId: string,
): Promise<ReceiptDocumentValue | undefined> {
  const value = await harness.snapshot(
    ReceiptDocumentFamily,
    receiptKey(homeIdentity, requestId),
    context,
  );
  if (value === undefined || value.runId === "") return undefined;
  return Object.freeze(
    validateReceiptDocument(value as unknown, { requestId, homeIdentity }),
  );
}

/** Extract a clean receipt snapshot from a transaction draft (or throw on impossible state). */
export function copyReceipt(value: Readonly<ReceiptDocumentValue>): ReceiptDocumentValue {
  return {
    requestId: value.requestId,
    homeIdentity: value.homeIdentity,
    requestDigest: value.requestDigest,
    runId: value.runId,
    rootTaskId: value.rootTaskId,
    artifactDigest: value.artifactDigest,
    createdAt: value.createdAt,
  };
}

/** Assert a receipt payload matches; used both before and inside the creation commit. */
export function assertReceiptPayload(
  receipt: Readonly<ReceiptDocumentValue>,
  homeIdentity: string,
  requestDigest: string,
): void {
  if (!receiptMatches(receipt, homeIdentity, requestDigest)) {
    throw new ArgosV2Error(
      "request_conflict",
      "the request id was already admitted with a different submitted payload",
    );
  }
}


// ------------------------------------------------------------------ gate decision receipts

/** Composite home-scoped gate-decision receipt key: `<homeIdentity>:gate:<requestId>`. */
export function gateReceiptKey(homeIdentity: string, requestId: string): string {
  return `${homeIdentity}:gate:${requestId}`;
}

export function copyGateReceipt(value: Readonly<GateReceiptDocumentValue>): GateReceiptDocumentValue {
  return {
    requestId: value.requestId,
    homeIdentity: value.homeIdentity,
    requestDigest: value.requestDigest,
    runId: value.runId,
    gateId: value.gateId,
    operationKey: value.operationKey,
    decision: value.decision,
    comment: value.comment,
    decidedBy: value.decidedBy,
    decidedVia: value.decidedVia,
    decidedAt: value.decidedAt,
    createdAt: value.createdAt,
  };
}

export async function readGateReceiptSnapshot(
  harness: Harness,
  context: Context,
  homeIdentity: string,
  requestId: string,
): Promise<GateReceiptDocumentValue | undefined> {
  const value = await harness.snapshot(
    GateReceiptDocumentFamily,
    gateReceiptKey(homeIdentity, requestId),
    context,
  );
  if (value === undefined || value.requestId === "") return undefined;
  const validated = validateGateReceiptDocument(value as unknown, {
    requestId,
    homeIdentity,
  });
  return copyGateReceipt(validated);
}
