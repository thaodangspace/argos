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
  ReceiptDocumentFamily,
  type ReceiptDocumentValue,
} from "./documents.js";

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
}): string {
  return canonicalJsonDigest(
    {
      home: input.homeIdentity,
      project: input.projectRoot,
      source: input.sourceSha256,
      input: input.input,
      options: input.options,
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
  return Object.freeze({
    requestId: value.requestId,
    homeIdentity: value.homeIdentity,
    requestDigest: value.requestDigest,
    runId: value.runId,
    rootTaskId: value.rootTaskId,
    artifactDigest: value.artifactDigest,
    createdAt: value.createdAt,
  });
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
