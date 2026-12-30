/**
 * Argos v2 wire contracts: strict, versioned, size-bounded envelopes for commands, results,
 * artifacts, run state, events and RPC.
 *
 * Every envelope carries both `protocol` (major, 1) and `version` (contract minor, 1). Envelope
 * keys are strict; unknown fields, hooks, transforms and unsupported schema features are rejected.
 * The exported `validate*` functions are the authoritative parser: they enforce the JSON subset,
 * schema subset, canonical digests and the policy ceilings, and they raise `ArgosV2Error` with a
 * stable code. No value is ever truncated to make it valid.
 */

import { z } from "zod";

import { ArgosV2Error, V2_ERROR_CODES, type V2ErrorCode } from "./errors.js";
import {
  JSON_MAX_DEPTH,
  canonicalJsonByteLength,
  canonicalJsonDigest,
  encodeUtf8,
  sha256HexText,
  validateJsonValue,
  type JsonValue,
} from "./json.js";

/** Protocol major: an incompatible peer is refused, never negotiated down. */
export const V2_PROTOCOL_MAJOR = 1;
/** Contract version within protocol major 1. */
export const V2_CONTRACT_VERSION = 1;

/** Operator/proposed policy ceilings and approved defaults (units in docs/v2-policy.md). */
export const V2_LIMITS = Object.freeze({
  maxOperations: 100,
  maxFanout: 12,
  maxConcurrentWorkersPerRun: 3,
  maxAttemptsPerCall: 2,
  runDeadlineMs: 86_400_000,
  maxWorkersPerHome: 6,
  maxSourceBytes: 262_144,
  maxJsonValueBytes: 65_536,
  maxFrameBytes: 1_048_576,
  maxResultBytes: 65_536,
  maxReplayBytesPerRun: 16_777_216,
  schemaDepth: 16,
  schemaNodes: 256,
  schemaBytes: 16_384,
  eventBytes: 8_192,
  queuedEvents: 500,
  pendingGates: 16,
  helperMemoryBytes: 268_435_456,
  evalCpuMs: 2_000,
  evalWallMs: 5_000,
  compileMs: 30_000,
  attemptMs: 28_800_000,
} as const);

export type V2LimitKey = keyof typeof V2_LIMITS;

/** One slot of `maxReplayBytesPerRun` is reserved for the terminal failure record. */
export const TERMINAL_FAILURE_RESERVE_BYTES = 4_096;
/** One slot of `queuedEvents` is reserved for the terminal failure event. */
export const TERMINAL_FAILURE_RESERVE_EVENTS = 1;

export const FAILURE_MESSAGE_LIMIT = 500;
export const IDENTIFIER_LIMIT = 128;
export const BRANCH_PATH_LIMIT = 1_024;
export const OPERATION_KEY_LIMIT = 2_048;
export const GATE_ID_LIMIT = 256;
export const GATE_QUESTION_LIMIT = 500;
export const GATE_COMMENT_LIMIT = 4_000;
export const GATE_CHOICE_LIMIT = 64;
export const GATE_CHOICES_LIMIT = 16;
export const VERSION_LABEL_LIMIT = 64;

/** Per-call `cwd` bound (absolute NUL-free path, measured in UTF-16 code units). */
export const CALL_CWD_LIMIT = 1_024;

/** Whether a value is a bounded absolute NUL-free path usable as an operation `cwd`. */
export function isBoundedCwdPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= CALL_CWD_LIMIT &&
    value.startsWith("/") &&
    !value.includes("\0")
  );
}

/** Whether a value is a positive safe-integer per-call attempt timeout in milliseconds. */
export function isCallTimeoutMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Operator-approved local command (`ctx.exec`) bounds. */
export const EXEC_COMMAND_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u;
export const EXEC_ARGS_LIMIT = 64;
export const EXEC_ARG_LENGTH_LIMIT = 4_096;
export const EXEC_ARGS_TOTAL_LIMIT = 16_384;
export const EXEC_OUTPUT_TAIL_BYTES = 8_192;
export const EXEC_TIMEOUT_MAX_MS = V2_LIMITS.runDeadlineMs;
export const EXEC_TIMEOUT_MIN_MS = 1;

const noNul = (value: string): boolean => !value.includes("\0");

/** Strict schema for an optional per-call `cwd`; bounds count UTF-16 code units. */
export const CwdPathSchema = z.string().refine(
  (value) =>
    value.length > 0 &&
    value.length <= CALL_CWD_LIMIT &&
    value.startsWith("/") &&
    noNul(value),
  { message: "cwd must be a bounded absolute NUL-free path" },
);

/** Strict schema for an optional per-call attempt timeout in integer milliseconds. */
export const CallTimeoutMsSchema = z
  .number()
  .refine((value) => Number.isSafeInteger(value) && value >= 1, {
    message: "timeoutMs must be a positive safe integer in milliseconds",
  });

const ProtocolMajorSchema = z.literal(V2_PROTOCOL_MAJOR);
const ContractVersionSchema = z.literal(V2_CONTRACT_VERSION);

export const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
export type Digest = z.infer<typeof DigestSchema>;

export const ErrorCodeSchema = z.enum(V2_ERROR_CODES);
export type V2ErrorCodeName = z.infer<typeof ErrorCodeSchema>;

const IdentifierSchema = z.string().min(1).max(IDENTIFIER_LIMIT).refine(noNul, {
  message: "must not contain NUL",
});
const VersionLabelSchema = z.string().min(1).max(VERSION_LABEL_LIMIT).refine(noNul, {
  message: "must not contain NUL",
});
const BranchPathSchema = z
  .string()
  .max(BRANCH_PATH_LIMIT)
  .regex(/^(?:[0-9]+\.[0-9]+(?:\/[0-9]+\.[0-9]+)*)?$/u, {
    message: "branchPath must be empty or ordinal.index segments separated by /",
  });
const OrdinalSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const OperationKeySchema = z
  .string()
  .min(1)
  .max(OPERATION_KEY_LIMIT)
  .refine(noNul, { message: "must not contain NUL" });
const GateIdSchema = z.string().min(1).max(GATE_ID_LIMIT).refine(noNul, {
  message: "must not contain NUL",
});

export const RunIdSchema = IdentifierSchema;
export const InvocationIdSchema = IdentifierSchema;
export const OperationIdentitySchema = z.strictObject({
  runId: RunIdSchema,
  branchPath: BranchPathSchema,
  ordinal: OrdinalSchema,
});
export type OperationIdentity = z.infer<typeof OperationIdentitySchema>;

export function operationKey(identity: OperationIdentity): string {
  return `${identity.runId}:${identity.branchPath}:${String(identity.ordinal)}`;
}

export const OperationKindSchema = z.enum(["agent", "exec", "gate", "parallel", "sleep"]);
export type OperationKind = z.infer<typeof OperationKindSchema>;

// ------------------------------------------------------------------ schema subset

export type SchemaDescriptor =
  | { readonly kind: "string" }
  | { readonly kind: "number" }
  | { readonly kind: "boolean" }
  | { readonly kind: "array"; readonly item: SchemaDescriptor; readonly max: number | null }
  | { readonly kind: "object"; readonly shape: Readonly<Record<string, SchemaDescriptor>> };

const SchemaPropertyName = z.string().min(1).refine(noNul, { message: "must not contain NUL" });

