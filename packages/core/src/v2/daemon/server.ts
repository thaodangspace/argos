/**
 * Argos v2 private Unix-socket daemon server.
 *
 * Each connection must complete the mutual `daemon.hello` challenge/response (protocol major,
 * home identity, fresh nonces and direction-bound HMAC proofs) before any method is processed; no
 * reusable token crosses the socket. Requests and responses use strict bounded frames from
 * `rpc/protocol.ts`. Connections and pending frames are capped, reads are backpressured, and
 * handshake/write deadlines bound stalled peers. Disconnecting a client never cancels accepted
 * work; a drain rejects new work while already accepted requests finish, and `daemon.stop` closes
 * storage only after the response is flushed.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, renameSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

import { validateRpcRequestEnvelope, type RpcRequestEnvelope } from "../contracts.js";
import { ArgosV2Error, isArgosV2Error, type V2ErrorCode } from "../errors.js";
import type { V2HomeIdentity } from "../home.js";
import {
  captureDaemonSocketIdentity,
  type DaemonPaths,
} from "../platform/socket.js";
import {
  DaemonHelloChallengeResultSchema,
  DaemonHelloParamsSchema,
  DaemonHelloProofParamsSchema,
  DaemonStatusParamsSchema,
  DaemonStatusResultSchema,
  DaemonStopParamsSchema,
  DaemonStopResultSchema,
  RpcFrameDecoder,
  RunListParamsSchema,
  RunListResultSchema,
  RunStatusParamsSchema,
  RunStatusResultSchema,
  RunSubmitParamsSchema,
  RunSubmitResultSchema,
  V2_WORK_METHODS,
  buildRpcErrorResponse,
  buildRpcSuccessResponse,
  encodeRpcWireFrame,
  isV2ErrorCodeName,
  parseStrictResult,
  rpcErrorPayload,
  type DaemonHelloResult,
  type DaemonStatusResult,
  type DaemonStopResult,
  type RunInfo,
} from "../rpc/protocol.js";
import type { DaemonAuth, DaemonPendingHello } from "./auth.js";
import type { DaemonClock, DaemonLifecycle } from "./lifecycle.js";
import type { V2DaemonHost } from "./owner.js";

export const V2_DAEMON_MAX_CONNECTIONS = 32;
export const V2_DAEMON_MAX_PENDING_REQUESTS = 32;
export const V2_DAEMON_HANDSHAKE_TIMEOUT_MS = 5_000;
export const V2_DAEMON_WRITE_TIMEOUT_MS = 5_000;

const IDENTIFIER_MAX = 128;

export interface DaemonServerOptions {
  readonly home: V2HomeIdentity;
  readonly paths: DaemonPaths;
  readonly host: V2DaemonHost;
  readonly auth: DaemonAuth;
  readonly lifecycle: DaemonLifecycle;
  readonly clock: DaemonClock;
  readonly instanceId: string;
  readonly startedAt: number;
  readonly onStopRequested: () => void;
}

export interface DaemonServerRuntime {
  readonly socketPath: string;
  readonly socketIdentity: string;
  readonly pid: number;
  close(): Promise<void>;
}

function isValidIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= IDENTIFIER_MAX &&
    !value.includes("\0")
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function writeEnvelope(socket: Socket, envelope: unknown): Promise<boolean> {
  if (socket.destroyed || !socket.writable) return Promise.resolve(false);
  let frame: Uint8Array;
  try {
    frame = encodeRpcWireFrame(envelope);
  } catch (error) {
    const id =
      isPlainObject(envelope) && isValidIdentifier(envelope["id"]) ? envelope["id"] : "invalid";
    const code: V2ErrorCode =
      isArgosV2Error(error) && isV2ErrorCodeName(error.code) ? error.code : "frame_too_large";
    const fallback = buildRpcErrorResponse(id, {
      code,
      message: "the daemon response exceeds the approved frame cap",
    });
    frame = encodeRpcWireFrame(fallback);
  }
  return new Promise<boolean>((resolveWritten) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("close", onClose);
      socket.off("error", onError);
      resolveWritten(ok);
    };
    const onClose = (): void => finish(false);
    const onError = (): void => finish(false);
    const timer = setTimeout(() => {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
      finish(false);
    }, V2_DAEMON_WRITE_TIMEOUT_MS);
    timer.unref();
    socket.once("close", onClose);
    socket.once("error", onError);
    try {
      socket.write(Buffer.from(frame), (error?: Error | null) => {
        finish(error === undefined || error === null);
      });
    } catch {
      finish(false);
    }
  });
}

function sendError(
  socket: Socket,
  id: string,
  code: V2ErrorCode,
  message: string,
): Promise<boolean> {
  return writeEnvelope(socket, buildRpcErrorResponse(id, { code, message: message.slice(0, 500) }));
}

export async function listenDaemonServer(options: DaemonServerOptions): Promise<DaemonServerRuntime> {
  const {
    home,
    paths,
    host,
    auth,
    lifecycle,
    clock,
    instanceId,
    startedAt,
    onStopRequested,
  } = options;
  const sockets = new Set<Socket>();
  let closed = false;

  const server: Server = createServer((socket) => {
    socket.on("error", () => {
      // Peer resets are isolated; the owner, storage and metadata stay untouched.
    });
    if (closed || sockets.size >= V2_DAEMON_MAX_CONNECTIONS) {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
      return;
    }
    sockets.add(socket);
    const detachClient = lifecycle.attachClient();
    let detached = false;
    let authenticated = false;
    let pendingHello: DaemonPendingHello | undefined;
    let framingFailed = false;
    const decoder = new RpcFrameDecoder();
    const queue: unknown[] = [];
    let pumping = false;
    let paused = false;
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;

    const clearHandshakeTimer = (): void => {
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer);
        handshakeTimer = undefined;
      }
    };

    const finishSocket = (): void => {
      if (detached) return;
      detached = true;
      detachClient();
    };
    const destroy = (): void => {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    };
    const failConnection = async (id: string, code: V2ErrorCode, message: string): Promise<void> => {
      if (framingFailed) {
        destroy();
        return;
      }
      framingFailed = true;
      queue.length = 0;
      clearHandshakeTimer();
      try {
        await sendError(socket, id, code, message);
      } finally {
        destroy();
      }
    };

    handshakeTimer = setTimeout(() => {
      handshakeTimer = undefined;
      if (!authenticated) {
        framingFailed = true;
        queue.length = 0;
        destroy();
      }
    }, V2_DAEMON_HANDSHAKE_TIMEOUT_MS);
    handshakeTimer.unref();

    socket.on("close", () => {
      clearHandshakeTimer();
      pendingHello = undefined;
      queue.length = 0;
      finishSocket();
      sockets.delete(socket);
    });

    const handleRequest = async (request: RpcRequestEnvelope): Promise<void> => {
      if (!authenticated) {
        if (request.method !== "daemon.hello") {
          await failConnection(
            request.id,
            "unauthorized",
            "the daemon handshake must complete before any method",
          );
          return;
        }
        if (pendingHello === undefined) {
          let params;
          try {
            params = parseStrictResult(
              DaemonHelloParamsSchema,
              request.params,
              "invalid_params",
              "hello params",
            );
          } catch {
            await failConnection(
              request.id,
              "invalid_params",
              "the daemon handshake parameters are invalid",
            );
            return;
          }
          let created: ReturnType<DaemonAuth["createChallenge"]>;
          try {
            created = auth.createChallenge(params);
          } catch (error) {
            const code =
              isArgosV2Error(error) && isV2ErrorCodeName(error.code) ? error.code : "unauthorized";
            await failConnection(request.id, code, "the daemon handshake was refused");
            return;
          }
          let challenge;
          try {
            challenge = parseStrictResult(
              DaemonHelloChallengeResultSchema,
              created.challenge,
              "internal_error",
              "daemon hello challenge",
            );
          } catch {
            await failConnection(request.id, "internal_error", "the daemon challenge failed");
            return;
          }
          pendingHello = created.pending;
          await writeEnvelope(socket, buildRpcSuccessResponse(request.id, challenge));
          return;
        }
        let proof;
        try {
          proof = parseStrictResult(
            DaemonHelloProofParamsSchema,
            request.params,
            "invalid_params",
            "hello proof params",
          );
        } catch {
          await failConnection(
            request.id,
            "invalid_params",
            "the daemon handshake proof parameters are invalid",
          );
          return;
        }
        try {
          auth.verifyClientProof(proof, pendingHello);
        } catch (error) {
          const code =
            isArgosV2Error(error) && isV2ErrorCodeName(error.code) ? error.code : "unauthorized";
          await failConnection(request.id, code, "the daemon handshake proof was refused");
          return;
        }
        authenticated = true;
        pendingHello = undefined;
        clearHandshakeTimer();
        const hello: DaemonHelloResult = {
          home: home.realPath,
          homeIdentity: home.identity,
          pid: process.pid,
          instanceId,
          startedAt,
          ready: lifecycle.ready,
          draining: lifecycle.draining,
        };
        await writeEnvelope(socket, buildRpcSuccessResponse(request.id, hello));
        return;
      }

      if (request.method === "daemon.hello") {
        await sendError(
          socket,
          request.id,
          "method_not_allowed",
          "the daemon handshake is already complete",
        );
        return;
      }

      let finish: (() => void) | undefined;
      let stopRequested = false;
      try {
        finish = lifecycle.beginRequest({ work: V2_WORK_METHODS.has(request.method) });
      } catch (error) {
        await sendError(
          socket,
          request.id,
          isArgosV2Error(error) ? error.code : "lock_unavailable",
          error instanceof Error ? error.message : "the daemon is draining",
        );
        return;
      }
      try {
        let result: unknown;
        switch (request.method) {
          case "daemon.status": {
            parseStrictResult(DaemonStatusParamsSchema, request.params, "invalid_params", "status params");
            const activeWork = await lifecycle.checkActiveWork();
            const status: DaemonStatusResult = {
              home: home.realPath,
              homeIdentity: home.identity,
              pid: process.pid,
              instanceId,
              startedAt,
              ready: lifecycle.ready,
              draining: lifecycle.draining,
              clients: lifecycle.clients,
              inFlight: lifecycle.inFlight,
              activeWork,
              idleExitMs: lifecycle.idleExitMs,
            };
            result = parseStrictResult(
              DaemonStatusResultSchema,
              status,
              "internal_error",
              "daemon status",
            );
            break;
          }
          case "daemon.stop": {
            parseStrictResult(DaemonStopParamsSchema, request.params, "invalid_params", "stop params");
            lifecycle.beginStop();
            stopRequested = true;
            const stop: DaemonStopResult = {
              stopping: true,
              pid: process.pid,
              instanceId,
            };
            result = parseStrictResult(DaemonStopResultSchema, stop, "internal_error", "daemon stop");
            break;
          }
          case "run.submit": {
            const params = parseStrictResult(
              RunSubmitParamsSchema,
              request.params,
              "invalid_params",
              "run.submit params",
            );
            const admitted = await host.admit({
              requestId: params.requestId,
              source: params.source,
              cwd: params.cwd,
              ...(params.input === undefined ? {} : { input: params.input }),
              ...(params.options === undefined ? {} : { options: params.options }),
            });
            result = parseStrictResult(RunSubmitResultSchema, admitted, "internal_error", "run.submit result");
            break;
          }
          case "run.status": {
            const params = parseStrictResult(
              RunStatusParamsSchema,
              request.params,
              "invalid_params",
              "run.status params",
            );
            const run = await host.getRun(params.runId);
            if (run === undefined) {
              throw new ArgosV2Error("run_unknown", "no run has that id", { runId: params.runId });
            }
            const info: RunInfo = {
              runId: run.runId,
              status: parseStatusName(run.status),
              createdAt: run.createdAt,
              updatedAt: run.updatedAt,
            };
            result = parseStrictResult(
              RunStatusResultSchema,
              { run: info },
              "internal_error",
              "run.status result",
            );
            break;
          }
          case "run.list": {
            parseStrictResult(RunListParamsSchema, request.params, "invalid_params", "run.list params");
            const ids = await host.listRunIds();
            const runs: RunInfo[] = [];
            for (const runId of ids) {
              const run = await host.getRun(runId);
              if (run === undefined) continue;
              runs.push({
                runId: run.runId,
                status: parseStatusName(run.status),
                createdAt: run.createdAt,
                updatedAt: run.updatedAt,
              });
            }
            runs.sort((left, right) =>
              right.createdAt !== left.createdAt
                ? right.createdAt - left.createdAt
                : left.runId.localeCompare(right.runId),
            );
            result = parseStrictResult(
              RunListResultSchema,
              { runs },
              "internal_error",
              "run.list result",
            );
            break;
          }
          default: {
            throw new ArgosV2Error(
              "method_not_allowed",
              `unsupported daemon method ${request.method}`,
            );
          }
        }
        let success: unknown;
        try {
          success = buildRpcSuccessResponse(request.id, result);
        } catch (error) {
          const payload = rpcErrorPayload(error);
          await writeEnvelope(socket, buildRpcErrorResponse(request.id, payload));
          return;
        }
        await writeEnvelope(socket, success);
      } catch (error) {
        const payload = rpcErrorPayload(error);
        await writeEnvelope(socket, buildRpcErrorResponse(request.id, payload));
      } finally {
        if (finish !== undefined) finish();
        if (stopRequested) queueMicrotask(() => onStopRequested());
      }
    };

    const handleRawFrame = async (raw: unknown): Promise<void> => {
      if (framingFailed || socket.destroyed) return;
      if (!isPlainObject(raw)) {
        await failConnection("invalid", "invalid_rpc", "RPC frame must be a JSON object");
        return;
      }
      const id = isValidIdentifier(raw["id"]) ? raw["id"] : "invalid";
      if (raw["protocol"] !== 1) {
        const code: V2ErrorCode = "protocol_incompatible";
        await failConnection(
          id,
          code,
          `expected protocol major ${String(1)}; incompatible peer refused`,
        );
        return;
      }
      if (raw["version"] !== 1) {
        await failConnection(id, "version_incompatible", `expected contract version ${String(1)}`);
        return;
      }
      if (raw["type"] !== "request") {
        await failConnection(id, "invalid_rpc", "the daemon accepts request envelopes only");
        return;
      }
      if (!isValidIdentifier(raw["id"])) {
        await failConnection("invalid", "invalid_rpc", "RPC request id must be a bounded identifier");
        return;
      }
      let request: RpcRequestEnvelope;
      try {
        request = validateRpcRequestEnvelope(raw);
      } catch (error) {
        const payload = rpcErrorPayload(error);
        await failConnection(id, payload.code, payload.message);
        return;
      }
      await handleRequest(request);
    };

    const pump = async (): Promise<void> => {
      if (pumping) return;
      pumping = true;
      try {
        while (!framingFailed && !socket.destroyed && queue.length > 0) {
          const frame = queue.shift();
          if (frame === undefined) continue;
          await handleRawFrame(frame);
        }
      } finally {
        pumping = false;
        if (!framingFailed && !socket.destroyed) {
          if (paused && queue.length < V2_DAEMON_MAX_PENDING_REQUESTS) {
            paused = false;
            socket.resume();
          }
          if (queue.length > 0) void pump();
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (framingFailed || socket.destroyed) return;
      let frames: unknown[];
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        const payload = rpcErrorPayload(error);
        void failConnection("invalid", payload.code, payload.message);
        return;
      }
      if (frames.length === 0) return;
      if (queue.length + frames.length > V2_DAEMON_MAX_PENDING_REQUESTS) {
        void failConnection(
          "invalid",
          "invalid_request",
          "too many pending requests on one connection",
        );
        return;
      }
      for (const frame of frames) queue.push(frame);
      if (queue.length >= V2_DAEMON_MAX_PENDING_REQUESTS && !paused) {
        paused = true;
        socket.pause();
      }
      void pump();
    });
  });

  // Bind on a shorter sibling name first, set 0600 and only then publish the final path.
  // Clients racing readiness never observe a partially initialised socket mode.
  const temporarySocketPath = join(paths.home, `d.${randomBytes(4).toString("hex")}`);
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(temporarySocketPath, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });
  } catch (error) {
    try {
      rmSync(temporarySocketPath, { force: true });
    } catch {
      // Nothing to clean.
    }
    throw error;
  }

  let socketIdentity: string;
  try {
    const info = lstatSync(temporarySocketPath);
    if (!info.isSocket() || info.isSymbolicLink()) {
      throw new ArgosV2Error("invalid_request", "the daemon endpoint is not a Unix socket");
    }
    chmodSync(temporarySocketPath, 0o600);
    socketIdentity = captureDaemonSocketIdentity(temporarySocketPath);
    renameSync(temporarySocketPath, paths.socketPath);
    const published = lstatSync(paths.socketPath);
    if (
      !published.isSocket() ||
      published.isSymbolicLink() ||
      captureDaemonSocketIdentity(paths.socketPath) !== socketIdentity ||
      (published.mode & 0o777) !== 0o600
    ) {
      throw new ArgosV2Error("internal_error", "the daemon endpoint could not be published privately");
    }
  } catch (error) {
    try {
      server.close();
    } catch {
      // Best effort.
    }
    for (const cleanupPath of [temporarySocketPath, paths.socketPath]) {
      try {
        const info = lstatSync(cleanupPath);
        if (info.isSocket() && !info.isSymbolicLink()) rmSync(cleanupPath, { force: true });
      } catch {
        // Nothing to clean.
      }
    }
    throw error;
  }
  // Late server-level errors must not crash the owner; active sockets isolate their peers.
  server.on("error", () => undefined);
  return {
    socketPath: paths.socketPath,
    socketIdentity,
    pid: process.pid,
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      const closedPromise = new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
      const closeAll = (server as Server & { closeAllConnections?: () => void }).closeAllConnections;
      if (typeof closeAll === "function") {
        try {
          closeAll.call(server);
        } catch {
          // Best effort.
        }
      }
      for (const socket of [...sockets]) {
        try {
          socket.destroy();
        } catch {
          // Already gone.
        }
      }
      sockets.clear();
      await closedPromise;
    },
  };
}

function parseStatusName(status: string): RunInfo["status"] {
  const parsed = RunStatusResultSchema.shape.run.shape.status.safeParse(status);
  if (!parsed.success) {
    throw new ArgosV2Error("internal_error", "the stored run status is not a v2 status");
  }
  return parsed.data;
}
