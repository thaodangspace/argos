/**
 * Issue #55 gate comment runtime, replay and contract tests.
 *
 * Exercises the pinned SDK runtime in-process with deterministic history, plus the strict gate
 * result validator. Covers opt-in result objects, null comments, legacy artifact parsing and
 * exact comment bounds without truncation.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import {
  GATE_COMMENT_LIMIT,
  parseGateResultValue,
  validateCommandEnvelope,
} from "../../src/v2/contracts.js";
import { canonicalJson, canonicalJsonDigest } from "../../src/v2/json.js";

interface RuntimeContext {
  gate(options: Record<string, unknown>): Promise<unknown>;
}

interface RuntimeInstance {
  readonly sdk: {
    readonly workflow: (definition: Record<string, unknown>) => Record<string, unknown>;
    readonly z: { object(shape: Record<string, unknown>): Record<string, unknown> };
  };
  createReplayRuntime(config: Record<string, unknown>): {
    createContext(): Record<string, unknown>;
    start(definition: Record<string, unknown>, ctx: Record<string, unknown>, input: unknown): void;
  };
}

let runtimeInstance: RuntimeInstance | undefined;

function sdkRuntime(): RuntimeInstance {
  if (runtimeInstance === undefined) {
    const source = readFileSync(
      fileURLToPath(new URL("../../assets/v2/argos-sdk-runtime.js", import.meta.url)),
      "utf8",
    );
    runtimeInstance = vm.runInThisContext(source, {
      filename: "argos-sdk-runtime.js",
    }) as RuntimeInstance;
  }
  return runtimeInstance;
}

async function runRuntime(options: {
  readonly history: readonly unknown[];
  readonly run: (ctx: RuntimeContext) => Promise<unknown> | unknown;
  readonly gateOptionsWithComment?: boolean;
}): Promise<Record<string, unknown>> {
  const runtime = sdkRuntime();
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  delete globalRecord["__argosReplayOutcome"];
  const branchStorage = new AsyncLocalStorage<unknown>();
  const instance = runtime.createReplayRuntime({
    runId: "run-gate-comment",
    invocationId: "invocation-gate-comment",
    history: options.history,
    limits: { maxFanout: 12, maxConcurrentWorkersPerRun: 3 },
    ...(options.gateOptionsWithComment === undefined
      ? {}
      : { gateOptionsWithComment: options.gateOptionsWithComment }),
    branchContext: {
      run<T>(branch: unknown, fn: () => T): T {
        return branchStorage.run(branch, fn);
      },
      get(): unknown {
        return branchStorage.getStore();
      },
    },
  });
  const definition = runtime.sdk.workflow({
    input: runtime.sdk.z.object({}),
    run: options.run,
  });
  instance.start(definition, instance.createContext(), {});
  try {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const raw = globalRecord["__argosReplayOutcome"];
      if (typeof raw === "string") {
        const parsed = JSON.parse(raw) as {
          readonly ok: boolean;
          readonly outcome?: Record<string, unknown>;
        };
        if (!parsed.ok) throw new Error("runtime emitted a failure envelope");
        return parsed.outcome as Record<string, unknown>;
      }
    }
    throw new Error("runtime did not produce an outcome");
  } finally {
    delete globalRecord["__argosReplayOutcome"];
  }
}

function gateHistory(input: {
  readonly args: Record<string, unknown>;
  readonly status: "pending" | "settled";
  readonly result: unknown;
}): Record<string, unknown> {
  return {
    key: "run-gate-comment::0",
    branchPath: "",
    ordinal: 0,
    kind: "gate",
    status: input.status,
    argCanonical: canonicalJson(input.args),
    schemaCanonical: null,
    argDigest: canonicalJsonDigest(input.args),
    schemaDigest: null,
    branchCount: null,
    concurrency: null,
    result: input.result,
    failure: null,
  };
}

const BASE_ARGS = { question: "Is this plan correct?", choices: ["accept", "revise"] };

describe("issue #55 gate comment runtime and contracts", () => {
  it("emits withComment only when opted in and returns the committed {choice, comment} object", async () => {
    const blocked = await runRuntime({
      history: [],
      run: async (ctx) => {
        const answer = await ctx.gate({ ...BASE_ARGS, withComment: true });
        return { answer };
      },
    });
    expect(blocked["kind"]).toBe("blocked");
    expect(blocked["commands"]).toEqual([
      {
        kind: "gate",
        branchPath: "",
        ordinal: 0,
        args: { ...BASE_ARGS, withComment: true },
        schema: null,
      },
    ]);

    const optedInArgs = { ...BASE_ARGS, withComment: true };
    const settled = await runRuntime({
      history: [
        gateHistory({
          args: optedInArgs,
          status: "settled",
          result: { choice: "revise", comment: "Split phase 2." },
        }),
      ],
      run: async (ctx) => {
        const answer = await ctx.gate({ ...BASE_ARGS, withComment: true });
        return { answer };
      },
    });
    expect(settled).toEqual({
      kind: "complete",
      consumed: [
        {
          key: "run-gate-comment::0",
          branchPath: "",
          ordinal: 0,
          kind: "gate",
          args: optedInArgs,
          schema: null,
        },
      ],
      result: { answer: { choice: "revise", comment: "Split phase 2." } },
    });

    const nullComment = await runRuntime({
      history: [
        gateHistory({
          args: optedInArgs,
          status: "settled",
          result: { choice: "accept", comment: null },
        }),
      ],
      run: async (ctx) => {
        const answer = await ctx.gate({ ...BASE_ARGS, withComment: true });
        return { answer };
      },
    });
    expect(nullComment).toMatchObject({
      kind: "complete",
      result: { answer: { choice: "accept", comment: null } },
    });

    // Explicit false normalizes away so canonical arguments and legacy digests are unchanged.
    const explicitFalse = await runRuntime({
      history: [],
      run: async (ctx) => {
        const decision = await ctx.gate({ ...BASE_ARGS, withComment: false });
        return { decision };
      },
    });
    expect(explicitFalse["commands"]).toEqual([
      {
        kind: "gate",
        branchPath: "",
        ordinal: 0,
        args: BASE_ARGS,
        schema: null,
      },
    ]);
  });

  it("keeps legacy result strings and pre-#55 artifact parsing unchanged", async () => {
    const legacyArgs = BASE_ARGS;
    const legacyHistory = [
      gateHistory({ args: legacyArgs, status: "settled", result: "accept" }),
    ];
    const settled = await runRuntime({
      history: legacyHistory,
      gateOptionsWithComment: false,
      run: async (ctx) => {
        const decision = await ctx.gate(BASE_ARGS);
        return { decision };
      },
    });
    expect(settled).toMatchObject({
      kind: "complete",
      result: { decision: "accept" },
    });

    const legacyRejects = await runRuntime({
      history: [],
      gateOptionsWithComment: false,
      run: async (ctx) => {
        await ctx.gate({ ...BASE_ARGS, withComment: true });
        return { ok: true };
      },
    });
    expect(legacyRejects).toMatchObject({
      kind: "fatal",
      code: "policy_violation",
      reason: "invalid_arguments",
    });

    const currentWithOldResult = await runRuntime({
      history: [gateHistory({ args: BASE_ARGS, status: "settled", result: "accept" })],
      run: async (ctx) => {
        const decision = await ctx.gate({ ...BASE_ARGS, withComment: true });
        return { decision };
      },
    });
    expect(currentWithOldResult).toMatchObject({
      kind: "fatal",
      code: "nondeterministic_workflow",
      reason: "argument",
    });

    const optedInWithStringResult = await runRuntime({
      history: [
        gateHistory({
          args: { ...BASE_ARGS, withComment: true },
          status: "settled",
          result: "accept",
        }),
      ],
      run: async (ctx) => {
        await ctx.gate({ ...BASE_ARGS, withComment: true });
        return { ok: true };
      },
    });
    expect(optedInWithStringResult).toMatchObject({
      kind: "fatal",
      code: "policy_violation",
      reason: "invalid_result",
    });
  });

  it("bounds comments at 4000 characters and validates result objects strictly", () => {
    const args = { ...BASE_ARGS, withComment: true };
    const atLimit = "c".repeat(GATE_COMMENT_LIMIT);
    expect(parseGateResultValue({ choice: "revise", comment: atLimit }, args)).toEqual({
      choice: "revise",
      comment: atLimit,
    });
    expect(() =>
      parseGateResultValue({ choice: "revise", comment: `${atLimit}c` }, args),
    ).toThrow(/4000/u);
    expect(() => parseGateResultValue("revise", args)).toThrow();
    expect(parseGateResultValue("accept", BASE_ARGS)).toBe("accept");
    expect(() => parseGateResultValue({ choice: "accept", comment: null }, BASE_ARGS)).toThrow();
    expect(() => parseGateResultValue({ choice: "unknown", comment: null }, args)).toThrow();

    const commandArgs = { ...BASE_ARGS, withComment: true };
    const command = validateCommandEnvelope({
      protocol: 1,
      version: 1,
      type: "command",
      invocationId: "invocation-gate-comment",
      runId: "run-gate-comment",
      branchPath: "",
      ordinal: 0,
      kind: "gate",
      args: commandArgs,
      schema: null,
      argDigest: canonicalJsonDigest(commandArgs),
      schemaDigest: null,
      branchCount: null,
      concurrency: null,
    });
    expect(command.kind).toBe("gate");
    expect(() =>
      validateCommandEnvelope({
        protocol: 1,
        version: 1,
        type: "command",
        invocationId: "invocation-gate-comment",
        runId: "run-gate-comment",
        branchPath: "",
        ordinal: 0,
        kind: "gate",
        args: { ...BASE_ARGS, withComment: false },
        schema: null,
        argDigest: canonicalJsonDigest({ ...BASE_ARGS, withComment: false }),
        schemaDigest: null,
        branchCount: null,
        concurrency: null,
      }),
    ).toThrow(/invalid_command|GateArgs|withComment/u);
  });
});