export const SchemaDescriptorSchema: z.ZodType<SchemaDescriptor> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("string") }),
    z.strictObject({ kind: z.literal("number") }),
    z.strictObject({ kind: z.literal("boolean") }),
    z.strictObject({
      kind: z.literal("array"),
      item: SchemaDescriptorSchema,
      max: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    }),
    z.strictObject({
      kind: z.literal("object"),
      shape: z.record(SchemaPropertyName, SchemaDescriptorSchema),
    }),
  ]),
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function ownKeys(value: object): string[] {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new ArgosV2Error("unsupported_schema_feature", "schema descriptors may not use symbol keys");
  }
  return Object.getOwnPropertyNames(value).sort();
}

function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined || !("value" in descriptor)) {
    throw new ArgosV2Error("unsupported_schema_feature", `schema field ${key} must be a data property`);
  }
  return descriptor.value;
}

function assertExactSchemaKeys(record: Record<string, unknown>, expected: readonly string[]): void {
  const keys = ownKeys(record);
  const wanted = [...expected].sort();
  if (keys.length === wanted.length && keys.every((key, index) => key === wanted[index])) return;
  for (const key of keys) {
    if (!wanted.includes(key)) {
      throw new ArgosV2Error(
        "unsupported_schema_feature",
        `unsupported schema field ${JSON.stringify(key)} (hooks, transforms and refinements are not allowed)`,
      );
    }
  }
  throw new ArgosV2Error("invalid_schema", "schema descriptor is missing a required field");
}

function freezeSchemaDescriptor(descriptor: SchemaDescriptor): SchemaDescriptor {
  if (descriptor.kind === "array") {
    return Object.freeze({ kind: "array", item: descriptor.item, max: descriptor.max });
  }
  if (descriptor.kind === "object") {
    const shape: Record<string, SchemaDescriptor> = {};
    for (const key of Object.keys(descriptor.shape).sort()) {
      const child = descriptor.shape[key];
      if (child === undefined) throw new ArgosV2Error("invalid_schema", "schema shape is incomplete");
      Object.defineProperty(shape, key, {
        value: child,
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }
    return Object.freeze({ kind: "object", shape: Object.freeze(shape) });
  }
  return Object.freeze({ kind: descriptor.kind });
}

function schemaLimit(message: string): never {
  throw new ArgosV2Error("schema_limit", message);
}

/**
 * Validate the restricted serializable schema subset against the policy ceilings (depth 16, 256
 * nodes, 16 KiB canonical descriptor). Unknown fields, hooks, transforms, getters, cycles and
 * non-integer array bounds are rejected. Returns a normalized descriptor with sorted shape keys.
 */
export function validateSchemaDescriptor(value: unknown): SchemaDescriptor {
  const active = new WeakSet<object>();
  let nodes = 0;

  const walk = (node: unknown, depth: number): { descriptor: SchemaDescriptor; depth: number } => {
    if (!isPlainRecord(node)) {
      throw new ArgosV2Error("invalid_schema", "schema descriptor must be a plain object");
    }
    if (depth > V2_LIMITS.schemaDepth) {
      schemaLimit(`schema depth exceeds ${String(V2_LIMITS.schemaDepth)}`);
    }
    nodes += 1;
    if (nodes > V2_LIMITS.schemaNodes) {
      schemaLimit(`schema nodes exceed ${String(V2_LIMITS.schemaNodes)}`);
    }
    if (active.has(node)) {
      throw new ArgosV2Error("invalid_schema", "schema descriptor is cyclic");
    }
    active.add(node);
    try {
      const kind = ownData(node, "kind");
      if (kind === "string" || kind === "number" || kind === "boolean") {
        assertExactSchemaKeys(node, ["kind"]);
        return { descriptor: freezeSchemaDescriptor({ kind }), depth: 1 };
      }
      if (kind === "array") {
        assertExactSchemaKeys(node, ["kind", "item", "max"]);
        const rawMax = ownData(node, "max");
        if (
          rawMax !== null &&
          (typeof rawMax !== "number" ||
            !Number.isFinite(rawMax) ||
            !Number.isSafeInteger(rawMax) ||
            rawMax < 0)
        ) {
          throw new ArgosV2Error("invalid_schema", "array max must be null or a non-negative safe integer");
        }
        const item = walk(ownData(node, "item"), depth + 1);
        return {
          descriptor: freezeSchemaDescriptor({ kind: "array", item: item.descriptor, max: rawMax }),
          depth: item.depth + 1,
        };
      }
      if (kind === "object") {
        assertExactSchemaKeys(node, ["kind", "shape"]);
        const shapeValue = ownData(node, "shape");
        if (!isPlainRecord(shapeValue)) {
          throw new ArgosV2Error("invalid_schema", "object schema shape must be a plain object");
        }
        if (active.has(shapeValue)) {
          throw new ArgosV2Error("invalid_schema", "schema descriptor is cyclic");
        }
        active.add(shapeValue);
        try {
          const shape: Record<string, SchemaDescriptor> = {};
          let maxChildDepth = 0;
          for (const key of ownKeys(shapeValue)) {
            if (key.length === 0 || key.includes("\0")) {
              throw new ArgosV2Error("invalid_schema", "schema property names must be non-empty and NUL-free");
            }
            const child = walk(ownData(shapeValue, key), depth + 1);
            maxChildDepth = Math.max(maxChildDepth, child.depth);
            Object.defineProperty(shape, key, {
              value: child.descriptor,
              enumerable: true,
              writable: false,
              configurable: false,
            });
          }
          const descriptor = freezeSchemaDescriptor({ kind: "object", shape });
          return { descriptor, depth: maxChildDepth + 1 };
        } finally {
          active.delete(shapeValue);
        }
      }
      throw new ArgosV2Error("unsupported_schema_feature", "unknown schema kind");
    } finally {
      active.delete(node);
    }
  };

  const built = walk(value, 1);
  if (built.depth > V2_LIMITS.schemaDepth) {
    schemaLimit(`schema depth ${String(built.depth)} exceeds ${String(V2_LIMITS.schemaDepth)}`);
  }
  let bytes: number;
  try {
    bytes = canonicalJsonByteLength(built.descriptor, { maxDepth: JSON_MAX_DEPTH });
  } catch (error) {
    if (error instanceof ArgosV2Error) {
      throw new ArgosV2Error("invalid_schema", `schema descriptor is not finite JSON: ${error.message}`);
    }
    throw error;
  }
  if (bytes > V2_LIMITS.schemaBytes) {
    schemaLimit(`schema descriptor is ${String(bytes)} bytes; cap is ${String(V2_LIMITS.schemaBytes)}`);
  }
  return built.descriptor;
}

/** Lower-case hex SHA-256 of the canonical UTF-8 schema descriptor. */
export function schemaDigest(descriptor: SchemaDescriptor): string {
  const normalized = validateSchemaDescriptor(descriptor);
  return canonicalJsonDigest(normalized, { maxDepth: JSON_MAX_DEPTH });
}

// ------------------------------------------------------------------ shared failures

export const FailureSchema = z.strictObject({
  code: ErrorCodeSchema,
  message: z.string().min(1).max(FAILURE_MESSAGE_LIMIT).refine(noNul, {
    message: "must not contain NUL",
  }),
});
export type Failure = z.infer<typeof FailureSchema>;

// ------------------------------------------------------------------ command envelopes

export type AgentWriteMode = "read-only" | "shared-checkout" | "isolated-worktree";
/** Non-default call intent carried by an agent command; absent means read-only. */
export type AgentWriteIntent = Exclude<AgentWriteMode, "read-only">;
export const AGENT_WRITE_MODES = Object.freeze([
  "read-only",
  "shared-checkout",
  "isolated-worktree",
] as const);
export const AgentWriteModeSchema = z.enum(AGENT_WRITE_MODES);

/** Narrowing guard for the closed set of normalized agent write modes. */
export function isAgentWriteMode(value: unknown): value is AgentWriteMode {
  return (
    typeof value === "string" &&
    (AGENT_WRITE_MODES as readonly string[]).includes(value)
  );
}

const AGENT_ROLE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u;

/** Maximum length of a private worker-returned session resume ID. */
export const SESSION_RESUME_ID_LIMIT = 512;

/** Whether a value is a bounded non-empty NUL-free private session resume ID. */
export function isBoundedSessionResumeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= SESSION_RESUME_ID_LIMIT &&
    noNul(value)
  );
}

