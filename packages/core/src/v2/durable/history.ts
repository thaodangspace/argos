/**
 * Versioned replay-history document validation and projections for Argos v2.
 *
 * One history document per run is the authoritative durable replay record: immutable operation
 * keys, canonical argument/schema digests, pending/settled/failed entries, reservations, the
 * cancellation fence and the frozen artifact/version provenance. Everything here treats the stored
 * document as untrusted typed JSON and either returns a validated value or fails closed with a
 * stable error code; no value is truncated to make it valid.
 */

import {
  ErrorCodeSchema,
  GATE_CHOICE_LIMIT,
  GATE_CHOICES_LIMIT,
  GATE_ID_LIMIT,
  GATE_QUESTION_LIMIT,
  parseGateResultValue,
  OPERATION_KEY_LIMIT,
  BRANCH_PATH_LIMIT,
  FAILURE_MESSAGE_LIMIT,
  V2_LIMITS,
  isAgentWriteMode,
  normalizeAgentCommandArgs,
  normalizeExecCommandArgs,
  validateExecResultValue,
  validateSchemaDescriptor,
  type Failure,
  type OperationKind,
  type RunStatus,
  type SchemaDescriptor,
} from "../contracts.js";
import { ArgosV2Error, isV2ErrorCode } from "../errors.js";
import {
  checkoutIdentityError,
  checkoutMatchesProjectRoot,
  copyCheckoutIdentity,
  type CheckoutIdentitySnapshot,
} from "../platform/checkout.js";
import {
  canonicalJson,
  canonicalJsonByteLength,
  canonicalJsonDigest,
  JSON_MAX_DEPTH,
  sha256HexText,
  validateJsonValue,
  type JsonValue,
} from "../json.js";
import type { V2PolicyLimits } from "../limits.js";
import type { WorkerWriteMode } from "../policy.js";
import type {
  V2HistoryDocumentValue,
  V2HistoryEntryValue,
  V2ReservationCounts,
  V2UnresolvedWorker,
  V2WorkerAttemptOutcomeRecord,
  V2WorkerAttemptState,
  V2WorkerAttemptPhase,
  V2WorkerCleanupState,
} from "./documents.js";
import type { WorkerHandle } from "../adapters/port.js";

const BRANCH_PATH_PATTERN = /^(?:\d+\.\d+)(?:\/\d+\.\d+)*$/u;
const IDENTIFIER_PATTERN = /^[^\0]{1,128}$/u;
const OPERATION_KINDS: readonly OperationKind[] = ["agent", "exec", "gate", "parallel", "sleep"];
const STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "waiting",
  "suspended",
  "completed",
  "failed",
  "cancelled",
];

