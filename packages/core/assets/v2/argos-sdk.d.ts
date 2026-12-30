/**
 * Pinned `@thaodangspace/argos-sdk` declaration asset for the isolated Argos v2 validator.
 *
 * Mirrors the author-facing surface exported by packages/sdk/src/index.ts. The isolated compiler
 * resolves only the request's synthetic `@thaodangspace/argos-sdk` package backed by this file;
 * no project module, package graph, plugin or tsconfig is consulted.
 */

declare const SchemaType: unique symbol;

export type StringSchemaDescriptor = { readonly kind: "string" };
export type NumberSchemaDescriptor = { readonly kind: "number" };
export type BooleanSchemaDescriptor = { readonly kind: "boolean" };
export type ArraySchemaDescriptor = {
  readonly kind: "array";
  readonly item: SchemaDescriptor;
  readonly max: number | null;
};
export type ObjectSchemaDescriptor = {
  readonly kind: "object";
  readonly shape: Readonly<Record<string, SchemaDescriptor>>;
};
export type SchemaDescriptor =
  | StringSchemaDescriptor
  | NumberSchemaDescriptor
  | BooleanSchemaDescriptor
  | ArraySchemaDescriptor
  | ObjectSchemaDescriptor;

export interface Schema<T> {
  readonly descriptor: SchemaDescriptor;
  readonly [SchemaType]?: T;
}
export interface ArraySchema<T> extends Schema<T[]> {
  max(n: number): ArraySchema<T>;
}
export interface ObjectSchema<T> extends Schema<T> {}
export type Infer<S> = S extends Schema<infer T> ? T : never;
export interface SchemaFactory {
  string(): Schema<string>;
  number(): Schema<number>;
  boolean(): Schema<boolean>;
  array<T>(item: Schema<T>): ArraySchema<T>;
  object<S extends Record<string, Schema<unknown>>>(
    shape: S,
  ): ObjectSchema<{ [K in keyof S]: Infer<S[K]> }>;
}
export declare const z: Readonly<SchemaFactory>;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type TerminalJson = JsonValue;
export declare const SLEEP_UNIT: "ms";
export type SleepMilliseconds = number;
export interface WorkflowFailure {
  readonly code: string;
  readonly message: string;
}
export type AgentWriteMode = "read-only" | "shared-checkout" | "isolated-worktree";
export interface AgentOptions<O> {
  readonly role: string;
  readonly prompt: string;
  readonly output: Schema<O>;
  readonly write?: AgentWriteMode;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}
export interface ParallelOptions {
  readonly concurrency?: number;
}
export interface SessionOptions {
  readonly role: string;
  readonly write?: AgentWriteMode;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}
export interface SessionSendOptions<O> {
  readonly prompt: string;
  readonly output: Schema<O>;
  readonly timeoutMs?: number;
}
export interface WorkflowSession {
  send<O>(options: SessionSendOptions<O>): Promise<O>;
}
export interface ExecOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs?: number;
}
export type ExecResult = {
  readonly exitCode: number;
  readonly outputTail: string;
  readonly outputTruncated: boolean;
};
export type GateOptions<C extends string, WithComment extends boolean = false> = {
  readonly question: string;
  readonly choices: readonly C[];
} & ([WithComment] extends [true]
  ? { readonly withComment: true }
  : [WithComment] extends [false]
    ? { readonly withComment?: false }
    : { readonly withComment?: boolean });
export type GateCommentResult<C extends string> = {
  readonly choice: C;
  readonly comment: string | null;
};
export interface WorkflowContext {
  agent<O>(options: AgentOptions<O>): Promise<O>;
  session(options: SessionOptions): WorkflowSession;
  parallel<T, R>(
    items: readonly T[],
    run: (item: T, index: number) => Promise<R> | R,
    options?: ParallelOptions,
  ): Promise<R[]>;
  gate<C extends string>(options: GateOptions<C, true>): Promise<GateCommentResult<C>>;
  gate<C extends string>(options: GateOptions<C>): Promise<C>;
  gate<C extends string>(
    options: GateOptions<C, boolean>,
  ): Promise<C | GateCommentResult<C>>;
  sleep(ms: SleepMilliseconds): Promise<void>;
  exec(options: ExecOptions): Promise<ExecResult>;
}
export declare const AGGREGATE_FAILURE_CODE: "parallel_failed";
export declare const FAILURE_MESSAGE_LIMIT = 500;
export declare class WorkflowOperationError extends Error {
  readonly code: string;
  readonly failure: WorkflowFailure;
  constructor(failure: WorkflowFailure);
}
export declare class WorkflowAggregateError extends WorkflowOperationError {
  readonly errors: readonly WorkflowOperationError[];
  readonly failures: readonly WorkflowFailure[];
  constructor(errors: readonly WorkflowOperationError[]);
}
export interface WorkflowDefinition<I, R extends TerminalJson = TerminalJson> {
  readonly input: Schema<I>;
  readonly run: (ctx: WorkflowContext, input: I) => Promise<R>;
}
export declare function workflow<I, R extends TerminalJson>(
  definition: WorkflowDefinition<I, R>,
): WorkflowDefinition<I, R>;
