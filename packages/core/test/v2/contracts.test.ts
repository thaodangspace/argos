/**
 * Independent daemon-side contract tests for Argos v2.
 *
 * These fixtures are the same facts as the SDK's `contract.test.ts` (review schema, input, nested
 * results, gate choices and command shapes), but every validation here runs through the core's
 * own canonical JSON, schema and envelope validators — no SDK code is imported. Both sides must
 * agree on bytes, digests, ceilings, unknown fields and refusal codes.
 */

import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import {
  ArtifactEnvelopeSchema,
  CommandEnvelopeSchema,
  EventEnvelopeSchema,
  ResultEnvelopeSchema,
  RpcRequestEnvelopeSchema,
  RpcResponseEnvelopeSchema,
  RunStateEnvelopeSchema,
  V2_CONTRACT_VERSION,
  V2_LIMITS,
  V2_PROTOCOL_MAJOR,
  operationKey,
  schemaDigest,
  validateArtifactEnvelope,
  validateCommandEnvelope,
  validateEventEnvelope,
  validateEventSequence,
  validateResultEnvelope,
  validateRpcEnvelope,
  validateRpcRequestEnvelope,
  validateRpcResponseEnvelope,
  validateRunStateEnvelope,
  validateSchemaDescriptor,
} from "../../src/v2/contracts.js";
import { ArgosV2Error, V2_ERROR_CODES } from "../../src/v2/errors.js";
import {
  DEFAULT_MAX_FRAME_BYTES,
  JSON_MAX_DEPTH,
  canonicalJson,
  canonicalJsonByteLength,
  canonicalJsonBytes,
  canonicalJsonDigest,
  decodeJsonFrame,
  encodeJsonFrame,
  parseJson,
  sha256HexText,
  validateJsonValue,
} from "../../src/v2/json.js";

// ------------------------------------------------------------------ shared fixtures (same as SDK)

const PLAN_SCHEMA_DESCRIPTOR = {
  kind: "object",
  shape: {
    areas: {
      kind: "array",
      item: { kind: "string" },
      max: 12,
    },
  },
} as const;

const INPUT_SCHEMA_DESCRIPTOR = {
  kind: "object",
  shape: { goal: { kind: "string" } },
} as const;

const REVIEWER_SCHEMA_DESCRIPTOR = {
  kind: "object",
  shape: {
    blocked: { kind: "boolean" },
    summary: { kind: "string" },
  },
} as const;

const WIRE_INPUT = { goal: "Review the login flow" } as const;
const WIRE_PLAN = { areas: ["auth", "session", "error handling"] } as const;
const WIRE_REVIEW = { blocked: true, summary: "session fixation risk" } as const;
const WIRE_GATE_CHOICES = ["accept", "reject"] as const;

const PLAN_SCHEMA_DIGEST = schemaDigest(validateSchemaDescriptor(PLAN_SCHEMA_DESCRIPTOR));
const INPUT_SCHEMA_DIGEST = schemaDigest(validateSchemaDescriptor(INPUT_SCHEMA_DESCRIPTOR));
const REVIEWER_SCHEMA_DIGEST = schemaDigest(validateSchemaDescriptor(REVIEWER_SCHEMA_DESCRIPTOR));

function expectCode(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  if (thrown === undefined) throw new Error(`expected an ArgosV2Error with code ${code}`);
  expect(thrown).toBeInstanceOf(ArgosV2Error);
  expect((thrown as ArgosV2Error).code).toBe(code);
}

function makeJsonValueWithBytes(targetBytes: number): { readonly pad: string } {
  if (!Number.isInteger(targetBytes) || targetBytes < 10) throw new Error("target too small");
  const overhead = Buffer.byteLength(JSON.stringify({ pad: "" }), "utf8");
  const value = { pad: "x".repeat(targetBytes - overhead) };
  expect(Buffer.byteLength(JSON.stringify(value), "utf8")).toBe(targetBytes);
  expect(canonicalJsonByteLength(value)).toBe(targetBytes);
  return value;
}

function makeSchemaOfDepth(depth: number): Record<string, unknown> {
  let schema: Record<string, unknown> = { kind: "boolean" };
  for (let level = 1; level < depth; level += 1) {
    schema = { kind: "array", item: schema, max: null };
  }
  return schema;
}

function makeWideSchema(nodes: number): Record<string, unknown> {
  const shape: Record<string, unknown> = {};
  for (let index = 0; index < nodes - 1; index += 1) shape[`k${String(index)}`] = { kind: "boolean" };
  return { kind: "object", shape };
}

function makeSchemaWithBytes(targetBytes: number): Record<string, unknown> {
  const child = JSON.stringify({ kind: "boolean" });
  const fixed =
    Buffer.byteLength('{"kind":"object","shape":{', "utf8") +
    2 +
    1 +
    Buffer.byteLength(child, "utf8") +
    Buffer.byteLength("}}", "utf8");
  const keyLength = targetBytes - fixed;
  if (keyLength < 1) throw new Error("target schema bytes too small");
  const key = "k".repeat(keyLength);
  const descriptor = { kind: "object", shape: { [key]: { kind: "boolean" } } };
  expect(canonicalJsonByteLength(descriptor)).toBe(targetBytes);
  return descriptor;
}