function invalid(message: string): never {
  throw new ArgosV2Error("invalid_run_state", `stored replay history is invalid: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function requireString(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || value.includes("\0")) {
    invalid(`${label} must be a bounded NUL-free string`);
  }
  return value;
}

function requireNumber(value: unknown, label: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < minimum) {
    invalid(`${label} must be a finite integer >= ${String(minimum)}`);
  }
  return value;
}

function validateFailure(value: unknown, label: string): Failure {
  const parsed = ErrorCodeSchema.safeParse(isRecord(value) ? value["code"] : undefined);
  if (!parsed.success) invalid(`${label}.code is not a stable v2 code`);
  const message = isRecord(value) ? value["message"] : undefined;
  if (typeof message !== "string" || message.length === 0 || message.length > FAILURE_MESSAGE_LIMIT || message.includes("\0")) {
    invalid(`${label}.message must be 1..${String(FAILURE_MESSAGE_LIMIT)} NUL-free characters`);
  }
  return { code: parsed.data, message };
}

function validateVersionLabel(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64 || value.includes("\0")) {
    invalid(`${label} must be a bounded NUL-free version label`);
  }
  return value;
}

/** Validated canonical schema descriptor stored on an agent history entry. */
export function storedSchemaDescriptor(schema: JsonValue | null): SchemaDescriptor | null {
  if (schema === null) return null;
  try {
    return validateSchemaDescriptor(schema);
  } catch {
    invalid("entry schema is not a valid schema descriptor");
  }
}

export function historyEntryDigests(entry: {
  readonly args: JsonValue;
  readonly schema: JsonValue | null;
}): { readonly argDigest: string; readonly schemaDigest: string | null } {
  const normalizedArgs = entry.schema === null
    ? entry.args
    : (normalizeAgentCommandArgs(entry.args) as unknown as JsonValue);
  const argDigest = canonicalJsonDigest(normalizedArgs, { maxDepth: JSON_MAX_DEPTH });
  if (entry.schema === null) return { argDigest, schemaDigest: null };
  const descriptor = validateSchemaDescriptor(entry.schema);
  return {
    argDigest,
    schemaDigest: canonicalJsonDigest(descriptor, { maxDepth: JSON_MAX_DEPTH }),
  };
}

export function validateHistoryEntry(
  raw: unknown,
  runId: string,
  index: number,
): V2HistoryEntryValue {
  if (!isRecord(raw)) invalid(`entries[${String(index)}] must be an object`);
  const entry = raw as Record<string, unknown>;
  const branchPath = entry["branchPath"];
  if (
    typeof branchPath !== "string" ||
    branchPath.length > BRANCH_PATH_LIMIT ||
    (branchPath !== "" && !BRANCH_PATH_PATTERN.test(branchPath))
  ) {
    invalid(`entries[${String(index)}].branchPath is invalid`);
  }
  const ordinal = requireNumber(entry["ordinal"], `entries[${String(index)}].ordinal`, 0);
  const key = requireString(entry["key"], `entries[${String(index)}].key`, OPERATION_KEY_LIMIT);
  if (key !== `${runId}:${branchPath}:${String(ordinal)}`) {
    invalid(`entries[${String(index)}].key does not match its operation identity`);
  }
  const invocationId = requireString(entry["invocationId"], `entries[${String(index)}].invocationId`, 128);
  if (!IDENTIFIER_PATTERN.test(invocationId)) invalid(`entries[${String(index)}].invocationId is invalid`);
  const kind = entry["kind"];
  if (typeof kind !== "string" || !(OPERATION_KINDS as readonly string[]).includes(kind)) {
    invalid(`entries[${String(index)}].kind is invalid`);
  }
  const isParallel = kind === "parallel";
  const isGate = kind === "gate";
  const isSleep = kind === "sleep";
  const isExec = kind === "exec";
  const isWait = isGate || isSleep;
  let args: JsonValue;
  let isAgentSession = false;
  try {
    args = validateJsonValue(entry["args"], { maxDepth: JSON_MAX_DEPTH, maxBytes: 65_536 });
  } catch {
    invalid(`entries[${String(index)}].args is not finite bounded JSON`);
  }
  const schemaRaw = entry["schema"] ?? null;
  if (schemaRaw !== null) {
    try {
      validateJsonValue(schemaRaw, { maxDepth: JSON_MAX_DEPTH, maxBytes: 65_536 });
    } catch {
      invalid(`entries[${String(index)}].schema is not finite bounded JSON`);
    }
    storedSchemaDescriptor(schemaRaw as JsonValue);
  }
  if (isParallel || isWait || isExec) {
    if (schemaRaw !== null) invalid(`entries[${String(index)}] ${kind} entry must not carry a schema`);
  }
  if (kind === "agent") {
    try {
      const normalized = normalizeAgentCommandArgs(args);
      args = normalized as unknown as JsonValue;
      isAgentSession = normalized.session === true;
    } catch {
      invalid(`entries[${String(index)}].args is not an agent argument object`);
    }
    if (schemaRaw === null) invalid(`entries[${String(index)}] agent entry needs a schema`);
  }
  if (isExec) {
    try {
      args = normalizeExecCommandArgs(args) as unknown as JsonValue;
    } catch {
      invalid(`entries[${String(index)}].args is not an exec argument object`);
    }
  }
  if (isGate) {
    if (!isRecord(args)) invalid(`entries[${String(index)}].args is not a gate argument object`);
    const gateArgs = args as Record<string, unknown>;
    const argKeys = Object.keys(gateArgs).sort();
    const hasCommentFlag =
      argKeys.length === 3 &&
      argKeys[0] === "choices" &&
      argKeys[1] === "question" &&
      argKeys[2] === "withComment";
    if (
      (!hasCommentFlag && !(argKeys.length === 2 && argKeys[0] === "choices" && argKeys[1] === "question")) ||
      (hasCommentFlag && gateArgs["withComment"] !== true)
    ) {
      invalid(`entries[${String(index)}].args is not a gate argument object`);
    }
    const question = gateArgs["question"];
    if (
      typeof question !== "string" ||
      question.length === 0 ||
      question.length > GATE_QUESTION_LIMIT ||
      question.includes("\0")
    ) {
      invalid(`entries[${String(index)}].args.question is invalid`);
    }
    const choicesRaw = gateArgs["choices"];
    if (
      !Array.isArray(choicesRaw) ||
      choicesRaw.length < 1 ||
      choicesRaw.length > GATE_CHOICES_LIMIT
    ) {
      invalid(`entries[${String(index)}].args.choices is invalid`);
    }
    const choices = choicesRaw.map((choice, choiceIndex) => {
      if (
        typeof choice !== "string" ||
        choice.length === 0 ||
        choice.length > GATE_CHOICE_LIMIT ||
        choice.includes("\0")
      ) {
        invalid(`entries[${String(index)}].args.choices[${String(choiceIndex)}] is invalid`);
      }
      return choice;
    });
    if (new Set(choices).size !== choices.length) {
      invalid(`entries[${String(index)}].args.choices must be unique`);
    }
  }
  if (isSleep) {
    if (!isRecord(args)) invalid(`entries[${String(index)}].args is not a sleep argument object`);
    const sleepArgs = args as Record<string, unknown>;
    const argKeys = Object.keys(sleepArgs).sort();
    if (argKeys.length !== 1 || argKeys[0] !== "ms") {
      invalid(`entries[${String(index)}].args is not a sleep argument object`);
    }
    const ms = sleepArgs["ms"];
    if (
      typeof ms !== "number" ||
      !Number.isFinite(ms) ||
      !Number.isSafeInteger(ms) ||
      ms < 0
    ) {
      invalid(`entries[${String(index)}].args.ms is invalid`);
    }
  }
  const digests = historyEntryDigests({ args, schema: schemaRaw as JsonValue | null });
  const argDigest = requireString(entry["argDigest"], `entries[${String(index)}].argDigest`, 64);
  if (!/^[0-9a-f]{64}$/u.test(argDigest) || argDigest !== digests.argDigest) {
    invalid(`entries[${String(index)}].argDigest mismatch`);
  }
  const schemaDigestRaw = entry["schemaDigest"] ?? null;
  if (schemaDigestRaw === null) {
    if (digests.schemaDigest !== null) invalid(`entries[${String(index)}].schemaDigest is required`);
  } else {
    const schemaDigest = requireString(schemaDigestRaw, `entries[${String(index)}].schemaDigest`, 64);
    if (
      !/^[0-9a-f]{64}$/u.test(schemaDigest) ||
      digests.schemaDigest === null ||
      schemaDigest !== digests.schemaDigest
    ) {
      invalid(`entries[${String(index)}].schemaDigest mismatch`);
    }
  }
  const executor = entry["executor"] ?? null;
  if (executor !== null && (typeof executor !== "string" || executor.length === 0 || executor.length > 64)) {
    invalid(`entries[${String(index)}].executor is invalid`);
  }
  const target = entry["target"] ?? null;
  if (target !== null && (typeof target !== "string" || target.length === 0 || target.length > 200)) {
    invalid(`entries[${String(index)}].target is invalid`);
  }
  if (isExec) {
    const execArgs = args as unknown as { readonly command: string };
    if (executor !== "command" || target !== `command/${execArgs.command}`) {
      invalid(`entries[${String(index)}] exec entry must bind its command target`);
    }
  }
  const workerWriteModeRaw = entry["workerWriteMode"];
  let workerWriteMode: WorkerWriteMode | undefined;
  if (workerWriteModeRaw !== undefined) {
    if (!isAgentWriteMode(workerWriteModeRaw)) {
      invalid(`entries[${String(index)}].workerWriteMode is invalid`);
    }
    if (kind !== "agent" && kind !== "exec") {
      invalid(`entries[${String(index)}] non-agent entry must not carry a workerWriteMode`);
    }
    workerWriteMode = workerWriteModeRaw;
  }
  const exclusiveCheckoutRaw = entry["exclusiveCheckout"] ?? false;
  if (typeof exclusiveCheckoutRaw !== "boolean") {
    invalid(`entries[${String(index)}].exclusiveCheckout must be a boolean`);
  }
  const reservationReleasedRaw = entry["reservationReleased"] ?? false;
  if (typeof reservationReleasedRaw !== "boolean") {
    invalid(`entries[${String(index)}].reservationReleased must be a boolean`);
  }
  const workerReservedRaw = entry["workerReserved"];
  let workerReserved: boolean | undefined;
  if (workerReservedRaw !== undefined) {
    if (typeof workerReservedRaw !== "boolean") {
      invalid(`entries[${String(index)}].workerReserved must be a boolean`);
    }
    if (kind !== "agent" && kind !== "exec") {
      invalid(`entries[${String(index)}] non-agent entry must not carry a workerReserved flag`);
    }
    workerReserved = workerReservedRaw;
  }
  const isWorkerEntry = kind === "agent" || kind === "exec";
  const projectRootRaw = entry["projectRoot"];
  const projectMatchedRootRaw = entry["projectMatchedRoot"];
  const checkoutRaw = entry["checkout"];
  const hasProjectFields =
    projectRootRaw !== undefined ||
    projectMatchedRootRaw !== undefined ||
    checkoutRaw !== undefined;
  let entryProjectRoot: string | undefined;
  let entryProjectMatchedRoot: string | undefined;
  let entryCheckout: CheckoutIdentitySnapshot | undefined;
  if (hasProjectFields) {
    if (!isWorkerEntry) {
      invalid(`entries[${String(index)}] non-worker entry must not carry a project or checkout`);
    }
    if (projectRootRaw === undefined || projectMatchedRootRaw === undefined || checkoutRaw === undefined) {
      invalid(`entries[${String(index)}] project and checkout fields must appear together`);
    }
    entryProjectRoot = requireString(projectRootRaw, `entries[${String(index)}].projectRoot`, 1_024);
    if (!entryProjectRoot.startsWith("/")) invalid(`entries[${String(index)}].projectRoot is invalid`);
    entryProjectMatchedRoot = requireString(
      projectMatchedRootRaw,
      `entries[${String(index)}].projectMatchedRoot`,
      1_024,
    );
    if (!entryProjectMatchedRoot.startsWith("/")) {
      invalid(`entries[${String(index)}].projectMatchedRoot is invalid`);
    }
    const checkoutIssue = checkoutIdentityError(checkoutRaw, `entries[${String(index)}].checkout`);
    if (checkoutIssue !== null) invalid(checkoutIssue);
    const identity = copyCheckoutIdentity(checkoutRaw as CheckoutIdentitySnapshot);
    if (!checkoutMatchesProjectRoot(identity, entryProjectRoot)) {
      invalid(`entries[${String(index)}].checkout does not match its project root`);
    }
    entryCheckout = identity;
  }
  const branchCountRaw = entry["branchCount"] ?? null;
  const concurrencyRaw = entry["concurrency"] ?? null;
  if (branchCountRaw !== null) requireNumber(branchCountRaw, `entries[${String(index)}].branchCount`, 0);
  if (concurrencyRaw !== null) requireNumber(concurrencyRaw, `entries[${String(index)}].concurrency`, 0);
  const gateIdRaw = entry["gateId"] ?? null;
  let gateId: string | null = null;
  if (gateIdRaw !== null) {
    gateId = requireString(gateIdRaw, `entries[${String(index)}].gateId`, GATE_ID_LIMIT);
    if (gateId.length === 0) invalid(`entries[${String(index)}].gateId is invalid`);
  }
  if (isGate) {
    if (gateId === null || gateId !== `gate-${sha256HexText(key).slice(0, 32)}`) {
      invalid(`entries[${String(index)}].gateId does not match its stable operation identity`);
    }
  } else if (gateId !== null) {
    invalid(`entries[${String(index)}] non-gate entry must not carry a gateId`);
  }
  const wakeAtRaw = entry["wakeAt"] ?? null;
  let wakeAt: number | null = null;
  if (wakeAtRaw !== null) {
    wakeAt = requireNumber(wakeAtRaw, `entries[${String(index)}].wakeAt`, 0);
  }
  if (isSleep) {
    if (wakeAt === null) invalid(`entries[${String(index)}].wakeAt is required for a sleep entry`);
  } else if (wakeAt !== null) {
    invalid(`entries[${String(index)}] non-sleep entry must not carry a wakeAt`);
  }
  if (isParallel) {
    if (!isRecord(args)) invalid(`entries[${String(index)}].args is not a parallel argument object`);
    const parallelArgs = args as Record<string, unknown>;
    const argKeys = Object.keys(parallelArgs).sort();
    if (argKeys.length !== 2 || argKeys[0] !== "concurrency" || argKeys[1] !== "items") {
      invalid(`entries[${String(index)}].args is not a parallel argument object`);
    }
    const items = parallelArgs["items"];
    if (!Array.isArray(items) || items.length > V2_LIMITS.maxFanout) {
      invalid(`entries[${String(index)}].args.items is invalid`);
    }
    const concurrency = requireNumber(parallelArgs["concurrency"], `entries[${String(index)}].args.concurrency`, 0);
    if (branchCountRaw !== items.length || concurrencyRaw !== concurrency) {
      invalid(`entries[${String(index)}] parallel branch count or concurrency disagrees with its arguments`);
    }
    if (items.length === 0) {
      if (concurrency !== 0) invalid(`entries[${String(index)}] empty parallel concurrency must be 0`);
    } else if (concurrency < 1 || concurrency > Math.min(items.length, V2_LIMITS.maxConcurrentWorkersPerRun)) {
      invalid(`entries[${String(index)}] parallel concurrency is outside its bound`);
    }
    if (schemaRaw !== null || schemaDigestRaw !== null) {
      invalid(`entries[${String(index)}] parallel entry must not carry a schema`);
    }
    if (executor !== null || target !== null) {
      invalid(`entries[${String(index)}] parallel entry must not carry an executor or target`);
    }
  } else if (branchCountRaw !== null || concurrencyRaw !== null) {
    invalid(`entries[${String(index)}] non-parallel entry must not carry parallel fields`);
  }
  const status = entry["status"];
  if (status !== "pending" && status !== "settled" && status !== "failed") {
    invalid(`entries[${String(index)}].status is invalid`);
  }
  if (isParallel && status !== "settled") {
    invalid(`entries[${String(index)}] parallel container must be settled`);
  }
  const attempt = requireNumber(entry["attempt"], `entries[${String(index)}].attempt`, isParallel || isWait ? 0 : 1);
  const attempts = requireNumber(entry["attempts"], `entries[${String(index)}].attempts`, isParallel || isWait ? 0 : 1);
  if ((kind === "agent" || kind === "exec") && attempts < attempt) {
    invalid(`entries[${String(index)}].attempts is behind attempt`);
  }
  if ((isParallel || isWait) && (attempt !== 0 || attempts !== 0)) {
    invalid(`entries[${String(index)}] ${kind} entry must not carry worker attempts`);
  }
  const childTaskIdRaw = entry["childTaskId"] ?? null;
  let childTaskId: string | null = null;
  if (childTaskIdRaw !== null) {
    childTaskId = requireString(childTaskIdRaw, `entries[${String(index)}].childTaskId`, 64);
    if (!/^[0-9]{1,20}$/u.test(childTaskId)) invalid(`entries[${String(index)}].childTaskId is invalid`);
  }
  if (isParallel && childTaskId !== null) {
    invalid(`entries[${String(index)}] parallel container must not own a child task`);
  }
  const launchIdsRaw = entry["launchIds"];
  if (
    !Array.isArray(launchIdsRaw) ||
    (isParallel || isWait
      ? launchIdsRaw.length !== 0
      : launchIdsRaw.length === 0 || launchIdsRaw.length > 64)
  ) {
    invalid(`entries[${String(index)}].launchIds is invalid`);
  }
  const launchIds = launchIdsRaw.map((value, launchIndex) =>
    requireString(value, `entries[${String(index)}].launchIds[${String(launchIndex)}]`, 2_048),
  );
  const resultRaw = entry["result"] ?? null;
  let result: JsonValue | null = null;
  if (resultRaw !== null) {
    try {
      result = validateJsonValue(resultRaw, {
        maxDepth: JSON_MAX_DEPTH,
        maxBytes: 65_536,
      });
    } catch {
      invalid(`entries[${String(index)}].result is not finite bounded JSON`);
    }
  }
  const failureRaw = entry["failure"] ?? null;
  const failure = failureRaw === null ? null : validateFailure(failureRaw, `entries[${String(index)}].failure`);
  if (isParallel) {
    if (result !== null || failure !== null) {
      invalid(`entries[${String(index)}] parallel container must not carry a result or failure`);
    }
  } else if (status === "pending") {
    if (childTaskId === null || result !== null || failure !== null) {
      invalid(`entries[${String(index)}] pending entry shape is inconsistent`);
    }
  } else if (status === "settled") {
    if (failure !== null) invalid(`entries[${String(index)}] settled entry shape is inconsistent`);
    if (isGate) {
      try {
        parseGateResultValue(result, args);
      } catch {
        invalid(`entries[${String(index)}] settled gate entry needs a valid decision result`);
      }
    } else if (isSleep) {
      if (result !== null) invalid(`entries[${String(index)}] settled sleep entry result must be null`);
    } else if (isExec) {
      if (result === null) invalid(`entries[${String(index)}] settled exec entry needs a result`);
      try {
        validateExecResultValue(result);
      } catch {
        invalid(`entries[${String(index)}] settled exec entry result is invalid`);
      }
    } else if (result === null) {
      invalid(`entries[${String(index)}] settled entry shape is inconsistent`);
    }
  } else if (failure === null || result !== null) {
    invalid(`entries[${String(index)}] failed entry shape is inconsistent`);
  }
  const sessionResumeRaw = entry["sessionResumeId"];
  let sessionResumeId: string | undefined;
  if (sessionResumeRaw !== undefined && sessionResumeRaw !== null) {
    sessionResumeId = requireString(
      sessionResumeRaw,
      `entries[${String(index)}].sessionResumeId`,
      512,
    );
    if (kind !== "agent" || !isAgentSession || status === "failed") {
      invalid(`entries[${String(index)}].sessionResumeId is invalid for this entry`);
    }
  }
  if (kind === "agent" && isAgentSession && status === "settled" && sessionResumeId === undefined) {
    invalid(`entries[${String(index)}] settled session entry needs a resume id`);
  }
  const copiedFromRaw = entry["copiedFromRunId"];
  let copiedFromRunId: string | undefined;
  if (copiedFromRaw !== undefined) {
    copiedFromRunId = requireString(
      copiedFromRaw,
      `entries[${String(index)}].copiedFromRunId`,
      128,
    );
    if (!IDENTIFIER_PATTERN.test(copiedFromRunId) || status !== "settled") {
      invalid(`entries[${String(index)}].copiedFromRunId is invalid for this entry`);
    }
    if (kind === "agent" && isAgentSession) {
      invalid(`entries[${String(index)}].copiedFromRunId cannot reference a session send`);
    }
  }
  const attemptFailuresRaw = entry["attemptFailures"] ?? [];
  if (!Array.isArray(attemptFailuresRaw) || attemptFailuresRaw.length > 64) {
    invalid(`entries[${String(index)}].attemptFailures is invalid`);
  }
  const attemptFailures = attemptFailuresRaw.map((attemptRaw, attemptIndex) => {
    if (!isRecord(attemptRaw)) invalid(`entries[${String(index)}].attemptFailures[${String(attemptIndex)}] is invalid`);
    return {
      attempt: requireNumber(attemptRaw["attempt"], "attemptFailures.attempt", 1),
      launchId: requireString(attemptRaw["launchId"], "attemptFailures.launchId", 2_048),
      failure: validateFailure(attemptRaw["failure"], "attemptFailures.failure"),
    };
  });
  if (kind === "agent" && schemaRaw === null) invalid(`entries[${String(index)}] agent entry needs a schema`);
  if (isParallel && attemptFailuresRaw.length !== 0) {
    invalid(`entries[${String(index)}] parallel container must not carry attempt failures`);
  }
  if (isWait && attemptFailuresRaw.length !== 0) {
    invalid(`entries[${String(index)}] ${kind} entry must not carry attempt failures`);
  }
  if (isWait && (executor !== null || target !== null)) {
    invalid(`entries[${String(index)}] ${kind} entry must not carry an executor or target`);
  }
  return {
    key,
    invocationId,
    branchPath,
    ordinal,
    kind: kind as OperationKind,
    args,
    schema: schemaRaw as JsonValue | null,
    argDigest,
    schemaDigest: digests.schemaDigest,
    executor,
    target,
    ...(workerWriteMode === undefined ? {} : { workerWriteMode }),
    ...(entryProjectRoot === undefined ? {} : { projectRoot: entryProjectRoot }),
    ...(entryProjectMatchedRoot === undefined ? {} : { projectMatchedRoot: entryProjectMatchedRoot }),
    ...(entryCheckout === undefined ? {} : { checkout: entryCheckout }),
    exclusiveCheckout: exclusiveCheckoutRaw,
    reservationReleased: reservationReleasedRaw,
    ...(workerReserved === undefined ? {} : { workerReserved }),
    branchCount: branchCountRaw as number | null,
    concurrency: concurrencyRaw as number | null,
    gateId,
    wakeAt,
    status,
    attempt,
    attempts,
    childTaskId,
    launchIds,
    result,
    failure,
    ...(sessionResumeId === undefined ? {} : { sessionResumeId }),
    ...(copiedFromRunId === undefined ? {} : { copiedFromRunId }),
    attemptFailures,
  };
}


const WORKER_PHASES: readonly V2WorkerAttemptPhase[] = [
  "intended",
  "issued",
  "adopted",
  "settled",
  "failed",
  "suspended",
  "abandoned",
];
const WORKER_CLEANUP_STATES: readonly V2WorkerCleanupState[] = ["none", "pending", "done", "unresolved"];
const WORKER_LABEL_KEY = /^[a-z0-9][a-z0-9._/-]{0,63}$/u;
const WORKER_LABEL_VALUE = /^[^\0]{1,128}$/u;
const WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
const WORKER_TARGET = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u;

function validateWorkerHandle(value: unknown, label: string): WorkerHandle | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) invalid(`${label} must be an object or null`);
  const address = requireString(value["address"], `${label}.address`, 128);
  const nameRaw = value["name"] ?? null;
  const targetRaw = value["target"] ?? null;
  const projectRaw = value["projectRoot"] ?? null;
  const name =
    nameRaw === null
      ? null
      : requireString(nameRaw, `${label}.name`, 64);
  const target =
    targetRaw === null
      ? null
      : requireString(targetRaw, `${label}.target`, 200);
  const projectRoot =
    projectRaw === null
      ? null
      : requireString(projectRaw, `${label}.projectRoot`, 1_024);
  if (name !== null && !WORKER_NAME.test(name)) invalid(`${label}.name is invalid`);
  if (target !== null && !WORKER_TARGET.test(target)) invalid(`${label}.target is invalid`);
  if (projectRoot !== null && !projectRoot.startsWith("/")) invalid(`${label}.projectRoot is invalid`);
  return { address, name, target, projectRoot };
}

function validateWorkerLabelsField(value: unknown, label: string): Record<string, string> {
  if (!isRecord(value)) invalid(`${label} must be an object`);
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > 8) invalid(`${label} must be a bounded non-empty object`);
  const labels: Record<string, string> = {};
  for (const key of keys.sort()) {
    if (!WORKER_LABEL_KEY.test(key)) invalid(`${label} key is invalid`);
    const entry = value[key];
    if (typeof entry !== "string" || !WORKER_LABEL_VALUE.test(entry)) {
      invalid(`${label} value is invalid`);
    }
    labels[key] = entry;
  }
  return labels;
}

function validateWorkerAttemptOutcome(value: unknown, label: string): V2WorkerAttemptOutcomeRecord {
  if (!isRecord(value)) invalid(`${label} must be an object`);
  const status = value["status"];
  if (status === "settled") {
    let settledValue: JsonValue;
    try {
      settledValue = validateJsonValue(value["value"] ?? null, {
        maxDepth: JSON_MAX_DEPTH,
        maxBytes: 65_536,
      });
    } catch {
      invalid(`${label}.value is not finite bounded JSON`);
    }
    return { status: "settled", value: settledValue };
  }
  if (status === "failed") {
    const failure = validateFailure(value["failure"], `${label}.failure`);
    const retryEligible = value["retryEligible"] ?? false;
    if (typeof retryEligible !== "boolean") invalid(`${label}.retryEligible must be a boolean`);
    return { status: "failed", failure, retryEligible };
  }
  return invalid(`${label}.status is invalid`);
}

function validateWorkerAttemptState(raw: unknown, index: number): V2WorkerAttemptState {
  if (!isRecord(raw)) invalid(`workerAttempts[${String(index)}] must be an object`);
  const label = `workerAttempts[${String(index)}]`;
  const launchId = requireString(raw["launchId"], `${label}.launchId`, 2_048);
  const operationKey = requireString(raw["operationKey"], `${label}.operationKey`, OPERATION_KEY_LIMIT);
  const invocationId = requireString(raw["invocationId"], `${label}.invocationId`, 128);
  if (!IDENTIFIER_PATTERN.test(invocationId)) invalid(`${label}.invocationId is invalid`);
  const branchPath = raw["branchPath"];
  if (
    typeof branchPath !== "string" ||
    branchPath.length > BRANCH_PATH_LIMIT ||
    (branchPath !== "" && !BRANCH_PATH_PATTERN.test(branchPath))
  ) {
    invalid(`${label}.branchPath is invalid`);
  }
  const ordinal = requireNumber(raw["ordinal"], `${label}.ordinal`, 0);
  const attempt = requireNumber(raw["attempt"], `${label}.attempt`, 1);
  const executor = requireString(raw["executor"], `${label}.executor`, 64);
  const target = requireString(raw["target"], `${label}.target`, 200);
  if (!WORKER_TARGET.test(target)) invalid(`${label}.target is invalid`);
  const role = requireString(raw["role"], `${label}.role`, 64);
  if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(role)) invalid(`${label}.role is invalid`);
  const projectRoot = requireString(raw["projectRoot"], `${label}.projectRoot`, 1_024);
  if (!projectRoot.startsWith("/")) invalid(`${label}.projectRoot is invalid`);
  const projectMatchedRoot = requireString(raw["projectMatchedRoot"], `${label}.projectMatchedRoot`, 1_024);
  if (!projectMatchedRoot.startsWith("/")) invalid(`${label}.projectMatchedRoot is invalid`);
  const checkoutRaw = raw["checkout"];
  let checkout: CheckoutIdentitySnapshot | undefined;
  if (checkoutRaw !== undefined) {
    const issue = checkoutIdentityError(checkoutRaw, `${label}.checkout`);
    if (issue !== null) invalid(issue);
    const identity = copyCheckoutIdentity(checkoutRaw as CheckoutIdentitySnapshot);
    if (!checkoutMatchesProjectRoot(identity, projectRoot)) {
      invalid(`${label}.checkout does not match its project root`);
    }
    checkout = identity;
  }
  const generationRaw = raw["generation"];
  let generation: number | undefined;
  if (generationRaw !== undefined) {
    generation = requireNumber(generationRaw, `${label}.generation`, 1);
  }
  const workerWriteMode = raw["workerWriteMode"];
  if (!isAgentWriteMode(workerWriteMode)) {
    invalid(`${label}.workerWriteMode is invalid`);
  }
  const exclusiveCheckoutRaw = raw["exclusiveCheckout"] ?? false;
  if (typeof exclusiveCheckoutRaw !== "boolean") {
    invalid(`${label}.exclusiveCheckout must be a boolean`);
  }
  const checkoutHeldRaw = raw["checkoutHeld"] ?? false;
  if (typeof checkoutHeldRaw !== "boolean") {
    invalid(`${label}.checkoutHeld must be a boolean`);
  }
  const name = requireString(raw["name"], `${label}.name`, 32);
  if (!WORKER_NAME.test(name)) invalid(`${label}.name is invalid`);
  const labels = validateWorkerLabelsField(raw["labels"], `${label}.labels`);
  const phase = raw["phase"];
  if (typeof phase !== "string" || !(WORKER_PHASES as readonly string[]).includes(phase)) {
    invalid(`${label}.phase is invalid`);
  }
  const crossed = raw["crossed"];
  if (typeof crossed !== "boolean") invalid(`${label}.crossed must be a boolean`);
  const routingDigestRaw = raw["routingDigest"] ?? null;
  let routingDigest: string | null = null;
  if (routingDigestRaw !== null) {
    if (typeof routingDigestRaw !== "string" || !/^[0-9a-f]{64}$/u.test(routingDigestRaw)) {
      invalid(`${label}.routingDigest is invalid`);
    }
    routingDigest = routingDigestRaw;
  }
  const launchProvenImpossibleRaw = raw["launchProvenImpossible"];
  let launchProvenImpossible: boolean | undefined;
  if (launchProvenImpossibleRaw !== undefined) {
    if (typeof launchProvenImpossibleRaw !== "boolean") {
      invalid(`${label}.launchProvenImpossible must be a boolean`);
    }
    launchProvenImpossible = launchProvenImpossibleRaw;
  }
  let durableOutcome: V2WorkerAttemptOutcomeRecord | null | undefined;
  if (Object.prototype.hasOwnProperty.call(raw, "durableOutcome")) {
    const outcomeRaw = raw["durableOutcome"];
    durableOutcome =
      outcomeRaw === null || outcomeRaw === undefined
        ? null
        : validateWorkerAttemptOutcome(outcomeRaw, `${label}.durableOutcome`);
  }
  const stopVerifiedRaw = raw["stopVerified"];
  let stopVerified: boolean | undefined;
  if (stopVerifiedRaw !== undefined) {
    if (typeof stopVerifiedRaw !== "boolean") invalid(`${label}.stopVerified must be a boolean`);
    stopVerified = stopVerifiedRaw;
  }
  const inspectionHoldRaw = raw["inspectionHold"];
  let inspectionHold: boolean | undefined;
  if (inspectionHoldRaw !== undefined) {
    if (typeof inspectionHoldRaw !== "boolean") invalid(`${label}.inspectionHold must be a boolean`);
    inspectionHold = inspectionHoldRaw;
  }
  const acknowledgementRaw = raw["checkoutAcknowledgement"];
  let checkoutAcknowledgement:
    | {
        readonly version: 1;
        readonly acknowledgedAt: number;
        readonly generation: number;
        readonly checkout: string;
      }
    | undefined;
  if (acknowledgementRaw !== undefined) {
    if (!isRecord(acknowledgementRaw)) invalid(`${label}.checkoutAcknowledgement must be an object`);
    const ackKeys = Object.keys(acknowledgementRaw).sort();
    const expectedAckKeys = ["acknowledgedAt", "checkout", "generation", "version"];
    if (ackKeys.length !== expectedAckKeys.length || ackKeys.some((key, i) => key !== expectedAckKeys[i])) {
      invalid(`${label}.checkoutAcknowledgement has unexpected fields`);
    }
    if (acknowledgementRaw["version"] !== 1) {
      invalid(`${label}.checkoutAcknowledgement.version must be 1`);
    }
    const acknowledgedAt = requireNumber(
      acknowledgementRaw["acknowledgedAt"],
      `${label}.checkoutAcknowledgement.acknowledgedAt`,
      0,
    );
    const acknowledgementGeneration = requireNumber(
      acknowledgementRaw["generation"],
      `${label}.checkoutAcknowledgement.generation`,
      1,
    );
    const acknowledgementCheckout = requireString(
      acknowledgementRaw["checkout"],
      `${label}.checkoutAcknowledgement.checkout`,
      64,
    );
    if (!/^[0-9a-f]{64}$/u.test(acknowledgementCheckout)) {
      invalid(`${label}.checkoutAcknowledgement.checkout is invalid`);
    }
    if (
      inspectionHoldRaw === true ||
      (generation !== undefined && acknowledgementGeneration !== generation)
    ) {
      invalid(`${label}.checkoutAcknowledgement is inconsistent with its hold/generation`);
    }
    checkoutAcknowledgement = {
      version: 1,
      acknowledgedAt,
      generation: acknowledgementGeneration,
      checkout: acknowledgementCheckout,
    };
  }
  const handle = validateWorkerHandle(raw["handle"] ?? null, `${label}.handle`);
  const failureRaw = raw["failure"] ?? null;
  const failure = failureRaw === null ? null : validateFailure(failureRaw, `${label}.failure`);
  const retryEligible = raw["retryEligible"];
  if (typeof retryEligible !== "boolean") invalid(`${label}.retryEligible must be a boolean`);
  const cleanup = raw["cleanup"];
  if (typeof cleanup !== "string" || !(WORKER_CLEANUP_STATES as readonly string[]).includes(cleanup)) {
    invalid(`${label}.cleanup is invalid`);
  }
  const cleanupReasonRaw = raw["cleanupReason"] ?? null;
  const cleanupReason =
    cleanupReasonRaw === null ? null : requireString(cleanupReasonRaw, `${label}.cleanupReason`, 500);
  const attemptMsRaw = raw["attemptMs"];
  let attemptMs: number | undefined;
  if (attemptMsRaw !== undefined) {
    attemptMs = requireNumber(attemptMsRaw, `${label}.attemptMs`, 1);
  }
  const startedAt = requireNumber(raw["startedAt"], `${label}.startedAt`, 0);
  const updatedAt = requireNumber(raw["updatedAt"], `${label}.updatedAt`, 0);
  if (updatedAt < startedAt) invalid(`${label}.updatedAt precedes startedAt`);
  return {
    launchId,
    operationKey,
    invocationId,
    branchPath,
    ordinal,
    attempt,
    executor,
    target,
    role,
    projectRoot,
    projectMatchedRoot,
    ...(checkout === undefined ? {} : { checkout }),
    ...(generation === undefined ? {} : { generation }),
    workerWriteMode,
    exclusiveCheckout: exclusiveCheckoutRaw,
    checkoutHeld: checkoutHeldRaw,
    name,
    labels,
    phase: phase as V2WorkerAttemptPhase,
    crossed,
    routingDigest,
    ...(launchProvenImpossible === undefined ? {} : { launchProvenImpossible }),
    ...(durableOutcome === undefined ? {} : { durableOutcome }),
    ...(stopVerified === undefined ? {} : { stopVerified }),
    ...(inspectionHold === undefined ? {} : { inspectionHold }),
    ...(checkoutAcknowledgement === undefined ? {} : { checkoutAcknowledgement }),
    handle,
    failure,
    retryEligible,
    cleanup: cleanup as V2WorkerCleanupState,
    cleanupReason,
    ...(attemptMs === undefined ? {} : { attemptMs }),
    startedAt,
    updatedAt,
  };
}

function validateUnresolvedWorker(raw: unknown, index: number): V2UnresolvedWorker {
  if (!isRecord(raw)) invalid(`unresolvedWorkers[${String(index)}] must be an object`);
  const label = `unresolvedWorkers[${String(index)}]`;
  const launchId = requireString(raw["launchId"], `${label}.launchId`, 2_048);
  const operationKey = requireString(raw["operationKey"], `${label}.operationKey`, OPERATION_KEY_LIMIT);
  const attempt = requireNumber(raw["attempt"], `${label}.attempt`, 1);
  const executor = requireString(raw["executor"], `${label}.executor`, 64);
  const target = requireString(raw["target"], `${label}.target`, 200);
  if (!WORKER_TARGET.test(target)) invalid(`${label}.target is invalid`);
  const projectRoot = requireString(raw["projectRoot"], `${label}.projectRoot`, 1_024);
  if (!projectRoot.startsWith("/")) invalid(`${label}.projectRoot is invalid`);
  const name = requireString(raw["name"], `${label}.name`, 32);
  if (!WORKER_NAME.test(name)) invalid(`${label}.name is invalid`);
  const handle = validateWorkerHandle(raw["handle"] ?? null, `${label}.handle`);
  const reason = requireString(raw["reason"], `${label}.reason`, 500);
  const at = requireNumber(raw["at"], `${label}.at`, 0);
  return { launchId, operationKey, attempt, executor, target, projectRoot, name, handle, reason, at };
}

export function validateHistoryDocument(
  raw: unknown,
  expectedRunId?: string,
): V2HistoryDocumentValue {
  if (!isRecord(raw)) invalid("document must be an object");
  const doc = raw as Record<string, unknown>;
  if (doc["version"] !== 1) invalid("history version must be 1");
  const runId = requireString(doc["runId"], "runId", 128);
  if (expectedRunId !== undefined && runId !== expectedRunId) invalid("history runId mismatch");
  const status = doc["status"];
  if (typeof status !== "string" || !(STATUSES as readonly string[]).includes(status)) {
    invalid("status is invalid");
  }
  const runStatus = status as RunStatus;
  const cursor = requireNumber(doc["cursor"], "cursor", 0);
  const createdAt = requireNumber(doc["createdAt"], "createdAt", 0);
  const updatedAt = requireNumber(doc["updatedAt"], "updatedAt", 0);
  const deadlineAt = requireNumber(doc["deadlineAt"], "deadlineAt", 0);
  if (updatedAt < createdAt) invalid("updatedAt precedes createdAt");
  if (deadlineAt <= createdAt) invalid("deadlineAt must be after createdAt");
  const deadlinePausedAtRaw = doc["deadlinePausedAt"];
  let deadlinePausedAt: number | undefined;
  if (deadlinePausedAtRaw !== undefined) {
    deadlinePausedAt = requireNumber(deadlinePausedAtRaw, "deadlinePausedAt", 0);
    if (deadlinePausedAt >= deadlineAt) {
      invalid("deadlinePausedAt must be before deadlineAt");
    }
    if (deadlinePausedAt > updatedAt) {
      invalid("deadlinePausedAt must not be after updatedAt");
    }
  }
  const terminalAtRaw = doc["terminalAt"];
  let terminalAt: number | undefined;
  if (terminalAtRaw !== undefined) {
    terminalAt = requireNumber(terminalAtRaw, "terminalAt", 0);
    if (terminalAt < createdAt) invalid("terminalAt must not precede createdAt");
    if (terminalAt > updatedAt) invalid("terminalAt must not be after updatedAt");
    if (runStatus !== "completed" && runStatus !== "failed" && runStatus !== "cancelled") {
      invalid("non-terminal run must not carry terminalAt");
    }
  }
  const artifactDigest = requireString(doc["artifactDigest"], "artifactDigest", 64);
  if (!/^[0-9a-f]{64}$/u.test(artifactDigest)) invalid("artifactDigest is invalid");
  const versionsRaw = doc["versions"];
  if (!isRecord(versionsRaw)) invalid("versions must be an object");
  const versions = {
    sdk: validateVersionLabel(versionsRaw["sdk"], "versions.sdk"),
    compiler: validateVersionLabel(versionsRaw["compiler"], "versions.compiler"),
    runtime: validateVersionLabel(versionsRaw["runtime"], "versions.runtime"),
  };
  const started = doc["started"];
  if (typeof started !== "boolean") invalid("started must be a boolean");
  const entriesRaw = doc["entries"];
  if (!Array.isArray(entriesRaw) || entriesRaw.length > 1_000) invalid("entries must be a bounded array");
  const entries = entriesRaw.map((entry, index) => validateHistoryEntry(entry, runId, index));
  if (deadlinePausedAt !== undefined) {
    if (runStatus === "completed" || runStatus === "failed" || runStatus === "cancelled") {
      invalid("terminal run must not carry a deadline pause");
    }
    const pending = entries.filter((entry) => entry.status === "pending");
    if (pending.length === 0 || pending.some((entry) => entry.kind !== "gate")) {
      invalid("a deadline pause requires pending gate operations only");
    }
  }
  const keys = new Set<string>();
  for (const entry of entries) {
    if (keys.has(entry.key)) invalid(`duplicate operation key ${entry.key}`);
    keys.add(entry.key);
  }
  const ordinalsByBranch = new Map<string, Set<number>>();
  for (const entry of entries) {
    const seen = ordinalsByBranch.get(entry.branchPath) ?? new Set<number>();
    if (seen.has(entry.ordinal)) {
      invalid(`duplicate ordinal ${String(entry.ordinal)} in branch ${entry.branchPath}`);
    }
    seen.add(entry.ordinal);
    ordinalsByBranch.set(entry.branchPath, seen);
  }
  for (const [branchPath, seen] of ordinalsByBranch) {
    for (let ordinal = 0; ordinal < seen.size; ordinal += 1) {
      if (!seen.has(ordinal)) {
        invalid(`branch ${branchPath} has a non-contiguous ordinal ${String(ordinal)}`);
      }
    }
  }
  const entryByKey = new Map(entries.map((entry) => [entry.key, entry]));
  for (const entry of entries) {
    if (entry.branchPath === "") continue;
    const segments = entry.branchPath.split("/");
    let parentPath = "";
    for (const segment of segments) {
      const match = /^(\d+)\.(\d+)$/u.exec(segment);
      if (match === null) invalid(`branch ${entry.branchPath} has an invalid segment`);
      const parentOrdinal = Number(match[1]);
      const branchIndex = Number(match[2]);
      const parentKey = `${runId}:${parentPath}:${String(parentOrdinal)}`;
      const container = entryByKey.get(parentKey);
      if (
        container === undefined ||
        container.kind !== "parallel" ||
        container.branchCount === null
      ) {
        invalid(`branch ${entry.branchPath} references a missing parallel container`);
      }
      if (branchIndex < 0 || branchIndex >= container.branchCount) {
        invalid(`branch ${entry.branchPath} index is outside its parallel container`);
      }
      parentPath = parentPath === "" ? segment : `${parentPath}/${segment}`;
    }
  }
  const reservationsRaw = doc["reservations"];
  if (!isRecord(reservationsRaw)) invalid("reservations must be an object");
  const reservations: V2ReservationCounts = {
    operations: requireNumber(reservationsRaw["operations"], "reservations.operations", 0),
    workers: requireNumber(reservationsRaw["workers"], "reservations.workers", 0),
    attempts: requireNumber(reservationsRaw["attempts"], "reservations.attempts", 0),
    activeWorkers: requireNumber(reservationsRaw["activeWorkers"], "reservations.activeWorkers", 0),
  };
  if (reservations.activeWorkers > reservations.workers) invalid("activeWorkers exceeds workers");
  const resultRaw = doc["result"] ?? null;
  let result: JsonValue | null = null;
  if (resultRaw !== null) {
    try {
      result = validateJsonValue(resultRaw, { maxDepth: JSON_MAX_DEPTH, maxBytes: 65_536 });
    } catch {
      invalid("result is not finite bounded JSON");
    }
  }
  const failureRaw = doc["failure"] ?? null;
  const failure = failureRaw === null ? null : validateFailure(failureRaw, "failure");
  const fenceRaw = doc["fence"];
  if (!isRecord(fenceRaw)) invalid("fence must be an object");
  const cancelled = fenceRaw["cancelled"];
  if (typeof cancelled !== "boolean") invalid("fence.cancelled must be a boolean");
  const fenceAtRaw = fenceRaw["at"] ?? null;
  const fenceAt = fenceAtRaw === null ? null : requireNumber(fenceAtRaw, "fence.at", 0);
  if (cancelled !== (fenceAt !== null)) invalid("fence cancelled/at are inconsistent");
  const fenceFatalRaw = fenceRaw["fatal"];
  const fenceFatal =
    fenceFatalRaw === undefined || fenceFatalRaw === null
      ? null
      : validateFailure(fenceFatalRaw, "fence.fatal");
  const suspensionRaw = doc["suspension"] ?? null;
  let suspension: { reason: string; code: string | null } | null = null;
  if (suspensionRaw !== null) {
    if (!isRecord(suspensionRaw)) invalid("suspension must be an object");
    const reason = requireString(suspensionRaw["reason"], "suspension.reason", FAILURE_MESSAGE_LIMIT);
    const codeRaw = suspensionRaw["code"] ?? null;
    if (codeRaw !== null && !isV2ErrorCode(codeRaw)) invalid("suspension.code is not a stable code");
    suspension = { reason, code: codeRaw as string | null };
  }
  if (runStatus === "completed") {
    if (result === null || failure !== null || suspension !== null || cancelled) {
      invalid("completed run shape is inconsistent");
    }
  } else if (runStatus === "failed") {
    if (result !== null || failure === null || suspension !== null) {
      invalid("failed run shape is inconsistent");
    }
  } else if (runStatus === "cancelled") {
    if (result !== null || failure !== null || suspension !== null || !cancelled) {
      invalid("cancelled run shape is inconsistent");
    }
  } else if (runStatus === "suspended") {
    if (result !== null || failure !== null || suspension === null || cancelled) {
      invalid("suspended run shape is inconsistent");
    }
  } else if (result !== null || failure !== null || suspension !== null || cancelled) {
    invalid(`${runStatus} run must not carry terminal, suspension or cancellation state`);
  }
  const workerAttemptsRaw = doc["workerAttempts"] ?? [];
  if (!Array.isArray(workerAttemptsRaw) || workerAttemptsRaw.length > 512) {
    invalid("workerAttempts must be a bounded array");
  }
  const workerAttempts = workerAttemptsRaw.map((attempt, index) =>
    validateWorkerAttemptState(attempt, index),
  );
  const workerLaunchIds = new Set<string>();
  for (const attempt of workerAttempts) {
    if (workerLaunchIds.has(attempt.launchId)) invalid("duplicate worker attempt launch id");
    workerLaunchIds.add(attempt.launchId);
  }
  const unresolvedRaw = doc["unresolvedWorkers"] ?? [];
  if (!Array.isArray(unresolvedRaw) || unresolvedRaw.length > 512) {
    invalid("unresolvedWorkers must be a bounded array");
  }
  const unresolvedWorkers = unresolvedRaw.map((entry, index) =>
    validateUnresolvedWorker(entry, index),
  );
  return {
    version: 1,
    runId,
    status: runStatus,
    cursor,
    createdAt,
    updatedAt,
    deadlineAt,
    ...(deadlinePausedAt === undefined ? {} : { deadlinePausedAt }),
    ...(terminalAt === undefined ? {} : { terminalAt }),
    artifactDigest,
    versions,
    started,
    entries,
    reservations,
    result,
    failure,
    fence:
      fenceFatal === null
        ? { cancelled, at: fenceAt }
        : { cancelled, at: fenceAt, fatal: fenceFatal },
    suspension,
    workerAttempts,
    unresolvedWorkers,
  };
}

/** Canonical stored byte count used against maxReplayBytesPerRun. */
export function historyDocumentBytes(value: V2HistoryDocumentValue): number {
  try {
    return canonicalJsonByteLength(value, { maxDepth: JSON_MAX_DEPTH });
  } catch {
    throw new ArgosV2Error("invalid_run_state", "replay history is not finite JSON");
  }
}

export function copyHistoryDocument(value: Readonly<V2HistoryDocumentValue>): V2HistoryDocumentValue {
  return validateHistoryDocument(JSON.parse(JSON.stringify(value)) as unknown, value.runId);
}

/** History rows projected for one evaluator invocation (canonical comparison strings only). */
export interface EvaluatorHistoryEntry {
  readonly key: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly kind: OperationKind;
  readonly status: V2HistoryEntryValue["status"];
  readonly argCanonical: string;
  readonly schemaCanonical: string | null;
  readonly argDigest: string;
  readonly schemaDigest: string | null;
  readonly branchCount: number | null;
  readonly concurrency: number | null;
  readonly result: JsonValue | null;
  readonly failure: Failure | null;
  readonly sessionResumeId?: string;
}

export function evaluatorHistory(entries: readonly V2HistoryEntryValue[]): EvaluatorHistoryEntry[] {
  return entries.map((entry) => {
    const normalizedArgs = entry.kind === "agent"
      ? (normalizeAgentCommandArgs(entry.args) as unknown as JsonValue)
      : entry.kind === "exec"
        ? (normalizeExecCommandArgs(entry.args) as unknown as JsonValue)
        : entry.args;
    const argCanonical = canonicalJson(normalizedArgs, { maxDepth: JSON_MAX_DEPTH });
    const descriptor = storedSchemaDescriptor(entry.schema);
    const schemaCanonical =
      descriptor === null ? null : canonicalJson(descriptor, { maxDepth: JSON_MAX_DEPTH });
    return {
      key: entry.key,
      branchPath: entry.branchPath,
      ordinal: entry.ordinal,
      kind: entry.kind,
      status: entry.status,
      argCanonical,
      schemaCanonical,
      argDigest: entry.argDigest,
      schemaDigest: entry.schemaDigest,
      branchCount: entry.branchCount,
      concurrency: entry.concurrency,
      result: entry.result === null ? null : (JSON.parse(JSON.stringify(entry.result)) as JsonValue),
      failure:
        entry.failure === null
          ? null
          : { code: entry.failure.code, message: entry.failure.message },
      ...(entry.sessionResumeId === undefined ? {} : { sessionResumeId: entry.sessionResumeId }),
    };
  });
}

/** Check a JSON value against a stored schema subset; returns a field path message or null. */
export function checkSchemaValue(value: unknown, descriptor: SchemaDescriptor, path = "output"): string | null {
  switch (descriptor.kind) {
    case "string":
      return typeof value === "string" ? null : `${path}: must be a string`;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : `${path}: must be a finite number`;
    case "boolean":
      return typeof value === "boolean" ? null : `${path}: must be a boolean`;
    case "array": {
      if (!Array.isArray(value)) return `${path}: must be an array`;
      if (descriptor.max !== null && value.length > descriptor.max) {
        return `${path}: array length exceeds ${String(descriptor.max)}`;
      }
      for (let index = 0; index < value.length; index += 1) {
        const failure = checkSchemaValue(value[index], descriptor.item, `${path}[${String(index)}]`);
        if (failure !== null) return failure;
      }
      return null;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return `${path}: must be an object`;
      }
      const record = value as Record<string, unknown>;
      const expected = Object.keys(descriptor.shape).sort();
      const expectedSet = new Set(expected);
      for (const key of Object.keys(record)) {
        if (!expectedSet.has(key)) return `${path}: contains an unexpected property`;
      }
      for (const key of expected) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) {
          return `${path}.${key}: is required`;
        }
        const child = descriptor.shape[key];
        if (child === undefined) continue;
        const failure = checkSchemaValue(record[key], child, `${path}.${key}`);
        if (failure !== null) return failure;
      }
      return null;
    }
  }
}

/** Validate branch identity against committed parallel entries; returns an error message or null. */
export function checkBranchInHistory(
  history: V2HistoryDocumentValue,
  branchPath: string,
): string | null {
  if (branchPath === "") return null;
  if (!BRANCH_PATH_PATTERN.test(branchPath)) return "branchPath is invalid";
  const segments = branchPath.split("/");
  let parentPath = "";
  for (const segment of segments) {
    const match = /^(\d+)\.(\d+)$/u.exec(segment);
    if (match === null) return "branchPath segment is invalid";
    const parentOrdinal = Number(match[1]);
    const branchIndex = Number(match[2]);
    const parentKey = `${history.runId}:${parentPath}:${String(parentOrdinal)}`;
    const container = history.entries.find((entry) => entry.key === parentKey);
    if (container === undefined || container.kind !== "parallel" || container.branchCount === null) {
      return "branchPath references a missing historical parallel operation";
    }
    if (branchIndex < 0 || branchIndex >= container.branchCount) {
      return "branchPath index is outside the historical branch count";
    }
    parentPath = parentPath === "" ? segment : `${parentPath}/${segment}`;
  }
  return null;
}

/** Assert a command's arguments and schema fit the effective policy caps. */
export function assertCommandWithinLimits(
  args: JsonValue,
  schema: SchemaDescriptor | null,
  limits: V2PolicyLimits,
): void {
  const argBytes = canonicalJsonByteLength(args, { maxDepth: JSON_MAX_DEPTH });
  if (argBytes > limits.maxJsonValueBytes) {
    throw new ArgosV2Error(
      "json_too_large",
      `command arguments are ${String(argBytes)} bytes; cap is ${String(limits.maxJsonValueBytes)}`,
    );
  }
  if (schema !== null) {
    const schemaBytes = canonicalJsonByteLength(schema, { maxDepth: JSON_MAX_DEPTH });
    if (schemaBytes > limits.schemaBytes) {
      throw new ArgosV2Error(
        "schema_limit",
        `command schema is ${String(schemaBytes)} bytes; cap is ${String(limits.schemaBytes)}`,
      );
    }
  }
}
