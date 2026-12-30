/**
 * Process-free unit tests for the Phase 6 supervised helper contracts:
 *  - strict single-use helper channel request/response framing,
 *  - frozen artifact construction and independent helper digest verification,
 *  - pinned asset resolution (SDK declaration/runtime and native compiler version).
 *
 * Real helper launches and resource/privacy refusals live in the separate E2E validator suite.
 */

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { canonicalJsonByteLength, decodeJsonFrame, encodeJsonFrame, sha256HexText } from "../../src/v2/json.js";
import {
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  validateArtifactEnvelope,
} from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import {
  HelperCompileRequestSchema,
  decodeHelperResponseFrame,
  decodeHelperResponseOrThrow,
  encodeHelperRequestFrame,
} from "../../src/v2/evaluator/bridge.js";
import {
  createArtifactEnvelope,
  summarizeArtifact,
  verifyHelperDigests,
} from "../../src/v2/evaluator/artifact.js";
import {
  PINNED_COMPILER_VERSION,
  PINNED_SDK_VERSION,
  isExecutableAsset,
  resolvePinnedAssets,
  resolvePinnedCompilerAsset,
} from "../../src/v2/evaluator/compiler.js";
import { interpretManagedChildResult } from "../../src/v2/platform/supervised.js";
import type { ManagedChildResult } from "../../src/v2/platform/helper.js";

const CHANNEL = "0123456789abcdef0123456789abcdef";
const OTHER_CHANNEL = "fedcba9876543210fedcba9876543210";
const SOURCE_SHA = "a".repeat(64);
const COMPILED_SHA = "b".repeat(64);
const SCHEMA_SHA = "c".repeat(64);

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ArgosV2Error);
    expect((error as ArgosV2Error).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

function compileRequest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "helper_request",
    channelId: CHANNEL,
    mode: "compile",
    source: "export default 1;",
    sdkTypes: "export {};",
    sdkVersion: PINNED_SDK_VERSION,
    ...extra,
  };
}

function schemaRequest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "helper_request",
    channelId: CHANNEL,
    mode: "schema",
    compiled: "module.exports = {};",
    sdkRuntime: "() => ({})",
    ...extra,
  };
}

function compileReply(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "helper_response",
    channelId: CHANNEL,
    mode: "compile",
    ok: true,
    result: {
      compiled: "module.exports = {};",
      sourceDigest: SOURCE_SHA,
      compiledDigest: COMPILED_SHA,
      runtimeVersion: "v26.12.1",
    },
    ...extra,
  };
}

function schemaReply(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "helper_response",
    channelId: CHANNEL,
    mode: "schema",
    ok: true,
    result: {
      inputSchema: { kind: "object", shape: { goal: { kind: "string" } } },
      inputSchemaDigest: SCHEMA_SHA,
      inputSchemaBytes: 52,
      compiledDigest: COMPILED_SHA,
      runtimeVersion: "v26.12.1",
    },
    ...extra,
  };
}

function failureReply(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "helper_response",
    channelId: CHANNEL,
    mode: "schema",
    ok: false,
    error: { code: "invalid_schema", message: "input schema descriptor is invalid" },
    ...extra,
  };
}

function frame(value: unknown): Uint8Array {
  return encodeJsonFrame(value, { maxFrameBytes: 1024 * 1024 });
}

