/**
 * SDK contract tests: runtime surface of `workflow`, the restricted `z` subset, typed failure
 * classes and the import fence. The wire fixture constants below are the same facts the daemon's
 * independent contract suite (`packages/core/test/v2/contracts.test.ts`) validates on its side;
 * they are duplicated on purpose so neither side trusts the other's parser.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import reviewWorkflow from "../examples/review.js";
import {
  AGGREGATE_FAILURE_CODE,
  SLEEP_UNIT,
  WorkflowAggregateError,
  WorkflowOperationError,
  workflow,
  z,
  type WorkflowContext,
} from "../src/index.js";

const PLAN_SCHEMA_DESCRIPTOR = {
  kind: "object",
  shape: {
    areas: {
      kind: "array",
      item: { kind: "string" },
      max: 12,
    },
  },
} as const;

const INPUT_SCHEMA_DESCRIPTOR = {
  kind: "object",
  shape: { goal: { kind: "string" } },
} as const;

const REVIEWER_SCHEMA_DESCRIPTOR = {
  kind: "object",
  shape: {
    blocked: { kind: "boolean" },
    summary: { kind: "string" },
  },
} as const;

const WIRE_INPUT = { goal: "Review the login flow" } as const;
const WIRE_PLAN = { areas: ["auth", "session", "error handling"] } as const;
const WIRE_REVIEW = { blocked: true, summary: "session fixation risk" } as const;
const WIRE_GATE_CHOICES = ["accept", "reject"] as const;

function descriptorOf(value: unknown): unknown {
  return (value as { descriptor: unknown }).descriptor;
}

describe("restricted z schema surface", () => {
  it("builds exactly the canonical descriptors used by the §2 example", () => {
    expect(
      descriptorOf(
        z.object({
          areas: z.array(z.string()).max(12),
        }),
      ),
    ).toEqual(PLAN_SCHEMA_DESCRIPTOR);
    expect(descriptorOf(z.object({ goal: z.string() }))).toEqual(INPUT_SCHEMA_DESCRIPTOR);
    expect(
      descriptorOf(z.object({ blocked: z.boolean(), summary: z.string() })),
    ).toEqual(REVIEWER_SCHEMA_DESCRIPTOR);
    expect(descriptorOf(z.object({}))).toEqual({ kind: "object", shape: {} });
    expect(descriptorOf(z.array(z.number()))).toEqual({
      kind: "array",
      item: { kind: "number" },
      max: null,
    });
  });

  it("is frozen and exposes no hooks, transforms, coercions or callbacks", () => {
    expect(Object.isFrozen(z)).toBe(true);
    expect(Object.keys(z).sort()).toEqual(["array", "boolean", "number", "object", "string"]);
    expect((z as unknown as Record<string, unknown>)["transform"]).toBeUndefined();
    expect((z as unknown as Record<string, unknown>)["refine"]).toBeUndefined();
  });

  it("rejects unsupported schema features and invalid bounds", () => {
    expect(() => (z.string as (...args: unknown[]) => unknown)({ transform: () => 1 })).toThrow(
      /unsupported_schema_feature/,
    );
    expect(() => (z.object as (...args: unknown[]) => unknown)({ a: z.string() }, { hooks: {} })).toThrow(
      /unsupported_schema_feature/,
    );
    expect(() => (z.object as (...args: unknown[]) => unknown)({ a: () => "hook" })).toThrow(
      /unsupported_schema_feature|invalid_schema/,
    );
    expect(() => (z.object as (...args: unknown[]) => unknown)({ a: { kind: "string", hooks: {} } })).toThrow(
      /unsupported_schema_feature/,
    );
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => z.array(z.string()).max(bad)).toThrow(/invalid_schema_max/);
    }
    expect(() =>
      (z.array(z.string()) as unknown as { max: (...args: unknown[]) => unknown }).max(1, { hooks: {} }),
    ).toThrow(/unsupported_schema_feature/);
  });

  it("keeps max() immutable and chains from the original schema", () => {
    const base = z.array(z.string());
    const bounded = base.max(3);
    expect(descriptorOf(base)).toEqual({ kind: "array", item: { kind: "string" }, max: null });
    expect(descriptorOf(bounded)).toEqual({ kind: "array", item: { kind: "string" }, max: 3 });
  });
});

describe("workflow definition", () => {
  it("preserves the approved §2 source and validates the definition", () => {
    expect(reviewWorkflow.input.descriptor).toEqual(INPUT_SCHEMA_DESCRIPTOR);
    expect(typeof reviewWorkflow.run).toBe("function");
    expect(Object.isFrozen(reviewWorkflow)).toBe(true);
    expect(() =>
      workflow({
        input: z.object({}),
        async run() {
          return { ok: true };
        },
        hooks: { onStart() {} },
      } as never),
    ).toThrow(/unsupported_workflow_feature/);
    expect(() =>
      workflow({
        input: { kind: "string" },
        async run() {
          return null;
        },
      } as never),
    ).toThrow(/unsupported_schema_feature|invalid_schema/);
    expect(() =>
      workflow({
        input: z.object({}),
        run: "not a function",
      } as never),
    ).toThrow(/invalid_workflow_definition/);
  });
});

describe("failure types and sleep units", () => {
  it("specifies milliseconds as the sleep unit", () => {
    expect(SLEEP_UNIT).toBe("ms");
  });

  it("raises typed operation failures with stable code and message", () => {
    const error = new WorkflowOperationError({ code: "step_failed", message: "boom" });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkflowOperationError);
    expect(error.name).toBe("WorkflowOperationError");
    expect(error.code).toBe("step_failed");
    expect(error.message).toBe("boom");
    expect(error.failure).toEqual({ code: "step_failed", message: "boom" });
    expect(Object.isFrozen(error.failure)).toBe(true);
  });

  it("orders aggregate errors and exposes their failures in input order", () => {
    const first = new WorkflowOperationError({ code: "step_failed", message: "first" });
    const second = new WorkflowOperationError({ code: "step_timeout", message: "second" });
    const aggregate = new WorkflowAggregateError([first, second]);
    expect(aggregate).toBeInstanceOf(WorkflowOperationError);
    expect(aggregate.name).toBe("WorkflowAggregateError");
    expect(aggregate.code).toBe(AGGREGATE_FAILURE_CODE);
    expect(aggregate.code).toBe("parallel_failed");
    expect(aggregate.errors).toEqual([first, second]);
    expect(aggregate.errors[0]).toBe(first);
    expect(aggregate.errors[1]).toBe(second);
    expect(aggregate.failures).toEqual([
      { code: "step_failed", message: "first" },
      { code: "step_timeout", message: "second" },
    ]);
    expect(Object.isFrozen(aggregate.errors)).toBe(true);
    expect(Object.isFrozen(aggregate.failures)).toBe(true);
    expect(() => new WorkflowAggregateError([])).toThrow(/invalid_aggregate_errors/);
    expect(() => new WorkflowAggregateError(["nope" as never])).toThrow(/invalid_aggregate_errors/);
  });

  it("keeps the typed context surface usable without runtime Node access", async () => {
    const calls: string[] = [];
    const ctx: WorkflowContext = {
      agent<O>(options: { role: string; prompt: string; output: unknown }): Promise<O> {
        calls.push(`agent:${options.role}`);
        return Promise.resolve((options.role === "planner" ? WIRE_PLAN : WIRE_REVIEW) as O);
      },
      session(options: { role: string }): {
        send<O>(options: { prompt: string; output: unknown }): Promise<O>;
      } {
        calls.push(`session:${options.role}`);
        return {
          send<O>(_options: { prompt: string; output: unknown }): Promise<O> {
            return Promise.resolve(WIRE_REVIEW as O);
          },
        };
      },
      parallel<T, R>(items: readonly T[], run: (item: T, index: number) => Promise<R> | R): Promise<R[]> {
        return Promise.all(items.map((item, index) => run(item, index)));
      },
      gate<C extends string>(options: { question: string; choices: readonly C[] }): Promise<C> {
        calls.push(`gate:${options.choices.length}`);
        return Promise.resolve(options.choices[0] as C);
      },
      sleep(ms: number): Promise<void> {
        calls.push(`sleep:${String(ms)}`);
        return Promise.resolve();
      },
      exec(options: { command: string; args?: readonly string[] }): Promise<{
        exitCode: number;
        outputTail: string;
        outputTruncated: boolean;
      }> {
        calls.push(`exec:${options.command}`);
        return Promise.resolve({ exitCode: 0, outputTail: "ok", outputTruncated: false });
      },
    };
    const plan = await ctx.agent({
      role: "planner",
      prompt: WIRE_INPUT.goal,
      output: z.object({ areas: z.array(z.string()).max(12) }),
    });
    const reviews = await ctx.parallel(plan.areas, async (area) =>
      ctx.agent({
        role: "reviewer",
        prompt: `Review ${area} for: ${WIRE_INPUT.goal}`,
        output: z.object({ blocked: z.boolean(), summary: z.string() }),
      }),
    );
    const decision = await ctx.gate({ question: "Accept?", choices: WIRE_GATE_CHOICES });
    await ctx.sleep(10);
    const command = await ctx.exec({ command: "test" });
    expect(command).toEqual({ exitCode: 0, outputTail: "ok", outputTruncated: false });
    expect(plan).toEqual(WIRE_PLAN);
    expect(reviews).toEqual([WIRE_REVIEW, WIRE_REVIEW, WIRE_REVIEW]);
    expect(decision).toBe("accept");
    expect(calls).toEqual([
      "agent:planner",
      "agent:reviewer",
      "agent:reviewer",
      "agent:reviewer",
      "gate:2",
      "sleep:10",
      "exec:test",
    ]);
  });
});

describe("SDK import fence", () => {
  it("keeps Node, adapter and database imports out of every author SDK source file", () => {
    const sdkRoot = fileURLToPath(new URL("..", import.meta.url));
    const srcDir = join(sdkRoot, "src");
    const files = readdirSync(srcDir).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const file of files) {
      const text = readFileSync(join(srcDir, file), "utf8");
      expect(text, file).not.toMatch(/\bfrom\s+["']node:/u);
      expect(text, file).not.toMatch(
        /\bfrom\s+["'](?:assert|buffer|child_process|crypto|fs|http|https|net|os|path|sqlite|stream|url|util|worker_threads|zlib)["']/u,
      );
      expect(text, file).not.toMatch(
        /@earendil-works|@getpaseo|@thaodangspace\/argos-core|argos-web|node:sqlite|child_process/u,
      );
      expect(text, file).not.toMatch(/\brequire\s*\(/u);
    }
    const manifest = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      private?: boolean;
      publishConfig?: { readonly access?: string };
    };
    expect(manifest.private).toBeUndefined();
    expect(manifest.publishConfig?.access).toBe("public");
    expect(manifest.dependencies ?? {}).toEqual({});
    expect(manifest.devDependencies ?? {}).toEqual({});
  });
});
