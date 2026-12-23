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
  DigestSchema,
  ErrorCodeSchema,
  FAILURE_MESSAGE_LIMIT,
  V2_CONTRACT_VERSION,
  V2_LIMITS,
  V2_PROTOCOL_MAJOR,
} from "../contracts.js";
import { ArgosV2Error, type V2ErrorCode } from "../errors.js";
import { decodeJsonFrame, encodeJsonFrame } from "../json.js";

export type HelperMode = "compile" | "schema";

const CHANNEL_ID_PATTERN = /^[0-9a-f]{32}$/u;
const VERSION_LABEL_PATTERN = /^[^\0]{1,64}$/u;

const ChannelIdSchema = z.string().regex(CHANNEL_ID_PATTERN, {
  message: "channelId must be 32 lower-case hex characters",
});
const VersionLabelSchema = z.string().regex(VERSION_LABEL_PATTERN, {
  message: "version label must be 1..64 NUL-free characters",
});
const ModeSchema = z.enum(["compile", "schema"]);
const NoNulString = z.string().refine((value) => !value.includes("\0"), {
  message: "must not contain NUL",
});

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

export const HelperFailureSchema = z.strictObject({
  ...BaseResponseFields,
  channelId: ChannelIdSchema.nullable(),
  ok: z.literal(false),
  error: HelperErrorSchema,
});

export const HelperResponseSchema = z.union([
  HelperCompileSuccessSchema,
  HelperSchemaSuccessSchema,
  HelperFailureSchema,
]);

export const HelperCompileRequestSchema = z.strictObject({
  protocol: z.literal(V2_PROTOCOL_MAJOR),
  version: z.literal(V2_CONTRACT_VERSION),
  type: z.literal("helper_request"),
  channelId: ChannelIdSchema,
  mode: z.literal("compile"),
  source: z.string(),
  sdkTypes: NoNulString.max(V2_LIMITS.maxFrameBytes),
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

export const HelperRequestSchema = z.union([HelperCompileRequestSchema, HelperSchemaRequestSchema]);

export interface HelperCompileRequest {
  readonly protocol: typeof V2_PROTOCOL_MAJOR;
  readonly version: typeof V2_CONTRACT_VERSION;
  readonly type: "helper_request";
  readonly channelId: string;
  readonly mode: "compile";
  readonly source: string;
  readonly sdkTypes: string;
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

export type HelperRequest = HelperCompileRequest | HelperSchemaRequest;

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
      readonly ok: false;
      readonly mode: HelperMode;
      readonly channelId: string | null;
      readonly error: HelperErrorPayload;
    };

function rejectMalformed(message: string): never {
  throw new ArgosV2Error("invalid_frame", message);
}

/** Encode one strict helper request as the single length-prefixed private channel frame. */
export function encodeHelperRequestFrame(request: HelperRequest): Uint8Array {
  const parsed = HelperRequestSchema.safeParse(request);
  if (!parsed.success) rejectMalformed("helper request does not match the strict channel schema");
  return encodeJsonFrame(parsed.data, { maxFrameBytes: V2_LIMITS.maxFrameBytes });
}

/**
 * Decode and validate one helper response frame. Malformed, oversized, trailing, wrong-mode and
 * unsolicited-channel replies are rejected with stable ArgosV2Error codes. Valid helper refusals
 * are returned as `{ok: false, error}` for the caller to surface.
 */
export function decodeHelperResponseFrame(
  frame: Uint8Array,
  expected: { readonly channelId: string; readonly mode: HelperMode },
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
