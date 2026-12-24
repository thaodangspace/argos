/**
 * `argos wait <runId> --timeout <duration> --json` — terminal-only result retrieval.
 *
 * The server checks durable state and waits on host wake notifications in bounded slices; this
 * client loops with one absolute local timeout and never cancels the run on timeout. Only this
 * explicit wait prints the terminal value; completed exits 0 while failed/cancelled exits 1.
 */

import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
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
  "usage: argos wait <runId> --timeout <duration> [--home <dir>] [--json]\n";

export async function runWaitCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv, {
    valueFlags: ["--timeout", "--home"],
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
    const home = parseCliString(parsed, "--home");
    const deadline = monotonicNowMs() + timeoutMs;
    const call = options.callDaemon ?? defaultCallDaemon;
    for (;;) {
      const remaining = Math.max(0, deadline - monotonicNowMs());
      const slice = Math.max(
        0,
        Math.floor(Math.min(remaining, V2_RUN_WAIT_MAX_SLICE_MS)),
      );
      const callOptions: CallDaemonOptions = {
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(home === undefined ? {} : { home }),
        readinessTimeoutMs: Math.max(250, Math.min(10_000, remaining === 0 ? 250 : remaining)),
        timeoutMs: Math.max(1_000, slice + 1_000),
      };
      const raw = await call("run.wait", { runId, timeoutMs: slice }, callOptions);
      const result = parseStrictResult(
        RunWaitResultSchema,
        raw,
        "invalid_rpc",
        "run.wait result",
      );
      if (result.terminal) {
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
        }
        return result.status === "completed" ? V2_EXIT_OK : V2_EXIT_RUNTIME;
      }
      if (monotonicNowMs() >= deadline) break;
    }
    throw new ArgosV2Error(
      "timed_out",
      `wait timed out after ${String(timeoutMs)} ms waiting for run ${runId}`,
      { runId },
    );
  } catch (error) {
    return writeCommandFailure(io, json, error);
  }
}
