/**
 * Argos v2 daemon RPC client (transport only; process spawning lives in the CLI `spawn.ts`).
 *
 * The client validates the private home and bounded endpoint path, checks the existing Unix
 * socket's type, owner and private mode before reading the per-home token without following
 * symlinks, opens the private Unix socket, completes the mutual challenge/response handshake
 * (verifying the daemon before sending any proof) and then sends one strict bounded RPC request.
 * Wrong token/home/protocol or an invalid peer is fatal and never authorizes spawning or endpoint
 * replacement. One monotonic absolute deadline bounds connect, handshake and response; crossed
 * responses are never accepted.
 */

import { randomBytes } from "node:crypto";
import { lstatSync, type Stats } from "node:fs";
import { createConnection, type Socket } from "node:net";

import {
  validateRpcResponseEnvelope,
  type RpcErrorPayload,
  type RpcRequestEnvelope,
  type RpcResponseEnvelope,
} from "../contracts.js";
import { ArgosV2Error, isArgosV2Error, type V2ErrorCode } from "../errors.js";
import {
  openV2Home,
  resolveV2HomePath,
  type V2HomeIdentity,
} from "../home.js";
import type { JsonValue } from "../json.js";
import {
  daemonPaths,
  validateDaemonSocketPath,
  type DaemonPaths,
} from "../platform/socket.js";
import {
  computeDaemonProof,
  createDaemonNonce,
  readDaemonToken,
  verifyDaemonProof,
} from "../daemon/auth.js";
import {
  DaemonHelloChallengeResultSchema,
  DaemonHelloParamsSchema,
  DaemonHelloProofParamsSchema,
  DaemonHelloResultSchema,
  RpcFrameDecoder,
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  V2_WORK_METHODS,
  buildRpcRequest,
  encodeRpcWireFrame,
  isV2ErrorCodeName,
  parseStrictResult,
  type DaemonHelloChallengeResult,
  type DaemonHelloResult,
  type RpcMethod,
} from "./protocol.js";

export * from "./protocol.js";
export {
  HC_ROUTING_PATH_VARIABLES,
  HC_ROUTING_SESSION_VARIABLE,
  normalizeHcRoutingEnv,
} from "../routing.js";
export type { V2HomeIdentity } from "../home.js";
export type { DaemonPaths } from "../platform/socket.js";
export type { JsonValue } from "../json.js";

/** Approved readiness budget for a cold/racing daemon connection. */
export const V2_DAEMON_READINESS_TIMEOUT_MS = 10_000;
/** Default handshake/connect budget for a single probe when no absolute deadline is supplied. */
export const V2_DAEMON_CONNECT_TIMEOUT_MS = 1_000;
/** Default request budget for one daemon RPC attempt when no absolute deadline is supplied. */
export const V2_DAEMON_REQUEST_TIMEOUT_MS = 30_000;

export function monotonicNowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

export function createRpcRequestId(): string {
  return `rpc-${randomBytes(12).toString("hex")}`;
}

export interface DaemonClientOptions {
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
  /** Per-attempt total budget when `deadlineMs` is absent. */
  readonly timeoutMs?: number;
  /** Absolute `monotonicNowMs()` deadline shared across connect, handshake and responses. */
  readonly deadlineMs?: number;
}

export interface DaemonClientCallOptions {
  /** Reuse this RPC envelope id across a transport retry (default: fresh random id). */
  readonly id?: string;
}

export interface DaemonClientIdentity {
  readonly identity: V2HomeIdentity;
  readonly paths: DaemonPaths;
}

export type DaemonProbeResult =
  | {
      readonly kind: "ready";
      readonly hello: DaemonHelloResult;
      readonly identity: V2HomeIdentity;
      readonly paths: DaemonPaths;
    }
  | { readonly kind: "absent"; readonly code: "socket_absent"; readonly message: string }
  | { readonly kind: "retry"; readonly code: string; readonly message: string }
  | { readonly kind: "fatal"; readonly code: V2ErrorCode; readonly message: string };