describe("strict single-use helper channel", () => {
  it("encodes strict compile/schema requests and rejects unexpected fields", () => {
    const compile = encodeHelperRequestFrame({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "helper_request",
      channelId: CHANNEL,
      mode: "compile",
      source: "export default 1;",
      sdkTypes: "export {};",
      sdkVersion: PINNED_SDK_VERSION,
    });
    expect(compile.byteLength).toBeGreaterThan(4);
    const schema = encodeHelperRequestFrame({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "helper_request",
      channelId: CHANNEL,
      mode: "schema",
      compiled: "module.exports = {};",
      sdkRuntime: "() => ({})",
    });
    expect(schema.byteLength).toBeGreaterThan(4);
    expect(HelperCompileRequestSchema.safeParse(compileRequest()).success).toBe(true);
    expect(HelperCompileRequestSchema.safeParse(compileRequest({ extra: true })).success).toBe(false);
    expect(
      HelperCompileRequestSchema.safeParse(
        compileRequest({ sdkVersion: "2.0.0-rc.1" }),
      ).success,
    ).toBe(false);
    expectCode(
      () =>
        encodeHelperRequestFrame({
          ...compileRequest(),
          protocol: 2,
        } as never),
      "invalid_frame",
    );
    expectCode(
      () =>
        encodeHelperRequestFrame({
          ...schemaRequest(),
          channelId: "not-hex",
        } as never),
      "invalid_frame",
    );
  });

  it("decodes valid compile and schema success replies", () => {
    const compiled = decodeHelperResponseFrame(frame(compileReply()), {
      channelId: CHANNEL,
      mode: "compile",
    });
    expect(compiled).toMatchObject({ ok: true, mode: "compile", channelId: CHANNEL });
    if (!compiled.ok) throw new Error("expected compile success");
    expect(compiled.result.compiledDigest).toBe(COMPILED_SHA);

    const schema = decodeHelperResponseFrame(frame(schemaReply()), {
      channelId: CHANNEL,
      mode: "schema",
    });
    expect(schema).toMatchObject({ ok: true, mode: "schema", channelId: CHANNEL });
    if (!schema.ok) throw new Error("expected schema success");
    if (schema.mode !== "schema") throw new Error("expected schema reply");
    expect(schema.result.inputSchemaBytes).toBe(52);
  });

  it("returns valid helper refusals and converts them to stable errors on demand", () => {
    const reply = decodeHelperResponseFrame(frame(failureReply()), {
      channelId: CHANNEL,
      mode: "schema",
    });
    expect(reply.ok).toBe(false);
    if (reply.ok) throw new Error("expected refusal");
    expect(reply.error).toEqual({ code: "invalid_schema", message: "input schema descriptor is invalid" });
    expectCode(
      () =>
        decodeHelperResponseOrThrow(
          frame(failureReply({ error: { code: "schema_limit", message: "too large", diagnostics: ["d1"] } })),
          { channelId: CHANNEL, mode: "schema" },
        ),
      "schema_limit",
    );
  });

  it("rejects unsolicited, wrong-mode, stale-channel and unknown-code replies", () => {
    expectCode(
      () => decodeHelperResponseFrame(frame(compileReply({ channelId: OTHER_CHANNEL })), { channelId: CHANNEL, mode: "compile" }),
      "invalid_frame",
    );
    expectCode(
      () => decodeHelperResponseFrame(frame(failureReply({ channelId: OTHER_CHANNEL })), { channelId: CHANNEL, mode: "schema" }),
      "invalid_frame",
    );
    expectCode(
      () => decodeHelperResponseFrame(frame(compileReply()), { channelId: CHANNEL, mode: "schema" }),
      "invalid_frame",
    );
    expectCode(
      () =>
        decodeHelperResponseFrame(
          frame(failureReply({ error: { code: "not_a_real_code", message: "x" } })),
          { channelId: CHANNEL, mode: "schema" },
        ),
      "invalid_frame",
    );
    expectCode(
      () =>
        decodeHelperResponseFrame(
          frame(failureReply({ mode: "compile" })),
          { channelId: CHANNEL, mode: "schema" },
        ),
      "invalid_frame",
    );
  });

  it("accepts pre-request frame refusal only with a null channel for frame errors", () => {
    const refused = decodeHelperResponseFrame(
      frame(
        failureReply({
          channelId: null,
          error: { code: "frame_too_large", message: "declared frame exceeds the cap" },
        }),
      ),
      { channelId: CHANNEL, mode: "schema" },
    );
    expect(refused).toMatchObject({ ok: false, channelId: null });
    if (refused.ok) throw new Error("expected refusal");
    expect(refused.error.code).toBe("frame_too_large");
    expectCode(
      () =>
        decodeHelperResponseFrame(
          frame(
            failureReply({
              channelId: null,
              error: { code: "workflow_error", message: "not a frame error" },
            }),
          ),
          { channelId: CHANNEL, mode: "schema" },
        ),
      "invalid_frame",
    );
  });

  it("rejects malformed envelopes, extra fields, trailing bytes and oversized frames", () => {
    expectCode(
      () => decodeHelperResponseFrame(frame(compileReply({ extra: true })), { channelId: CHANNEL, mode: "compile" }),
      "invalid_frame",
    );
    expectCode(
      () => decodeHelperResponseFrame(frame({ ...compileReply(), type: "other" }), { channelId: CHANNEL, mode: "compile" }),
      "invalid_frame",
    );
    expectCode(
      () => decodeHelperResponseFrame(frame(schemaReply({ result: { ...schemaReply()["result"] as object, extra: 1 } })), { channelId: CHANNEL, mode: "schema" }),
      "invalid_frame",
    );
    expectCode(
      () =>
        decodeHelperResponseFrame(
          frame(
            failureReply({
              error: {
                code: "workflow_error",
                message: "x",
                diagnostics: Array.from({ length: 21 }, () => "line"),
              },
            }),
          ),
          { channelId: CHANNEL, mode: "schema" },
        ),
      "invalid_frame",
    );
    const valid = frame(compileReply());
    const trailing = new Uint8Array(valid.byteLength + 1);
    trailing.set(valid);
    trailing[valid.byteLength] = 0;
    expectCode(
      () => decodeHelperResponseFrame(trailing, { channelId: CHANNEL, mode: "compile" }),
      "invalid_frame",
    );
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 1024 * 1024 + 1, false);
    expectCode(
      () => decodeHelperResponseFrame(header, { channelId: CHANNEL, mode: "compile" }),
      "frame_too_large",
    );
    expectCode(
      () => decodeHelperResponseFrame(new Uint8Array(0), { channelId: CHANNEL, mode: "compile" }),
      "invalid_frame",
    );
  });
});

