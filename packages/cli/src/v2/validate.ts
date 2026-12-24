/**
 * `validate <file|-> [--json]` — the offline Argos v2 development validation command.
 *
 * Reads one workflow source through the bounded reader, runs the same isolated compiler/schema
 * extraction boundary the daemon uses at admission, and reports a non-private artifact summary.
 * Validation never starts a daemon, touches a v2 home, opens SQLite or executes workflow effects.
 * Exit codes: 0 valid, 2 usage/validation failure, 1 unexpected runtime failure.
 */

import type { ArtifactEnvelope } from "@thaodangspace/argos-core/v2/contracts";
import { isArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import {
  summarizeArtifact,
  validateWorkflowSource,
} from "@thaodangspace/argos-core/v2/evaluator";

import { readWorkflowSource } from "./source.js";

export type V2CliWriteResult = void | boolean | Promise<void | boolean>;

export interface V2CliIo {
  readonly stdout: (text: string) => V2CliWriteResult;
  readonly stderr: (text: string) => V2CliWriteResult;
}

/** A stalled stdout consumer is detached rather than buffering the watch stream without bound. */
export const V2_CLI_STDOUT_STALL_MS = 5_000;

let stdoutDetached = false;

/** True once the default stdout consumer failed, closed or stalled and the CLI must exit detached. */
export function isV2CliStdoutDetached(): boolean {
  return stdoutDetached;
}

function writeStdout(text: string): boolean | Promise<boolean> {
  const stream = process.stdout;
  if (stream.destroyed || !stream.writable) {
    stdoutDetached = true;
    return false;
  }
  let ok: boolean;
  try {
    ok = stream.write(text);
  } catch {
    stdoutDetached = true;
    return false;
  }
  if (ok) return true;
  return new Promise<boolean>((resolveWritten) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener("drain", onDrain);
      stream.removeListener("error", onError);
      stream.removeListener("close", onClose);
      resolveWritten(value);
    };
    const onDrain = (): void => finish(true);
    const onError = (): void => {
      stdoutDetached = true;
      finish(false);
    };
    const onClose = (): void => {
      stdoutDetached = true;
      finish(false);
    };
    const timer = setTimeout(() => {
      // Detach: a queued partial frame must not keep the CLI alive after its consumer stalled.
      stdoutDetached = true;
      const ignoreLateError = (): void => undefined;
      stream.once("error", ignoreLateError);
      try {
        stream.destroy();
      } catch {
        // Already closed.
      }
      finish(false);
    }, V2_CLI_STDOUT_STALL_MS);
    timer.unref?.();
    stream.once("drain", onDrain);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}

export const defaultV2CliIo: V2CliIo = {
  stdout: (text) => writeStdout(text),
  stderr: (text) => {
    process.stderr.write(text);
  },
};

export const V2_EXIT_OK = 0;
export const V2_EXIT_RUNTIME = 1;
export const V2_EXIT_USAGE_OR_VALIDATION = 2;
export const V2_EXIT_DAEMON = 3;
export const V2_EXIT_TIMEOUT = 4;

const VALIDATE_USAGE = "usage: argos validate <file|-> [--json]\n";

export interface ValidateCommandOptions {
  readonly cwd?: string;
  readonly stdin?: AsyncIterable<Uint8Array | string>;
  /** Optional caller-supplied validation service; the CLI entry always uses the isolated validator. */
  readonly validateWorkflow?: (source: string) => Promise<ArtifactEnvelope>;
  readonly readWorkflow?: (options: { readonly input: string; readonly cwd?: string; readonly stdin?: AsyncIterable<Uint8Array | string> }) => Promise<string>;
}

interface DiagnosticErrorRecord {
  readonly code: string;
  readonly message: string;
  readonly diagnostics?: readonly string[];
}

function diagnosticsFrom(error: unknown): readonly string[] | undefined {
  if (!isArgosV2Error(error)) return undefined;
  const details = error.details;
  if (typeof details !== "object" || details === null) return undefined;
  const raw = (details as Record<string, unknown>)["diagnostics"];
  if (!Array.isArray(raw)) return undefined;
  const diagnostics = raw.filter((entry): entry is string => typeof entry === "string");
  return diagnostics.length > 0 ? diagnostics.slice(0, 20) : undefined;
}

function errorRecord(error: unknown): DiagnosticErrorRecord {
  if (isArgosV2Error(error)) {
    const diagnostics = diagnosticsFrom(error);
    return {
      code: error.code,
      message: error.message,
      ...(diagnostics === undefined ? {} : { diagnostics }),
    };
  }
  return { code: "internal_error", message: "validation failed unexpectedly" };
}

function jsonFailure(error: unknown): Record<string, unknown> {
  const record = errorRecord(error);
  const errors = [{ ...record }];
  return {
    valid: false,
    code: record.code,
    message: record.message,
    ...(record.diagnostics === undefined ? {} : { diagnostics: record.diagnostics }),
    errors,
  };
}

function jsonSuccess(artifact: ArtifactEnvelope): Record<string, unknown> {
  const summary = summarizeArtifact(artifact);
  return {
    valid: true,
    protocol: artifact.protocol,
    version: artifact.version,
    source: summary.source,
    compiled: summary.compiled,
    inputSchema: summary.inputSchema,
    inputSchemaDigest: summary.inputSchemaDigest,
    versions: summary.versions,
  };
}

function writeFailure(io: V2CliIo, json: boolean, error: unknown): number {
  if (json) {
    io.stdout(`${JSON.stringify(jsonFailure(error), null, 2)}\n`);
    return V2_EXIT_USAGE_OR_VALIDATION;
  }
  const record = errorRecord(error);
  io.stderr(`argos: ${record.code}: ${record.message}\n`);
  for (const line of record.diagnostics ?? []) io.stderr(`  ${line}\n`);
  return record.code === "internal_error" ? V2_EXIT_RUNTIME : V2_EXIT_USAGE_OR_VALIDATION;
}

export async function runValidateCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: ValidateCommandOptions = {},
): Promise<number> {
  let json = false;
  let help = false;
  const positionals: string[] = [];
  for (const arg of argv) {
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "-") {
      positionals.push(arg);
      continue;
    }
    if (arg.startsWith("-")) {
      const error = { code: "invalid_request", message: `unknown validate option: ${arg}` };
      if (json) {
        io.stdout(`${JSON.stringify({ valid: false, ...error, errors: [error] }, null, 2)}\n`);
      } else {
        io.stderr(`argos: invalid_request: unknown validate option: ${arg}\n`);
      }
      return V2_EXIT_USAGE_OR_VALIDATION;
    }
    positionals.push(arg);
  }
  if (help) {
    io.stdout(VALIDATE_USAGE);
    return V2_EXIT_OK;
  }
  if (positionals.length !== 1) {
    if (json) {
      const entry = { code: "invalid_request", message: "validate takes exactly one source path or -" };
      io.stdout(`${JSON.stringify({ valid: false, ...entry, errors: [entry] }, null, 2)}\n`);
    } else {
      io.stderr("argos: invalid_request: validate takes exactly one source path or -\n");
      io.stderr(VALIDATE_USAGE);
    }
    return V2_EXIT_USAGE_OR_VALIDATION;
  }

  const input = positionals[0] as string;
  const read = options.readWorkflow ?? readWorkflowSource;
  const validate = options.validateWorkflow ?? validateWorkflowSource;
  try {
    const source = await read({
      input,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
    const artifact = await validate(source);
    if (json) {
      io.stdout(`${JSON.stringify(jsonSuccess(artifact), null, 2)}\n`);
    } else {
      const summary = summarizeArtifact(artifact);
      io.stdout(
        `valid  source=${summary.source.sha256}  compiled=${summary.compiled.sha256}  ` +
          `schema=${summary.inputSchemaDigest}  sdk=${summary.versions.sdk}  ` +
          `compiler=${summary.versions.compiler}  runtime=${summary.versions.runtime}\n`,
      );
    }
    return V2_EXIT_OK;
  } catch (error) {
    return writeFailure(io, json, error);
  }
}
