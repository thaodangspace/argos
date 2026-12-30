/**
 * Durable parallel-container, home-wide capacity, checkout queue and exclusivity helpers.
 *
 * The single authoritative history document per run remains the replay source of truth. This
 * module adds the bookkeeping parallel fan-out needs on top of it: the parallel container entry
 * (one frozen ordered fan-out decision, an operation reservation and no worker slot), the
 * home-wide active-worker counter and per-checkout ownership/lease records updated in the same
 * pi-durable transaction as every dispatch, launch, settlement and cleanup, and the durable
 * monotonic-ticket checkout queue. Ownership is fenced by checkout key, run, operation, attempt
 * and home generation; it is tracked separately from the live active-worker slot count so an
 * inspection hold does not consume execution capacity.
 */

import type { Tx } from "@earendil-works/pi-durable";

import {
  isAgentWriteMode,
  type CommandEnvelope,
} from "../contracts.js";
import { ArgosV2Error, type V2ErrorCode } from "../errors.js";
import type { V2PolicyLimits } from "../limits.js";
import type { WorkerWriteMode } from "../policy.js";
import type { WorkerHandle } from "../adapters/port.js";
import {
  CAPACITY_DOC_VERSION,
  CapacityDoc,
  type CapacityDocumentValue,
  type CapacityWriterBarrier,
  type V2CheckoutLease,
  type V2CheckoutQueueEntry,
  type V2HistoryDocumentValue,
  type V2HistoryEntryValue,
  type V2WorkerAttemptState,
} from "./documents.js";
import {
  checkoutKeyOfAttempt,
  checkoutRootIdForValidation,
  checkoutRootIdOfAttempt,
  checkoutScopesConflict,
  type CheckoutConflictScope,
} from "./checkout.js";
import { attemptHasPossibleWorker, attemptInspectionHeld, attemptStopVerified } from "./attempts.js";
import { deadlineElapsed } from "./deadlines.js";

const QUEUE_LIMIT = 512;
const LEASE_LIMIT = 512;
const OPERATION_KEY_LIMIT = 512;
const LABEL_KEY = /^[a-z0-9][a-z0-9._/-]{0,63}$/u;
const LABEL_VALUE = /^[^\0]{1,128}$/u;
const ROUTING_DIGEST = /^[0-9a-f]{64}$/u;
const WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/u;

function queueScope(entry: Pick<V2CheckoutQueueEntry, "checkoutKey" | "checkoutRootId">): CheckoutConflictScope {
  return {
    checkoutKey: entry.checkoutKey,
    ...(entry.checkoutRootId === undefined ? {} : { checkoutRootId: entry.checkoutRootId }),
  };
}

function leaseScope(lease: Pick<V2CheckoutLease, "checkoutKey" | "checkoutRootId">): CheckoutConflictScope {
  return {
    checkoutKey: lease.checkoutKey,
    ...(lease.checkoutRootId === undefined ? {} : { checkoutRootId: lease.checkoutRootId }),
  };
}

function attemptScope(attempt: Pick<V2WorkerAttemptState, "checkout" | "projectRoot">): CheckoutConflictScope {
  const checkoutRootId = checkoutRootIdOfAttempt(attempt);
  return {
    checkoutKey: checkoutKeyOfAttempt(attempt),
    ...(checkoutRootId === undefined ? {} : { checkoutRootId }),
  };
}

function activeLeasesConflictingWith(
  doc: CapacityDocumentValue,
  scope: CheckoutConflictScope,
): V2CheckoutLease[] {
  return Object.values(doc.checkoutLeases).filter((lease) =>
    checkoutScopesConflict(leaseScope(lease), scope),
  );
}

export function parallelBranchPath(parentPath: string, ordinal: number, index: number): string {
  const suffix = `${String(ordinal)}.${String(index)}`;
  return parentPath === "" ? suffix : `${parentPath}/${suffix}`;
}

/** Build the settled container entry for a validated parallel command (no child task, no worker). */
export function parallelContainerEntry(
  command: Extract<CommandEnvelope, { readonly kind: "parallel" }>,
  invocationId: string,
): V2HistoryEntryValue {
  return {
    key: `${command.runId}:${command.branchPath}:${String(command.ordinal)}`,
    invocationId,
    branchPath: command.branchPath,
    ordinal: command.ordinal,
    kind: "parallel",
    args: command.args as unknown as V2HistoryEntryValue["args"],
    schema: null,
    argDigest: command.argDigest,
    schemaDigest: null,
    executor: null,
    target: null,
    exclusiveCheckout: false,
    reservationReleased: true,
    branchCount: command.branchCount,
    concurrency: command.concurrency,
    gateId: null,
    wakeAt: null,
    status: "settled",
    attempt: 0,
    attempts: 0,
    childTaskId: null,
    launchIds: [],
    result: null,
    failure: null,
    attemptFailures: [],
  };
}

export function isParallelContainer(entry: V2HistoryEntryValue): boolean {
  return entry.kind === "parallel";
}

function normalizeWriterBarrier(value: unknown): CapacityWriterBarrier | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ArgosV2Error("invalid_run_state", "home writer barrier record is invalid");
  }
  const record = value as Record<string, unknown>;
  if (record["version"] !== 1) {
    throw new ArgosV2Error("invalid_run_state", "home writer barrier version is invalid");
  }
  const launchesRaw = record["launches"];
  if (!Array.isArray(launchesRaw) || launchesRaw.length > 512) {
    throw new ArgosV2Error("invalid_run_state", "home writer barrier launches are invalid");
  }
  const launches: string[] = [];
  for (const launch of launchesRaw) {
    if (typeof launch !== "string" || launch.length === 0 || launch.length > 2_048 || launch.includes("\0")) {
      throw new ArgosV2Error("invalid_run_state", "home writer barrier launch id is invalid");
    }
    launches.push(launch);
  }
  const reasonRaw = record["reason"];
  const reason =
    typeof reasonRaw === "string" && reasonRaw.length > 0 && reasonRaw.length <= 500 && !reasonRaw.includes("\0")
      ? reasonRaw
      : "unverified legacy checkout owners remain";
  if (launches.length === 0) return null;
  return { version: 1, launches: launches.sort(), reason };
}

function boundedString(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || value.includes("\0")) {
    throw new ArgosV2Error("invalid_run_state", `${label} is invalid`);
  }
  return value;
}

function boundedInteger(value: unknown, label: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < minimum) {
    throw new ArgosV2Error("invalid_run_state", `${label} is invalid`);
  }
  return value;
}