function invalidAgentArgs(message: string): never {
  throw new ArgosV2Error("invalid_command", message);
}

function ownAgentArgument(record: Record<string, unknown>, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined || !("value" in descriptor)) {
    invalidAgentArgs(`agent argument ${key} must be an own data property`);
  }
  return descriptor.value;
}

/**
 * Validate one agent option object and normalize call intent. Omitted and explicit `read-only`
 * both yield the historical `{role, prompt}` shape so old canonical bytes and digests are kept;
 * non-default intent is carried as an optional `write` field.
 */
export function normalizeAgentCommandArgs(value: unknown): AgentCommandArgs {
  if (!isPlainRecord(value)) invalidAgentArgs("agent arguments must be a plain object");
  if (Object.getOwnPropertySymbols(value).length > 0) {
    invalidAgentArgs("agent arguments must not use symbol keys");
  }
  const keys = Object.getOwnPropertyNames(value).sort();
  if (
    keys.length < 2 ||
    keys.length > 7 ||
    !keys.includes("prompt") ||
    !keys.includes("role")
  ) {
    invalidAgentArgs(
      "agent arguments must contain only role, prompt and optional write, cwd, timeoutMs, session and resume",
    );
  }
  for (const key of keys) {
    if (
      key !== "role" &&
      key !== "prompt" &&
      key !== "write" &&
      key !== "cwd" &&
      key !== "timeoutMs" &&
      key !== "session" &&
      key !== "resume"
    ) {
      invalidAgentArgs(
        "agent arguments must contain only role, prompt and optional write, cwd, timeoutMs, session and resume",
      );
    }
  }
  const prompt = ownAgentArgument(value, "prompt");
  const role = ownAgentArgument(value, "role");
  if (typeof role !== "string" || !AGENT_ROLE_PATTERN.test(role)) {
    invalidAgentArgs("agent role must match ^[a-z][a-z0-9_-]{0,63}$");
  }
  if (typeof prompt !== "string") invalidAgentArgs("agent prompt must be a string");
  const hasWrite = keys.includes("write");
  const hasCwd = keys.includes("cwd");
  const hasTimeoutMs = keys.includes("timeoutMs");
  const hasSession = keys.includes("session");
  const hasResume = keys.includes("resume");
  if (!hasWrite && !hasCwd && !hasTimeoutMs && !hasSession && !hasResume) {
    return { role, prompt };
  }
  const args: {
    role: string;
    prompt: string;
    write?: AgentWriteIntent;
    cwd?: string;
    timeoutMs?: number;
    session?: true;
    resume?: string;
  } = { role, prompt };
  if (hasWrite) {
    const write = ownAgentArgument(value, "write");
    if (!isAgentWriteMode(write)) {
      invalidAgentArgs("agent write mode must be read-only, shared-checkout or isolated-worktree");
    }
    if (write !== "read-only") args.write = write;
  }
  if (hasCwd) {
    const cwd = ownAgentArgument(value, "cwd");
    if (!isBoundedCwdPath(cwd)) {
      invalidAgentArgs("agent cwd must be a bounded absolute NUL-free path");
    }
    args.cwd = cwd;
  }
  if (hasTimeoutMs) {
    const timeoutMs = ownAgentArgument(value, "timeoutMs");
    if (!isCallTimeoutMs(timeoutMs)) {
      invalidAgentArgs("agent timeoutMs must be a positive safe integer in milliseconds");
    }
    args.timeoutMs = timeoutMs;
  }
  if (hasSession) {
    const session = ownAgentArgument(value, "session");
    if (session !== true) {
      invalidAgentArgs("agent session must be true when present");
    }
    args.session = true;
  }
  if (hasResume) {
    if (!hasSession) {
      invalidAgentArgs("agent resume requires session: true");
    }
    const resume = ownAgentArgument(value, "resume");
    if (!isBoundedSessionResumeId(resume)) {
      invalidAgentArgs(
        `agent resume must be a 1..${String(SESSION_RESUME_ID_LIMIT)} character NUL-free string`,
      );
    }
    args.resume = resume;
  }
  return args;
}

/** Normalized call intent of validated agent arguments; absent defaults to read-only. */
export function agentWriteModeOfArgs(value: unknown): AgentWriteMode {
  return normalizeAgentCommandArgs(value).write ?? "read-only";
}

const AgentArgsSchema = z
  .strictObject({
    role: z.string().regex(AGENT_ROLE_PATTERN),
    prompt: z.string(),
    write: z.enum(["read-only", "shared-checkout", "isolated-worktree"]).optional(),
    cwd: CwdPathSchema.optional(),
    timeoutMs: CallTimeoutMsSchema.optional(),
    session: z.literal(true).optional(),
    resume: z
      .string()
      .refine((value) => isBoundedSessionResumeId(value), {
        message: `resume must be a 1..${String(SESSION_RESUME_ID_LIMIT)} character NUL-free string`,
      })
      .optional(),
  })
  .refine((value) => value.resume === undefined || value.session === true, {
    message: "resume requires session: true",
  });

const GateQuestionSchema = z
  .string()
  .min(1)
  .max(GATE_QUESTION_LIMIT)
  .refine(noNul, { message: "must not contain NUL" });
const GateChoiceSchema = z
  .string()
  .min(1)
  .max(GATE_CHOICE_LIMIT)
  .refine(noNul, { message: "must not contain NUL" });

const GateArgsSchema = z.strictObject({
  question: GateQuestionSchema,
  choices: z
    .array(GateChoiceSchema)
    .min(1)
    .max(GATE_CHOICES_LIMIT)
    .refine((choices) => new Set(choices).size === choices.length, {
      message: "choices must be unique",
    }),
  withComment: z.literal(true).optional(),
});

/** Result of one settled gate; legacy gates return the decision string, opted-in gates an object. */
export type GateDecisionResultValue =
  | string
  | { readonly choice: string; readonly comment: string | null };

/** Whether stored/validated gate arguments opted in to receiving the operator comment. */
export function gateArgsWithComment(args: unknown): boolean {
  if (!isPlainRecord(args)) return false;
  const descriptor = Object.getOwnPropertyDescriptor(args, "withComment");
  return descriptor !== undefined && "value" in descriptor && descriptor.value === true;
}

/** Build the gate result value committed to history for one decision. */
export function gateDecisionResultValue(
  args: unknown,
  decision: string,
  comment: string | null,
): GateDecisionResultValue {
  return gateArgsWithComment(args) ? { choice: decision, comment } : decision;
}

