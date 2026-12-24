/**
 * Argos v2 daemon RPC wire protocol: bounded length-prefixed canonical JSON frames on top of the
 * strict versioned RPC envelopes in `contracts.ts`, plus the daemon handshake and method shapes.
 *
 * Every connection must first complete the mutual `daemon.hello` challenge/response with the
 * protocol major, the private home identity, fresh nonces and direction-bound HMAC proofs before
 * any method is accepted. No reusable token is ever sent over the socket. Frames are bounded by
 * the approved `maxFrameBytes` cap; no value is truncated to make it valid.
 */

import { z } from "zod";

import {
  BRANCH_PATH_LIMIT,
  ErrorCodeSchema,
  FAILURE_MESSAGE_LIMIT,
  FailureSchema,
  GATE_CHOICE_LIMIT,
  GATE_CHOICES_LIMIT,
  GATE_ID_LIMIT,
  GATE_QUESTION_LIMIT,
  OPERATION_KEY_LIMIT,
  OperationKindSchema,
  RunIdSchema,
  RunStatusSchema,
  V2_CONTRACT_VERSION,
  V2_LIMITS,
  V2_PROTOCOL_MAJOR,
  validateRpcRequestEnvelope,
  validateRpcResponseEnvelope,
  type RpcErrorPayload,
  type RpcMethod,
  type RpcRequestEnvelope,
  type RpcResponseEnvelope,
} from "../contracts.js";
import { ArgosV2Error, type V2ErrorCode } from "../errors.js";
import { decodeJsonFrame, encodeJsonFrame, type JsonValue } from "../json.js";

export { V2_CONTRACT_VERSION, V2_PROTOCOL_MAJOR };
export type { RpcMethod };

export const V2_RPC_MAX_FRAME_BYTES = V2_LIMITS.maxFrameBytes;

const noNul = (value: string): boolean => !value.includes("\0");

/** Encode any canonical finite value as one bounded length-prefixed frame. */
export function encodeRpcWireFrame(value: unknown): Uint8Array {
  return encodeJsonFrame(value, { maxFrameBytes: V2_RPC_MAX_FRAME_BYTES });
}

/** Decode one exact bounded frame; rejects short, oversized or malformed frames. */
export function decodeRpcWireFrame(frame: Uint8Array): JsonValue {
  return decodeJsonFrame(frame, { maxFrameBytes: V2_RPC_MAX_FRAME_BYTES });
}

/**
 * Incremental stream decoder for length-prefixed frames. It never buffers more than one partial
 * frame beyond the approved cap and fails closed on an oversized/zero/truncated frame.
 */
export class RpcFrameDecoder {
  readonly #maxFrameBytes: number;
  #buffer: Buffer = Buffer.alloc(0);

