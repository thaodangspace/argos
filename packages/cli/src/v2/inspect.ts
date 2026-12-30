/**
 * `argos ls` and `argos status <runId>` — bounded public run inspection over the authenticated
 * daemon RPC. Only the projected summary crosses the CLI boundary: no prompts, arguments,
 * schemas, source bytes or replay results are printed; `wait` is the explicit result route.
 */

import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import {
  RunListResultSchema,
  RunStatusResultSchema,
  parseStrictResult,
} from "@thaodangspace/argos-core/v2/rpc";

import {
  defaultCallDaemon,
  parseCliArgs,
  parseCliBool,
  parseCliString,
  validateRunIdText,
  V2_EXIT_OK,
  writeCommandFailure,
  writeJson,
  type CallDaemonOptions,
  type V2CommandOptions,
} from "./output.js";
import type { V2CliIo } from "./validate.js";

const LS_USAGE = "usage: argos ls [--home <dir>] [--json]\n";
const STATUS_USAGE = "usage: argos status <runId> [--home <dir>] [--json]\n";

function callOptionsFor(
  parsed: ReturnType<typeof parseCliArgs>,
  options: V2CommandOptions,
): CallDaemonOptions {
  const home = parseCliString(parsed, "--home");
  return {
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(home === undefined ? {} : { home }),
  };
}

export async function runLsCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv, { valueFlags: ["--home"], booleanFlags: ["--json"] });
  const json = parseCliBool(parsed, "--json") || argv.includes("--json");
  if (parsed.help) {
    io.stdout(LS_USAGE);
    return V2_EXIT_OK;
  }
  if (parsed.error !== undefined) {
    return writeCommandFailure(io, json, new ArgosV2Error("invalid_request", parsed.error));
  }
  if (parsed.positionals.length !== 0) {
    return writeCommandFailure(
      io,
      json,
      new ArgosV2Error("invalid_request", "ls takes no positional arguments"),
    );
  }
  try {
    const raw = await (options.callDaemon ?? defaultCallDaemon)(
      "run.list",
      {},
      callOptionsFor(parsed, options),
    );
    const result = parseStrictResult(RunListResultSchema, raw, "invalid_rpc", "run.list result");
    if (json) {
      writeJson(io, { runs: result.runs });
    } else {
      for (const run of result.runs) {
        io.stdout(
          `${run.runId}  ${run.status}  created=${String(run.createdAt)}  updated=${String(run.updatedAt)}\n`,
        );
      }
    }
    return V2_EXIT_OK;
  } catch (error) {
    return writeCommandFailure(io, json, error);
  }
}