/** Validate one settled gate result against its committed arguments; rejects any truncation. */
export function parseGateResultValue(value: unknown, args: unknown): GateDecisionResultValue {
  if (!isPlainRecord(args) || !Array.isArray(args["choices"])) {
    throw new ArgosV2Error("invalid_result", "gate arguments are invalid");
  }
  const choices = args["choices"] as unknown[];
  if (!gateArgsWithComment(args)) {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value.length > GATE_CHOICE_LIMIT ||
      !noNul(value) ||
      !choices.includes(value)
    ) {
      throw new ArgosV2Error("invalid_result", "gate result must be a valid choice string");
    }
    return value;
  }
  if (!isPlainRecord(value) || Object.getOwnPropertySymbols(value).length > 0) {
    throw new ArgosV2Error("invalid_result", "gate result must be a {choice, comment} object");
  }
  const keys = Object.getOwnPropertyNames(value).sort();
  if (keys.length !== 2 || keys[0] !== "choice" || keys[1] !== "comment") {
    throw new ArgosV2Error("invalid_result", "gate result must contain exactly choice and comment");
  }
  const choiceDescriptor = Object.getOwnPropertyDescriptor(value, "choice");
  const commentDescriptor = Object.getOwnPropertyDescriptor(value, "comment");
  if (
    choiceDescriptor === undefined ||
    !("value" in choiceDescriptor) ||
    commentDescriptor === undefined ||
    !("value" in commentDescriptor)
  ) {
    throw new ArgosV2Error("invalid_result", "gate result fields must be data properties");
  }
  const choice = choiceDescriptor.value;
  const comment = commentDescriptor.value;
  if (
    typeof choice !== "string" ||
    choice.length === 0 ||
    choice.length > GATE_CHOICE_LIMIT ||
    !noNul(choice) ||
    !choices.includes(choice)
  ) {
    throw new ArgosV2Error("invalid_result", "gate result choice is invalid");
  }
  if (
    comment !== null &&
    (typeof comment !== "string" ||
      comment.length === 0 ||
      comment.length > GATE_COMMENT_LIMIT ||
      !noNul(comment))
  ) {
    throw new ArgosV2Error(
      "invalid_result",
      `gate result comment must be null or 1..${String(GATE_COMMENT_LIMIT)} NUL-free characters`,
    );
  }
  return { choice, comment };
}

