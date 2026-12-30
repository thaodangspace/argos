/**
 * Strict private single-use channel between the trusted host and the isolated helper.
 *
 * One helper process receives exactly one bounded `helper_request` frame on a private pipe and
 * writes at most one bounded `helper_response` frame to stdout. Replies are validated against the
 * strict versioned schemas below: wrong protocol/version, a mismatched channel or mode, extra
 * fields, unknown error codes, oversized diagnostics or trailing frame bytes are rejected. A
 * frame-level rejection before the request was parsed may carry `channelId: null` only for the
 * stable `frame_too_large`/`invalid_frame` codes.
 */

import { z } from "zod";

import {
  BRANCH_PATH_LIMIT,
  DigestSchema,
  ErrorCodeSchema,
  FAILURE_MESSAGE_LIMIT,
  GATE_CHOICE_LIMIT,
  GATE_CHOICES_LIMIT,
  GATE_QUESTION_LIMIT,
  parseGateResultValue,
  OPERATION_KEY_LIMIT,
  EXEC_ARG_LENGTH_LIMIT,
  EXEC_ARGS_LIMIT,
  EXEC_COMMAND_NAME_PATTERN,
  SESSION_RESUME_ID_LIMIT,
  isBoundedSessionResumeId,
  CallTimeoutMsSchema,
  CwdPathSchema,
  normalizeAgentCommandArgs,
  normalizeExecCommandArgs,
  validateExecResultValue,
  V2_CONTRACT_VERSION,
  V2_LIMITS,
  V2_PROTOCOL_MAJOR,
  validateSchemaDescriptor,
  FailureSchema,
  type Failure,
} from "../contracts.js";
import { ArgosV2Error, type V2ErrorCode } from "../errors.js";
import {
  canonicalJson,
  canonicalJsonDigest,
  decodeJsonFrame,
  encodeJsonFrame,
  encodeUtf8,
  JSON_MAX_DEPTH,
  validateJsonValue,
  type JsonValue,
} from "../json.js";

export type HelperMode = "compile" | "schema" | "replay";

const CHANNEL_ID_PATTERN = /^[0-9a-f]{32}$/u;
const VERSION_LABEL_PATTERN = /^[^\0]{1,64}$/u;

const ChannelIdSchema = z.string().regex(CHANNEL_ID_PATTERN, {
  message: "channelId must be 32 lower-case hex characters",
});
const VersionLabelSchema = z.string().regex(VERSION_LABEL_PATTERN, {
  message: "version label must be 1..64 NUL-free characters",
});
const ModeSchema = z.enum(["compile", "schema", "replay"]);
const NoNulString = z.string().refine((value) => !value.includes("\0"), {
  message: "must not contain NUL",
});
const ReplayIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !value.includes("\0"), { message: "must not contain NUL" });
const ReplayBranchPathSchema = z.string().max(BRANCH_PATH_LIMIT).regex(/^(?:[0-9]+\.[0-9]+(?:\/[0-9]+\.[0-9]+)*)?$/u, {
  message: "branchPath must be empty or ordinal.index segments separated by /",
});
const ReplayOrdinalSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const ReplayOperationKeySchema = z
  .string()
  .min(1)
  .max(OPERATION_KEY_LIMIT)
  .refine((value) => !value.includes("\0"), { message: "must not contain NUL" });
const ReplayFailureSchema = z.strictObject({
  code: ErrorCodeSchema,
  message: z.string().min(1).max(FAILURE_MESSAGE_LIMIT).refine((value) => !value.includes("\0"), {
    message: "must not contain NUL",
  }),
});
const ReplayConsumedJsonValueSchema = z.unknown().refine((value) => value !== undefined, {
  message: "a JSON value must be present",
});
export interface ReplayConsumedEntry {
  readonly key: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly kind: "agent" | "exec" | "gate" | "parallel" | "sleep";
  readonly args: JsonValue;
  readonly schema: JsonValue | null;
}
const ReplayConsumedEntrySchema = z.strictObject({
  key: ReplayOperationKeySchema,
  branchPath: ReplayBranchPathSchema,
  ordinal: ReplayOrdinalSchema,
  kind: z.enum(["agent", "exec", "gate", "parallel", "sleep"]),
  args: ReplayConsumedJsonValueSchema,
  schema: ReplayConsumedJsonValueSchema,
}) as unknown as z.ZodType<ReplayConsumedEntry>;
const ReplayConsumedSchema = z.array(ReplayConsumedEntrySchema).max(1_000);
const ReplayPendingKeysSchema = z.array(ReplayOperationKeySchema).max(1_024);

