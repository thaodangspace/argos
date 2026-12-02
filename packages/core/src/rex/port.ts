/**
 * The Rex port — the whole seam between Argos and a Rex server (spec FR4–FR8).
 *
 * The `rex` step executor (Phase 2), the agent catalog, and every test speak only this interface,
 * so no test opens a socket and the durable layer never depends on the transport. The production
 * implementation is `client.ts`; it is the **only** file under `src/rex` allowed to import
 * `node:http`/`node:https` (enforced by `test/rex/isolation.test.ts`).
 *
 * Rex is a terminal host reached over one WebSocket control connection (`GET /api/control`,
 * subprotocol `rex.control.v1`, verified against Rex `0.1.0-preview.25`, api_revision 24):
 *
 * ```
 * GET /api/control  (WebSocket, Sec-WebSocket-Protocol: rex.control.v1)
 *   → {"type":"hello","api_revision":24,"api_min_revision":1}
 *   ← {"type":"welcome","protocol":"rex.control.v1","api_revision":24,
 *      "api_server_revision":24,"limits":{"max_message_bytes":1048576},"client":{…}}
 *   → {"type":"request","id":"1","method":"session.new_block","payload":{…}}
 *   ← {"type":"response","id":"1","seq":0,"payload":{…}}
 * ```
 *
 * Values here keep Rex's own field names (`session_id`, `block_id`, `last_exit`), exactly as
 * `hc/port.ts` keeps hc's: a field rename would have to be remembered by every future reader and
 * a fake would have to guess. Fields Rex may omit are normalized to `null` (or `""`) by the
 * client, so a consumer never has to tell an absent field from a null one.
 *
 * Two deliberate omissions:
 *
 * - **The reconnect token never crosses this port.** The welcome carries one, `client.ts` drops it.
 *   v1 has no reconnect logic (a poll re-reads state, the server keeps polling cheap), and a secret
 *   that is never handed to a caller cannot be logged or checkpointed by one (NFR Privacy).
 * - **Rex's `error.message` never crosses this port.** Rex's messages echo request arguments (a bad
 *   session id comes back as `invalid session ID UUID: …`), so only the stable `code` and the HTTP-
 *   shaped `status` are kept — see {@link RexCallError}.
 *
 * Error taxonomy (one table, {@link REX_ERROR_CODES}, plus the two transport classes):
 *
 * | Rex `error.code`                          | Argos code                            |
 * |-------------------------------------------|---------------------------------------|
 * | `bad_request`, `invalid_params`           | `invalid_request`                     |
 * | `session_not_found`, `not_found`,         | `agent_missing` (the handover path)   |
 * | `method_not_found`                        |                                       |
 * | `conflict` and every other code           | `step_failed`                         |
 * | — (connect/read/write/close/timeout)      | `executor_unreachable`                |
 * | — (no welcome, revision/protocol outside) | `executor_unavailable`                |
 */

import type { ArgosErrorCode } from "../errors.js";

// ------------------------------------------------------------------ protocol constants

/** The WebSocket subprotocol Rex requires in `Sec-WebSocket-Protocol` (FR4). */
export const REX_PROTOCOL = "rex.control.v1";

/** The HTTP path of the control connection (FR4). */
export const REX_CONTROL_PATH = "/api/control";

/**
 * The control API revisions this adapter was built for (FR5). A server that answers with a
 * revision outside this range is refused with `executor_unavailable` (`argos serve` then starts
 * without `rex`) instead of failing somewhere inside a step. Both numbers name the range that is
 * sent in the hello and quoted in every refusal message.
 */
export const REX_API_REVISION_MIN = 1;
export const REX_API_REVISION_MAX = 24;

/**
 * Per-call timeout. A step's own deadline still owns retries; this only bounds one round-trip so a
 * wedged connection cannot hang a probe or a poll.
 */
