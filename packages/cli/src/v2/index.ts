#!/usr/bin/env node
/**
 * Argos v2 CLI command dispatcher. The public executable is `packages/cli/dist/index.js`
 * (`argos`), which delegates here; tests import `runV2Cli` directly.
 *
 * Invoke `argos validate <file|-> [--json]`, `run`, `ls`, `status`, `cancel`, `resume`, `wait`,
 * `watch`, `gates`, `decide`, `checkout acknowledge`, or `daemon start|status|stop [--json]`.
 *
 * `validate` is offline: it never opens SQLite, starts a daemon or launches workers. The daemon
 * command is loaded dynamically so validation keeps the durable/daemon modules out of its graph.
 */

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  defaultV2CliIo,
  isV2CliStdoutDetached,
  runValidateCommand,
  V2_EXIT_OK,
  V2_EXIT_USAGE_OR_VALIDATION,
  type V2CliIo,
} from "./validate.js";

const USAGE = [
  "argos — durable TypeScript workflows for agents",
  "usage:",
  "  argos validate <file|-> [--json]",
  "  argos run <file|-> [--input-json <json>] [--request-id <id>] [--continue-from <runId>] [--home <dir>] [--json]",
  "  argos ls [--home <dir>] [--json]",
  "  argos status <runId> [--home <dir>] [--json]",
  "  argos cancel <runId> [--home <dir>] [--json]",
  "  argos resume <runId> [--home <dir>] [--json]",
  "  argos wait <runId> --timeout <duration> [--until terminal|gate-or-terminal] [--home <dir>] [--json]",
  "  argos watch <runId> [--after <cursor>] [--snapshot] [--home <dir>] [--jsonl]",
  "  argos gates [--home <dir>] [--json]",
  "  argos decide <runId> <gateId> <decision> [--comment <text>] [--request-id <id>] [--home <dir>] [--json]",
  "  argos checkout acknowledge --run <id> --attempt <id> --generation <n> --checkout <opaque-id> [--home <dir>] [--json]",
  "  argos daemon start|status|stop [--home <dir>] [--json]",
  "",
].join("\n");

export async function runV2Cli(
  argv: readonly string[],
  io: V2CliIo = defaultV2CliIo,
  runtime: { readonly env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const command = argv[0];
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    io.stdout(USAGE);
    return V2_EXIT_OK;
  }
  if (command === "validate") {
    return await runValidateCommand(argv.slice(1), io);
  }
  const commandOptions = runtime.env === undefined ? {} : { env: runtime.env };
  if (command === "run") {
    const { runRunCommand } = await import("./run.js");
    return await runRunCommand(argv.slice(1), io, commandOptions);
  }
  if (command === "ls") {
    const { runLsCommand } = await import("./inspect.js");
    return await runLsCommand(argv.slice(1), io, commandOptions);
  }
  if (command === "status") {
    const { runStatusCommand } = await import("./inspect.js");
    return await runStatusCommand(argv.slice(1), io, commandOptions);
  }
  if (command === "cancel") {
    const { runCancelCommand } = await import("./control.js");
    return await runCancelCommand(argv.slice(1), io, commandOptions);
  }
  if (command === "resume") {
    const { runResumeCommand } = await import("./control.js");
    return await runResumeCommand(argv.slice(1), io, commandOptions);
  }
  if (command === "wait") {
    const { runWaitCommand } = await import("./wait.js");
    return await runWaitCommand(argv.slice(1), io, commandOptions);
  }
  if (command === "watch") {
    const { runWatchCommand } = await import("./watch.js");
    return await runWatchCommand(argv.slice(1), io, commandOptions);
  }
  if (command === "gates") {
    const { runGatesCommand } = await import("./gates.js");
    return await runGatesCommand(argv.slice(1), io, commandOptions);
  }
  if (command === "decide") {
    const { runDecideCommand } = await import("./gates.js");
    return await runDecideCommand(argv.slice(1), io, commandOptions);
  }
  if (command === "checkout") {
    const { runCheckoutCommand } = await import("./checkout.js");
    return await runCheckoutCommand(argv.slice(1), io, commandOptions);
  }
  if (command === "daemon") {
    const { runDaemonCommand } = await import("./daemon.js");
    return await runDaemonCommand(argv.slice(1), io, runtime);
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
  const code = await runV2Cli(process.argv.slice(2));
  process.exitCode = code;
  if (isV2CliStdoutDetached()) {
    // The stdout consumer stalled or closed; a pending partial write must not keep the CLI alive.
    process.exit(code);
  }
}