describe("strict channel encoding preserves source bytes and rejects invalid UTF-8/BOM frames", () => {
  it("preserves an exact leading UTF-8 BOM inside request source bytes", () => {
    const source = "\uFEFFexport default 1;\n";
    const raw = Buffer.from(source, "utf8");
    expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const encoded = encodeHelperRequestFrame({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "helper_request",
      channelId: CHANNEL,
      mode: "compile",
      source,
      sdkTypes: "export {};",
      sdkVersion: PINNED_SDK_VERSION,
    });
    const decoded = decodeJsonFrame(encoded, { maxFrameBytes: 1024 * 1024 }) as Record<string, unknown>;
    expect(decoded["source"]).toBe(source);
    expect([...Buffer.from(decoded["source"] as string, "utf8")]).toEqual([...raw]);
  });

  it("rejects invalid UTF-8 and BOM-prefixed helper response frames", () => {
    const invalidUtf8Payload = Buffer.from([0x7b, 0xff, 0x7d]);
    const invalidFrame = new Uint8Array(4 + invalidUtf8Payload.length);
    new DataView(invalidFrame.buffer).setUint32(0, invalidUtf8Payload.length, false);
    invalidFrame.set(invalidUtf8Payload, 4);
    expectCode(
      () => decodeHelperResponseFrame(invalidFrame, { channelId: CHANNEL, mode: "compile" }),
      "invalid_frame",
    );
    const body = Buffer.from(JSON.stringify(compileReply()), "utf8");
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const bomFrame = new Uint8Array(4 + bom.length + body.length);
    new DataView(bomFrame.buffer).setUint32(0, bom.length + body.length, false);
    bomFrame.set(bom, 4);
    bomFrame.set(body, 4 + bom.length);
    expectCode(
      () => decodeHelperResponseFrame(bomFrame, { channelId: CHANNEL, mode: "compile" }),
      "invalid_frame",
    );
  });
});

