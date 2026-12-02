/**
 * The production {@link RexPort} over a Rex server's WebSocket control connection (FR4–FR8).
 *
 * **This is the only module under `src/rex` allowed to import `node:http`/`node:https`**, and it
 * imports no other transport primitive. The upgrade is issued with Node's own HTTP client
 * (`request({ socketPath | host, port })`), whose `upgrade` event hands back the raw socket, so the
 * Unix socket / named pipe / TCP / TLS cases share one code path and Argos needs no `ws` package
 * (spec "WebSocket by hand, not a dependency").
 *
 * `node:net` is deliberately **not** imported: `test/hc/isolation.test.ts` asserts that
 * `src/hc/client.ts` is the only `node:net` user in the package, and the socket an HTTP upgrade
 * hands back is the same one `net.connect` would have made.
 *
 * Wire contract (verified against Rex `0.1.0-preview.25`, api_revision 24, `GET /api/control`,
 * subprotocol `rex.control.v1`):
 *
 * - One WebSocket, text messages only. Every message is one JSON object; the server's first is
 *   `welcome`, then one `response` per request (by `id`) plus unprompted `event`s, which v1 ignores
 *   because every step poll asks for what it needs.
 * - The client must send `hello` within 5 s of the upgrade (it is sent immediately after the
 *   handshake), and every frame it sends is masked (RFC 6455 §5.3).
 * - A server frame is never masked, may be fragmented, and `max_message_bytes` from the welcome
 *   bounds both directions (the client enforces `min(own cap, advertised)`).
 * - The server pings every 120 s and closes with 1001 after three unanswered ones; a ping is
 *   answered with a pong that echoes its payload.
 * - `id` correlation is by string, several requests may be in flight, and a server may answer out
 *   of order, so responses are matched to their own call and nothing else.
 * - A closed connection rejects every pending call with `executor_unreachable` (503) and is then
 *   forgotten: the next call reconnects and handshakes again. There is no background reconnect
 *   loop — Argos owns retry pacing (a step parks, a launch fails), exactly as with `hc`.
 *
 * Endpoint resolution follows FR4 and is unit-testable without a socket:
 *
 * | # | Source                | Value                                                      |
 * |---|-----------------------|------------------------------------------------------------|
 * | 1 | `endpoint`/`server`   | the client option, verbatim                                |
 * | 2 | `ARGOS_REX_SERVER`    | `unix://`, `npipe://`, `tcp://`, `http://`, `https://`     |
 * | 3 | `REX_SERVER`          | the same forms (`rex`'s own variable, for its terminals)   |
 * | 4 | the platform default  | macOS application support, Linux runtime dir, Windows pipe |
 *
 * Nothing here spawns a process and nothing reads Rex' configuration or state files: an endpoint
 * that cannot be resolved is `executor_unreachable`, never a crash and never a guess. A malformed
 * *value* is refused too — Argos does not silently reinterpret a typo as a different transport.
 */

import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";

import {
  REX_API_REVISION_MAX,
  REX_API_REVISION_MIN,
  REX_BLOCK_METHODS,
  REX_CONTROL_PATH,
  REX_DEFAULT_MAX_MESSAGE_BYTES,
  REX_DEFAULT_TIMEOUT_MS,
  REX_PROTOCOL,
  RexCallError,
  RexTransportError,
  RexUnavailableError,
  type RexBlock,
  type RexBlockMethodInput,
  type RexCloseBlockResult,
  type RexCreateSessionInput,
  type RexFormat,
  type RexFormatInput,
  type RexHello,
  type RexNewBlockInput,
  type RexNewBlockResult,
  type RexPort,
  type RexProcess,
  type RexProcessInfo,
  type RexProgramStatus,
  type RexProgramStatusRecord,
  type RexServerStatus,
  type RexServerVersion,
  type RexSession,
  type RexSessionAttach,
  type RexSessionCreated,
  type RexWriteResult,
} from "./port.js";

/** The RFC 6455 handshake GUID (mixed into `Sec-WebSocket-Accept`). */
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Longest socket reason suffix taken from an error (`ECONNREFUSED`, `ENOENT`, …). */
const SOCKET_REASON_LIMIT = 120;

/** The named pipe a stock Windows Rex server listens on, when nothing else is configured. */
export const REX_WINDOWS_PIPE_PATH = "\\\\.\\pipe\\rex";

/** The default macOS socket path, under the account's application support directory. */
const MACOS_SOCKET_DIR = ["Library", "Application Support", "Rex"] as const;

// ------------------------------------------------------------------ endpoint resolution

/** Which resolution step produced the endpoint (`option` is the programmatic override). */
export type RexEndpointSource = "option" | "argos_env" | "rex_env" | "platform";

/**
 * A resolved control endpoint. `unix` and `npipe` are the local forms; `tcp` with `tls: false` is
 * `tcp://`/`http://`, with `tls: true` is `https://`.
 */
export type RexEndpoint =
  | {
      readonly kind: "unix";
      readonly path: string;
      readonly source: RexEndpointSource;
    }
  | {
      readonly kind: "npipe";
      readonly path: string;
      readonly source: RexEndpointSource;
    }
  | {
      readonly kind: "tcp";
      readonly host: string;
      readonly port: number;
      readonly tls: boolean;
      readonly source: RexEndpointSource;
    };