export const REX_DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Default message cap, until the welcome's `limits.max_message_bytes` replaces it (FR6). A welcome
 * that advertises no limit (an absent block, or a non-finite/non-positive value) leaves this cap in
 * place rather than narrowing it to zero.
 */
export const REX_DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;

/** The block creator and the flavor a step's terminal is created from (FR13). */
export const REX_TERMINAL_CREATOR = "com.superlogical.terminal";
export const REX_TERMINAL_FLAVOR = "com.superlogical.terminal.shell";

/**
 * The four `com.superlogical.terminal` block methods Argos calls, by their full names (FR11,
 * FR16, FR17). A block method may also be called by its short name; the full name names the
 * creator, so a call through it fails `conflict` on another creator's block — which is the
 * behaviour Argos wants, since it only ever calls its own terminals.
 */
export const REX_BLOCK_METHODS = {
  programStatus: "com.superlogical.terminal.program_status",
  process: "com.superlogical.terminal.process",
  format: "com.superlogical.terminal.format",
  write: "com.superlogical.terminal.write",
} as const;

/** Longest error text Argos keeps from one failure (no Rex message, no parameters). */
export const REX_ERROR_TEXT_LIMIT = 200;

// ------------------------------------------------------------------ handshake values

/** The `client` block of a welcome, with the reconnect token deliberately dropped. */
export interface RexClientInfo {
  /** Stable across reconnects on the server side; `""` when the server did not say. */
  readonly id: string;
  /** True when the server resumed an earlier client (never requested by Argos today). */
  readonly resumed: boolean;
}

/**
 * `hello`/`welcome` (FR5), normalized: the negotiated revision, the server's newest, and the
 * connection's limits. `api_revision` is the revision every later message on the connection uses.
 */
export interface RexHello {
  readonly protocol: string;
  readonly api_revision: number;
  readonly api_server_revision: number;
  readonly limits: {
    /**
     * The frame cap for both directions: the welcome's own `max_message_bytes`, or
     * {@link REX_DEFAULT_MAX_MESSAGE_BYTES} when the server advertised none (an absent, non-finite,
     * or non-positive value is never a `0`-byte cap).
     */
    readonly max_message_bytes: number;
  };
  readonly client: RexClientInfo | null;
}

/** `server.version` (FR8): reachability and versions for the probe and `argos doctor`. */
export interface RexServerVersion {
  readonly rex_version: string;
  readonly platform: string;
  readonly commit: string | null;
  readonly built_at: string | null;
  readonly dirty: boolean;
  /** The newest revision the server speaks; `null` when it reports none. */
  readonly api_revision: number | null;
  readonly api_min_revision: number | null;
}

/** `server.status` (FR8): identity and session count. Sorted fields only, no listeners. */
export interface RexServerStatus {
  readonly pid: number;
  readonly instance_id: string;
  readonly host_id: string | null;
  readonly started_at: string | null;
  readonly session_count: number;
  readonly api_revision: number | null;
}

// ------------------------------------------------------------------ sessions and blocks

/** One `session.list` entry. */
export interface RexSession {
  readonly session_id: string;
  readonly label: string;
}

/** `session.create` input; the server picks a label when none is given. */
export interface RexCreateSessionInput {
  readonly label?: string;
}

/** `session.create` result (the optional `initial_windows` is not used by Argos). */
export interface RexSessionCreated {
  readonly session_id: string;
}

/**
 * `session.attach` result, normalized to what an adapter needs: the connection's client id and
 * the session's label/revision. The full view (windows, layers, layouts) is deliberately not
 * modelled — Argos renders nothing in Rex.
 */
export interface RexSessionAttach {
  readonly client_id: string;
  readonly label: string;
  readonly revision: number;
}

/**
 * One block (`session.list_blocks`). `label` is the only adoption key Rex offers (FR14), and
 * `placement` says whether the block is in a window (`placed`) or detached — Argos always creates
 * detached blocks (FR13), so an adopted block is normally `detached`.
 */
