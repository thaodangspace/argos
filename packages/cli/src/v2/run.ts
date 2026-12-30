/**
 * `argos run <file|-> [--input-json <json>] [--request-id <id>] [--json]` — submit one workflow.
 *
 * The client resolves the caller's cwd, validates request id and input JSON locally, reads the
 * source at most once under the approved byte cap, and sends one authenticated `run.submit` with
 * one generated request id. The daemon returns `{runId, status}` only after durable admission;
 * transport reconnects reuse the same payload and request id (callV2Daemon).
 */

import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";

import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import { RunSubmitResultSchema, parseStrictResult } from "@thaodangspace/argos-core/v2/rpc";

import {
  defaultCallDaemon,
  parseCliArgs,
  parseCliBool,
  parseCliString,
  parseInputJson,
  validateRequestIdText,
  validateRunIdText,
  V2_EXIT_OK,
  writeCommandFailure,
  writeJson,
  type CallDaemonOptions,
  type V2CommandOptions,
} from "./output.js";
import { readWorkflowSource } from "./source.js";
import type { V2CliIo } from "./validate.js";

const RUN_USAGE = [
  "usage:",
  "  argos run <file|-> [--input-json <json>] [--request-id <id>] [--continue-from <runId>] [--home <dir>] [--json]",
  "",
].join("\n");

function resolveClientCwd(cwd: string | undefined): string {
  const candidate = cwd ?? process.cwd();
  try {
    const resolved = realpathSync(candidate);
    if (!statSync(resolved).isDirectory()) {
      throw new ArgosV2Error("invalid_request", "cwd is not a directory");
    }
    return resolved;
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("invalid_request", "cwd is not an accessible directory");
  }
}

export async function runRunCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv, {
    valueFlags: ["--input-json", "--request-id", "--continue-from", "--home"],
    booleanFlags: ["--json"],
  });
  const json = parseCliBool(parsed, "--json") || argv.includes("--json");
  if (parsed.help) {
    io.stdout(RUN_USAGE);
    return V2_EXIT_OK;
  }
  if (parsed.error !== undefined) {
    return writeCommandFailure(io, json, new ArgosV2Error("invalid_request", parsed.error));
  }
  if (parsed.positionals.length !== 1) {
    return writeCommandFailure(
      io,
      json,
      new ArgosV2Error("invalid_request", "run takes exactly one source path or -"),
    );
  }
  try {
    const inputPath = parsed.positionals[0] as string;
    const inputJsonText = parseCliString(parsed, "--input-json");
    const input = inputJsonText === undefined ? undefined : parseInputJson(inputJsonText);
    const explicitRequestId = parseCliString(parsed, "--request-id");
    const requestId =
      explicitRequestId === undefined
        ? `run-${randomBytes(12).toString("hex")}`
        : validateRequestIdText(explicitRequestId);
    const continueFromRaw = parseCliString(parsed, "--continue-from");
    const continueFrom =
      continueFromRaw === undefined ? undefined : validateRunIdText(continueFromRaw);
    const cwd = resolveClientCwd(options.cwd);
    const source = await readWorkflowSource({
      input: inputPath,
      cwd,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
    const params = {
      requestId,
      source,
      cwd,
      ...(input === undefined ? {} : { input }),
      ...(continueFrom === undefined ? {} : { continueFrom }),
    };
    const home = parseCliString(parsed, "--home");
    const call: CallDaemonOptions = {
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(home === undefined ? {} : { home }),
    };
    const raw = await (options.callDaemon ?? defaultCallDaemon)("run.submit", params, call);
    const result = parseStrictResult(
      RunSubmitResultSchema,
      raw,
      "invalid_rpc",
      "run.submit result",
    );
    if (json) {
      writeJson(io, { runId: result.runId, status: result.status });
    } else {
      io.stdout(`run ${result.runId} ${result.status}\n`);
    }
    return V2_EXIT_OK;
  } catch (error) {
    return writeCommandFailure(io, json, error);
  }
}