function nestedArrays(levels: number): unknown {
  let value: unknown = "leaf";
  for (let index = 0; index < levels; index += 1) value = [value];
  return value;
}

function agentArgsWithBytes(targetBytes: number): { readonly role: string; readonly prompt: string } {
  const role = "planner";
  const overheadBytes = canonicalJsonByteLength({ role, prompt: "" });
  const prompt = "x".repeat(targetBytes - overheadBytes);
  const args = { role, prompt };
  expect(canonicalJsonByteLength(args)).toBe(targetBytes);
  return args;
}

// ------------------------------------------------------------------ canonical JSON

describe("canonical finite JSON and framing", () => {
  it("encodes UTF-8 with sorted object keys and preserved array order", () => {
    const value = { b: 1, a: { d: [3, 1, 2], c: true } };
    expect(canonicalJson(value)).toBe('{"a":{"c":true,"d":[3,1,2]},"b":1}');
    expect(canonicalJsonDigest(value)).toBe(
      "dc4ed0113e4ceb986bc90fd2919f1544dfca831c335f6f8c8b2dea9298ea203d",
    );
    // Insertion order of the source object never changes the canonical bytes.
    expect(canonicalJson({ a: { c: true, d: [3, 1, 2] }, b: 1 })).toBe(canonicalJson(value));
    const bytes = canonicalJsonBytes({ text: "é" });
    expect(bytes.byteLength).toBe(Buffer.byteLength('{"text":"é"}', "utf8"));
    expect(new TextDecoder().decode(bytes)).toBe('{"text":"é"}');
    expect(canonicalJson(-0)).toBe("0");
    expect(canonicalJson({ n: 1.5, t: true, z: null })).toBe('{"n":1.5,"t":true,"z":null}');
  });

  it("round-trips canonical schema and nested JSON through parse/encode/decode", () => {
    const schema = validateSchemaDescriptor(PLAN_SCHEMA_DESCRIPTOR);
    const schemaText = canonicalJson(schema);
    expect(schemaDigest(validateSchemaDescriptor(parseJson(schemaText)))).toBe(PLAN_SCHEMA_DIGEST);
    expect(PLAN_SCHEMA_DIGEST).toBe(
      "2325b9a6e2abcdcab916107d5293c57808e86c95a15517aef7d742d70c80270e",
    );
    expect(INPUT_SCHEMA_DIGEST).toBe(
      "097bc7ab2b49cc30fa37d3d88da82ce7667f9b68bc0c362a704709d9937539b6",
    );
    expect(REVIEWER_SCHEMA_DIGEST).toBe(schemaDigest(validateSchemaDescriptor(REVIEWER_SCHEMA_DESCRIPTOR)));

    const nested = { input: WIRE_INPUT, plan: WIRE_PLAN, review: WIRE_REVIEW, choices: WIRE_GATE_CHOICES };
    const encoded = canonicalJsonBytes(nested);
    const parsed = parseJson(new TextDecoder().decode(encoded));
    expect(parsed).toEqual(nested);
    expect(canonicalJson(parsed)).toBe(canonicalJson(nested));

    const frame = encodeJsonFrame(nested);
    expect(frame.byteLength).toBe(4 + canonicalJsonByteLength(nested));
    expect(decodeJsonFrame(frame)).toEqual(nested);
  });

  it("rejects non-finite numbers, non-JSON values, cycles and excess depth", () => {
    expectCode(() => canonicalJson(Number.POSITIVE_INFINITY), "non_finite_number");
    expectCode(() => canonicalJson({ n: Number.NaN }), "non_finite_number");
    expectCode(() => canonicalJson({ n: Number.NEGATIVE_INFINITY }), "non_finite_number");
    expectCode(() => canonicalJson({ bad: undefined }), "non_json_value");
    expectCode(() => canonicalJson({ bad: () => 1 }), "non_json_value");
    expectCode(() => canonicalJson({ bad: 1n }), "non_json_value");
    expectCode(() => canonicalJson({ bad: Symbol("x") }), "non_json_value");
    expectCode(() => canonicalJson(new Date(0)), "non_json_value");
    const getter = {};
    Object.defineProperty(getter, "value", { enumerable: true, get: () => 1 });
    expectCode(() => canonicalJson(getter), "non_json_value");

    const cyclicObject: Record<string, unknown> = {};
    cyclicObject["self"] = cyclicObject;
    expectCode(() => canonicalJson(cyclicObject), "cycle_detected");
    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);
    expectCode(() => canonicalJson(cyclicArray), "cycle_detected");

    expect(canonicalJson(nestedArrays(JSON_MAX_DEPTH))).toHaveLength(JSON_MAX_DEPTH * 2 + 6);
    expectCode(() => canonicalJson(nestedArrays(JSON_MAX_DEPTH + 1)), "depth_exceeded");
  });

  it("enforces the 64 KiB JSON value cap exactly, never truncating", () => {
    const atCap = makeJsonValueWithBytes(V2_LIMITS.maxJsonValueBytes);
    expect(validateJsonValue(atCap, { maxBytes: V2_LIMITS.maxJsonValueBytes })).toEqual(atCap);
    const overCap = makeJsonValueWithBytes(V2_LIMITS.maxJsonValueBytes + 1);
    expectCode(
      () => validateJsonValue(overCap, { maxBytes: V2_LIMITS.maxJsonValueBytes }),
      "json_too_large",
    );
    expect(canonicalJson(overCap).length).toBeGreaterThan(V2_LIMITS.maxJsonValueBytes);
  });

  it("enforces the 1 MiB frame cap exactly and rejects malformed frames", () => {
    expect(DEFAULT_MAX_FRAME_BYTES).toBe(V2_LIMITS.maxFrameBytes);
    const atCap = makeJsonValueWithBytes(V2_LIMITS.maxFrameBytes);
    const frame = encodeJsonFrame(atCap);
    expect(frame.byteLength).toBe(4 + V2_LIMITS.maxFrameBytes);
    expect(decodeJsonFrame(frame)).toEqual(atCap);
    const overCap = makeJsonValueWithBytes(V2_LIMITS.maxFrameBytes + 1);
    expectCode(() => encodeJsonFrame(overCap), "frame_too_large");

    // A header declaring cap+1 is refused before any payload is buffered.
    const hostileHeader = new Uint8Array(4);
    new DataView(hostileHeader.buffer).setUint32(0, V2_LIMITS.maxFrameBytes + 1, false);
    expectCode(() => decodeJsonFrame(hostileHeader), "frame_too_large");

    expectCode(() => decodeJsonFrame(new Uint8Array(3)), "invalid_frame");
    const wrongLength = encodeJsonFrame({ ok: true });
    wrongLength[3] = (wrongLength[3] as number) + 1;
    expectCode(() => decodeJsonFrame(wrongLength), "invalid_frame");
    const badUtf8 = new Uint8Array([0, 0, 0, 4, 0xff, 0xfe, 0xfd, 0x80]);
    expectCode(() => decodeJsonFrame(badUtf8), "invalid_frame");
    const badJson = new Uint8Array([0, 0, 0, 1, 0x7b]);
    expectCode(() => decodeJsonFrame(badJson), "invalid_json");
    expectCode(() => parseJson("{"), "invalid_json");
  });
});

