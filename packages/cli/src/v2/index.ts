#!/usr/bin/env node
/**
 * Argos v2 development CLI entry (not wired to the public v1 `argos` bin until Phase 18).
 *
 * Invoke with `node packages/cli/dist/v2/index.js validate <file|-> [--json]`. The entry is an
 * offline validation client: it never opens SQLite, starts a daemon or launches workers, and it
 * contains no process-spawning code.
 */

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  defaultV2CliIo,
  runValidateCommand,
  V2_EXIT_OK,
  V2_EXIT_USAGE_OR_VALIDATION,
  type V2CliIo,
} from "./validate.js";

const USAGE = [
  "argos v2 development CLI",
  "usage:",
  "  argos validate <file|-> [--json]",
  "",
].join("\n");

export async function runV2Cli(
  argv: readonly string[],
  io: V2CliIo = defaultV2CliIo,
): Promise<number> {
  const command = argv[0];
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    io.stdout(USAGE);
    return V2_EXIT_OK;
  }
  if (command === "validate") {
    return await runValidateCommand(argv.slice(1), io);
  }
  const json = argv.includes("--json");
  const error = { code: "invalid_request", message: `unknown v2 command: ${command}` };
  if (json) {
    io.stdout(`${JSON.stringify({ valid: false, ...error, errors: [error] }, null, 2)}\n`);
  } else {
    io.stderr(`argos: invalid_request: unknown v2 command: ${command}\n`);
    io.stderr(USAGE);
  }
  return V2_EXIT_USAGE_OR_VALIDATION;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(resolve(entry)) === realpathSync(self);
  } catch {
    return resolve(entry) === self;
  }
}

if (isEntryPoint()) {
  process.exitCode = await runV2Cli(process.argv.slice(2));
}