export type DaemonCallAttempt =
  | {
      readonly kind: "ok";
      readonly result: JsonValue;
      readonly hello: DaemonHelloResult;
      readonly identity: V2HomeIdentity;
      readonly paths: DaemonPaths;
    }
  | {
      readonly kind: "rpc_error";
      readonly error: RpcErrorPayload;
      readonly hello: DaemonHelloResult;
      readonly identity: V2HomeIdentity;
      readonly paths: DaemonPaths;
    }
  | { readonly kind: "absent"; readonly code: "socket_absent"; readonly message: string }
  | { readonly kind: "retry"; readonly code: string; readonly message: string }
  | { readonly kind: "fatal"; readonly code: V2ErrorCode; readonly message: string };

/** Resolve the configured v2 home path lexically without touching the filesystem. */
export function resolveDaemonHomePath(
  options: { readonly home?: string; readonly env?: NodeJS.ProcessEnv } = {},
): string {
  return resolveV2HomePath({
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
}

type PrepareClientHome =
  | ({ readonly kind: "ready" } & DaemonClientIdentity)
  | { readonly kind: "absent"; readonly message: string }
  | { readonly kind: "fatal"; readonly code: V2ErrorCode; readonly message: string };

function prepareClientHome(options: DaemonClientOptions): PrepareClientHome {
  let homePath: string;
  try {
    homePath = resolveDaemonHomePath({
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.env === undefined ? {} : { env: options.env }),
    });
  } catch (error) {
    return {
      kind: "fatal",
      code: isArgosV2Error(error) ? error.code : "home_invalid",
      message: error instanceof Error ? error.message.slice(0, 300) : "invalid v2 home",
    };
  }
  try {
    lstatSync(homePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "absent", message: "the v2 home does not exist yet" };
    }
    return {
      kind: "fatal",
      code: "home_invalid",
      message: "the v2 home is not accessible",
    };
  }
  let identity: V2HomeIdentity;
  try {
    identity = openV2Home({
      home: homePath,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }),
      create: false,
    });
  } catch (error) {
    if (isArgosV2Error(error)) {
      if (error.message === "the v2 home is missing") {
        return { kind: "absent", message: "the v2 home does not exist yet" };
      }
      return { kind: "fatal", code: error.code, message: error.message.slice(0, 300) };
    }
    return { kind: "fatal", code: "home_invalid", message: "the v2 home is invalid" };
  }
  const paths = daemonPaths(identity.realPath);
  const pathCheck = validateDaemonSocketPath(paths.socketPath, process.platform);
  if (!pathCheck.ok) {
    return {
      kind: "fatal",
      code: pathCheck.code ?? "invalid_request",
      message: pathCheck.message ?? "the daemon socket path exceeds its platform bound",
    };
  }
  return { kind: "ready", identity, paths };
}

class ClientChannelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ClientChannelError";
    this.code = code;
  }
}

class ClientSocketChannel {
  readonly #socket: Socket;
  readonly #decoder = new RpcFrameDecoder();
  #frames: JsonValue[] = [];
  #decoderFailure: ClientChannelError | undefined;
  #waiter:
    | {
        readonly resolve: (value: JsonValue) => void;
        readonly reject: (error: ClientChannelError) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  #closed = false;

  constructor(socket: Socket) {
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    socket.on("error", (error) => {
      this.#fail(new ClientChannelError((error as NodeJS.ErrnoException).code ?? "ECONNRESET", "daemon socket error"));
    });
    socket.on("close", () => {
      this.#closed = true;
      this.#fail(new ClientChannelError("ECONNCLOSED", "daemon socket closed"));
    });
  }

  #onData(chunk: Buffer): void {
    let frames: JsonValue[];
    try {
      frames = this.#decoder.push(chunk);
    } catch (error) {
      const code = isArgosV2Error(error) ? error.code : "invalid_frame";
      const message = error instanceof Error ? error.message.slice(0, 300) : "invalid daemon frame";
      this.#decoderFailure = new ClientChannelError(code, message);
      this.#fail(this.#decoderFailure);
      try {
        this.#socket.destroy();
      } catch {
        // Already closed.
      }
      return;
    }
    for (const frame of frames) {
      if (this.#waiter !== undefined) {
        const waiter = this.#waiter;
        this.#waiter = undefined;
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      } else {
        this.#frames.push(frame);
      }
    }
  }