export interface RexResolveOptions {
  /** Environment to read (`ARGOS_REX_SERVER`, `REX_SERVER`, `XDG_RUNTIME_DIR`); default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Home directory for the macOS default; defaults to `os.homedir()`. */
  readonly home?: string;
  /** Platform gate for the default endpoint; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /**
   * Effective uid for the Linux `/run/user` fallback; defaults to `process.getuid()`. Pass `null`
   * to simulate a platform with no uid (the one case with no resolvable default).
   */
  readonly uid?: number | null;
  /** Explicit endpoint, above every environment variable (tests and `argos serve`). */
  readonly endpoint?: string;
}

/** The schemes an operator (or the platform default) may name. */
const REX_ENDPOINT_SCHEMES: readonly string[] = ["unix", "npipe", "tcp", "http", "https"];

function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/**
 * Percent-decode one component of a configured endpoint. `REX_SERVER`, as Rex itself sets it in its
 * terminals, is a URL (`unix:///Users/…/Application%20Support/rex/server.sock`), so a component has
 * to be decoded exactly once. A malformed escape is kept verbatim rather than refused: a literal
 * `%` is a legal character in a socket path.
 */
function decodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** One short, stable rendition of an endpoint for messages (a path or `host:port`; no secrets). */
export function rexEndpointLabel(endpoint: RexEndpoint): string {
  switch (endpoint.kind) {
    case "unix":
      return `unix ${endpoint.path}`;
    case "npipe":
      return `npipe ${endpoint.path}`;
    case "tcp":
      return `${endpoint.tls ? "https" : "tcp"} ${endpoint.host}:${String(endpoint.port)}`;
  }
}

function unusableEndpoint(value: string, why: string): RexTransportError {
  return new RexTransportError(
    `the rex endpoint ${JSON.stringify(value)} is not usable: ${why}; ` +
      `use unix://<path>, npipe://<name>, tcp://<host>:<port>, http://<host>:<port>, or ` +
      `https://<host>:<port>`,
    { endpoint: value.slice(0, SOCKET_REASON_LIMIT) },
  );
}

function parsePort(value: string, fallback: number | undefined): number {
  if (value.length === 0) {
    if (fallback !== undefined) return fallback;
    throw new Error("a port is required");
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`port ${JSON.stringify(value)} is not a number from 1 to 65535`);
  }
  return port;
}

/** Split `host:port` (IPv6 in brackets allowed). Returns the host and the port text. */
function splitHostPort(value: string): { host: string; port: string } {
  const lastColon = value.lastIndexOf(":");
  if (lastColon < 0) return { host: value, port: "" };
  const host = value.slice(0, lastColon);
  if (host.includes(":") && !(host.startsWith("[") && host.endsWith("]"))) {
    // A bare IPv6 literal has to be bracketed, or the port cannot be told from the address.
    throw new Error("bracket an IPv6 address, as in [::1]:7676");
  }
  return { host: host.replace(/^\[|\]$/g, ""), port: value.slice(lastColon + 1) };
}

/**
 * Parse one configured endpoint. Every accepted form is explicit (FR4); an unknown scheme or an
 * unusable value is `executor_unreachable` naming what was accepted.
 */
export function parseRexEndpoint(value: string, source: RexEndpointSource): RexEndpoint {
  const raw = value.trim();
  const separator = raw.indexOf("://");
  if (separator < 0) throw unusableEndpoint(raw, "it has no scheme");
  const scheme = raw.slice(0, separator).trim().toLowerCase();
  const rest = raw.slice(separator + 3).trim();
  if (!REX_ENDPOINT_SCHEMES.includes(scheme)) {
    throw unusableEndpoint(raw, `${JSON.stringify(scheme)} is not a known scheme`);
  }
  if (rest.length === 0) throw unusableEndpoint(raw, "it names nothing after the scheme");

  if (scheme === "unix") {
    // unix:///var/run/rex.sock → "/var/run/rex.sock"; Rex' own REX_SERVER is percent-encoded.
    const path = decodeComponent(rest);
    if (!path.startsWith("/")) throw unusableEndpoint(raw, "the socket path is not absolute");
    if (path.includes("\0")) throw unusableEndpoint(raw, "the socket path contains a NUL byte");
    return { kind: "unix", path, source };
  }

  if (scheme === "npipe") {
    // Accept the three spellings an operator may paste: `rex`, `//./pipe/rex`, and the full path.
    const name = decodeComponent(rest).replace(/^\/+/, "");
    const path = name.startsWith("./pipe/")
      ? `\\\\.\\pipe\\${name.slice("./pipe/".length)}`
      : name.startsWith("\\\\.\\pipe\\")
        ? name
        : `\\\\.\\pipe\\${name}`;
    if (path.length === "\\\\.\\pipe\\".length) {
      throw unusableEndpoint(raw, "the pipe has no name");
    }
    return { kind: "npipe", path, source };
  }

  // tcp, http, https: an authority, and never a path (the control path is fixed).
  if (rest.includes("/") || rest.includes("?")) {
    throw unusableEndpoint(raw, "the control path /api/control is fixed, so no path may be given");
  }
  let host: string;
  let port: number;
  try {
    const split = splitHostPort(rest);
    host = decodeComponent(split.host);
    port = parsePort(split.port, scheme === "https" ? 443 : scheme === "http" ? 80 : undefined);
  } catch (cause) {
    throw unusableEndpoint(raw, cause instanceof Error ? cause.message : "it cannot be parsed");
  }
  if (host.length === 0) throw unusableEndpoint(raw, "it names no host");
  return { kind: "tcp", host, port, tls: scheme === "https", source };
}

