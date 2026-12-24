/**
 * `argos wait <runId> --timeout <duration> --json` — terminal-only result retrieval.
 *
 * The server checks durable state and waits on host wake notifications in bounded slices; this
 * client loops with one absolute local timeout and never cancels the run on timeout. Only this
 * explicit wait prints the terminal value; completed exits 0 while failed/cancelled exits 1.
 */

import { ArgosV2Error, isArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import {
  RunWaitResultSchema,
  V2_RUN_WAIT_MAX_SLICE_MS,
  monotonicNowMs,
  parseStrictResult,
} from "@thaodangspace/argos-core/v2/rpc";

import {
  defaultCallDaemon,
  parseCliArgs,
  parseCliBool,
  parseCliString,
  parseDurationMs,
  validateRunIdText,
  V2_EXIT_OK,
  V2_EXIT_RUNTIME,
  writeCommandFailure,
  writeJson,
  type CallDaemonOptions,
  type V2CommandOptions,
} from "./output.js";
import type { V2CliIo } from "./validate.js";

const WAIT_USAGE =
  "usage: argos wait <runId> --timeout <duration> [--until terminal|gate-or-terminal] [--home <dir>] [--json]\n";

export async function runWaitCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv, {
    valueFlags: ["--timeout", "--until", "--home"],
    booleanFlags: ["--json"],
  });
  const json = parseCliBool(parsed, "--json") || argv.includes("--json");
  if (parsed.help) {
    io.stdout(WAIT_USAGE);
    return V2_EXIT_OK;
  }
  if (parsed.error !== undefined) {
    return writeCommandFailure(io, json, new ArgosV2Error("invalid_request", parsed.error));
  }
  if (parsed.positionals.length !== 1) {
    return writeCommandFailure(
      io,
      json,
      new ArgosV2Error("invalid_request", "wait takes exactly one runId"),
    );
  }
  const timeoutText = parseCliString(parsed, "--timeout");
  if (timeoutText === undefined) {
    return writeCommandFailure(
      io,
      json,
      new ArgosV2Error("invalid_request", "wait requires --timeout <duration>"),
    );
  }
  try {
    const runId = validateRunIdText(parsed.positionals[0] as string);
    const timeoutMs = parseDurationMs(timeoutText, "--timeout");
    const untilText = parseCliString(parsed, "--until");
    if (untilText !== undefined && untilText !== "terminal" && untilText !== "gate-or-terminal") {
      throw new ArgosV2Error("invalid_request", "--until must be terminal or gate-or-terminal");
    }
    const until = untilText as "terminal" | "gate-or-terminal" | undefined;
    const home = parseCliString(parsed, "--home");
    const deadline = monotonicNowMs() + timeoutMs;
    const timeoutFailure = (): ArgosV2Error =>
      new ArgosV2Error(
        "timed_out",
        `wait timed out after ${String(timeoutMs)} ms waiting for run ${runId}`,
        { runId },
      );
    const call = options.callDaemon ?? defaultCallDaemon;
    for (;;) {
      const remaining = deadline - monotonicNowMs();
      if (remaining <= 0) throw timeoutFailure();
      const slice = Math.max(
        0,
        Math.min(Math.floor(remaining), V2_RUN_WAIT_MAX_SLICE_MS),
      );
      const callOptions: CallDaemonOptions = {
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(home === undefined ? {} : { home }),
        deadlineMs: deadline,
      };
      const params: Record<string, unknown> = { runId, timeoutMs: slice };
      if (until !== undefined) params["until"] = until;
      let raw: unknown;
      try {
        raw = await call("run.wait", params, callOptions);
      } catch (error) {
        if (
          isArgosV2Error(error) &&
          (error.code === "daemon_unavailable" || error.code === "timed_out") &&
          deadline - monotonicNowMs() <= 0
        ) {
          throw timeoutFailure();
        }
        throw error;
      }
      if (deadline - monotonicNowMs() <= 0) throw timeoutFailure();
      const result = parseStrictResult(
        RunWaitResultSchema,
        raw,
        "invalid_rpc",
        "run.wait result",
      );
      const gateReached =
        until === "gate-or-terminal" &&
        result.gates !== undefined &&
        result.gates.some((gate) => gate.status === "pending");
      const suspended = result.status === "suspended";
      if (result.terminal || gateReached || suspended) {
        if (json) {
          writeJson(io, result);
        } else {
          io.stdout(`run ${result.runId} ${result.status}\n`);
          if (result.status === "completed" && result.result !== undefined) {
            io.stdout(`result ${JSON.stringify(result.result)}\n`);
          }
          if (result.status === "failed" && result.failure !== undefined && result.failure !== null) {
            io.stdout(`failure ${result.failure.code}: ${result.failure.message}\n`);
          }
          if (suspended && result.suspensionReason !== undefined) {
            io.stdout(`suspended: ${result.suspensionReason}\n`);
          }
          for (const gate of result.gates ?? []) {
            if (gate.status !== "pending") continue;
            io.stdout(
              `gate ${gate.gateId} pending question=${JSON.stringify(gate.question)} choices=${gate.choices.join(",")}\n`,
            );
          }
        }
        if (result.terminal) {
          return result.status === "completed" ? V2_EXIT_OK : V2_EXIT_RUNTIME;
        }
        return V2_EXIT_OK;
      }
      if (deadline - monotonicNowMs() <= 0) throw timeoutFailure();
    }
  } catch (error) {
    return writeCommandFailure(io, json, error);
  }
}
