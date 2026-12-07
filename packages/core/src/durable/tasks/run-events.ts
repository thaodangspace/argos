/**
 * Child-outcome → engine-event mapping for `argos.run` (FR5.1 split of `tasks/run.ts`).
 *
 * The run task never decides anything: it translates a settled child (`argos.step` or `argos.gate`)
 * into the event the pure reducer understands, and records one bounded history line per effect.
 * Everything here is a pure function of the checkpoint and the child outcome.
 */

import type { TaskId } from "@earendil-works/pi-durable";

import type { Effect, EngineEvent } from "../../engine/index.js";
import { WorktreeRecordSchema } from "../../engine/record.js";
import type { GateTaskResult, StepTaskResult } from "../context.js";
import type { NewHistoryEvent } from "../mirror.js";

import type {
  ContinueSend,
  GateSettlement,
  RunCheckpoint,
  StepSettlement,
} from "./run-checkpoint.js";

/**
 * FR26: the receipt reports at most 10 sends. `continue.max` is at most 10, so this is a defensive
 * bound on a child-produced value, never a truncation of real sends.
 */
const CONTINUE_SEND_LIMIT = 10;

export function stepEvents(settlement: StepSettlement, now: number): EngineEvent {
  return {
    type: "stepSettled",
    stepId: settlement.stepId,
    endedAt: now,
    now,
    ...(settlement.outcome === undefined ? {} : { outcome: settlement.outcome }),
    ...(settlement.outputs === undefined ? {} : { outputs: settlement.outputs }),
    ...(settlement.errorCode === undefined ? {} : { errorCode: settlement.errorCode }),
    ...(settlement.agentId === undefined ? {} : { agentId: settlement.agentId }),
    ...(settlement.feedback === undefined ? {} : { feedback: settlement.feedback }),
    ...(settlement.usage === undefined ? {} : { usage: settlement.usage }),
    ...(settlement.detail === undefined ? {} : { detail: settlement.detail }),
    ...(settlement.exitCode === undefined ? {} : { exitCode: settlement.exitCode }),
    ...(settlement.streams === undefined ? {} : { streams: settlement.streams }),
    // FR16/FR26: the per-attempt counter the read model's attempt projection can publish. Zero is
    // omitted so an attempt that never continued stays byte-identical to before this field existed.
    ...(settlement.continues === undefined || settlement.continues.length === 0
      ? {}
      : { continues: settlement.continues.length }),
  };
}

/** Validate the receipt's numbers-only send list; a malformed entry is dropped, never trusted. */
function continueSends(value: unknown): readonly ContinueSend[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const cleaned: ContinueSend[] = [];
  for (const entry of value.slice(0, CONTINUE_SEND_LIMIT)) {
    if (entry === null || typeof entry !== "object") continue;
    const n = (entry as { n?: unknown }).n;
    const at = (entry as { at?: unknown }).at;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1) continue;
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    cleaned.push({ n, at });
  }
  return cleaned.length === 0 ? undefined : cleaned;
}

export function gateEvent(settlement: GateSettlement, now: number): EngineEvent {
  return {
    type: "gateDecided",
    gateId: settlement.gateId,
    decision: settlement.decision,
    decidedAt: settlement.decidedAt,
    now,
    ...(settlement.comment === undefined ? {} : { comment: settlement.comment }),
    ...(settlement.decidedBy === undefined ? {} : { decidedBy: settlement.decidedBy }),
    ...(settlement.decidedVia === undefined ? {} : { decidedVia: settlement.decidedVia }),
  };
}