/** The platform's default endpoint (FR4): macOS application support, Windows pipe, Linux runtime dir. */
function platformEndpoint(
  platform: NodeJS.Platform,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  uid: number | undefined,
): RexEndpoint {
  if (platform === "darwin") {
    return { kind: "unix", path: join(home, ...MACOS_SOCKET_DIR, "server.sock"), source: "platform" };
  }
  if (platform === "win32") {
    return { kind: "npipe", path: REX_WINDOWS_PIPE_PATH, source: "platform" };
  }
  const runtimeDir = clean(env["XDG_RUNTIME_DIR"]);
  if (runtimeDir !== undefined) {
    return { kind: "unix", path: join(runtimeDir, "rex", "server.sock"), source: "platform" };
  }
  if (uid !== undefined) {
    return {
      kind: "unix",
      path: join("/run", "user", String(uid), "rex", "server.sock"),
      source: "platform",
    };
  }
  throw new RexTransportError(
    `the rex endpoint is unset and ${platform} has no default without XDG_RUNTIME_DIR or a uid; ` +
      "set ARGOS_REX_SERVER",
  );
}

/**
 * FR4's endpoint chain: the client option, then `ARGOS_REX_SERVER`, then `REX_SERVER`, then the
 * platform default. Every input is injectable, so the matrix is unit-tested without a socket.
 */
export function resolveRexEndpoint(options: RexResolveOptions = {}): RexEndpoint {
  const env = options.env ?? process.env;
  const explicit = clean(options.endpoint) ?? clean(env["ARGOS_REX_SERVER"]);
  if (explicit !== undefined) {
    const source: RexEndpointSource =
      clean(options.endpoint) !== undefined ? "option" : "argos_env";
    return parseRexEndpoint(explicit, source);
  }
  const fromRex = clean(env["REX_SERVER"]);
  if (fromRex !== undefined) return parseRexEndpoint(fromRex, "rex_env");

  const platform = options.platform ?? process.platform;
  const uid =
    options.uid === null
      ? undefined
      : (options.uid ?? (platform === "win32" ? undefined : process.getuid?.()));
  return platformEndpoint(platform, options.home ?? homedir(), env, uid);
}

// ------------------------------------------------------------------ client

export interface RexClientOptions {
  /** Explicit endpoint (`unix://`, `npipe://`, `tcp://`, `http://`, `https://`); wins over the env. */
  readonly endpoint?: string;
  /** Alias for {@link RexClientOptions.endpoint}; `endpoint` wins when both are given. */
  readonly server?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  /** Passed straight to {@link RexResolveOptions.uid} (`null` means "there is no uid"). */
  readonly uid?: number | null;
  /** Per-call timeout; default {@link REX_DEFAULT_TIMEOUT_MS}. A timeout is not retried here. */
  readonly timeoutMs?: number;
  /** This client's own message ceiling; the welcome's smaller value wins. */
  readonly maxMessageBytes?: number;
}

/** `RexPort` plus the lifecycle and diagnostics `argos serve` uses. */
export interface RexClient extends RexPort {
  /** The resolved endpoint, for messages and diagnostics. */
  readonly endpoint: RexEndpoint;
  /** A short label for the endpoint, such as `tcp 127.0.0.1:7676`. */
  readonly server: string;
  /** The highest `seq` seen on the current connection (monotonic; resets on reconnect). */
  readonly seq: number;
  /**
   * One raw control request (FR6) — the call every typed method above goes through. Callers that
   * need a farther deadline than the client default pass `timeoutMs` here.
   */
  request<T = unknown>(
    method: string,
    payload?: unknown,
    options?: { readonly timeoutMs?: number },
  ): Promise<T>;
  /** End the connection and reject every pending call with `executor_unreachable`. Idempotent. */
  close(): Promise<void>;
}