export const CompileHelperResultSchema = z.strictObject({
  compiled: z.string().max(V2_LIMITS.maxFrameBytes),
  sourceDigest: DigestSchema,
  compiledDigest: DigestSchema,
  runtimeVersion: VersionLabelSchema,
});

export const SchemaHelperResultSchema = z.strictObject({
  inputSchema: z.unknown(),
  inputSchemaDigest: DigestSchema,
  inputSchemaBytes: z.number().int().min(0).max(V2_LIMITS.schemaBytes),
  compiledDigest: DigestSchema,
  runtimeVersion: VersionLabelSchema,
}).refine((value) => Object.prototype.hasOwnProperty.call(value, "inputSchema"), {
  message: "schema helper result is missing inputSchema",
});

export interface CompileHelperResult {
  readonly compiled: string;
  readonly sourceDigest: string;
  readonly compiledDigest: string;
  readonly runtimeVersion: string;
}

export interface SchemaHelperResult {
  readonly inputSchema: unknown;
  readonly inputSchemaDigest: string;
  readonly inputSchemaBytes: number;
  readonly compiledDigest: string;
  readonly runtimeVersion: string;
}

export const HelperErrorSchema = z.strictObject({
  code: ErrorCodeSchema,
  message: z.string().min(1).max(FAILURE_MESSAGE_LIMIT).refine((value) => !value.includes("\0"), {
    message: "must not contain NUL",
  }),
  diagnostics: z
    .array(z.string().max(500).refine((value) => !value.includes("\0"), { message: "must not contain NUL" }))
    .max(20)
    .optional(),
});
export type HelperErrorPayload = z.infer<typeof HelperErrorSchema>;

const BaseResponseFields = {
  protocol: z.literal(V2_PROTOCOL_MAJOR),
  version: z.literal(V2_CONTRACT_VERSION),
  type: z.literal("helper_response"),
  mode: ModeSchema,
};

const ReplayAgentArgsSchema = z
  .strictObject({
    role: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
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
const ReplayGateArgsSchema = z.strictObject({
  question: z
    .string()
    .min(1)
    .max(GATE_QUESTION_LIMIT)
    .refine((value) => !value.includes("\0"), { message: "must not contain NUL" }),
  choices: z
    .array(
      z
        .string()
        .min(1)
        .max(GATE_CHOICE_LIMIT)
        .refine((value) => !value.includes("\0"), { message: "must not contain NUL" }),
    )
    .min(1)
    .max(GATE_CHOICES_LIMIT)
    .refine((choices) => new Set(choices).size === choices.length, {
      message: "choices must be unique",
    }),
  withComment: z.literal(true).optional(),
});
const ReplaySleepArgsSchema = z.strictObject({
  ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
const ReplayExecArgsSchema = z.strictObject({
  command: z.string().regex(EXEC_COMMAND_NAME_PATTERN),
  args: z
    .array(z.string().max(EXEC_ARG_LENGTH_LIMIT).refine((value) => !value.includes("\0"), { message: "must not contain NUL" }))
    .max(EXEC_ARGS_LIMIT),
  cwd: CwdPathSchema.optional(),
  timeoutMs: CallTimeoutMsSchema.optional(),
});
const ReplayParallelArgsSchema = z.strictObject({
  items: z.array(z.unknown()).max(V2_LIMITS.maxFanout),
  concurrency: z.number().int().min(0).max(V2_LIMITS.maxConcurrentWorkersPerRun),
});

export const ReplayAgentCommandDraftSchema = z.strictObject({
  kind: z.literal("agent"),
  branchPath: ReplayBranchPathSchema,
  ordinal: ReplayOrdinalSchema,
  args: ReplayAgentArgsSchema,
  schema: z.unknown(),
});
export const ReplayGateCommandDraftSchema = z.strictObject({
  kind: z.literal("gate"),
  branchPath: ReplayBranchPathSchema,
  ordinal: ReplayOrdinalSchema,
  args: ReplayGateArgsSchema,
  schema: z.null(),
});
export const ReplaySleepCommandDraftSchema = z.strictObject({
  kind: z.literal("sleep"),
  branchPath: ReplayBranchPathSchema,
  ordinal: ReplayOrdinalSchema,
  args: ReplaySleepArgsSchema,
  schema: z.null(),
});
export const ReplayExecCommandDraftSchema = z.strictObject({
  kind: z.literal("exec"),
  branchPath: ReplayBranchPathSchema,
  ordinal: ReplayOrdinalSchema,
  args: ReplayExecArgsSchema,
  schema: z.null(),
});
export const ReplayParallelCommandDraftSchema = z.strictObject({
  kind: z.literal("parallel"),
  branchPath: ReplayBranchPathSchema,
  ordinal: ReplayOrdinalSchema,
  args: ReplayParallelArgsSchema,
  schema: z.null(),
});
export const ReplayCommandDraftSchema = z.discriminatedUnion("kind", [
  ReplayAgentCommandDraftSchema,
  ReplayExecCommandDraftSchema,
  ReplayGateCommandDraftSchema,
  ReplaySleepCommandDraftSchema,
  ReplayParallelCommandDraftSchema,
]);
export type ReplayCommandDraft = z.infer<typeof ReplayCommandDraftSchema>;

export const ReplayHistoryEntrySchema = z.strictObject({
  key: ReplayOperationKeySchema,
  branchPath: ReplayBranchPathSchema,
  ordinal: ReplayOrdinalSchema,
  kind: z.enum(["agent", "exec", "gate", "parallel", "sleep"]),
  status: z.enum(["pending", "settled", "failed"]),
  argCanonical: z.string().max(V2_LIMITS.maxFrameBytes),
  schemaCanonical: z.string().max(V2_LIMITS.maxFrameBytes).nullable(),
  argDigest: DigestSchema,
  schemaDigest: DigestSchema.nullable(),
  branchCount: z.number().int().min(0).max(V2_LIMITS.maxFanout).nullable(),
  concurrency: z.number().int().min(0).max(V2_LIMITS.maxConcurrentWorkersPerRun).nullable(),
  result: z.unknown().nullable(),
  failure: FailureSchema.nullable(),
  sessionResumeId: z
    .string()
    .refine((value) => isBoundedSessionResumeId(value), {
      message: `sessionResumeId must be a 1..${String(SESSION_RESUME_ID_LIMIT)} character NUL-free string`,
    })
    .optional(),
});
export type ReplayHistoryEntryInput = z.infer<typeof ReplayHistoryEntrySchema>;

export const ReplayOutcomeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("fatal"),
    code: ErrorCodeSchema,
    reason: z
      .string()
      .max(200)
      .refine((value) => !value.includes("\0"), { message: "must not contain NUL" })
      .nullable(),
    message: z.string().min(1).max(FAILURE_MESSAGE_LIMIT).refine((value) => !value.includes("\0"), {
      message: "must not contain NUL",
    }),
  }),
  z.strictObject({
    kind: z.literal("complete"),
    result: z.unknown(),
    consumed: ReplayConsumedSchema,
  }),
  z.strictObject({
    kind: z.literal("operation_failure"),
    failure: ReplayFailureSchema,
    consumed: ReplayConsumedSchema,
  }),
  z.strictObject({
    kind: z.literal("blocked"),
    commands: z.array(ReplayCommandDraftSchema).max(64),
    pendingKeys: ReplayPendingKeysSchema,
    consumed: ReplayConsumedSchema,
  }),
]);
export type ReplayOutcome = z.infer<typeof ReplayOutcomeSchema>;