function normalizeLabels(value: unknown, label: string): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ArgosV2Error("invalid_run_state", `${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0 || keys.length > 8) {
    throw new ArgosV2Error("invalid_run_state", `${label} is invalid`);
  }
  const labels: Record<string, string> = {};
  for (const key of keys.sort()) {
    if (!LABEL_KEY.test(key)) throw new ArgosV2Error("invalid_run_state", `${label} key is invalid`);
    const entry = record[key];
    if (typeof entry !== "string" || !LABEL_VALUE.test(entry)) {
      throw new ArgosV2Error("invalid_run_state", `${label} value is invalid`);
    }
    labels[key] = entry;
  }
  return labels;
}

function normalizeHandle(value: unknown, label: string): WorkerHandle | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ArgosV2Error("invalid_run_state", `${label} must be an object or null`);
  }
  const record = value as Record<string, unknown>;
  const address = boundedString(record["address"], `${label}.address`, 128);
  const optString = (raw: unknown, name: string, max: number): string | null => {
    if (raw === undefined || raw === null) return null;
    return boundedString(raw, `${label}.${name}`, max);
  };
  return {
    address,
    name: optString(record["name"], "name", 64),
    target: optString(record["target"], "target", 200),
    projectRoot: optString(record["projectRoot"], "projectRoot", 1_024),
  };
}

function normalizeQueueEntry(value: unknown, index: number): V2CheckoutQueueEntry {
  const label = `checkout queue[${String(index)}]`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ArgosV2Error("invalid_run_state", `${label} must be an object`);
  }
  const raw = value as Record<string, unknown>;
  const mode = raw["mode"];
  if (!isAgentWriteMode(mode)) {
    throw new ArgosV2Error("invalid_run_state", `${label}.mode is invalid`);
  }
  const checkoutKey = boundedString(raw["checkoutKey"], `${label}.checkoutKey`, 1_024);
  if (!checkoutKey.startsWith("/")) {
    throw new ArgosV2Error("invalid_run_state", `${label}.checkoutKey is invalid`);
  }
  const checkoutRootId = checkoutRootIdForValidation(
    raw["checkoutRootId"],
    `${label}.checkoutRootId`,
  );
  const exclusive = raw["exclusive"];
  if (typeof exclusive !== "boolean") {
    throw new ArgosV2Error("invalid_run_state", `${label}.exclusive must be a boolean`);
  }
  const waiting = raw["waiting"];
  if (waiting !== "waiting") {
    throw new ArgosV2Error("invalid_run_state", `${label}.waiting is invalid`);
  }
  const waitingNotifiedRaw = raw["waitingNotified"];
  if (waitingNotifiedRaw !== undefined && typeof waitingNotifiedRaw !== "boolean") {
    throw new ArgosV2Error("invalid_run_state", `${label}.waitingNotified must be a boolean`);
  }
  return {
    ticket: boundedInteger(raw["ticket"], `${label}.ticket`, 1),
    checkoutKey,
    ...(checkoutRootId === undefined ? {} : { checkoutRootId }),
    mode,
    exclusive,
    runId: boundedString(raw["runId"], `${label}.runId`, 128),
    operationKey: boundedString(raw["operationKey"], `${label}.operationKey`, OPERATION_KEY_LIMIT),
    branchPath: typeof raw["branchPath"] === "string" && raw["branchPath"].length <= 128 && !raw["branchPath"].includes("\0")
      ? raw["branchPath"]
      : (() => {
          throw new ArgosV2Error("invalid_run_state", `${label}.branchPath is invalid`);
        })(),
    ordinal: boundedInteger(raw["ordinal"], `${label}.ordinal`, 0),
    attempt: boundedInteger(raw["attempt"], `${label}.attempt`, 1),
    maxActive: boundedInteger(raw["maxActive"], `${label}.maxActive`, 1),
    ...(typeof raw["chargeWorker"] === "boolean" ? { chargeWorker: raw["chargeWorker"] } : {}),
    ...(typeof raw["chargeAttempt"] === "boolean" ? { chargeAttempt: raw["chargeAttempt"] } : {}),
    waiting: "waiting",
    ...(waitingNotifiedRaw === true ? { waitingNotified: true } : {}),
    createdAt: boundedInteger(raw["createdAt"], `${label}.createdAt`, 0),
    deadlineAt: boundedInteger(raw["deadlineAt"], `${label}.deadlineAt`, 0),
  };
}

function normalizeLease(value: unknown, key: string): V2CheckoutLease {
  const label = `checkout lease ${key}`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ArgosV2Error("invalid_run_state", `${label} must be an object`);
  }
  const raw = value as Record<string, unknown>;
  const mode = raw["mode"];
  if (!isAgentWriteMode(mode)) {
    throw new ArgosV2Error("invalid_run_state", `${label}.mode is invalid`);
  }
  const checkoutKey = boundedString(raw["checkoutKey"], `${label}.checkoutKey`, 1_024);
  if (!checkoutKey.startsWith("/")) {
    throw new ArgosV2Error("invalid_run_state", `${label}.checkoutKey is invalid`);
  }
  const checkoutRootId = checkoutRootIdForValidation(
    raw["checkoutRootId"],
    `${label}.checkoutRootId`,
  );
  const launchId = boundedString(raw["launchId"], `${label}.launchId`, 2_048);
  if (launchId !== key) throw new ArgosV2Error("invalid_run_state", `${label} key mismatch`);
  const exclusive = raw["exclusive"];
  if (typeof exclusive !== "boolean") {
    throw new ArgosV2Error("invalid_run_state", `${label}.exclusive must be a boolean`);
  }
  const routeRaw = raw["route"] ?? null;
  let route: string | null = null;
  if (routeRaw !== null) {
    if (typeof routeRaw !== "string" || !ROUTING_DIGEST.test(routeRaw)) {
      throw new ArgosV2Error("invalid_run_state", `${label}.route is invalid`);
    }
    route = routeRaw;
  }
  const name = boundedString(raw["name"], `${label}.name`, 32);
  if (!WORKER_NAME.test(name)) throw new ArgosV2Error("invalid_run_state", `${label}.name is invalid`);
  return {
    checkoutKey,
    ...(checkoutRootId === undefined ? {} : { checkoutRootId }),
    runId: boundedString(raw["runId"], `${label}.runId`, 128),
    operationKey: boundedString(raw["operationKey"], `${label}.operationKey`, OPERATION_KEY_LIMIT),
    branchPath:
      typeof raw["branchPath"] === "string" && raw["branchPath"].length <= 128 && !raw["branchPath"].includes("\0")
        ? raw["branchPath"]
        : (() => {
            throw new ArgosV2Error("invalid_run_state", `${label}.branchPath is invalid`);
          })(),
    ordinal: boundedInteger(raw["ordinal"], `${label}.ordinal`, 0),
    attempt: boundedInteger(raw["attempt"], `${label}.attempt`, 1),
    launchId,
    generation: boundedInteger(raw["generation"], `${label}.generation`, 0),
    mode,
    exclusive,
    route,
    name,
    labels: normalizeLabels(raw["labels"], `${label}.labels`),
    terminal: normalizeHandle(raw["terminal"], `${label}.terminal`),
  };
}

export function capacityWriterBarrierActive(doc: unknown): boolean {
  if (doc === undefined || doc === null) return false;
  if (typeof doc !== "object" || Array.isArray(doc)) {
    throw new ArgosV2Error("invalid_run_state", "home capacity record is invalid");
  }
  return normalizeWriterBarrier((doc as Record<string, unknown>)["writerBarrier"]) !== null;
}

function capacityDraft(doc: unknown): CapacityDocumentValue {
  const record = doc as Partial<CapacityDocumentValue> | undefined;
  if (typeof record !== "object" || record === null) {
    throw new Error("capacity document draft is missing");
  }
  record.version = CAPACITY_DOC_VERSION;
  if (typeof record.activeWorkers !== "number" || !Number.isInteger(record.activeWorkers) || record.activeWorkers < 0) {
    record.activeWorkers = 0;
  }
  if (typeof record.checkoutWorkers !== "object" || record.checkoutWorkers === null || Array.isArray(record.checkoutWorkers)) {
    record.checkoutWorkers = {};
  }
  if (
    typeof record.exclusiveCheckouts !== "object" ||
    record.exclusiveCheckouts === null ||
    Array.isArray(record.exclusiveCheckouts)
  ) {
    record.exclusiveCheckouts = {};
  }
  if (
    typeof record.checkoutOwners !== "object" ||
    record.checkoutOwners === null ||
    Array.isArray(record.checkoutOwners) ||
    Object.getPrototypeOf(record.checkoutOwners) !== Object.prototype
  ) {
    record.checkoutOwners = {};
  }
  for (const key of Object.keys(record.checkoutOwners)) {
    const value = record.checkoutOwners[key];
    if (typeof value !== "string" || value.length === 0 || value.length > 1_024 || value.includes("\0")) {
      throw new ArgosV2Error("invalid_run_state", "home checkout owner key is invalid");
    }
  }
  const leasesRaw = record.checkoutLeases;
  if (typeof leasesRaw !== "object" || leasesRaw === null || Array.isArray(leasesRaw)) {
    record.checkoutLeases = {};
  } else {
    const normalized: Record<string, V2CheckoutLease> = {};
    const keys = Object.keys(leasesRaw).sort();
    if (keys.length > LEASE_LIMIT) {
      throw new ArgosV2Error("invalid_run_state", "home checkout lease map is too large");
    }
    for (const key of keys) {
      normalized[key] = normalizeLease((leasesRaw as Record<string, unknown>)[key], key);
    }
    record.checkoutLeases = normalized;
  }
  const queueRaw = record.queue;
  if (!Array.isArray(queueRaw)) {
    record.queue = [];
  } else {
    if (queueRaw.length > QUEUE_LIMIT) {
      throw new ArgosV2Error("invalid_run_state", "home checkout queue is too large");
    }
    const normalized = queueRaw.map((entry, index) => normalizeQueueEntry(entry, index));
    normalized.sort(
      (left, right) =>
        left.ticket - right.ticket ||
        left.runId.localeCompare(right.runId) ||
        left.operationKey.localeCompare(right.operationKey) ||
        left.attempt - right.attempt,
    );
    record.queue = normalized;
  }
  let maxTicket = 0;
  for (const entry of record.queue) if (entry.ticket > maxTicket) maxTicket = entry.ticket;
  if (
    typeof record.nextTicket !== "number" ||
    !Number.isInteger(record.nextTicket) ||
    record.nextTicket < 1 ||
    record.nextTicket <= maxTicket
  ) {
    record.nextTicket = maxTicket + 1;
  }
  let maxGeneration = 0;
  for (const key of Object.keys(record.checkoutLeases)) {
    const generation = record.checkoutLeases[key]?.generation ?? 0;
    if (generation > maxGeneration) maxGeneration = generation;
  }
  if (
    typeof record.nextGeneration !== "number" ||
    !Number.isInteger(record.nextGeneration) ||
    record.nextGeneration < 0 ||
    record.nextGeneration < maxGeneration
  ) {
    record.nextGeneration = maxGeneration;
  }
  record.writerBarrier = normalizeWriterBarrier(record.writerBarrier);
  return record as CapacityDocumentValue;
}

/** Read the home-wide active worker counter draft inside the current commit. */
export async function homeCapacityActiveWorkers(tx: Tx): Promise<number> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  return doc.activeWorkers;
}

/** Atomically change the home-wide active worker counter; returns the new value. */
export async function changeHomeCapacity(tx: Tx, delta: number): Promise<number> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const next = Math.max(0, doc.activeWorkers + delta);
  doc.activeWorkers = next;
  return next;
}

/** Rebuild the complete home-wide capacity document from authoritative run histories. */
export async function setHomeCapacityState(
  tx: Tx,
  state: {
    readonly activeWorkers: number;
    readonly checkoutWorkers: Readonly<Record<string, number>>;
    readonly exclusiveCheckouts: Readonly<Record<string, string>>;
    readonly checkoutOwners: Readonly<Record<string, string>>;
    readonly checkoutLeases?: Readonly<Record<string, V2CheckoutLease>>;
    readonly writerBarrier: CapacityWriterBarrier | null;
  },
): Promise<void> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  doc.activeWorkers = Math.max(0, Math.floor(state.activeWorkers));
  doc.checkoutWorkers = {};
  for (const key of Object.keys(state.checkoutWorkers).sort()) {
    const value = state.checkoutWorkers[key];
    if (value !== undefined && value > 0) doc.checkoutWorkers[key] = Math.floor(value);
  }
  doc.exclusiveCheckouts = {};
  for (const key of Object.keys(state.exclusiveCheckouts).sort()) {
    const value = state.exclusiveCheckouts[key];
    if (value !== undefined) doc.exclusiveCheckouts[key] = value;
  }
  doc.checkoutOwners = {};
  for (const key of Object.keys(state.checkoutOwners).sort()) {
    const value = state.checkoutOwners[key];
    if (value !== undefined) doc.checkoutOwners[key] = value;
  }
  if (state.checkoutLeases !== undefined) {
    doc.checkoutLeases = {};
    for (const key of Object.keys(state.checkoutLeases).sort()) {
      const lease = state.checkoutLeases[key];
      if (lease !== undefined) doc.checkoutLeases[key] = lease;
    }
  }
  let maxGeneration = doc.nextGeneration;
  for (const key of Object.keys(doc.checkoutLeases)) {
    const generation = doc.checkoutLeases[key]?.generation ?? 0;
    if (generation > maxGeneration) maxGeneration = generation;
  }
  doc.nextGeneration = maxGeneration;
  doc.writerBarrier = normalizeWriterBarrier(state.writerBarrier);
}

/** Legacy helper retained for callers that only rebuild the active worker counter. */
export async function setHomeCapacityActiveWorkers(tx: Tx, activeWorkers: number): Promise<number> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const next = Math.max(0, Math.floor(activeWorkers));
  doc.activeWorkers = next;
  return next;
}

function removeBarrierLaunch(doc: CapacityDocumentValue, launchId: string): void {
  const barrier = doc.writerBarrier;
  if (barrier === null) return;
  const remaining = barrier.launches.filter((entry) => entry !== launchId);
  doc.writerBarrier =
    remaining.length === 0
      ? null
      : { version: 1, launches: remaining, reason: barrier.reason };
}

export interface EnqueueCheckoutRequestInput {
  readonly runId: string;
  readonly operationKey: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly attempt: number;
  readonly checkoutKey: string;
  readonly checkoutRootId?: string;
  readonly mode: WorkerWriteMode;
  readonly exclusive: boolean;
  readonly maxActive: number;
  readonly chargeWorker?: boolean;
  readonly chargeAttempt?: boolean;
  readonly createdAt: number;
  readonly deadlineAt: number;
}

/**
 * Persist one durable checkout-queue request before it consumes any worker slot or attempt.
 * Logical requests are deduplicated on replay by run/operation/branch/attempt identity.
 */
export async function enqueueCheckoutRequest(
  tx: Tx,
  input: EnqueueCheckoutRequestInput,
): Promise<{ readonly ticket: number; readonly created: boolean }> {
  if (!isAgentWriteMode(input.mode)) {
    throw new ArgosV2Error("invalid_request", "checkout queue mode must be a normalized write mode");
  }
  if (typeof input.checkoutKey !== "string" || !input.checkoutKey.startsWith("/") || input.checkoutKey.length > 1_024 || input.checkoutKey.includes("\0")) {
    throw new ArgosV2Error("invalid_request", "checkout queue key must be a bounded canonical path");
  }
  if (
    input.checkoutRootId !== undefined &&
    !/^\d{1,32}:\d{1,32}$/u.test(input.checkoutRootId)
  ) {
    throw new ArgosV2Error("invalid_request", "checkout queue root identity is invalid");
  }
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const existing = doc.queue.find(
    (entry) =>
      entry.runId === input.runId &&
      entry.operationKey === input.operationKey &&
      entry.branchPath === input.branchPath &&
      entry.ordinal === input.ordinal &&
      entry.attempt === input.attempt,
  );
  if (existing !== undefined) {
    if (
      existing.checkoutKey !== input.checkoutKey ||
      (existing.checkoutRootId !== undefined &&
        input.checkoutRootId !== undefined &&
        existing.checkoutRootId !== input.checkoutRootId) ||
      (existing.checkoutRootId !== undefined && input.checkoutRootId === undefined) ||
      existing.mode !== input.mode ||
      (input.mode !== "read-only" && existing.exclusive !== input.exclusive) ||
      (input.chargeWorker !== undefined && existing.chargeWorker !== input.chargeWorker) ||
      (input.chargeAttempt !== undefined && existing.chargeAttempt !== input.chargeAttempt)
    ) {
      throw new ArgosV2Error(
        "invalid_run_state",
        "checkout queue replay request diverged from its durable waiting entry",
      );
    }
    if (existing.checkoutRootId === undefined && input.checkoutRootId !== undefined) {
      existing.checkoutRootId = input.checkoutRootId;
    }
    if (input.maxActive < existing.maxActive) {
      existing.maxActive = Math.max(1, Math.floor(input.maxActive));
      existing.deadlineAt = input.deadlineAt;
    }
    if (existing.exclusive !== input.exclusive) {
      // Keep an already-durable exclusive reservation conservatively; declared readers cannot
      // silently downgrade old exclusive records, and a new exclusion may upgrade a replay.
      existing.exclusive = existing.exclusive || input.exclusive;
    }
    return { ticket: existing.ticket, created: false };
  }
  const launchId = `${input.operationKey}#${String(input.attempt)}`;
  if (
    Object.prototype.hasOwnProperty.call(doc.checkoutLeases, launchId) ||
    Object.prototype.hasOwnProperty.call(doc.checkoutOwners, launchId)
  ) {
    return { ticket: 0, created: false };
  }
  if (doc.queue.length >= QUEUE_LIMIT) {
    throw new ArgosV2Error("invalid_run_state", "home checkout queue limit reached");
  }
  const ticket = doc.nextTicket;
  doc.nextTicket = ticket + 1;
  doc.queue.push({
    ticket,
    checkoutKey: input.checkoutKey,
    ...(input.checkoutRootId === undefined ? {} : { checkoutRootId: input.checkoutRootId }),
    mode: input.mode,
    exclusive: input.exclusive,
    runId: input.runId,
    operationKey: input.operationKey,
    branchPath: input.branchPath,
    ordinal: input.ordinal,
    attempt: input.attempt,
    maxActive: Math.max(1, Math.floor(input.maxActive)),
    ...(input.chargeWorker === undefined ? {} : { chargeWorker: input.chargeWorker }),
    ...(input.chargeAttempt === undefined ? {} : { chargeAttempt: input.chargeAttempt }),
    waiting: "waiting",
    createdAt: input.createdAt,
    deadlineAt: input.deadlineAt,
  });
  doc.queue.sort(
    (left, right) =>
      left.ticket - right.ticket ||
      left.runId.localeCompare(right.runId) ||
      left.operationKey.localeCompare(right.operationKey) ||
      left.attempt - right.attempt,
  );
  return { ticket, created: true };
}

