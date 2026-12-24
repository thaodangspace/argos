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
    const detail = frame.detail === undefined ? "" : ` detail=${JSON.stringify(frame.detail)}`;
    text = `event cursor=${String(frame.cursor)} ${frame.event.kind}${detail}\n`;
  } else if (frame.type === "snapshot") {
    const run = frame.run;
    text =
      `snapshot run=${run.runId} ${run.status} cursor=${String(run.cursor)} ` +
      `operations=${String(run.operations?.length ?? 0)} gates=${String(run.gates?.length ?? 0)}\n`;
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
