/**
 * Isolated workflow compiler front for Argos v2.
 *
 * Resolves only the pinned SDK asset and the pinned native TypeScript compiler asset, then invokes
 * the OS-confined helper through the strict private channel. Offline validation and later daemon
 * admission share this same compiler path; the host process never parses or executes untrusted
 * source itself.
 */

import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { V2_CONTRACT_VERSION, V2_PROTOCOL_MAJOR } from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import { runIsolatedHelper, type CompilerConfinementAsset } from "../platform/isolation.js";
import {
  decodeHelperResponseFrame,
  decodeHelperResponseOrThrow,
  encodeHelperRequestFrame,
  type CompileHelperResult,
  type HelperCompileRequest,
  type HelperErrorPayload,
  type HelperSchemaRequest,
  type SchemaHelperResult,
  type SupportedOperation,
} from "./bridge.js";

const SDK_TYPES_BYTES_LIMIT = 128 * 1024;
const SDK_RUNTIME_BYTES_LIMIT = 128 * 1024;
const EXACT_STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

const evaluatorDir = dirname(fileURLToPath(import.meta.url));
const coreDir = resolve(evaluatorDir, "../../..");
const coreManifestPath = join(coreDir, "package.json");
const assetsDir = join(coreDir, "assets", "v2");
const sdkTypesPath = join(assetsDir, "argos-sdk.d.ts");
const sdkRuntimePath = join(assetsDir, "argos-sdk-runtime.js");

/**
 * Derive the pinned SDK/compiler identities from this package's exact dependency pins, so an
 * installed core (or a synthetic release fixture) reports the same versions it actually ships and
 * the durable run identity agrees with the isolated validator.
 */
function pinnedDependencyVersion(dependency: string): string {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(coreManifestPath, "utf8"));
  } catch {
    throw new ArgosV2Error("isolation_unavailable", "the core package manifest is unreadable");
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    throw new ArgosV2Error("isolation_unavailable", "the core package manifest is invalid");
  }
  const rawDependencies = (manifest as { readonly dependencies?: unknown }).dependencies;
  const dependencies =
    typeof rawDependencies === "object" && rawDependencies !== null && !Array.isArray(rawDependencies)
      ? (rawDependencies as Record<string, unknown>)
      : undefined;
  const pin = dependencies?.[dependency];
  if (typeof pin !== "string" || !EXACT_STABLE_VERSION.test(pin)) {
    throw new ArgosV2Error(
      "version_incompatible",
      `the core package pin for ${dependency} is not an exact stable version`,
    );
  }
  return pin;
}

export const PINNED_COMPILER_VERSION = pinnedDependencyVersion("typescript");
export const PINNED_SDK_VERSION = pinnedDependencyVersion("@thaodangspace/argos-sdk");

export interface CompileWorkflowOptions {
  /** Restricted SDK operation set for this compilation phase; omitted permits the full SDK. */
  readonly supportedOperations?: readonly SupportedOperation[];
}

export interface PinnedAssets {
  readonly sdkVersion: string;
  readonly sdkTypes: string;
  readonly sdkRuntime: string;
  readonly compiler: CompilerConfinementAsset;
}

export function isExecutableAsset(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readPinnedAsset(path: string, maxBytes: number, label: string): string {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    throw new ArgosV2Error("isolation_unavailable", `${label} asset is unavailable`);
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > maxBytes) {
    throw new ArgosV2Error("isolation_unavailable", `${label} asset is unavailable or exceeds its cap`);
  }
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    throw new ArgosV2Error("isolation_unavailable", `${label} asset could not be read`);
  }
  if (content.length === 0) {
    throw new ArgosV2Error("isolation_unavailable", `${label} asset is empty`);
  }
  return content;
}