/** Remove one logical waiting request from the durable checkout queue. */
export async function removeCheckoutQueueRequest(
  tx: Tx,
  runId: string,
  operationKey: string,
  attempt?: number,
): Promise<number> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const before = doc.queue.length;
  doc.queue = doc.queue.filter(
    (entry) =>
      !(
        entry.runId === runId &&
        entry.operationKey === operationKey &&
        (attempt === undefined || entry.attempt === attempt)
      ),
  );
  return before - doc.queue.length;
}

/** Remove every waiting request for a cancelled or terminally failed run atomically. */
export async function removeCheckoutQueueForRun(tx: Tx, runId: string): Promise<number> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const before = doc.queue.length;
  doc.queue = doc.queue.filter((entry) => entry.runId !== runId);
  return before - doc.queue.length;
}

/** Delete/compact stale queue entries on boot, preserving persisted ticket order. */
export interface ReconcileQueueHistory {
  readonly history: V2HistoryDocumentValue;
  readonly checkoutKey: string;
  readonly checkoutRootId?: string;
}

export async function reconcileHomeCheckoutQueue(
  tx: Tx,
  histories: ReadonlyMap<string, ReconcileQueueHistory>,
  now: number,
): Promise<void> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const kept: V2CheckoutQueueEntry[] = [];
  const seen = new Set<string>();
  for (const entry of doc.queue) {
    const info = histories.get(entry.runId);
    if (info === undefined) {
      throw new ArgosV2Error(
        "invalid_run_state",
        "home capacity rebuild found a checkout queue request without its run history",
      );
    }
    const history = info.history;
    if (
      history.status === "cancelled" ||
      history.status === "completed" ||
      history.status === "failed" ||
      history.fence.cancelled ||
      deadlineElapsed(history, now)
    ) {
      continue;
    }
    const operation = history.entries.find(
      (candidate) =>
        candidate.key === entry.operationKey &&
        candidate.branchPath === entry.branchPath &&
        candidate.ordinal === entry.ordinal,
    );
    if (
      operation === undefined ||
      (operation.kind !== "agent" && operation.kind !== "exec") ||
      operation.attempt !== entry.attempt ||
      operation.workerReserved !== false
    ) {
      continue;
    }
    const operationMode = operation.workerWriteMode === undefined ? "read-only" : operation.workerWriteMode;
    const expectedCheckoutKey = operation.checkout?.key ?? info.checkoutKey;
    const expectedCheckoutRootId = operation.checkout?.rootId ?? info.checkoutRootId;
    if (
      operationMode !== entry.mode ||
      (operation.workerWriteMode !== undefined &&
        ((operation.exclusiveCheckout === true) !== entry.exclusive)) ||
      expectedCheckoutKey !== entry.checkoutKey ||
      (entry.checkoutRootId !== undefined &&
        expectedCheckoutRootId !== undefined &&
        entry.checkoutRootId !== expectedCheckoutRootId) ||
      (entry.checkoutRootId !== undefined && expectedCheckoutRootId === undefined)
    ) {
      throw new ArgosV2Error(
        "invalid_run_state",
        "home capacity rebuild found a contradictory checkout queue request",
      );
    }
    if (entry.checkoutRootId === undefined && expectedCheckoutRootId !== undefined) {
      entry.checkoutRootId = expectedCheckoutRootId;
    }
    const launchId = `${entry.operationKey}#${String(entry.attempt)}`;
    if (
      Object.prototype.hasOwnProperty.call(doc.checkoutLeases, launchId) ||
      Object.prototype.hasOwnProperty.call(doc.checkoutOwners, launchId) ||
      history.workerAttempts.some((attempt) => attempt.launchId === launchId)
    ) {
      continue;
    }
    const logical = `${entry.runId}\u0000${entry.operationKey}\u0000${String(entry.attempt)}`;
    if (seen.has(logical)) continue;
    seen.add(logical);
    kept.push(entry);
  }
  kept.sort(
    (left, right) =>
      left.ticket - right.ticket ||
      left.runId.localeCompare(right.runId) ||
      left.operationKey.localeCompare(right.operationKey) ||
      left.attempt - right.attempt,
  );
  for (let index = 1; index < kept.length; index += 1) {
    const previous = kept[index - 1] as V2CheckoutQueueEntry;
    const current = kept[index] as V2CheckoutQueueEntry;
    if (current.ticket <= previous.ticket) {
      throw new ArgosV2Error(
        "invalid_run_state",
        "home capacity rebuild found duplicate checkout queue tickets",
      );
    }
  }
  doc.queue = kept;
  const maxTicket = kept.reduce((max, entry) => Math.max(max, entry.ticket), 0);
  if (doc.nextTicket <= maxTicket) doc.nextTicket = maxTicket + 1;
  let maxGeneration = doc.nextGeneration;
  for (const launchId of Object.keys(doc.checkoutLeases)) {
    const generation = doc.checkoutLeases[launchId]?.generation ?? 0;
    if (generation > maxGeneration) maxGeneration = generation;
  }
  doc.nextGeneration = maxGeneration;
}