// ------------------------------------------------------------------ schema subset and digest

describe("schema descriptor subset and digest", () => {
  it("normalizes sorted shape keys and computes a stable schema digest", () => {
    const reordered = {
      kind: "object",
      shape: {
        areas: { max: 12, item: { kind: "string" }, kind: "array" },
      },
    };
    const normalized = validateSchemaDescriptor(reordered);
    expect(normalized).toEqual(validateSchemaDescriptor(PLAN_SCHEMA_DESCRIPTOR));
    expect(Object.keys((normalized as { shape: Record<string, unknown> }).shape)).toEqual(["areas"]);
    expect(schemaDigest(normalized)).toBe(PLAN_SCHEMA_DIGEST);
    expect(schemaDigest(validateSchemaDescriptor(INPUT_SCHEMA_DESCRIPTOR))).toBe(INPUT_SCHEMA_DIGEST);
    expect(validateSchemaDescriptor({ kind: "number" })).toEqual({ kind: "number" });
  });

  it("rejects hooks, transforms and unknown fields", () => {
    expectCode(
      () => validateSchemaDescriptor({ kind: "string", hooks: { beforeParse() {} } }),
      "unsupported_schema_feature",
    );
    expectCode(
      () => validateSchemaDescriptor({ kind: "string", transform: (value: unknown) => value }),
      "unsupported_schema_feature",
    );
    expectCode(
      () => validateSchemaDescriptor({ kind: "string", refine: () => true }),
      "unsupported_schema_feature",
    );
    expectCode(
      () =>
        validateSchemaDescriptor({
          kind: "array",
          item: { kind: "string" },
          max: null,
          check: () => true,
        }),
      "unsupported_schema_feature",
    );
    expectCode(
      () =>
        validateSchemaDescriptor({
          kind: "object",
          shape: { a: { kind: "string", transform: () => "x" } },
        }),
      "unsupported_schema_feature",
    );
    expectCode(() => validateSchemaDescriptor({ kind: "model" }), "unsupported_schema_feature");
    expectCode(() => validateSchemaDescriptor({ kind: "array" }), "invalid_schema");
    expectCode(
      () => validateSchemaDescriptor({ kind: "array", item: { kind: "string" }, max: 1.5 }),
      "invalid_schema",
    );
    expectCode(
      () =>
        validateSchemaDescriptor({
          kind: "object",
          shape: { a: () => "hook" },
        }),
      "invalid_schema",
    );
    const cyclic: Record<string, unknown> = { kind: "array", item: null, max: null };
    cyclic["item"] = cyclic;
    expectCode(() => validateSchemaDescriptor(cyclic), "invalid_schema");
    const shape: Record<string, unknown> = {};
    shape["self"] = shape;
    expectCode(() => validateSchemaDescriptor({ kind: "object", shape }), "invalid_schema");
  });

  it("enforces schema depth, node and byte ceilings at the boundary and +1", () => {
    expect(validateSchemaDescriptor(makeSchemaOfDepth(V2_LIMITS.schemaDepth))).toBeDefined();
    expectCode(() => validateSchemaDescriptor(makeSchemaOfDepth(V2_LIMITS.schemaDepth + 1)), "schema_limit");

    expect(validateSchemaDescriptor(makeWideSchema(V2_LIMITS.schemaNodes))).toBeDefined();
    expectCode(() => validateSchemaDescriptor(makeWideSchema(V2_LIMITS.schemaNodes + 1)), "schema_limit");

    expect(validateSchemaDescriptor(makeSchemaWithBytes(V2_LIMITS.schemaBytes))).toBeDefined();
    expectCode(
      () => validateSchemaDescriptor(makeSchemaWithBytes(V2_LIMITS.schemaBytes + 1)),
      "schema_limit",
    );
  });
});