export async function runStatusCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv, { valueFlags: ["--home"], booleanFlags: ["--json"] });
  const json = parseCliBool(parsed, "--json") || argv.includes("--json");
  if (parsed.help) {
    io.stdout(STATUS_USAGE);
    return V2_EXIT_OK;
  }
  if (parsed.error !== undefined) {
    return writeCommandFailure(io, json, new ArgosV2Error("invalid_request", parsed.error));
  }
  if (parsed.positionals.length !== 1) {
    return writeCommandFailure(
      io,
      json,
      new ArgosV2Error("invalid_request", "status takes exactly one runId"),
    );
  }
  try {
    const runId = validateRunIdText(parsed.positionals[0] as string);
    const raw = await (options.callDaemon ?? defaultCallDaemon)(
      "run.status",
      { runId },
      callOptionsFor(parsed, options),
    );
    const result = parseStrictResult(
      RunStatusResultSchema,
      raw,
      "invalid_rpc",
      "run.status result",
    );
    if (json) {
      writeJson(io, { run: result.run });
    } else {
      const run = result.run;
      io.stdout(
        `run ${run.runId} ${run.status} cursor=${String(run.cursor)} ` +
          `created=${String(run.createdAt)} updated=${String(run.updatedAt)}` +
          `${run.continueFromRunId === undefined ? "" : ` continuedFrom=${run.continueFromRunId}`}\n`,
      );
      if (run.deadlineAt !== undefined && run.deadlineAt !== null) {
        const parts = [`at=${String(run.deadlineAt)}`];
        if (run.deadlineRemainingMs !== undefined) {
          parts.push(`remainingMs=${String(run.deadlineRemainingMs)}`);
        }
        const terminal =
          run.status === "completed" ||
          run.status === "failed" ||
          run.status === "cancelled";
        parts.push(
          run.deadlinePaused === true
            ? `clock=stopped${run.deadlinePausedAt === undefined ? "" : ` pausedAt=${String(run.deadlinePausedAt)}`}`
            : terminal
              ? "clock=stopped"
              : "clock=running",
        );
        io.stdout(`  deadline ${parts.join(" ")}\n`);
      }
      if (run.suspensionReason !== undefined && run.suspensionReason !== null) {
        io.stdout(`  suspended: ${run.suspensionReason}\n`);
      }
      if (run.failure !== undefined && run.failure !== null) {
        io.stdout(`  failure: ${run.failure.code}: ${run.failure.message}\n`);
      }
      for (const operation of run.operations ?? []) {
        const target = operation.target === null ? "-" : operation.target;
        const failure = operation.failureCode === null ? "" : ` failure=${operation.failureCode}`;
        const exec =
          operation.command === undefined
            ? ""
            : ` command=${operation.command} exitCode=${operation.exitCode === undefined || operation.exitCode === null ? "-" : String(operation.exitCode)}` +
              ` startedAt=${operation.timing.startedAt === null ? "-" : String(operation.timing.startedAt)}` +
              ` updatedAt=${operation.timing.updatedAt === null ? "-" : String(operation.timing.updatedAt)}`;
        const copied =
          operation.copiedFromRunId === undefined
            ? ""
            : ` copiedFrom=${operation.copiedFromRunId}`;
        io.stdout(
          `  ${operation.kind} ${operation.operationKey} ${operation.status} ` +
            `attempt=${String(operation.attempt)}/${String(operation.attempts)} target=${target}${exec}${copied}${failure}\n`,
        );
      }
      for (const gate of run.gates ?? []) {
        if (gate.status !== "pending") continue;
        io.stdout(
          `  gate ${gate.gateId} pending question=${JSON.stringify(gate.question)} ` +
            `choices=${gate.choices.join(",")}\n`,
        );
      }
      for (const worker of run.unresolvedWorkers ?? []) {
        io.stdout(
          `  unresolved ${worker.executor}/${worker.name} attempt=${String(worker.attempt)} ` +
            `reason=${worker.reason}\n`,
        );
      }
      if (run.checkout !== undefined) {
        io.stdout(
          `  checkout enforcement enforcesReadOnly=${String(run.checkout.enforcesReadOnly)} ` +
            `enforcesWorktreeIsolation=${String(run.checkout.enforcesWorktreeIsolation)}\n`,
        );
        for (const request of run.checkout.requests) {
          const attempt = request.attemptId === undefined ? "-" : request.attemptId;
          const generation =
            request.generation === undefined ? "-" : String(request.generation);
          const blockers: string[] = [];
          if (request.blockingRunId !== undefined) {
            blockers.push(`blockingRun=${request.blockingRunId}`);
          }
          if (request.blockingAttemptId !== undefined) {
            blockers.push(`blockingAttempt=${request.blockingAttemptId}`);
          }
          if (request.blockingGeneration !== undefined) {
            blockers.push(`blockingGeneration=${String(request.blockingGeneration)}`);
          }
          const suffix = blockers.length === 0 ? "" : ` ${blockers.join(" ")}`;
          io.stdout(
            `  checkout ${request.state} mode=${request.mode} reason=${request.reason} ` +
              `attempt=${attempt} generation=${generation} checkout=${request.checkout}${suffix}\n`,
          );
        }
      }
    }
    return V2_EXIT_OK;
  } catch (error) {
    return writeCommandFailure(io, json, error);
  }
}
