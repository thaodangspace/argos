/**
 * Pure v2 worker adapter registry and frozen launch identity helpers.
 *
 * The daemon derives a bounded worker name and bounded labels from the frozen attempt identity
 * before any external I/O, validates that the selected adapter advertises the needed capability
 * (identity, adoption, status, result, cleanup, metering and access mode), and resolves adapters
 * by own-key lookup so inherited names can never select a port.
 */

import { isAgentWriteMode } from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import { sha256HexText } from "../json.js";
import type { PolicyExecutorId } from "../policy.js";
import type {
  WorkerAdapterCapabilities,
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
  WorkerAdapterPort,
  WorkerLaunchRequest,
  WorkerPortRegistry,
} from "./port.js";
import { isWorkerAttemptAdapter } from "./port.js";

/** Public operator selection permits hc only; the registry seam still accepts injected test doubles. */
export const V2_PUBLIC_WORKER_EXECUTORS: readonly PolicyExecutorId[] = Object.freeze(["hc"]);
const WORKER_TARGET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const HC_TEMPLATE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const WORKER_TARGET_LIMIT = 200;

export interface WorkerTargetValidationOptions {
  readonly allowedExecutors?: readonly PolicyExecutorId[];
}

function allowedWorkerExecutorsOf(options: WorkerTargetValidationOptions): readonly PolicyExecutorId[] {
  const allowed = options.allowedExecutors ?? V2_PUBLIC_WORKER_EXECUTORS;
  if (!Array.isArray(allowed) || allowed.length === 0) {
    throw new ArgosV2Error("policy_invalid", "allowed worker executor configuration must be non-empty");
  }
  return allowed;
}

/** Runtime target validation: executor must be an allowed canonical id and the target must match it. */
export function validateWorkerTarget(
  executor: unknown,
  target: unknown,
  options: WorkerTargetValidationOptions = {},
): { readonly executor: PolicyExecutorId; readonly target: string } {
  const allowed = allowedWorkerExecutorsOf(options);
  if (typeof executor !== "string" || !(allowed as readonly string[]).includes(executor)) {
    throw new ArgosV2Error(
      "policy_denied",
      "the worker executor is not permitted by the current operator configuration",
    );
  }
  if (
    typeof target !== "string" ||
    target.length === 0 ||
    target.length > WORKER_TARGET_LIMIT ||
    !WORKER_TARGET_PATTERN.test(target)
  ) {
    throw new ArgosV2Error("invalid_request", "worker target must be a bounded canonical target");
  }
  const prefix = `${executor}/`;
  if (!target.startsWith(prefix) || target.length <= prefix.length) {
    throw new ArgosV2Error("invalid_request", "worker target prefix must match its executor");
  }
  const suffix = target.slice(prefix.length);
  if (executor === "hc") {
    if (!HC_TEMPLATE_PATTERN.test(suffix)) {
      throw new ArgosV2Error("invalid_request", "hc worker target must be a canonical hc/<template>");
    }
  } else {
    const segments = suffix.split("/");
    if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
      throw new ArgosV2Error("invalid_request", "worker target contains an unsafe path segment");
    }
  }
  return { executor: executor as PolicyExecutorId, target };
}

/** hc-compatible bounded worker name: 1..32 of `[a-z0-9-_]`. */
export const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
export const WORKER_NAME_LIMIT = 32;

/** Bounded label contract applied before a name or label ever crosses to an executor. */
export const WORKER_LABEL_LIMIT = 8;
export const WORKER_LABEL_KEY_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,63}$/u;
export const WORKER_LABEL_VALUE_PATTERN = /^[^\0]{1,128}$/u;

export const WORKER_LABELS = Object.freeze({
  launch: "argos/v2/launch",
  run: "argos/v2/run",
  operation: "argos/v2/operation",
  attempt: "argos/v2/attempt",
  executor: "argos/v2/executor",
  target: "argos/v2/target",
  project: "argos/v2/project",
  mode: "argos/v2/mode",
});

/** Stable bounded worker name derived only from the frozen launch ID. */
export function deriveWorkerName(launchId: string): string {
  const digest = sha256HexText(`argos/v2/worker:${launchId}`);
  return `argos-${digest.slice(0, 16)}`;
}