// ------------------------------------------------------------------ command envelopes

function makeAgentCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const args = { role: "planner", prompt: WIRE_INPUT.goal };
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "command",
    invocationId: "invocation-1",
    runId: "run-1",
    branchPath: "",
    ordinal: 0,
    kind: "agent",
    args,
    schema: PLAN_SCHEMA_DESCRIPTOR,
    argDigest: canonicalJsonDigest(args),
    schemaDigest: PLAN_SCHEMA_DIGEST,
    branchCount: null,
    concurrency: null,
    ...overrides,
  };
}

function makeGateCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const args = { question: "Accept the reported risks?", choices: [...WIRE_GATE_CHOICES] };
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "command",
    invocationId: "invocation-1",
    runId: "run-1",
    branchPath: "",
    ordinal: 2,
    kind: "gate",
    args,
    schema: null,
    argDigest: canonicalJsonDigest(args),
    schemaDigest: null,
    branchCount: null,
    concurrency: null,
    ...overrides,
  };
}

function makeParallelCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const args = { items: [...WIRE_PLAN.areas], concurrency: 3 };
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "command",
    invocationId: "invocation-1",
    runId: "run-1",
    branchPath: "",
    ordinal: 1,
    kind: "parallel",
    args,
    schema: null,
    argDigest: canonicalJsonDigest(args),
    schemaDigest: null,
    branchCount: WIRE_PLAN.areas.length,
    concurrency: 3,
    ...overrides,
  };
}

function makeSleepCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const args = { ms: 30_000 };
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "command",
    invocationId: "invocation-1",
    runId: "run-1",
    branchPath: "1.0/0.1",
    ordinal: 0,
    kind: "sleep",
    args,
    schema: null,
    argDigest: canonicalJsonDigest(args),
    schemaDigest: null,
    branchCount: null,
    concurrency: null,
    ...overrides,
  };
}

describe("command envelopes", () => {
  it("accepts the review workflow's agent, parallel, gate and sleep commands", () => {
    const agent = validateCommandEnvelope(makeAgentCommand());
    expect(agent.kind).toBe("agent");
    if (agent.kind === "agent") {
      expect(agent.schema).toEqual(validateSchemaDescriptor(PLAN_SCHEMA_DESCRIPTOR));
      expect(agent.schemaDigest).toBe(PLAN_SCHEMA_DIGEST);
      expect(operationKey(agent)).toBe("run-1::0");
    }
    const parallel = validateCommandEnvelope(makeParallelCommand());
    expect(parallel.kind).toBe("parallel");
    expect(operationKey(parallel)).toBe("run-1::1");
    const gate = validateCommandEnvelope(makeGateCommand());
    expect(gate.kind).toBe("gate");
    if (gate.kind === "gate") expect(gate.args.choices).toEqual([...WIRE_GATE_CHOICES]);
    const sleep = validateCommandEnvelope(makeSleepCommand());
    expect(sleep.kind).toBe("sleep");
    if (sleep.kind === "sleep") expect(sleep.args.ms).toBe(30_000);
  });

  it("rejects wrong protocol/version, unknown fields and digest mismatch", () => {
    expectCode(() => validateCommandEnvelope(makeAgentCommand({ protocol: 2 })), "invalid_command");
    expectCode(() => validateCommandEnvelope(makeAgentCommand({ version: 2 })), "invalid_command");
    expectCode(
      () => validateCommandEnvelope(makeAgentCommand({ extra: true })),
      "invalid_command",
    );
    expectCode(
      () => validateCommandEnvelope(makeAgentCommand({ argDigest: "0".repeat(64) })),
      "digest_mismatch",
    );
    expectCode(
      () => validateCommandEnvelope(makeAgentCommand({ schemaDigest: "0".repeat(64) })),
      "digest_mismatch",
    );
    expectCode(
      () => validateCommandEnvelope(makeAgentCommand({ schema: { kind: "string", hooks: {} } })),
      "unsupported_schema_feature",
    );
    expectCode(
      () =>
        validateCommandEnvelope(
          makeParallelCommand({ branchCount: 2, branchPath: "1.0" }),
        ),
      "invalid_command",
    );
    expectCode(
      () => validateCommandEnvelope(makeParallelCommand({ concurrency: 2 })),
      "invalid_command",
    );
    const tooMany = Array.from({ length: V2_LIMITS.maxFanout + 1 }, (_, index) => `item-${String(index)}`);
    expectCode(
      () =>
        validateCommandEnvelope(
          makeParallelCommand({
            args: { items: tooMany, concurrency: 3 },
            argDigest: canonicalJsonDigest({ items: tooMany, concurrency: 3 }),
            branchCount: tooMany.length,
          }),
        ),
      "invalid_command",
    );
    expectCode(
      () =>
        validateCommandEnvelope(
          makeGateCommand({
            args: { question: "q", choices: [] },
            argDigest: canonicalJsonDigest({ question: "q", choices: [] }),
          }),
        ),
      "invalid_command",
    );
    expectCode(
      () => validateCommandEnvelope(makeAgentCommand({ kind: "unknown" })),
      "invalid_command",
    );
    expect(CommandEnvelopeSchema.safeParse(makeAgentCommand()).success).toBe(true);
  });

  it("enforces the JSON argument cap at the boundary and +1", () => {
    const atCap = agentArgsWithBytes(V2_LIMITS.maxJsonValueBytes);
    const valid = makeAgentCommand({
      args: atCap,
      argDigest: canonicalJsonDigest(atCap),
    });
    expect(validateCommandEnvelope(valid).kind).toBe("agent");
    const overCap = agentArgsWithBytes(V2_LIMITS.maxJsonValueBytes + 1);
    expectCode(
      () =>
        validateCommandEnvelope(
          makeAgentCommand({ args: overCap, argDigest: canonicalJsonDigest(overCap) }),
        ),
      "json_too_large",
    );
  });
});