export const ReplayHelperResultSchema = z.strictObject({
  invocationId: ReplayIdentifierSchema,
  runId: ReplayIdentifierSchema,
  runtimeVersion: VersionLabelSchema,
  outcome: ReplayOutcomeSchema,
});
export interface ReplayHelperResult {
  readonly invocationId: string;
  readonly runId: string;
  readonly runtimeVersion: string;
  readonly outcome: ReplayOutcome;
}

export const HelperCompileSuccessSchema = z.strictObject({
  ...BaseResponseFields,
  channelId: ChannelIdSchema,
  mode: z.literal("compile"),
  ok: z.literal(true),
  result: CompileHelperResultSchema,
});

export const HelperSchemaSuccessSchema = z.strictObject({
  ...BaseResponseFields,
  channelId: ChannelIdSchema,
  mode: z.literal("schema"),
  ok: z.literal(true),
  result: SchemaHelperResultSchema,
});

export const HelperReplaySuccessSchema = z.strictObject({
  ...BaseResponseFields,
  channelId: ChannelIdSchema,
  mode: z.literal("replay"),
  ok: z.literal(true),
  result: ReplayHelperResultSchema,
});

export const HelperFailureSchema = z.strictObject({
  ...BaseResponseFields,
  channelId: ChannelIdSchema.nullable(),
  ok: z.literal(false),
  error: HelperErrorSchema,
});

export const HelperResponseSchema = z.union([
  HelperCompileSuccessSchema,
  HelperSchemaSuccessSchema,
  HelperReplaySuccessSchema,
  HelperFailureSchema,
]);

export const SupportedOperationSchema = z.enum(["agent", "parallel", "gate", "sleep", "exec", "session"]);
export type SupportedOperation = z.infer<typeof SupportedOperationSchema>;