  constructor(options: { readonly maxFrameBytes?: number } = {}) {
    const limit = options.maxFrameBytes ?? V2_RPC_MAX_FRAME_BYTES;
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new ArgosV2Error("invalid_frame", "RPC frame cap must be a positive safe integer");
    }
    this.#maxFrameBytes = limit;
  }

  push(chunk: Uint8Array): JsonValue[] {
    if (chunk.byteLength === 0) return [];
    this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)]);
    const frames: JsonValue[] = [];
    for (;;) {
      if (this.#buffer.length < 4) break;
      const declared = this.#buffer.readUInt32BE(0);
      if (declared === 0) {
        throw new ArgosV2Error("invalid_frame", "frame declares an empty payload");
      }
      if (declared > this.#maxFrameBytes) {
        throw new ArgosV2Error(
          "frame_too_large",
          `frame declares ${String(declared)} bytes; cap is ${String(this.#maxFrameBytes)}`,
        );
      }
      if (this.#buffer.length < 4 + declared) break;
      const frame = this.#buffer.subarray(0, 4 + declared);
      this.#buffer = this.#buffer.subarray(4 + declared);
      frames.push(decodeJsonFrame(frame, { maxFrameBytes: this.#maxFrameBytes }));
    }
    if (this.#buffer.length > this.#maxFrameBytes + 4) {
      throw new ArgosV2Error("frame_too_large", "streamed frame exceeds the approved RPC frame cap");
    }
    return frames;
  }

  get bufferedBytes(): number {
    return this.#buffer.length;
  }
}

const HexNonce = z.string().regex(/^[0-9a-f]{32}$/u);
const HexProof = z.string().regex(/^[0-9a-f]{64}$/u);

/** Client challenge request: proves nothing yet, carries only the public home identity and nonce. */
export const DaemonHelloParamsSchema = z.strictObject({
  home: z.string().min(1).max(4096).refine(noNul, { message: "must not contain NUL" }),
  homeIdentity: z.string().regex(/^[0-9a-f]{64}$/u),
  clientNonce: HexNonce,
});
export type DaemonHelloParams = z.infer<typeof DaemonHelloParamsSchema>;

/** Server challenge response: proves possession of the token before the client sends its proof. */
export const DaemonHelloChallengeResultSchema = z.strictObject({
  home: z.string().min(1).max(4096).refine(noNul, { message: "must not contain NUL" }),
  homeIdentity: z.string().regex(/^[0-9a-f]{64}$/u),
  serverNonce: HexNonce,
  serverProof: HexProof,
});
export type DaemonHelloChallengeResult = z.infer<typeof DaemonHelloChallengeResultSchema>;

/** Client proof request bound to both fresh nonces, the home and the protocol/contract version. */
export const DaemonHelloProofParamsSchema = z.strictObject({
  home: z.string().min(1).max(4096).refine(noNul, { message: "must not contain NUL" }),
  homeIdentity: z.string().regex(/^[0-9a-f]{64}$/u),
  clientNonce: HexNonce,
  serverNonce: HexNonce,
  clientProof: HexProof,
});
export type DaemonHelloProofParams = z.infer<typeof DaemonHelloProofParamsSchema>;

export const DaemonHelloResultSchema = z.strictObject({
  home: z.string().min(1).max(4096).refine(noNul, { message: "must not contain NUL" }),
  homeIdentity: z.string().regex(/^[0-9a-f]{64}$/u),
  pid: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  instanceId: z.string().regex(/^[0-9a-f]{16}$/u),
  startedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  ready: z.boolean(),
  draining: z.boolean(),
});
export type DaemonHelloResult = z.infer<typeof DaemonHelloResultSchema>;

export const DaemonStatusParamsSchema = z.strictObject({});
export type DaemonStatusParams = z.infer<typeof DaemonStatusParamsSchema>;

export const DaemonStatusResultSchema = z.strictObject({
  home: z.string().min(1).max(4096).refine(noNul, { message: "must not contain NUL" }),
  homeIdentity: z.string().regex(/^[0-9a-f]{64}$/u),
  pid: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  instanceId: z.string().regex(/^[0-9a-f]{16}$/u),
  startedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  ready: z.boolean(),
  draining: z.boolean(),
  clients: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  inFlight: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  activeWork: z.boolean(),
  idleExitMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type DaemonStatusResult = z.infer<typeof DaemonStatusResultSchema>;

export const DaemonStopParamsSchema = z.strictObject({});
export type DaemonStopParams = z.infer<typeof DaemonStopParamsSchema>;

export const DaemonStopResultSchema = z.strictObject({
  stopping: z.literal(true),
  pid: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  instanceId: z.string().regex(/^[0-9a-f]{16}$/u),
});
export type DaemonStopResult = z.infer<typeof DaemonStopResultSchema>;

export const V2_WORK_METHODS: ReadonlySet<RpcMethod> = new Set([
  "run.submit",
  "run.cancel",
  "run.resume",
  "gate.decide",
]);

export const RunSubmitParamsSchema = z.strictObject({
  requestId: z.string().min(1).max(128).refine(noNul, { message: "must not contain NUL" }),
  source: z.string().max(V2_LIMITS.maxSourceBytes * 4),
  cwd: z.string().min(1).max(4096).refine(noNul, { message: "must not contain NUL" }),
  input: z.unknown().optional(),
  options: z.unknown().optional(),
});
export type RunSubmitParams = z.infer<typeof RunSubmitParamsSchema>;

export const RunSubmitResultSchema = z.strictObject({
  runId: RunIdSchema,
  status: RunStatusSchema,
});
export type RunSubmitResult = z.infer<typeof RunSubmitResultSchema>;

export const RunStatusParamsSchema = z.strictObject({ runId: RunIdSchema });
export type RunStatusParams = z.infer<typeof RunStatusParamsSchema>;

export const RunListParamsSchema = z.strictObject({});
export type RunListParams = z.infer<typeof RunListParamsSchema>;

export const RunInfoSchema = z.strictObject({
  runId: RunIdSchema,
  status: RunStatusSchema,
  createdAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type RunInfo = z.infer<typeof RunInfoSchema>;

const RunBaseShape = {
  runId: RunIdSchema,
  status: RunStatusSchema,
  createdAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
};

const SuspensionReasonSchema = z
  .string()
  .min(1)
  .max(FAILURE_MESSAGE_LIMIT)
  .refine(noNul, { message: "must not contain NUL" })
  .nullable();

/** Bounded public run summary used by `ls` and as the base of `status`; never carries replay data. */
export const RunSummarySchema = z.strictObject({
  ...RunBaseShape,
  cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  deadlineAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  suspensionReason: SuspensionReasonSchema.optional(),
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

const RunTimingSchema = z.strictObject({
  startedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  updatedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
});

const OperationKeySummarySchema = z
  .string()
  .min(1)
  .max(OPERATION_KEY_LIMIT)
  .refine(noNul, { message: "must not contain NUL" });
const LaunchIdSummarySchema = z
  .string()
  .min(1)
  .max(OPERATION_KEY_LIMIT + 16)
  .refine(noNul, { message: "must not contain NUL" });
const TargetSummarySchema = z
  .string()
  .min(1)
  .max(200)
  .refine(noNul, { message: "must not contain NUL" });
const ExecutorSummarySchema = z
  .string()
  .min(1)
  .max(64)
  .refine(noNul, { message: "must not contain NUL" });

/** One realized operation without prompts, arguments, schemas or results. */
export const RunOperationSummarySchema = z.strictObject({
  operationKey: OperationKeySummarySchema,
  branchPath: z.string().max(BRANCH_PATH_LIMIT).regex(/^(?:[0-9]+\.[0-9]+(?:\/[0-9]+\.[0-9]+)*)?$/u),
  ordinal: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  kind: OperationKindSchema,
  status: z.enum(["pending", "settled", "failed"]),
  attempt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  attempts: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  executor: ExecutorSummarySchema.nullable(),
  target: TargetSummarySchema.nullable(),
  launchIds: z.array(LaunchIdSummarySchema).max(16),
  failureCode: ErrorCodeSchema.nullable(),
  timing: RunTimingSchema,
  branchCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  concurrency: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  gateId: z.string().min(1).max(GATE_ID_LIMIT).refine(noNul, { message: "must not contain NUL" }).optional(),
  wakeAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});
export type RunOperationSummary = z.infer<typeof RunOperationSummarySchema>;

/** One voluntary gate as a client sees it; bounded question/choices only, never replay data. */
export const GateSummarySchema = z.strictObject({
  runId: RunIdSchema,
  gateId: z.string().min(1).max(GATE_ID_LIMIT).refine(noNul, { message: "must not contain NUL" }),
  operationKey: OperationKeySummarySchema,
  branchPath: z.string().max(BRANCH_PATH_LIMIT).regex(/^(?:[0-9]+\.[0-9]+(?:\/[0-9]+\.[0-9]+)*)?$/u),
  ordinal: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  question: z
    .string()
    .min(1)
    .max(GATE_QUESTION_LIMIT)
    .refine(noNul, { message: "must not contain NUL" }),
  choices: z
    .array(
      z
        .string()
        .min(1)
        .max(GATE_CHOICE_LIMIT)
        .refine(noNul, { message: "must not contain NUL" }),
    )
    .min(1)
    .max(GATE_CHOICES_LIMIT),
  status: z.enum(["pending", "decided"]),
  createdAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  decision: z
    .string()
    .min(1)
    .max(GATE_CHOICE_LIMIT)
    .refine(noNul, { message: "must not contain NUL" })
    .optional(),
  comment: z.string().min(1).max(FAILURE_MESSAGE_LIMIT).refine(noNul, { message: "must not contain NUL" }).optional(),
  decidedBy: z.string().min(1).max(128).refine(noNul, { message: "must not contain NUL" }).optional(),
  decidedVia: z.string().min(1).max(128).refine(noNul, { message: "must not contain NUL" }).optional(),
  decidedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});
export type GateSummary = z.infer<typeof GateSummarySchema>;

/** One durable worker attempt's bounded public metadata. */
export const RunAttemptSummarySchema = z.strictObject({
  launchId: LaunchIdSummarySchema,
  operationKey: OperationKeySummarySchema,
  attempt: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  executor: ExecutorSummarySchema,
  target: TargetSummarySchema,
  role: z.string().max(64).optional(),
  phase: z.enum(["intended", "issued", "adopted", "settled", "failed", "suspended", "abandoned"]),
  crossed: z.boolean(),
  cleanup: z.enum(["none", "pending", "done", "unresolved"]),
  cleanupReason: z.string().max(FAILURE_MESSAGE_LIMIT).nullable(),
  failureCode: ErrorCodeSchema.nullable(),
  timing: RunTimingSchema,
  workerWriteMode: z.enum(["read-only", "isolated-worktree"]).optional(),
});
export type RunAttemptSummary = z.infer<typeof RunAttemptSummarySchema>;

/** One explicitly unresolved remote worker; reported separately, never claimed rolled back. */
export const RunUnresolvedWorkerSummarySchema = z.strictObject({
  launchId: LaunchIdSummarySchema,
  operationKey: OperationKeySummarySchema,
  attempt: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  executor: ExecutorSummarySchema,
  target: TargetSummarySchema,
  name: z.string().max(128),
  reason: z.string().min(1).max(FAILURE_MESSAGE_LIMIT),
  at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  handleAddress: z.string().max(128).nullable(),
});
export type RunUnresolvedWorkerSummary = z.infer<typeof RunUnresolvedWorkerSummarySchema>;

const ReservationsSchema = z.strictObject({
  operations: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  workers: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  attempts: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  activeWorkers: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

/** Public budget counters and the frozen finite operator limits for one run. */
export const RunBudgetSummarySchema = z.strictObject({
  reservations: ReservationsSchema,
  limits: z.record(z.string(), z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)),
});
export type RunBudgetSummary = z.infer<typeof RunBudgetSummarySchema>;

/** Bounded public run detail: operations, attempts, timing, targets, budgets, suspension and unresolved. */
export const RunDetailSchema = z.strictObject({
  ...RunBaseShape,
  cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  deadlineAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  suspensionReason: SuspensionReasonSchema.optional(),
  failure: FailureSchema.nullable().optional(),
  operations: z.array(RunOperationSummarySchema).max(1000).optional(),
  attempts: z.array(RunAttemptSummarySchema).max(2000).optional(),
  budgets: RunBudgetSummarySchema.optional(),
  unresolvedWorkers: z.array(RunUnresolvedWorkerSummarySchema).max(1000).optional(),
  gates: z.array(GateSummarySchema).max(1000).optional(),
});
export type RunDetail = z.infer<typeof RunDetailSchema>;

export const RunStatusResultSchema = z.strictObject({ run: RunDetailSchema });
export type RunStatusResult = z.infer<typeof RunStatusResultSchema>;

export const RunListResultSchema = z.strictObject({ runs: z.array(RunSummarySchema).max(V2_LIMITS.maxOperations * 100) });
export type RunListResult = z.infer<typeof RunListResultSchema>;

/** Server-side wait slice cap; clients loop with their own absolute timeout. */
export const V2_RUN_WAIT_MAX_SLICE_MS = 10_000;

export const RunWaitParamsSchema = z.strictObject({
  runId: RunIdSchema,
  timeoutMs: z.number().int().min(0).max(V2_LIMITS.runDeadlineMs),
});
export type RunWaitParams = z.infer<typeof RunWaitParamsSchema>;

/** Explicit wait result; the terminal value is present only for a terminal `completed` run. */
export const RunWaitResultSchema = z
  .strictObject({
    runId: RunIdSchema,
    status: RunStatusSchema,
    terminal: z.boolean(),
    cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    createdAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    updatedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    result: z.unknown().optional(),
    failure: FailureSchema.nullable().optional(),
    suspensionReason: SuspensionReasonSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const terminalStatus =
      value.status === "completed" || value.status === "failed" || value.status === "cancelled";
    if (value.terminal !== terminalStatus) {
      ctx.addIssue({ code: "custom", message: "terminal must match whether the run status is terminal" });
    }
    if (value.status === "completed") {
      if (!Object.prototype.hasOwnProperty.call(value, "result")) {
        ctx.addIssue({ code: "custom", message: "completed wait results must carry the terminal value" });
      }
      if (value.failure !== undefined && value.failure !== null) {
        ctx.addIssue({ code: "custom", message: "completed wait results must not carry a failure" });
      }
    } else if (value.result !== undefined) {
      ctx.addIssue({ code: "custom", message: "only a completed wait result may carry the terminal value" });
    }
    if (value.status === "failed" && (value.failure === undefined || value.failure === null)) {
      ctx.addIssue({ code: "custom", message: "failed wait results must carry a failure" });
    }
  });
export type RunWaitResult = z.infer<typeof RunWaitResultSchema>;

export const GateListParamsSchema = z.strictObject({ runId: RunIdSchema.optional() });
export type GateListParams = z.infer<typeof GateListParamsSchema>;

export const GateListResultSchema = z.strictObject({
  gates: z.array(GateSummarySchema).max(V2_LIMITS.maxOperations * 100),
});
export type GateListResult = z.infer<typeof GateListResultSchema>;

export const GateDecideParamsSchema = z.strictObject({
  runId: RunIdSchema,
  gateId: z.string().min(1).max(GATE_ID_LIMIT).refine(noNul, { message: "must not contain NUL" }),
  decision: z
    .string()
    .min(1)
    .max(GATE_CHOICE_LIMIT)
    .refine(noNul, { message: "must not contain NUL" }),
  comment: z
    .string()
    .min(1)
    .max(FAILURE_MESSAGE_LIMIT)
    .refine(noNul, { message: "must not contain NUL" })
    .optional(),
  decidedBy: z
    .string()
    .min(1)
    .max(128)
    .refine(noNul, { message: "must not contain NUL" })
    .optional(),
  decidedVia: z
    .string()
    .min(1)
    .max(128)
    .refine(noNul, { message: "must not contain NUL" })
    .optional(),
  clientRequestId: z
    .string()
    .min(1)
    .max(128)
    .refine(noNul, { message: "must not contain NUL" })
    .optional(),
});
export type GateDecideParams = z.infer<typeof GateDecideParamsSchema>;

export const GateDecideResultSchema = z.strictObject({
  runId: RunIdSchema,
  gateId: z.string().min(1).max(GATE_ID_LIMIT).refine(noNul, { message: "must not contain NUL" }),
  decision: z
    .string()
    .min(1)
    .max(GATE_CHOICE_LIMIT)
    .refine(noNul, { message: "must not contain NUL" }),
  decidedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  comment: z
    .string()
    .min(1)
    .max(FAILURE_MESSAGE_LIMIT)
    .refine(noNul, { message: "must not contain NUL" })
    .optional(),
  decidedBy: z
    .string()
    .min(1)
    .max(128)
    .refine(noNul, { message: "must not contain NUL" })
    .optional(),
  decidedVia: z
    .string()
    .min(1)
    .max(128)
    .refine(noNul, { message: "must not contain NUL" })
    .optional(),
});
export type GateDecideResult = z.infer<typeof GateDecideResultSchema>;

export function isV2ErrorCodeName(value: unknown): value is V2ErrorCode {
  return ErrorCodeSchema.safeParse(value).success;
}

export function parseStrictResult<T>(
  schema: z.ZodType<T>,
  value: unknown,
  code: V2ErrorCode,
  label: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue === undefined ? "(root)" : issue.path.map(String).join(".") || "(root)";
    const detail = issue === undefined ? "invalid value" : issue.message;
    throw new ArgosV2Error(code, `${label}: ${path}: ${detail}`.slice(0, 500));
  }
  return parsed.data;
}

/** Build a validated request envelope. Throws on non-finite/oversized params. */
export function buildRpcRequest(
  id: string,
  method: RpcRequestEnvelope["method"],
  params: JsonValue | unknown,
): RpcRequestEnvelope {
  const raw = {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "request",
    id,
    method,
    params,
  };
  return validateRpcRequestEnvelope(raw);
}

export function buildRpcSuccessResponse(id: string, result: unknown): RpcResponseEnvelope {
  const raw = {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "response",
    id,
    ok: true,
    result,
  };
  return validateRpcResponseEnvelope(raw) as RpcResponseEnvelope;
}

export function buildRpcErrorResponse(id: string, error: RpcErrorPayload): RpcResponseEnvelope {
  const raw = {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "response",
    id,
    ok: false,
    error: {
      code: error.code,
      message: error.message.slice(0, 500),
      ...(error.runId === undefined ? {} : { runId: error.runId }),
    },
  };
  return validateRpcResponseEnvelope(raw) as RpcResponseEnvelope;
}

export function rpcErrorPayload(error: unknown): RpcErrorPayload {
  if (error instanceof ArgosV2Error) {
    return {
      code: error.code,
      message: error.message.slice(0, 500),
      ...(error.runId === undefined ? {} : { runId: error.runId }),
    };
  }
  return { code: "internal_error", message: "the daemon request failed" };
}
