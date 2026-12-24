/**
 * Durable parallel-container, home-wide capacity and shared-checkout exclusivity helpers.
 *
 * The single authoritative history document per run remains the replay source of truth. This
 * module adds the bookkeeping parallel fan-out needs on top of it: the parallel container entry
 * (one frozen ordered fan-out decision, an operation reservation and no worker slot), the
 * home-wide active-worker and per-checkout occupancy/lock document updated in the same
 * pi-durable transaction as every dispatch, launch, settlement and cleanup, and idempotent
 * releases guarded by explicit per-entry and per-attempt state so a reservation is freed exactly
 * once and never before a worker is confirmed stopped.
 */

import type { Tx } from "@earendil-works/pi-durable";

import type { CommandEnvelope } from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import {
  CAPACITY_DOC_VERSION,
  CapacityDoc,
  type CapacityDocumentValue,
  type CapacityWriterBarrier,
  type V2HistoryDocumentValue,
  type V2HistoryEntryValue,
  type V2WorkerAttemptState,
} from "./documents.js";
import { checkoutKeyOfAttempt } from "./checkout.js";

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
    Array.isArray(record.checkoutOwners)
  ) {
    record.checkoutOwners = {};
  }
  for (const key of Object.keys(record.checkoutOwners)) {
    const value = record.checkoutOwners[key];
    if (typeof value !== "string" || value.length === 0 || value.length > 1_024 || value.includes("\0")) {
      throw new ArgosV2Error("invalid_run_state", "home checkout owner key is invalid");
    }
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

/** Whether a worker attempt may launch on the canonical checkout right now. */
export async function acquireAttemptCheckout(
  tx: Tx,
  attempt: V2WorkerAttemptState,
  exclusive: boolean,
  now: number,
): Promise<boolean> {
  if (attempt.checkoutHeld) return attempt.exclusiveCheckout === exclusive;
  const key = checkoutKeyOfAttempt(attempt);
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const workers = doc.checkoutWorkers[key] ?? 0;
  const holder = doc.exclusiveCheckouts[key];
  const existingOwner = doc.checkoutOwners[attempt.launchId];
  if (existingOwner !== undefined) return false;
  if (exclusive) {
    if (workers > 0 || holder !== undefined) return false;
    doc.exclusiveCheckouts[key] = attempt.launchId;
  } else if (holder !== undefined) {
    return false;
  }
  doc.checkoutWorkers[key] = workers + 1;
  doc.checkoutOwners[attempt.launchId] = key;
  attempt.exclusiveCheckout = exclusive;
  attempt.checkoutHeld = true;
  attempt.updatedAt = now;
  return true;
}

/** Release one attempt's checkout occupancy/lock exactly once, clearing any legacy barrier tag. */
export async function releaseAttemptCheckout(
  tx: Tx,
  attempt: V2WorkerAttemptState | undefined,
  now: number,
): Promise<void> {
  if (attempt === undefined) return;
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  removeBarrierLaunch(doc, attempt.launchId);
  const ownerKey = doc.checkoutOwners[attempt.launchId];
  delete doc.checkoutOwners[attempt.launchId];
  if (!attempt.checkoutHeld) return;
  const root = ownerKey ?? checkoutKeyOfAttempt(attempt);
  const workers = doc.checkoutWorkers[root] ?? 0;
  if (workers <= 1) delete doc.checkoutWorkers[root];
  else doc.checkoutWorkers[root] = workers - 1;
  if (attempt.exclusiveCheckout && doc.exclusiveCheckouts[root] === attempt.launchId) {
    delete doc.exclusiveCheckouts[root];
  }
  attempt.checkoutHeld = false;
  attempt.updatedAt = now;
}

/** Durable snapshot check used at async dispatch/recheck boundaries. */
export async function homeWriterBarrierActive(tx: Tx): Promise<boolean> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  return doc.writerBarrier !== null;
}

/** Release one operation entry's reservation exactly once (workers only for agent entries). */
export async function releaseEntryReservation(
  tx: Tx,
  history: V2HistoryDocumentValue,
  entry: V2HistoryEntryValue,
): Promise<boolean> {
  if (entry.kind === "parallel" || entry.reservationReleased) return false;
  entry.reservationReleased = true;
  if (entry.kind === "agent") {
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
 * stopped, clearing its checkout occupancy in the same transaction.
 */
export async function releaseSettledEntryResources(
  tx: Tx,
  history: V2HistoryDocumentValue,
  entry: V2HistoryEntryValue,
  now: number,
): Promise<void> {
  if (entry.kind !== "agent") {
    await releaseEntryReservation(tx, history, entry);
    return;
  }
  const attempt = attemptForEntry(history, entry);
  await releaseAttemptCheckout(tx, attempt, now);
  await releaseEntryReservation(tx, history, entry);
}

function runIsTerminal(history: V2HistoryDocumentValue): boolean {
  return history.status === "completed" || history.status === "failed" || history.status === "cancelled";
}

function confirmedStopped(attempt: V2WorkerAttemptState | undefined): boolean {
  if (attempt === undefined) return true;
  if (attempt.cleanup === "done") return true;
  if (!attempt.crossed && attempt.handle === null && attempt.cleanup !== "unresolved") return true;
  return false;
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
    if (entry.kind !== "agent" || entry.reservationReleased) continue;
    const attempt = attemptForEntry(history, entry);
    if (!confirmedStopped(attempt)) continue;
    if (attempt !== undefined && attempt.cleanup === "done") {
      await releaseAttemptCheckout(tx, attempt, now);
    } else if (attempt !== undefined && !attempt.crossed && attempt.handle === null) {
      await releaseAttemptCheckout(tx, attempt, now);
    }
    if (await releaseEntryReservation(tx, history, entry)) released += 1;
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
  if (attempt.cleanup !== "done") return;
  await releaseAttemptCheckout(tx, attempt, now);
  if (!runIsTerminal(history)) return;
  const entry = history.entries.find((candidate) => candidate.key === attempt.operationKey);
  if (entry === undefined || entry.kind !== "agent" || entry.reservationReleased) return;
  if (entry.launchIds[entry.launchIds.length - 1] !== launchId) return;
  await releaseEntryReservation(tx, history, entry);
}