  #fail(error: ClientChannelError): void {
    if (this.#waiter !== undefined) {
      const waiter = this.#waiter;
      this.#waiter = undefined;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  write(value: unknown): void {
    if (this.#closed) throw new ClientChannelError("ECONNCLOSED", "daemon socket is closed");
    let frame: Uint8Array;
    try {
      frame = encodeRpcWireFrame(value);
    } catch (error) {
      if (isArgosV2Error(error)) throw new ClientChannelError(error.code, error.message);
      throw new ClientChannelError("invalid_frame", "request frame could not be encoded");
    }
    try {
      this.#socket.write(Buffer.from(frame));
    } catch {
      throw new ClientChannelError("ECONNCLOSED", "daemon socket write failed");
    }
  }

  readFrame(timeoutMs: number): Promise<JsonValue> {
    if (this.#decoderFailure !== undefined) return Promise.reject(this.#decoderFailure);
    const existing = this.#frames.shift();
    if (existing !== undefined) return Promise.resolve(existing);
    if (this.#closed) return Promise.reject(new ClientChannelError("ECONNCLOSED", "daemon socket closed"));
    if (timeoutMs <= 0) return Promise.reject(new ClientChannelError("ETIMEDOUT", "daemon response timed out"));
    return new Promise<JsonValue>((resolveRead, rejectRead) => {
      const timer = setTimeout(() => {
        if (this.#waiter !== undefined && this.#waiter.resolve === resolveRead) this.#waiter = undefined;
        rejectRead(new ClientChannelError("ETIMEDOUT", "timed out waiting for a daemon response"));
      }, timeoutMs);
      this.#waiter = { resolve: resolveRead, reject: rejectRead, timer };
    });
  }

  close(): void {
    this.#closed = true;
    try {
      this.#socket.destroy();
    } catch {
      // Already closed.
    }
  }
}

type OpenChannelResult =
  | { readonly kind: "open"; readonly channel: ClientSocketChannel }
  | { readonly kind: "transport_error"; readonly code: string; readonly message: string };

function remainingMs(deadlineMs: number): number {
  return deadlineMs - monotonicNowMs();
}

function openClientChannel(socketPath: string, deadlineMs: number): Promise<OpenChannelResult> {
  const budget = remainingMs(deadlineMs);
  if (budget <= 0) {
    return Promise.resolve({
      kind: "transport_error",
      code: "ETIMEDOUT",
      message: "readiness deadline passed before connecting",
    });
  }
  return new Promise<OpenChannelResult>((resolveOpen) => {
    let settled = false;
    const socket = createConnection({ path: socketPath });
    const finish = (result: OpenChannelResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result.kind !== "open") socket.destroy();
      resolveOpen(result);
    };
    const timer = setTimeout(() => {
      finish({
        kind: "transport_error",
        code: "ETIMEDOUT",
        message: "daemon socket connect timed out",
      });
    }, budget);
    socket.once("error", (error) => {
      finish({
        kind: "transport_error",
        code: (error as NodeJS.ErrnoException).code ?? "ECONNCLOSED",
        message: error.message,
      });
    });
    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOpen({ kind: "open", channel: new ClientSocketChannel(socket) });
    });
  });
}

function classifyConnectError(
  result: Extract<OpenChannelResult, { readonly kind: "transport_error" }>,
): HandshakeFailure {
  if (result.code === "ENOENT" || result.code === "ECONNREFUSED") {
    return { kind: "absent", code: "socket_absent", message: "no daemon is listening on the private endpoint" };
  }
  if (result.code === "ETIMEDOUT" || result.code === "ECONNRESET" || result.code === "ECONNCLOSED") {
    return { kind: "retry", code: result.code, message: result.message };
  }
  return { kind: "fatal", code: "daemon_unavailable", message: "the daemon endpoint could not be reached" };
}

function parseResponseEnvelope(raw: JsonValue): RpcResponseEnvelope {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ArgosV2Error("invalid_rpc", "daemon response must be a JSON object");
  }
  const record = raw as Record<string, unknown>;
  if (record["type"] !== "response") {
    throw new ArgosV2Error("invalid_rpc", "daemon response envelope type is invalid");
  }
  if (record["protocol"] !== V2_PROTOCOL_MAJOR) {
    throw new ArgosV2Error("protocol_incompatible", "daemon response uses an incompatible protocol major");
  }
  if (record["version"] !== V2_CONTRACT_VERSION) {
    throw new ArgosV2Error("version_incompatible", "daemon response uses an incompatible contract version");
  }
  try {
    return validateRpcResponseEnvelope(raw);
  } catch (error) {
    if (isArgosV2Error(error)) throw error;
    throw new ArgosV2Error("invalid_rpc", "daemon response envelope is invalid");
  }
}

