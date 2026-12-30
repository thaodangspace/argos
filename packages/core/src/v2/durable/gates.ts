/**
 * Durable voluntary gates: stable gate identity, pending document validation, history-entry
 * construction and the decision signal delivered to a gate's waiting child task.
 *
 * A gate is workflow logic only. It never grants a role, project, write access or approval
 * authority; the daemon authorizes the decision request itself and the first committed decision
 * wins atomically with its history outcome, event and idempotency receipt.
 */

import { defineSignal } from "@earendil-works/pi-durable";

import {
  GATE_CHOICE_LIMIT,
  GATE_CHOICES_LIMIT,
  GATE_COMMENT_LIMIT,
  GATE_ID_LIMIT,
  GATE_QUESTION_LIMIT,
  parseGateResultValue,
  type CommandEnvelope,
} from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import { canonicalJsonDigest, JSON_MAX_DEPTH, sha256HexText } from "../json.js";
import type {
  GateDocumentValue,
  GateReceiptDocumentValue,
  V2HistoryEntryValue,
} from "./documents.js";

const noNul = (value: string): boolean => !value.includes("\0");

export const V2_GATE_DECISION_SIGNAL = defineSignal({
  name: "argos.v2.gate.decision",
  version: 1,
  schema: { type: "object", additionalProperties: true } as const,
});

export interface GateDecisionRecord {
  readonly runId: string;
  readonly gateId: string;
  readonly decision: string;
  readonly decidedAt: number;
  readonly comment?: string;
  readonly decidedBy?: string;
  readonly decidedVia?: string;
}

export interface GateDecisionRequestOptions {
  readonly comment?: string;
  readonly decidedBy?: string;
  readonly decidedVia?: string;
  readonly clientRequestId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function invalidGate(message: string): never {
  throw new ArgosV2Error("invalid_run_state", `stored gate document is invalid: ${message}`);
}

function requireString(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || !noNul(value)) {
    invalidGate(`${label} must be a bounded NUL-free string`);
  }
  return value;
}

function requireNullableString(value: unknown, label: string, max: number): string | null {
  if (value === null || value === undefined) return null;
  return requireString(value, label, max);
}

function requireInteger(value: unknown, label: string, minimum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < minimum
  ) {
    invalidGate(`${label} must be a finite integer >= ${String(minimum)}`);
  }
  return value;
}

/** Stable, bounded gate id derived only from the durable operation key. */
export function gateIdForOperation(operationKey: string): string {
  return `gate-${sha256HexText(operationKey).slice(0, 32)}`;
}

export function gateDocumentKey(runId: string, gateId: string): string {
  return `${runId}.${gateId}`;
}

/** Canonical digest of one gate decision request payload, including optional metadata. */
export function gateDecisionDigest(input: {
  readonly homeIdentity: string;
  readonly runId: string;
  readonly gateId: string;
  readonly decision: string;
  readonly comment?: string;
  readonly decidedBy?: string;
  readonly decidedVia?: string;
}): string {
  return canonicalJsonDigest(
    {
      home: input.homeIdentity,
      runId: input.runId,
      gateId: input.gateId,
      decision: input.decision,
      comment: input.comment ?? null,
      decidedBy: input.decidedBy ?? null,
      decidedVia: input.decidedVia ?? null,
    },
    { maxDepth: JSON_MAX_DEPTH },
  );
}