/**
 * Whether a lease belongs to the exact checkout/run/operation/attempt/generation fence. Modern
 * attempts require an exact root identity match. Legacy attempts without a historical snapshot
 * may clear a conservative recovered lease that carries an assigned root id only by its old path
 * key and exact generation; an absent generation binds legacy generation 0 so stale callbacks
 * cannot release a newer generation.
 */
export function checkoutLeaseMatchesAttempt(
  lease: V2CheckoutLease,
  attempt: V2WorkerAttemptState,
): boolean {
  const key = checkoutKeyOfAttempt(attempt);
  if (attempt.checkout !== undefined) {
    if (lease.checkoutRootId !== attempt.checkout.rootId) return false;
  }
  const generationMatches =
    attempt.generation === undefined
      ? lease.generation === 0
      : lease.generation === attempt.generation;
  if (!generationMatches) return false;
  return (
    lease.checkoutKey === key &&
    lease.operationKey === attempt.operationKey &&
    lease.branchPath === attempt.branchPath &&
    lease.ordinal === attempt.ordinal &&
    lease.launchId === attempt.launchId &&
    lease.attempt === attempt.attempt
  );
}

function checkoutLabelsMatch(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index += 1) {
    const key = leftKeys[index] as string;
    if (rightKeys[index] !== key || left[key] !== right[key]) return false;
  }
  return true;
}