function fatalFromError(error: unknown): { readonly kind: "fatal"; readonly code: V2ErrorCode; readonly message: string } {
  if (isArgosV2Error(error)) {
    return { kind: "fatal", code: error.code, message: error.message.slice(0, 300) };
  }
  return { kind: "fatal", code: "invalid_rpc", message: "the daemon response is invalid" };
}

type HandshakeFailure =
  | { readonly kind: "absent"; readonly code: "socket_absent"; readonly message: string }
  | { readonly kind: "retry"; readonly code: string; readonly message: string }
  | { readonly kind: "fatal"; readonly code: V2ErrorCode; readonly message: string };

type HandshakeResult =
  | {
      readonly kind: "ok";
      readonly hello: DaemonHelloResult;
      readonly channel: ClientSocketChannel;
      readonly identity: V2HomeIdentity;
      readonly paths: DaemonPaths;
    }
  | HandshakeFailure;

function clientEffectiveUid(expectedUid: number | undefined): number | undefined {
  if (expectedUid !== undefined) return expectedUid;
  if (typeof process.geteuid === "function") return process.geteuid();
  if (typeof process.getuid === "function") return process.getuid();
  return undefined;
}

function socketIdentityOf(stat: Pick<Stats, "dev" | "ino">): string {
  return `${String(stat.dev)}:${String(stat.ino)}`;
}

function socketPrivacyIssue(
  stat: Stats,
  expectedUid: number | undefined,
): string | undefined {
  if (stat.isSymbolicLink() || !stat.isSocket()) {
    return "the daemon endpoint exists but is not a Unix socket";
  }
  if (expectedUid !== undefined && stat.uid !== expectedUid) {
    return "the daemon endpoint is not owned by the current operator";
  }
  if ((stat.mode & 0o777) !== 0o600) {
    return "the daemon endpoint must be private mode 0600";
  }
  return undefined;
}

function genericHandshakeError(
  code: V2ErrorCode,
  message: string,
): Extract<HandshakeFailure, { readonly kind: "fatal" }> {
  return { kind: "fatal", code, message };
}

