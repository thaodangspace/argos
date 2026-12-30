/**
 * Server-side `run.*` RPC handlers for the Argos v2 daemon.
 *
 * Submission delegates to the durable host and returns `{runId, status}` only after the
 * admission commit. `run.status` and `run.list` project bounded public summaries through
 * `summary.ts` (no replay arguments/schemas/results); `run.cancel` and `run.resume` delegate to
 * the durable lifecycle. Every request and result is parsed by its strict protocol schema.
 */

import type { EventEnvelope, RunStateEnvelope } from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import type { GateDocumentValue, V2HistoryDocumentValue } from "../durable/documents.js";
import type { V2RunCheckoutDiagnostic } from "../durable/checkout.js";
import {
  RunListParamsSchema,
  RunListResultSchema,
  RunStatusParamsSchema,
  RunStatusResultSchema,
  RunSubmitParamsSchema,
  RunSubmitResultSchema,
  parseStrictResult,
  type RunListResult,
  type RunStatusResult,
  type RunSubmitResult,
  type RunSubmitParams,
} from "./protocol.js";
import {
  buildRunDetail,
  buildRunSummary,
  normalizeRunStatus,
  type RunSummarySource,
} from "./summary.js";

export interface V2RunRpcHost {
  /** Optional host clock used for deadline status projections; defaults to wall time. */
  now?(): number;
  admit(request: {
    readonly requestId: string;
    readonly source: string;
    readonly cwd: string;
    readonly input?: unknown;
    readonly options?: unknown;
    readonly continueFrom?: string;
  }): Promise<{ readonly runId: string; readonly status: string }>;
  getRun(runId: string): Promise<RunSummarySource | undefined>;
  listRunIds(): Promise<string[]>;
  getRunState?(runId: string): Promise<RunStateEnvelope | undefined>;
  getHistory?(runId: string): Promise<V2HistoryDocumentValue | undefined>;
  listRunGates?(runId: string): Promise<GateDocumentValue[]>;
  /** Consistent snapshot of run, history, state and gates for `run.status`. */
  inspectRun?(runId: string): Promise<{
    readonly run: RunSummarySource | undefined;
    readonly history: V2HistoryDocumentValue | undefined;
    readonly state: RunStateEnvelope | undefined;
    readonly gates: GateDocumentValue[];
    readonly events?: EventEnvelope[];
    readonly checkout?: V2RunCheckoutDiagnostic;
  }>;
  cancel?(runId: string): Promise<{ readonly runId: string; readonly status: string }>;
  resume?(runId: string): Promise<{ readonly runId: string; readonly status: string }>;
  subscribeWork?(listener: () => void): () => void;
}

export type RunRpcMethod = "run.submit" | "run.status" | "run.list" | "run.cancel" | "run.resume";

function requireMethod(method: string): RunRpcMethod {
  if (
    method === "run.submit" ||
    method === "run.status" ||
    method === "run.list" ||
    method === "run.cancel" ||
    method === "run.resume"
  ) {
    return method;
  }
  throw new ArgosV2Error("method_not_allowed", `unsupported daemon method ${method}`);
}

function sourceFromStateFallback(state: RunStateEnvelope): RunSummarySource {
  return {
    runId: state.runId,
    status: state.status,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    suspensionReason: state.suspensionReason,
  };
}

