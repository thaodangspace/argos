/**
 * `argos checkout acknowledge --run <id> --attempt <id> --generation <n> --checkout <opaque-id>`
 *
 * Authenticated explicit operator acknowledgement of a held checkout after inspecting the actual
 * checkout. Arguments are bounded locally and the daemon re-validates the current held owner,
 * generation, checkout reference and verified termination in one durable transaction. No path,
 * prompt, diff or result crosses this command boundary.
 */

import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import { OPERATION_KEY_LIMIT } from "@thaodangspace/argos-core/v2/contracts";
import {
  CheckoutAcknowledgeResultSchema,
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

const CHECKOUT_USAGE = [
  "usage:",
  "  argos checkout acknowledge --run <id> --attempt <id> --generation <n> --checkout <opaque-id> [--home <dir>] [--json]",
  "",
].join("\n");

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

function parseGeneration(text: string): number {
  if (!/^[1-9][0-9]*$/u.test(text)) {
    throw new ArgosV2Error("invalid_request", "--generation must be a positive integer");
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new ArgosV2Error("invalid_request", "--generation is out of range");
  }
  return value;
}

function validateAttemptText(value: string): string {
  if (value.length === 0 || value.length > OPERATION_KEY_LIMIT || value.includes("\0")) {
    throw new ArgosV2Error(
      "invalid_request",
      `--attempt must be 1..${String(OPERATION_KEY_LIMIT)} NUL-free characters`,
    );
  }
  return value;
}

function validateCheckoutRef(value: string): string {
  if (!/^[0-9a-f]{64}$/u.test(value)) {
    throw new ArgosV2Error("invalid_request", "--checkout must be a bounded opaque checkout reference");
  }
  return value;
}

export async function runCheckoutCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv, {
    valueFlags: ["--run", "--attempt", "--generation", "--checkout", "--home"],
    booleanFlags: ["--json"],
  });
  const json = parseCliBool(parsed, "--json") || argv.includes("--json");
  if (parsed.help) {
    io.stdout(CHECKOUT_USAGE);
    return V2_EXIT_OK;
  }
  if (parsed.error !== undefined) {
    return writeCommandFailure(io, json, new ArgosV2Error("invalid_request", parsed.error));
  }
  if (parsed.positionals.length !== 1 || parsed.positionals[0] !== "acknowledge") {
    return writeCommandFailure(
      io,
      json,
      new ArgosV2Error("invalid_request", "checkout supports only the acknowledge subcommand"),
    );
  }
  try {
    const runText = parseCliString(parsed, "--run");
    const attemptText = parseCliString(parsed, "--attempt");
    const generationText = parseCliString(parsed, "--generation");
    const checkoutText = parseCliString(parsed, "--checkout");
    if (
      runText === undefined ||
      attemptText === undefined ||
      generationText === undefined ||
      checkoutText === undefined
    ) {
      throw new ArgosV2Error(
        "invalid_request",
        "checkout acknowledge requires --run, --attempt, --generation and --checkout",
      );
    }
    const runId = validateRunIdText(runText);
    const attempt = validateAttemptText(attemptText);
    const generation = parseGeneration(generationText);
    const checkout = validateCheckoutRef(checkoutText);
    const raw = await (options.callDaemon ?? defaultCallDaemon)(
      "checkout.acknowledge",
      { runId, attempt, generation, checkout },
      callOptionsFor(parsed, options),
    );
    const result = parseStrictResult(
      CheckoutAcknowledgeResultSchema,
      raw,
      "invalid_rpc",
      "checkout.acknowledge result",
    );
    if (json) {
      writeJson(io, result);
    } else {
      io.stdout(
        `checkout acknowledged run=${result.runId} attempt=${result.attempt} ` +
          `generation=${String(result.generation)} checkout=${result.checkout} mode=${result.mode} ` +
          `at=${String(result.acknowledgedAt)}\n`,
      );
    }
    return V2_EXIT_OK;
  } catch (error) {
    return writeCommandFailure(io, json, error);
  }
}
