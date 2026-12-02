/**
 * The Paseo port — the whole seam between Argos and a Paseo daemon.
 *
 * The adapter (`agent-step.ts`) and every test speak only this interface, so no test imports
 * `@getpaseo/client`. The production implementation is `client.ts`; it is the **only** file in
 * the repository allowed to import the Paseo SDK (FR2/FR5, enforced by
 * `test/paseo/isolation.test.ts`).
 *
 * Values are deliberately plain data: ids, scalars, and JSON. The port never exposes an SDK
 * handle, a socket, or a class instance, so a fake is trivial and a checkpoint never depends on
 * SDK internals.
 *
 * Error taxonomy (the adapter maps every port error to a stable Argos code):
 *
 * | Port error                    | Argos code            | When                                          |
 * |-------------------------------|-----------------------|-----------------------------------------------|
 * | `PaseoUnreachableError`       | `paseo_unreachable`   | connect/auth lost, daemon down                |
 * | `LabelFilterUnsupportedError` | `launch_uncertain`    | label filter unsupported on a re-entry         |
 * | `QuotaError`                  | (fallback / exhausted) | usage limit, rate limit, credits             |
 * | `AgentMissingError`           | `agent_missing`       | archived/unknown after the handover attempt    |
 * | `ProviderTimeoutError`        | (parked / retried)    | `waitForFinish` timeout                       |
 */

// ------------------------------------------------------------------ agent values

/**
 * The Paseo agent statuses Argos distinguishes. `permission` is treated like `running` by the
 * adapter (a human must unblock it; the step deadline still bounds the wait).
 */
export type PaseoAgentStatus =
  | "initializing"
  | "running"
  | "idle"
  | "error"
  | "permission"
  | "closed";

/** A created or listed agent. `target` is `provider/model` when the daemon knows it. */
export interface AgentRef {
  readonly agentId: string;
  readonly target?: string;
  readonly status?: PaseoAgentStatus;
  readonly archived?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
}

/** A refreshed agent snapshot. `output` is the provider's structured result when it has one. */
export interface AgentInfo {
  readonly agentId: string;
  readonly status: PaseoAgentStatus;
  readonly target?: string;
  readonly archived?: boolean;
  /** Structured provider output (already a JSON value), or `undefined` for plain text. */
  readonly output?: unknown;
  readonly lastMessage?: string | null;
  readonly error?: string | null;
  readonly usage?: Readonly<Record<string, number>>;
}

/** Agent provider settings for one launch. `provider` is `provider/model`. */
export interface PaseoAgentConfig {
  readonly provider: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
}

export interface CreateAgentInput {
  /** Idempotency key: `argos:<runId>:<stepId>:<attempt>`. */
  readonly requestId: string;
  readonly config: PaseoAgentConfig;
  readonly cwd: string;
  readonly prompt?: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly title?: string;
}

export type FinishStatus = "idle" | "error" | "permission" | "timeout";

/**
 * Result of waiting for the current turn. `timeout` means the turn is still in flight — the
 * adapter parks the step and lets the step deadline decide whether to retry.
 */
export interface FinishResult {
  readonly status: FinishStatus;
  readonly final?: AgentInfo | null;
  readonly error?: string | null;
  readonly lastMessage?: string | null;
  /** Structured output when the provider honoured `outputSchema`. */
  readonly output?: unknown;
  readonly usage?: Readonly<Record<string, number>>;
}

// ------------------------------------------------------------------ provider catalog

export interface ProviderModel {
  readonly provider: string;
  readonly id: string;
  readonly aliases?: readonly string[];
  readonly selectable?: boolean;
}

export interface ProviderEntry {
  readonly provider: string;
  readonly enabled: boolean;
  readonly models: readonly ProviderModel[];
  readonly error?: string;
}

/** What `providers.snapshot()` exposes: the catalog `model_unavailable` is checked against. */
export interface ProviderCatalog {
  readonly providers: readonly ProviderEntry[];
  readonly fetchedAt?: number;
}

// ------------------------------------------------------------------ the port

