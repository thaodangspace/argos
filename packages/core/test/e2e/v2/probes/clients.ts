/**
 * Argos v2 Phase 4 E2E-only cold-start client probe.
 *
 * Self-contained (no relative imports) so Node 26 can execute it directly as a client process; the
 * test file also imports the exported helpers in-process. A cold client validates the home, tries
 * the private home-bound socket, spawns a detached candidate owner on absence, joins a racing
 * winner and bounds readiness at 10 s. It never puts the token on argv and never logs it.
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PROTOCOL_MAJOR = 1;
export const MAX_FRAME_BYTES = 1024 * 1024;
export const READINESS_TIMEOUT_MS = 10_000;
export const OWNER_SOCKET_FILE = "owner.sock";
export const OWNER_TOKEN_FILE = "token";

export interface ClientPaths {
  readonly home: string;
  readonly socketPath: string;
  readonly tokenPath: string;
}

export function clientPaths(home: string): ClientPaths {
  const base = resolve(home);
  return {
    home: base,
    socketPath: join(base, OWNER_SOCKET_FILE),
    tokenPath: join(base, OWNER_TOKEN_FILE),
  };
}

export function maxSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === "darwin" ? 103 : 107;
}

interface PreparedHome {
  readonly ok: true;
  readonly paths: ClientPaths;
}

interface HomeError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

function prepareHome(home: string, platform: NodeJS.Platform = process.platform): PreparedHome | HomeError {
  if (!isAbsolute(home) || home.includes("\0")) {
    return { ok: false, code: "home_invalid", message: "the v2 home must be an absolute NUL-free path" };
  }
  const pre = clientPaths(home);
  const preLength = Buffer.byteLength(pre.socketPath, "utf8");
  const limit = maxSocketPathBytes(platform);
  if (preLength > limit) {
    return {
      ok: false,
      code: "socket_path_too_long",
      message: `socket path is ${String(preLength)} bytes; the platform limit is ${String(limit)} bytes`,
    };
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = lstatSync(home);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return { ok: false, code: "home_invalid", message: "the v2 home must be a real directory" };
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && stat.uid !== uid) {
    return { ok: false, code: "home_not_owned", message: "the v2 home is not owned by the current user" };
  }
  if ((stat.mode & 0o077) !== 0) {
    return { ok: false, code: "home_permissions", message: "the v2 home must not be accessible to group or others" };
  }
  const realHome = realpathSync(home);
  const paths = clientPaths(realHome);
  const realLength = Buffer.byteLength(paths.socketPath, "utf8");
  if (realLength > limit) {
    return {
      ok: false,
      code: "socket_path_too_long",
      message: `socket path is ${String(realLength)} bytes; the platform limit is ${String(limit)} bytes`,
    };
  }
  return { ok: true, paths };
}

function encodeFrame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function errorText(error: unknown): { readonly code: string; readonly message: string } {
  if (error !== null && typeof error === "object") {
    const record = error as { code?: unknown; message?: unknown };
    if (typeof record.code === "string") {
      return { code: record.code, message: typeof record.message === "string" ? record.message : record.code };
    }
  }
  if (error instanceof Error) return { code: "client_error", message: error.message };
  return { code: "client_error", message: "unknown client error" };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface Channel {
  write(value: unknown): void;
  readFrame(timeoutMs: number): Promise<unknown>;
  close(): void;
}

function openChannel(socketPath: string, timeoutMs: number): Promise<Channel> {
  return new Promise((resolveChannel, rejectChannel) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;
    let buffer = Buffer.alloc(0);
    const frames: unknown[] = [];
    const waiters: Array<{
      readonly resolve: (value: unknown) => void;
      readonly reject: (error: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }> = [];
    const failWaiters = (error: Error): void => {
      while (waiters.length > 0) {
        const waiter = waiters.shift();
        if (waiter !== undefined) {
          clearTimeout(waiter.timer);
          waiter.reject(error);
        }
      }
    };
    const finishFail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      const info = errorText(error);
      const failure = new Error(info.message) as Error & { code?: string };
      failure.code = info.code;
      failWaiters(failure);
      rejectChannel(failure);
    };
    const connectTimer = setTimeout(() => {
      const timeout = new Error("socket connect timed out") as Error & { code?: string };
      timeout.code = "ETIMEDOUT";
      finishFail(timeout);
    }, timeoutMs);
    socket.once("error", (error) => {
      finishFail(error);
    });
    socket.once("close", () => {
      if (!settled) {
        const closed = new Error("socket closed before connect") as Error & { code?: string };
        closed.code = "ECONNCLOSED";
        finishFail(closed);
      } else {
        const closed = new Error("socket closed") as Error & { code?: string };
        closed.code = "ECONNCLOSED";
        failWaiters(closed);
      }
    });
    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      const parseFrames = (): void => {
        for (;;) {
          if (buffer.length < 4) return;
          const length = buffer.readUInt32BE(0);
          if (length === 0 || length > MAX_FRAME_BYTES) {
            const error = new Error("invalid response frame length") as Error & { code?: string };
            error.code = "frame_too_large";
            socket.destroy();
            failWaiters(error);
            return;
          }
          if (buffer.length < 4 + length) return;
          const payload = buffer.subarray(4, 4 + length);
          buffer = buffer.subarray(4 + length);
          let parsed: unknown;
          try {
            parsed = JSON.parse(payload.toString("utf8"));
          } catch {
            const error = new Error("response frame was not JSON") as Error & { code?: string };
            error.code = "malformed_response";
            socket.destroy();
            failWaiters(error);
            return;
          }
          const waiter = waiters.shift();
          if (waiter !== undefined) {
            clearTimeout(waiter.timer);
            waiter.resolve(parsed);
          } else {
            frames.push(parsed);
          }
        }
      };
      socket.on("data", (chunk: Buffer) => {
        if (buffer.length + chunk.length > MAX_FRAME_BYTES + 4) {
          const error = new Error("response frame exceeded the cap") as Error & { code?: string };
          error.code = "frame_too_large";
          socket.destroy();
          failWaiters(error);
          return;
        }
        buffer = Buffer.concat([buffer, chunk]);
        parseFrames();
      });
      resolveChannel({
        write(value) {
          const frame = encodeFrame(value);
          if (frame.length - 4 > MAX_FRAME_BYTES) throw new Error("request frame exceeds the cap");
          socket.write(frame);
        },
        readFrame(readTimeoutMs) {
          const existing = frames.shift();
          if (existing !== undefined) return Promise.resolve(existing);
          return new Promise<unknown>((resolveRead, rejectRead) => {
            const timer = setTimeout(() => {
              const index = waiters.findIndex((waiter) => waiter.resolve === resolveRead);
              if (index >= 0) waiters.splice(index, 1);
              const timeout = new Error("response timed out") as Error & { code?: string };
              timeout.code = "ETIMEDOUT";
              rejectRead(timeout);
            }, readTimeoutMs);
            waiters.push({ resolve: resolveRead, reject: rejectRead, timer });
          });
        },
        close() {
          socket.destroy();
        },
      });
    });
  });
}

function monotonicNowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

type TokenRead =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly code: "token_missing" | "token_invalid"; readonly message: string };

function readToken(paths: ClientPaths, override?: string): TokenRead {
  if (override !== undefined) return { ok: true, token: override };
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(paths.tokenPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { ok: false, code: "token_missing", message: "the home token is not available yet" };
    }
    return { ok: false, code: "token_invalid", message: `the home token could not be inspected (${code ?? "error"})` };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, code: "token_invalid", message: "the home token must be a regular file, not a symlink" };
  }
  let token: string;
  try {
    token = readFileSync(paths.tokenPath, "utf8").trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, code: "token_invalid", message: `the home token could not be read (${code ?? "error"})` };
  }
  if (token.length === 0) return { ok: false, code: "token_invalid", message: "the home token is empty" };
  return { ok: true, token };
}

export interface HelloOptions {
  readonly tokenOverride?: string;
  readonly homeIdentityOverride?: string;
  readonly protocolOverride?: number;
  readonly timeoutMs?: number;
}

type HelloAttempt =
  | { readonly kind: "ok"; readonly status: Record<string, unknown> }
  | { readonly kind: "retry"; readonly code: string; readonly message: string }
  | { readonly kind: "fatal"; readonly code: string; readonly message: string };

async function attemptHello(
  paths: ClientPaths,
  options: HelloOptions = {},
  deadlineMs?: number,
): Promise<HelloAttempt> {
  const remainingMs = (): number =>
    deadlineMs === undefined ? (options.timeoutMs ?? 500) : deadlineMs - monotonicNowMs();
  const tokenResult = readToken(paths, options.tokenOverride);
  if (!tokenResult.ok) {
    return {
      kind: tokenResult.code === "token_missing" ? "retry" : "fatal",
      code: tokenResult.code,
      message: tokenResult.message,
    };
  }
  let budget = remainingMs();
  if (budget <= 0) {
    return { kind: "retry", code: "ETIMEDOUT", message: "readiness deadline passed before connecting" };
  }
  let channel: Channel;
  try {
    channel = await openChannel(paths.socketPath, budget);
  } catch (error) {
    const info = errorText(error);
    const retryable = ["ENOENT", "ECONNREFUSED", "ECONNRESET", "ECONNCLOSED", "ETIMEDOUT"].includes(info.code);
    return { kind: retryable ? "retry" : "fatal", code: info.code, message: info.message };
  }
  try {
    budget = remainingMs();
    if (budget <= 0) {
      return { kind: "retry", code: "ETIMEDOUT", message: "readiness deadline passed before the handshake" };
    }
    channel.write({
      type: "hello",
      protocol: options.protocolOverride ?? PROTOCOL_MAJOR,
      home: options.homeIdentityOverride ?? paths.home,
      token: tokenResult.token,
    });
    const response = await channel.readFrame(budget);
    if (deadlineMs !== undefined && monotonicNowMs() > deadlineMs) {
      // Recheck before accepting an in-flight response that crossed the absolute deadline.
      return { kind: "retry", code: "ETIMEDOUT", message: "readiness deadline passed while the handshake response was in flight" };
    }
    if (response === null || typeof response !== "object" || Array.isArray(response)) {
      return { kind: "fatal", code: "malformed_response", message: "owner returned a non-object answer" };
    }
    const record = response as Record<string, unknown>;
    if (record["ok"] === true) return { kind: "ok", status: record };
    const error = record["error"];
    if (error !== null && typeof error === "object") {
      const errorRecord = error as Record<string, unknown>;
      const code = typeof errorRecord["code"] === "string" ? errorRecord["code"] : "owner_error";
      const message = typeof errorRecord["message"] === "string" ? errorRecord["message"] : code;
      return { kind: "fatal", code, message };
    }
    return { kind: "fatal", code: "malformed_response", message: "owner error lacked a code" };
  } catch (error) {
    const info = errorText(error);
    const retryable = ["ECONNRESET", "ECONNCLOSED", "ETIMEDOUT"].includes(info.code);
    return { kind: retryable ? "retry" : "fatal", code: info.code, message: info.message };
  } finally {
    channel.close();
  }
}

function ownerEntryPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "owner.ts");
}

function minimalSpawnEnv(home: string): NodeJS.ProcessEnv {
  const nativeAddon = process.env["ARGOS_V2_PROBE_NATIVE_ADDON"];
  return {
    HOME: home,
    TMPDIR: "/tmp",
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    NODE_NO_WARNINGS: "1",
    ...(nativeAddon === undefined || nativeAddon.length === 0
      ? {}
      : { ARGOS_V2_PROBE_NATIVE_ADDON: nativeAddon }),
  };
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolveWait) => setTimeout(resolveWait, ms));
}

export interface EnsureDaemonOptions extends HelloOptions {
  readonly readinessTimeoutMs?: number;
  readonly onCandidateSpawned?: () => void;
}

export type EnsureDaemonResult =
  | {
      readonly ok: true;
      readonly status: Record<string, unknown>;
      readonly ownerPid: number;
      readonly startedCandidate: boolean;
      readonly waitedMs: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly waitedMs: number;
    };

export async function ensureDaemon(home: string, options: EnsureDaemonOptions = {}): Promise<EnsureDaemonResult> {
  const startedAt = monotonicNowMs();
  const timeoutMs = options.readinessTimeoutMs ?? READINESS_TIMEOUT_MS;
  const deadline = startedAt + timeoutMs;
  const waitedMs = (): number => Math.max(0, Math.round(monotonicNowMs() - startedAt));
  const timedOut = (): EnsureDaemonResult => ({
    ok: false,
    code: "daemon_unavailable",
    message: `no owner became ready within ${String(timeoutMs)} ms`,
    waitedMs: waitedMs(),
  });
  const prepared = prepareHome(home);
  if (!prepared.ok) {
    return { ok: false, code: prepared.code, message: prepared.message, waitedMs: waitedMs() };
  }
  const paths = prepared.paths;
  const initial = await attemptHello(paths, options, deadline);
  if (initial.kind === "ok") {
    if (monotonicNowMs() > deadline) return timedOut();
    const pid = initial.status["pid"];
    return {
      ok: true,
      status: initial.status,
      ownerPid: typeof pid === "number" ? pid : 0,
      startedCandidate: false,
      waitedMs: waitedMs(),
    };
  }
  if (initial.kind === "fatal") {
    return { ok: false, code: initial.code, message: initial.message, waitedMs: waitedMs() };
  }
  if (monotonicNowMs() >= deadline) return timedOut();

  let candidate: ChildProcess | undefined;
  try {
    candidate = spawn(process.execPath, [ownerEntryPath(), "--home", paths.home], {
      env: minimalSpawnEnv(paths.home),
      cwd: "/tmp",
      detached: true,
      stdio: "ignore",
    });
    candidate.on("error", () => {
      // A failed candidate still leaves other racing candidates and the bounded wait below.
    });
    candidate.unref();
    options.onCandidateSpawned?.();
  } catch (error) {
    return {
      ok: false,
      code: "daemon_unavailable",
      message: `could not spawn a candidate owner: ${describeError(error)}`,
      waitedMs: waitedMs(),
    };
  }

  for (;;) {
    if (monotonicNowMs() >= deadline) return timedOut();
    const attempt = await attemptHello(paths, options, deadline);
    if (attempt.kind === "ok") {
      if (monotonicNowMs() > deadline) return timedOut();
      const pid = attempt.status["pid"];
      return {
        ok: true,
        status: attempt.status,
        ownerPid: typeof pid === "number" ? pid : 0,
        startedCandidate: true,
        waitedMs: waitedMs(),
      };
    }
    if (attempt.kind === "fatal") {
      return { ok: false, code: attempt.code, message: attempt.message, waitedMs: waitedMs() };
    }
    const remaining = deadline - monotonicNowMs();
    if (remaining <= 0) return timedOut();
    await sleep(Math.min(25, remaining));
  }
}

export interface OwnerCallOptions extends HelloOptions {}

export type OwnerCallResult =
  | { readonly ok: true; readonly response: Record<string, unknown> }
  | { readonly ok: false; readonly code: string; readonly message: string };

export async function ownerCall(
  home: string,
  request: Record<string, unknown>,
  options: OwnerCallOptions = {},
): Promise<OwnerCallResult> {
  const timeoutMs = options.timeoutMs ?? 1_000;
  const deadline = monotonicNowMs() + timeoutMs;
  const remainingMs = (): number => deadline - monotonicNowMs();
  const timedOut = (): OwnerCallResult => ({
    ok: false,
    code: "ETIMEDOUT",
    message: `owner call timed out after ${String(timeoutMs)} ms`,
  });
  const prepared = prepareHome(home);
  if (!prepared.ok) return { ok: false, code: prepared.code, message: prepared.message };
  const paths = prepared.paths;
  const tokenResult = readToken(paths, options.tokenOverride);
  if (!tokenResult.ok) {
    return { ok: false, code: tokenResult.code, message: tokenResult.message };
  }
  let budget = remainingMs();
  if (budget <= 0) return timedOut();
  let channel: Channel;
  try {
    channel = await openChannel(paths.socketPath, budget);
  } catch (error) {
    const info = errorText(error);
    return { ok: false, code: info.code, message: info.message };
  }
  try {
    budget = remainingMs();
    if (budget <= 0) return timedOut();
    channel.write({
      type: "hello",
      protocol: options.protocolOverride ?? PROTOCOL_MAJOR,
      home: options.homeIdentityOverride ?? paths.home,
      token: tokenResult.token,
    });
    const hello = await channel.readFrame(budget);
    if (hello === null || typeof hello !== "object" || Array.isArray(hello)) {
      return { ok: false, code: "malformed_response", message: "owner returned a non-object hello answer" };
    }
    const helloRecord = hello as Record<string, unknown>;
    if (helloRecord["ok"] !== true) {
      const error = helloRecord["error"];
      if (error !== null && typeof error === "object") {
        const errorRecord = error as Record<string, unknown>;
        return {
          ok: false,
          code: typeof errorRecord["code"] === "string" ? errorRecord["code"] : "owner_error",
          message: typeof errorRecord["message"] === "string" ? errorRecord["message"] : "owner refused the handshake",
        };
      }
      return { ok: false, code: "malformed_response", message: "owner refused the handshake without a code" };
    }
    budget = remainingMs();
    if (budget <= 0) return timedOut();
    channel.write(request);
    const response = await channel.readFrame(budget);
    if (response === null || typeof response !== "object" || Array.isArray(response)) {
      return { ok: false, code: "malformed_response", message: "owner returned a non-object response" };
    }
    const record = response as Record<string, unknown>;
    if (record["ok"] === true) return { ok: true, response: record };
    const error = record["error"];
    if (error !== null && typeof error === "object") {
      const errorRecord = error as Record<string, unknown>;
      return {
        ok: false,
        code: typeof errorRecord["code"] === "string" ? errorRecord["code"] : "owner_error",
        message: typeof errorRecord["message"] === "string" ? errorRecord["message"] : "owner refused the request",
      };
    }
    return { ok: false, code: "malformed_response", message: "owner error lacked a code" };
  } catch (error) {
    const info = errorText(error);
    return { ok: false, code: info.code, message: info.message };
  } finally {
    channel.close();
  }
}

interface ClientArgs {
  readonly home?: string;
  readonly scenario: string;
  readonly requestId: string;
  readonly payload: unknown;
  readonly readyBarrier: boolean;
  readonly candidateStage: boolean;
  readonly readinessTimeoutMs: number;
}

function parseArgs(argv: readonly string[]): ClientArgs {
  let home: string | undefined;
  let scenario = "ensure";
  let requestId = "req-client";
  let payload: unknown = {};
  let readyBarrier = false;
  let candidateStage = false;
  let readinessTimeoutMs = READINESS_TIMEOUT_MS;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--home") {
      home = argv[index + 1];
      index += 1;
    } else if (arg === "--scenario") {
      scenario = argv[index + 1] ?? familyDefault();
      index += 1;
    } else if (arg === "--request-id") {
      requestId = argv[index + 1] ?? requestId;
      index += 1;
    } else if (arg === "--payload-json") {
      try {
        payload = JSON.parse(argv[index + 1] ?? "{}") as unknown;
      } catch {
        payload = {};
      }
      index += 1;
    } else if (arg === "--ready-barrier") {
      readyBarrier = true;
    } else if (arg === "--candidate-stage") {
      candidateStage = true;
    } else if (arg === "--readiness-timeout-ms") {
      const parsed = Number(argv[index + 1]);
      if (Number.isFinite(parsed) && parsed > 0) readinessTimeoutMs = parsed;
      index += 1;
    }
  }
  return {
    ...(home === undefined ? {} : { home }),
    scenario,
    requestId,
    payload,
    readyBarrier,
    candidateStage,
    readinessTimeoutMs,
  };
}

function familyDefault(): string {
  return "ensure";
}

function emit(message: Record<string, unknown>, exitAfter: boolean, keepAlive: boolean): void {
  const send = (): void => {
    if (exitAfter) process.exit(0);
  };
  if (typeof process.send === "function" && process.connected === true) {
    process.send({ kind: "argos.v2.client", ...message }, () => {
      if (exitAfter) process.exit(0);
    });
  } else {
    process.stdout.write(`${JSON.stringify({ kind: "argos.v2.client", ...message })}\n`, send);
  }
  if (keepAlive) {
    // Keep the client alive until the parent kills it; no output or timer is left dangling.
    setInterval(() => {}, 1_000);
  }
}

async function waitForGo(): Promise<void> {
  if (typeof process.on !== "function") return;
  await new Promise<void>((resolveGo) => {
    const listener = (message: unknown): void => {
      if (message === null || typeof message !== "object") return;
      if ((message as Record<string, unknown>)["action"] === "go") {
        process.off("message", listener);
        resolveGo();
      }
    };
    process.on("message", listener);
  });
}

export async function runClientMain(argv: readonly string[]): Promise<void> {
  const args = parseArgs(argv);
  if (args.home === undefined) {
    emit({ stage: "result", ok: false, code: "invalid_request", message: "client requires --home" }, true, false);
    return;
  }
  if (args.readyBarrier) {
    emit({ stage: "ready" }, false, false);
    await waitForGo();
  }
  if (args.scenario === "ensure") {
    const result = await ensureDaemon(args.home, {
      readinessTimeoutMs: args.readinessTimeoutMs,
      ...(args.candidateStage
        ? {
            onCandidateSpawned: () => {
              emit({ stage: "candidate_spawned" }, false, false);
            },
          }
        : {}),
    });
    if (result.ok) {
      emit(
        {
          stage: "result",
          ok: true,
          ownerPid: result.ownerPid,
          status: result.status,
          startedCandidate: result.startedCandidate,
          elapsedMs: result.waitedMs,
        },
        true,
        false,
      );
    } else {
      emit(
        {
          stage: "result",
          ok: false,
          code: result.code,
          message: result.message,
          elapsedMs: result.waitedMs,
        },
        true,
        false,
      );
    }
    return;
  }
  const ensured = await ensureDaemon(args.home, { readinessTimeoutMs: args.readinessTimeoutMs });
  if (!ensured.ok) {
    emit({ stage: "result", ok: false, code: ensured.code, message: ensured.message }, true, false);
    return;
  }
  const admitted = await ownerCall(args.home, { op: "admit", requestId: args.requestId, payload: args.payload });
  if (!admitted.ok) {
    emit({ stage: "result", ok: false, code: admitted.code, message: admitted.message, ownerPid: ensured.ownerPid }, true, false);
    return;
  }
  const result = {
    stage: "result",
    ok: true,
    ownerPid: ensured.ownerPid,
    status: ensured.status,
    admit: { runId: admitted.response["runId"], created: admitted.response["created"] },
  };
  const keepAlive = args.scenario === "hold";
  emit(result, !keepAlive, keepAlive);
}

const isMain = ((): boolean => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return pathToFileURL(resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isMain) {
  void runClientMain(process.argv.slice(2)).then(
    () => {
      // Non-hold clients exit through emit; guard any path that returned without emitting.
      if (!process.argv.includes("hold")) {
        // Nothing else keeps the loop alive for IPC-less runs.
        if (!process.connected) process.exit(0);
      }
    },
    (error: unknown) => {
      emit(
        {
          stage: "result",
          ok: false,
          code: "client_failed",
          message: error instanceof Error ? error.message.slice(0, 300) : "client failed",
        },
        true,
        false,
      );
    },
  );
}