// ------------------------------------------------------------------ result envelopes

function makeSettledResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "result",
    invocationId: "invocation-1",
    runId: "run-1",
    branchPath: "",
    ordinal: 0,
    kind: "agent",
    argDigest: canonicalJsonDigest({ role: "planner", prompt: WIRE_INPUT.goal }),
    schemaDigest: PLAN_SCHEMA_DIGEST,
    status: "settled",
    value: WIRE_PLAN,
    ...overrides,
  };
}

function makeFailedResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "result",
    invocationId: "invocation-1",
    runId: "run-1",
    branchPath: "1.1",
    ordinal: 0,
    kind: "agent",
    argDigest: canonicalJsonDigest({ role: "reviewer", prompt: "Review session" }),
    schemaDigest: REVIEWER_SCHEMA_DIGEST,
    status: "failed",
    failure: { code: "step_failed", message: "boom" },
    ...overrides,
  };
}

describe("result envelopes", () => {
  it("accepts settled agent and gate results and failed results", () => {
    const settled = validateResultEnvelope(makeSettledResult());
    expect(settled.status).toBe("settled");
    if (settled.status === "settled") expect(settled.value).toEqual(WIRE_PLAN);
    const gate = validateResultEnvelope(
      makeSettledResult({
        kind: "gate",
        schemaDigest: null,
        ordinal: 2,
        value: "accept",
      }),
    );
    expect(gate.status === "settled" && gate.value).toBe("accept");
    const failed = validateResultEnvelope(makeFailedResult());
    expect(failed.status).toBe("failed");
    if (failed.status === "failed") {
      expect(failed.failure.code).toBe("step_failed");
      expect(failed.failure.message).toBe("boom");
    }
    expect(ResultEnvelopeSchema.safeParse(makeSettledResult()).success).toBe(true);
  });

  it("rejects schemaDigest inconsistency, unknown fields and unstable failures", () => {
    expectCode(
      () => validateResultEnvelope(makeSettledResult({ schemaDigest: null })),
      "invalid_result",
    );
    expectCode(
      () => validateResultEnvelope(makeSettledResult({ kind: "gate", schemaDigest: PLAN_SCHEMA_DIGEST })),
      "invalid_result",
    );
    expectCode(() => validateResultEnvelope(makeSettledResult({ extra: 1 })), "invalid_result");
    expectCode(
      () => validateResultEnvelope(makeFailedResult({ failure: { code: "made_up", message: "no" } })),
      "invalid_result",
    );
    expectCode(
      () => validateResultEnvelope(makeFailedResult({ failure: { code: "step_failed", message: "x".repeat(501) } })),
      "invalid_result",
    );
    expectCode(() => validateResultEnvelope(makeSettledResult({ protocol: 3 })), "invalid_result");
    expectCode(() => validateResultEnvelope(makeSettledResult({ value: Number.POSITIVE_INFINITY })), "non_finite_number");
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expectCode(() => validateResultEnvelope(makeSettledResult({ value: cyclic })), "cycle_detected");
  });

  it("enforces the result cap at the boundary and +1", () => {
    const atCap = makeJsonValueWithBytes(V2_LIMITS.maxResultBytes);
    expect(
      validateResultEnvelope(makeSettledResult({ value: atCap })).status,
    ).toBe("settled");
    const overCap = makeJsonValueWithBytes(V2_LIMITS.maxResultBytes + 1);
    expectCode(() => validateResultEnvelope(makeSettledResult({ value: overCap })), "result_too_large");
  });
});