/**
 * Compare the frozen route bindings across the attempt record, the capacity lease and (when
 * supplied) the currently verified adapter route before a launch crossing. A non-null route is
 * a frozen assertion: both stored non-null values must be equal, and any stored non-null value
 * must equal the expected current route. `null` is the legitimate pre-binding state (the record
 * was admitted before its route digest was persisted); it asserts nothing, so it is allowed
 * while non-null assertions still match. The crossing binds the attempt and lease routes before
 * launch; mismatched non-null values fail closed.
 */
function checkoutRouteMatches(
  leaseRoute: string | null,
  attemptRoute: string | null,
  expectedRoute: string | null | undefined,
): boolean {
  if (leaseRoute !== null && attemptRoute !== null && leaseRoute !== attemptRoute) return false;
  if (expectedRoute !== undefined && expectedRoute !== null) {
    if (leaseRoute !== null && leaseRoute !== expectedRoute) return false;
    if (attemptRoute !== null && attemptRoute !== expectedRoute) return false;
  }
  return true;
}

/**
 * Whether a held attempt still owns the exact admitted lease/owner/generation recorded in the
 * capacity document. Writers require an exclusive holder with no other active worker; every
 * field of the lease identity (checkout, run, operation, branch, attempt, generation, mode,
 * exclusive flag, route, name and labels) must match the frozen attempt. Pre-binding null route
 * values are allowed only while every non-null frozen/current route assertion agrees.
 */
function heldCheckoutOwnerMatches(
  doc: CapacityDocumentValue,
  attempt: V2WorkerAttemptState,
  exclusive: boolean,
  expectedRunId?: string,
  expectedRoutingDigest?: string | null,
): boolean {
  if (
    attempt.checkoutHeld !== true ||
    attempt.generation === undefined ||
    !Number.isSafeInteger(attempt.generation) ||
    attempt.generation < 1 ||
    attempt.exclusiveCheckout !== exclusive ||
    attempt.checkout === undefined ||
    !isAgentWriteMode(attempt.workerWriteMode)
  ) {
    return false;
  }
  const key = checkoutKeyOfAttempt(attempt);
  const lease = doc.checkoutLeases[attempt.launchId];
  if (lease === undefined || !checkoutLeaseMatchesAttempt(lease, attempt)) return false;
  if (
    lease.generation !== attempt.generation ||
    lease.mode !== attempt.workerWriteMode ||
    lease.exclusive !== exclusive ||
    (expectedRunId !== undefined && lease.runId !== expectedRunId) ||
    !checkoutRouteMatches(lease.route, attempt.routingDigest, expectedRoutingDigest) ||
    lease.name !== attempt.name ||
    !checkoutLabelsMatch(lease.labels, attempt.labels) ||
    doc.checkoutOwners[attempt.launchId] !== key
  ) {
    return false;
  }
  const scope = leaseScope(lease);
  const conflicting = activeLeasesConflictingWith(doc, scope);
  const workers = doc.checkoutWorkers[key] ?? 0;
  if (exclusive) {
    return (
      doc.exclusiveCheckouts[key] === attempt.launchId &&
      workers === 1 &&
      conflicting.every((candidate) => candidate.launchId === attempt.launchId)
    );
  }
  return (
    doc.exclusiveCheckouts[key] === undefined &&
    workers >= 1 &&
    conflicting.every((candidate) => candidate.launchId === attempt.launchId || candidate.exclusive !== true)
  );
}

/** Whether the held attempt still owns its exact admitted lease, generation and owner entry. */
export async function attemptCheckoutOwnerMatches(
  tx: Tx,
  attempt: V2WorkerAttemptState,
  exclusive: boolean,
  expectedRunId?: string,
  expectedRoutingDigest?: string | null,
): Promise<boolean> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  return heldCheckoutOwnerMatches(
    doc,
    attempt,
    exclusive,
    expectedRunId,
    expectedRoutingDigest,
  );
}

export interface AdmitCheckoutRequestInput {
  readonly runId: string;
  readonly operationKey: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly attempt: number;
  readonly launchId: string;
  readonly checkoutKey: string;
  readonly checkoutRootId?: string;
  readonly mode: WorkerWriteMode;
  readonly exclusive: boolean;
  readonly maxActive: number;
  readonly limits: V2PolicyLimits;
  readonly now: number;
  readonly deadlineAt: number;
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly route: string | null;
  readonly history: V2HistoryDocumentValue;
  readonly entry: V2HistoryEntryValue;
  readonly chargeWorker?: boolean;
  readonly chargeAttempt?: boolean;
  /** Internal resume path may re-create a missing waiting request before admission. */
  readonly allowEnqueue?: boolean;
}

export type AdmitCheckoutResult =
  | { readonly kind: "admitted"; readonly generation: number; readonly already: boolean }
  | { readonly kind: "waiting"; readonly reason: "queue" | "capacity" }
  | { readonly kind: "fatal"; readonly failure: { readonly code: V2ErrorCode; readonly message: string } };

/**
 * Atomically consume one leading reader batch member or the oldest writer ticket, check run/home
 * slots and limits, reserve checkout ownership + generation, and update the run projections.
 * The caller records the attempt intent inside the same transaction after applying this result.
 */