export const HelperCompileRequestSchema = z.strictObject({
  protocol: z.literal(V2_PROTOCOL_MAJOR),
  version: z.literal(V2_CONTRACT_VERSION),
  type: z.literal("helper_request"),
  channelId: ChannelIdSchema,
  mode: z.literal("compile"),
  source: z.string(),
  sdkTypes: NoNulString.max(V2_LIMITS.maxFrameBytes),
  sdkVersion: z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u, {
    message: "sdkVersion must be an exact stable version",
  }),
  supportedOperations: z.array(SupportedOperationSchema).min(1).max(6).optional(),
});

export const HelperSchemaRequestSchema = z.strictObject({
  protocol: z.literal(V2_PROTOCOL_MAJOR),
  version: z.literal(V2_CONTRACT_VERSION),
  type: z.literal("helper_request"),
  channelId: ChannelIdSchema,
  mode: z.literal("schema"),
  compiled: z.string(),
  sdkRuntime: z.string(),
});

export const HelperReplayRequestSchema = z.strictObject({
  protocol: z.literal(V2_PROTOCOL_MAJOR),
  version: z.literal(V2_CONTRACT_VERSION),
  type: z.literal("helper_request"),
  channelId: ChannelIdSchema,
  mode: z.literal("replay"),
  invocationId: ReplayIdentifierSchema,
  runId: ReplayIdentifierSchema,
  compiled: z.string(),
  sdkRuntime: z.string(),
  input: z.unknown(),
  history: z.array(ReplayHistoryEntrySchema).max(1_000),
  wallMs: z.number().int().min(1).max(V2_LIMITS.evalWallMs),
  maxFanout: z.number().int().min(1).max(V2_LIMITS.maxFanout),
  maxConcurrentWorkersPerRun: z.number().int().min(1).max(V2_LIMITS.maxConcurrentWorkersPerRun),
  agentOptionsCwd: z.boolean().optional(),
  agentOptionsTimeoutMs: z.boolean().optional(),
  gateOptionsWithComment: z.boolean().optional(),
  agentSessions: z.boolean().optional(),
});

export interface HelperReplayRequest {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "helper_request";
  readonly channelId: string;
  readonly mode: "replay";
  readonly invocationId: string;
  readonly runId: string;
  readonly compiled: string;
  readonly sdkRuntime: string;
  readonly input: JsonValue;
  readonly history: readonly ReplayHistoryEntryInput[];
  readonly wallMs: number;
  readonly maxFanout: number;
  readonly maxConcurrentWorkersPerRun: number;
  readonly agentOptionsCwd?: boolean;
  readonly agentOptionsTimeoutMs?: boolean;
  readonly gateOptionsWithComment?: boolean;
  readonly agentSessions?: boolean;
}

export const HelperRequestSchema = z.union([
  HelperCompileRequestSchema,
  HelperSchemaRequestSchema,
  HelperReplayRequestSchema,
]);

export interface HelperCompileRequest {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "helper_request";
  readonly channelId: string;
  readonly mode: "compile";
  readonly source: string;
  readonly sdkTypes: string;
  readonly sdkVersion: string;
  readonly supportedOperations?: readonly SupportedOperation[];
}

export interface HelperSchemaRequest {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "helper_request";
  readonly channelId: string;
  readonly mode: "schema";
  readonly compiled: string;
  readonly sdkRuntime: string;
}

export type HelperRequest = HelperCompileRequest | HelperSchemaRequest | HelperReplayRequest;

export type HelperReply =
  | {
      readonly ok: true;
      readonly mode: "compile";
      readonly channelId: string;
      readonly result: CompileHelperResult;
    }
  | {
      readonly ok: true;
      readonly mode: "schema";
      readonly channelId: string;
      readonly result: SchemaHelperResult;
    }
  | {
      readonly ok: true;
      readonly mode: "replay";
      readonly channelId: string;
      readonly result: ReplayHelperResult;
    }
  | {
      readonly ok: false;
      readonly mode: HelperMode;
      readonly channelId: string | null;
      readonly error: HelperErrorPayload;
    };

function rejectMalformed(message: string): never {
  throw new ArgosV2Error("invalid_frame", message);
}

/** Encode one strict helper request as the single length-prefixed private channel frame. */
function validateReplayValue(value: unknown, maxBytes: number, label: string): JsonValue {
  try {
    return validateJsonValue(value, { maxBytes });
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("invalid_frame", `${label} is not finite bounded JSON`);
  }
}