const SleepArgsSchema = z.strictObject({
  ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

const ParallelArgsSchema = z.strictObject({
  items: z.array(z.unknown()).max(V2_LIMITS.maxFanout),
  concurrency: z.number().int().min(0).max(V2_LIMITS.maxConcurrentWorkersPerRun),
});

export interface ExecCommandArgs {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

function invalidExecArgs(message: string): never {
  throw new ArgosV2Error("invalid_command", message);
}

/** Validate and normalize one `ctx.exec` argument object (`args` always defaults to `[]`). */
export function normalizeExecCommandArgs(value: unknown): ExecCommandArgs {
  if (!isPlainRecord(value)) invalidExecArgs("exec arguments must be a plain object");
  if (Object.getOwnPropertySymbols(value).length > 0) {
    invalidExecArgs("exec arguments must not use symbol keys");
  }
  const keys = Object.getOwnPropertyNames(value).sort();
  const hasArgs = keys.includes("args");
  const hasCwd = keys.includes("cwd");
  const hasTimeoutMs = keys.includes("timeoutMs");
  const expectedLength = 1 + (hasArgs ? 1 : 0) + (hasCwd ? 1 : 0) + (hasTimeoutMs ? 1 : 0);
  if (
    keys.length !== expectedLength ||
    !keys.includes("command") ||
    keys.some((key) => key !== "command" && key !== "args" && key !== "cwd" && key !== "timeoutMs")
  ) {
    invalidExecArgs("exec arguments must contain only command and optional args, cwd and timeoutMs");
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, "command");
  if (descriptor === undefined || !("value" in descriptor)) {
    invalidExecArgs("exec command must be an own data property");
  }
  const command = descriptor.value;
  if (typeof command !== "string" || !EXEC_COMMAND_NAME_PATTERN.test(command)) {
    invalidExecArgs("exec command must match ^[a-z][a-z0-9_-]{0,63}$");
  }
  let args: readonly string[] = Object.freeze([]) as readonly string[];
  if (hasArgs) {
    const argsDescriptor = Object.getOwnPropertyDescriptor(value, "args");
    if (argsDescriptor === undefined || !("value" in argsDescriptor)) {
      invalidExecArgs("exec args must be an own data property");
    }
    const rawArgs = argsDescriptor.value;
    if (!Array.isArray(rawArgs) || rawArgs.length > EXEC_ARGS_LIMIT) {
      invalidExecArgs(`exec args must be an array of at most ${String(EXEC_ARGS_LIMIT)} strings`);
    }
    let total = 0;
    const normalizedArgs: string[] = [];
    for (let index = 0; index < rawArgs.length; index += 1) {
      const entry = rawArgs[index];
      if (
        typeof entry !== "string" ||
        entry.length > EXEC_ARG_LENGTH_LIMIT ||
        entry.includes("\0")
      ) {
        invalidExecArgs("each exec argument must be a bounded NUL-free string");
      }
      total += encodeUtf8(entry).byteLength;
      if (total > EXEC_ARGS_TOTAL_LIMIT) {
        invalidExecArgs(`exec arguments exceed ${String(EXEC_ARGS_TOTAL_LIMIT)} bytes`);
      }
      normalizedArgs.push(entry);
    }
    args = Object.freeze(normalizedArgs) as readonly string[];
  }
  if (!hasCwd && !hasTimeoutMs) return Object.freeze({ command, args });
  const normalized: { command: string; args: readonly string[]; cwd?: string; timeoutMs?: number } = {
    command,
    args,
  };
  if (hasCwd) {
    const cwdDescriptor = Object.getOwnPropertyDescriptor(value, "cwd");
    if (cwdDescriptor === undefined || !("value" in cwdDescriptor)) {
      invalidExecArgs("exec cwd must be an own data property");
    }
    const cwd = cwdDescriptor.value;
    if (!isBoundedCwdPath(cwd)) {
      invalidExecArgs("exec cwd must be a bounded absolute NUL-free path");
    }
    normalized.cwd = cwd;
  }
  if (hasTimeoutMs) {
    const timeoutDescriptor = Object.getOwnPropertyDescriptor(value, "timeoutMs");
    if (timeoutDescriptor === undefined || !("value" in timeoutDescriptor)) {
      invalidExecArgs("exec timeoutMs must be an own data property");
    }
    const timeoutMs = timeoutDescriptor.value;
    if (!isCallTimeoutMs(timeoutMs)) {
      invalidExecArgs("exec timeoutMs must be a positive safe integer in milliseconds");
    }
    normalized.timeoutMs = timeoutMs;
  }
  return Object.freeze(normalized);
}

const ExecArgsSchema = z.strictObject({
  command: z.string().regex(EXEC_COMMAND_NAME_PATTERN),
  args: z.array(z.string().max(EXEC_ARG_LENGTH_LIMIT).refine(noNul)).max(EXEC_ARGS_LIMIT).optional(),
  cwd: CwdPathSchema.optional(),
  timeoutMs: CallTimeoutMsSchema.optional(),
});

export interface ExecResult {
  readonly exitCode: number;
  readonly outputTail: string;
  readonly outputTruncated: boolean;
}

/** Frozen internal result schema for the built-in command adapter (never authored). */
export const EXEC_RESULT_SCHEMA: SchemaDescriptor = Object.freeze({
  kind: "object",
  shape: Object.freeze({
    exitCode: Object.freeze({ kind: "number" }),
    outputTail: Object.freeze({ kind: "string" }),
    outputTruncated: Object.freeze({ kind: "boolean" }),
  }),
});

const ExecResultSchema = z.strictObject({
  exitCode: z.number().int().min(0).max(255),
  outputTail: z.string(),
  outputTruncated: z.boolean(),
});

/** Validate one bounded command result value (nonzero exits are ordinary results). */
export function validateExecResultValue(
  value: unknown,
  maxBytes: number = V2_LIMITS.maxResultBytes,
): ExecResult {
  const parsed = parseStrict(ExecResultSchema, value, "invalid_result", "exec result");
  let bytes: number;
  try {
    bytes = canonicalJsonByteLength(parsed, { maxDepth: JSON_MAX_DEPTH });
  } catch {
    throw new ArgosV2Error("invalid_result", "exec result is not finite JSON");
  }
  if (bytes > maxBytes) {
    throw new ArgosV2Error(
      "result_too_large",
      `exec result is ${String(bytes)} bytes; cap is ${String(maxBytes)}`,
    );
  }
  return { exitCode: parsed.exitCode, outputTail: parsed.outputTail, outputTruncated: parsed.outputTruncated };
}

/**
 * Build one bounded command result from the retained end of its combined output. When escaping
 * would exceed the frozen result cap, keep the largest suffix that fits and mark it truncated.
 */
export function buildExecResult(
  exitCode: number,
  outputTail: string,
  outputTruncated: boolean,
  maxBytes: number = V2_LIMITS.maxResultBytes,
): ExecResult {
  const code = Math.max(0, Math.min(255, Math.trunc(exitCode)));
  const text = outputTail.replaceAll("\0", "");
  const measure = (candidate: string, truncated: boolean): number =>
    canonicalJsonByteLength(
      { exitCode: code, outputTail: candidate, outputTruncated: truncated },
      { maxDepth: JSON_MAX_DEPTH },
    );
  let kept = text;
  let truncated = outputTruncated;
  if (measure(kept, truncated) > maxBytes) {
    truncated = true;
    const points = Array.from(kept);
    let low = 0;
    let high = points.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const candidate = points.slice(points.length - mid).join("");
      if (measure(candidate, true) <= maxBytes) low = mid;
      else high = mid - 1;
    }
    kept = low === 0 ? "" : points.slice(points.length - low).join("");
  }
  return { exitCode: code, outputTail: kept, outputTruncated: truncated };
}

const CommandBaseFields = {
  protocol: ProtocolMajorSchema,
  version: ContractVersionSchema,
  type: z.literal("command"),
  invocationId: InvocationIdSchema,
  runId: RunIdSchema,
  branchPath: BranchPathSchema,
  ordinal: OrdinalSchema,
  argDigest: DigestSchema,
};

export const AgentCommandEnvelopeSchema = z.strictObject({
  ...CommandBaseFields,
  kind: z.literal("agent"),
  args: AgentArgsSchema,
  schema: z.unknown(),
  schemaDigest: DigestSchema,
  branchCount: z.null(),
  concurrency: z.null(),
});

export const GateCommandEnvelopeSchema = z.strictObject({
  ...CommandBaseFields,
  kind: z.literal("gate"),
  args: GateArgsSchema,
  schema: z.null(),
  schemaDigest: z.null(),
  branchCount: z.null(),
  concurrency: z.null(),
});

export const SleepCommandEnvelopeSchema = z.strictObject({
  ...CommandBaseFields,
  kind: z.literal("sleep"),
  args: SleepArgsSchema,
  schema: z.null(),
  schemaDigest: z.null(),
  branchCount: z.null(),
  concurrency: z.null(),
});

export const ExecCommandEnvelopeSchema = z.strictObject({
  ...CommandBaseFields,
  kind: z.literal("exec"),
  args: ExecArgsSchema,
  schema: z.null(),
  schemaDigest: z.null(),
  branchCount: z.null(),
  concurrency: z.null(),
});

export const ParallelCommandEnvelopeSchema = z.strictObject({
  ...CommandBaseFields,
  kind: z.literal("parallel"),
  args: ParallelArgsSchema,
  schema: z.null(),
  schemaDigest: z.null(),
  branchCount: z.number().int().min(0).max(V2_LIMITS.maxFanout),
  concurrency: z.number().int().min(0).max(V2_LIMITS.maxConcurrentWorkersPerRun),
});

export const CommandEnvelopeSchema = z.discriminatedUnion("kind", [
  AgentCommandEnvelopeSchema,
  ExecCommandEnvelopeSchema,
  GateCommandEnvelopeSchema,
  SleepCommandEnvelopeSchema,
  ParallelCommandEnvelopeSchema,
]);

export interface AgentCommandArgs {
  readonly role: string;
  readonly prompt: string;
  readonly write?: AgentWriteIntent;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly session?: true;
  /** Private worker-returned resume ID; present only on a continuation send. */
  readonly resume?: string;
}
export interface GateCommandArgs {
  readonly question: string;
  readonly choices: readonly string[];
  readonly withComment?: true;
}
export type { ExecCommandArgs as ExecArgs };
export interface SleepCommandArgs {
  readonly ms: number;
}
export interface ParallelCommandArgs {
  readonly items: readonly JsonValue[];
  readonly concurrency: number;
}

interface CommandBaseEnvelope {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "command";
  readonly invocationId: string;
  readonly runId: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly argDigest: string;
  readonly schemaDigest: string | null;
  readonly branchCount: number | null;
  readonly concurrency: number | null;
}

export interface AgentCommandEnvelope extends CommandBaseEnvelope {
  readonly kind: "agent";
  readonly args: AgentCommandArgs;
  readonly schema: SchemaDescriptor;
  readonly schemaDigest: string;
  readonly branchCount: null;
  readonly concurrency: null;
}
export interface ExecCommandEnvelope extends CommandBaseEnvelope {
  readonly kind: "exec";
  readonly args: ExecCommandArgs;
  readonly schema: null;
  readonly schemaDigest: null;
  readonly branchCount: null;
  readonly concurrency: null;
}
export interface GateCommandEnvelope extends CommandBaseEnvelope {
  readonly kind: "gate";
  readonly args: GateCommandArgs;
  readonly schema: null;
  readonly schemaDigest: null;
  readonly branchCount: null;
  readonly concurrency: null;
}
export interface SleepCommandEnvelope extends CommandBaseEnvelope {
  readonly kind: "sleep";
  readonly args: SleepCommandArgs;
  readonly schema: null;
  readonly schemaDigest: null;
  readonly branchCount: null;
  readonly concurrency: null;
}
export interface ParallelCommandEnvelope extends CommandBaseEnvelope {
  readonly kind: "parallel";
  readonly args: ParallelCommandArgs;
  readonly schema: null;
  readonly schemaDigest: null;
  readonly branchCount: number;
  readonly concurrency: number;
}

export type CommandEnvelope =
  | AgentCommandEnvelope
  | ExecCommandEnvelope
  | GateCommandEnvelope
  | SleepCommandEnvelope
  | ParallelCommandEnvelope;

function zodMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return "invalid value";
  const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
  return `${path}: ${issue.message}`.slice(0, FAILURE_MESSAGE_LIMIT);
}

function parseStrict<T>(
  schema: z.ZodType<T>,
  value: unknown,
  code: V2ErrorCode,
  label: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ArgosV2Error(code, `${label}: ${zodMessage(parsed.error)}`);
  }
  return parsed.data;
}