// ------------------------------------------------------------------ artifact envelope

function makeArtifact(source = "export default workflow({});", compiled = "exports.default = {};"): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "artifact",
    source: {
      content: source,
      bytes: Buffer.byteLength(source, "utf8"),
      sha256: sha256HexText(source),
    },
    compiled: {
      content: compiled,
      bytes: Buffer.byteLength(compiled, "utf8"),
      sha256: sha256HexText(compiled),
    },
    inputSchema: INPUT_SCHEMA_DESCRIPTOR,
    inputSchemaDigest: INPUT_SCHEMA_DIGEST,
    versions: { sdk: "0.1.6", compiler: "7.0.2", runtime: "26.12.1" },
  };
}

describe("artifact envelopes", () => {
  it("accepts a frozen source/compiled/schema snapshot and verifies digests", () => {
    const artifact = validateArtifactEnvelope(makeArtifact());
    expect(artifact.inputSchema).toEqual(validateSchemaDescriptor(INPUT_SCHEMA_DESCRIPTOR));
    expect(artifact.source.content).toBe("export default workflow({});");
    expect(ArtifactEnvelopeSchema.safeParse(makeArtifact()).success).toBe(true);
    const changed = makeArtifact();
    (changed["source"] as Record<string, unknown>)["content"] = "different";
    expectCode(() => validateArtifactEnvelope(changed), "invalid_artifact");
    const badDigest = makeArtifact();
    (badDigest["compiled"] as Record<string, unknown>)["sha256"] = "0".repeat(64);
    expectCode(() => validateArtifactEnvelope(badDigest), "digest_mismatch");
    const badSchema = makeArtifact();
    badSchema["inputSchemaDigest"] = "0".repeat(64);
    expectCode(() => validateArtifactEnvelope(badSchema), "digest_mismatch");
    const hook = makeArtifact();
    hook["inputSchema"] = { kind: "string", transform: () => "x" };
    expectCode(() => validateArtifactEnvelope(hook), "unsupported_schema_feature");
    expectCode(() => validateArtifactEnvelope({ ...makeArtifact(), extra: true }), "invalid_artifact");
  });

  it("enforces source and compiled byte caps at the boundary and +1", () => {
    const sourceAt = "a".repeat(V2_LIMITS.maxSourceBytes);
    expect(validateArtifactEnvelope(makeArtifact(sourceAt, "ok")).source.bytes).toBe(
      V2_LIMITS.maxSourceBytes,
    );
    expectCode(
      () => validateArtifactEnvelope(makeArtifact("a".repeat(V2_LIMITS.maxSourceBytes + 1), "ok")),
      "source_too_large",
    );
    const compiledAt = "b".repeat(V2_LIMITS.maxFrameBytes);
    expect(validateArtifactEnvelope(makeArtifact("ok", compiledAt)).compiled.bytes).toBe(
      V2_LIMITS.maxFrameBytes,
    );
    expectCode(
      () =>
        validateArtifactEnvelope(
          makeArtifact("ok", "b".repeat(V2_LIMITS.maxFrameBytes + 1)),
        ),
      "artifact_too_large",
    );
  });
});

// ------------------------------------------------------------------ run-state envelope

function makeRunState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "run_state",
    runId: "run-1",
    status: "running",
    cursor: 3,
    createdAt: 1_000,
    updatedAt: 2_000,
    result: null,
    failure: null,
    suspensionReason: null,
    ...overrides,
  };
}