export interface RexBlock {
  readonly block_id: string;
  readonly label: string;
  /** `com.superlogical.terminal`, when the server reports one. */
  readonly creator_name: string;
  /** `com.superlogical.terminal.shell`, when the server reports one. */
  readonly flavor: string;
  readonly host_id: string | null;
  readonly placement: "placed" | "detached";
  readonly window_id: string | null;
  readonly owner: string | null;
}

/**
 * The `com.superlogical.terminal.shell` creation options Argos uses (FR13). Only the fields the
 * adapter actually sets are named; Rex ignores unknown fields, and any other field can be sent
 * through {@link RexPort.blockMethod} if a later phase needs it.
 *
 * `shell` is deliberately **not** defaulted: an empty string runs the user's shell (so a program's
 * startup files apply), and `"none"` is never sent — measured, `"none"` loses the exit code and
 * prints a login banner into the adopted screen.
 */
export interface RexBlockOptions {
  /** The shell to run `command` through; empty (or absent) uses the user's default shell. */
  readonly shell?: string;
  /** The program and its arguments (never a shell line). */
  readonly command?: readonly string[];
  readonly cwd?: string;
  /** Text typed in once the program starts, exactly as given (no newline is added). */
  readonly initial_input?: string;
  /** `on_completion: false` keeps a finished terminal readable for `collect` (FR13). */
  readonly exit?: {
    readonly on_completion?: boolean;
    readonly quick_exit_threshold_ms?: number;
  };
  readonly login?: boolean;
  readonly interactive?: boolean;
  readonly path_prepend?: readonly string[];
  readonly size?: {
    readonly columns: number;
    readonly rows: number;
  };
}

/** `session.new_block` input (FR13). `flavor` is `com.superlogical.terminal.shell`. */
export interface RexNewBlockInput {
  readonly session_id: string;
  readonly flavor: string;
  /** Up to 128 characters; the adoption key (FR14). */
  readonly label?: string;
  /**
   * FR15: the attempt's request id, sent as defence in depth only. Measured on preview.25: two
   * back-to-back calls with the same key created two blocks, so nothing may rely on it.
   */
  readonly idempotency_key?: string;
  readonly options?: RexBlockOptions;
}

/** `session.new_block` result. `block_id` is `null` only if a server answers without one. */
export interface RexNewBlockResult {
  readonly block_id: string | null;
  readonly revision: number;
}

/** `block.close` result (FR18). */
export interface RexCloseBlockResult {
  readonly block_id: string;
  readonly revision: number;
}

/**
 * `block.method` input: one block method by its short or full name (FR16/FR17). This is the
 * generic escape hatch; the four methods an adapter actually calls have typed helpers below.
 */
