#!/usr/bin/env node
/**
 * Public `argos` executable entry for the Argos v2 CLI.
 *
 * Executing this file runs the CLI; importing it (tests) only exposes {@link runV2Cli}. The
 * command implementations are lazy-loaded per command by `v2/index.ts`, so offline `validate`
 * never pulls the daemon or durable host into its process graph.
 */

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runV2Cli } from "./v2/index.js";
import {
  defaultV2CliIo,
  isV2CliStdoutDetached,
  type V2CliIo,
} from "./v2/validate.js";

/** Name of the CLI binary. */
export const CLI_NAME = "argos";

export { runV2Cli } from "./v2/index.js";
export type { V2CliIo } from "./v2/validate.js";

/**
 * True when this file is the process entry point. Both paths are realpath'd because a global
 * install (`npm link`, `npm i -g`) runs a bin symlink: `process.argv[1]` keeps the symlink path
 * while `import.meta.url` is the resolved module path, so a plain string compare never matches.
 */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(resolve(entry)) === realpathSync(self);
  } catch {
    // `argv[1]` can name a path that no longer exists; fall back to the plain comparison.
    return resolve(entry) === self;
  }
}

if (isEntryPoint()) {
  const code = await runV2Cli(process.argv.slice(2), defaultV2CliIo as V2CliIo);
  process.exitCode = code;
  if (isV2CliStdoutDetached()) {
    // The stdout consumer stalled or closed; a pending partial write must not keep the CLI alive.
    process.exit(code);
  }
}
