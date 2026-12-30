/**
 * Trusted supervisor for isolated Argos v2 validation and artifact creation.
 *
 * One call acquires the confinement boundary twice (one fresh single-use channel for the pinned
 * compiler, one for effect-free schema extraction), independently verifies helper-reported digests
 * and the input schema descriptor, and returns a complete frozen artifact envelope. No user source
 * is parsed, compiled or executed in the calling CLI or daemon process, and no v2 home, policy or
 * repository state is read or written.
 */

import type { ArtifactEnvelope } from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import type { SupportedOperation } from "./bridge.js";
import { encodeUtf8, sha256HexBytes } from "../json.js";
import { createArtifactEnvelope, summarizeArtifact, verifyHelperDigests } from "./artifact.js";
import {
  compileWorkflowIsolated,
  extractInputSchemaIsolated,
  resolvePinnedAssets,
} from "./compiler.js";

export { summarizeArtifact };
export type { ArtifactSummary } from "./artifact.js";

export interface WorkflowValidationRequest {
  readonly source: string;
}

export interface WorkflowValidationOptions {
  /** Restrict operations accepted during this validation/compilation phase. */
  readonly supportedOperations?: readonly SupportedOperation[];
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

function normalizeRequest(input: string | WorkflowValidationRequest): string {
  if (typeof input === "string") {
    if (!isWellFormedUnicode(input)) {
      throw new ArgosV2Error("invalid_request", "workflow source is not valid UTF-8 text");
    }
    return input;
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ArgosV2Error("invalid_request", "validation request must be source text or {source}");
  }
  const keys = Object.keys(input).sort();
  if (keys.length !== 1 || keys[0] !== "source") {
    throw new ArgosV2Error("invalid_request", "validation request accepts only the source field");
  }
  if (typeof input.source !== "string") {
    throw new ArgosV2Error("invalid_request", "workflow source must be a string");
  }
  if (!isWellFormedUnicode(input.source)) {
    throw new ArgosV2Error("invalid_request", "workflow source is not valid UTF-8 text");
  }
  return input.source;
}

/**
 * Validate one TypeScript workflow module offline and return its frozen artifact envelope.
 * Both file and stdin validation go through this identical path.
 */
export async function validateWorkflowSource(
  input: string | WorkflowValidationRequest,
  options: WorkflowValidationOptions = {},
): Promise<ArtifactEnvelope> {
  const source = normalizeRequest(input);
  const assets = resolvePinnedAssets();
  const compiled = await compileWorkflowIsolated(assets, source, options);
  const schema = await extractInputSchemaIsolated(assets, compiled.compiled);

  verifyHelperDigests({
    source,
    compiled: compiled.compiled,
    inputSchema: schema.inputSchema,
    helperSourceDigest: compiled.sourceDigest,
    helperCompiledDigest: compiled.compiledDigest,
    helperSchemaDigest: schema.inputSchemaDigest,
    helperSchemaBytes: schema.inputSchemaBytes,
  });
  if (schema.compiledDigest !== compiled.compiledDigest) {
    throw new ArgosV2Error("digest_mismatch", "helper schema reply compiled digest does not match the compiled artifact");
  }
  const actualCompiledDigest = sha256HexBytes(encodeUtf8(compiled.compiled));
  if (actualCompiledDigest !== compiled.compiledDigest) {
    throw new ArgosV2Error("digest_mismatch", "helper compiled digest does not match the compiled artifact");
  }

  return createArtifactEnvelope({
    source,
    compiled: compiled.compiled,
    inputSchema: schema.inputSchema,
    versions: {
      sdk: assets.sdkVersion,
      compiler: assets.compiler.version,
      runtime: schema.runtimeVersion,
    },
    features: {
      agentOptionsCwd: 1,
      agentOptionsTimeoutMs: 1,
      gateOptionsWithComment: 1,
      agentSessions: 1,
    },
  });
}

/** Alias for callers that describe the operation as validation or artifact creation. */
export const validateWorkflow = validateWorkflowSource;
export const createWorkflowArtifact = validateWorkflowSource;