function validateReplayHistoryEntry(entry: ReplayHistoryEntryInput): void {
  if (entry.result !== null) validateReplayValue(entry.result, V2_LIMITS.maxResultBytes, "history result");
  if (entry.kind === "parallel") {
    if (
      entry.status !== "settled" ||
      entry.result !== null ||
      entry.failure !== null ||
      entry.schemaCanonical !== null ||
      entry.schemaDigest !== null ||
      entry.branchCount === null ||
      entry.concurrency === null ||
      entry.branchCount > V2_LIMITS.maxFanout ||
      (entry.branchCount === 0
        ? entry.concurrency !== 0
        : entry.concurrency < 1 ||
          entry.concurrency > Math.min(entry.branchCount, V2_LIMITS.maxConcurrentWorkersPerRun))
    ) {
      throw new ArgosV2Error("invalid_result", "parallel replay history entry shape is invalid");
    }
  } else if (entry.kind === "exec") {
    if (
      entry.schemaCanonical !== null ||
      entry.schemaDigest !== null ||
      entry.branchCount !== null ||
      entry.concurrency !== null
    ) {
      throw new ArgosV2Error("invalid_result", "exec replay history entry shape is invalid");
    }
    if (entry.status === "failed" && entry.failure === null) {
      throw new ArgosV2Error("invalid_result", "failed replay history needs a failure");
    }
    if (entry.status === "settled") {
      if (entry.result === null) {
        throw new ArgosV2Error("invalid_result", "settled exec replay history needs a result");
      }
      validateExecResultValue(entry.result);
    }
  } else if (entry.kind === "gate" || entry.kind === "sleep") {
    if (
      entry.schemaCanonical !== null ||
      entry.schemaDigest !== null ||
      entry.branchCount !== null ||
      entry.concurrency !== null
    ) {
      throw new ArgosV2Error("invalid_result", `${entry.kind} replay history entry shape is invalid`);
    }
    if (entry.status === "failed" && entry.failure === null) {
      throw new ArgosV2Error("invalid_result", "failed replay history needs a failure");
    }
  } else if (entry.status === "settled" && entry.result === null) {
    throw new ArgosV2Error("invalid_result", "settled replay history needs a result");
  }
  if (entry.status === "failed" && entry["failure"] === null) {
    throw new ArgosV2Error("invalid_result", "failed replay history needs a failure");
  }
  validateReplayCanonicalDigest(
    entry.argCanonical,
    entry.argDigest,
    V2_LIMITS.maxJsonValueBytes,
    "history argument",
  );
  let agentSessionEntry = false;
  if (entry.kind === "agent") {
    let rawArgs: unknown;
    try {
      rawArgs = JSON.parse(entry.argCanonical) as unknown;
      const normalized = normalizeAgentCommandArgs(rawArgs);
      agentSessionEntry = normalized.session === true;
      if (canonicalJson(normalized, { maxDepth: JSON_MAX_DEPTH }) !== entry.argCanonical) {
        throw new ArgosV2Error(
          "digest_mismatch",
          "history argument canonical text does not match normalized agent arguments",
        );
      }
    } catch (error) {
      if (error instanceof ArgosV2Error && error.code === "digest_mismatch") throw error;
      throw new ArgosV2Error("invalid_result", "agent replay history arguments are invalid");
    }
  }
  if (entry.sessionResumeId !== undefined) {
    if (
      entry.kind !== "agent" ||
      !agentSessionEntry ||
      entry.status !== "settled" ||
      !isBoundedSessionResumeId(entry.sessionResumeId)
    ) {
      throw new ArgosV2Error("invalid_result", "session resume id is invalid for this history entry");
    }
  } else if (entry.kind === "agent" && agentSessionEntry && entry.status === "settled") {
    throw new ArgosV2Error("invalid_result", "settled session replay history needs a resume id");
  }
  if (entry.kind === "exec") {
    let rawArgs: unknown;
    try {
      rawArgs = JSON.parse(entry.argCanonical) as unknown;
      const normalized = normalizeExecCommandArgs(rawArgs);
      if (canonicalJson(normalized, { maxDepth: JSON_MAX_DEPTH }) !== entry.argCanonical) {
        throw new ArgosV2Error(
          "digest_mismatch",
          "history argument canonical text does not match normalized exec arguments",
        );
      }
    } catch (error) {
      if (error instanceof ArgosV2Error && error.code === "digest_mismatch") throw error;
      throw new ArgosV2Error("invalid_result", "exec replay history arguments are invalid");
    }
  }
  if (entry.schemaCanonical === null || entry.schemaDigest === null) {
    if (entry.schemaCanonical !== null || entry.schemaDigest !== null) {
      throw new ArgosV2Error("digest_mismatch", "history schema canonical and digest must agree");
    }
    if (entry.kind === "gate") {
      let rawArgs: unknown;
      try {
        rawArgs = JSON.parse(entry.argCanonical) as unknown;
      } catch {
        throw new ArgosV2Error("invalid_result", "gate replay history arguments are invalid");
      }
      const parsed = ReplayGateArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        throw new ArgosV2Error("invalid_result", "gate replay history arguments are invalid");
      }
      if (entry.status === "settled") {
        try {
          parseGateResultValue(entry.result, parsed.data);
        } catch {
          throw new ArgosV2Error("invalid_result", "settled gate replay history needs a valid decision result");
        }
      }
    } else if (entry.kind === "sleep") {
      let rawArgs: unknown;
      try {
        rawArgs = JSON.parse(entry.argCanonical) as unknown;
      } catch {
        throw new ArgosV2Error("invalid_result", "sleep replay history arguments are invalid");
      }
      if (!ReplaySleepArgsSchema.safeParse(rawArgs).success) {
        throw new ArgosV2Error("invalid_result", "sleep replay history arguments are invalid");
      }
      if (entry.status === "settled" && entry.result !== null) {
        throw new ArgosV2Error("invalid_result", "settled sleep replay history result must be null");
      }
    }
    return;
  }
  validateReplayCanonicalDigest(
    entry.schemaCanonical,
    entry.schemaDigest,
    V2_LIMITS.schemaBytes,
    "history schema",
  );
}