export async function admitCheckoutRequest(
  tx: Tx,
  input: AdmitCheckoutRequestInput,
): Promise<AdmitCheckoutResult> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const entry = input.entry;
  const legacyModeOmitted = entry.kind === "agent" && entry.workerWriteMode === undefined;
  if (
    (entry.kind !== "agent" && entry.kind !== "exec") ||
    entry.key !== input.operationKey ||
    entry.branchPath !== input.branchPath ||
    entry.ordinal !== input.ordinal ||
    entry.attempt !== input.attempt ||
    entry.launchIds[entry.launchIds.length - 1] !== input.launchId ||
    (entry.workerWriteMode !== undefined && entry.workerWriteMode !== input.mode) ||
    (!legacyModeOmitted && (entry.exclusiveCheckout === true) !== input.exclusive) ||
    (entry.checkout !== undefined &&
      (entry.checkout.key !== input.checkoutKey ||
        input.checkoutRootId === undefined ||
        entry.checkout.rootId !== input.checkoutRootId))
  ) {
    return {
      kind: "fatal",
      failure: { code: "invalid_run_state", message: "checkout admission does not match its frozen operation" },
    };
  }
  const existingLease = doc.checkoutLeases[input.launchId];
  if (existingLease !== undefined) {
    const existingAttempt = input.history.workerAttempts.find(
      (candidate) => candidate.launchId === input.launchId,
    );
    // A conservative legacy owner may carry an exclusive reader lease while its older frozen
    // entry omits exclusivity. Keep that reservation exclusive instead of failing its resume
    // before verified cleanup can drain it.
    const legacyExclusiveReader =
      existingAttempt !== undefined &&
      existingAttempt.checkout === undefined &&
      existingAttempt.exclusiveCheckout === true &&
      existingLease.exclusive === true &&
      input.exclusive === false &&
      existingLease.mode === input.mode;
    if (
      existingLease.runId !== input.runId ||
      existingLease.operationKey !== input.operationKey ||
      existingLease.attempt !== input.attempt ||
      existingLease.checkoutKey !== input.checkoutKey ||
      (existingLease.checkoutRootId !== undefined &&
        input.checkoutRootId !== undefined &&
        existingLease.checkoutRootId !== input.checkoutRootId) ||
      (existingLease.checkoutRootId !== undefined && input.checkoutRootId === undefined) ||
      existingLease.mode !== input.mode ||
      (existingLease.exclusive !== input.exclusive && !legacyExclusiveReader)
    ) {
      return {
        kind: "fatal",
        failure: { code: "invalid_run_state", message: "checkout lease does not match its admitted operation" },
      };
    }
    if (
      existingLease.checkoutRootId === undefined &&
      input.checkoutRootId !== undefined &&
      existingAttempt?.checkout !== undefined
    ) {
      existingLease.checkoutRootId = input.checkoutRootId;
    }
    doc.queue = doc.queue.filter(
      (candidate) =>
        !(
          candidate.runId === input.runId &&
          candidate.operationKey === input.operationKey &&
          candidate.attempt === input.attempt
        ),
    );
    return { kind: "admitted", generation: existingLease.generation, already: true };
  }
  let queueEntry = doc.queue.find(
    (candidate) =>
      candidate.runId === input.runId &&
      candidate.operationKey === input.operationKey &&
      candidate.branchPath === input.branchPath &&
      candidate.ordinal === input.ordinal &&
      candidate.attempt === input.attempt,
  );
  if (queueEntry === undefined && input.allowEnqueue === true) {
    const ticket = doc.nextTicket;
    doc.nextTicket = ticket + 1;
    queueEntry = {
      ticket,
      checkoutKey: input.checkoutKey,
      ...(input.checkoutRootId === undefined ? {} : { checkoutRootId: input.checkoutRootId }),
      mode: input.mode,
      exclusive: input.exclusive,
      runId: input.runId,
      operationKey: input.operationKey,
      branchPath: input.branchPath,
      ordinal: input.ordinal,
      attempt: input.attempt,
      maxActive: Math.max(1, Math.floor(input.maxActive)),
      ...(input.chargeWorker === undefined ? {} : { chargeWorker: input.chargeWorker }),
      ...(input.chargeAttempt === undefined ? {} : { chargeAttempt: input.chargeAttempt }),
      waiting: "waiting",
      createdAt: input.now,
      deadlineAt: input.deadlineAt,
    };
    doc.queue.push(queueEntry);
    doc.queue.sort(
      (left, right) =>
        left.ticket - right.ticket ||
        left.runId.localeCompare(right.runId) ||
        left.operationKey.localeCompare(right.operationKey) ||
        left.attempt - right.attempt,
    );
  }
  if (queueEntry === undefined) {
    return {
      kind: "fatal",
      failure: { code: "invalid_run_state", message: "checkout queue request is missing for its pending operation" },
    };
  }
  if (
    queueEntry.checkoutKey !== input.checkoutKey ||
    (queueEntry.checkoutRootId !== undefined &&
      input.checkoutRootId !== undefined &&
      queueEntry.checkoutRootId !== input.checkoutRootId) ||
    (queueEntry.checkoutRootId !== undefined && input.checkoutRootId === undefined) ||
    queueEntry.mode !== input.mode ||
    (queueEntry.exclusive !== input.exclusive && input.mode !== "read-only")
  ) {
    return {
      kind: "fatal",
      failure: { code: "invalid_run_state", message: "checkout queue request diverged from its frozen operation" },
    };
  }
  const queueAttempt = input.history.workerAttempts.find(
    (candidate) => candidate.launchId === input.launchId,
  );
  if (
    queueEntry.checkoutRootId === undefined &&
    input.checkoutRootId !== undefined &&
    (queueAttempt === undefined || queueAttempt.checkout !== undefined)
  ) {
    queueEntry.checkoutRootId = input.checkoutRootId;
  }
  if (queueEntry.exclusive !== input.exclusive) {
    // Preserve old exclusive reader reservations conservatively; a declared reader cannot
    // downgrade a durable exclusive queue record.
    queueEntry.exclusive = queueEntry.exclusive || input.exclusive;
  }
  const key = queueEntry.checkoutKey;
  const scope = queueScope(queueEntry);
  const ticket = (queueEntry as V2CheckoutQueueEntry).ticket;
  const earlierAny = doc.queue.some(
    (candidate) =>
      candidate.ticket < ticket && checkoutScopesConflict(queueScope(candidate), scope),
  );
  const earlierExclusive = doc.queue.some(
    (candidate) =>
      candidate.ticket < ticket &&
      candidate.exclusive &&
      checkoutScopesConflict(queueScope(candidate), scope),
  );
  const conflictingLeases = activeLeasesConflictingWith(doc, scope);
  const holder = conflictingLeases.find((lease) => lease.exclusive);
  const conflictingWorkers = conflictingLeases.length;
  if (queueEntry.exclusive) {
    if (earlierAny || conflictingWorkers > 0 || holder !== undefined) {
      return { kind: "waiting", reason: "queue" };
    }
  } else if (earlierExclusive || holder !== undefined) {
    return { kind: "waiting", reason: "queue" };
  }
  const needsSlot = entry.workerReserved === false;
  if (needsSlot) {
    const maxActive = Math.max(
      1,
      Math.min(queueEntry.maxActive, input.maxActive, input.limits.maxConcurrentWorkersPerRun),
    );
    if (input.history.reservations.activeWorkers + 1 > maxActive) {
      return { kind: "waiting", reason: "capacity" };
    }
    const attemptCap =
      input.limits.maxAttemptsPerCall * Math.max(1, input.limits.maxOperations);
    if (input.history.reservations.attempts + 1 > attemptCap) {
      return {
        kind: "fatal",
        failure: { code: "attempt_limit", message: "run attempt budget is exhausted" },
      };
    }
    if (doc.activeWorkers + 1 > input.limits.maxWorkersPerHome) {
      return { kind: "waiting", reason: "capacity" };
    }
    const chargeWorker = queueEntry.chargeWorker !== false;
    const chargeAttempt = queueEntry.chargeAttempt !== false;
    if (chargeWorker) input.history.reservations.workers += 1;
    if (chargeAttempt) input.history.reservations.attempts += 1;
    input.history.reservations.activeWorkers += 1;
    doc.activeWorkers += 1;
  }
  delete entry.workerReserved;
  entry.reservationReleased = false;
  const generation = doc.nextGeneration + 1;
  doc.nextGeneration = generation;
  const pathWorkers = doc.checkoutWorkers[key] ?? 0;
  doc.checkoutWorkers[key] = pathWorkers + 1;
  if (queueEntry.exclusive) doc.exclusiveCheckouts[key] = input.launchId;
  doc.checkoutOwners[input.launchId] = key;
  const labels: Record<string, string> = {};
  for (const labelKey of Object.keys(input.labels).sort()) {
    const value = input.labels[labelKey];
    if (value !== undefined) labels[labelKey] = value;
  }
  const admittedRootId = queueEntry.checkoutRootId;
  doc.checkoutLeases[input.launchId] = {
    checkoutKey: key,
    ...(admittedRootId === undefined ? {} : { checkoutRootId: admittedRootId }),
    runId: input.runId,
    operationKey: input.operationKey,
    branchPath: input.branchPath,
    ordinal: input.ordinal,
    attempt: input.attempt,
    launchId: input.launchId,
    generation,
    mode: queueEntry.mode,
    exclusive: queueEntry.exclusive,
    route: input.route,
    name: input.name,
    labels,
    terminal: null,
  };
  doc.queue = doc.queue.filter(
    (candidate) =>
      !(
        candidate.runId === input.runId &&
        candidate.operationKey === input.operationKey &&
        candidate.branchPath === input.branchPath &&
        candidate.ordinal === input.ordinal &&
        candidate.attempt === input.attempt
      ),
  );
  input.history.updatedAt = input.now;
  return { kind: "admitted", generation, already: false };
}

