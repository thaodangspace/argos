/**
 * `argos gates` and `argos decide <runId> <gateId> <decision>` — authenticated voluntary-gate
 * inspection and decision over the daemon RPC. Gate list projection carries only bounded
 * question/choices and metadata; `decide` generates a stable request id per invocation so a
 * transport retry is an idempotent receipt replay, and validates every response strictly.
 */

import { randomBytes } from "node:crypto";

import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import {
  GATE_CHOICE_LIMIT,
  GATE_COMMENT_LIMIT,
  GATE_ID_LIMIT,
} from "@thaodangspace/argos-core/v2/contracts";
import {
  GateDecideResultSchema,
  GateListResultSchema,
  parseStrictResult,
} from "@thaodangspace/argos-core/v2/rpc";

import {
  defaultCallDaemon,
  parseCliArgs,
  parseCliBool,
  parseCliString,
  validateRequestIdText,
  validateRunIdText,
  V2_EXIT_OK,
  writeCommandFailure,
  writeJson,
  type CallDaemonOptions,
  type V2CommandOptions,
} from "./output.js";
import type { V2CliIo } from "./validate.js";

const GATES_USAGE = "usage: argos gates [--home <dir>] [--json]\n";
const DECIDE_USAGE =
  "usage: argos decide <runId> <gateId> <decision> [--comment <text>] [--decided-by <who>] [--decided-via <how>] [--request-id <id>] [--home <dir>] [--json]\n";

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

export async function runGatesCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv, { valueFlags: ["--home"], booleanFlags: ["--json"] });
  const json = parseCliBool(parsed, "--json") || argv.includes("--json");
  if (parsed.help) {
    io.stdout(GATES_USAGE);
    return V2_EXIT_OK;
  }
  if (parsed.error !== undefined) {
    return writeCommandFailure(io, json, new ArgosV2Error("invalid_request", parsed.error));
  }
  if (parsed.positionals.length !== 0) {
    return writeCommandFailure(
      io,
      json,
      new ArgosV2Error("invalid_request", "gates takes no positional arguments"),
    );
  }
  try {
    const raw = await (options.callDaemon ?? defaultCallDaemon)(
      "gate.list",
      {},
      callOptionsFor(parsed, options),
    );
    const result = parseStrictResult(GateListResultSchema, raw, "invalid_rpc", "gate.list result");
    if (json) {
      writeJson(io, { gates: result.gates });
    } else {
      for (const gate of result.gates) {
        io.stdout(
          `${gate.gateId}  run=${gate.runId}  ${gate.status}  ${gate.question}  choices=${gate.choices.join("|")}\n`,
        );
      }
    }
    return V2_EXIT_OK;
  } catch (error) {
    return writeCommandFailure(io, json, error);
  }
}

export async function runDecideCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv, {
    valueFlags: ["--comment", "--decided-by", "--decided-via", "--request-id", "--home"],
    booleanFlags: ["--json"],
  });
  const json = parseCliBool(parsed, "--json") || argv.includes("--json");
  if (parsed.help) {
    io.stdout(DECIDE_USAGE);
    return V2_EXIT_OK;
  }
  if (parsed.error !== undefined) {
    return writeCommandFailure(io, json, new ArgosV2Error("invalid_request", parsed.error));
  }
  if (parsed.positionals.length !== 3) {
    return writeCommandFailure(
      io,
      json,
      new ArgosV2Error("invalid_request", "decide takes exactly runId, gateId and decision"),
    );
  }
  try {
    const runId = validateRunIdText(parsed.positionals[0] as string);
    const gateIdText = parsed.positionals[1] as string;
    if (
      gateIdText.length === 0 ||
      gateIdText.length > GATE_ID_LIMIT ||
      gateIdText.includes("\0")
    ) {
      throw new ArgosV2Error("invalid_request", "gateId must be 1..256 NUL-free characters");
    }
    const decision = parsed.positionals[2] as string;
    if (
      decision.length === 0 ||
      decision.length > GATE_CHOICE_LIMIT ||
      decision.includes("\0")
    ) {
      throw new ArgosV2Error("invalid_request", "decision must be a bounded NUL-free choice");
    }
    const explicitRequestId = parseCliString(parsed, "--request-id");
    const clientRequestId =
      explicitRequestId === undefined
        ? `decide-${randomBytes(12).toString("hex")}`
        : validateRequestIdText(explicitRequestId);
    const comment = parseCliString(parsed, "--comment");
    if (
      comment !== undefined &&
      (comment.length === 0 || comment.length > GATE_COMMENT_LIMIT || comment.includes("\0"))
    ) {
      throw new ArgosV2Error(
        "invalid_request",
        `--comment must be 1..${String(GATE_COMMENT_LIMIT)} NUL-free characters`,
      );
    }
    const decidedBy = parseCliString(parsed, "--decided-by");
    const decidedVia = parseCliString(parsed, "--decided-via");
    const raw = await (options.callDaemon ?? defaultCallDaemon)(
      "gate.decide",
      {
        runId,
        gateId: gateIdText,
        decision,
        clientRequestId,
        ...(comment === undefined ? {} : { comment }),
        ...(decidedBy === undefined ? {} : { decidedBy }),
        ...(decidedVia === undefined ? {} : { decidedVia }),
      },
      callOptionsFor(parsed, options),
    );
    const result = parseStrictResult(
      GateDecideResultSchema,
      raw,
      "invalid_rpc",
      "gate.decide result",
    );
    if (json) {
      writeJson(io, result);
    } else {
      const note = result.comment === undefined ? "" : ` — ${result.comment}`;
      io.stdout(`gate ${result.gateId} decided "${result.decision}"${note}\n`);
    }
    return V2_EXIT_OK;
  } catch (error) {
    return writeCommandFailure(io, json, error);
  }
}