/** Recompute canonical text and digest; never trust a supplied canonical string on its own. */
function validateReplayCanonicalDigest(
  canonical: string,
  digest: string,
  maxBytes: number,
  label: string,
): void {
  let parsed: JsonValue;
  try {
    parsed = validateJsonValue(JSON.parse(canonical) as unknown, {
      maxDepth: JSON_MAX_DEPTH,
      maxBytes,
    });
  } catch {
    throw new ArgosV2Error("digest_mismatch", `${label} canonical text is invalid`);
  }
  let recomputedCanonical: string;
  let recomputedDigest: string;
  try {
    recomputedCanonical = canonicalJson(parsed, { maxDepth: JSON_MAX_DEPTH });
    recomputedDigest = canonicalJsonDigest(parsed, { maxDepth: JSON_MAX_DEPTH });
  } catch {
    throw new ArgosV2Error("digest_mismatch", `${label} canonical text is invalid`);
  }
  if (recomputedCanonical !== canonical || recomputedDigest !== digest) {
    throw new ArgosV2Error("digest_mismatch", `${label} canonical text or digest does not match`);
  }
}

function validateReplayCommandDraft(command: ReplayCommandDraft): void {
  if (command.kind === "agent") {
    validateReplayValue(command.args, V2_LIMITS.maxJsonValueBytes, "command arguments");
    normalizeAgentCommandArgs(command.args);
    validateSchemaDescriptor(command.schema);
    return;
  }
  if (command.kind === "exec") {
    validateReplayValue(command.args, V2_LIMITS.maxJsonValueBytes, "command arguments");
    normalizeExecCommandArgs(command.args);
    return;
  }
  if (command.kind === "gate" || command.kind === "sleep") {
    validateReplayValue(command.args, V2_LIMITS.maxJsonValueBytes, "command arguments");
    return;
  }
  if (command.kind === "parallel") {
    for (const item of command.args.items) {
      validateReplayValue(item, V2_LIMITS.maxJsonValueBytes, "parallel item");
    }
    if (command.args.items.length === 0) {
      if (command.args.concurrency !== 0) {
        throw new ArgosV2Error("invalid_command", "empty parallel input must freeze concurrency 0");
      }
    } else if (
      command.args.concurrency < 1 ||
      command.args.concurrency > Math.min(command.args.items.length, V2_LIMITS.maxConcurrentWorkersPerRun)
    ) {
      throw new ArgosV2Error("invalid_command", "parallel concurrency is outside its effective bound");
    }
  }
}

/** Validate one replay request's nested finite JSON/schema payloads before framing. */
export function validateReplayRequest(request: HelperReplayRequest): void {
  validateReplayValue(request.input, V2_LIMITS.maxJsonValueBytes, "replay input");
  for (const entry of request.history) validateReplayHistoryEntry(entry);
  if (encodeUtf8(request.compiled).byteLength > V2_LIMITS.maxFrameBytes) {
    throw new ArgosV2Error("artifact_too_large", "compiled artifact exceeds the frame cap");
  }
  if (encodeUtf8(request.sdkRuntime).byteLength > 128 * 1024) {
    throw new ArgosV2Error("invalid_request", "sdkRuntime exceeds its cap");
  }
}

