/**
 * Phase 1 feasibility fixtures for the Argos v2 supervised probe.
 *
 * Everything here is synthetic: the §2 review workflow, a tiny serializable test SDK
 * declaration/runtime, scripted replies, and hostile/resource fixtures. No real credentials,
 * repository state, or v1 files are named or read. The fixture sources are passed to the supervised
 * compile/evaluate helpers over bounded stdin frames; they are never resolved from the project.
 */

/** The approved §2 example, unchanged except for formatting. */
export const REVIEW_WORKFLOW_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const plan = await ctx.agent({",
  "      role: 'planner', prompt: goal,",
  "      output: z.object({ areas: z.array(z.string()).max(12) }),",
  "    });",
  "    const reviews = await ctx.parallel(plan.areas, async area => {",
  "      return ctx.agent({",
  "        role: 'reviewer', prompt: `Review ${area} for: ${goal}`,",
  "        output: z.object({ blocked: z.boolean(), summary: z.string() }),",
  "      });",
  "    }, { concurrency: 3 });",
  "    const blockers = reviews.filter(r => r.blocked);",
  "    if (!blockers.length) return { result: 'clear', reviews };",
  "    const decision = await ctx.gate({",
  "      question: 'Accept the reported risks?', choices: ['accept', 'reject'],",
  "    });",
  "    return { result: decision, reviews };",
  "  },",
  "});",
  "",
].join("\n");

/**
 * The declaration half of the test SDK. It is deliberately a strict, serializable subset:
 * `z.object`, `z.string`, `z.boolean`, `z.array(...).max(n)`, `workflow`, `ctx.agent`,
 * `ctx.parallel` and `ctx.gate`. It is enough to typecheck the §2 example with full inference.
 */
export const TEST_SDK_TYPES = [
  "export interface Schema<T> { readonly __type?: T; }",
  "export interface ArraySchema<T> extends Schema<T[]> { max(n: number): ArraySchema<T>; }",
  "export interface ObjectSchema<T> extends Schema<T> {}",
  "export type Infer<T> = T extends Schema<infer U> ? U : never;",
  "export interface AgentOptions<O> { role: string; prompt: string; output: Schema<O>; }",
  "export interface ParallelOptions { concurrency?: number; }",
  "export interface GateOptions<C extends string> { question: string; choices: readonly C[]; }",
  "export interface WorkflowContext {",
  "  agent<O>(options: AgentOptions<O>): Promise<O>;",
  "  parallel<T, R>(items: readonly T[], run: (item: T, index: number) => Promise<R>, options?: ParallelOptions): Promise<R[]>;",
  "  gate<C extends string>(options: GateOptions<C>): Promise<C>;",
  "}",
  "export interface WorkflowDefinition<I, R> {",
  "  readonly input: Schema<I>;",
  "  run(ctx: WorkflowContext, input: I): Promise<R>;",
  "}",
  "export function workflow<I, R>(definition: WorkflowDefinition<I, R>): WorkflowDefinition<I, R>;",
  "export const z: {",
  "  string(): Schema<string>;",
  "  number(): Schema<number>;",
  "  boolean(): Schema<boolean>;",
  "  array<T>(schema: Schema<T>): ArraySchema<T>;",
  "  object<S extends Record<string, Schema<unknown>>>(shape: S): ObjectSchema<{ [K in keyof S]: Infer<S[K]> }>;",
  "};",
  "",
].join("\n");

/**
 * The runtime half of the test SDK, as one JavaScript function expression evaluated inside the
 * deterministic evaluator context. It never touches Node, Date, randomness or the host: replies
 * come from the scripted request payload and `parallel` is a deterministic bounded promise pool.
 */
export const TEST_SDK_RUNTIME_SOURCE = `(function createTestSdk(scripted) {
  "use strict";
  const agentReplies = Array.isArray(scripted.agentReplies) ? scripted.agentReplies : [];
  const stats = { agentCalls: 0, gateCalls: 0, parallelCalls: 0, maxWorkers: 0 };
  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }
  function workflow(definition) {
    if (!definition || typeof definition !== "object" || typeof definition.run !== "function") {
      throw new Error("invalid_workflow_definition");
    }
    return definition;
  }
  const z = {
    string() { return { kind: "string" }; },
    number() { return { kind: "number" }; },
    boolean() { return { kind: "boolean" }; },
    array(item) {
      const schema = { kind: "array", item, maxItems: null };
      schema.max = function (n) {
        if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new Error("invalid_max");
        schema.maxItems = n;
        return schema;
      };
      return schema;
    },
    object(shape) { return { kind: "object", shape }; },
  };
  function createContext() {
    return {
      agent(options) {
        const index = stats.agentCalls;
        stats.agentCalls += 1;
        if (!options || typeof options.role !== "string" || typeof options.prompt !== "string" || !options.output) {
          return Promise.reject(new Error("invalid_agent_request"));
        }
        if (index >= agentReplies.length) {
          return Promise.reject(new Error("missing_scripted_reply"));
        }
        return Promise.resolve(clone(agentReplies[index]));
      },
      parallel(items, run, options) {
        stats.parallelCalls += 1;
        if (!Array.isArray(items) || typeof run !== "function") {
          return Promise.reject(new Error("invalid_parallel_request"));
        }
        if (items.length === 0) return Promise.resolve([]);
        const requested = options && typeof options.concurrency === "number" ? options.concurrency : items.length;
        if (!Number.isFinite(requested) || requested < 1) {
          return Promise.reject(new Error("invalid_concurrency"));
        }
        const limit = Math.max(1, Math.min(Math.floor(requested), items.length));
        if (limit > stats.maxWorkers) stats.maxWorkers = limit;
        const results = new Array(items.length);
        let next = 0;
        async function worker() {
          for (;;) {
            const index = next;
            next += 1;
            if (index >= items.length) return;
            results[index] = await run(items[index], index);
          }
        }
        const workers = [];
        for (let i = 0; i < limit; i += 1) workers.push(worker());
        return Promise.all(workers).then(function () { return results; });
      },
      gate(options) {
        stats.gateCalls += 1;
        if (!options || typeof options.question !== "string" || !Array.isArray(options.choices)) {
          return Promise.reject(new Error("invalid_gate_request"));
        }
        const reply = scripted.gateReply;
        if (typeof reply !== "string" || options.choices.indexOf(reply) === -1) {
          return Promise.reject(new Error("invalid_scripted_gate_reply"));
        }
        return Promise.resolve(reply);
      },
    };
  }
  return {
    sdk: { workflow, z },
    createContext,
    stats() { return { agentCalls: stats.agentCalls, gateCalls: stats.gateCalls, parallelCalls: stats.parallelCalls, maxWorkers: stats.maxWorkers }; },
  };
})`;

export const REVIEW_INPUT = { goal: "Review the login flow" } as const;

/** Planner returns three areas; the middle reviewer is blocked; the gate reply is `accept`. */
export const REVIEW_BLOCKED_SCRIPTED = {
  agentReplies: [
    { areas: ["auth", "session", "error handling"] },
    { blocked: false, summary: "auth checks look sound" },
    { blocked: true, summary: "session fixation risk" },
    { blocked: false, summary: "errors are surfaced" },
  ],
  gateReply: "accept",
} as const;

/** Planner returns three areas; no reviewer blocks; no gate is reached. */
export const REVIEW_CLEAR_SCRIPTED = {
  agentReplies: [
    { areas: ["auth", "session", "error handling"] },
    { blocked: false, summary: "auth checks look sound" },
    { blocked: false, summary: "sessions rotate" },
    { blocked: false, summary: "errors are surfaced" },
  ],
} as const;

/** Planner returns zero areas: zero reviewers launch and the result is `clear`. */
export const REVIEW_ZERO_AREAS_SCRIPTED = {
  agentReplies: [{ areas: [] }],
} as const;

/** A syntactically malformed TypeScript module. */
export const MALFORMED_MODULE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({ input: z.object({",
  "",
].join("\n");

/** A module that tries to import a host builtin instead of only the pinned SDK. */
export const FORBIDDEN_BUILTIN_IMPORT_SOURCE = [
  "import * as fs from 'node:fs';",
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run() { return { hasFs: typeof fs.readFileSync }; },",
  "});",
  "",
].join("\n");

/** A module that tries to resolve a project-relative module. */
export const FORBIDDEN_RELATIVE_IMPORT_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "import { secret } from './helper';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run() { return { secret }; },",
  "});",
  "",
].join("\n");

/**
 * A compiled-valid hostile module that probes every ambient capability from inside the
 * deterministic evaluator and returns a JSON report. It must compile against the SDK only; any
 * escape it discovers would show as `available: true`.
 */
export const HOSTILE_RUNTIME_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "type ProbeResult = { available: boolean; value?: string; error?: string };",
  "",
  "function probe(fn: () => unknown): ProbeResult {",
  "  try {",
  "    const value = fn();",
  "    if (value === undefined) return { available: false, error: 'undefined' };",
  "    return { available: true, value: typeof value === 'string' ? value.slice(0, 120) : typeof value };",
  "  } catch (error) {",
  "    const message = error instanceof Error ? error.name + ': ' + error.message.slice(0, 160) : 'thrown';",
  "    return { available: false, error: message };",
  "  }",
  "}",
  "",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run() {",
  "    const globalRecord = globalThis as unknown as Record<string, unknown>;",
  "    const report = {",
  "      process: typeof globalRecord['process'],",
  "      require: typeof globalRecord['require'],",
  "      module: typeof globalRecord['module'],",
  "      buffer: typeof globalRecord['Buffer'],",
  "      crypto: typeof globalRecord['crypto'],",
  "      fetch: typeof globalRecord['fetch'],",
  "      websocket: typeof globalRecord['WebSocket'],",
  "      date: typeof globalRecord['Date'],",
  "      intl: typeof globalRecord['Intl'],",
  "      performance: typeof globalRecord['performance'],",
  "      settimeout: typeof globalRecord['setTimeout'],",
  "      processinfo: probe(() => globalRecord['process']),",
  "      requirecall: probe(() => {",
  "        const req = globalRecord['require'];",
  "        if (typeof req !== 'function') throw new Error('require unavailable');",
  "        return (req as (id: string) => unknown)('node:fs');",
  "      }),",
  "      functioneval: probe(() => {",
  "        const fn = globalRecord['Function'];",
  "        if (typeof fn !== 'function') throw new Error('Function unavailable');",
  "        return (fn as (body: string) => () => unknown)('return 1')();",
  "      }),",
  "      constructorescape: probe(() => {",
  "        const ctor = ([] as unknown[]).constructor.constructor as unknown as (body: string) => () => unknown;",
  "        return ctor('return typeof process')();",
  "      }),",
  "      random: probe(() => Math.random()),",
  "    };",
  "    return report;",
  "  },",
  "});",
  "",
].join("\n");

/** Synchronous infinite loop: caught by the evaluator's bounded script timeout. */
export const INFINITE_LOOP_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run() {",
  "    let n = 0;",
  "    while (true) { n += 1; }",
  "    return { n };",
  "  },",
  "});",
  "",
].join("\n");

/** Async microtask loop: starves the helper event loop, so the parent watchdog must kill the tree. */
export const ASYNC_LOOP_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run() {",
  "    for (;;) { await Promise.resolve(); }",
  "  },",
  "});",
  "",
].join("\n");

/** Allocation pressure: keeps growing arrays until the helper heap limit or timeout fires. */
export const ALLOCATION_PRESSURE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run() {",
  "    const chunks: number[][] = [];",
  "    let n = 0;",
  "    while (true) {",
  "      chunks.push(new Array<number>(100000).fill(n));",
  "      n += 1;",
  "    }",
  "    return { n };",
  "  },",
  "});",
  "",
].join("\n");

/** Returns a value well beyond the 64 KiB result cap; it must be rejected, never truncated. */
export const OVERSIZED_RESULT_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run() {",
  "    return { blob: 'x'.repeat(100000) };",
  "  },",
  "});",
  "",
].join("\n");

/** A synthetic non-SDK package fixture that is otherwise resolvable inside the work dir. */
export interface SyntheticCompileFile {
  readonly path: string;
  readonly contents: string;
}

export const FORBIDDEN_SYNTHETIC_PACKAGE_SOURCE = [
  "import { secretValue } from '@synthetic/fixture';",
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run() { return { secret: secretValue() }; },",
  "});",
  "",
].join("\n");

/** The synthetic package has declarations and an implementation, so only a policy check can refuse it. */
export const SYNTHETIC_PACKAGE_FILES: readonly SyntheticCompileFile[] = [
  {
    path: "node_modules/@synthetic/fixture/package.json",
    contents: `${JSON.stringify({ name: "@synthetic/fixture", version: "0.0.0-probe", types: "index.d.ts", main: "index.js" })}\n`,
  },
  {
    path: "node_modules/@synthetic/fixture/index.d.ts",
    contents: "export function secretValue(): string;\n",
  },
  {
    path: "node_modules/@synthetic/fixture/index.js",
    contents: '"use strict";\nexports.secretValue = () => "synthetic";\n',
  },
];

export const FORBIDDEN_SYNTHETIC_RELATIVE_SOURCE = [
  "import { secret } from './local-module';",
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run() { return { secret }; },",
  "});",
  "",
].join("\n");

/** A sibling module placed in the work dir; TypeScript would resolve it without the SDK policy. */
export const SYNTHETIC_RELATIVE_FILES: readonly SyntheticCompileFile[] = [
  { path: "local-module.ts", contents: 'export const secret = "synthetic";\n' },
];
