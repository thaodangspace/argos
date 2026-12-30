/**
 * Shared v2 CLI argument, JSON input, duration and error-output helpers.
 *
 * Diagnostics go to stderr unless `--json` is set, in which case one stable error object
 * `{code, message, runId?}` is written to stdout (matching the daemon command's contract). Input
 * JSON and durations are validated locally before any daemon request is sent.
 */

import { V2_LIMITS } from "@thaodangspace/argos-core/v2/contracts";
import { ArgosV2Error, isArgosV2Error, type V2ErrorCode } from "@thaodangspace/argos-core/v2/errors";
import type { JsonValue, RpcMethod } from "@thaodangspace/argos-core/v2/rpc";

import { callV2Daemon, streamV2Daemon } from "./connect.js";
import {
  V2_EXIT_DAEMON,
  V2_EXIT_OK,
  V2_EXIT_RUNTIME,
  V2_EXIT_TIMEOUT,
  V2_EXIT_USAGE_OR_VALIDATION,
  type V2CliIo,
} from "./validate.js";

export {
  V2_EXIT_OK,
  V2_EXIT_RUNTIME,
  V2_EXIT_USAGE_OR_VALIDATION,
  V2_EXIT_DAEMON,
  V2_EXIT_TIMEOUT,
};

export interface CallDaemonOptions {
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly readinessTimeoutMs?: number;
  readonly deadlineMs?: number;
  readonly rpcRequestId?: string;
}

export type CallDaemon = (
  method: RpcMethod,
  params: unknown,
  options?: CallDaemonOptions,
) => Promise<JsonValue>;

export const defaultCallDaemon: CallDaemon = (method, params, options = {}) =>
  callV2Daemon(method, params, options);

export type StreamDaemonOptions = CallDaemonOptions & {
  readonly signal?: AbortSignal;
};

export type StreamDaemon = (
  method: RpcMethod,
  params: unknown,
  onResult: (result: JsonValue) => boolean | void | Promise<boolean | void>,
  options?: StreamDaemonOptions,
) => Promise<void>;

export const defaultStreamDaemon: StreamDaemon = (method, params, onResult, options = {}) =>
  streamV2Daemon(method, params, onResult, options);

export interface V2CommandOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly stdin?: AsyncIterable<Uint8Array | string>;
  readonly callDaemon?: CallDaemon;
  readonly streamDaemon?: StreamDaemon;
}

export interface ParsedArgs {
  readonly flags: Readonly<Record<string, string | true>>;
  readonly positionals: readonly string[];
  readonly help: boolean;
  readonly error?: string;
}

const INPUT_DEPTH_LIMIT = 64;

export function parseCliArgs(
  argv: readonly string[],
  spec: { readonly valueFlags?: readonly string[]; readonly booleanFlags?: readonly string[] },
): ParsedArgs {
  const valueFlags = new Set(spec.valueFlags ?? []);
  const booleanFlags = new Set(spec.booleanFlags ?? []);
  const flags: Record<string, string | true> = {};
  const positionals: string[] = [];
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }
    if (!arg.startsWith("--")) {
      return { flags, positionals, help, error: `unknown option: ${arg}` };
    }
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg : arg.slice(0, equals);
    if (booleanFlags.has(name)) {
      if (equals !== -1) {
        return { flags, positionals, help, error: `${name} does not take a value` };
      }
      flags[name] = true;
      continue;
    }
    if (!valueFlags.has(name)) {
      return { flags, positionals, help, error: `unknown option: ${name}` };
    }
    let value: string | undefined;
    if (equals !== -1) {
      value = arg.slice(equals + 1);
    } else {
      const candidate = argv[index + 1];
      if (candidate !== undefined && !candidate.startsWith("--")) {
        value = candidate;
        index += 1;
      }
    }
    if (value === undefined || value.length === 0) {
      return { flags, positionals, help, error: `${name} requires a value` };
    }
    flags[name] = value;
  }
  return { flags, positionals, help };
}

export function parseCliBool(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags[name] === true;
}

export function parseCliString(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags[name];
  return typeof value === "string" ? value : undefined;
}

