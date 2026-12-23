/**
 * `argos daemon start|status|stop` plus the hidden internal daemon serve mode.
 *
 * `start` explicitly ensures/joins one owner through the single auto-start client; `status` and
 * `stop` are passive (they never start, spawn or create a home). The hidden `__serve` mode is the
 * detached internal daemon entry that acquires the home lock, owns SQLite and serves RPC.
 */

import { isArgosV2Error, ArgosV2Error, type V2ErrorCode } from "@thaodangspace/argos-core/v2/errors";
import {
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  DaemonStatusResultSchema,
  DaemonStopResultSchema,
  daemonCallOnce,
  daemonProbe,
  monotonicNowMs,
  parseStrictResult,
  resolveDaemonHomePath,
} from "@thaodangspace/argos-core/v2/rpc";
import { startDaemonOwner } from "@thaodangspace/argos-core/v2/daemon";

import { ensureV2Daemon } from "./connect.js";
import {
  V2_EXIT_DAEMON,
  V2_EXIT_OK,
  V2_EXIT_RUNTIME,
  V2_EXIT_USAGE_OR_VALIDATION,
  type V2CliIo,
} from "./validate.js";

export interface V2CliRuntimeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly passiveTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
}

const DAEMON_USAGE = [
  "usage:",
  "  argos daemon start [--home <dir>] [--json]",
  "  argos daemon status [--home <dir>] [--json]",
  "  argos daemon stop [--home <dir>] [--json]",
  "",
].join("\n");

const INTERNAL_SERVE_USAGE = "usage: argos daemon __serve --home <dir>\n";

interface ParsedDaemonArgs {
  readonly subcommand?: string;
  readonly json: boolean;
  readonly help: boolean;
  readonly home?: string;
  readonly error?: string;
}

function parseDaemonArgs(argv: readonly string[]): ParsedDaemonArgs {
  const first = argv[0];
  if (first === undefined) return { json: false, help: true };
  if (first === "--help" || first === "-h") return { json: false, help: true };
  if (first.startsWith("-")) {
    return { json: false, help: false, error: `unknown daemon option: ${first}` };
  }
  let json = false;
  let help = false;
  let home: string | undefined;
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--home") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        return { subcommand: first, json, help: false, error: "--home requires a path value" };
      }
      home = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--home=")) {
      const value = arg.slice("--home=".length);
      if (value.length === 0) {
        return { subcommand: first, json, help: false, error: "--home requires a path value" };
      }
      home = value;
      continue;
    }
    if (arg.startsWith("-")) {
      return { subcommand: first, json, help: false, error: `unknown daemon option: ${arg}` };
    }
    return { subcommand: first, json, help: false, error: `unexpected argument: ${arg}` };
  }
  return { subcommand: first, json, help, ...(home === undefined ? {} : { home }) };
}

function parseInternalArgs(argv: readonly string[]): { readonly home?: string; readonly error?: string } {
  let home: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--home") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        return { error: "--home requires a path value" };
      }
      home = value;
      index += 1;
      continue;
    }
    if (arg === "--help" || arg === "-h") return {};
    return { error: `unknown internal daemon option: ${arg}` };
  }
  return home === undefined ? { error: "--home is required" } : { home };
}