function assertDigest(expected: string, actual: string, label: string): void {
  if (expected !== actual) {
    throw new ArgosV2Error("digest_mismatch", `${label} digest does not match its canonical bytes`);
  }
}

export function validateCommandEnvelope(value: unknown): CommandEnvelope {
  const parsed = parseStrict(CommandEnvelopeSchema, value, "invalid_command", "command envelope");
  validateJsonValue(parsed.args, { maxBytes: V2_LIMITS.maxJsonValueBytes });
  if (parsed.kind === "agent") {
    const args = normalizeAgentCommandArgs(parsed.args);
    const argDigest = canonicalJsonDigest(args, { maxDepth: JSON_MAX_DEPTH });
    assertDigest(parsed.argDigest, argDigest, "command argument");
    const schema = validateSchemaDescriptor(parsed.schema);
    assertDigest(parsed.schemaDigest, schemaDigest(schema), "command schema");
    return { ...parsed, args, schema } as unknown as AgentCommandEnvelope;
  }
  if (parsed.kind === "exec") {
    const args = normalizeExecCommandArgs(parsed.args);
    const argDigest = canonicalJsonDigest(args, { maxDepth: JSON_MAX_DEPTH });
    assertDigest(parsed.argDigest, argDigest, "command argument");
    return { ...parsed, args } as unknown as ExecCommandEnvelope;
  }
  const argDigest = canonicalJsonDigest(parsed.args, { maxDepth: JSON_MAX_DEPTH });
  assertDigest(parsed.argDigest, argDigest, "command argument");
  if (parsed.kind === "parallel") {
    if (parsed.args.items.length !== parsed.branchCount) {
      throw new ArgosV2Error("invalid_command", "parallel branchCount must equal the input item count");
    }
    if (parsed.args.concurrency !== parsed.concurrency) {
      throw new ArgosV2Error("invalid_command", "parallel concurrency must equal the effective concurrency");
    }
    if (parsed.branchCount === 0) {
      if (parsed.concurrency !== 0) {
        throw new ArgosV2Error("invalid_command", "empty parallel input must freeze concurrency 0");
      }
    } else if (
      parsed.concurrency < 1 ||
      parsed.concurrency > Math.min(parsed.branchCount, V2_LIMITS.maxConcurrentWorkersPerRun)
    ) {
      throw new ArgosV2Error(
        "invalid_command",
        `parallel concurrency must be between 1 and ${String(Math.min(parsed.branchCount, V2_LIMITS.maxConcurrentWorkersPerRun))}`,
      );
    }
  }
  return parsed as unknown as CommandEnvelope;
}

// ------------------------------------------------------------------ result envelopes

const ResultBaseFields = {
  protocol: ProtocolMajorSchema,
  version: ContractVersionSchema,
  type: z.literal("result"),
  invocationId: InvocationIdSchema,
  runId: RunIdSchema,
  branchPath: BranchPathSchema,
  ordinal: OrdinalSchema,
  kind: OperationKindSchema,
  argDigest: DigestSchema,
  schemaDigest: DigestSchema.nullable(),
};

export const SettledResultEnvelopeSchema = z.strictObject({
  ...ResultBaseFields,
  status: z.literal("settled"),
  value: z.unknown(),
});

export const FailedResultEnvelopeSchema = z.strictObject({
  ...ResultBaseFields,
  status: z.literal("failed"),
  failure: FailureSchema,
});

export const ResultEnvelopeSchema = z.discriminatedUnion("status", [
  SettledResultEnvelopeSchema,
  FailedResultEnvelopeSchema,
]);

interface ResultBaseEnvelope {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "result";
  readonly invocationId: string;
  readonly runId: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly kind: OperationKind;
  readonly argDigest: string;
  readonly schemaDigest: string | null;
}

export interface SettledResultEnvelope extends ResultBaseEnvelope {
  readonly status: "settled";
  readonly value: JsonValue;
}
export interface FailedResultEnvelope extends ResultBaseEnvelope {
  readonly status: "failed";
  readonly failure: Failure;
}
export type ResultEnvelope = SettledResultEnvelope | FailedResultEnvelope;

export function validateResultEnvelope(value: unknown): ResultEnvelope {
  const parsed = parseStrict(ResultEnvelopeSchema, value, "invalid_result", "result envelope");
  if (parsed.kind === "agent") {
    if (parsed.schemaDigest === null) {
      throw new ArgosV2Error("invalid_result", "agent results require a schemaDigest");
    }
  } else if (parsed.schemaDigest !== null) {
    throw new ArgosV2Error("invalid_result", "non-agent results must carry a null schemaDigest");
  }
  if (parsed.kind === "exec" && parsed.status === "settled") {
    validateExecResultValue(parsed.value);
  }
  if (parsed.status === "settled") {
    const valueBytes = canonicalJsonByteLength(parsed.value, { maxDepth: JSON_MAX_DEPTH });
    if (valueBytes > V2_LIMITS.maxResultBytes) {
      throw new ArgosV2Error(
        "result_too_large",
        `result value is ${String(valueBytes)} bytes; cap is ${String(V2_LIMITS.maxResultBytes)}`,
      );
    }
    validateJsonValue(parsed.value, { maxBytes: V2_LIMITS.maxResultBytes });
    return {
      ...parsed,
      value: parsed.value as JsonValue,
    } as unknown as SettledResultEnvelope;
  }
  return parsed as unknown as FailedResultEnvelope;
}

// ------------------------------------------------------------------ artifact envelope

const ArtifactBlobSchema = z.strictObject({
  content: z.string(),
  bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  sha256: DigestSchema,
});

const ArtifactVersionsSchema = z.strictObject({
  sdk: VersionLabelSchema,
  compiler: VersionLabelSchema,
  runtime: VersionLabelSchema,
});

const ArtifactFeaturesSchema = z.strictObject({
  agentOptionsCwd: z.literal(1),
  agentOptionsTimeoutMs: z.literal(1).optional(),
  gateOptionsWithComment: z.literal(1).optional(),
  agentSessions: z.literal(1).optional(),
});

export const ArtifactEnvelopeSchema = z.strictObject({
  protocol: ProtocolMajorSchema,
  version: ContractVersionSchema,
  type: z.literal("artifact"),
  source: ArtifactBlobSchema,
  compiled: ArtifactBlobSchema,
  inputSchema: z.unknown(),
  inputSchemaDigest: DigestSchema,
  versions: ArtifactVersionsSchema,
  features: ArtifactFeaturesSchema.optional(),
});