export interface PaseoPort {
  /**
   * Capability flag: can this daemon filter agents by label? When `false`, the adapter never
   * blind-relaunches after a crash (`launch_uncertain` instead), so "unsupported" can be told
   * apart from "no agent found".
   */
  readonly supportsLabelFilter: boolean;
  listByLabels(labels: Readonly<Record<string, string>>): Promise<AgentRef[]>;
  create(input: CreateAgentInput): Promise<AgentRef>;
  refresh(agentId: string): Promise<AgentInfo | null>;
  waitForFinish(agentId: string, timeoutMs: number): Promise<FinishResult>;
  /**
   * Send one message into the agent's live session and resolve once the daemon accepted it.
   *
   * Measured (Phase 3 spike, Paseo daemon 0.18.2 + `@getpaseo/client` 0.15.4):
   *
   * - A send to an agent whose status is `error` revives the turn with **no** `reload()` and no
   *   `resumeAgent(handle)`: `error -> running -> idle|error`, a new `activeTurn.turnId`, and a
   *   timeline entry for the `user_message` carrying this `messageId` plus its reply.
   * - The daemon dedupes by `messageId`, per agent, across connections: an identical resend is a
   *   silent no-op, while the same id with different text throws `agent_request_key_conflict` and
   *   delivers nothing. That dedupe is defence in depth only — the step task's commit-before-send
   *   is the at-most-once guarantee.
   * - Omitting `activeTurnBehavior` interrupts a running turn and starts a fresh turn on a
   *   settled agent, which is exactly what a continue needs, so the port never sends that option.
   *
   * A transport failure is classified like every other port call (`paseo_unreachable`); a reused
   * key is left non-transient, never an outage or a quota error ({@link isRequestKeyConflict}).
   */
  send(agentId: string, text: string, options?: { readonly messageId?: string }): Promise<void>;
  /**
   * Archive the agent. The production port also archives the agent's workspace (its Paseo sidebar
   * row) when the agent is that workspace's only live agent and the workspace is not a Paseo-owned
   * worktree; otherwise only the agent. Idempotent.
   */
  archive(agentId: string): Promise<void>;
  providersSnapshot(): Promise<ProviderCatalog>;
}

// ------------------------------------------------------------------ errors

/** The daemon could not be reached, or rejected our credentials. */
export class PaseoUnreachableError extends Error {
  readonly url: string | undefined;

  constructor(message: string, options: { readonly cause?: unknown; readonly url?: string } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "PaseoUnreachableError";
    this.url = options.url;
  }
}

/** The daemon does not support filtering agents by label. */
export class LabelFilterUnsupportedError extends Error {
  constructor(message = "the Paseo daemon does not support filtering agents by label") {
    super(message);
    this.name = "LabelFilterUnsupportedError";
  }
}

