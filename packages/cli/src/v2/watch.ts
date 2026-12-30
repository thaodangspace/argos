/**
 * `argos watch <runId> [--after <cursor>] [--snapshot] [--jsonl]` — stream committed events.
 *
 * The watch is an authenticated daemon stream. Each line (or human line) is one validated event
 * envelope, a fresh public run snapshot when `--snapshot` is requested, or the final watch_end
 * marker. Event frames never carry prompts, arguments, schemas, source bytes or replay results;
 * resumed watchers pass the last cursor seen and reconnect strictly after it, or ask for a fresh
 * snapshot if the server reports `cursor_expired`. Errors use stderr with stable JSON codes.
 */

import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import { WatchStreamValidator, type WatchFrame } from "@thaodangspace/argos-core/v2/rpc";

import {
  defaultStreamDaemon,
  errorRecord,
  exitCodeForV2Error,
  parseCliArgs,
  parseCliBool,
  parseCliString,
  validateRunIdText,
  V2_EXIT_OK,
  type CallDaemonOptions,
  type V2CommandOptions,
} from "./output.js";
import type { V2CliIo } from "./validate.js";

const WATCH_USAGE =
  "usage: argos watch <runId> [--after <cursor>] [--snapshot] [--home <dir>] [--jsonl]\n";

function parseCursor(text: string): number {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(text)) {
    throw new ArgosV2Error("invalid_request", "--after must be a non-negative integer cursor");
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new ArgosV2Error("invalid_request", "--after is out of range");
  }
  return value;
}

function writeWatchFailure(io: V2CliIo, jsonl: boolean, error: unknown): number {
  const record = errorRecord(error);
  if (jsonl) {
    io.stderr(`${JSON.stringify(record)}\n`);
  } else {
    io.stderr(`argos: ${record.code}: ${record.message}\n`);
  }
  return exitCodeForV2Error(record.code);
}

async function writeFrame(io: V2CliIo, jsonl: boolean, frame: WatchFrame): Promise<void> {
  let text: string;
  if (jsonl) {
    text = `${JSON.stringify(frame)}\n`;
  } else if (frame.type === "event") {
    const event = frame.event;
    if (event.kind === "checkout_waiting") {
      const blocker =
        (event.blockingRunId === undefined ? "" : ` blockingRun=${event.blockingRunId}`) +
        (event.blockingAttemptId === undefined
          ? ""
          : ` blockingAttempt=${event.blockingAttemptId}`) +
        (event.blockingGeneration === undefined
          ? ""
          : ` blockingGeneration=${String(event.blockingGeneration)}`);
      text =
        `event cursor=${String(frame.cursor)} checkout_waiting operationKey=${event.operationKey} ` +
        `mode=${event.mode} reason=${event.reason} checkout=${event.checkout}${blocker}\n`;
    } else if (event.kind === "checkout_held") {
      text =
        `event cursor=${String(frame.cursor)} checkout_held operationKey=${event.operationKey} ` +
        `attempt=${event.attemptId} mode=${event.mode} generation=${String(event.generation)} ` +
        `reason=${event.reason} checkout=${event.checkout}\n`;
    } else if (event.kind === "checkout_acknowledged") {
      text =
        `event cursor=${String(frame.cursor)} checkout_acknowledged operationKey=${event.operationKey} ` +
        `attempt=${event.attemptId} mode=${event.mode} generation=${String(event.generation)} ` +
        `checkout=${event.checkout}\n`;
    } else if (
      event.kind === "operation_intent" &&
      event.command !== undefined
    ) {
      text =
        `event cursor=${String(frame.cursor)} at=${String(frame.at)} operation_intent ` +
        `command=${event.command} operationKey=${event.operationKey}\n`;
    } else if (
      (event.kind === "operation_settled" || event.kind === "operation_failed") &&
      event.command !== undefined
    ) {
      const exit =
        event.kind === "operation_settled" && event.exitCode !== undefined
          ? ` exitCode=${String(event.exitCode)}`
          : "";
      const timing =
        event.startedAt === undefined
          ? ""
          : ` startedAt=${String(event.startedAt)} durationMs=${String(event.durationMs ?? 0)}`;
      const code = event.kind === "operation_failed" ? ` code=${event.code}` : "";
      text =
        `event cursor=${String(frame.cursor)} at=${String(frame.at)} ${event.kind} ` +
        `command=${event.command} operationKey=${event.operationKey}${exit}${timing}${code}\n`;
    } else {
      const detail = frame.detail === undefined ? "" : ` detail=${JSON.stringify(frame.detail)}`;
      text = `event cursor=${String(frame.cursor)} ${event.kind}${detail}\n`;
    }
  } else if (frame.type === "snapshot") {
    const run = frame.run;
    const waiting =
      run.checkout?.requests.filter((request) => request.state === "waiting").length ?? 0;
    const held =
      run.checkout?.requests.filter((request) => request.state === "held").length ?? 0;
    const enforcement =
      run.checkout === undefined
        ? ""
        : ` enforcesReadOnly=${String(run.checkout.enforcesReadOnly)} enforcesWorktreeIsolation=${String(run.checkout.enforcesWorktreeIsolation)}`;
    text =
      `snapshot run=${run.runId} ${run.status} cursor=${String(run.cursor)} ` +
      `operations=${String(run.operations?.length ?? 0)} gates=${String(run.gates?.length ?? 0)} ` +
      `attempts=${String(run.attempts?.length ?? 0)} waiting=${String(waiting)} held=${String(held)}` +
      `${enforcement}\n`;
    for (const operation of run.operations ?? []) {
      if (operation.command === undefined) continue;
      const exit = operation.exitCode === undefined || operation.exitCode === null ? "-" : String(operation.exitCode);
      const started = operation.timing.startedAt === null ? "-" : String(operation.timing.startedAt);
      const updated = operation.timing.updatedAt === null ? "-" : String(operation.timing.updatedAt);
      text +=
        `  operation ${operation.kind} ${operation.operationKey} ${operation.status} ` +
        `command=${operation.command} exitCode=${exit} startedAt=${started} updatedAt=${updated}\n`;
    }
    for (const request of run.checkout?.requests ?? []) {
      const attempt = request.attemptId === undefined ? "-" : request.attemptId;
      const generation =
        request.generation === undefined ? "-" : String(request.generation);
      const blockers: string[] = [];
      if (request.blockingRunId !== undefined) {
        blockers.push(`blockingRun=${request.blockingRunId}`);
      }
      if (request.blockingAttemptId !== undefined) {
        blockers.push(`blockingAttempt=${request.blockingAttemptId}`);
      }
      if (request.blockingGeneration !== undefined) {
        blockers.push(`blockingGeneration=${String(request.blockingGeneration)}`);
      }
      const suffix = blockers.length === 0 ? "" : ` ${blockers.join(" ")}`;
      text +=
        `  checkout ${request.state} mode=${request.mode} reason=${request.reason} ` +
        `attempt=${attempt} generation=${generation} checkout=${request.checkout}${suffix}\n`;
    }
  } else {
    text =
      `watch_end run=${frame.runId} ${frame.status} cursor=${String(frame.cursor)} ` +
      `terminal=${String(frame.terminal)}\n`;
  }
  const written = await io.stdout(text);
  if (written === false) {
    throw new ArgosV2Error(
      "daemon_unavailable",
      "the watch output stream did not drain; the stream was detached",
    );
  }
}