async function connectAndHandshake(
  options: DaemonClientOptions,
  deadlineMs: number,
): Promise<HandshakeResult> {
  const prepared = prepareClientHome(options);
  if (prepared.kind === "absent") {
    return { kind: "absent", code: "socket_absent", message: prepared.message };
  }
  if (prepared.kind === "fatal") return prepared;
  const { identity, paths } = prepared;

  let token: string | undefined;
  let tokenFailure: Exclude<HandshakeFailure, { readonly kind: "absent" }> | undefined;
  const loadToken = (): void => {
    try {
      token = readDaemonToken(paths, options.expectedUid);
    } catch (error) {
      if (isArgosV2Error(error)) {
        if (error.code === "token_missing") {
          tokenFailure = { kind: "retry", code: "token_missing", message: "the home token is not available yet" };
        } else {
          tokenFailure = genericHandshakeError(
            isV2ErrorCodeName(error.code) ? error.code : "token_invalid",
            "the home token is invalid",
          );
        }
      } else {
        tokenFailure = genericHandshakeError("token_invalid", "the home token could not be read");
      }
    }
  };

  let socketStat: Stats;
  try {
    socketStat = lstatSync(paths.socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      loadToken();
      if (tokenFailure !== undefined && tokenFailure.kind === "fatal") return tokenFailure;
      return { kind: "absent", code: "socket_absent", message: "the daemon endpoint does not exist" };
    }
    return genericHandshakeError("daemon_unavailable", "the daemon endpoint is not accessible");
  }
  const expectedUid = clientEffectiveUid(options.expectedUid);
  const privacyIssue = socketPrivacyIssue(socketStat, expectedUid);
  if (privacyIssue !== undefined) {
    return genericHandshakeError("daemon_unavailable", privacyIssue);
  }
  const socketIdentity = socketIdentityOf(socketStat);

  loadToken();
  if (tokenFailure !== undefined) return tokenFailure;
  if (token === undefined) {
    return genericHandshakeError("token_invalid", "the home token is unavailable");
  }

  const opened = await openClientChannel(paths.socketPath, deadlineMs);
  if (opened.kind !== "open") {
    return classifyConnectError(opened);
  }
  const channel = opened.channel;
  let keepChannel = false;
  try {
    let afterConnect: Stats;
    try {
      afterConnect = lstatSync(paths.socketPath);
    } catch {
      return genericHandshakeError("daemon_unavailable", "the daemon endpoint changed while connecting");
    }
    if (
      socketIdentityOf(afterConnect) !== socketIdentity ||
      socketPrivacyIssue(afterConnect, expectedUid) !== undefined
    ) {
      return genericHandshakeError("daemon_unavailable", "the daemon endpoint changed while connecting");
    }

    const readResponse = async (requestId: string): Promise<RpcResponseEnvelope | HandshakeFailure> => {
      const budget = remainingMs(deadlineMs);
      if (budget <= 0) {
        return { kind: "retry", code: "ETIMEDOUT", message: "deadline passed during the handshake" };
      }
      let raw: JsonValue;
      try {
        raw = await channel.readFrame(budget);
      } catch (error) {
        if (error instanceof ClientChannelError) {
          if (error.code === "ETIMEDOUT" || error.code === "ECONNRESET" || error.code === "ECONNCLOSED") {
            return { kind: "retry", code: error.code, message: "the daemon handshake was interrupted" };
          }
          return genericHandshakeError("invalid_rpc", "the daemon handshake failed");
        }
        return genericHandshakeError("invalid_rpc", "the daemon handshake failed");
      }
      if (monotonicNowMs() > deadlineMs) {
        return { kind: "retry", code: "ETIMEDOUT", message: "deadline passed during the handshake" };
      }
      let response: RpcResponseEnvelope;
      try {
        response = parseResponseEnvelope(raw);
      } catch (error) {
        const failure = fatalFromError(error);
        return genericHandshakeError(failure.code, "the daemon handshake response is invalid");
      }
      if (response.id !== requestId) {
        return genericHandshakeError("invalid_rpc", "the daemon handshake response id does not match");
      }
      if (!response.ok) {
        // Never relay an untrusted peer's diagnostic text or any credential-like content.
        return genericHandshakeError(
          isV2ErrorCodeName(response.error.code) ? response.error.code : "invalid_rpc",
          "the daemon refused the handshake",
        );
      }
      return response;
    };

    const clientNonce = createDaemonNonce();
    const challengeRequestId = createRpcRequestId();
    const challengeParams = parseStrictResult(
      DaemonHelloParamsSchema,
      { home: identity.realPath, homeIdentity: identity.identity, clientNonce },
      "invalid_request",
      "hello params",
    );
    channel.write(buildRpcRequest(challengeRequestId, "daemon.hello", challengeParams));
    const challengeResponse = await readResponse(challengeRequestId);
    if ("kind" in challengeResponse) return challengeResponse;
    if (!challengeResponse.ok) {
      return genericHandshakeError("invalid_rpc", "the daemon refused the handshake");
    }
    let challenge: DaemonHelloChallengeResult;
    try {
      challenge = parseStrictResult(
        DaemonHelloChallengeResultSchema,
        challengeResponse.result,
        "invalid_rpc",
        "daemon hello challenge",
      );
    } catch {
      return genericHandshakeError("invalid_rpc", "the daemon hello challenge is invalid");
    }
    if (challenge.home !== identity.realPath || challenge.homeIdentity !== identity.identity) {
      return genericHandshakeError("home_mismatch", "the daemon hello home does not match this client home");
    }
    const proofContext = {
      home: identity.realPath,
      homeIdentity: identity.identity,
      clientNonce,
      serverNonce: challenge.serverNonce,
    };
    const expectedServerProof = computeDaemonProof("server", token, proofContext);
    if (!verifyDaemonProof(challenge.serverProof, expectedServerProof)) {
      return genericHandshakeError("unauthorized", "the daemon handshake proof was refused");
    }

    const proofRequestId = createRpcRequestId();
    const proofParams = parseStrictResult(
      DaemonHelloProofParamsSchema,
      {
        home: identity.realPath,
        homeIdentity: identity.identity,
        clientNonce,
        serverNonce: challenge.serverNonce,
        clientProof: computeDaemonProof("client", token, proofContext),
      },
      "invalid_request",
      "hello proof params",
    );
    channel.write(buildRpcRequest(proofRequestId, "daemon.hello", proofParams));
    const helloResponse = await readResponse(proofRequestId);
    if ("kind" in helloResponse) return helloResponse;
    if (!helloResponse.ok) {
      return genericHandshakeError("invalid_rpc", "the daemon refused the handshake");
    }
    let hello: DaemonHelloResult;
    try {
      hello = parseStrictResult(
        DaemonHelloResultSchema,
        helloResponse.result,
        "invalid_rpc",
        "daemon hello result",
      );
    } catch {
      return genericHandshakeError("invalid_rpc", "the daemon hello result is invalid");
    }
    if (hello.home !== identity.realPath || hello.homeIdentity !== identity.identity) {
      return genericHandshakeError("home_mismatch", "the daemon hello home does not match this client home");
    }
    keepChannel = true;
    return { kind: "ok", hello, channel, identity, paths };
  } catch (error) {
    if (error instanceof ClientChannelError) {
      if (error.code === "ETIMEDOUT" || error.code === "ECONNRESET" || error.code === "ECONNCLOSED") {
        return { kind: "retry", code: error.code, message: "the daemon handshake was interrupted" };
      }
      if (isV2ErrorCodeName(error.code)) {
        return genericHandshakeError(error.code, "the daemon handshake failed");
      }
      return genericHandshakeError("invalid_rpc", "the daemon handshake failed");
    }
    if (isArgosV2Error(error)) {
      return genericHandshakeError(error.code, "the daemon handshake failed");
    }
    return genericHandshakeError("invalid_rpc", "the daemon handshake failed");
  } finally {
    if (!keepChannel) channel.close();
  }
}

