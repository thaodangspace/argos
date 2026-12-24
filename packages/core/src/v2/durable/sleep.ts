/**
 * Durable sleep helpers: the absolute wake instant is resolved once at dispatch and reused on
 * every recovery. The effective wait is clipped by the earlier run deadline, and pi-durable's own
 * sleeping task wakeup owns the timer (no second scheduler).
 */

import type { CommandEnvelope } from "../contracts.js";
import type { V2HistoryEntryValue } from "./documents.js";

export function sleepWakeAtFor(now: number, ms: number): number {
  if (ms <= 0) return now;
  if (ms > Number.MAX_SAFE_INTEGER - now) return Number.MAX_SAFE_INTEGER;
  return now + ms;
}

export function sleepEffectiveUntil(wakeAt: number, deadlineAt: number): number {
  return Math.min(wakeAt, deadlineAt);
}

export function sleepHistoryEntry(input: {
  readonly command: Extract<CommandEnvelope, { readonly kind: "sleep" }>;
  readonly invocationId: string;
  readonly childTaskId: string;
  readonly wakeAt: number;
}): V2HistoryEntryValue {
  const key = `${input.command.runId}:${input.command.branchPath}:${String(input.command.ordinal)}`;
  return {
    key,
    invocationId: input.invocationId,
    branchPath: input.command.branchPath,
    ordinal: input.command.ordinal,
    kind: "sleep",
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
    gateId: null,
    wakeAt: input.wakeAt,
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
