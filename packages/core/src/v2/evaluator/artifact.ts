/**
 * Frozen workflow artifact construction for Argos v2.
 *
 * The trusted host builds the final artifact envelope from the isolated compiler/schema results,
 * independently recomputing the source/compiled digests and normalizing the input schema through
 * the shared contract validator. No helper-supplied digest is trusted without verification.
 */

import {
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  schemaDigest,
  validateArtifactEnvelope,
  validateSchemaDescriptor,
  type ArtifactEnvelope,
  type ArtifactFeatures,
  type ArtifactVersions,
  type SchemaDescriptor,
} from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import { canonicalJsonByteLength, encodeUtf8, sha256HexBytes } from "../json.js";

export interface CreateArtifactInput {
  readonly source: string;
  readonly compiled: string;
  readonly inputSchema: unknown;
  readonly versions: ArtifactVersions;
  readonly features?: ArtifactFeatures;
}

export interface ArtifactSummary {
  readonly source: { readonly bytes: number; readonly sha256: string };
  readonly compiled: { readonly bytes: number; readonly sha256: string };
  readonly inputSchema: SchemaDescriptor;
  readonly inputSchemaDigest: string;
  readonly versions: ArtifactVersions;
}

/** Build and validate the complete frozen artifact envelope from trusted host inputs. */
export function createArtifactEnvelope(input: CreateArtifactInput): ArtifactEnvelope {
  if (typeof input.source !== "string" || typeof input.compiled !== "string") {
    throw new ArgosV2Error("invalid_artifact", "artifact source and compiled content must be strings");
  }
  const sourceBytes = encodeUtf8(input.source);
  const compiledBytes = encodeUtf8(input.compiled);
  const schema = validateSchemaDescriptor(input.inputSchema);
  const envelope = {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "artifact" as const,
    source: {
      content: input.source,
      bytes: sourceBytes.byteLength,
      sha256: sha256HexBytes(sourceBytes),
    },
    compiled: {
      content: input.compiled,
      bytes: compiledBytes.byteLength,
      sha256: sha256HexBytes(compiledBytes),
    },
    inputSchema: schema,
    inputSchemaDigest: schemaDigest(schema),
    versions: input.versions,
    ...(input.features === undefined ? {} : { features: { ...input.features } }),
  };
  const validated = validateArtifactEnvelope(envelope);
  return Object.freeze({
    ...validated,
    source: Object.freeze({ ...validated.source }),
    compiled: Object.freeze({ ...validated.compiled }),
    versions: Object.freeze({ ...validated.versions }),
    ...(validated.features === undefined
      ? {}
      : { features: Object.freeze({ ...validated.features }) }),
  }) as ArtifactEnvelope;
}

/** Verify that helper-reported digests/schema bytes equal the trusted host's recomputation. */
export function verifyHelperDigests(input: {
  readonly source: string;
  readonly compiled: string;
  readonly inputSchema: unknown;
  readonly helperSourceDigest: string;
  readonly helperCompiledDigest: string;
  readonly helperSchemaDigest: string;
  readonly helperSchemaBytes: number;
}): SchemaDescriptor {
  const sourceDigest = sha256HexBytes(encodeUtf8(input.source));
  if (sourceDigest !== input.helperSourceDigest) {
    throw new ArgosV2Error("digest_mismatch", "helper source digest does not match the submitted source");
  }
  const compiledDigest = sha256HexBytes(encodeUtf8(input.compiled));
  if (compiledDigest !== input.helperCompiledDigest) {
    throw new ArgosV2Error("digest_mismatch", "helper compiled digest does not match the compiled artifact");
  }
  const schema = validateSchemaDescriptor(input.inputSchema);
  const digest = schemaDigest(schema);
  if (digest !== input.helperSchemaDigest) {
    throw new ArgosV2Error("digest_mismatch", "helper input schema digest does not match the schema descriptor");
  }
  const bytes = canonicalJsonByteLength(schema);
  if (bytes !== input.helperSchemaBytes) {
    throw new ArgosV2Error("invalid_schema", "helper input schema byte count does not match the schema descriptor");
  }
  return schema;
}

/** Non-private projection for validation diagnostics (never includes source or compiled bytes). */
export function summarizeArtifact(artifact: ArtifactEnvelope): ArtifactSummary {
  return {
    source: { bytes: artifact.source.bytes, sha256: artifact.source.sha256 },
    compiled: { bytes: artifact.compiled.bytes, sha256: artifact.compiled.sha256 },
    inputSchema: artifact.inputSchema,
    inputSchemaDigest: artifact.inputSchemaDigest,
    versions: artifact.versions,
  };
}