export interface ArtifactBlob {
  readonly content: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ArtifactVersions {
  readonly sdk: string;
  readonly compiler: string;
  readonly runtime: string;
}

export interface ArtifactFeatures {
  /** Legacy artifacts without this marker keep pre-issue-#52 agent option parsing. */
  readonly agentOptionsCwd: 1;
  /** Legacy artifacts without this marker keep pre-issue-#53 `timeoutMs` parsing. */
  readonly agentOptionsTimeoutMs?: 1;
  /** Legacy artifacts without this marker keep pre-issue-#55 `ctx.gate` option/result parsing. */
  readonly gateOptionsWithComment?: 1;
  /** Legacy artifacts without this marker do not expose `ctx.session` / session sends. */
  readonly agentSessions?: 1;
}

export interface ArtifactEnvelope {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "artifact";
  readonly source: ArtifactBlob;
  readonly compiled: ArtifactBlob;
  readonly inputSchema: SchemaDescriptor;
  readonly inputSchemaDigest: string;
  readonly versions: ArtifactVersions;
  readonly features?: ArtifactFeatures;
}

function validateBlob(
  blob: { readonly content: string; readonly bytes: number; readonly sha256: string },
  cap: number,
  tooLargeCode: V2ErrorCode,
  label: string,
): void {
  const bytes = encodeUtf8(blob.content).byteLength;
  if (bytes > cap) {
    throw new ArgosV2Error(tooLargeCode, `${label} is ${String(bytes)} bytes; cap is ${String(cap)}`);
  }
  if (bytes !== blob.bytes) {
    throw new ArgosV2Error("invalid_artifact", `${label} byte length does not match its content`);
  }
  assertDigest(blob.sha256, sha256HexText(blob.content), label);
}

export function validateArtifactEnvelope(value: unknown): ArtifactEnvelope {
  const parsed = parseStrict(ArtifactEnvelopeSchema, value, "invalid_artifact", "artifact envelope");
  validateBlob(parsed.source, V2_LIMITS.maxSourceBytes, "source_too_large", "artifact source");
  validateBlob(parsed.compiled, V2_LIMITS.maxFrameBytes, "artifact_too_large", "compiled artifact");
  const schema = validateSchemaDescriptor(parsed.inputSchema);
  assertDigest(parsed.inputSchemaDigest, schemaDigest(schema), "input schema");
  return { ...parsed, inputSchema: schema } as unknown as ArtifactEnvelope;
}

// ------------------------------------------------------------------ run-state envelope

export const RunStatusSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "suspended",
  "completed",
  "failed",
  "cancelled",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

const TerminalResultSchema = z.strictObject({ value: z.unknown() });

export const RunStateEnvelopeSchema = z.strictObject({
  protocol: ProtocolMajorSchema,
  version: ContractVersionSchema,
  type: z.literal("run_state"),
  runId: RunIdSchema,
  status: RunStatusSchema,
  cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  createdAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  result: TerminalResultSchema.nullable(),
  failure: FailureSchema.nullable(),
  suspensionReason: z.string().min(1).max(FAILURE_MESSAGE_LIMIT).refine(noNul, {
    message: "must not contain NUL",
  }).nullable(),
});

export interface RunStateEnvelope {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "run_state";
  readonly runId: string;
  readonly status: RunStatus;
  readonly cursor: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly result: { readonly value: JsonValue } | null;
  readonly failure: Failure | null;
  readonly suspensionReason: string | null;
}

export function validateRunStateEnvelope(value: unknown): RunStateEnvelope {
  const parsed = parseStrict(RunStateEnvelopeSchema, value, "invalid_run_state", "run-state envelope");
  if (parsed.updatedAt < parsed.createdAt) {
    throw new ArgosV2Error("invalid_run_state", "updatedAt must not be earlier than createdAt");
  }
  let result: { readonly value: JsonValue } | null = null;
  if (parsed.status === "completed") {
    const terminalResult = parsed.result;
    if (terminalResult === null || parsed.failure !== null || parsed.suspensionReason !== null) {
      throw new ArgosV2Error(
        "invalid_run_state",
        "completed runs require a result and no failure or suspension reason",
      );
    }
    const valueBytes = canonicalJsonByteLength(terminalResult.value, { maxDepth: JSON_MAX_DEPTH });
    if (valueBytes > V2_LIMITS.maxResultBytes) {
      throw new ArgosV2Error(
        "result_too_large",
        `terminal result is ${String(valueBytes)} bytes; cap is ${String(V2_LIMITS.maxResultBytes)}`,
      );
    }
    result = {
      value: validateJsonValue(terminalResult.value, { maxBytes: V2_LIMITS.maxResultBytes }),
    };
  } else if (parsed.status === "failed") {
    if (parsed.result !== null || parsed.failure === null || parsed.suspensionReason !== null) {
      throw new ArgosV2Error(
        "invalid_run_state",
        "failed runs require a failure and no result or suspension reason",
      );
    }
  } else if (parsed.status === "suspended") {
    if (parsed.result !== null || parsed.failure !== null || parsed.suspensionReason === null) {
      throw new ArgosV2Error(
        "invalid_run_state",
        "suspended runs require a suspension reason and no result or failure",
      );
    }
  } else if (
    parsed.result !== null ||
    parsed.failure !== null ||
    parsed.suspensionReason !== null
  ) {
    throw new ArgosV2Error(
      "invalid_run_state",
      `${parsed.status} runs must not carry a result, failure or suspension reason`,
    );
  }
  return { ...parsed, result } as unknown as RunStateEnvelope;
}

// ------------------------------------------------------------------ event envelopes

export const EventKindSchema = z.enum([
  "run_admitted",
  "run_started",
  "operation_intent",
  "operation_settled",
  "operation_failed",
  "gate_pending",
  "gate_decided",
  "checkout_waiting",
  "checkout_held",
  "checkout_acknowledged",
  "run_suspended",
  "run_resumed",
  "run_completed",
  "run_failed",
  "run_cancelled",
]);
export type EventKind = z.infer<typeof EventKindSchema>;

const AttemptNumberSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable();

export const EventPayloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("run_admitted") }),
  z.strictObject({ kind: z.literal("run_started") }),
  z.strictObject({
    kind: z.literal("operation_intent"),
    operationKey: OperationKeySchema,
    branchPath: BranchPathSchema,
    ordinal: OrdinalSchema,
    operationKind: OperationKindSchema,
    command: z.string().regex(EXEC_COMMAND_NAME_PATTERN).optional(),
  }),
  z.strictObject({
    kind: z.literal("operation_settled"),
    operationKey: OperationKeySchema,
    operationKind: OperationKindSchema,
    attempt: AttemptNumberSchema,
    command: z.string().regex(EXEC_COMMAND_NAME_PATTERN).optional(),
    exitCode: z.number().int().min(0).max(255).optional(),
    startedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    durationMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }),
  z.strictObject({
    kind: z.literal("operation_failed"),
    operationKey: OperationKeySchema,
    operationKind: OperationKindSchema,
    code: ErrorCodeSchema,
    attempt: AttemptNumberSchema,
    command: z.string().regex(EXEC_COMMAND_NAME_PATTERN).optional(),
    startedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    durationMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }),
  z.strictObject({
    kind: z.literal("gate_pending"),
    gateId: GateIdSchema,
    operationKey: OperationKeySchema,
  }),
  z.strictObject({
    kind: z.literal("gate_decided"),
    gateId: GateIdSchema,
    operationKey: OperationKeySchema,
    decision: z.string().min(1).max(FAILURE_MESSAGE_LIMIT),
  }),
  z.strictObject({
    kind: z.literal("checkout_waiting"),
    operationKey: OperationKeySchema,
    branchPath: BranchPathSchema,
    mode: AgentWriteModeSchema,
    reason: z.enum(["queue", "capacity"]),
    checkout: DigestSchema,
    blockingRunId: RunIdSchema.optional(),
    blockingAttemptId: z
      .string()
      .min(1)
      .max(OPERATION_KEY_LIMIT)
      .refine(noNul, { message: "must not contain NUL" })
      .optional(),
    blockingGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  }),
  z.strictObject({
    kind: z.literal("checkout_held"),
    operationKey: OperationKeySchema,
    attemptId: z
      .string()
      .min(1)
      .max(OPERATION_KEY_LIMIT)
      .refine(noNul, { message: "must not contain NUL" }),
    mode: AgentWriteModeSchema,
    generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    checkout: DigestSchema,
    reason: z.literal("inspection_hold"),
  }),
  z.strictObject({
    kind: z.literal("checkout_acknowledged"),
    operationKey: OperationKeySchema,
    attemptId: z
      .string()
      .min(1)
      .max(OPERATION_KEY_LIMIT)
      .refine(noNul, { message: "must not contain NUL" }),
    mode: AgentWriteModeSchema,
    generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    checkout: DigestSchema,
  }),
  z.strictObject({
    kind: z.literal("run_suspended"),
    reason: z.string().min(1).max(FAILURE_MESSAGE_LIMIT).refine(noNul, {
      message: "must not contain NUL",
    }),
  }),
  z.strictObject({ kind: z.literal("run_resumed") }),
  z.strictObject({ kind: z.literal("run_completed") }),
  z.strictObject({ kind: z.literal("run_failed"), code: ErrorCodeSchema }),
  z.strictObject({ kind: z.literal("run_cancelled") }),
]);
export type EventPayload = z.infer<typeof EventPayloadSchema>;