export function validateGateDocument(
  raw: unknown,
  expected: { readonly runId?: string; readonly gateId?: string } = {},
): GateDocumentValue {
  if (!isRecord(raw)) invalidGate("document must be an object");
  if (raw["version"] !== 1) invalidGate("gate version must be 1");
  const runId = requireString(raw["runId"], "runId", 128);
  if (expected.runId !== undefined && runId !== expected.runId) invalidGate("gate runId mismatch");
  const gateId = requireString(raw["gateId"], "gateId", GATE_ID_LIMIT);
  if (expected.gateId !== undefined && gateId !== expected.gateId) invalidGate("gate gateId mismatch");
  const operationKey = requireString(raw["operationKey"], "operationKey", 2_048);
  if (gateIdForOperation(operationKey) !== gateId) invalidGate("gateId does not match its operation key");
  const invocationId = requireString(raw["invocationId"], "invocationId", 128);
  const branchPath = raw["branchPath"];
  if (
    typeof branchPath !== "string" ||
    branchPath.length > 1_024 ||
    !/^(?:[0-9]+\.[0-9]+(?:\/[0-9]+\.[0-9]+)*)?$/u.test(branchPath)
  ) {
    invalidGate("branchPath is invalid");
  }
  const ordinal = requireInteger(raw["ordinal"], "ordinal", 0);
  if (operationKey !== `${runId}:${branchPath}:${String(ordinal)}`) {
    invalidGate("operationKey does not match its canonical gate identity");
  }
  const question = requireString(raw["question"], "question", GATE_QUESTION_LIMIT);
  const choicesRaw = raw["choices"];
  if (
    !Array.isArray(choicesRaw) ||
    choicesRaw.length < 1 ||
    choicesRaw.length > GATE_CHOICES_LIMIT
  ) {
    invalidGate("choices must contain between 1 and the allowed number of options");
  }
  const choices = choicesRaw.map((entry, index) => requireString(entry, `choices[${String(index)}]`, GATE_CHOICE_LIMIT));
  if (new Set(choices).size !== choices.length) invalidGate("choices must be unique");
  const status = raw["status"];
  if (status !== "pending" && status !== "decided") invalidGate("status is invalid");
  const decision = requireNullableString(raw["decision"], "decision", GATE_CHOICE_LIMIT);
  const comment = requireNullableString(raw["comment"], "comment", GATE_COMMENT_LIMIT);
  const clientRequestId = requireNullableString(raw["clientRequestId"], "clientRequestId", 128);
  const decidedAtRaw = raw["decidedAt"] ?? null;
  const decidedAt =
    decidedAtRaw === null ? null : requireInteger(decidedAtRaw, "decidedAt", 0);
  const decidedBy = requireNullableString(raw["decidedBy"], "decidedBy", 128);
  const decidedVia = requireNullableString(raw["decidedVia"], "decidedVia", 128);
  const createdAt = requireInteger(raw["createdAt"], "createdAt", 0);
  if (status === "pending") {
    if (decision !== null || decidedAt !== null || decidedBy !== null || decidedVia !== null || comment !== null || clientRequestId !== null) {
      invalidGate("pending gate must not carry decision fields");
    }
  } else {
    if (decision === null || !choices.includes(decision) || decidedAt === null) {
      invalidGate("decided gate must carry a valid decision and decidedAt");
    }
  }
  return {
    version: 1,
    runId,
    gateId,
    operationKey,
    invocationId,
    branchPath,
    ordinal,
    question,
    choices,
    status,
    decision,
    comment,
    clientRequestId,
    decidedAt,
    decidedBy,
    decidedVia,
    createdAt,
  };
}