interface PendingCall {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/** The in-flight handshake: the welcome resolves it, a close or a bad revision rejects it. */
interface Handshake {
  readonly resolve: (value: RexHello) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/** A short reason for a socket failure: the errno code, never a payload. */
function socketReason(cause: unknown): string {
  if (typeof cause === "object" && cause !== null) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  if (cause instanceof Error && cause.name.length > 0) return cause.name;
  return "unknown";
}

function asRecord(value: unknown, method: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new RexTransportError(`rex ${method} returned a result that is not a JSON object`);
  }
  return value;
}

/**
 * FR6: the frame cap a welcome advertises.
 *
 * An absent `limits` block, an absent field, and a non-finite or non-positive value all mean "no
 * limit from the server", which is bounded by Argos' own {@link REX_DEFAULT_MAX_MESSAGE_BYTES} —
 * never by `0`, which would refuse every frame the server itself sends.
 */
function messageLimit(value: unknown): number {
  const limit = numberOr(value, REX_DEFAULT_MAX_MESSAGE_BYTES);
  return limit > 0 ? limit : REX_DEFAULT_MAX_MESSAGE_BYTES;
}

function toHello(value: Record<string, unknown>): RexHello {
  const limits = isRecord(value["limits"]) ? value["limits"] : {};
  const client = isRecord(value["client"]) ? value["client"] : undefined;
  return {
    protocol: stringOr(value["protocol"], ""),
    api_revision: numberOr(value["api_revision"], 0),
    api_server_revision: numberOr(value["api_server_revision"], 0),
    limits: { max_message_bytes: messageLimit(limits["max_message_bytes"]) },
    client:
      client === undefined
        ? null
        : { id: stringOr(client["id"], ""), resumed: booleanOr(client["resumed"], false) },
  };
}

/**
 * FR5's gate: a welcome that is not this protocol, or whose negotiation landed outside
 * {@link REX_API_REVISION_MIN}..{@link REX_API_REVISION_MAX}, is `executor_unavailable` with both
 * sides named. `api_revision` is left out (or 0) by a server that shares no revision with us, so it
 * is reported as 0 rather than guessed.
 */
function helloProblem(hello: RexHello): RexUnavailableError | undefined {
  if (hello.protocol !== REX_PROTOCOL) {
    return new RexUnavailableError(
      `the rex server speaks protocol ${JSON.stringify(hello.protocol || "none")}, ` +
        `argos needs ${REX_PROTOCOL}`,
      { serverProtocol: hello.protocol },
    );
  }
  if (hello.api_revision < REX_API_REVISION_MIN || hello.api_revision > REX_API_REVISION_MAX) {
    return new RexUnavailableError(
      `the rex server api_revision ${String(hello.api_revision)} is outside the range argos ` +
        `supports (api_revision ${String(REX_API_REVISION_MIN)}-${String(REX_API_REVISION_MAX)})`,
      { serverRevision: hello.api_revision, serverProtocol: hello.protocol },
    );
  }
  return undefined;
}

function toBlock(value: unknown, method: string): RexBlock {
  const raw = asRecord(value, method);
  const blockId = raw["block_id"];
  if (typeof blockId !== "string" || blockId.length === 0) {
    throw new RexTransportError(`rex ${method} returned a block without an id`);
  }
  return {
    block_id: blockId,
    label: stringOr(raw["label"], ""),
    creator_name: stringOr(raw["creator_name"], ""),
    flavor: stringOr(raw["flavor"], ""),
    host_id: nullableString(raw["host_id"]),
    // "Treat a value you don't know as detached."
    placement: raw["placement"] === "placed" ? "placed" : "detached",
    window_id: nullableString(raw["window_id"]),
    owner: nullableString(raw["owner"]),
  };
}

function toProgramStatusRecord(value: unknown): RexProgramStatusRecord {
  const raw = isRecord(value) ? value : {};
  return {
    id: nullableString(raw["id"]),
    state: stringOr(raw["state"], ""),
    kind: nullableString(raw["kind"]),
    progress: nullableNumber(raw["progress"]),
    app: nullableString(raw["app"]),
    effective_app: nullableString(raw["effective_app"]),
    title: nullableString(raw["title"]),
    msg: nullableString(raw["msg"]),
    updated_at: stringOr(raw["updated_at"], ""),
  };
}

function toProcessInfo(value: unknown): RexProcessInfo | null {
  if (!isRecord(value)) return null;
  return {
    pid: numberOr(value["pid"], 0),
    user_id: numberOr(value["user_id"], 0),
    user: nullableString(value["user"]),
    name: stringOr(value["name"], ""),
    path: nullableString(value["path"]),
    script: nullableString(value["script"]),
    cwd: nullableString(value["cwd"]),
    argv0: nullableString(value["argv0"]),
  };
}

/** Encode one masked client frame (FIN set, text/pong/close opcode). */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | length;
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const mask = randomBytes(4);
  const masked = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    masked[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
  }
  return Buffer.concat([header, mask, masked]);
}

/** The two bytes of a close frame with a status code and no reason text. */
function closePayload(code: number): Buffer {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code, 0);
  return payload;
}

/**
 * Build the production port. Nothing connects at construction time, so `argos serve` never depends
 * on a live server; the first call opens the socket and completes the handshake.
 */