describe("managed child exit outcome validation", () => {
  function managedResult(overrides: Partial<ManagedChildResult> = {}): ManagedChildResult {
    const stdout = encodeHelperRequestFrame({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "helper_request",
      channelId: CHANNEL,
      mode: "compile",
      source: "export default 1;",
      sdkTypes: "export {};",
      sdkVersion: PINNED_SDK_VERSION,
    });
    return {
      stdout,
      stderr: "",
      stdoutOverflow: false,
      exitCode: 0,
      signal: null,
      timedOut: false,
      spawnError: null,
      wallMs: 1,
      monitor: {
        memoryLimitBytes: 256 * 1024 * 1024,
        sampleIntervalMs: 20,
        samples: 1,
        peakTreeRssBytes: 1024,
        peakTreeCpuMs: 1,
        peakProcessCount: 1,
        memoryLimitTriggered: false,
        cpuLimitMs: null,
      },
      ...overrides,
    };
  }

  function expectIsolationCode(fn: () => unknown, code: string): void {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(ArgosV2Error);
      expect((error as ArgosV2Error).code).toBe(code);
      return;
    }
    throw new Error(`expected ${code}`);
  }

  it("accepts a valid frame only after a clean zero exit", () => {
    const result = managedResult();
    const interpreted = interpretManagedChildResult("compile", result);
    expect(interpreted.mode).toBe("compile");
    expect([...interpreted.stdout]).toEqual([...result.stdout]);
  });

  it("rejects a valid-looking frame followed by non-zero exit or signal", () => {
    expectIsolationCode(() => interpretManagedChildResult("compile", managedResult({ exitCode: 7 })), "helper_exited");
    expectIsolationCode(
      () => interpretManagedChildResult("schema", managedResult({ exitCode: null, signal: "SIGKILL" })),
      "helper_exited",
    );
    expectIsolationCode(
      () => interpretManagedChildResult("compile", managedResult({ exitCode: 1, signal: "SIGTERM" })),
      "helper_exited",
    );
    expectIsolationCode(
      () => interpretManagedChildResult("compile", managedResult({ exitCode: null, signal: null })),
      "helper_exited",
    );
  });

  it("does not expose raw monitor failure or spawn error values", () => {
    const sentinel = `monitor-sentinel-${Date.now()}`;
    try {
      interpretManagedChildResult(
        "compile",
        managedResult({
          monitor: {
            ...managedResult().monitor,
            failure: sentinel,
          },
        }),
      );
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ArgosV2Error);
      expect((error as ArgosV2Error).code).toBe("resource_monitor_unavailable");
      expect((error as ArgosV2Error).message).not.toContain(sentinel);
      expect(JSON.stringify(error)).not.toContain(sentinel);
    }
    expectIsolationCode(
      () =>
        interpretManagedChildResult(
          "compile",
          managedResult({ spawnError: new Error(sentinel), exitCode: null }),
        ),
      "isolation_unavailable",
    );
  });
});