/**
 * Probe the endpoint without starting anything. `ready` closes the probe connection; `absent`
 * is confirmed no listener; `retry` means the owner is still starting; `fatal` covers wrong
 * token/home/protocol, invalid peers and malformed responses (never a reason to spawn).
 */
export async function daemonProbe(options: DaemonClientOptions = {}): Promise<DaemonProbeResult> {
  const deadlineMs = options.deadlineMs ?? monotonicNowMs() + (options.timeoutMs ?? V2_DAEMON_CONNECT_TIMEOUT_MS);
  const handshake = await connectAndHandshake(options, deadlineMs);
  if (handshake.kind !== "ok") return handshake;
  try {
    if (monotonicNowMs() > deadlineMs) {
      return { kind: "retry", code: "ETIMEDOUT", message: "readiness deadline passed after the handshake" };
    }
    if (!handshake.hello.ready || handshake.hello.draining) {
      return { kind: "retry", code: "daemon_unavailable", message: "the daemon is not ready yet" };
    }
    return {
      kind: "ready",
      hello: handshake.hello,
      identity: handshake.identity,
      paths: handshake.paths,
    };
  } finally {
    handshake.channel.close();
  }
}

/**
 * Perform one authenticated request on a fresh connection. Transport failures are returned as
 * `absent`/`retry` (the caller reuses the same request id on retry); daemon refusals are returned
 * as `rpc_error`; wrong token/home/protocol or malformed peers are `fatal`.
 */