export function createRexClient(options: RexClientOptions = {}): RexClient {
  const endpoint = resolveRexEndpoint({
    ...(options.endpoint === undefined && options.server === undefined
      ? {}
      : { endpoint: options.endpoint ?? options.server }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.uid === undefined ? {} : { uid: options.uid }),
  });
  const label = rexEndpointLabel(endpoint);
  const timeoutMs = options.timeoutMs ?? REX_DEFAULT_TIMEOUT_MS;
  const clientCap = options.maxMessageBytes ?? REX_DEFAULT_MAX_MESSAGE_BYTES;

  const pending = new Map<string, PendingCall>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let socket: Duplex | undefined;
  let connecting: Promise<Duplex> | undefined;
  let handshaking: Handshake | undefined;
  let welcome: RexHello | undefined;
  let cap = clientCap;
  let buffer: Buffer = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  let fragmenting = false;
  let nextId = 1;
  let lastSeq = 0;
  let closed = false;

  function transportError(message: string, cause?: unknown): RexTransportError {
    return new RexTransportError(message, {
      ...(cause === undefined ? {} : { cause }),
      endpoint: label,
    });
  }

  function resetConnection(): void {
    socket = undefined;
    buffer = Buffer.alloc(0);
    fragments = [];
    fragmentBytes = 0;
    fragmenting = false;
    welcome = undefined;
    cap = clientCap;
    // `seq` is the server's event counter for *this* connection, so a reconnect starts it again.
    lastSeq = 0;
  }

  function rejectHandshake(error: Error): void {
    const current = handshaking;
    if (current === undefined) return;
    handshaking = undefined;
    clearTimeout(current.timer);
    current.reject(error);
  }

  function rejectPending(error: Error): void {
    const calls = [...pending.values()];
    pending.clear();
    for (const call of calls) {
      clearTimeout(call.timer);
      call.reject(error);
    }
  }

  function dropSocket(target?: Duplex): void {
    const current = target ?? socket;
    resetConnection();
    if (current === undefined) return;
    current.destroy();
  }

  /** A protocol violation or read failure: the frame stream cannot be trusted, so end it. */
  function failTransport(message: string, cause?: unknown): void {
    const error = transportError(message, cause);
    rejectHandshake(error);
    rejectPending(error);
    dropSocket();
  }

  function send(target: Duplex, opcode: number, payload: Buffer): void {
    if (target.destroyed) return;
    target.write(encodeFrame(opcode, payload));
  }

  function handleMessage(payload: Buffer, target: Duplex): void {
    let text: string;
    try {
      text = decoder.decode(payload);
    } catch (cause) {
      failTransport("the rex server sent text that is not valid UTF-8", cause);
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch (cause) {
      failTransport("the rex server sent a message that is not JSON", cause);
      return;
    }
    if (!isRecord(message)) {
      failTransport("the rex server sent a message that is not a JSON object");
      return;
    }
    const type = message["type"];
    if (type === "welcome") {
      const hello = toHello(message);
      const problem = helloProblem(hello);
      const current = handshaking;
      if (current === undefined) return;
      handshaking = undefined;
      clearTimeout(current.timer);
      if (problem !== undefined) {
        current.reject(problem);
        dropSocket(target);
        return;
      }
      welcome = hello;
      cap = Math.min(clientCap, hello.limits.max_message_bytes);
      current.resolve(hello);
      return;
    }
    if (type === "response") {
      const seq = message["seq"];
      if (typeof seq === "number" && Number.isFinite(seq) && seq > lastSeq) lastSeq = seq;
      const id = message["id"];
      // A response to an id this client never issued (a call that timed out, an id of another
      // kind) is not ours to answer.
      if (typeof id !== "string") return;
      const call = pending.get(id);
      if (call === undefined) return;
      pending.delete(id);
      clearTimeout(call.timer);
      const error = message["error"];
      if (error !== undefined && error !== null) {
        call.reject(toCallError(error, call.method));
        return;
      }
      call.resolve(message["payload"]);
      return;
    }
    // `event` and any type a newer server adds: v1 subscribes to nothing, so it is ignored.
  }

  function handleFrame(target: Duplex, opcode: number, fin: boolean, payload: Buffer): void {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 0;
      onRemoteClose(target, code);
      return;
    }
    if (opcode === 0x9) {
      // Echo the payload back, as RFC 6455 §5.5.3 asks.
      send(target, 0xa, payload);
      return;
    }
    if (opcode === 0xa) return;
    if (opcode === 0x2) {
      failTransport("the rex server sent a binary frame; the control connection is text only");
      return;
    }
    if (opcode !== 0x1 && opcode !== 0x0) {
      failTransport(`the rex server sent an unknown frame opcode ${String(opcode)}`);
      return;
    }
    if (opcode === 0x1) {
      if (fragmenting) {
        failTransport("the rex server started a message inside a fragmented one");
        return;
      }
      if (fin) {
        handleMessage(payload, target);
        return;
      }
      fragmenting = true;
      fragments = [payload];
      fragmentBytes = payload.length;
      return;
    }
    if (!fragmenting) {
      failTransport("the rex server sent a continuation frame with nothing to continue");
      return;
    }
    fragmentBytes += payload.length;
    if (fragmentBytes > cap) {
      failTransport(
        `the rex server sent a fragmented message of ${String(fragmentBytes)} bytes, ` +
          `above the ${String(cap)}-byte limit`,
      );
      return;
    }
    fragments.push(payload);
    if (!fin) return;
    const whole = Buffer.concat(fragments);
    fragments = [];
    fragmentBytes = 0;
    fragmenting = false;
    handleMessage(whole, target);
  }

  function onData(target: Duplex, chunk: Buffer): void {
    if (target !== socket) return;
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const first = buffer[0] ?? 0;
      const second = buffer[1] ?? 0;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      if ((first & 0x70) !== 0) {
        failTransport("the rex server sent a frame with reserved bits set");
        return;
      }
      if ((second & 0x80) !== 0) {
        // RFC 6455 §5.1: a client must fail the connection on a masked server frame.
        failTransport("the rex server sent a masked frame");
        return;
      }
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const declared = buffer.readBigUInt64BE(2);
        if (declared > BigInt(Number.MAX_SAFE_INTEGER)) {
          failTransport("the rex server declared a frame longer than JavaScript can index");
          return;
        }
        length = Number(declared);
        offset = 10;
      }
      if (length > cap) {
        failTransport(
          `the rex server sent a ${String(length)}-byte frame, above the ${String(cap)}-byte limit`,
        );
        return;
      }
      if (buffer.length < offset + length) return;
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      handleFrame(target, opcode, fin, payload);
      if (socket !== target) return;
    }
  }

  function onRemoteClose(target: Duplex, code: number): void {
    if (target !== socket) return;
    rejectPending(transportError(`the rex server closed the connection (close ${String(code)})`));
    rejectHandshake(
      new RexUnavailableError(
        `the rex server closed the connection before a welcome (close ${String(code)}); ` +
          `argos supports api_revision ${String(REX_API_REVISION_MIN)}-` +
          `${String(REX_API_REVISION_MAX)}`,
      ),
    );
    dropSocket(target);
  }

  function onClose(target: Duplex): void {
    if (target !== socket) return;
    rejectPending(transportError("the rex connection closed"));
    // A close before the welcome is how a Rex server refuses a client outright: `1008` means the
    // two sides share no API revision (FR5), so it is "unavailable", not "unreachable".
    rejectHandshake(
      new RexUnavailableError(
        `the rex server closed the connection before a welcome; argos supports api_revision ` +
          `${String(REX_API_REVISION_MIN)}-${String(REX_API_REVISION_MAX)}`,
      ),
    );
    resetConnection();
  }

  function attach(target: Duplex): void {
    target.on("data", (chunk: Buffer) => onData(target, chunk));
    target.on("error", (cause: Error) => {
      if (target !== socket) return;
      failTransport(
        `the rex connection failed: ${socketReason(cause).slice(0, SOCKET_REASON_LIMIT)}`,
        cause,
      );
    });
    target.on("close", () => onClose(target));
  }

  /**
   * The HTTP upgrade (FR4). Node's own client performs the handshake and hands back the raw socket
   * plus any bytes it already read, so the Unix socket, named pipe, TCP, and TLS cases differ only
   * in the options object.
   */
  function openSocket(): Promise<Duplex> {
    return new Promise<Duplex>((resolve, reject) => {
      const key = randomBytes(16).toString("base64");
      const host = endpoint.kind === "tcp" ? `${endpoint.host}:${String(endpoint.port)}` : "localhost";
      const headers = {
        Host: host,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Protocol": REX_PROTOCOL,
      };
      const settled = { done: false };
      const settle = (error: Error): void => {
        if (settled.done) return;
        settled.done = true;
        reject(error);
      };
      const request =
        endpoint.kind === "tcp" && endpoint.tls
          ? httpsRequest({
              host: endpoint.host,
              port: endpoint.port,
              path: REX_CONTROL_PATH,
              method: "GET",
              agent: false,
              headers,
            })
          : httpRequest({
              ...(endpoint.kind === "tcp"
                ? { host: endpoint.host, port: endpoint.port }
                : { socketPath: endpoint.path }),
              path: REX_CONTROL_PATH,
              method: "GET",
              agent: false,
              headers,
            });

      request.on("upgrade", (response: IncomingMessage, upgraded: Duplex, head: Buffer) => {
        if (settled.done) {
          upgraded.destroy();
          return;
        }
        const accept = response.headers["sec-websocket-accept"];
        const expected = createHash("sha1").update(`${key}${WEBSOCKET_GUID}`).digest("base64");
        if (typeof accept !== "string" || accept !== expected) {
          settled.done = true;
          upgraded.destroy();
          reject(transportError("the rex server answered the upgrade without a valid accept key"));
          return;
        }
        const protocol = response.headers["sec-websocket-protocol"];
        if (typeof protocol === "string" && protocol !== REX_PROTOCOL) {
          settled.done = true;
          upgraded.destroy();
          reject(
            new RexUnavailableError(
              `the rex server accepted subprotocol ${JSON.stringify(protocol)}, ` +
                `argos needs ${REX_PROTOCOL}`,
              { serverProtocol: protocol },
            ),
          );
          return;
        }
        settled.done = true;
        socket = upgraded;
        attach(upgraded);
        resolve(upgraded);
        // Bytes the HTTP parser read ahead of the upgrade belong to the frame stream.
        if (head.length > 0) onData(upgraded, head);
      });

      request.on("response", (response: IncomingMessage) => {
        const status = response.statusCode ?? 0;
        response.resume();
        request.destroy();
        settle(
          transportError(
            `the rex server answered the control upgrade with HTTP ${String(status)} ` +
              `(expected 101)`,
          ),
        );
      });

      // A peer that accepts the socket and then says nothing must not hang the handshake.
      request.setTimeout(timeoutMs, () => {
        request.destroy();
        settle(
          transportError(`the rex server did not answer the upgrade within ${String(timeoutMs)} ms`),
        );
      });

      request.on("error", (cause: Error) => {
        settle(
          transportError(
            `cannot reach the rex server at ${label}: ` +
              socketReason(cause).slice(0, SOCKET_REASON_LIMIT),
            cause,
          ),
        );
      });

      try {
        request.end();
      } catch (cause) {
        settle(transportError(`cannot open the rex control connection at ${label}`, cause));
      }
    });
  }

  /** Send the hello and wait for the welcome (FR5). The server requires it within 5 s. */
  function awaitWelcome(target: Duplex): Promise<RexHello> {
    return new Promise<RexHello>((resolve, reject) => {
      const timer = setTimeout(() => {
        handshaking = undefined;
        reject(
          transportError(`the rex server did not answer the hello within ${String(timeoutMs)} ms`),
        );
      }, timeoutMs);
      timer.unref();
      handshaking = { resolve, reject, timer };
      const hello = {
        type: "hello",
        api_revision: REX_API_REVISION_MAX,
        api_min_revision: REX_API_REVISION_MIN,
      };
      target.write(encodeFrame(0x1, Buffer.from(JSON.stringify(hello), "utf8")));
    });
  }

  async function handshake(): Promise<Duplex> {
    const target = await openSocket();
    try {
      await awaitWelcome(target);
      return target;
    } catch (error) {
      if (socket === target) dropSocket(target);
      else target.destroy();
      throw error;
    }
  }

  async function connection(): Promise<Duplex> {
    if (closed) throw transportError("the rex client was closed");
    if (socket !== undefined) return socket;
    if (connecting === undefined) {
      connecting = handshake().finally(() => {
        connecting = undefined;
      });
    }
    const target = await connecting;
    if (closed) throw transportError("the rex client was closed");
    return target;
  }

  /** Send one request and await its correlated response (FR6). */
  async function call(
    method: string,
    payload?: unknown,
    callOptions: { readonly timeoutMs?: number } = {},
  ): Promise<unknown> {
    const target = await connection();
    const id = String(nextId);
    nextId += 1;
    const request = {
      type: "request",
      id,
      method,
      ...(payload === undefined ? {} : { payload }),
    };
    const bytes = Buffer.from(JSON.stringify(request), "utf8");
    const limit = cap;
    if (bytes.length > limit) {
      // The server would answer `too_large` and close on anything above its own limit, so the
      // request is refused here with the code the same table row maps (FR6, "message size").
      throw new RexCallError("too_large", method, {
        status: 413,
        detail: `the request is ${String(bytes.length)} bytes, above the ${String(limit)}-byte limit`,
      });
    }
    const callTimeoutMs = callOptions.timeoutMs ?? timeoutMs;
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        // Leave the socket alone: a slow server is not a broken one, and a late answer for this id
        // is ignored. The caller (a step poll, a probe) owns the retry.
        reject(transportError(`rex ${method} did not answer within ${String(callTimeoutMs)} ms`));
      }, callTimeoutMs);
      timer.unref();
      pending.set(id, { method, resolve, reject, timer });
      target.write(encodeFrame(0x1, bytes), (cause?: Error | null) => {
        if (cause === undefined || cause === null) return;
        const entry = pending.get(id);
        if (entry === undefined) return;
        pending.delete(id);
        clearTimeout(entry.timer);
        reject(transportError(`cannot write to the rex connection: ${socketReason(cause)}`, cause));
      });
    });
  }

  async function blockMethod<T>(input: RexBlockMethodInput): Promise<T> {
    const payload: Record<string, unknown> = {
      session_id: input.session_id,
      block_id: input.block_id,
      method: input.method,
    };
    if (input.args !== undefined) payload["args"] = { ...input.args };
    return (await call("block.method", payload)) as T;
  }

  return {
    endpoint,
    server: label,

    get seq(): number {
      return lastSeq;
    },

    async request<T = unknown>(
      method: string,
      payload?: unknown,
      requestOptions: { readonly timeoutMs?: number } = {},
    ): Promise<T> {
      return (await call(method, payload, requestOptions)) as T;
    },

    async hello(): Promise<RexHello> {
      await connection();
      const value = welcome;
      if (value === undefined) throw transportError("the rex handshake did not complete");
      return value;
    },

    async serverVersion(): Promise<RexServerVersion> {
      const raw = asRecord(await call("server.version"), "server.version");
      return {
        rex_version: stringOr(raw["rex_version"], ""),
        platform: stringOr(raw["platform"], ""),
        commit: nullableString(raw["commit"]),
        built_at: nullableString(raw["built_at"]),
        dirty: booleanOr(raw["dirty"], false),
        api_revision: nullableNumber(raw["api_revision"]),
        api_min_revision: nullableNumber(raw["api_min_revision"]),
      };
    },

    async serverStatus(): Promise<RexServerStatus> {
      const raw = asRecord(await call("server.status"), "server.status");
      return {
        pid: numberOr(raw["pid"], 0),
        instance_id: stringOr(raw["instance_id"], ""),
        host_id: nullableString(raw["host_id"]),
        started_at: nullableString(raw["started_at"]),
        session_count: numberOr(raw["session_count"], 0),
        api_revision: nullableNumber(raw["api_revision"]),
      };
    },

    async listSessions(): Promise<RexSession[]> {
      const raw = asRecord(await call("session.list"), "session.list");
      const entries = Array.isArray(raw["sessions"]) ? raw["sessions"] : [];
      const sessions: RexSession[] = [];
      for (const entry of entries) {
        if (!isRecord(entry)) continue;
        const sessionId = entry["session_id"];
        if (typeof sessionId !== "string" || sessionId.length === 0) continue;
        sessions.push({ session_id: sessionId, label: stringOr(entry["label"], "") });
      }
      return sessions;
    },

    async createSession(input: RexCreateSessionInput = {}): Promise<RexSessionCreated> {
      const payload = input.label === undefined ? {} : { label: input.label };
      const raw = asRecord(await call("session.create", payload), "session.create");
      const sessionId = raw["session_id"];
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw new RexTransportError("rex session.create returned no session id");
      }
      return { session_id: sessionId };
    },

    async attach(sessionId: string): Promise<RexSessionAttach> {
      const raw = asRecord(await call("session.attach", { session_id: sessionId }), "session.attach");
      const view = isRecord(raw["view"]) ? raw["view"] : {};
      return {
        client_id: stringOr(raw["client_id"], ""),
        label: stringOr(view["label"], ""),
        revision: numberOr(view["revision"], 0),
      };
    },

    async listBlocks(sessionId: string): Promise<RexBlock[]> {
      const raw = asRecord(
        await call("session.list_blocks", { session_id: sessionId }),
        "session.list_blocks",
      );
      const entries = Array.isArray(raw["blocks"]) ? raw["blocks"] : [];
      return entries.map((entry) => toBlock(entry, "session.list_blocks"));
    },

    async newBlock(input: RexNewBlockInput): Promise<RexNewBlockResult> {
      const payload: Record<string, unknown> = {
        session_id: input.session_id,
        flavor: input.flavor,
      };
      if (input.label !== undefined) payload["label"] = input.label;
      if (input.idempotency_key !== undefined) payload["idempotency_key"] = input.idempotency_key;
      if (input.options !== undefined) payload["options"] = { ...input.options };
      const raw = asRecord(await call("session.new_block", payload), "session.new_block");
      return {
        block_id: nullableString(raw["block_id"]),
        revision: numberOr(raw["revision"], 0),
      };
    },

    blockMethod,

    async programStatus(sessionId: string, blockId: string): Promise<RexProgramStatus> {
      const raw = await blockMethod<unknown>({
        session_id: sessionId,
        block_id: blockId,
        method: REX_BLOCK_METHODS.programStatus,
      });
      const record = isRecord(raw) ? raw : {};
      const entries = Array.isArray(record["records"]) ? record["records"] : [];
      return { records: entries.map((entry) => toProgramStatusRecord(entry)) };
    },

    async process(sessionId: string, blockId: string): Promise<RexProcess> {
      const raw = await blockMethod<unknown>({
        session_id: sessionId,
        block_id: blockId,
        method: REX_BLOCK_METHODS.process,
      });
      const record = isRecord(raw) ? raw : {};
      const lastExit = isRecord(record["last_exit"]) ? record["last_exit"] : undefined;
      return {
        last_exit:
          lastExit === undefined
            ? null
            : {
                exit_code: numberOr(lastExit["exit_code"], -1),
                error: nullableString(lastExit["error"]),
              },
        foreground: toProcessInfo(record["foreground"]),
      };
    },

    async format(
      sessionId: string,
      blockId: string,
      input: RexFormatInput = {},
    ): Promise<RexFormat> {
      const args: Record<string, unknown> = {
        format: input.format ?? "text",
        trim: input.trim ?? true,
      };
      if (input.unwrap !== undefined) args["unwrap"] = input.unwrap;
      if (input.max_bytes !== undefined) args["max_bytes"] = input.max_bytes;
      const raw = await blockMethod<unknown>({
        session_id: sessionId,
        block_id: blockId,
        method: REX_BLOCK_METHODS.format,
        args,
      });
      const record = isRecord(raw) ? raw : {};
      return {
        content: stringOr(record["content"], ""),
        id: nullableNumber(record["id"]),
        total: nullableNumber(record["total"]),
        eof: booleanOr(record["eof"], nullableNumber(record["id"]) === null),
      };
    },

    async write(sessionId: string, blockId: string, data: string): Promise<RexWriteResult> {
      const raw = await blockMethod<unknown>({
        session_id: sessionId,
        block_id: blockId,
        method: REX_BLOCK_METHODS.write,
        args: { data },
      });
      const record = isRecord(raw) ? raw : {};
      return { bytes_written: numberOr(record["bytes_written"], 0) };
    },

    async closeBlock(sessionId: string, blockId: string): Promise<RexCloseBlockResult> {
      const raw = asRecord(
        await call("block.close", { session_id: sessionId, block_id: blockId }),
        "block.close",
      );
      return { block_id: stringOr(raw["block_id"], blockId), revision: numberOr(raw["revision"], 0) };
    },

    async destroySession(sessionId: string): Promise<void> {
      asRecord(await call("session.destroy", { session_id: sessionId }), "session.destroy");
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const current = socket;
      // Reject before tearing the socket down so a pending call always sees the "closed" text.
      rejectPending(transportError("the rex client was closed"));
      rejectHandshake(transportError("the rex client was closed"));
      resetConnection();
      connecting = undefined;
      if (current === undefined) return;
      try {
        current.write(encodeFrame(0x8, closePayload(1000)));
      } catch {
        // A dead socket cannot carry a close frame; destroying it is the whole point.
      }
      current.end();
      current.destroy();
    },
  };
}

/**
 * Build the classified error for one Rex `error` response. Only `code` and `status` are kept:
 * Rex's `message` echoes the request's arguments (a bad id comes back as
 * `invalid session ID UUID: …`), so it never reaches an Argos message, a log, or a database row.
 */
function toCallError(error: unknown, method: string): RexCallError {
  const record = isRecord(error) ? error : {};
  return new RexCallError(stringOr(record["code"], ""), method, {
    status: nullableNumber(record["status"]),
  });
}
