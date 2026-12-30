/**
 * `@thaodangspace/argos-sdk` — the author-facing surface of Argos v2.
 *
 * One TypeScript module imports only this package. The SDK has no Node, filesystem, network,
 * adapter or database imports; it contains the workflow helper, the restricted serializable `z`
 * surface, the typed context types and the catchable failure types.
 */

export { workflow } from "./workflow.js";
export type { WorkflowDefinition } from "./workflow.js";

export { z } from "./schema.js";
export type {
  ArraySchema,
  Infer,
  ObjectSchema,
  Schema,
  SchemaDescriptor,
  SchemaFactory,
} from "./schema.js";

export {
  AGGREGATE_FAILURE_CODE,
  FAILURE_MESSAGE_LIMIT,
  SLEEP_UNIT,
  WorkflowAggregateError,
  WorkflowOperationError,
} from "./context.js";
export type {
  AgentOptions,
  AgentWriteMode,
  ExecOptions,
  ExecResult,
  GateCommentResult,
  GateOptions,
  JsonPrimitive,
  JsonValue,
  ParallelOptions,
  SessionOptions,
  SessionSendOptions,
  SleepMilliseconds,
  TerminalJson,
  WorkflowContext,
  WorkflowFailure,
  WorkflowSession,
} from "./context.js";