export async function runWatchCommand(
  argv: readonly string[],
  io: V2CliIo,
  options: V2CommandOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv, {
    valueFlags: ["--after", "--home"],
    booleanFlags: ["--jsonl", "--snapshot"],
  });
  const jsonl = parseCliBool(parsed, "--jsonl") || argv.includes("--jsonl");
  if (parsed.help) {
    io.stdout(WATCH_USAGE);
    return V2_EXIT_OK;
  }
  if (parsed.error !== undefined) {
    return writeWatchFailure(io, jsonl, new ArgosV2Error("invalid_request", parsed.error));
  }
  if (parsed.positionals.length !== 1) {
    return writeWatchFailure(
      io,
      jsonl,
      new ArgosV2Error("invalid_request", "watch takes exactly one runId"),
    );
  }
  try {
    const runId = validateRunIdText(parsed.positionals[0] as string);
    const afterText = parseCliString(parsed, "--after");
    const after = afterText === undefined ? undefined : parseCursor(afterText);
    const snapshot = parseCliBool(parsed, "--snapshot");
    const home = parseCliString(parsed, "--home");
    const params: Record<string, unknown> = { runId };
    if (after !== undefined) params["after"] = after;
    if (snapshot) params["snapshot"] = true;
    const callOptions: CallDaemonOptions = {
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(home === undefined ? {} : { home }),
    };
    const validator = new WatchStreamValidator({
      runId,
      ...(after === undefined ? {} : { after }),
      ...(snapshot ? { snapshot: true } : {}),
    });
    let sawEnd = false;
    await (options.streamDaemon ?? defaultStreamDaemon)(
      "events.watch",
      params,
      async (raw) => {
        const frame = validator.next(raw);
        await writeFrame(io, jsonl, frame);
        if (frame.type === "watch_end") {
          sawEnd = true;
          return false;
        }
        return true;
      },
      callOptions,
    );
    if (!sawEnd) {
      throw new ArgosV2Error(
        "daemon_unavailable",
        "the watch stream ended before a terminal state; reconnect with --after <last cursor>",
      );
    }
    return V2_EXIT_OK;
  } catch (error) {
    return writeWatchFailure(io, jsonl, error);
  }
}