describe("run-state envelopes", () => {
  it("accepts every lifecycle status with its required terminal fields", () => {
    expect(validateRunStateEnvelope(makeRunState()).status).toBe("running");
    expect(validateRunStateEnvelope(makeRunState({ status: "queued", cursor: 0 })).status).toBe(
      "queued",
    );
    expect(validateRunStateEnvelope(makeRunState({ status: "waiting" })).status).toBe("waiting");
    expect(
      validateRunStateEnvelope(
        makeRunState({ status: "suspended", suspensionReason: "executor unavailable" }),
      ).suspensionReason,
    ).toBe("executor unavailable");
    const completed = validateRunStateEnvelope(
      makeRunState({ status: "completed", result: { value: WIRE_PLAN } }),
    );
    expect(completed.status === "completed" ? completed.result : null).toEqual({ value: WIRE_PLAN });
    expect(
      validateRunStateEnvelope(
        makeRunState({ status: "failed", failure: { code: "step_failed", message: "boom" } }),
      ).status,
    ).toBe("failed");
    expect(validateRunStateEnvelope(makeRunState({ status: "cancelled" })).status).toBe(
      "cancelled",
    );
    expect(RunStateEnvelopeSchema.safeParse(makeRunState()).success).toBe(true);
  });

  it("rejects lifecycle inconsistencies, unknown status and unknown fields", () => {
    expectCode(
      () => validateRunStateEnvelope(makeRunState({ status: "completed" })),
      "invalid_run_state",
    );
    expectCode(
      () =>
        validateRunStateEnvelope(
          makeRunState({ status: "completed", result: { value: WIRE_PLAN }, failure: { code: "step_failed", message: "x" } }),
        ),
      "invalid_run_state",
    );
    expectCode(
      () => validateRunStateEnvelope(makeRunState({ status: "suspended" })),
      "invalid_run_state",
    );
    expectCode(
      () =>
        validateRunStateEnvelope(
          makeRunState({ status: "failed", failure: null }),
        ),
      "invalid_run_state",
    );
    expectCode(
      () =>
        validateRunStateEnvelope(
          makeRunState({ status: "running", suspensionReason: "why" }),
        ),
      "invalid_run_state",
    );
    expectCode(
      () => validateRunStateEnvelope(makeRunState({ updatedAt: 999 })),
      "invalid_run_state",
    );
    expectCode(() => validateRunStateEnvelope(makeRunState({ status: "zombie" })), "invalid_run_state");
    expectCode(() => validateRunStateEnvelope(makeRunState({ extra: 1 })), "invalid_run_state");
    const atCap = makeJsonValueWithBytes(V2_LIMITS.maxResultBytes);
    expect(
      validateRunStateEnvelope(makeRunState({ status: "completed", result: { value: atCap } })).status,
    ).toBe("completed");
    const overCap = makeJsonValueWithBytes(V2_LIMITS.maxResultBytes + 1);
    expectCode(
      () => validateRunStateEnvelope(makeRunState({ status: "completed", result: { value: overCap } })),
      "result_too_large",
    );
  });
});

// ------------------------------------------------------------------ event envelopes

function makeEvent(
  cursor: number,
  event: Record<string, unknown> = { kind: "run_admitted" },
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "event",
    runId: "run-1",
    cursor,
    at: 1_700_000_000_000,
    event,
    ...overrides,
  };
}

describe("event envelopes", () => {
  it("accepts every public event kind without private replay payloads", () => {
    const events = [
      makeEvent(1, { kind: "run_admitted" }),
      makeEvent(2, { kind: "run_started" }),
      makeEvent(3, {
        kind: "operation_intent",
        operationKey: "run-1::0",
        branchPath: "",
        ordinal: 0,
        operationKind: "agent",
      }),
      makeEvent(4, {
        kind: "operation_settled",
        operationKey: "run-1::0",
        operationKind: "agent",
        attempt: 1,
      }),
      makeEvent(5, {
        kind: "operation_failed",
        operationKey: "run-1:1.1:0",
        operationKind: "agent",
        code: "step_failed",
        attempt: 2,
      }),
      makeEvent(6, {
        kind: "gate_pending",
        gateId: "review:1",
        operationKey: "run-1::2",
      }),
      makeEvent(7, {
        kind: "gate_decided",
        gateId: "review:1",
        operationKey: "run-1::2",
        decision: "accept",
      }),
      makeEvent(8, { kind: "run_suspended", reason: "executor unavailable" }),
      makeEvent(9, { kind: "run_resumed" }),
      makeEvent(10, { kind: "run_completed" }),
      makeEvent(11, { kind: "run_failed", code: "workflow_error" }),
      makeEvent(12, { kind: "run_cancelled" }),
    ];
    const validated = validateEventSequence(events);
    expect(validated).toHaveLength(12);
    expect(validated[0]?.cursor).toBe(1);
    expect(EventEnvelopeSchema.safeParse(events[0]).success).toBe(true);
    expect(validateEventEnvelope(makeEvent(1)).event.kind).toBe("run_admitted");
  });

  it("rejects non-monotonic sequences, cross-run sequences, unknown fields and event overflow", () => {
    expectCode(
      () => validateEventSequence([makeEvent(2), makeEvent(2)]),
      "invalid_event",
    );
    expectCode(() => validateEventSequence([makeEvent(2), makeEvent(1)]), "invalid_event");
    expectCode(
      () => validateEventSequence([makeEvent(1), makeEvent(2, { kind: "run_started" }, { runId: "run-2" })]),
      "invalid_event",
    );
    expectCode(() => validateEventEnvelope(makeEvent(1, { kind: "private_payload" })), "invalid_event");
    expectCode(() => validateEventEnvelope(makeEvent(1, { kind: "run_admitted" }, { extra: 1 })), "invalid_event");
    expectCode(() => validateEventEnvelope(makeEvent(0)), "invalid_event");
    expectCode(
      () => validateEventEnvelope(makeEvent(1, { kind: "run_failed", code: "made_up" })),
      "invalid_event",
    );
    const tooMany = Array.from({ length: V2_LIMITS.queuedEvents + 1 }, (_, index) =>
      makeEvent(index + 1),
    );
    expectCode(() => validateEventSequence(tooMany), "event_queue_limit");
  });

  it("enforces the 8 KiB event cap at the boundary and +1", () => {
    const base = makeEvent(1, { kind: "run_suspended", reason: "waiting" }, { detail: "" });
    const baseBytes = canonicalJsonByteLength(base);
    const atCap = makeEvent(
      1,
      { kind: "run_suspended", reason: "waiting" },
      { detail: "x".repeat(V2_LIMITS.eventBytes - baseBytes) },
    );
    expect(canonicalJsonByteLength(atCap)).toBe(V2_LIMITS.eventBytes);
    expect(validateEventEnvelope(atCap).cursor).toBe(1);
    const overCap = makeEvent(
      1,
      { kind: "run_suspended", reason: "waiting" },
      { detail: "x".repeat(V2_LIMITS.eventBytes - baseBytes + 1) },
    );
    expectCode(() => validateEventEnvelope(overCap), "event_too_large");
  });
});