export function writeJson(io: V2CliIo, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

export function validateRequestIdText(value: string): string {
  if (value.length === 0 || value.length > 128 || value.includes("\0")) {
    throw new ArgosV2Error("invalid_request", "--request-id must be 1..128 NUL-free characters");
  }
  return value;
}

export function validateRunIdText(value: string): string {
  if (value.length === 0 || value.length > 128 || value.includes("\0")) {
    throw new ArgosV2Error("invalid_request", "runId must be 1..128 NUL-free characters");
  }
  return value;
}

function assertInputDepth(value: unknown, depth: number): void {
  if (value === null || typeof value !== "object") return;
  if (depth >= INPUT_DEPTH_LIMIT) {
    throw new ArgosV2Error("invalid_request", "input JSON exceeds its nesting depth limit");
  }
  if (Array.isArray(value)) {
    for (const item of value) assertInputDepth(item, depth + 1);
    return;
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    assertInputDepth(item, depth + 1);
  }
}

/** Parse and bound `--input-json` locally so malformed/oversized input creates no daemon work. */
export function parseInputJson(text: string): JsonValue {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new ArgosV2Error("invalid_json", "--input-json is not valid JSON");
  }
  assertInputDepth(value, 0);
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    throw new ArgosV2Error("invalid_json", "--input-json is not finite JSON");
  }
  if (bytes > V2_LIMITS.maxJsonValueBytes) {
    throw new ArgosV2Error(
      "json_too_large",
      `input JSON is ${String(bytes)} bytes; cap is ${String(V2_LIMITS.maxJsonValueBytes)}`,
    );
  }
  return value as JsonValue;
}

/** Parse `<n>`, `<n>ms`, `<n>s`, `<n>m` or `<n>h` into non-negative integer milliseconds. */
export function parseDurationMs(text: string, flagName: string): number {
  const match = /^([0-9]+)(ms|s|m|h)?$/u.exec(text.trim());
  if (match === null) {
    throw new ArgosV2Error(
      "invalid_request",
      `${flagName} must be a duration like 500ms, 30s, 5m or 1h`,
    );
  }
  const raw = Number(match[1]);
  const unit = match[2] ?? "ms";
  const scale = unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1;
  const value = raw * scale;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ArgosV2Error("invalid_request", `${flagName} is out of range`);
  }
  if (value > V2_LIMITS.runDeadlineMs) {
    throw new ArgosV2Error(
      "invalid_request",
      `${flagName} exceeds the ${String(V2_LIMITS.runDeadlineMs)} ms wait ceiling`,
    );
  }
  return value;
}

export function errorRecord(error: unknown): {
  readonly code: string;
  readonly message: string;
  readonly runId?: string;
} {
  if (isArgosV2Error(error)) {
    return {
      code: error.code,
      message: error.message,
      ...(error.runId === undefined ? {} : { runId: error.runId }),
    };
  }
  return { code: "internal_error", message: "the command failed unexpectedly" };
}

export function exitCodeForV2Error(code: string): number {
  switch (code) {
    case "invalid_request":
    case "invalid_params":
    case "invalid_json":
    case "non_finite_number":
    case "json_too_large":
    case "source_too_large":
    case "invalid_schema":
    case "schema_limit":
    case "non_sdk_import":
    case "compilation_failed":
    case "compilation_timeout":
    case "policy_invalid":
    case "policy_missing":
    case "policy_too_large":
    case "policy_not_owned":
    case "policy_permissions":
    case "policy_denied":
    case "policy_violation":
    case "project_not_allowed":
    case "run_active":
    case "request_conflict":
    case "limit_broadening":
    case "limit_exceeds_ceiling":
    case "mandatory_approval_unsupported":
    case "worker_isolation_unsupported":
    case "write_mode_unsupported":
    case "resource_limit_unavailable":
    case "hard_tree_rss_cap_unsupported":
    case "unsupported_schema_feature":
      return V2_EXIT_USAGE_OR_VALIDATION;
    case "daemon_unavailable":
    case "unauthorized":
    case "token_missing":
    case "token_invalid":
    case "home_invalid":
    case "home_not_owned":
    case "home_permissions":
    case "home_mismatch":
    case "protocol_incompatible":
    case "version_incompatible":
    case "lock_unavailable":
      return V2_EXIT_DAEMON;
    case "timed_out":
      return V2_EXIT_TIMEOUT;
    default:
      return V2_EXIT_RUNTIME;
  }
}

export function writeCommandFailure(io: V2CliIo, json: boolean, error: unknown): number {
  const record = errorRecord(error);
  if (json) {
    writeJson(io, record);
  } else {
    io.stderr(`argos: ${record.code}: ${record.message}\n`);
  }
  return exitCodeForV2Error(record.code as V2ErrorCode);
}