describe("frozen artifact creation and helper digest verification", () => {
  const source = "export default 1;\n";
  const compiled = '"use strict";\nexports.default = 1;\n';
  const schema = { kind: "object", shape: { goal: { kind: "string" } } } as const;
  const versions = { sdk: PINNED_SDK_VERSION, compiler: PINNED_COMPILER_VERSION, runtime: "v26.12.1" } as const;

  it("builds a valid frozen envelope with canonical digests and byte counts", () => {
    const artifact = createArtifactEnvelope({ source, compiled, inputSchema: schema, versions });
    expect(artifact.protocol).toBe(V2_PROTOCOL_MAJOR);
    expect(artifact.version).toBe(V2_CONTRACT_VERSION);
    expect(artifact.type).toBe("artifact");
    expect(artifact.source.content).toBe(source);
    expect(artifact.source.bytes).toBe(Buffer.byteLength(source, "utf8"));
    expect(artifact.compiled.bytes).toBe(Buffer.byteLength(compiled, "utf8"));
    expect(artifact.inputSchemaDigest).toHaveLength(64);
    expect(Object.isFrozen(artifact)).toBe(true);
    expect(Object.isFrozen(artifact.inputSchema)).toBe(true);
    expect(validateArtifactEnvelope(artifact)).toEqual(artifact);
    const summary = summarizeArtifact(artifact);
    expect(summary).not.toHaveProperty("source.content");
    expect(summary).not.toHaveProperty("compiled.content");
    expect(summary.source.sha256).toBe(artifact.source.sha256);
  });

  it("rejects unsupported schema features and mismatched helper digests/bytes", () => {
    expectCode(
      () =>
        createArtifactEnvelope({
          source,
          compiled,
          inputSchema: { kind: "string", hooks: {} },
          versions,
        }),
      "unsupported_schema_feature",
    );
    const digestArgs = {
      source,
      compiled,
      inputSchema: schema,
      helperSourceDigest: artifactDigest(source),
      helperCompiledDigest: artifactDigest(compiled),
      helperSchemaDigest: createArtifactEnvelope({ source, compiled, inputSchema: schema, versions }).inputSchemaDigest,
      helperSchemaBytes: canonicalJsonByteLength(schema),
    };
    expect(verifyHelperDigests(digestArgs).kind).toBe("object");
    expectCode(
      () => verifyHelperDigests({ ...digestArgs, helperSourceDigest: "0".repeat(64) }),
      "digest_mismatch",
    );
    expectCode(
      () => verifyHelperDigests({ ...digestArgs, helperCompiledDigest: "0".repeat(64) }),
      "digest_mismatch",
    );
    expectCode(
      () => verifyHelperDigests({ ...digestArgs, helperSchemaDigest: "0".repeat(64) }),
      "digest_mismatch",
    );
    expectCode(
      () => verifyHelperDigests({ ...digestArgs, helperSchemaBytes: 51 }),
      "invalid_schema",
    );
  });

  it("rejects an over-cap source or compiled content through the artifact contract", () => {
    const big = "a".repeat(262_145);
    expectCode(
      () => createArtifactEnvelope({ source: big, compiled, inputSchema: schema, versions }),
      "source_too_large",
    );
    const bigCompiled = "b".repeat(1024 * 1024 + 1);
    expectCode(
      () => createArtifactEnvelope({ source, compiled: bigCompiled, inputSchema: schema, versions }),
      "artifact_too_large",
    );
  });
});

function artifactDigest(text: string): string {
  return sha256HexText(text);
}

describe("pinned asset resolution", () => {
  it("derives pinned versions from the core package's exact dependency pins", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { readonly dependencies?: Record<string, string> };
    expect(PINNED_SDK_VERSION).toBe(manifest.dependencies?.["@thaodangspace/argos-sdk"]);
    expect(PINNED_COMPILER_VERSION).toBe(manifest.dependencies?.["typescript"]);
    const helper = readFileSync(new URL("../../assets/v2/helper.mjs", import.meta.url), "utf8");
    expect(helper).toContain("version: request.sdkVersion");
  });

  it("resolves the pinned SDK assets, compiler binary and exact versions", () => {
    const assets = resolvePinnedAssets();
    expect(assets.sdkVersion).toBe(PINNED_SDK_VERSION);
    expect(assets.sdkTypes).toContain("export declare function workflow");
    expect(assets.sdkTypes).toContain("export declare const z");
    expect(assets.sdkRuntime).toContain("schemaDescriptorOf");
    expect(assets.compiler.version).toBe(PINNED_COMPILER_VERSION);
    expect(assets.compiler.binary.endsWith("tsc")).toBe(true);
    expect(isExecutableAsset(assets.compiler.binary)).toBe(true);
    const compiler = resolvePinnedCompilerAsset();
    expect(compiler).toEqual(assets.compiler);
  });

  it("resolves without consulting project files", () => {
    // Resolution walks from this core module upward only; the asset paths are inside packages/core.
    const assets = resolvePinnedAssets();
    expect(assets.sdkTypes).toContain("@thaodangspace/argos-sdk");
    expect(assets.compiler.libDir).toContain(`typescript-${process.platform}-${process.arch}`);
  });
});