export async function daemonCallOnce(
  options: DaemonClientOptions,
  method: RpcMethod,
  params: unknown,
  callOptions: DaemonClientCallOptions = {},
): Promise<DaemonCallAttempt> {
  const deadlineMs = options.deadlineMs ?? monotonicNowMs() + (options.timeoutMs ?? V2_DAEMON_REQUEST_TIMEOUT_MS);
  const requestId = callOptions.id ?? createRpcRequestId();
  let request: RpcRequestEnvelope;
  try {
    request = buildRpcRequest(requestId, method, params);
  } catch (error) {
    return fatalFromError(error);
  }
  const handshake = await connectAndHandshake(options, deadlineMs);
  if (handshake.kind !== "ok") return handshake;
  const channel = handshake.channel;
  try {
    if (V2_WORK_METHODS.has(method) && (!handshake.hello.ready || handshake.hello.draining)) {
      return { kind: "retry", code: "daemon_unavailable", message: "the daemon is not ready for new work" };
    }
    channel.write(request);
    const budget = remainingMs(deadlineMs);
    if (budget <= 0) {
      return { kind: "retry", code: "ETIMEDOUT", message: "deadline passed before sending the request" };
    }
    const raw = await channel.readFrame(budget);
    if (monotonicNowMs() > deadlineMs) {
      return {
        kind: "retry",
        code: "ETIMEDOUT",
        message: "deadline passed while the daemon response was in flight",
      };
    }
    let response: RpcResponseEnvelope;
    try {
      response = parseResponseEnvelope(raw);
    } catch (error) {
      return fatalFromError(error);
    }
    if (response.id !== requestId) {
      return { kind: "fatal", code: "invalid_rpc", message: "daemon response id does not match the request" };
    }
    if (!response.ok) {
      return {
        kind: "rpc_error",
        error: response.error,
        hello: handshake.hello,
        identity: handshake.identity,
        paths: handshake.paths,
      };
    }
    return {
      kind: "ok",
      result: response.result,
      hello: handshake.hello,
      identity: handshake.identity,
      paths: handshake.paths,
    };
  } catch (error) {
    if (error instanceof ClientChannelError) {
      if (error.code === "ETIMEDOUT" || error.code === "ECONNRESET" || error.code === "ECONNCLOSED" || error.code === "EPIPE") {
        return { kind: "retry", code: error.code, message: error.message };
      }
      if (isV2ErrorCodeName(error.code)) {
        return { kind: "fatal", code: error.code, message: error.message.slice(0, 300) };
      }
      return { kind: "fatal", code: "invalid_rpc", message: error.message.slice(0, 300) };
    }
    return fatalFromError(error);
  } finally {
    channel.close();
  }
}
