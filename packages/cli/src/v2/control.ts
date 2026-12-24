/**
 * `argos cancel <runId>` and `argos resume <runId>` — run lifecycle controls over authenticated
 * daemon RPC. Cancellation fences further dispatch durably; resume revalidates the frozen run
 * against the current policy, versions and adapter before continuing the same history.
 */

import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import { RunSubmitResultSchema, parseStrictResult } from "@thaodangspace/argos-core/v2/rpc";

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

const CANCEL_USAGE = "usage: argos cancel <runId> [--home <dir>] [--json]\n";
const RESUME_USAGE = "usage: argos resume <runId> [--home <dir>] [--json]\n";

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

async function runControl(
  method: "run.cancel" | "run.resume",
  label: string,
  usage: string,
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions,
): Promise<number> {
  const parsed = parseCliArgs(argv, { valueFlags: ["--home"], booleanFlags: ["--json"] });
  const json = parseCliBool(parsed, "--json") || argv.includes("--json");
  if (parsed.help) {
    io.stdout(usage);
    return V2_EXIT_OK;
  }
  if (parsed.error !== undefined) {
    return writeCommandFailure(io, json, new ArgosV2Error("invalid_request", parsed.error));
  }
  if (parsed.positionals.length !== 1) {
    return writeCommandFailure(
      io,
      json,
      new ArgosV2Error("invalid_request", `${label} takes exactly one runId`),
    );
  }
  try {
    const runId = validateRunIdText(parsed.positionals[0] as string);
    const raw = await (options.callDaemon ?? defaultCallDaemon)(
      method,
      { runId },
      callOptionsFor(parsed, options),
    );
    const result = parseStrictResult(RunSubmitResultSchema, raw, "invalid_rpc", `${method} result`);
    if (json) {
      writeJson(io, { runId: result.runId, status: result.status });
    } else {
      io.stdout(`${label} ${result.runId} ${result.status}\n`);
    }
    return V2_EXIT_OK;
  } catch (error) {
    return writeCommandFailure(io, json, error);
  }
}

export function runCancelCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  return runControl("run.cancel", "cancel", CANCEL_USAGE, argv, io, options);
}

export function runResumeCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  return runControl("run.resume", "resume", RESUME_USAGE, argv, io, options);
}