export async function handleRunsRpc(
  method: RunRpcMethod,
  params: unknown,
  host: V2RunRpcHost,
): Promise<RunSubmitResult | RunStatusResult | RunListResult> {
  const checkedMethod = requireMethod(method);
  switch (checkedMethod) {
    case "run.submit": {
      const parsed: RunSubmitParams = parseStrictResult(
        RunSubmitParamsSchema,
        params,
        "invalid_params",
        "run.submit params",
      );
      const admitted = await host.admit({
        requestId: parsed.requestId,
        source: parsed.source,
        cwd: parsed.cwd,
        ...(parsed.input === undefined ? {} : { input: parsed.input }),
        ...(parsed.options === undefined ? {} : { options: parsed.options }),
        ...(parsed.continueFrom === undefined ? {} : { continueFrom: parsed.continueFrom }),
      });
      return parseStrictResult(
        RunSubmitResultSchema,
        admitted,
        "internal_error",
        "run.submit result",
      );
    }
    case "run.status": {
      const parsed = parseStrictResult(
        RunStatusParamsSchema,
        params,
        "invalid_params",
        "run.status params",
      );
      if (host.inspectRun !== undefined) {
        const inspection = await host.inspectRun(parsed.runId);
        if (inspection.state === undefined && inspection.run === undefined) {
          throw new ArgosV2Error("run_unknown", "no run has that id", { runId: parsed.runId });
        }
        const source =
          inspection.run ?? sourceFromStateFallback(inspection.state as RunStateEnvelope);
        const detail = buildRunDetail(
          source,
          inspection.state,
          inspection.history,
          inspection.gates,
          inspection.checkout,
          host.now?.() ?? Date.now(),
        );
        return parseStrictResult(
          RunStatusResultSchema,
          { run: detail },
          "internal_error",
          "run.status result",
        );
      }
      const state = host.getRunState === undefined ? undefined : await host.getRunState(parsed.runId);
      const run = await host.getRun(parsed.runId);
      if (state === undefined && run === undefined) {
        throw new ArgosV2Error("run_unknown", "no run has that id", { runId: parsed.runId });
      }
      const source = run ?? sourceFromStateFallback(state as RunStateEnvelope);
      const history = host.getHistory === undefined ? undefined : await host.getHistory(parsed.runId);
      const gates =
        host.listRunGates === undefined ? undefined : await host.listRunGates(parsed.runId);
      const detail = buildRunDetail(
        source,
        state,
        history,
        gates,
        undefined,
        host.now?.() ?? Date.now(),
      );
      return parseStrictResult(
        RunStatusResultSchema,
        { run: detail },
        "internal_error",
        "run.status result",
      );
    }
    case "run.list": {
      parseStrictResult(RunListParamsSchema, params, "invalid_params", "run.list params");
      const ids = await host.listRunIds();
      const runs = [];
      for (const runId of ids) {
        const state = host.getRunState === undefined ? undefined : await host.getRunState(runId);
        const run = await host.getRun(runId);
        if (state === undefined && run === undefined) continue;
        const source = run ?? sourceFromStateFallback(state as RunStateEnvelope);
        runs.push(buildRunSummary(source, state, host.now?.() ?? Date.now()));
      }
      runs.sort((left, right) =>
        right.createdAt !== left.createdAt
          ? right.createdAt - left.createdAt
          : left.runId.localeCompare(right.runId),
      );
      return parseStrictResult(
        RunListResultSchema,
        { runs },
        "internal_error",
        "run.list result",
      );
    }
    case "run.cancel": {
      const parsed = parseStrictResult(
        RunStatusParamsSchema,
        params,
        "invalid_params",
        "run.cancel params",
      );
      if (host.cancel === undefined) {
        throw new ArgosV2Error("method_not_allowed", "this daemon host cannot cancel runs");
      }
      const cancelled = await host.cancel(parsed.runId);
      return parseStrictResult(
        RunSubmitResultSchema,
        { runId: cancelled.runId, status: normalizeRunStatus(cancelled.status) },
        "internal_error",
        "run.cancel result",
      );
    }
    case "run.resume": {
      const parsed = parseStrictResult(
        RunStatusParamsSchema,
        params,
        "invalid_params",
        "run.resume params",
      );
      if (host.resume === undefined) {
        throw new ArgosV2Error("method_not_allowed", "this daemon host cannot resume runs");
      }
      const resumed = await host.resume(parsed.runId);
      return parseStrictResult(
        RunSubmitResultSchema,
        { runId: resumed.runId, status: normalizeRunStatus(resumed.status) },
        "internal_error",
        "run.resume result",
      );
    }
  }
}
