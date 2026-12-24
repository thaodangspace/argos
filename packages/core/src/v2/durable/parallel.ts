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
import {
  CapacityDoc,
  type CapacityDocumentValue,
  type V2HistoryDocumentValue,
  type V2HistoryEntryValue,
  type V2WorkerAttemptState,
} from "./documents.js";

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

function capacityDraft(doc: unknown): CapacityDocumentValue {
  const record = doc as Partial<CapacityDocumentValue> | undefined;
  if (typeof record !== "object" || record === null) {
    throw new Error("capacity document draft is missing");
  }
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
}

/** Legacy helper retained for callers that only rebuild the active worker counter. */
export async function setHomeCapacityActiveWorkers(tx: Tx, activeWorkers: number): Promise<number> {
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const next = Math.max(0, Math.floor(activeWorkers));
  doc.activeWorkers = next;
  return next;
}

/** Whether a worker attempt may launch on the canonical checkout right now. */
export async function acquireAttemptCheckout(
  tx: Tx,
  attempt: V2WorkerAttemptState,
  exclusive: boolean,
  now: number,
): Promise<boolean> {
  if (attempt.checkoutHeld) return attempt.exclusiveCheckout === exclusive;
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const root = attempt.projectRoot;
  const workers = doc.checkoutWorkers[root] ?? 0;
  const holder = doc.exclusiveCheckouts[root];
  if (exclusive) {
    if (workers > 0 || holder !== undefined) return false;
    doc.exclusiveCheckouts[root] = attempt.launchId;
  } else if (holder !== undefined) {
    return false;
  }
  doc.checkoutWorkers[root] = workers + 1;
  attempt.exclusiveCheckout = exclusive;
  attempt.checkoutHeld = true;
  attempt.updatedAt = now;
  return true;
}

/** Release one attempt's checkout occupancy/lock exactly once. */
export async function releaseAttemptCheckout(
  tx: Tx,
  attempt: V2WorkerAttemptState | undefined,
  now: number,
): Promise<void> {
  if (attempt === undefined || !attempt.checkoutHeld) return;
  const doc = capacityDraft((await tx.doc(CapacityDoc)) as unknown);
  const root = attempt.projectRoot;
  const workers = doc.checkoutWorkers[root] ?? 0;
  if (workers <= 1) delete doc.checkoutWorkers[root];
  else doc.checkoutWorkers[root] = workers - 1;
  if (attempt.exclusiveCheckout && doc.exclusiveCheckouts[root] === attempt.launchId) {
    delete doc.exclusiveCheckouts[root];
  }
  attempt.checkoutHeld = false;
  attempt.updatedAt = now;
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