export interface RexBlockMethodInput {
  readonly session_id: string;
  readonly block_id: string;
  readonly method: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

// ------------------------------------------------------------------ terminal block methods

/**
 * One `com.superlogical.terminal.program_status` record. `state` stays a string because a program
 * reports its own word and a newer one may add a value: the adapter maps the words it knows.
 */
export interface RexProgramStatusRecord {
  /** `build/test` for a child record; `null` for the root record. */
  readonly id: string | null;
  readonly state: string;
  readonly kind: string | null;
  readonly progress: number | null;
  readonly app: string | null;
  readonly effective_app: string | null;
  readonly title: string | null;
  /** One line of human text; truncated for display, never interpreted. */
  readonly msg: string | null;
  readonly updated_at: string;
}

/** `com.superlogical.terminal.program_status` result (FR16). */
export interface RexProgramStatus {
  readonly records: readonly RexProgramStatusRecord[];
}

/** One process Rex describes (`process`, and the `ports` reply). */
export interface RexProcessInfo {
  readonly pid: number;
  readonly user_id: number;
  readonly user: string | null;
  readonly name: string;
  readonly path: string | null;
  readonly script: string | null;
  readonly cwd: string | null;
  /** The first argument as the process shows it, such as `-zsh`; Rex never returns the rest. */
  readonly argv0: string | null;
}

/**
 * `com.superlogical.terminal.process` result, normalized to what an adapter reads: how the program
 * exited and what is in the foreground. `last_exit` is `null` while the program still runs.
 */
export interface RexProcess {
  readonly last_exit: {
    readonly exit_code: number;
    readonly error: string | null;
  } | null;
  readonly foreground: RexProcessInfo | null;
}

/** The formats `com.superlogical.terminal.format` can return. Argos reads `text` (FR17). */
export type RexFormatKind = "text" | "html" | "vt";

/** `com.superlogical.terminal.format` arguments. */
export interface RexFormatInput {
  readonly format?: RexFormatKind;
  readonly trim?: boolean;
  readonly unwrap?: boolean;
  readonly max_bytes?: number;
}

/** `com.superlogical.terminal.format` result (FR17). */
export interface RexFormat {
  /** The screen and scrollback. When `id` is set this is only the first part. */
  readonly content: string;
  /** Set when more output remains; read the rest with `blob_read` (not used by Argos today). */
  readonly id: number | null;
  readonly total: number | null;
  /** True when `content` is the whole output (older servers omit it; check `id` instead). */
  readonly eof: boolean;
}

/** `com.superlogical.terminal.write` result (FR11). */
export interface RexWriteResult {
  readonly bytes_written: number;
}

// ------------------------------------------------------------------ the port

/**
 * The typed control surface (FR4–FR8, FR13–FR18). Every method is one `request` on the shared
 * connection; `hello()` also performs the handshake on first use, so a caller that only wants to
 * probe reachability calls it and nothing else.
 *
 * `listSessions` and the four typed block helpers are additions to the plan's eight names: adoption
 * (FR14) cannot scan without `session.list`, and the terminal methods are what status/collect call
 * (FR16/FR17) — naming them keeps the `Rex*` result types load-bearing instead of decorative.
 */
export interface RexPort {
  /** FR5/FR8: the negotiated welcome. Connects and handshakes on first use. */
  hello(): Promise<RexHello>;
  /** FR8: `server.version` — the server's build and the revision range it speaks. */
  serverVersion(): Promise<RexServerVersion>;
  /** FR8: `server.status` — identity and session count. */
  serverStatus(): Promise<RexServerStatus>;
  /** FR14: `session.list`, the first step of the adoption scan. */
  listSessions(): Promise<RexSession[]>;
  /** FR14: `session.create` — used only when no session carries Argos' label. */
  createSession(input?: RexCreateSessionInput): Promise<RexSessionCreated>;
  /** FR14: `session.attach`, required before `session.list_blocks`. */
  attach(sessionId: string): Promise<RexSessionAttach>;
  /** FR14: `session.list_blocks` — detached blocks included. */
  listBlocks(sessionId: string): Promise<RexBlock[]>;
  /** FR13: `session.new_block` — a detached terminal running the agent's argv. */
  newBlock(input: RexNewBlockInput): Promise<RexNewBlockResult>;
  /** One block method by short or full name (the escape hatch). */
  blockMethod<T = unknown>(input: RexBlockMethodInput): Promise<T>;
  /** FR16: `…terminal.program_status`. */
  programStatus(sessionId: string, blockId: string): Promise<RexProgramStatus>;
  /** FR16: `…terminal.process`. */
  process(sessionId: string, blockId: string): Promise<RexProcess>;
  /** FR17: `…terminal.format` (defaults to `text`, trimmed). */
  format(sessionId: string, blockId: string, input?: RexFormatInput): Promise<RexFormat>;
  /** FR11: `…terminal.write` — the second prompt-delivery mode. */
  write(sessionId: string, blockId: string, data: string): Promise<RexWriteResult>;
  /** FR18: `block.close`. */
  closeBlock(sessionId: string, blockId: string): Promise<RexCloseBlockResult>;
  /** FR18: `session.destroy` — only for a session Argos created. */
  destroySession(sessionId: string): Promise<void>;
}

// ------------------------------------------------------------------ errors

/** Bound one message so no error can grow with a payload. */
function bounded(message: string): string {
  const trimmed = message.trim();
  return trimmed.length <= REX_ERROR_TEXT_LIMIT
    ? trimmed
    : `${trimmed.slice(0, REX_ERROR_TEXT_LIMIT - 1)}…`;
}

/**
 * The server could not be reached, the socket failed, a call timed out, or the client was closed.
 * Every caller maps it to `executor_unreachable` (503); `argosCode` saves it from re-deriving that.
 */
export class RexTransportError extends Error {
  /** The endpoint, for the message only (a socket path or `host:port`; never a credential). */
  readonly endpoint: string | undefined;
  readonly argosCode: "executor_unreachable" = "executor_unreachable";

