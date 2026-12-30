/**
 * Stable Argos v2 error codes and the one error class the SDK-side wire contracts use.
 *
 * Callers (CLI, daemon, evaluator, tests) match on `code`, never on message text. Codes are a
 * closed set; an unknown code is a contract violation, not a new error.
 */

export const V2_ERROR_CODES = [
  "artifact_too_large",
  "attempt_limit",
  "attempt_timeout",
  "compilation_failed",
  "compilation_timeout",
  "cursor_expired",
  "cycle_detected",
  "daemon_unavailable",
  "depth_exceeded",
  "digest_mismatch",
  "direct_async_api",
  "evaluation_cpu_limit",
  "evaluation_timeout",
  "evaluation_wall_limit",
  "event_queue_limit",
  "event_too_large",
  "fanout_limit",
  "floating_promise",
  "frame_too_large",
  "gate_already_decided",
  "gate_limit",
  "gate_unknown",
  "hard_tree_rss_cap_unsupported",
  "helper_exited",
  "home_invalid",
  "home_mismatch",
  "home_not_owned",
  "home_permissions",
  "home_worker_limit",
  "internal_error",
  "invalid_artifact",
  "invalid_command",
  "invalid_event",
  "invalid_frame",
  "invalid_json",
  "invalid_output",
  "invalid_params",
  "invalid_request",
  "invalid_result",
  "invalid_rpc",
  "invalid_run_state",
  "invalid_schema",
  "isolation_unavailable",
  "json_too_large",
  "launch_uncertain",
  "limit_broadening",
  "limit_exceeds_ceiling",
  "lock_unavailable",
  "malformed_module",
  "mandatory_approval_unsupported",
  "memory_limit_exceeded",
  "method_not_allowed",
  "native_race",
  "non_finite_number",
  "non_json_value",
  "non_sdk_import",
  "nondeterministic_workflow",
  "not_found",
  "operation_failed",
  "operation_limit",
  "parallel_failed",
  "policy_denied",
  "policy_invalid",
  "policy_missing",
  "policy_not_owned",
  "policy_permissions",
  "policy_too_large",
  "policy_violation",
  "probe_timeout",
  "project_not_allowed",
  "protocol_incompatible",
  "provider_exhausted",
  "readonly_violation",
  "replay_limit",
  "request_conflict",
  "resource_limit_unavailable",
  "resource_monitor_unavailable",
  "result_too_large",
  "role_denied",
  "run_active",
  "run_deadline_exceeded",
  "run_terminal",
  "run_unknown",
  "schema_limit",
  "script_changed",
  "script_timeout",
  "session_lost",
  "session_unsupported",
  "shared_mutation",
  "source_too_large",
  "step_failed",
  "step_timeout",
  "timed_out",
  "token_invalid",
  "token_missing",
  "unauthorized",
  "unsupported_closure",
  "unsupported_platform",
  "unsupported_schema_feature",
  "version_incompatible",
  "worker_isolation_unsupported",
  "worker_limit",
  "workflow_error",
  "worktree_base_dirty",
  "worktree_failed",
  "write_mode_unsupported",
] as const;

export type V2ErrorCode = (typeof V2_ERROR_CODES)[number];

const CODE_SET: ReadonlySet<string> = new Set(V2_ERROR_CODES);

export function isV2ErrorCode(value: unknown): value is V2ErrorCode {
  return typeof value === "string" && CODE_SET.has(value);
}

export interface ArgosV2ErrorOptions {
  readonly runId?: string;
  readonly details?: unknown;
  readonly cause?: unknown;
}

/** The single deliberate-failure error type for v2 contracts and (later) the daemon. */
export class ArgosV2Error extends Error {
  readonly code: V2ErrorCode;
  readonly runId?: string;
  readonly details?: unknown;

  constructor(code: V2ErrorCode, message: string, options: ArgosV2ErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ArgosV2Error";
    this.code = code;
    if (options.runId !== undefined) this.runId = options.runId;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function isArgosV2Error(value: unknown): value is ArgosV2Error {
  return value instanceof ArgosV2Error;
}
