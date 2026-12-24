/**
 * Bounded per-run operator event view helpers.
 *
 * The durable event document is a bounded window of committed operator events. Every event is
 * assigned the run's next monotonic cursor inside the same durable transition commit that changes
 * run state; when the window reaches its configured capacity the oldest events expire while the
 * latest cursors remain authoritative. Stream clients resume strictly after a cursor or must ask
 * for an explicit fresh snapshot when that cursor's next event is no longer retained.
 */

import {
  TERMINAL_FAILURE_RESERVE_EVENTS,
  validateEventSequence,
  type EventEnvelope,
} from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import type { JsonValue } from "../json.js";
import type { V2PolicyLimits } from "../limits.js";
import type { EventsDocumentValue } from "./documents.js";

/** Maximum number of events retained in the bounded view at once. */
export function eventRetentionLimit(limits: V2PolicyLimits, terminalFailure: boolean): number {
  const reserve = terminalFailure ? 0 : TERMINAL_FAILURE_RESERVE_EVENTS;
  return Math.max(1, limits.queuedEvents - reserve);
}

/** Append one event and expire the oldest event(s) beyond the bounded retention window. */
export function retainEvent(events: EventsDocumentValue, event: EventEnvelope, limits: V2PolicyLimits, terminalFailure: boolean): void {
  events.events.push(event as unknown as JsonValue);
  const limit = eventRetentionLimit(limits, terminalFailure);
  const excess = events.events.length - limit;
  if (excess > 0) events.events.splice(0, excess);
}

/** Validate and read the retained event window of a stored document. */
export function validateRetainedEvents(events: EventsDocumentValue): EventEnvelope[] {
  return validateEventSequence(events.events as unknown[]);
}

export type EventWindowSelection =
  | {
      readonly kind: "ok";
      readonly events: EventEnvelope[];
      readonly oldestCursor: number | null;
      readonly latestCursor: number;
    }
  | {
      readonly kind: "expired";
      readonly oldestCursor: number | null;
      readonly latestCursor: number;
    };

/**
 * Select retained events strictly after `after` (or every retained event when `after` is omitted).
 * An explicit cursor is expired only when an event with cursor `after + 1` was already evicted.
 */
export function selectEventWindow(
  events: readonly EventEnvelope[],
  latestCursor: number,
  after?: number,
): EventWindowSelection {
  const oldestCursor = events.length === 0 ? null : (events[0]?.cursor ?? null);
  if (after === undefined) {
    return { kind: "ok", events: [...events], oldestCursor, latestCursor };
  }
  if (!Number.isSafeInteger(after) || after < 0) {
    throw new ArgosV2Error("invalid_params", "event cursor must be a non-negative safe integer");
  }
  if (after > latestCursor) {
    throw new ArgosV2Error(
      "invalid_params",
      `event cursor ${String(after)} is ahead of the committed cursor ${String(latestCursor)}`,
    );
  }
  if (events.length === 0) {
    if (after < latestCursor) return { kind: "expired", oldestCursor, latestCursor };
    return { kind: "ok", events: [], oldestCursor, latestCursor };
  }
  if (after < (oldestCursor as number) - 1) {
    return { kind: "expired", oldestCursor, latestCursor };
  }
  return {
    kind: "ok",
    events: events.filter((event) => event.cursor > after),
    oldestCursor,
    latestCursor,
  };
}