export function settlementFrom(
  checkpoint: RunCheckpoint,
  taskId: TaskId,
  outcome: { status: string; result?: unknown },
): StepSettlement | undefined {
  const stepId = checkpoint.dispatched[String(taskId)];
  if (stepId === undefined) return undefined;
  const base = { taskId, stepId };
  if (outcome.status === "completed") {
    const result = outcome.result as (Partial<StepTaskResult> & { worktree?: unknown }) | undefined;
    const isWorktree = checkpoint.record.ir.steps.some((step) => step.id === stepId && step.kind === "worktree");
    if (isWorktree && result?.errorCode === undefined) {
      const worktree = WorktreeRecordSchema.safeParse(result?.worktree);
      // A malformed success must not make dependent steps run in the source checkout.
      if (result?.outcome !== "success" || !worktree.success) return { ...base, errorCode: "worktree_failed" };
      return { ...base, outcome: "success", worktree: worktree.data };
    }
    if (result === undefined) return base;
    // FR2: the receipt's two tails become the attempt's `streams`; an empty or absent side is
    // omitted rather than copied as `""` (the script task already drops an empty tail).
    const streams = {
      ...(result.stdout === undefined || result.stdout === "" ? {} : { stdout: result.stdout }),
      ...(result.stderr === undefined || result.stderr === "" ? {} : { stderr: result.stderr }),
    };
    const continues = continueSends(result.continues);
    return {
      ...base,
      ...(result.outcome === undefined ? {} : { outcome: result.outcome }),
      ...(result.outputs === undefined ? {} : { outputs: result.outputs }),
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
      ...(result.agentId === undefined ? {} : { agentId: result.agentId }),
      ...(result.target === undefined ? {} : { target: result.target }),
      ...(result.usage === undefined ? {} : { usage: result.usage }),
      ...(result.feedback === undefined ? {} : { feedback: result.feedback }),
      ...(result.exhausted === undefined ? {} : { exhausted: result.exhausted }),
      ...(result.attempt === undefined ? {} : { attempt: result.attempt }),
      ...(continues === undefined ? {} : { continues }),
      // FR2/FR3: copied by name like every field above, so a new receipt key never leaks in
      // unnoticed; the engine normalizes `detail` and enforces FR10 on the attempt.
      ...(result.detail === undefined ? {} : { detail: result.detail }),
      ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
      ...(Object.keys(streams).length === 0 ? {} : { streams }),
    };
  }
  // failed / aborted / faulted / orphaned: the child task itself broke, which is a step failure.
  return { ...base, errorCode: "step_failed" };
}

/**
 * Map a completed `argos.gate` child to a gate settlement. A gate task that ended any other way
 * broke (or was aborted): no settlement is produced and the caller drops its checkpoint entry, so
 * the `gate` phase opens a fresh child for the still-pending gate.
 */
export function gateSettlementFrom(
  taskId: TaskId,
  gateId: string,
  outcome: { status: string; result?: unknown },
): GateSettlement | undefined {
  if (outcome.status !== "completed") return undefined;
  const result = outcome.result as Partial<GateTaskResult> | undefined;
  if (result === undefined || typeof result.decision !== "string") return undefined;
  return {
    taskId,
    gateId,
    decision: result.decision,
    decidedAt: typeof result.decidedAt === "number" ? result.decidedAt : 0,
    ...(result.comment === undefined ? {} : { comment: result.comment }),
    ...(result.decidedBy === undefined ? {} : { decidedBy: result.decidedBy }),
    ...(result.decidedVia === undefined ? {} : { decidedVia: result.decidedVia }),
  };
}

/** One history line describing the effect the reducer just produced. */
export function historyForEffects(effects: readonly Effect[]): NewHistoryEvent {
  const dispatch = effects.find((effect) => effect.type === "dispatchStep");
  if (dispatch !== undefined && dispatch.type === "dispatchStep") {
    return { type: "dispatch", stepId: dispatch.stepId, attempt: dispatch.attempt };
  }
  const finish = effects.find((effect) => effect.type === "finishRun");
  if (finish !== undefined && finish.type === "finishRun") {
    return {
      type: "finish",
      detail: finish.errorCode ?? finish.outcome ?? finish.status,
    };
  }
  const gate = effects.find((effect) => effect.type === "openGate");
  if (gate !== undefined && gate.type === "openGate") {
    return { type: "gate", stepId: gate.stepId, detail: `${gate.gateId} ${gate.kind}` };
  }
  return { type: "select" };
}

/**
 * FR26: one `continue` history event per send, in order, from the settlements of the commit that
 * applies them. The event's own `at` is the send's commit instant, so the order stays truthful
 * even though the lines land at settle; `attempt` names the step task invocation that made the
 * sends, so two attempts of one step are distinguishable. The run task writes them, never the step
 * task.
 */
export function continueHistoryEvents(
  settlements: readonly StepSettlement[],
): NewHistoryEvent[] {
  const events: NewHistoryEvent[] = [];
  for (const settlement of settlements) {
    for (const send of settlement.continues ?? []) {
      events.push({
        type: "continue",
        stepId: settlement.stepId,
        ...(settlement.attempt === undefined ? {} : { attempt: settlement.attempt }),
        detail: `outage -> ${send.n}`,
        at: send.at,
      });
    }
  }
  return events;
}
