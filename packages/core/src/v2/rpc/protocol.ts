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
  ErrorCodeSchema,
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

export const RunStatusResultSchema = z.strictObject({ run: RunInfoSchema });
export type RunStatusResult = z.infer<typeof RunStatusResultSchema>;

export const RunListResultSchema = z.strictObject({ runs: z.array(RunInfoSchema).max(V2_LIMITS.maxOperations * 100) });
export type RunListResult = z.infer<typeof RunListResultSchema>;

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