  constructor(
    message: string,
    options: { readonly cause?: unknown; readonly endpoint?: string } = {},
  ) {
    super(bounded(message), options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RexTransportError";
    this.endpoint = options.endpoint;
  }
}

/**
 * The server answered, but cannot serve this Argos: no welcome at all, another protocol, or an
 * `api_revision` outside {@link REX_API_REVISION_MIN}..{@link REX_API_REVISION_MAX}.
 *
 * `argos serve` treats it exactly like an unregistered executor (the `hc` "refuse to advertise"
 * rule): `executor_unavailable`, one warning, no `rex` in the registry. It is a separate class from
 * {@link RexTransportError} because "not running" and "running, but not this" call for different
 * operator advice.
 */
export class RexUnavailableError extends Error {
  readonly argosCode: "executor_unavailable" = "executor_unavailable";
  /** The welcome's `api_revision`, or `null` when no welcome arrived. */
  readonly serverRevision: number | null;
  /** The protocol the server answered with, or `null` when it answered with nothing. */
  readonly serverProtocol: string | null;

  constructor(
    message: string,
    options: {
      readonly serverRevision?: number | null;
      readonly serverProtocol?: string | null;
      readonly cause?: unknown;
    } = {},
  ) {
    super(bounded(message), options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RexUnavailableError";
    this.serverRevision = options.serverRevision ?? null;
    this.serverProtocol = options.serverProtocol ?? null;
  }
}

/**
 * One Rex `error` response, classified through {@link REX_ERROR_CODES}.
 *
 * `rexCode` is the wire code and `method` is the request's method — both stable and value-free, so
 * a caller can branch finely (`session_not_found` re-creates the session, `not_found` is a lost
 * block). They are **not** an `ArgosErrorCode`: `argosCode` is, so nothing else in Argos ever sees
 * a Rex string. Rex's `message` is deliberately dropped (it echoes arguments).
 */
export class RexCallError extends Error {
  readonly rexCode: string;
  readonly method: string;
  /** Rex's HTTP-shaped status, or `null` when the row is a local refusal. */
  readonly status: number | null;
  /** The one table's answer for `rexCode` (FR7). */
  readonly argosCode: ArgosErrorCode;
  /** True for the handover family (`session_not_found`/`not_found`/`method_not_found`). */
  readonly notFound: boolean;