function emitJson(io: V2CliIo, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function exitCodeFor(code: V2ErrorCode): number {
  switch (code) {
    case "home_invalid":
    case "home_not_owned":
    case "home_permissions":
    case "invalid_request":
    case "invalid_params":
      return V2_EXIT_USAGE_OR_VALIDATION;
    case "internal_error":
      return V2_EXIT_RUNTIME;
    default:
      return V2_EXIT_DAEMON;
  }
}

function writeError(io: V2CliIo, json: boolean, error: unknown): number {
  const record = isArgosV2Error(error)
    ? {
        code: error.code,
        message: error.message,
        ...(error.runId === undefined ? {} : { runId: error.runId }),
      }
    : { code: "internal_error", message: "the daemon command failed" };
  if (json) {
    emitJson(io, record);
  } else {
    io.stderr(`argos: ${record.code}: ${record.message}\n`);
  }
  return exitCodeFor(record.code as V2ErrorCode);
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForStop(
  home: string,
  options: V2CliRuntimeOptions,
  stopped: { readonly pid: number; readonly instanceId: string },
): Promise<void> {
  const timeoutMs = options.stopTimeoutMs ?? 10_000;
  const deadline = monotonicNowMs() + timeoutMs;
  const sameProcess = stopped.pid === process.pid;
  for (;;) {
    let probe;
    try {
      probe = await daemonProbe({
        ...(options.env === undefined ? {} : { env: options.env }),
        home,
        deadlineMs: Math.min(deadline, monotonicNowMs() + 250),
      });
    } catch {
      probe = { kind: "retry" as const, code: "probe_failed", message: "daemon probe failed" };
    }
    if (probe.kind === "ready") {
      // Another owner may replace the stopped one immediately; that still proves the original
      // owner (pid + instance) is gone and is not an error for the acknowledged stop.
      if (probe.hello.pid !== stopped.pid || probe.hello.instanceId !== stopped.instanceId) return;
    } else if (probe.kind === "absent") {
      if (sameProcess || !pidAlive(stopped.pid)) return;
    } else if (!sameProcess && !pidAlive(stopped.pid)) {
      // The original process is dead; a stale/fatal/restarting endpoint is no longer it.
      return;
    }
    if (monotonicNowMs() >= deadline) {
      throw new ArgosV2Error(
        "daemon_unavailable",
        `the daemon accepted stop but did not finish shutting down within ${String(timeoutMs)} ms`,
      );
    }
    await sleep(20);
  }
}

async function runStart(
  parsed: ParsedDaemonArgs,
  io: V2CliIo,
  options: V2CliRuntimeOptions,
): Promise<number> {
  const ensured = await ensureV2Daemon({
    ...(parsed.home === undefined ? {} : { home: parsed.home }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  const output = {
    running: true,
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    home: ensured.hello.home,
    pid: ensured.hello.pid,
    instanceId: ensured.hello.instanceId,
    startedAt: ensured.hello.startedAt,
    ready: ensured.hello.ready,
    draining: ensured.hello.draining,
    startedCandidate: ensured.startedCandidate,
    waitedMs: ensured.waitedMs,
  };
  if (parsed.json) emitJson(io, output);
  else io.stdout(`argos v2 daemon running pid=${String(output.pid)} home=${output.home}\n`);
  return V2_EXIT_OK;
}

async function runStatus(
  parsed: ParsedDaemonArgs,
  io: V2CliIo,
  options: V2CliRuntimeOptions,
): Promise<number> {
  const homePath = resolveDaemonHomePath({
    ...(parsed.home === undefined ? {} : { home: parsed.home }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  const attempt = await daemonCallOnce(
    {
      home: homePath,
      ...(options.env === undefined ? {} : { env: options.env }),
      timeoutMs: options.passiveTimeoutMs ?? 1_000,
    },
    "daemon.status",
    {},
  );
  if (attempt.kind === "absent") {
    if (parsed.json) {
      emitJson(io, {
        running: false,
        protocol: V2_PROTOCOL_MAJOR,
        version: V2_CONTRACT_VERSION,
        home: homePath,
      });
    } else {
      io.stdout(`argos v2 daemon not running (${homePath})\n`);
    }
    return V2_EXIT_OK;
  }
  if (attempt.kind === "fatal") throw new ArgosV2Error(attempt.code, attempt.message);
  if (attempt.kind === "rpc_error") {
    throw new ArgosV2Error(
      attempt.error.code,
      attempt.error.message,
      attempt.error.runId === undefined ? {} : { runId: attempt.error.runId },
    );
  }
  if (attempt.kind === "retry") {
    throw new ArgosV2Error("daemon_unavailable", `the daemon status probe failed: ${attempt.code}`);
  }
  const status = parseStrictResult(
    DaemonStatusResultSchema,
    attempt.result,
    "invalid_rpc",
    "daemon status result",
  );
  const output = {
    running: true,
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    ...status,
  };
  if (parsed.json) emitJson(io, output);
  else {
    io.stdout(
      `argos v2 daemon running pid=${String(status.pid)} home=${status.home} ` +
        `clients=${String(status.clients)} activeWork=${String(status.activeWork)}\n`,
    );
  }
  return V2_EXIT_OK;
}

async function runStop(
  parsed: ParsedDaemonArgs,
  io: V2CliIo,
  options: V2CliRuntimeOptions,
): Promise<number> {
  const homePath = resolveDaemonHomePath({
    ...(parsed.home === undefined ? {} : { home: parsed.home }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  const attempt = await daemonCallOnce(
    {
      home: homePath,
      ...(options.env === undefined ? {} : { env: options.env }),
      timeoutMs: options.passiveTimeoutMs ?? 1_000,
    },
    "daemon.stop",
    {},
  );
  if (attempt.kind === "absent") {
    if (parsed.json) {
      emitJson(io, {
        running: false,
        stopped: false,
        protocol: V2_PROTOCOL_MAJOR,
        version: V2_CONTRACT_VERSION,
        home: homePath,
      });
    } else {
      io.stdout(`argos v2 daemon not running (${homePath})\n`);
    }
    return V2_EXIT_OK;
  }
  if (attempt.kind === "fatal") throw new ArgosV2Error(attempt.code, attempt.message);
  if (attempt.kind === "rpc_error") {
    throw new ArgosV2Error(
      attempt.error.code,
      attempt.error.message,
      attempt.error.runId === undefined ? {} : { runId: attempt.error.runId },
    );
  }
  if (attempt.kind === "retry") {
    throw new ArgosV2Error("daemon_unavailable", `the daemon stop request failed: ${attempt.code}`);
  }
  const stopped = parseStrictResult(
    DaemonStopResultSchema,
    attempt.result,
    "invalid_rpc",
    "daemon stop result",
  );
  await waitForStop(attempt.hello.home, options, stopped);
  const output = {
    running: false,
    stopped: true,
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    home: attempt.hello.home,
    pid: stopped.pid,
    instanceId: stopped.instanceId,
  };
  if (parsed.json) emitJson(io, output);
  else io.stdout(`argos v2 daemon stopped (${output.home})\n`);
  return V2_EXIT_OK;
}

async function runInternalServe(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CliRuntimeOptions,
): Promise<number> {
  const parsed = parseInternalArgs(argv);
  if (parsed.error !== undefined || parsed.home === undefined) {
    io.stderr(`argos: invalid_request: ${parsed.error ?? "--home is required"}\n`);
    if (argv.includes("--help") || argv.includes("-h")) io.stderr(INTERNAL_SERVE_USAGE);
    return V2_EXIT_USAGE_OR_VALIDATION;
  }
  const result = await startDaemonOwner({
    home: parsed.home,
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  if (result.kind === "busy") return V2_EXIT_OK;
  if (result.kind === "refused") {
    io.stderr(`argos: ${result.error.code}: ${result.error.message}\n`);
    return V2_EXIT_USAGE_OR_VALIDATION;
  }
  const owner = result.owner;
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void owner.stop();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await owner.closed;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
  return V2_EXIT_OK;
}

export async function runDaemonCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CliRuntimeOptions = {},
): Promise<number> {
  if (argv[0] === "__serve") {
    return await runInternalServe(argv.slice(1), io, options);
  }
  const parsed = parseDaemonArgs(argv);
  if (parsed.help) {
    io.stdout(DAEMON_USAGE);
    return V2_EXIT_OK;
  }
  if (parsed.error !== undefined || parsed.subcommand === undefined) {
    const entry = { code: "invalid_request", message: parsed.error ?? "a daemon subcommand is required" };
    if (parsed.json) emitJson(io, entry);
    else {
      io.stderr(`argos: ${entry.code}: ${entry.message}\n`);
      io.stderr(DAEMON_USAGE);
    }
    return V2_EXIT_USAGE_OR_VALIDATION;
  }
  try {
    switch (parsed.subcommand) {
      case "start":
        return await runStart(parsed, io, options);
      case "status":
        return await runStatus(parsed, io, options);
      case "stop":
        return await runStop(parsed, io, options);
      default: {
        const message = `unknown daemon subcommand: ${parsed.subcommand}`;
        if (parsed.json) emitJson(io, { code: "invalid_request", message });
        else {
          io.stderr(`argos: invalid_request: ${message}\n`);
          io.stderr(DAEMON_USAGE);
        }
        return V2_EXIT_USAGE_OR_VALIDATION;
      }
    }
  } catch (error) {
    return writeError(io, parsed.json, error);
  }
}