/** Stable bounded labels derived only from frozen attempt identity fields. */
export function deriveWorkerLabels(
  identity: Pick<
    WorkerLaunchRequest,
    | "runId"
    | "operationKey"
    | "attempt"
    | "launchId"
    | "executor"
    | "target"
    | "projectRoot"
    | "workerWriteMode"
  >,
): Readonly<Record<string, string>> {
  const labels: Record<string, string> = {
    [WORKER_LABELS.launch]: sha256HexText(identity.launchId),
    [WORKER_LABELS.run]: identity.runId,
    [WORKER_LABELS.operation]: sha256HexText(identity.operationKey),
    [WORKER_LABELS.attempt]: String(identity.attempt),
    [WORKER_LABELS.executor]: identity.executor,
    [WORKER_LABELS.target]: sha256HexText(identity.target),
    [WORKER_LABELS.project]: sha256HexText(identity.projectRoot),
    [WORKER_LABELS.mode]: identity.workerWriteMode,
  };
  const validated = validateWorkerLabels(labels);
  return Object.freeze(validated);
}

export function validateWorkerName(name: unknown): string {
  if (typeof name !== "string" || !WORKER_NAME_PATTERN.test(name)) {
    throw new ArgosV2Error(
      "invalid_request",
      `worker name must match ${WORKER_NAME_PATTERN.source} (bounded to ${String(WORKER_NAME_LIMIT)} characters)`,
    );
  }
  return name;
}

export function validateWorkerLabels(labels: unknown): Readonly<Record<string, string>> {
  if (typeof labels !== "object" || labels === null || Array.isArray(labels)) {
    throw new ArgosV2Error("invalid_request", "worker labels must be a bounded object");
  }
  const record = labels as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0 || keys.length > WORKER_LABEL_LIMIT) {
    throw new ArgosV2Error(
      "invalid_request",
      `worker labels must contain between 1 and ${String(WORKER_LABEL_LIMIT)} entries`,
    );
  }
  const output: Record<string, string> = {};
  for (const key of keys.sort()) {
    if (!WORKER_LABEL_KEY_PATTERN.test(key)) {
      throw new ArgosV2Error("invalid_request", "worker label key is not bounded and canonical");
    }
    const value = record[key];
    if (typeof value !== "string" || !WORKER_LABEL_VALUE_PATTERN.test(value)) {
      throw new ArgosV2Error("invalid_request", "worker label value is not bounded and NUL-free");
    }
    output[key] = value;
  }
  return output;
}

/** Freeze the bounded name/labels and required cost-cap flag before external I/O. */
export function freezeWorkerAttemptIdentity(
  request: WorkerLaunchRequest,
  options: WorkerTargetValidationOptions & { readonly requireCostCap?: boolean } = {},
): WorkerAttemptIdentity {
  if (
    typeof request.runId !== "string" ||
    request.runId.length === 0 ||
    request.runId.length > 128 ||
    request.runId.includes("\0")
  ) {
    throw new ArgosV2Error("invalid_request", "worker run identity is bounded and NUL-free");
  }
  if (typeof request.launchId !== "string" || request.launchId.length === 0 || request.launchId.includes("\0")) {
    throw new ArgosV2Error("invalid_request", "worker launch ID is bounded and NUL-free");
  }
  if (
    typeof request.projectRoot !== "string" ||
    !request.projectRoot.startsWith("/") ||
    request.projectRoot.includes("\0") ||
    request.projectRoot.length > 1024
  ) {
    throw new ArgosV2Error("invalid_request", "worker project root must be an absolute canonical path");
  }
  if (typeof request.target !== "string" || request.target.length === 0 || request.target.length > 200) {
    throw new ArgosV2Error("invalid_request", "worker target is bounded");
  }
  if (typeof request.executor !== "string" || request.executor.length === 0 || request.executor.length > 64) {
    throw new ArgosV2Error("invalid_request", "worker executor is bounded");
  }
  const validatedTarget = validateWorkerTarget(request.executor, request.target, {
    ...(options.allowedExecutors === undefined ? {} : { allowedExecutors: options.allowedExecutors }),
  });
  if (!Number.isInteger(request.attempt) || request.attempt < 1 || request.attempt > 1_000) {
    throw new ArgosV2Error("invalid_request", "worker attempt number is bounded");
  }
  const name = validateWorkerName(deriveWorkerName(request.launchId));
  const labels = deriveWorkerLabels(request);
  return Object.freeze({
    ...request,
    executor: validatedTarget.executor,
    target: validatedTarget.target,
    requireCostCap: options.requireCostCap === true,
    name,
    labels,
  });
}