function validateReplayConsumedTrace(consumed: unknown): void {
  if (!Array.isArray(consumed) || consumed.length > 1_000) {
    throw new ArgosV2Error("nondeterministic_workflow", "replayed history trace is invalid");
  }
  const lastOrdinalByBranch = new Map<string, number>();
  const consumedByPathOrdinal = new Map<string, { readonly kind: string }>();
  for (const entry of consumed) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new ArgosV2Error("nondeterministic_workflow", "replayed history trace entry is invalid");
    }
    const record = entry as Record<string, unknown>;
    if (
      !Object.prototype.hasOwnProperty.call(record, "args") ||
      !Object.prototype.hasOwnProperty.call(record, "schema")
    ) {
      throw new ArgosV2Error("nondeterministic_workflow", "replayed history trace entry is incomplete");
    }
    const key = record["key"];
    const branchPath = record["branchPath"];
    const ordinal = record["ordinal"];
    const kind = record["kind"];
    if (
      typeof key !== "string" ||
      key.length === 0 ||
      typeof branchPath !== "string" ||
      typeof ordinal !== "number" ||
      !Number.isInteger(ordinal) ||
      ordinal < 0 ||
      typeof kind !== "string"
    ) {
      throw new ArgosV2Error("nondeterministic_workflow", "replayed history trace identity is invalid");
    }
    const previous = lastOrdinalByBranch.get(branchPath);
    const expectedOrdinal = previous === undefined ? 0 : previous + 1;
    if (ordinal !== expectedOrdinal) {
      throw new ArgosV2Error(
        "nondeterministic_workflow",
        "replayed history trace is out of branch-local causal order",
      );
    }
    if (branchPath !== "") {
      const segments = branchPath.split("/");
      const last = segments[segments.length - 1] ?? "";
      const match = /^(\d+)\.(\d+)$/u.exec(last);
      if (match === null) {
        throw new ArgosV2Error("nondeterministic_workflow", "replayed history trace branch path is invalid");
      }
      const parentPath = segments.slice(0, -1).join("/");
      const parent = consumedByPathOrdinal.get(`${parentPath}#${String(Number(match[1]))}`);
      if (parent === undefined || parent.kind !== "parallel") {
        throw new ArgosV2Error(
          "nondeterministic_workflow",
          "replayed descendant history was consumed before its parent container",
        );
      }
    }
    lastOrdinalByBranch.set(branchPath, ordinal);
    consumedByPathOrdinal.set(`${branchPath}#${String(ordinal)}`, { kind });
    try {
      validateReplayValue(record["args"], V2_LIMITS.maxJsonValueBytes, "replayed arguments");
      const schema = record["schema"];
      if (schema !== null) {
        validateReplayValue(schema, V2_LIMITS.schemaBytes, "replayed schema");
        validateSchemaDescriptor(schema);
      }
    } catch {
      throw new ArgosV2Error("nondeterministic_workflow", "replayed history trace evidence is invalid");
    }
  }
}

/** Validate one replay outcome's nested values/schema descriptors. */
export function validateReplayOutcome(outcome: ReplayOutcome): void {
  if (outcome.kind === "complete") {
    validateReplayValue(outcome.result, V2_LIMITS.maxResultBytes, "replay result");
    validateReplayConsumedTrace(outcome.consumed);
    return;
  }
  if (outcome.kind === "operation_failure") {
    validateReplayConsumedTrace(outcome.consumed);
    return;
  }
  if (outcome.kind === "blocked") {
    for (const command of outcome.commands) validateReplayCommandDraft(command);
    validateReplayConsumedTrace(outcome.consumed);
  }
}

export function encodeHelperRequestFrame(request: HelperRequest): Uint8Array {
  const parsed = HelperRequestSchema.safeParse(request);
  if (!parsed.success) rejectMalformed("helper request does not match the strict channel schema");
  if (parsed.data.mode === "replay") {
    validateReplayRequest(parsed.data as HelperReplayRequest);
  }
  return encodeJsonFrame(parsed.data, { maxFrameBytes: V2_LIMITS.maxFrameBytes });
}

/**
 * Decode and validate one helper response frame. Malformed, oversized, trailing, wrong-mode and
 * unsolicited-channel replies are rejected with stable ArgosV2Error codes. Valid helper refusals
 * are returned as `{ok: false, error}` for the caller to surface.
 */
type CompileSuccessReply = Extract<HelperReply, { readonly ok: true; readonly mode: "compile" }>;
type SchemaSuccessReply = Extract<HelperReply, { readonly ok: true; readonly mode: "schema" }>;
type ReplaySuccessReply = Extract<HelperReply, { readonly ok: true; readonly mode: "replay" }>;
type HelperFailureReply = Extract<HelperReply, { readonly ok: false }>;