/** A quota / usage-limit error for one provider target (FR24). */
export class QuotaError extends Error {
  readonly target: string | undefined;
  readonly code: string | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    options: {
      readonly cause?: unknown;
      readonly target?: string;
      readonly code?: string;
      readonly retryAfterMs?: number;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "QuotaError";
    this.target = options.target;
    this.code = options.code;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** The agent is unknown or archived. */
export class AgentMissingError extends Error {
  readonly agentId: string;

  constructor(agentId: string, message = `agent ${agentId} is unknown or archived`) {
    super(message);
    this.name = "AgentMissingError";
    this.agentId = agentId;
  }
}

/** `waitForFinish` did not observe a settled turn within the timeout. */
export class ProviderTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, message = `agent did not finish within ${timeoutMs} ms`) {
    super(message);
    this.name = "ProviderTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

// ------------------------------------------------------------------ classification

/** Error codes / HTTP statuses that mean "quota" across the providers Argos targets. */
const QUOTA_CODES = new Set([
  "insufficient_quota",
  "quota_exceeded",
  "quota_exhausted",
  "rate_limit_exceeded",
  "rate_limited",
  "usage_limit_reached",
  "resource_exhausted",
  "billing_hard_limit_reached",
]);

const QUOTA_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\bquota\b/i,
  /\busage limit\b/i,
  /\brate limit\b/i,
  /\btoo many requests\b/i,
  /\binsufficient (quota|credits|funds)\b/i,
  /\bcredit balance\b/i,
  /\bbilling (hard )?limit\b/i,
  /\bexceeded your current quota\b/i,
  /\bresource[ _-]exhausted\b/i,
  // Subscription CLIs (Claude Code, Codex) report the plan limit as plain text, e.g.
  // "You've hit your 5-hour limit · resets 1:50am (Asia/Saigon)" or "You've hit your weekly limit".
  /\bhit your\b[^.\n]{0,40}\blimit\b/i,
  /\b\d+[- ]hour limit\b/i,
  /\bweekly limit\b/i,
];

/** A final agent message longer than this is a real answer, never a bare usage-limit notice. */
const QUOTA_NOTICE_MAX_LENGTH = 1_000;

const CONNECTION_CODES = new Set([
  "DAEMON_CONNECTION_LOST",
  "DAEMON_REQUEST_TIMEOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

const CONNECTION_MESSAGE_PATTERNS: readonly RegExp[] = [
  /connection (lost|refused|closed|reset|failed)/i,
  /socket hang up/i,
  /failed to connect/i,
  /cannot connect/i,
  /unable to connect/i,
  /websocket/i,
  /password_required/i,
  /incorrect_password/i,
  /timed out connecting/i,
];

const LABEL_FILTER_MESSAGE_PATTERNS: readonly RegExp[] = [
  /labels?[^.]{0,40}not (supported|implemented)/i,
  /(unknown|unsupported|invalid|unexpected)[^.]{0,20}(filter|parameter)[^.]{0,20}label/i,
  /label[^.]{0,20}(filter|filters)[^.]{0,20}(not supported|unsupported|unknown)/i,
];

const MISSING_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\bnot found\b/i,
  /\bunknown agent\b/i,
  /agent[^.]{0,30}(does not exist|is missing)\b/i,
];

/** Pull `message`, `code`, and an HTTP-ish status out of an arbitrary thrown value. */
function errorFacts(error: unknown): { message: string; code: string | undefined; status: number | undefined } {
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    const status = (error as Error & { status?: unknown }).status;
    return {
      message: error.message,
      code: typeof code === "string" ? code : undefined,
      status: typeof status === "number" ? status : undefined,
    };
  }
  return { message: String(error), code: undefined, status: undefined };
}

/** True when the thrown value is a quota / usage-limit failure (FR24, centralized). */
export function isQuotaError(error: unknown): boolean {
  if (error instanceof QuotaError) return true;
  const { message, code, status } = errorFacts(error);
  if (status === 429) return true;
  if (code !== undefined && QUOTA_CODES.has(code)) return true;
  return QUOTA_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

// measured: Phase 3 spike, Paseo daemon 0.18.2 + @getpaseo/client 0.15.4, for the continue protocol
// that will sit beside these classifiers. (1) A send to an agent whose status is `error` revives
// the turn with no reload()/resumeAgent(): error -> running (new activeTurn.turnId, lastError
// cleared) -> idle/error, one user_message carrying the sent messageId plus one assistant_message
// in the timeline. (2) The daemon dedupes by messageId per agent and across connections (an
// identical resend is a silent no-op, deliveryStatus absent), while the same id with different
// text throws `agent_request_key_conflict` — a real key, but commit-before-send stays the
// at-most-once guarantee. (3) Omitting activeTurnBehavior interrupts a running turn (the turn id
// advances); "steer" lands in the same turn, so a continue to a settled agent omits the option.
/**
 * True when an agent's final message is a provider usage-limit notice instead of an answer. Some
 * providers finish the turn "successfully" with only that text, so it never surfaces as an error.
 * Callers only ask after the message failed the step's output schema, and long text never counts,
 * so a real answer that merely mentions a rate limit is not mistaken for one.
 */
export function isQuotaNotice(text: string | null | undefined): boolean {
  if (text === null || text === undefined) return false;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > QUOTA_NOTICE_MAX_LENGTH) return false;
  return QUOTA_MESSAGE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** An agent error longer than this is a real failure report, never a bare outage notice. */
export const OUTAGE_NOTICE_MAX_LENGTH = 1_000;

/**
 * Outage phrasings, in the order the adapter cares about: provider overload, then an HTTP 5xx,
 * then a connection failure. Each is a short fragment a provider writes into the agent's
 * `lastError` when a turn died for a reason that is not the step's fault — never an answer, a
 * quota, or a schema-invalid result.
 */
const OUTAGE_MESSAGE_PATTERNS: readonly RegExp[] = [
  // Overloaded.
  /\boverloaded\b/i,
  /\bover capacity\b/i,
  /\b(temporarily|currently) (unavailable|overloaded)\b/i,
  /\bprovider (is )?(down|unavailable)\b/i,
  // A 5xx: "HTTP 503", "500 Internal Server Error", "bad gateway", "gateway timeout".
  /\b5\d{2}\b/,
  /\binternal server error\b/i,
  /\bbad gateway\b/i,
  /\bgateway time-?out\b/i,
  // Connection failure.
  /\b(connection|network) (error|reset|refused|closed|lost|failed|failure)\b/i,
  /\bsocket hang up\b/i,
  /\b(econnreset|econnrefused|etimedout|epipe|enotfound|ehostunreach|enetunreach)\b/i,
  /\bfailed to connect\b/i,
  /\bunable to connect\b/i,
];

/**
 * True when an agent's `lastError` is a provider **outage** (FR18): overloaded, an HTTP 5xx, or a
 * connection failure — the one class of failure a continue can resume in the same session.
 *
 * Shaped like {@link isQuotaNotice}: an absent, empty, or over-long text is never an outage (a
 * real failure report is long), and a text the quota predicate already claims is never one either
 * — the adapter asks about quota first, and quota keeps its meaning for an ambiguous message
 * ("503 ... rate limit"). A false negative costs today's retry; a false positive costs at most one
 * bounded send.
 */
export function isOutageNotice(text: string | null | undefined): boolean {
  if (text === null || text === undefined) return false;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > OUTAGE_NOTICE_MAX_LENGTH) return false;
  if (isQuotaNotice(trimmed)) return false;
  return OUTAGE_MESSAGE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** True when the daemon rejected a label filter as unsupported. */
export function isLabelFilterUnsupported(error: unknown): boolean {
  if (error instanceof LabelFilterUnsupportedError) return true;
  const { message } = errorFacts(error);
  return LABEL_FILTER_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

/** True when the thrown value is a connection/auth failure. */
export function isConnectionError(error: unknown): boolean {
  if (error instanceof PaseoUnreachableError) return true;
  const { message, code, status } = errorFacts(error);
  if (code !== undefined && CONNECTION_CODES.has(code)) return true;
  if (status === 401 || status === 403) return true;
  return CONNECTION_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

/** True when the thrown value says the agent is unknown or archived. */
export function isAgentMissing(error: unknown): boolean {
  if (error instanceof AgentMissingError) return true;
  const { message, status } = errorFacts(error);
  if (status === 404) return true;
  return MISSING_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * The daemon's measured refusal when one `messageId` arrives with different text (Phase 3 spike,
 * daemon 0.18.2; the string is what the SDK surfaces verbatim as an `Error` message).
 */
const REQUEST_KEY_CONFLICT = "agent_request_key_conflict";

/**
 * True when the daemon refused a reused `messageId` (`agent_request_key_conflict`, measured on
 * 0.18.2: the same id with different text, which delivers nothing). A caller bug, never a
 * transient condition: it says nothing about the provider, so it must never be read as an outage,
 * a quota error, `paseo_unreachable`, or `launch_uncertain`, and a send that hits it settles the
 * attempt instead of being retried. `classifyPaseoFailure` leaves it untouched for that reason.
 */
export function isRequestKeyConflict(error: unknown): boolean {
  const { message, code } = errorFacts(error);
  return code === REQUEST_KEY_CONFLICT || message.includes(REQUEST_KEY_CONFLICT);
}

/** Classification context: the target helps attribute a quota failure to a provider. */
export interface ClassifyContext {
  readonly target?: string;
  readonly url?: string;
}

/**
 * The one classifier every port error goes through. Returns a typed port error when the thrown
 * value matches a known category, otherwise the original value unchanged (the adapter treats it
 * as `step_failed`).
 */
export function classifyPaseoFailure(error: unknown, context: ClassifyContext = {}): unknown {
  if (
    error instanceof PaseoUnreachableError ||
    error instanceof LabelFilterUnsupportedError ||
    error instanceof QuotaError ||
    error instanceof AgentMissingError ||
    error instanceof ProviderTimeoutError
  ) {
    return error;
  }
  const { message, code } = errorFacts(error);
  // A reused `messageId` is a caller bug, never a transient failure: check it before the pattern
  // table so no future phrasing can turn it into an outage, a quota error, or `paseo_unreachable`.
  if (isRequestKeyConflict(error)) return error;
  if (isQuotaError(error)) {
    return new QuotaError(message, {
      cause: error,
      ...(context.target === undefined ? {} : { target: context.target }),
      ...(code === undefined ? {} : { code }),
    });
  }
  if (isLabelFilterUnsupported(error)) {
    return new LabelFilterUnsupportedError(message);
  }
  if (isConnectionError(error)) {
    return new PaseoUnreachableError(message, {
      cause: error,
      ...(context.url === undefined ? {} : { url: context.url }),
    });
  }
  if (isAgentMissing(error)) {
    return new AgentMissingError(context.target ?? "unknown", message);
  }
  return error;
}