export const EventEnvelopeSchema = z.strictObject({
  protocol: ProtocolMajorSchema,
  version: ContractVersionSchema,
  type: z.literal("event"),
  runId: RunIdSchema,
  cursor: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  event: EventPayloadSchema,
  detail: z.string().optional(),
});

export interface EventEnvelope {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "event";
  readonly runId: string;
  readonly cursor: number;
  readonly at: number;
  readonly event: EventPayload;
  readonly detail?: string;
}

export function validateEventEnvelope(value: unknown): EventEnvelope {
  const parsed = parseStrict(EventEnvelopeSchema, value, "invalid_event", "event envelope");
  const bytes = canonicalJsonByteLength(parsed, { maxDepth: JSON_MAX_DEPTH });
  if (bytes > V2_LIMITS.eventBytes) {
    throw new ArgosV2Error(
      "event_too_large",
      `event is ${String(bytes)} bytes; cap is ${String(V2_LIMITS.eventBytes)}`,
    );
  }
  return parsed as unknown as EventEnvelope;
}

/** Validate a per-run sequence: one run id and strictly increasing cursor values. */
export function validateEventSequence(events: readonly unknown[]): EventEnvelope[] {
  if (events.length > V2_LIMITS.queuedEvents) {
    throw new ArgosV2Error(
      "event_queue_limit",
      `event sequence has ${String(events.length)} entries; cap is ${String(V2_LIMITS.queuedEvents)}`,
    );
  }
  const validated: EventEnvelope[] = [];
  let runId: string | undefined;
  let cursor = 0;
  for (const entry of events) {
    const event = validateEventEnvelope(entry);
    if (runId !== undefined && event.runId !== runId) {
      throw new ArgosV2Error("invalid_event", "an event sequence must belong to one run");
    }
    if (event.cursor <= cursor) {
      throw new ArgosV2Error("invalid_event", "event cursors must strictly increase within a run");
    }
    runId = event.runId;
    cursor = event.cursor;
    validated.push(event);
  }
  return validated;
}

// ------------------------------------------------------------------ RPC envelopes

export const RpcMethodSchema = z.enum([
  "daemon.hello",
  "daemon.status",
  "daemon.stop",
  "run.submit",
  "run.status",
  "run.list",
  "run.wait",
  "run.cancel",
  "run.resume",
  "gate.list",
  "gate.decide",
  "checkout.acknowledge",
  "events.watch",
]);
export type RpcMethod = z.infer<typeof RpcMethodSchema>;

export const RpcRequestEnvelopeSchema = z.strictObject({
  protocol: ProtocolMajorSchema,
  version: ContractVersionSchema,
  type: z.literal("request"),
  id: IdentifierSchema,
  method: RpcMethodSchema,
  params: z.unknown(),
});

export interface RpcRequestEnvelope {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "request";
  readonly id: string;
  readonly method: RpcMethod;
  readonly params: JsonValue;
}

export const RpcErrorSchema = z.strictObject({
  code: ErrorCodeSchema,
  message: z.string().min(1).max(FAILURE_MESSAGE_LIMIT).refine(noNul, {
    message: "must not contain NUL",
  }),
  runId: RunIdSchema.optional(),
});
export type RpcErrorPayload = z.infer<typeof RpcErrorSchema>;

const RpcResponseBaseFields = {
  protocol: ProtocolMajorSchema,
  version: ContractVersionSchema,
  type: z.literal("response"),
  id: IdentifierSchema,
};

export const RpcSuccessResponseEnvelopeSchema = z.strictObject({
  ...RpcResponseBaseFields,
  ok: z.literal(true),
  result: z.unknown(),
});

export const RpcErrorResponseEnvelopeSchema = z.strictObject({
  ...RpcResponseBaseFields,
  ok: z.literal(false),
  error: RpcErrorSchema,
});

export const RpcResponseEnvelopeSchema = z.discriminatedUnion("ok", [
  RpcSuccessResponseEnvelopeSchema,
  RpcErrorResponseEnvelopeSchema,
]);

export interface RpcSuccessResponseEnvelope {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "response";
  readonly id: string;
  readonly ok: true;
  readonly result: JsonValue;
}

export interface RpcErrorResponseEnvelope {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "response";
  readonly id: string;
  readonly ok: false;
  readonly error: RpcErrorPayload;
}

export type RpcResponseEnvelope = RpcSuccessResponseEnvelope | RpcErrorResponseEnvelope;
export type RpcEnvelope = RpcRequestEnvelope | RpcResponseEnvelope;

export function validateRpcRequestEnvelope(value: unknown): RpcRequestEnvelope {
  const parsed = parseStrict(RpcRequestEnvelopeSchema, value, "invalid_rpc", "RPC request envelope");
  validateJsonValue(parsed.params, { maxDepth: JSON_MAX_DEPTH });
  const bytes = canonicalJsonByteLength(parsed.params, { maxDepth: JSON_MAX_DEPTH });
  if (bytes > V2_LIMITS.maxFrameBytes) {
    throw new ArgosV2Error(
      "frame_too_large",
      `RPC params are ${String(bytes)} bytes; frame cap is ${String(V2_LIMITS.maxFrameBytes)}`,
    );
  }
  return { ...parsed, params: parsed.params as JsonValue } as unknown as RpcRequestEnvelope;
}

export function validateRpcResponseEnvelope(value: unknown): RpcResponseEnvelope {
  const parsed = parseStrict(RpcResponseEnvelopeSchema, value, "invalid_rpc", "RPC response envelope");
  if (parsed.ok) {
    validateJsonValue(parsed.result, { maxDepth: JSON_MAX_DEPTH });
    const bytes = canonicalJsonByteLength(parsed.result, { maxDepth: JSON_MAX_DEPTH });
    if (bytes > V2_LIMITS.maxFrameBytes) {
      throw new ArgosV2Error(
        "frame_too_large",
        `RPC result is ${String(bytes)} bytes; frame cap is ${String(V2_LIMITS.maxFrameBytes)}`,
      );
    }
    return { ...parsed, result: parsed.result as JsonValue } as unknown as RpcSuccessResponseEnvelope;
  }
  return parsed as unknown as RpcErrorResponseEnvelope;
}

export function validateRpcEnvelope(value: unknown): RpcEnvelope {
  if (typeof value === "object" && value !== null) {
    const type = (value as Record<string, unknown>)["type"];
    if (type === "request") return validateRpcRequestEnvelope(value);
    if (type === "response") return validateRpcResponseEnvelope(value);
  }
  throw new ArgosV2Error("invalid_rpc", "RPC envelope type must be request or response");
}