export function decodeHelperResponseFrame(
  frame: Uint8Array,
  expected: { readonly channelId: string; readonly mode: "compile" },
): CompileSuccessReply | HelperFailureReply;
export function decodeHelperResponseFrame(
  frame: Uint8Array,
  expected: { readonly channelId: string; readonly mode: "schema" },
): SchemaSuccessReply | HelperFailureReply;
export function decodeHelperResponseFrame(
  frame: Uint8Array,
  expected: {
    readonly channelId: string;
    readonly mode: "replay";
    readonly invocationId?: string;
    readonly runId?: string;
  },
): ReplaySuccessReply | HelperFailureReply;
export function decodeHelperResponseFrame(
  frame: Uint8Array,
  expected: {
    readonly channelId: string;
    readonly mode: HelperMode;
    readonly invocationId?: string;
    readonly runId?: string;
  },
): HelperReply;
export function decodeHelperResponseFrame(
  frame: Uint8Array,
  expected: {
    readonly channelId: string;
    readonly mode: HelperMode;
    readonly invocationId?: string;
    readonly runId?: string;
  },
): HelperReply {
  if (!(frame instanceof Uint8Array)) rejectMalformed("helper response frame must be bytes");
  if (frame.byteLength > V2_LIMITS.maxFrameBytes + 4) {
    throw new ArgosV2Error("frame_too_large", "helper response frame exceeds the frame cap");
  }
  if (
    frame.byteLength >= 7 &&
    frame[4] === 0xef &&
    frame[5] === 0xbb &&
    frame[6] === 0xbf
  ) {
    rejectMalformed("helper response frame must not begin with a byte-order mark");
  }
  let raw: unknown;
  try {
    raw = decodeJsonFrame(frame, { maxFrameBytes: V2_LIMITS.maxFrameBytes });
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    rejectMalformed("helper response frame could not be decoded");
  }
  const parsed = HelperResponseSchema.safeParse(raw);
  if (!parsed.success) rejectMalformed("helper response does not match the strict channel schema");
  const reply = parsed.data;
  if (reply.mode !== expected.mode) {
    rejectMalformed("helper response mode does not match the request");
  }
  if (reply.channelId !== expected.channelId) {
    const allowedPreRequestError =
      reply.ok === false &&
      reply.channelId === null &&
      (reply.error.code === "frame_too_large" || reply.error.code === "invalid_frame");
    if (!allowedPreRequestError) {
      rejectMalformed("unsolicited helper response: channel id does not match");
    }
  }
  if (reply.ok) {
    if (reply.mode === "compile") {
      return {
        ok: true,
        mode: "compile",
        channelId: reply.channelId,
        result: {
          compiled: reply.result.compiled,
          sourceDigest: reply.result.sourceDigest,
          compiledDigest: reply.result.compiledDigest,
          runtimeVersion: reply.result.runtimeVersion,
        },
      };
    }
    if (reply.mode === "replay") {
      if (expected.invocationId !== undefined && reply.result.invocationId !== expected.invocationId) {
        rejectMalformed("unsolicited helper response: invocation id does not match");
      }
      if (expected.runId !== undefined && reply.result.runId !== expected.runId) {
        rejectMalformed("unsolicited helper response: run id does not match");
      }
      validateReplayOutcome(reply.result.outcome);
      return {
        ok: true,
        mode: "replay",
        channelId: reply.channelId,
        result: {
          invocationId: reply.result.invocationId,
          runId: reply.result.runId,
          runtimeVersion: reply.result.runtimeVersion,
          outcome: reply.result.outcome,
        },
      };
    }
    if (!Object.prototype.hasOwnProperty.call(reply.result, "inputSchema")) {
      rejectMalformed("schema helper result is missing inputSchema");
    }
    return {
      ok: true,
      mode: "schema",
      channelId: reply.channelId,
      result: {
        inputSchema: reply.result.inputSchema,
        inputSchemaDigest: reply.result.inputSchemaDigest,
        inputSchemaBytes: reply.result.inputSchemaBytes,
        compiledDigest: reply.result.compiledDigest,
        runtimeVersion: reply.result.runtimeVersion,
      },
    };
  }
  const error = reply.error;
  const failure: {
    code: V2ErrorCode;
    message: string;
    diagnostics?: string[];
  } = { code: error.code as V2ErrorCode, message: error.message };
  if (error.diagnostics !== undefined) failure.diagnostics = [...error.diagnostics];
  return {
    ok: false,
    mode: reply.mode,
    channelId: reply.channelId,
    error: failure,
  };
}

/** Decode one frame and convert a valid helper refusal into the stable ArgosV2Error. */
export function decodeHelperResponseOrThrow(
  frame: Uint8Array,
  expected: { readonly channelId: string; readonly mode: HelperMode },
): HelperReply {
  const reply = decodeHelperResponseFrame(frame, expected);
  if (reply.ok) return reply;
  throw new ArgosV2Error(reply.error.code, reply.error.message, {
    ...(reply.error.diagnostics === undefined ? {} : { details: { diagnostics: reply.error.diagnostics } }),
  });
}
