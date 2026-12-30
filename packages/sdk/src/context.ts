/**
 * Author-facing workflow context and failure types.
 *
 * Operations cross the durable boundary as commands identified by `(runId, branchPath, ordinal)`;
 * only finite JSON values cross the boundary. Failed operations raise a `WorkflowOperationError`
 * (a typed, catchable operation failure); `parallel` settles every branch and, when branches fail,
 * raises one `WorkflowAggregateError` whose `errors` are ordered by input index.
 */

import type { Schema } from "./schema.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
/** The workflow's terminal result must be a finite JSON value. */
export type TerminalJson = JsonValue;

/** Sleep durations are supplied in integer milliseconds (`ctx.sleep(ms)`). */
export const SLEEP_UNIT = "ms" as const;
export type SleepMilliseconds = number;

export interface WorkflowFailure {
  readonly code: string;
  readonly message: string;
}

/** Per-call worker write intent; omitted or explicit `read-only` both resolve to a reader. */
export type AgentWriteMode = "read-only" | "shared-checkout" | "isolated-worktree";

export interface AgentOptions<O> {
  readonly role: string;
  readonly prompt: string;
  readonly output: Schema<O>;
  readonly write?: AgentWriteMode;
  /** Optional absolute working directory resolved and authorized against allowedProjectRoots. */
  readonly cwd?: string;
  /** Optional per-call attempt timeout in milliseconds; may only narrow the policy attemptMs. */
  readonly timeoutMs?: number;
}

export interface ParallelOptions {
  readonly concurrency?: number;
}

/**
 * Configuration for a durable worker session. A session does not hold its checkout between
 * messages: every `send` is its own operation and attempt with its own checkout lease, so files
 * may change between sends and a continuation warns the worker that the checkout was released.
 */
export interface SessionOptions {
  readonly role: string;
  readonly write?: AgentWriteMode;
  /** Optional absolute working directory resolved and authorized against allowedProjectRoots. */
  readonly cwd?: string;
  /** Optional default per-send attempt timeout in milliseconds. */
  readonly timeoutMs?: number;
}

export interface SessionSendOptions<O> {
  readonly prompt: string;
  readonly output: Schema<O>;
  /** Optional per-send attempt timeout in milliseconds; narrows the policy attemptMs. */
  readonly timeoutMs?: number;
}

/** Opaque session handle: each `send` is a separate durable operation in history. */
export interface WorkflowSession {
  send<O>(options: SessionSendOptions<O>): Promise<O>;
}

/** One operator-approved command invocation; arguments are only allowed by policy. */
export interface ExecOptions {
  readonly command: string;
  readonly args?: readonly string[];
  /** Optional absolute working directory resolved and authorized against allowedProjectRoots. */
  readonly cwd?: string;
  /** Optional per-call attempt timeout in milliseconds; may only narrow the policy attemptMs. */
  readonly timeoutMs?: number;
}

/** Result of one completed command; a nonzero exit code is an ordinary result. */
export type ExecResult = {
  readonly exitCode: number;
  readonly outputTail: string;
  readonly outputTruncated: boolean;
};

/**
 * Voluntary gate options: bounded non-empty question and 1..16 unique bounded choices.
 * `WithComment` defaults to `false` so annotated legacy options stay choice-only; pass `true`
 * explicitly or `boolean` when the opt-in is widened at runtime.
 */
export type GateOptions<C extends string, WithComment extends boolean = false> = {
  readonly question: string;
  readonly choices: readonly C[];
} & ([WithComment] extends [true]
  ? { readonly withComment: true }
  : [WithComment] extends [false]
    ? { readonly withComment?: false }
    : { readonly withComment?: boolean });

/** Gate result when the workflow opts in with `withComment: true`. */
export type GateCommentResult<C extends string> = {
  readonly choice: C;
  readonly comment: string | null;
};

export interface WorkflowContext {
  agent<O>(options: AgentOptions<O>): Promise<O>;
  /**
   * Start a multi-message session handle for one session-capable role template. Creating the
   * handle performs no I/O; each `send` is a separate operation/attempt. A lost session raises
   * `session_lost`; argos never silently starts a replacement session or retries a send.
   */
  session(options: SessionOptions): WorkflowSession;
  parallel<T, R>(
    items: readonly T[],
    run: (item: T, index: number) => Promise<R> | R,
    options?: ParallelOptions,
  ): Promise<R[]>;
  /**
   * Ask a voluntary human decision; resolves with the first committed choice, or with
   * `{choice, comment}` when `withComment: true` is requested.
   */
  gate<C extends string>(options: GateOptions<C, true>): Promise<GateCommentResult<C>>;
  gate<C extends string>(options: GateOptions<C>): Promise<C>;
  gate<C extends string>(
    options: GateOptions<C, boolean>,
  ): Promise<C | GateCommentResult<C>>;
  /**
   * Pause this branch for `ms` milliseconds. Non-negative safe integer milliseconds only. The
   * duration is resolved once into an absolute wake instant; recovery reuses that instant.
   */
  sleep(ms: SleepMilliseconds): Promise<void>;
  /** Run one operator-approved command from policy.json without a shell. */
  exec(options: ExecOptions): Promise<ExecResult>;
}

export const AGGREGATE_FAILURE_CODE = "parallel_failed" as const;
export const FAILURE_MESSAGE_LIMIT = 500;

/** A catchable, typed failure raised by one SDK operation. */
export class WorkflowOperationError extends Error {
  readonly code: string;
  readonly failure: WorkflowFailure;

  constructor(failure: WorkflowFailure) {
    const code = failure.code.length > 0 ? failure.code : "operation_failed";
    const message = failure.message.slice(0, FAILURE_MESSAGE_LIMIT);
    super(message);
    this.name = "WorkflowOperationError";
    this.code = code;
    this.failure = Object.freeze({ code, message });
  }
}

/**
 * One aggregate failure for a parallel call whose branches failed after settling. `errors` and
 * `failures` preserve input order (the caller/evaluator orders them by branch index).
 */
export class WorkflowAggregateError extends WorkflowOperationError {
  readonly errors: readonly WorkflowOperationError[];
  readonly failures: readonly WorkflowFailure[];

  constructor(errors: readonly WorkflowOperationError[]) {
    if (errors.length === 0) {
      throw new Error("invalid_aggregate_errors");
    }
    for (const error of errors) {
      if (!(error instanceof WorkflowOperationError)) {
        throw new Error("invalid_aggregate_errors");
      }
    }
    const ordered = Object.freeze([...errors]);
    const summary = ordered.map((error) => `${error.code}: ${error.message}`).join("; ");
    super({ code: AGGREGATE_FAILURE_CODE, message: summary });
    this.name = "WorkflowAggregateError";
    this.errors = ordered;
    this.failures = Object.freeze(ordered.map((error) => error.failure));
  }
}