function compilerCandidates(): Array<{ readonly libDir: string; readonly packageDir: string }> {
  const packageName = `@typescript/typescript-${process.platform}-${process.arch}`;
  const roots: string[] = [];
  let current = evaluatorDir;
  for (;;) {
    roots.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const candidates: Array<{ readonly libDir: string; readonly packageDir: string }> = [];
  for (const root of roots) {
    const packageDir = join(root, "node_modules", ...packageName.split("/"));
    if (!existsSync(join(packageDir, "lib", "tsc"))) continue;
    candidates.push({ libDir: join(packageDir, "lib"), packageDir });
  }
  return candidates;
}

export function resolvePinnedCompilerAsset(): CompilerConfinementAsset {
  const candidates = compilerCandidates();
  if (candidates.length === 0) {
    throw new ArgosV2Error(
      "isolation_unavailable",
      `the pinned TypeScript ${process.platform}-${process.arch} compiler asset is unavailable`,
    );
  }
  for (const candidate of candidates) {
    const binary = join(candidate.libDir, "tsc");
    const libDts = join(candidate.libDir, "lib.d.ts");
    if (!isExecutableAsset(binary) || !existsSync(libDts)) {
      throw new ArgosV2Error(
        "isolation_unavailable",
        `the pinned TypeScript ${process.platform}-${process.arch} compiler asset is incomplete`,
      );
    }
    let version: string | undefined;
    try {
      const manifest = JSON.parse(readFileSync(join(candidate.packageDir, "package.json"), "utf8")) as {
        version?: unknown;
      };
      if (typeof manifest.version === "string") version = manifest.version;
    } catch {
      throw new ArgosV2Error("isolation_unavailable", "the compiler platform asset manifest is unreadable");
    }
    if (version !== PINNED_COMPILER_VERSION) {
      throw new ArgosV2Error(
        "version_incompatible",
        `compiler asset version ${String(version ?? "unknown")} does not match pinned ${PINNED_COMPILER_VERSION}`,
      );
    }
    return { libDir: candidate.libDir, binary, version };
  }
  throw new ArgosV2Error("isolation_unavailable", "the pinned TypeScript compiler asset is unavailable");
}

/** Resolve the pinned SDK and compiler assets; never consults project files or tsconfig. */
export function resolvePinnedAssets(): PinnedAssets {
  const sdkTypes = readPinnedAsset(sdkTypesPath, SDK_TYPES_BYTES_LIMIT, "pinned SDK declaration");
  const sdkRuntime = readPinnedAsset(sdkRuntimePath, SDK_RUNTIME_BYTES_LIMIT, "pinned SDK runtime");
  const compiler = resolvePinnedCompilerAsset();
  return {
    sdkVersion: PINNED_SDK_VERSION,
    sdkTypes,
    sdkRuntime,
    compiler,
  };
}

function newChannelId(): string {
  return randomBytes(16).toString("hex");
}

function throwHelperFailure(error: HelperErrorPayload): never {
  throw new ArgosV2Error(error.code, error.message, {
    ...(error.diagnostics === undefined ? {} : { details: { diagnostics: error.diagnostics } }),
  });
}

/** Compile untrusted source inside the OS-confined helper; returns the emitted digest metadata. */
export async function compileWorkflowIsolated(
  assets: PinnedAssets,
  source: string,
  options: CompileWorkflowOptions = {},
): Promise<CompileHelperResult> {
  const channelId = newChannelId();
  const request: HelperCompileRequest = {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "helper_request",
    channelId,
    mode: "compile",
    source,
    sdkTypes: assets.sdkTypes,
    sdkVersion: assets.sdkVersion,
    ...(options.supportedOperations === undefined
      ? {}
      : { supportedOperations: [...options.supportedOperations] }),
  };
  const requestFrame = encodeHelperRequestFrame(request);
  const execution = await runIsolatedHelper({
    mode: "compile",
    requestFrame,
    compiler: assets.compiler,
  });
  const reply = decodeHelperResponseFrame(execution.stdout, { channelId, mode: "compile" });
  if (!reply.ok) throwHelperFailure(reply.error);
  if (reply.mode !== "compile") {
    throw new ArgosV2Error("invalid_frame", "helper returned an unexpected compile result");
  }
  if (reply.result.runtimeVersion !== process.version) {
    throw new ArgosV2Error("version_incompatible", "helper runtime version does not match the host runtime");
  }
  return reply.result;
}

/** Extract and validate the input schema by executing the compiled artifact in the confined VM. */
export async function extractInputSchemaIsolated(
  assets: PinnedAssets,
  compiled: string,
): Promise<SchemaHelperResult> {
  const channelId = newChannelId();
  const request: HelperSchemaRequest = {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "helper_request",
    channelId,
    mode: "schema",
    compiled,
    sdkRuntime: assets.sdkRuntime,
  };
  const requestFrame = encodeHelperRequestFrame(request);
  const execution = await runIsolatedHelper({
    mode: "schema",
    requestFrame,
  });
  const reply = decodeHelperResponseOrThrow(execution.stdout, { channelId, mode: "schema" });
  if (!reply.ok) throwHelperFailure(reply.error);
  if (reply.mode !== "schema") {
    throw new ArgosV2Error("invalid_frame", "helper returned an unexpected schema result");
  }
  if (reply.result.runtimeVersion !== process.version) {
    throw new ArgosV2Error("version_incompatible", "helper runtime version does not match the host runtime");
  }
  return reply.result;
}
