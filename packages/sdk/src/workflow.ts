/**
 * `workflow(...)` definition helper. The definition is strict: only `input` (a restricted schema)
 * and `run` are accepted; hooks, middleware and transforms are rejected rather than ignored.
 */

import type { TerminalJson, WorkflowContext } from "./context.js";
import { type Infer, type Schema, schemaDescriptorOf } from "./schema.js";

export interface WorkflowDefinition<I, R extends TerminalJson = TerminalJson> {
  readonly input: Schema<I>;
  readonly run: (ctx: WorkflowContext, input: I) => Promise<R>;
}

function fail(code: string): never {
  throw new Error(code);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined || !("value" in descriptor)) fail("unsupported_workflow_feature");
  return descriptor.value;
}

export function workflow<I, R extends TerminalJson>(
  definition: WorkflowDefinition<I, R>,
): WorkflowDefinition<I, R> {
  if (!isPlainRecord(definition)) fail("invalid_workflow_definition");
  if (Object.getOwnPropertySymbols(definition).length > 0) fail("unsupported_workflow_feature");
  const keys = Object.getOwnPropertyNames(definition).sort();
  if (keys.length !== 2 || keys[0] !== "input" || keys[1] !== "run") {
    for (const key of keys) {
      if (key !== "input" && key !== "run") fail("unsupported_workflow_feature");
    }
    fail("invalid_workflow_definition");
  }
  const input = ownData(definition, "input") as Schema<I>;
  const run = ownData(definition, "run");
  if (typeof run !== "function") fail("invalid_workflow_definition");
  // Validate the input schema eagerly so an unsupported descriptor cannot reach the compiler or
  // daemon as a workflow definition.
  schemaDescriptorOf(input);
  return Object.freeze({ input, run: run as (ctx: WorkflowContext, input: I) => Promise<R> });
}
