/**
 * Trusted host-side fixture snapshot reader (Phase 3, spec 03 FR1/FR3/FR6).
 *
 * The reader is deliberately a separate seam from the writer: Phase 3 ships only this offline
 * fixture reader (the operator's snapshot file under `$ARGOS_HOME/coordination/`). A future VSee
 * adapter sits behind the same interface; an agent never reaches it and there is no fact-write
 * route. A read failure or API error is a typed `ok: false` result, never an empty snapshot, so
 * callers cannot confuse "API failed" with "no items".
 */

import { readFileSync } from "node:fs";

import { z } from "zod";

import {
  CodeSchema,
  ObservationSchema,
  PolicyIdSchema,
  SafeTextSchema,
  WorkItemSchema,
  deepFreeze,
  type Observation,
  type WorkItem,
} from "../../coordination/model.js";
import type { Policy } from "../../coordination/policy.js";

export const SHADOW_FIXTURE_SCHEMA_VERSION = 1 as const;

const FixtureErrorSchema = z.strictObject({
  code: CodeSchema,
  message: SafeTextSchema.optional(),
});

export type ShadowFixtureError = z.infer<typeof FixtureErrorSchema>;

/**
 * A deterministic operator fixture. `items` are new item registrations (existing items change via
 * `observations`); `observations` are applied with the existing reducer. `result: "api_error"` must
 * carry `error` and carries no evidence/items, so an API failure is never interpreted as an empty
 * list or as proof that a PR disappeared.
 */
export const ShadowFixtureSnapshotSchema = z
  .strictObject({
    schemaVersion: z.literal(SHADOW_FIXTURE_SCHEMA_VERSION),
    policyId: PolicyIdSchema,
    observedAt: z.number().int().min(0),
    result: z.enum(["ok", "api_error"]),
    error: FixtureErrorSchema.optional(),
    items: z.array(WorkItemSchema).max(256).optional(),
    observations: z.array(ObservationSchema).max(256).optional(),
  })
  .superRefine((value, context) => {
    if (value.result === "api_error") {
      if (value.error === undefined) {
        context.addIssue({
          code: "custom",
          path: ["error"],
          message: "api_error requires an error code",
        });
      }
      if ((value.items?.length ?? 0) > 0 || (value.observations?.length ?? 0) > 0) {
        context.addIssue({
          code: "custom",
          path: ["result"],
          message: "api_error snapshot cannot carry items or observations",
        });
      }
    } else if (value.error !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["error"],
        message: "an ok snapshot cannot carry an error",
      });
    }
  });

export type ShadowFixtureSnapshot = z.infer<typeof ShadowFixtureSnapshotSchema>;

export interface ShadowSnapshotReadSuccess {
  readonly ok: true;
  readonly snapshot: ShadowFixtureSnapshot;
}

export interface ShadowSnapshotReadFailure {
  readonly ok: false;
  readonly error: {
    readonly code: string;
    readonly message?: string;
  };
}

export type ShadowSnapshotReadResult = ShadowSnapshotReadSuccess | ShadowSnapshotReadFailure;

export interface ShadowSnapshotReadInput {
  readonly policyId: string;
  readonly policy: Policy;
  /** Absolute path chosen by the operator allowlist/host option. */
  readonly path: string;
}

/**
 * The one read seam a shadow discovery uses. Implementations must return `ok: false` on read/API
 * failure and must never write evidence, items, or runs.
 */
export interface ShadowSnapshotReader {
  read(input: ShadowSnapshotReadInput): Promise<ShadowSnapshotReadResult>;
}

function failure(code: string, message?: string): ShadowSnapshotReadFailure {
  return {
    ok: false,
    error: { code, ...(message === undefined ? {} : { message }) },
  };
}

function issueMessage(error: z.ZodError): string {
  const first = error.issues[0];
  if (first === undefined) return "invalid fixture";
  const path = first.path.length === 0 ? "(root)" : first.path.map(String).join(".");
  return `${path}: ${first.message}`.slice(0, 200);
}

/**
 * Read one trusted fixture snapshot file. There is no network call, no command, and no dynamic
 * import: the path is operator-configured and the file is strictly validated.
 */
export class FixtureShadowSnapshotReader implements ShadowSnapshotReader {
  async read(input: ShadowSnapshotReadInput): Promise<ShadowSnapshotReadResult> {
    let text: string;
    try {
      text = readFileSync(input.path, "utf8");
    } catch {
      return failure("snapshot_unavailable", "fixture snapshot is missing or unreadable");
    }
    if (Buffer.byteLength(text, "utf8") > 512 * 1024) {
      return failure("fixture_too_large", "fixture snapshot exceeds 512 KiB");
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      return failure("fixture_invalid", "fixture snapshot is not valid JSON");
    }
    const parsed = ShadowFixtureSnapshotSchema.safeParse(raw);
    if (!parsed.success) return failure("fixture_invalid", issueMessage(parsed.error));
    const snapshot = deepFreeze(parsed.data);
    if (snapshot.policyId !== input.policyId) {
      return failure(
        "policy_mismatch",
        `fixture policy ${snapshot.policyId} does not match ${input.policyId}`,
      );
    }
    return { ok: true, snapshot };
  }
}

export function createFixtureShadowSnapshotReader(): ShadowSnapshotReader {
  return new FixtureShadowSnapshotReader();
}

export type ShadowFixtureItem = WorkItem;
export type ShadowFixtureObservation = Observation;
