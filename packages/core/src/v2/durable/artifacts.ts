/**
 * Transactional artifact documents for Argos v2 admission.
 *
 * An admitted run's frozen source, compiled artifact, digests, versions and input schema are
 * stored in one durable document keyed by the canonical content digest, inside the same
 * pi-durable commit that writes the run, root task, initial event, index entry and receipt. The
 * source and compiled bytes are bounded by the operator policy's byte ceilings before anything is
 * staged, and an already-present artifact document is verified rather than overwritten.
 */

import type { Tx } from "@earendil-works/pi-durable";

import {
  validateArtifactEnvelope,
  type ArtifactEnvelope,
  type SchemaDescriptor,
} from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import { canonicalJsonByteLength, canonicalJsonDigest, JSON_MAX_DEPTH } from "../json.js";
import { enforceSchemaLimits, type V2PolicyLimits } from "../limits.js";
import {
  ArtifactDocumentFamily,
  emptyArtifactDocSeed,
  type ArtifactDocumentValue,
} from "./documents.js";

/** Canonical SHA-256 over the complete validated artifact envelope. */
export function artifactDigestOf(artifact: ArtifactEnvelope): string {
  return canonicalJsonDigest(artifact, { maxDepth: JSON_MAX_DEPTH });
}

/** Validate an artifact and enforce the operator's (possibly lower) byte and schema ceilings. */
export function validateArtifactForAdmission(
  artifact: unknown,
  limits: V2PolicyLimits,
): ArtifactEnvelope {
  const validated = validateArtifactEnvelope(artifact);
  if (validated.source.bytes > limits.maxSourceBytes) {
    throw new ArgosV2Error(
      "source_too_large",
      `artifact source is ${String(validated.source.bytes)} bytes; cap is ${String(limits.maxSourceBytes)}`,
    );
  }
  if (validated.compiled.bytes > limits.maxFrameBytes) {
    throw new ArgosV2Error(
      "artifact_too_large",
      `compiled artifact is ${String(validated.compiled.bytes)} bytes; cap is ${String(limits.maxFrameBytes)}`,
    );
  }
  enforceSchemaLimits(validated.inputSchema, limits);
  return validated;
}

/** Hydrate and verify one stored artifact document against its content key. */
export function hydrateArtifactDocument(
  value: Readonly<ArtifactDocumentValue>,
  expectedDigest?: string,
): ArtifactEnvelope {
  let artifact: ArtifactEnvelope;
  let digest: string;
  try {
    artifact = validateArtifactEnvelope(value.artifact);
    digest = artifactDigestOf(artifact);
  } catch {
    throw new ArgosV2Error("internal_error", "the stored artifact document is invalid");
  }
  if (value.artifactDigest === "" || digest !== value.artifactDigest) {
    throw new ArgosV2Error("internal_error", "the stored artifact document digest does not match its content");
  }
  if (expectedDigest !== undefined && digest !== expectedDigest) {
    throw new ArgosV2Error("internal_error", "the stored artifact document key does not match its content");
  }
  if (
    value.sourceSha256 !== artifact.source.sha256 ||
    value.compiledSha256 !== artifact.compiled.sha256 ||
    value.inputSchemaDigest !== artifact.inputSchemaDigest
  ) {
    throw new ArgosV2Error("internal_error", "the stored artifact metadata does not match its envelope");
  }
  return artifact;
}

export interface PersistedArtifact {
  readonly artifactDigest: string;
  readonly storedBytes: number;
  readonly existing: boolean;
}

/**
 * Persist (or verify an existing) artifact document inside the caller's commit. The caller must
 * have already validated the artifact and its source bytes; this re-validates to fail closed on
 * any internal call-site mistake before mutating the transaction.
 */
export async function persistArtifactInTx(
  tx: Tx,
  artifact: ArtifactEnvelope,
  limits: V2PolicyLimits,
  now: number,
): Promise<PersistedArtifact> {
  const validated = validateArtifactForAdmission(artifact, limits);
  const digest = artifactDigestOf(validated);
  const storedBytes = canonicalJsonByteLength(validated, { maxDepth: JSON_MAX_DEPTH });
  const doc = await tx.doc(ArtifactDocumentFamily, digest, emptyArtifactDocSeed());
  if (doc.artifactDigest !== "") {
    hydrateArtifactDocument(
      {
        artifactDigest: doc.artifactDigest,
        artifact: doc.artifact,
        sourceSha256: doc.sourceSha256,
        compiledSha256: doc.compiledSha256,
        inputSchemaDigest: doc.inputSchemaDigest,
        storedBytes: doc.storedBytes,
        createdAt: doc.createdAt,
      },
      digest,
    );
    return { artifactDigest: digest, storedBytes: doc.storedBytes, existing: true };
  }
  doc.artifactDigest = digest;
  doc.artifact = validated as unknown as ArtifactDocumentValue["artifact"];
  doc.sourceSha256 = validated.source.sha256;
  doc.compiledSha256 = validated.compiled.sha256;
  doc.inputSchemaDigest = validated.inputSchemaDigest;
  doc.storedBytes = storedBytes;
  doc.createdAt = now;
  return { artifactDigest: digest, storedBytes, existing: false };
}

/** Re-export the schema descriptor type used by admission input validation. */
export type { SchemaDescriptor };