export function validateGateReceiptDocument(
  raw: unknown,
  expected: { readonly requestId?: string; readonly homeIdentity?: string } = {},
): GateReceiptDocumentValue {
  if (!isRecord(raw)) invalidGate("receipt document must be an object");
  const fail = (message: string): never => {
    throw new ArgosV2Error("invalid_run_state", `stored gate receipt is invalid: ${message}`);
  };
  const reqString = (value: unknown, label: string, max: number): string => {
    if (typeof value !== "string" || value.length === 0 || value.length > max || !noNul(value)) {
      return fail(`${label} must be a bounded NUL-free string`);
    }
    return value;
  };
  const reqNullable = (value: unknown, label: string, max: number): string | null => {
    if (value === null || value === undefined) return null;
    return reqString(value, label, max);
  };
  const reqInt = (value: unknown, label: string): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      return fail(`${label} must be a non-negative integer`);
    }
    return value;
  };
  const requestId = reqString(raw["requestId"], "requestId", 128);
  if (expected.requestId !== undefined && requestId !== expected.requestId) {
    fail("gate receipt requestId mismatch");
  }
  const homeIdentity = reqString(raw["homeIdentity"], "homeIdentity", 128);
  if (expected.homeIdentity !== undefined && homeIdentity !== expected.homeIdentity) {
    fail("gate receipt homeIdentity mismatch");
  }
  const digest = reqString(raw["requestDigest"], "requestDigest", 64);
  if (!/^[0-9a-f]{64}$/u.test(digest)) fail("requestDigest is invalid");
  const runId = reqString(raw["runId"], "runId", 128);
  const gateId = reqString(raw["gateId"], "gateId", GATE_ID_LIMIT);
  const operationKey = reqString(raw["operationKey"], "operationKey", 2_048);
  if (gateIdForOperation(operationKey) !== gateId) {
    fail("gateId does not match its operation key");
  }
  const prefix = `${runId}:`;
  if (
    !operationKey.startsWith(prefix) ||
    !/^(?:[0-9]+\.[0-9]+(?:\/[0-9]+\.[0-9]+)*)?:[0-9]+$/u.test(operationKey.slice(prefix.length))
  ) {
    fail("operationKey does not match its canonical gate identity");
  }
  const decision = reqString(raw["decision"], "decision", GATE_CHOICE_LIMIT);
  const comment = reqNullable(raw["comment"], "comment", GATE_COMMENT_LIMIT);
  const decidedBy = reqNullable(raw["decidedBy"], "decidedBy", 128);
  const decidedVia = reqNullable(raw["decidedVia"], "decidedVia", 128);
  const decidedAt = reqInt(raw["decidedAt"], "decidedAt");
  const createdAt = reqInt(raw["createdAt"], "createdAt");
  const recomputed = gateDecisionDigest({
    homeIdentity,
    runId,
    gateId,
    decision,
    ...(comment === null ? {} : { comment }),
    ...(decidedBy === null ? {} : { decidedBy }),
    ...(decidedVia === null ? {} : { decidedVia }),
  });
  if (recomputed !== digest) {
    fail("requestDigest does not match the stored decision fields");
  }
  return {
    requestId,
    homeIdentity,
    requestDigest: digest,
    runId,
    gateId,
    operationKey,
    decision,
    comment,
    decidedBy,
    decidedVia,
    decidedAt,
    createdAt,
  };
}

/** Build the pending gate document written atomically with its child task and history entry. */
export function pendingGateDocument(
  command: Extract<CommandEnvelope, { readonly kind: "gate" }>,
  invocationId: string,
  createdAt: number,
): GateDocumentValue {
  const key = `${command.runId}:${command.branchPath}:${String(command.ordinal)}`;
  return {
    version: 1,
    runId: command.runId,
    gateId: gateIdForOperation(key),
    operationKey: key,
    invocationId,
    branchPath: command.branchPath,
    ordinal: command.ordinal,
    question: command.args.question,
    choices: [...command.args.choices],
    status: "pending",
    decision: null,
    comment: null,
    clientRequestId: null,
    decidedAt: null,
    decidedBy: null,
    decidedVia: null,
    createdAt,
  };
}

export function gateHistoryEntry(input: {
  readonly command: Extract<CommandEnvelope, { readonly kind: "gate" }>;
  readonly invocationId: string;
  readonly childTaskId: string;
  readonly gateId: string;
}): V2HistoryEntryValue {
  const key = `${input.command.runId}:${input.command.branchPath}:${String(input.command.ordinal)}`;
  return {
    key,
    invocationId: input.invocationId,
    branchPath: input.command.branchPath,
    ordinal: input.command.ordinal,
    kind: "gate",
    args: input.command.args as unknown as V2HistoryEntryValue["args"],
    schema: null,
    argDigest: input.command.argDigest,
    schemaDigest: null,
    executor: null,
    target: null,
    exclusiveCheckout: false,
    reservationReleased: false,
    branchCount: null,
    concurrency: null,
    gateId: input.gateId,
    wakeAt: null,
    status: "pending",
    attempt: 0,
    attempts: 0,
    childTaskId: input.childTaskId,
    launchIds: [],
    result: null,
    failure: null,
    attemptFailures: [],
  };
}