// ------------------------------------------------------------------ RPC envelopes

describe("RPC envelopes", () => {
  it("accepts strict request, success and stable error responses", () => {
    const request = validateRpcRequestEnvelope({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "request-1",
      method: "run.submit",
      params: { cwd: "/tmp/project", input: WIRE_INPUT },
    });
    expect(request.method).toBe("run.submit");
    expect(request.params).toEqual({ cwd: "/tmp/project", input: WIRE_INPUT });
    expect(RpcRequestEnvelopeSchema.safeParse({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "request-1",
      method: "run.submit",
      params: {},
    }).success).toBe(true);

    const success = validateRpcResponseEnvelope({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "response",
      id: "request-1",
      ok: true,
      result: { runId: "run-1", status: "queued" },
    });
    expect(success.ok).toBe(true);
    if (success.ok) expect(success.result).toEqual({ runId: "run-1", status: "queued" });
    expect(RpcResponseEnvelopeSchema.safeParse({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "response",
      id: "request-1",
      ok: false,
      error: { code: "request_conflict", message: "conflict", runId: "run-1" },
    }).success).toBe(true);

    const error = validateRpcResponseEnvelope({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "response",
      id: "request-1",
      ok: false,
      error: { code: "request_conflict", message: "same id, different payload", runId: "run-1" },
    });
    expect(error.ok).toBe(false);
    if (!error.ok) {
      expect(error.error.code).toBe("request_conflict");
      expect(error.error.runId).toBe("run-1");
    }
    expect(validateRpcEnvelope({ ...request }).type).toBe("request");
    expect(validateRpcEnvelope({ ...success }).type).toBe("response");
  });

  it("rejects wrong protocol/version, unknown methods/codes/fields and non-finite params", () => {
    const request = {
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "request-1",
      method: "run.submit",
      params: {},
    };
    expectCode(() => validateRpcRequestEnvelope({ ...request, protocol: 2 }), "invalid_rpc");
    expectCode(() => validateRpcRequestEnvelope({ ...request, version: 2 }), "invalid_rpc");
    expectCode(() => validateRpcRequestEnvelope({ ...request, method: "nope" }), "invalid_rpc");
    expectCode(() => validateRpcRequestEnvelope({ ...request, extra: true }), "invalid_rpc");
    expectCode(() => validateRpcRequestEnvelope({ ...request, params: Number.NaN }), "non_finite_number");
    const response = {
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "response",
      id: "request-1",
      ok: false,
      error: { code: "request_conflict", message: "conflict" },
    };
    expectCode(
      () => validateRpcResponseEnvelope({ ...response, error: { code: "made_up", message: "x" } }),
      "invalid_rpc",
    );
    expectCode(() => validateRpcResponseEnvelope({ ...response, extra: true }), "invalid_rpc");
    expectCode(
      () =>
        validateRpcResponseEnvelope({
          protocol: V2_PROTOCOL_MAJOR,
          version: V2_CONTRACT_VERSION,
          type: "response",
          id: "request-1",
          ok: true,
          result: Number.POSITIVE_INFINITY,
        }),
      "non_finite_number",
    );
    expectCode(() => validateRpcEnvelope({ ...request, type: "other" }), "invalid_rpc");
    expectCode(() => validateRpcEnvelope(null), "invalid_rpc");
  });
});

// ------------------------------------------------------------------ stable error code set

describe("stable error codes", () => {
  it("is a closed, unique, sorted set", () => {
    expect(new Set(V2_ERROR_CODES).size).toBe(V2_ERROR_CODES.length);
    expect([...V2_ERROR_CODES]).toEqual([...V2_ERROR_CODES].sort());
    for (const required of [
      "request_conflict",
      "nondeterministic_workflow",
      "gate_already_decided",
      "launch_uncertain",
      "daemon_unavailable",
      "protocol_incompatible",
      "schema_limit",
      "frame_too_large",
      "source_too_large",
      "result_too_large",
      "event_too_large",
      "json_too_large",
      "operation_limit",
      "fanout_limit",
      "worker_limit",
      "run_deadline_exceeded",
      "mandatory_approval_unsupported",
      "hard_tree_rss_cap_unsupported",
      "resource_monitor_unavailable",
    ]) {
      expect(V2_ERROR_CODES).toContain(required);
    }
    const error = new ArgosV2Error("request_conflict", "conflict", { runId: "run-1" });
    expect(error.code).toBe("request_conflict");
    expect(error.runId).toBe("run-1");
    expect(error.name).toBe("ArgosV2Error");
  });
});