  constructor(
    rexCode: string,
    method: string,
    options: {
      readonly status?: number | null;
      readonly cause?: unknown;
      readonly detail?: string;
    } = {},
  ) {
    super(
      bounded(
        options.detail === undefined
          ? `rex ${method} failed`
          : `rex ${method} failed: ${options.detail}`,
      ),
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "RexCallError";
    this.rexCode = rexCode;
    this.method = method;
    this.status = options.status ?? null;
    this.argosCode = classifyRexError(rexCode);
    this.notFound = isRexNotFoundCode(rexCode);
  }
}

/** True for a transport failure (connect/read/write/timeout/closed). */
export function isRexTransportError(value: unknown): value is RexTransportError {
  return value instanceof RexTransportError;
}

/** True when the server answered but cannot serve this Argos (revision/protocol/no welcome). */
export function isRexUnavailableError(value: unknown): value is RexUnavailableError {
  return value instanceof RexUnavailableError;
}

/** True for a classified Rex `error` response. */
export function isRexCallError(value: unknown): value is RexCallError {
  return value instanceof RexCallError;
}

// ------------------------------------------------------------------ the one table (FR7)

/** One row of {@link REX_ERROR_CODES}: a Rex code and the stable Argos code it means. */
export type RexErrorCode =
  | "bad_request"
  | "invalid_params"
  | "session_not_found"
  | "not_found"
  | "method_not_found"
  | "conflict"
  | "not_supported"
  | "refused"
  | "client_unavailable"
  | "too_large"
  | "revision_too_low"
  | "timeout"
  | "internal";

/**
 * FR7, the one table. Every Rex `error.code` maps to a stable Argos code:
 *
 * - `bad_request`/`invalid_params` — the request was refused before anything happened →
 *   `invalid_request` (the adapter built a bad call; a bug, not a step failure).
 * - `session_not_found`, `not_found`, `method_not_found` — the thing the call names is gone →
 *   `agent_missing`, the code every adapter's handover path already understands. The wire code
 *   stays on {@link RexCallError.rexCode}, so `session_not_found` (re-create the session and retry
 *   once) is told apart from `not_found` (a lost block) without a second table.
 * - `conflict`, `not_supported`, `refused`, `client_unavailable`, `too_large`, `revision_too_low`,
 *   `timeout`, `internal` — this attempt failed → `step_failed`. `revision_too_low` is a protocol
 *   mismatch, but it lands here for the same reason `hc`'s unknown kinds do: it surfaces on the
 *   step that hit it, and the revision gate at the handshake is what refuses an unusable server.
 * - any code Rex adds later (Rex reserves the right) → `step_failed`, never a crash.
 */
export const REX_ERROR_CODES: Readonly<Record<RexErrorCode, ArgosErrorCode>> = {
  bad_request: "invalid_request",
  invalid_params: "invalid_request",
  session_not_found: "agent_missing",
  not_found: "agent_missing",
  method_not_found: "agent_missing",
  conflict: "step_failed",
  not_supported: "step_failed",
  refused: "step_failed",
  client_unavailable: "step_failed",
  too_large: "step_failed",
  revision_too_low: "step_failed",
  timeout: "step_failed",
  internal: "step_failed",
};

/** The codes that mean "the thing you named is gone" (the handover family, FR7/FR18). */
export const REX_NOT_FOUND_CODES: readonly RexErrorCode[] = [
  "session_not_found",
  "not_found",
  "method_not_found",
];

const REX_NOT_FOUND_SET: ReadonlySet<string> = new Set<string>(REX_NOT_FOUND_CODES);

/** The stable Argos code for one Rex code; a code this Argos has never seen is `step_failed`. */
export function classifyRexError(code: string): ArgosErrorCode {
  const row = (REX_ERROR_CODES as Readonly<Record<string, ArgosErrorCode | undefined>>)[code.trim()];
  return row ?? "step_failed";
}

/** True for `session_not_found`/`not_found`/`method_not_found` (whatever their spelling). */
export function isRexNotFoundCode(code: string): boolean {
  return REX_NOT_FOUND_SET.has(code.trim());
}

/**
 * The single mapping every Rex failure goes through: an unavailable server is
 * `executor_unavailable`, a transport failure is `executor_unreachable`, a classified response
 * uses its table row, and anything else is the caller's fallback (the adapter's `step_failed`).
 */
export function rexFailureCode(
  error: unknown,
  fallback: ArgosErrorCode = "step_failed",
): ArgosErrorCode {
  if (isRexUnavailableError(error)) return error.argosCode;
  if (isRexCallError(error)) return error.argosCode;
  if (isRexTransportError(error)) return "executor_unreachable";
  return fallback;
}