/** Persist the adopted terminal identity on the matching lease once known. */
export async function updateCheckoutLeaseTerminal(
  tx: Tx,
  attempt: V2WorkerAttemptState,
  handle: WorkerHandle | null,
): Promise<void> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const lease = doc.checkoutLeases[attempt.launchId];
  if (lease === undefined || !checkoutLeaseMatchesAttempt(lease, attempt)) return;
  if (attempt.generation === undefined || lease.generation !== attempt.generation) return;
  lease.terminal =
    handle === null
      ? null
      : {
          address: handle.address,
          name: handle.name,
          target: handle.target,
          projectRoot: handle.projectRoot,
        };
  if (lease.route === null && attempt.routingDigest !== null) lease.route = attempt.routingDigest;
}

/** Whether a worker attempt may launch on the canonical checkout right now. */
export async function acquireAttemptCheckout(
  tx: Tx,
  attempt: V2WorkerAttemptState,
  exclusive: boolean,
  now: number,
  expectedRunId?: string,
  expectedRoutingDigest?: string | null,
): Promise<boolean> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  if (attempt.checkoutHeld) {
    if (
      !heldCheckoutOwnerMatches(
        doc,
        attempt,
        exclusive,
        expectedRunId,
        expectedRoutingDigest,
      )
    ) {
      return false;
    }
    const lease = doc.checkoutLeases[attempt.launchId];
    if (lease !== undefined && lease.route === null && attempt.routingDigest !== null) {
      lease.route = attempt.routingDigest;
    }
    return true;
  }
  // Shared-checkout writers must already hold their admitted durable lease; never acquire
  // writer ownership opportunistically at the launch crossing.
  if (attempt.workerWriteMode !== "read-only") return false;
  const scope = attemptScope(attempt);
  const key = scope.checkoutKey;
  const workers = doc.checkoutWorkers[key] ?? 0;
  const conflictingLeases = activeLeasesConflictingWith(doc, scope);
  const holder = conflictingLeases.find((lease) => lease.exclusive);
  const existingOwner = doc.checkoutOwners[attempt.launchId];
  if (existingOwner !== undefined) return false;
  if (exclusive) {
    if (workers > 0 || conflictingLeases.length > 0 || holder !== undefined) return false;
    doc.exclusiveCheckouts[key] = attempt.launchId;
  } else if (holder !== undefined) {
    return false;
  }
  const generation =
    attempt.generation !== undefined && attempt.generation >= 1
      ? attempt.generation
      : doc.nextGeneration + 1;
  if (doc.nextGeneration < generation) doc.nextGeneration = generation;
  if (!isAgentWriteMode(attempt.workerWriteMode)) return false;
  const labels: Record<string, string> = {};
  for (const labelKey of Object.keys(attempt.labels).sort()) {
    const value = attempt.labels[labelKey];
    if (value !== undefined) labels[labelKey] = value;
  }
  doc.checkoutWorkers[key] = workers + 1;
  doc.checkoutOwners[attempt.launchId] = key;
  doc.checkoutLeases[attempt.launchId] = {
    checkoutKey: key,
    ...(scope.checkoutRootId === undefined ? {} : { checkoutRootId: scope.checkoutRootId }),
    runId: attempt.operationKey.split(":")[0] ?? attempt.operationKey,
    operationKey: attempt.operationKey,
    branchPath: attempt.branchPath,
    ordinal: attempt.ordinal,
    attempt: attempt.attempt,
    launchId: attempt.launchId,
    generation,
    mode: attempt.workerWriteMode,
    exclusive,
    route: attempt.routingDigest,
    name: attempt.name,
    labels,
    terminal:
      attempt.handle === null
        ? null
        : {
            address: attempt.handle.address,
            name: attempt.handle.name,
            target: attempt.handle.target,
            projectRoot: attempt.handle.projectRoot,
          },
  };
  attempt.generation = generation;
  attempt.exclusiveCheckout = exclusive;
  attempt.checkoutHeld = true;
  attempt.updatedAt = Math.max(attempt.updatedAt, now);
  return true;
}

/** Release one attempt's checkout ownership/lease, fenced by its full identity. */
export async function releaseAttemptCheckout(
  tx: Tx,
  attempt: V2WorkerAttemptState | undefined,
  now: number,
): Promise<void> {
  if (attempt === undefined) return;
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const lease = doc.checkoutLeases[attempt.launchId];
  if (lease !== undefined) {
    if (!checkoutLeaseMatchesAttempt(lease, attempt)) return;
    delete doc.checkoutLeases[attempt.launchId];
  }
  removeBarrierLaunch(doc, attempt.launchId);
  const ownerKey = doc.checkoutOwners[attempt.launchId];
  delete doc.checkoutOwners[attempt.launchId];
  if (!attempt.checkoutHeld) return;
  const root = ownerKey ?? lease?.checkoutKey ?? checkoutKeyOfAttempt(attempt);
  const workers = doc.checkoutWorkers[root] ?? 0;
  if (workers <= 1) delete doc.checkoutWorkers[root];
  else doc.checkoutWorkers[root] = workers - 1;
  if (attempt.exclusiveCheckout && doc.exclusiveCheckouts[root] === attempt.launchId) {
    delete doc.exclusiveCheckouts[root];
  }
  attempt.checkoutHeld = false;
  attempt.updatedAt = Math.max(attempt.updatedAt, now);
}