/** Own-key registry lookup; inherited Object.prototype names never resolve to an adapter. */
export function resolveWorkerAdapter(
  registry: WorkerPortRegistry,
  executor: string,
): WorkerAdapterPort | undefined {
  if (!Object.prototype.hasOwnProperty.call(registry, executor)) return undefined;
  return (registry as Record<string, WorkerAdapterPort | undefined>)[executor];
}

export function resolveWorkerAttemptAdapter(
  registry: WorkerPortRegistry,
  executor: string,
): WorkerAttemptAdapter | undefined {
  const adapter = resolveWorkerAdapter(registry, executor);
  if (adapter === undefined) return undefined;
  return isWorkerAttemptAdapter(adapter) ? adapter : undefined;
}

/**
 * Validate an attempt adapter's advertised capabilities against the frozen request before any
 * external I/O or launch commit. A required unsupported cost cap or access mode is refused here,
 * never estimated or silently weakened.
 */
export function assertWorkerAdapterCapabilities(
  adapter: WorkerAttemptAdapter,
  request: Pick<WorkerAttemptIdentity, "executor" | "target" | "workerWriteMode" | "requireCostCap" | "name" | "labels">,
  options: WorkerTargetValidationOptions = {},
): WorkerAdapterCapabilities {
  const validatedTarget = validateWorkerTarget(request.executor, request.target, options);
  if (validatedTarget.executor !== request.executor) {
    throw new ArgosV2Error("policy_denied", "the worker executor is not permitted by the current operator configuration");
  }
  const caps = adapter.capabilities;
  if (adapter.executor !== undefined && adapter.executor !== request.executor) {
    throw new ArgosV2Error(
      "invalid_run_state",
      `worker adapter executor ${String(adapter.executor)} does not match ${String(request.executor)}`,
    );
  }
  if (caps.executor !== request.executor) {
    throw new ArgosV2Error(
      "invalid_run_state",
      `worker adapter capabilities executor ${String(caps.executor)} does not match ${String(request.executor)}`,
    );
  }
  if (caps.identity !== "labels" && caps.identity !== "labels+metadata") {
    throw new ArgosV2Error("invalid_run_state", "worker adapter does not support frozen label identity");
  }
  if (caps.adoption !== "verified-unique") {
    throw new ArgosV2Error("invalid_run_state", "worker adapter cannot verify unique adoption");
  }
  if (caps.status !== "poll") {
    throw new ArgosV2Error("invalid_run_state", "worker adapter does not support polled status");
  }
  if (caps.result !== "structured-json") {
    throw new ArgosV2Error("invalid_run_state", "worker adapter does not support bounded structured results");
  }
  if (caps.cleanup !== "kill-then-remove" && caps.cleanup !== "adapter-owned") {
    throw new ArgosV2Error("invalid_run_state", "worker adapter does not support cleanup");
  }
  if (!isAgentWriteMode(request.workerWriteMode)) {
    throw new ArgosV2Error(
      "invalid_request",
      "worker adapter access mode is not a normalized write mode",
    );
  }
  if (!Array.isArray(caps.accessModes)) {
    throw new ArgosV2Error(
      "write_mode_unsupported",
      "worker adapter does not report access mode capabilities",
    );
  }
  if (!caps.accessModes.includes(request.workerWriteMode)) {
    throw new ArgosV2Error(
      "write_mode_unsupported",
      `worker adapter ${String(request.executor)} does not accept access mode ${request.workerWriteMode}`,
    );
  }
  if (request.requireCostCap && caps.metering !== "cost") {
    throw new ArgosV2Error(
      "resource_limit_unavailable",
      "a required cost cap cannot be enforced because this adapter does not report usage",
    );
  }
  validateWorkerName(request.name);
  validateWorkerLabels(request.labels);
  return caps;
}

export function adapterTargetExecutor(
  target: string,
  options: WorkerTargetValidationOptions = {},
): PolicyExecutorId | undefined {
  if (typeof target !== "string") return undefined;
  const slash = target.indexOf("/");
  if (slash <= 0) return undefined;
  const prefix = target.slice(0, slash);
  const allowed = allowedWorkerExecutorsOf(options);
  if (!(allowed as readonly string[]).includes(prefix)) return undefined;
  try {
    return validateWorkerTarget(prefix, target, options).executor;
  } catch {
    return undefined;
  }
}