/** Cross-check a stored gate document against its committed history entry. */
export function validateGateHistoryConsistency(
  doc: GateDocumentValue,
  entry: V2HistoryEntryValue,
): void {
  if (entry.kind !== "gate") invalidGate("history entry is not a gate operation");
  if (entry.key !== doc.operationKey) invalidGate("gate document does not match its history key");
  if (entry.gateId !== doc.gateId) invalidGate("gate document does not match its history gateId");
  if (
    entry.invocationId !== doc.invocationId ||
    entry.branchPath !== doc.branchPath ||
    entry.ordinal !== doc.ordinal
  ) {
    invalidGate("gate document does not match its history invocation or branch identity");
  }
  if (!isRecord(entry.args)) invalidGate("gate history arguments are invalid");
  const args = entry.args;
  const choices = args["choices"];
  if (
    args["question"] !== doc.question ||
    !Array.isArray(choices) ||
    choices.length !== doc.choices.length ||
    choices.some((choice, index) => choice !== doc.choices[index])
  ) {
    invalidGate("gate document does not match its history question or choices");
  }
  if (doc.status === "pending") {
    if (entry.status !== "pending" || entry.result !== null || entry.failure !== null) {
      invalidGate("pending gate document does not match its history status");
    }
    return;
  }
  if (entry.status !== "settled" || entry.failure !== null) {
    invalidGate("decided gate document does not match its history status");
  }
  let resultValue;
  try {
    resultValue = parseGateResultValue(entry.result, args);
  } catch {
    invalidGate("decided gate document does not match its history decision result");
  }
  const resultDecision = typeof resultValue === "string" ? resultValue : resultValue.choice;
  if (resultDecision !== doc.decision) {
    invalidGate("decided gate document does not match its history decision");
  }
  if (typeof resultValue !== "string" && resultValue.comment !== doc.comment) {
    invalidGate("decided gate document comment does not match its committed result");
  }
}

/** Cross-check a stored gate receipt against the trusted gate document and history outcome. */
export function validateGateReceiptAgainstGate(
  receipt: GateReceiptDocumentValue,
  doc: GateDocumentValue,
  entry: V2HistoryEntryValue,
): void {
  validateGateHistoryConsistency(doc, entry);
  if (doc.status !== "decided" || doc.decision === null || doc.decidedAt === null) {
    throw new ArgosV2Error("invalid_run_state", "stored gate decision receipt references an undecided gate");
  }
  if (
    receipt.runId !== doc.runId ||
    receipt.gateId !== doc.gateId ||
    receipt.operationKey !== doc.operationKey ||
    receipt.decision !== doc.decision ||
    receipt.comment !== doc.comment ||
    receipt.decidedBy !== doc.decidedBy ||
    receipt.decidedVia !== doc.decidedVia ||
    receipt.decidedAt !== doc.decidedAt ||
    doc.clientRequestId !== receipt.requestId
  ) {
    throw new ArgosV2Error("invalid_run_state", "stored gate decision receipt does not match the gate document");
  }
  let resultValue;
  try {
    resultValue = parseGateResultValue(entry.result, entry.args);
  } catch {
    throw new ArgosV2Error("invalid_run_state", "stored gate decision receipt does not match the committed history outcome");
  }
  const resultDecision = typeof resultValue === "string" ? resultValue : resultValue.choice;
  if (resultDecision !== receipt.decision) {
    throw new ArgosV2Error("invalid_run_state", "stored gate decision receipt does not match the committed history outcome");
  }
  if (typeof resultValue !== "string" && resultValue.comment !== receipt.comment) {
    throw new ArgosV2Error("invalid_run_state", "stored gate decision receipt comment does not match the committed history outcome");
  }
  const recomputed = gateDecisionDigest({
    homeIdentity: receipt.homeIdentity,
    runId: doc.runId,
    gateId: doc.gateId,
    decision: doc.decision,
    ...(doc.comment === null ? {} : { comment: doc.comment }),
    ...(doc.decidedBy === null ? {} : { decidedBy: doc.decidedBy }),
    ...(doc.decidedVia === null ? {} : { decidedVia: doc.decidedVia }),
  });
  if (recomputed !== receipt.requestDigest) {
    throw new ArgosV2Error("invalid_run_state", "stored gate decision receipt digest does not match the trusted gate document");
  }
}

export function gateDecisionResponse(doc: GateDocumentValue): GateDecisionRecord {
  if (doc.status !== "decided" || doc.decision === null || doc.decidedAt === null) {
    throw new ArgosV2Error("invalid_run_state", "gate document is not decided");
  }
  return {
    runId: doc.runId,
    gateId: doc.gateId,
    decision: doc.decision,
    decidedAt: doc.decidedAt,
    ...(doc.comment === null ? {} : { comment: doc.comment }),
    ...(doc.decidedBy === null ? {} : { decidedBy: doc.decidedBy }),
    ...(doc.decidedVia === null ? {} : { decidedVia: doc.decidedVia }),
  };
}