/** Release the checkout lease owned by one history entry when no attempt record exists. */
export async function releaseEntryCheckout(
  tx: Tx,
  history: V2HistoryDocumentValue,
  entry: V2HistoryEntryValue,
  now: number,
): Promise<void> {
  if (entry.kind !== "agent" && entry.kind !== "exec") return;
  const launchId = entry.launchIds[entry.launchIds.length - 1];
  if (launchId === undefined) return;
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const lease = doc.checkoutLeases[launchId];
  if (lease === undefined) return;
  if (
    lease.runId !== history.runId ||
    lease.operationKey !== entry.key ||
    lease.branchPath !== entry.branchPath ||
    lease.ordinal !== entry.ordinal ||
    lease.attempt !== entry.attempt ||
    lease.launchId !== launchId
  ) {
    return;
  }
  delete doc.checkoutLeases[launchId];
  removeBarrierLaunch(doc, launchId);
  delete doc.checkoutOwners[launchId];
  const root = lease.checkoutKey;
  const workers = doc.checkoutWorkers[root] ?? 0;
  if (workers <= 1) delete doc.checkoutWorkers[root];
  else doc.checkoutWorkers[root] = workers - 1;
  if (lease.exclusive && doc.exclusiveCheckouts[root] === launchId) {
    delete doc.exclusiveCheckouts[root];
  }
  void now;
}

/** Durable snapshot check used at async dispatch/recheck boundaries. */
export async function homeWriterBarrierActive(tx: Tx): Promise<boolean> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  return doc.writerBarrier !== null;
}

/** Release one operation entry's reservation exactly once (workers only for admitted agent entries). */
export async function releaseEntryReservation(
  tx: Tx,
  history: V2HistoryDocumentValue,
  entry: V2HistoryEntryValue,
): Promise<boolean> {
  if (entry.kind === "parallel" || entry.reservationReleased) return false;
  entry.reservationReleased = true;
  if ((entry.kind === "agent" || entry.kind === "exec") && entry.workerReserved !== false) {
    history.reservations.activeWorkers = Math.max(0, history.reservations.activeWorkers - 1);
    await changeHomeCapacity(tx, -1);
  }
  return true;
}

function attemptForEntry(
  history: V2HistoryDocumentValue,
  entry: V2HistoryEntryValue,
): V2WorkerAttemptState | undefined {
  const launchId = entry.launchIds[entry.launchIds.length - 1];
  if (launchId === undefined) return undefined;
  return history.workerAttempts.find((attempt) => attempt.launchId === launchId);
}

/**
 * Release an operation entry after an ordinary settled/failed outcome confirmed the worker
 * stopped, clearing its checkout ownership in the same transaction.
 */
export async function releaseSettledEntryResources(
  tx: Tx,
  history: V2HistoryDocumentValue,
  entry: V2HistoryEntryValue,
  now: number,
): Promise<void> {
  if (entry.kind !== "agent" && entry.kind !== "exec") {
    await releaseEntryReservation(tx, history, entry);
    return;
  }
  const attempt = attemptForEntry(history, entry);
  if (attempt !== undefined) {
    // Ownership and the execution slot stay held until the matching worker stop is verified.
    if (!attemptStopVerified(attempt)) return;
    if (!attemptInspectionHeld(attempt)) await releaseAttemptCheckout(tx, attempt, now);
    await releaseEntryReservation(tx, history, entry);
    return;
  }
  await releaseEntryCheckout(tx, history, entry, now);
  await releaseEntryReservation(tx, history, entry);
}

/**
 * Release an admitted attempt that never crossed the launch boundary (denied/cancelled before
 * dispatch, or a pre-launch suspension awaiting resume). The entry stays pending and may be
 * re-admitted through the durable queue after resume.
 */
export async function releaseUnissuedEntryResources(
  tx: Tx,
  history: V2HistoryDocumentValue,
  entry: V2HistoryEntryValue,
  now: number,
): Promise<boolean> {
  if (entry.kind !== "agent" && entry.kind !== "exec") return false;
  const attempt = attemptForEntry(history, entry);
  if (attempt !== undefined) {
    if (attemptHasPossibleWorker(attempt) || attempt.cleanup === "unresolved") return false;
    await releaseAttemptCheckout(tx, attempt, now);
    attempt.cleanup = "done";
    attempt.cleanupReason = null;
    attempt.stopVerified = true;
    if (attempt.phase === "suspended") attempt.phase = "intended";
    attempt.updatedAt = Math.max(attempt.updatedAt, now);
  } else {
    await releaseEntryCheckout(tx, history, entry, now);
  }
  if (entry.workerReserved !== false && !entry.reservationReleased) {
    history.reservations.activeWorkers = Math.max(0, history.reservations.activeWorkers - 1);
    await changeHomeCapacity(tx, -1);
  }
  entry.workerReserved = false;
  entry.reservationReleased = true;
  return true;
}

function runIsTerminal(history: V2HistoryDocumentValue): boolean {
  return history.status === "completed" || history.status === "failed" || history.status === "cancelled";
}

function confirmedStopped(attempt: V2WorkerAttemptState | undefined): boolean {
  if (attempt === undefined) return true;
  return attemptStopVerified(attempt);
}

/**
 * Release only reservations whose workers are provably absent/stopped. Used on terminal
 * transitions and cleanup: an unresolved, in-flight or still-live worker keeps its capacity and
 * checkout protection until a later cleanup confirms removal.
 */
export async function releaseTerminalActiveWorkers(
  tx: Tx,
  history: V2HistoryDocumentValue,
  now = 0,
): Promise<number> {
  let released = 0;
  for (const entry of history.entries) {
    if ((entry.kind !== "agent" && entry.kind !== "exec") || entry.reservationReleased) continue;
    const attempt = attemptForEntry(history, entry);
    if (!confirmedStopped(attempt)) continue;
    if (attempt !== undefined) {
      if (!attemptInspectionHeld(attempt)) await releaseAttemptCheckout(tx, attempt, now);
    } else {
      await releaseEntryCheckout(tx, history, entry, now);
    }
    if (await releaseEntryReservation(tx, history, entry)) released += 1;
  }
  if (runIsTerminal(history)) {
    await removeCheckoutQueueForRun(tx, history.runId);
  }
  return released;
}

/**
 * After cleanup confirms one attempt stopped/removed, release its checkout lease and, when the
 * run is terminal, release the owning entry's active-worker reservation exactly once.
 */
export async function releaseConfirmedAttemptResources(
  tx: Tx,
  history: V2HistoryDocumentValue,
  launchId: string,
  now: number,
): Promise<void> {
  const attempt = history.workerAttempts.find((candidate) => candidate.launchId === launchId);
  if (attempt === undefined) return;
  if (attempt.cleanup !== "done" || !attemptStopVerified(attempt)) return;
  if (!attemptInspectionHeld(attempt)) await releaseAttemptCheckout(tx, attempt, now);
  const entry = history.entries.find((candidate) => candidate.key === attempt.operationKey);
  if (entry === undefined || (entry.kind !== "agent" && entry.kind !== "exec") || entry.reservationReleased) return;
  if (entry.launchIds[entry.launchIds.length - 1] !== launchId) return;
  // A settled/failed entry frees its slot as soon as stop is verified even while other work runs.
  if (entry.status === "pending" && !runIsTerminal(history)) return;
  await releaseEntryReservation(tx, history, entry);
}
