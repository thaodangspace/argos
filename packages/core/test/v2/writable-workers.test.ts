/**
 * Phase 1 writable-workers unit tests (process-free).
 *
 * Covers the optional per-call `write` intent: SDK runtime validation on ordinary and parallel
 * branch calls, old omitted/read-only byte and digest compatibility, legacy fixture validation,
 * bridge/history decoding, and replay divergence before any command is emitted. No process,
 * socket, home or real executor is used.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { afterEach, describe, expect, it } from "vitest";

import {
  AGENT_WRITE_MODES,
  agentWriteModeOfArgs,
  normalizeAgentCommandArgs,
  schemaDigest,
  validateArtifactEnvelope,
  validateCommandEnvelope,
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  type AgentCommandArgs,
  type SchemaDescriptor,
} from "../../src/v2/contracts.js";
import {
  ReplayAgentCommandDraftSchema,
  validateReplayOutcome,
  validateReplayRequest,
  type HelperReplayRequest,
  type ReplayOutcome,
} from "../../src/v2/evaluator/bridge.js";
import {
  evaluatorHistory,
  historyDocumentBytes,
  historyEntryDigests,
  validateHistoryDocument,
} from "../../src/v2/durable/history.js";
import { requestDigestFor, requestSourceDigest } from "../../src/v2/durable/receipts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import {
  canonicalJson,
  canonicalJsonByteLength,
  canonicalJsonDigest,
} from "../../src/v2/json.js";
import { legacyWritableWorkersFixture } from "./fixtures/writable-workers-legacy.js";
import {
  resolveCallWorkerWriteMode,
  validateV2Policy,
  type WorkerWriteMode,
} from "../../src/v2/policy.js";
import {
  decideSharedWorkerAccess,
  resolveWorkerAccess,
} from "../../src/v2/adapters/access.js";
import type {
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
} from "../../src/v2/adapters/port.js";
import { createHcWorkerAdapter, HC_WORKER_CAPABILITIES } from "../../src/v2/adapters/hc.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import {
  PINNED_COMPILER_VERSION,
  PINNED_SDK_VERSION,
} from "../../src/v2/evaluator/compiler.js";
import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import { V2Host } from "../../src/v2/durable/host.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import type { ReplayConsumedEntry } from "../../src/v2/evaluator/bridge.js";
import { createFakeHcPort } from "./fakes/hc.js";
import { encodeFramedStructuredResult } from "../../src/v2/adapters/result.js";
import type { CheckoutResolution } from "../../src/v2/platform/checkout.js";

const fixture = legacyWritableWorkersFixture;
const ROOT_SCHEMA = fixture.operations.root.schema as unknown as SchemaDescriptor;
const ROOT_SCHEMA_DIGEST = fixture.operations.root.schemaDigest;

function expectCode(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof ArgosV2Error)) {
    throw new Error(`expected ArgosV2Error ${code}, got ${String(thrown)}`);
  }
  expect(thrown.code, thrown.message).toBe(code);
}

function commandFor(
  args: Record<string, unknown>,
  argDigest = canonicalJsonDigest(args),
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "command",
    invocationId: "invocation-ww",
    runId: "run-ww",
    branchPath: "",
    ordinal: 0,
    kind: "agent",
    args,
    schema: ROOT_SCHEMA,
    argDigest,
    schemaDigest: ROOT_SCHEMA_DIGEST,
    branchCount: null,
    concurrency: null,
    ...overrides,
  };
}

function clonedHistory(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(fixture.completed.history)) as Record<string, unknown>;
}

function replayHistoryFor(runId: string, history: Record<string, unknown>): HelperReplayRequest["history"] {
  const validated = validateHistoryDocument(history, fixture.completed.history.runId);
  return evaluatorHistory(validated.entries).map((entry) => {
    const key = `${runId}:${entry.branchPath}:${String(entry.ordinal)}`;
    return { ...entry, key };
  });
}

function runtimeFailure(code: string, reason: string | null) {
  return { kind: "fatal", code, reason };
}

function replayOutcome(outcome: unknown): Record<string, unknown> {
  if (typeof outcome !== "object" || outcome === null) {
    throw new Error(`runtime outcome was not an object: ${String(outcome)}`);
  }
  return outcome as Record<string, unknown>;
}

interface RuntimeOutcome {
  readonly ok: boolean;
  readonly outcome?: Record<string, unknown>;
  readonly error?: Record<string, unknown>;
}

interface RuntimeContext {
  agent(options: Record<string, unknown>): Promise<unknown>;
  parallel<T, R>(
    items: readonly T[],
    run: (item: T, index: number) => Promise<R> | R,
    options?: { readonly concurrency?: number },
  ): Promise<R[]>;
}

interface RuntimeInstance {
  readonly sdk: {
    readonly workflow: (definition: Record<string, unknown>) => Record<string, unknown>;
    readonly z: {
      object(shape: Record<string, unknown>): Record<string, unknown>;
    };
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
  readonly runId?: string;
  readonly input?: unknown;
}): Promise<Record<string, unknown>> {
  const runtime = sdkRuntime();
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  delete globalRecord["__argosReplayOutcome"];
  const branchStorage = new AsyncLocalStorage<unknown>();
  const branchContext = {
    run<T>(branch: unknown, fn: () => T): T {
      return branchStorage.run(branch, fn);
    },
    get(): unknown {
      return branchStorage.getStore();
    },
  };
  const instance = runtime.createReplayRuntime({
    runId: options.runId ?? "run-ww",
    invocationId: "invocation-ww",
    history: options.history,
    limits: { maxFanout: 12, maxConcurrentWorkersPerRun: 3 },
    branchContext,
  });
  const definition = runtime.sdk.workflow({
    input: runtime.sdk.z.object({}),
    run: options.run,
  });
  instance.start(definition, instance.createContext(), options.input ?? {});
  try {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const raw = globalRecord["__argosReplayOutcome"];
      if (typeof raw === "string") {
        const parsed = JSON.parse(raw) as RuntimeOutcome;
        if (!parsed.ok) throw new Error("runtime emitted a failure envelope");
        return replayOutcome(parsed.outcome);
      }
    }
    throw new Error("runtime did not produce an outcome");
  } finally {
    delete globalRecord["__argosReplayOutcome"];
  }
}

const OUTPUT_SCHEMA = () => ({ descriptor: { kind: "string" } });
const HISTORY_ROOT_OUTPUT = () => ({ descriptor: fixture.operations.root.schema });
const HISTORY_BRANCH_OUTPUT = () => ({ descriptor: fixture.operations.branch.schema });

describe("writable-workers legacy fixture compatibility", () => {
  it("keeps the captured old artifact, receipt digest and history bytes unchanged", () => {
    const artifact = validateArtifactEnvelope(fixture.completed.artifact);
    expect(artifact.source.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(artifact.versions).toEqual(fixture.completed.artifact.versions);
    expect(canonicalJsonDigest(artifact)).toBe(fixture.completed.artifactDigest);
    expect(canonicalJsonDigest(validateArtifactEnvelope(fixture.unfinished.artifact))).toBe(
      fixture.unfinished.artifactDigest,
    );

    const sourceDigest = requestSourceDigest(fixture.completed.source);
    expect(sourceDigest).toBe(fixture.sourceDigest);
    expect(sourceDigest).toBe(fixture.completed.artifact.source.sha256);
    expect(fixture.completed.receipt.artifactDigest).toBe(fixture.completed.artifactDigest);
    const requestDigest = requestDigestFor({
      homeIdentity: fixture.completed.receipt.homeIdentity,
      sourceSha256: sourceDigest,
      projectRoot: fixture.completed.projectRoot,
      input: fixture.completed.input as never,
      options: fixture.completed.submittedOptions as never,
    });
    expect(requestDigest).toBe(fixture.completed.receipt.requestDigest);
    expect(
      requestDigestFor({
        homeIdentity: fixture.unfinished.receipt.homeIdentity,
        sourceSha256: requestSourceDigest(fixture.unfinished.source),
        projectRoot: fixture.unfinished.projectRoot,
        input: fixture.unfinished.input as never,
        options: fixture.unfinished.submittedOptions as never,
      }),
    ).toBe(fixture.unfinished.receipt.requestDigest);

    for (const [label, expected] of [
      ["completed", fixture.completed],
      ["unfinished", fixture.unfinished],
    ] as const) {
      const validated = validateHistoryDocument(expected.history, expected.history.runId);
      expect(label).toBeTruthy();
      expect(canonicalJson(validated)).toBe(expected.historyCanonical);
      expect(canonicalJsonByteLength(validated)).toBe(expected.historyBytes);
      expect(canonicalJsonDigest(validated)).toBe(expected.historyDigest);
      expect(historyDocumentBytes(validated)).toBe(expected.historyBytes);
      expect(validated.result).toEqual(
        label === "completed" ? fixture.completed.result : null,
      );
    }
    const unfinished = validateHistoryDocument(
      fixture.unfinished.history,
      fixture.unfinished.history.runId,
    );
    expect(unfinished.status).toBe("waiting");
    expect(unfinished.entries.map((entry) => [entry.kind, entry.status])).toEqual([
      ["agent", "settled"],
      ["gate", "pending"],
    ]);

    expect(fixture.operations.root.args).toEqual({ role: "planner", prompt: "Plan legacy" });
    expect(canonicalJson(fixture.operations.root.args)).toBe(
      '{"prompt":"Plan legacy","role":"planner"}',
    );
    expect(canonicalJsonDigest(fixture.operations.root.args)).toBe(
      fixture.operations.root.argDigest,
    );
    expect(canonicalJson(fixture.operations.parallel.args)).toBe(
      '{"concurrency":1,"items":["auth"]}',
    );
    expect(historyEntryDigests({ args: fixture.operations.parallel.args as never, schema: null })).toEqual({
      argDigest: fixture.operations.parallel.argDigest,
      schemaDigest: null,
    });
    expect(fixture.operations.branch.args).toEqual({ role: "reviewer", prompt: "Review auth" });
    expect(canonicalJsonDigest(fixture.operations.branch.args)).toBe(
      fixture.operations.branch.argDigest,
    );
  });
});

describe("writable-workers command, history and bridge contracts", () => {
  it("normalizes omitted and explicit read-only to the old bytes and rejects malformed intents", () => {
    expect(AGENT_WRITE_MODES).toEqual([
      "read-only",
      "shared-checkout",
      "isolated-worktree",
    ]);
    const oldArgs = fixture.operations.root.args;
    const oldDigest = fixture.operations.root.argDigest;
    const readOnlyRaw = { role: "planner", prompt: "Plan legacy", write: "read-only" };

    expect(normalizeAgentCommandArgs(readOnlyRaw)).toEqual(oldArgs);
    expect(agentWriteModeOfArgs(readOnlyRaw)).toBe("read-only");
    const normalized = validateCommandEnvelope(
      commandFor(readOnlyRaw, oldDigest),
    );
    expect(normalized.kind).toBe("agent");
    if (normalized.kind === "agent") {
      expect(normalized.args).toEqual(oldArgs);
      expect(normalized.args).not.toHaveProperty("write");
      expect(canonicalJsonDigest(normalized.args)).toBe(oldDigest);
    }
    expectCode(
      () => validateCommandEnvelope(commandFor(readOnlyRaw, canonicalJsonDigest(readOnlyRaw))),
      "digest_mismatch",
    );

    for (const write of ["shared-checkout", "isolated-worktree"] as const) {
      const args = { role: "planner", prompt: "Plan legacy", write };
      const envelope = validateCommandEnvelope(commandFor(args));
      expect(envelope.kind).toBe("agent");
      if (envelope.kind === "agent") {
        expect(envelope.args).toEqual(args);
        expect(envelope.args.write).toBe(write);
        expect(envelope.argDigest).toBe(canonicalJsonDigest(args));
        expect(envelope.argDigest).not.toBe(oldDigest);
      }
      expect(agentWriteModeOfArgs(args)).toBe(write);
    }

    for (const write of [null, 1, true, "shared", "", {}]) {
      expectCode(
        () =>
          validateCommandEnvelope(
            commandFor({ role: "planner", prompt: "Plan legacy", write }),
          ),
        "invalid_command",
      );
      expectCode(
        () => normalizeAgentCommandArgs({ role: "planner", prompt: "Plan legacy", write }),
        "invalid_command",
      );
    }
    expectCode(
      () => normalizeAgentCommandArgs({ role: "planner", prompt: "Plan legacy", write: undefined }),
      "invalid_command",
    );
    expectCode(
      () =>
        normalizeAgentCommandArgs({
          role: "planner",
          prompt: "Plan legacy",
          extra: true,
        }),
      "invalid_command",
    );
  });

  it("carries non-default intent and normalizes read-only in history and bridge decoding", () => {
    const shared = clonedHistory();
    const historyEntries = shared["entries"] as Array<Record<string, unknown>>;
    const rootEntry = historyEntries[0] as Record<string, unknown>;
    const sharedArgs = { role: "planner", prompt: "Plan legacy", write: "shared-checkout" as const };
    rootEntry["args"] = sharedArgs;
    rootEntry["argDigest"] = canonicalJsonDigest(sharedArgs);
    const validatedShared = validateHistoryDocument(shared, fixture.completed.history.runId);
    expect(validatedShared.entries[0]?.args).toEqual(sharedArgs);
    expect(
      evaluatorHistory(validatedShared.entries).find((entry) => entry.branchPath === "" && entry.ordinal === 0)
        ?.argCanonical,
    ).toBe('{"prompt":"Plan legacy","role":"planner","write":"shared-checkout"}');

    const explicitReadOnly = clonedHistory();
    const readOnlyEntry = (explicitReadOnly["entries"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    readOnlyEntry["args"] = { role: "planner", prompt: "Plan legacy", write: "read-only" };
    readOnlyEntry["argDigest"] = fixture.operations.root.argDigest;
    const validatedReadOnly = validateHistoryDocument(
      explicitReadOnly,
      fixture.completed.history.runId,
    );
    expect(validatedReadOnly.entries[0]?.args).toEqual(fixture.operations.root.args);
    expect(canonicalJson(validatedReadOnly)).toBe(fixture.completed.historyCanonical);

    const malformed = clonedHistory();
    const malformedEntry = (malformed["entries"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    (malformedEntry["args"] as Record<string, unknown>)["write"] = "shared";
    malformedEntry["argDigest"] = canonicalJsonDigest(malformedEntry["args"]);
    expectCode(
      () => validateHistoryDocument(malformed, fixture.completed.history.runId),
      "invalid_run_state",
    );

    const replayRequest: HelperReplayRequest = {
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "helper_request",
      channelId: "0".repeat(32),
      mode: "replay",
      invocationId: "invocation-ww",
      runId: "run-ww",
      compiled: "exports.default = {};",
      sdkRuntime: "(function(){return {}})()",
      input: fixture.completed.input as never,
      history: [
        {
          key: "run-ww::0",
          branchPath: "",
          ordinal: 0,
          kind: "agent",
          status: "settled",
          argCanonical: canonicalJson(sharedArgs),
          schemaCanonical: canonicalJson(ROOT_SCHEMA),
          argDigest: canonicalJsonDigest(sharedArgs),
          schemaDigest: schemaDigest(ROOT_SCHEMA),
          branchCount: null,
          concurrency: null,
          result: { ok: "yes" },
          failure: null,
        },
      ],
      wallMs: 1000,
      maxFanout: 12,
      maxConcurrentWorkersPerRun: 3,
    };
    expect(() => validateReplayRequest(replayRequest)).not.toThrow();
    const replayEntry = replayRequest.history[0];
    if (replayEntry === undefined) throw new Error("missing replay entry");
    const malformedRequest: HelperReplayRequest = {
      ...replayRequest,
      history: [
        {
          ...replayEntry,
          argCanonical: canonicalJson({
            role: "planner",
            prompt: "Plan legacy",
            write: "shared",
          }),
          argDigest: canonicalJsonDigest({
            role: "planner",
            prompt: "Plan legacy",
            write: "shared",
          }),
        },
      ],
    };
    expectCode(() => validateReplayRequest(malformedRequest), "invalid_result");

    const draft = {
      kind: "agent" as const,
      branchPath: "",
      ordinal: 0,
      args: sharedArgs,
      schema: ROOT_SCHEMA,
    };
    expect(ReplayAgentCommandDraftSchema.safeParse(draft).success).toBe(true);
    expect(
      ReplayAgentCommandDraftSchema.safeParse({
        ...draft,
        args: { ...sharedArgs, write: "shared" },
      }).success,
    ).toBe(false);
    const outcome: ReplayOutcome = {
      kind: "blocked",
      commands: [draft],
      pendingKeys: [],
      consumed: [],
    };
    expect(() => validateReplayOutcome(outcome)).not.toThrow();
    const readOnlyOutcome: ReplayOutcome = {
      kind: "blocked",
      commands: [
        {
          ...draft,
          args: { role: "planner", prompt: "Plan legacy", write: "read-only" },
        },
      ],
      pendingKeys: [],
      consumed: [],
    };
    expect(() => validateReplayOutcome(readOnlyOutcome)).not.toThrow();
    expectCode(
      () =>
        validateReplayOutcome({
          ...outcome,
          commands: [
            {
              ...draft,
              args: { ...sharedArgs, write: "shared" },
            },
          ],
        } as never),
      "invalid_command",
    );

    const parallelEntry = fixture.operations.parallel;
    expect(canonicalJson(parallelEntry.args)).toBe('{"concurrency":1,"items":["auth"]}');
    expect(historyEntryDigests({ args: parallelEntry.args as never, schema: null })).toEqual({
      argDigest: parallelEntry.argDigest,
      schemaDigest: null,
    });
  });
});

describe("writable-workers bundled SDK runtime asset", () => {
  it("carries write intent on ordinary and branch calls and normalizes omitted/read-only", async () => {
    const output = OUTPUT_SCHEMA();
    const root = (write?: unknown) => async (ctx: RuntimeContext) => {
      const options: Record<string, unknown> = { role: "planner", prompt: "Plan legacy", output };
      if (write !== undefined) options["write"] = write;
      await ctx.agent(options);
      return { ok: "done" };
    };
    const omitted = await runRuntime({ history: [], run: root() });
    expect(omitted["kind"]).toBe("blocked");
    expect(omitted["commands"]).toEqual([
      {
        kind: "agent",
        branchPath: "",
        ordinal: 0,
        args: { role: "planner", prompt: "Plan legacy" },
        schema: (output as { descriptor: unknown }).descriptor,
      },
    ]);
    const explicitReadOnly = await runRuntime({ history: [], run: root("read-only") });
    expect(explicitReadOnly["commands"]).toEqual(omitted["commands"]);

    for (const write of ["shared-checkout", "isolated-worktree"] as const) {
      const outcome = await runRuntime({ history: [], run: root(write) });
      expect(outcome["commands"]).toEqual([
        {
          kind: "agent",
          branchPath: "",
          ordinal: 0,
          args: { role: "planner", prompt: "Plan legacy", write },
          schema: (output as { descriptor: unknown }).descriptor,
        },
      ]);
    }

    const containerKey = "run-ww::0";
    const containerArgs = { items: ["auth"], concurrency: 1 };
    const containerHistory = [
      {
        key: containerKey,
        branchPath: "",
        ordinal: 0,
        kind: "parallel",
        status: "settled",
        argCanonical: canonicalJson(containerArgs),
        schemaCanonical: null,
        schemaDigest: null,
        argDigest: canonicalJsonDigest(containerArgs),
        branchCount: 1,
        concurrency: 1,
        result: null,
        failure: null,
      },
    ];
    const branch = (write?: unknown) => async (ctx: RuntimeContext) => {
      const rows = await ctx.parallel(
        ["auth"],
        async (area: string) => {
          const options: Record<string, unknown> = {
            role: "reviewer",
            prompt: `Review ${area}`,
            output,
          };
          if (write !== undefined) options["write"] = write;
          return ctx.agent(options);
        },
        { concurrency: 1 },
      );
      return { rows };
    };
    const branchOmitted = await runRuntime({ history: containerHistory, run: branch() });
    expect(branchOmitted["kind"]).toBe("blocked");
    const branchCommands = branchOmitted["commands"] as Array<Record<string, unknown>>;
    expect(branchCommands).toHaveLength(1);
    expect(branchCommands[0]).toMatchObject({
      kind: "agent",
      branchPath: "0.0",
      ordinal: 0,
      args: { role: "reviewer", prompt: "Review auth" },
    });
    expect(branchCommands[0]?.["args"]).not.toHaveProperty("write");
    const branchReadOnly = await runRuntime({ history: containerHistory, run: branch("read-only") });
    expect(branchReadOnly["commands"]).toEqual(branchOmitted["commands"]);
    for (const write of ["shared-checkout", "isolated-worktree"] as const) {
      const outcome = await runRuntime({ history: containerHistory, run: branch(write) });
      const commands = outcome["commands"] as Array<Record<string, unknown>>;
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({
        kind: "agent",
        branchPath: "0.0",
        args: { role: "reviewer", prompt: "Review auth", write },
      });
    }
  });

  it("rejects malformed or unknown write values even from untyped callers", async () => {
    const output = OUTPUT_SCHEMA();
    const getterOptions = (): Record<string, unknown> => {
      const options: Record<string, unknown> = {
        role: "planner",
        prompt: "Plan legacy",
        output,
      };
      Object.defineProperty(options, "write", {
        enumerable: true,
        get: () => "shared-checkout",
      });
      return options;
    };
    for (const value of [null, 1, true, "shared", "", {}, [], () => "shared-checkout"]) {
      const outcome = await runRuntime({
        history: [],
        run: async (ctx) => {
          await ctx.agent({
            role: "planner",
            prompt: "Plan legacy",
            output,
            write: value,
          });
          return { ok: "done" };
        },
      });
      expect(outcome).toMatchObject(runtimeFailure("policy_violation", "invalid_arguments"));
    }
    const getter = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.agent(getterOptions());
        return { ok: "done" };
      },
    });
    expect(getter).toMatchObject(runtimeFailure("policy_violation", "invalid_arguments"));

    const undefinedOwn = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.agent({
          role: "planner",
          prompt: "Plan legacy",
          output,
          write: undefined,
        });
        return { ok: "done" };
      },
    });
    expect(undefinedOwn).toMatchObject(runtimeFailure("policy_violation", "invalid_arguments"));
  });

  it("diverges before emitting commands when root or branch intent changes on replay", async () => {
    const changedRoot = await runRuntime({
      history: replayHistoryFor("run-ww", clonedHistory()),
      run: async (ctx) => {
        await ctx.agent({
          role: "planner",
          prompt: "Plan legacy",
          output: HISTORY_ROOT_OUTPUT(),
          write: "shared-checkout",
        });
        return { ok: "done" };
      },
    });
    expect(changedRoot).toMatchObject(replayFailure("nondeterministic_workflow", "argument"));

    const sharedHistory = clonedHistory();
    const sharedRoot = sharedHistory["entries"] as Array<Record<string, unknown>>;
    const sharedArgs = { role: "planner", prompt: "Plan legacy", write: "shared-checkout" as const };
    (sharedRoot[0] as Record<string, unknown>)["args"] = sharedArgs;
    (sharedRoot[0] as Record<string, unknown>)["argDigest"] = canonicalJsonDigest(sharedArgs);
    const droppedIntent = await runRuntime({
      history: replayHistoryFor("run-ww", sharedHistory),
      run: async (ctx) => {
        await ctx.agent({
          role: "planner",
          prompt: "Plan legacy",
          output: HISTORY_ROOT_OUTPUT(),
        });
        return { ok: "done" };
      },
    });
    expect(droppedIntent).toMatchObject(replayFailure("nondeterministic_workflow", "argument"));

    const changedBranch = await runRuntime({
      history: replayHistoryFor("run-ww", clonedHistory()),
      run: async (ctx) => {
        const plan = await ctx.agent({
          role: "planner",
          prompt: "Plan legacy",
          output: HISTORY_ROOT_OUTPUT(),
        });
        void plan;
        const rows = await ctx.parallel(
          ["auth"],
          async (area: string) =>
            ctx.agent({
              role: "reviewer",
              prompt: `Review ${area}`,
              output: HISTORY_BRANCH_OUTPUT(),
              write: "shared-checkout",
            }),
          { concurrency: 1 },
        );
        return { rows };
      },
    });
    expect(changedBranch).toMatchObject(replayFailure("nondeterministic_workflow", "argument"));
  });
});

function replayFailure(code: string, reason: string | null) {
  return runtimeFailure(code, reason);
}

// ------------------------------------------------------------------ Phase 2

const PHASE2_NOW = 1_700_000_000_000;
const PHASE2_SOURCE = "export default {};\n";
const PHASE2_INPUT_SCHEMA = {
  kind: "object" as const,
  shape: { goal: { kind: "string" as const } },
};
const PHASE2_PLAN_SCHEMA = {
  kind: "object" as const,
  shape: { area: { kind: "string" as const } },
};
const phase2TempDirs: string[] = [];

afterEach(() => {
  for (const dir of phase2TempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Phase2Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
}

function makePhase2Fixture(write: WorkerWriteMode = "read-only"): Phase2Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-phase2-writable-")));
  phase2TempDirs.push(base);
  chmodSync(base, 0o700);
  const home = join(base, "v2home");
  const project = join(base, "project");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  chmodSync(project, 0o700);
  const fixture = { base, home, project };
  writePhase2Policy(fixture, write);
  return fixture;
}

function writePhase2Policy(fixture: Phase2Fixture, write: WorkerWriteMode): void {
  const policy = {
    version: 1,
    allowedProjectRoots: [fixture.project],
    roles: { planner: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const path = join(fixture.home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function phase2TraceOf(entry: V2EvaluateRequest["history"][number]): ReplayConsumedEntry {
  return {
    key: entry.key,
    branchPath: entry.branchPath,
    ordinal: entry.ordinal,
    kind: entry.kind,
    args: JSON.parse(entry.argCanonical) as ReplayConsumedEntry["args"],
    schema:
      entry.schemaCanonical === null
        ? null
        : (JSON.parse(entry.schemaCanonical) as ReplayConsumedEntry["schema"]),
  };
}

function phase2EvaluateResult(
  request: V2EvaluateRequest,
  outcome: ReplayOutcome,
): V2EvaluateResult {
  return {
    ok: true,
    invocationId: request.invocationId,
    runId: request.runId,
    runtimeVersion: process.version,
    outcome,
  };
}

function phase2SingleEvaluator(args: Record<string, unknown>): V2WorkflowEvaluator {
  return async (request) => {
    const first = request.history.find(
      (entry) => entry.kind === "agent" && entry.branchPath === "" && entry.ordinal === 0,
    );
    if (first === undefined) {
      return phase2EvaluateResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "agent",
            branchPath: "",
            ordinal: 0,
            args: args as never,
            schema: PHASE2_PLAN_SCHEMA as never,
          },
        ],
      });
    }
    if (first.status === "pending") {
      return phase2EvaluateResult(request, {
        kind: "blocked",
        consumed: [phase2TraceOf(first)],
        pendingKeys: [first.key],
        commands: [],
      });
    }
    if (first.status === "failed") {
      return phase2EvaluateResult(request, {
        kind: "operation_failure",
        failure: first.failure ?? { code: "operation_failed", message: "failed" },
        consumed: [phase2TraceOf(first)],
      });
    }
    return phase2EvaluateResult(request, {
      kind: "complete",
      consumed: [phase2TraceOf(first)],
      result: { plan: first.result },
    });
  };
}

function phase2MixedBranchEvaluator(): V2WorkflowEvaluator {
  const branchArgs: readonly Record<string, unknown>[] = [
    { role: "planner", prompt: "Read branch" },
    { role: "planner", prompt: "Write branch", write: "shared-checkout" },
  ];
  return async (request) => {
    const container = request.history.find(
      (entry) => entry.kind === "parallel" && entry.branchPath === "" && entry.ordinal === 0,
    );
    if (container === undefined) {
      return phase2EvaluateResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "parallel",
            branchPath: "",
            ordinal: 0,
            args: { items: ["a", "b"], concurrency: 2 } as never,
            schema: null,
          },
        ],
      });
    }
    const branches = [0, 1].map((index) =>
      request.history.find(
        (entry) => entry.branchPath === `0.${String(index)}` && entry.ordinal === 0,
      ),
    );
    const pendingKeys = request.history
      .filter((entry) => entry.kind === "agent" && entry.status === "pending")
      .map((entry) => entry.key);
    const commands: Extract<ReplayOutcome, { kind: "blocked" }>["commands"] = [];
    for (let index = 0; index < 2; index += 1) {
      if (branches[index] !== undefined) continue;
      commands.push({
        kind: "agent",
        branchPath: `0.${String(index)}`,
        ordinal: 0,
        args: branchArgs[index] as never,
        schema: PHASE2_PLAN_SCHEMA as never,
      });
    }
    if (branches.some((entry) => entry === undefined) || pendingKeys.length > 0) {
      return phase2EvaluateResult(request, {
        kind: "blocked",
        consumed: request.history.map(phase2TraceOf),
        pendingKeys,
        commands,
      });
    }
    const rows = branches.map((entry) => entry?.result ?? null);
    return phase2EvaluateResult(request, {
      kind: "complete",
      consumed: request.history.map(phase2TraceOf),
      result: { rows },
    });
  };
}

interface Phase2AdapterOptions {
  readonly accessModes?: readonly WorkerWriteMode[];
  readonly enforcesReadOnly?: boolean;
  readonly enforcesWorktreeIsolation?: boolean;
  readonly running?: boolean;
  readonly prepare?: (request: WorkerAttemptIdentity) => Promise<void>;
}

interface Phase2Launch {
  readonly workerWriteMode: string;
  readonly prompt: string;
  readonly branchPath: string;
  readonly labelMode: string | undefined;
}

function phase2CapableAdapter(
  options: Phase2AdapterOptions,
): {
  readonly adapter: WorkerAttemptAdapter;
  readonly launches: Phase2Launch[];
  readonly cleanupModes: string[];
} {
  const launches: Phase2Launch[] = [];
  const cleanupModes: string[] = [];
  let sequence = 0;
  const adapter: WorkerAttemptAdapter = {
    executor: "hc",
    routingIdentity: "a".repeat(64),
    capabilities: {
      executor: "hc",
      identity: "labels",
      adoption: "verified-unique",
      status: "poll",
      result: "structured-json",
      cleanup: "kill-then-remove",
      metering: "none",
      accessModes: options.accessModes ?? ["read-only", "shared-checkout"],
      enforcesReadOnly: options.enforcesReadOnly ?? false,
      enforcesWorktreeIsolation: options.enforcesWorktreeIsolation ?? false,
    },
    ...(options.prepare === undefined
      ? {}
      : {
          prepare: async (request: WorkerAttemptIdentity) => {
            await options.prepare!(request);
            return { status: "ready" as const };
          },
        }),
    async adopt() {
      return { status: "absent" };
    },
    async launch(request) {
      const args = request.args as Record<string, unknown>;
      launches.push({
        workerWriteMode: request.workerWriteMode,
        prompt: typeof args["prompt"] === "string" ? args["prompt"] : "",
        branchPath: request.branchPath,
        labelMode: request.labels["argos/v2/mode"],
      });
      sequence += 1;
      return {
        status: "launched",
        handle: {
          address: `phase2-terminal-${String(sequence)}`,
          name: request.name,
          target: request.target,
          projectRoot: request.projectRoot,
        },
      };
    },
    async status() {
      if (options.running === true) {
        return { status: "running" };
      }
      return {
        status: "terminal",
        exitCode: 0,
        signal: null,
        reason: null,
        protocolState: null,
        ok: true,
      };
    },
    async result() {
      return { status: "settled", value: { area: "auth" } };
    },
    async cleanup(request) {
      cleanupModes.push(request.workerWriteMode);
      return { status: "cleaned" };
    },
  };
  return { adapter, launches, cleanupModes };
}

function phase2ArtifactProvider(): () => Promise<ReturnType<typeof createArtifactEnvelope>> {
  return async () =>
    createArtifactEnvelope({
      source: PHASE2_SOURCE,
      compiled: '"use strict";exports.default={};',
      inputSchema: PHASE2_INPUT_SCHEMA,
      versions: {
        sdk: PINNED_SDK_VERSION,
        compiler: PINNED_COMPILER_VERSION,
        runtime: process.version,
      },
    });
}

function phase2GitCheckoutResolver(projectRoot: string): CheckoutResolution {
  return {
    ok: true,
    identity: {
      version: 1,
      kind: "git-worktree",
      key: projectRoot,
      projectId: "1:1",
      rootId: "1:1",
      gitDir: `${projectRoot}/.git`,
      gitDirId: "1:1",
    },
  };
}

async function openPhase2Host(
  fixture: Phase2Fixture,
  evaluator: V2WorkflowEvaluator,
  adapter: WorkerAttemptAdapter,
): Promise<V2Host> {
  return await V2Host.open({
    home: fixture.home,
    clock: { now: () => PHASE2_NOW },
    authenticate: () => undefined,
    adapters: { hc: adapter },
    artifactProvider: phase2ArtifactProvider(),
    workflowEvaluator: evaluator,
    workerPollMs: 1,
    checkoutResolver: phase2GitCheckoutResolver,
  });
}

async function phase2WaitTerminal(
  host: V2Host,
  runId: string,
): Promise<NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>> {
  for (let attempt = 0; attempt < 12_000; attempt += 1) {
    const state = await host.getRunState(runId);
    if (
      state !== undefined &&
      (state.status === "completed" ||
        state.status === "failed" ||
        state.status === "suspended" ||
        state.status === "cancelled")
    ) {
      return state;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("timed out waiting for Phase 2 terminal state");
}

async function phase2FlushUntil(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 12_000; attempt += 1) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("writable-workers Phase 2 per-call authorization matrix", () => {
  const modes: readonly WorkerWriteMode[] = [
    "read-only",
    "shared-checkout",
    "isolated-worktree",
  ];

  it("resolves every policy grant and call intent exactly per the specification table", () => {
    for (const grant of modes) {
      for (const call of modes) {
        const decision = resolveCallWorkerWriteMode(call, grant, grant);
        if (call === "read-only") {
          expect(decision, `${grant}/${call}`).toEqual({
            ok: true,
            workerWriteMode: grant === "isolated-worktree" ? "isolated-worktree" : "read-only",
          });
        } else if (call === "shared-checkout") {
          if (grant === "shared-checkout") {
            expect(decision, `${grant}/${call}`).toEqual({
              ok: true,
              workerWriteMode: "shared-checkout",
            });
          } else {
            expect(decision, `${grant}/${call}`).toMatchObject({
              ok: false,
              code: "policy_denied",
              deniedBy: "frozen",
            });
          }
        } else if (grant === "isolated-worktree") {
          expect(decision, `${grant}/${call}`).toEqual({
            ok: true,
            workerWriteMode: "isolated-worktree",
          });
        } else {
          expect(decision, `${grant}/${call}`).toMatchObject({
            ok: false,
            code: "policy_denied",
            deniedBy: "frozen",
          });
        }
      }
    }
  });

  it("table-tests frozen/current combinations, expansion denial and missing fields", () => {
    for (const frozen of modes) {
      for (const current of modes) {
        for (const call of modes) {
          const decision = resolveCallWorkerWriteMode(call, frozen, current);
          const label = `${frozen}/${current}/${call}`;
          if (call === "read-only") {
            let expected: WorkerWriteMode;
            if (frozen === "read-only" || current === "read-only") expected = "read-only";
            else if (frozen === "isolated-worktree" || current === "isolated-worktree") {
              expected = "isolated-worktree";
            } else expected = "read-only";
            expect(decision, label).toEqual({ ok: true, workerWriteMode: expected });
          } else if (call === "shared-checkout") {
            if (frozen === "shared-checkout" && current === "shared-checkout") {
              expect(decision, label).toEqual({ ok: true, workerWriteMode: "shared-checkout" });
            } else {
              expect(decision, label).toMatchObject({
                ok: false,
                code: "policy_denied",
                deniedBy: frozen === "shared-checkout" ? "current" : "frozen",
              });
            }
          } else if (frozen === "isolated-worktree" && current === "isolated-worktree") {
            expect(decision, label).toEqual({ ok: true, workerWriteMode: "isolated-worktree" });
          } else {
            expect(decision, label).toMatchObject({
              ok: false,
              code: "policy_denied",
              deniedBy: frozen === "isolated-worktree" ? "current" : "frozen",
            });
          }
        }
      }
    }
    // Grant expansion never elevates a frozen reader or downgrades isolation.
    expect(resolveCallWorkerWriteMode("shared-checkout", "read-only", "shared-checkout")).toMatchObject({
      ok: false,
      code: "policy_denied",
      deniedBy: "frozen",
    });
    expect(resolveCallWorkerWriteMode("read-only", "shared-checkout", "isolated-worktree")).toEqual({
      ok: true,
      workerWriteMode: "isolated-worktree",
    });
    expect(resolveCallWorkerWriteMode("isolated-worktree", "shared-checkout", "isolated-worktree")).toMatchObject({
      ok: false,
      code: "policy_denied",
      deniedBy: "frozen",
    });

    for (const badCall of [undefined, null, "shared", "", 1, {}]) {
      expect(resolveCallWorkerWriteMode(badCall, "shared-checkout", "shared-checkout")).toMatchObject({
        ok: false,
        code: "invalid_command",
        deniedBy: "call",
      });
    }
    for (const missingFrozen of [undefined, null, "shared", 1]) {
      expect(resolveCallWorkerWriteMode("read-only", missingFrozen, "read-only")).toMatchObject({
        ok: false,
        code: "policy_denied",
        deniedBy: "frozen",
      });
    }
    for (const missingCurrent of [undefined, null, "shared", 1]) {
      expect(resolveCallWorkerWriteMode("read-only", "read-only", missingCurrent)).toMatchObject({
        ok: false,
        code: "policy_invalid",
        deniedBy: "current",
      });
    }
  });

  it("accepts shared-checkout in the strict six-key policy and rejects missing or unknown values", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-phase2-policy-")));
    phase2TempDirs.push(root);
    chmodSync(root, 0o700);
    const project = join(root, "project");
    mkdirSync(project, { mode: 0o700 });
    const base = {
      version: 1,
      allowedProjectRoots: [project],
      roles: { planner: { executor: "hc", target: "hc/claude" } },
      workers: { trust: "trusted", write: "shared-checkout" },
      approvals: { mode: "voluntary" },
      limits: { ...V2_PROPOSED_LIMITS },
    };
    expect(validateV2Policy(base).workers.write).toBe("shared-checkout");
    const missingWrite = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
    delete (missingWrite["workers"] as Record<string, unknown>)["write"];
    expectCode(() => validateV2Policy(missingWrite), "policy_invalid");
    expectCode(
      () => validateV2Policy({ ...base, workers: { trust: "trusted", write: "shared" } }),
      "write_mode_unsupported",
    );
    expectCode(
      () => validateV2Policy({ ...base, workers: { trust: "trusted", write: 1 } }),
      "policy_invalid",
    );
  });

  it("checks adapter capabilities separately from policy denial and fails closed on missing capabilities", () => {
    const capabilities = (accessModes: unknown, overrides: Record<string, unknown> = {}) => ({
      accessModes,
      enforcesReadOnly: false,
      enforcesWorktreeIsolation: false,
      ...overrides,
    }) as never;
    const resolve = (
      call: unknown,
      frozen: unknown,
      current: unknown,
      caps?: unknown,
    ) =>
      resolveWorkerAccess({
        callWriteMode: call,
        frozenWorkerWriteGrant: frozen,
        currentWorkerWriteGrant: current,
        ...(caps === undefined ? {} : { capabilities: caps as never }),
        branchConcurrent: false,
        verifiedCheckout: false,
        maxConcurrentWorkersPerRun: 3,
      });

    expect(resolve("shared-checkout", "read-only", "read-only", capabilities(["shared-checkout"]))).toMatchObject({
      ok: false,
      code: "policy_denied",
      stage: "policy",
      deniedBy: "frozen",
    });
    expect(resolve("shared-checkout", "shared-checkout", "shared-checkout", capabilities(["read-only"]))).toMatchObject({
      ok: false,
      code: "write_mode_unsupported",
      stage: "capability",
    });
    expect(resolve("shared-checkout", "shared-checkout", "shared-checkout", capabilities(["read-only", "shared-checkout"]))).toEqual({
      ok: true,
      workerWriteMode: "shared-checkout",
      mode: "exclusive-writer",
      maxConcurrentWorkers: 1,
      exclusiveCheckout: true,
    });
    expect(resolve("shared-checkout", "shared-checkout", "shared-checkout", capabilities(undefined))).toMatchObject({
      ok: false,
      code: "write_mode_unsupported",
      stage: "capability",
    });
    expect(resolve("read-only", "isolated-worktree", "isolated-worktree", capabilities(["read-only"]))).toMatchObject({
      ok: false,
      code: "write_mode_unsupported",
      stage: "capability",
    });
    expect(resolve("isolated-worktree", "isolated-worktree", "isolated-worktree", capabilities(["read-only"]))).toMatchObject({
      ok: false,
      code: "write_mode_unsupported",
      stage: "capability",
    });
    expect(resolve("isolated-worktree", "shared-checkout", "isolated-worktree", capabilities(["isolated-worktree"]))).toMatchObject({
      ok: false,
      code: "policy_denied",
      stage: "policy",
      deniedBy: "frozen",
    });
    expect(resolve("isolated-worktree", "isolated-worktree", "isolated-worktree", capabilities(["isolated-worktree"], { enforcesWorktreeIsolation: true }))).toMatchObject({
      ok: true,
      workerWriteMode: "isolated-worktree",
      exclusiveCheckout: true,
    });
    expect(resolve("read-only", "shared-checkout", "shared-checkout", capabilities(["read-only"], { enforcesReadOnly: true }))).toEqual({
      ok: true,
      workerWriteMode: "read-only",
      mode: "enforced-read-only",
      maxConcurrentWorkers: 3,
      exclusiveCheckout: false,
    });
    // A trusted adapter that does not enforce read-only still schedules declared readers
    // non-exclusively under both ordinary grants; the capability flag is not an exclusion claim.
    for (const [frozen, current] of [
      ["read-only", "read-only"],
      ["shared-checkout", "shared-checkout"],
    ] as const) {
      expect(resolve("read-only", frozen, current, capabilities(["read-only", "shared-checkout"]))).toEqual({
        ok: true,
        workerWriteMode: "read-only",
        mode: "declared-read-only",
        maxConcurrentWorkers: 3,
        exclusiveCheckout: false,
      });
    }

    const sharedRefused = decideSharedWorkerAccess({
      workerWriteMode: "shared-checkout",
      capabilities: capabilities(["read-only"]),
      branchConcurrent: false,
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: 3,
    });
    expect(sharedRefused).toMatchObject({ ok: false, code: "write_mode_unsupported" });
    const sharedAllowed = decideSharedWorkerAccess({
      workerWriteMode: "shared-checkout",
      capabilities: capabilities(["read-only", "shared-checkout"]),
      branchConcurrent: true,
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: 3,
    });
    expect(sharedAllowed).toEqual({ ok: true, mode: "exclusive-writer", maxConcurrentWorkers: 1 });
    const declaredBranchReaders = decideSharedWorkerAccess({
      workerWriteMode: "read-only",
      capabilities: capabilities(["read-only"], { enforcesReadOnly: false }),
      branchConcurrent: true,
      verifiedCheckout: false,
      maxConcurrentWorkersPerRun: 3,
    });
    expect(declaredBranchReaders).toEqual({
      ok: true,
      mode: "declared-read-only",
      maxConcurrentWorkers: 3,
    });
  });
});

describe("writable-workers Phase 2 host boundaries", () => {
  it("W02/W04 denies writer and isolation requests under read-only or shared policies with zero launches", async () => {
    const deniedCases: Array<{
      readonly policy: WorkerWriteMode;
      readonly write: string;
      readonly expectedCode: string;
    }> = [
      { policy: "read-only", write: "shared-checkout", expectedCode: "policy_denied" },
      { policy: "read-only", write: "isolated-worktree", expectedCode: "policy_denied" },
      { policy: "shared-checkout", write: "isolated-worktree", expectedCode: "policy_denied" },
    ];
    for (const testCase of deniedCases) {
      const fixture = makePhase2Fixture(testCase.policy);
      const { adapter, launches } = phase2CapableAdapter({
        accessModes: ["read-only", "shared-checkout", "isolated-worktree"],
      });
      const host = await openPhase2Host(
        fixture,
        phase2SingleEvaluator({ role: "planner", prompt: "Write", write: testCase.write }),
        adapter,
      );
      try {
        const admitted = await host.admit({
          requestId: `req-phase2-denied-${testCase.policy}-${testCase.write}`,
          source: PHASE2_SOURCE,
          cwd: fixture.project,
          input: { goal: "login" },
        });
        const state = await phase2WaitTerminal(host, admitted.runId);
        expect(state.status, `${testCase.policy}/${testCase.write}`).toBe("failed");
        expect(state.failure?.code, `${testCase.policy}/${testCase.write}`).toBe(testCase.expectedCode);
        expect(launches, `${testCase.policy}/${testCase.write}`).toEqual([]);
        expect((await host.getHistory(admitted.runId))?.entries).toEqual([]);
      } finally {
        await host.close();
      }
    }

    // Production hc accepts the admitted shared-checkout owner and keeps isolation refused.
    expect(HC_WORKER_CAPABILITIES.accessModes).toEqual(["read-only", "shared-checkout"]);
    expect(HC_WORKER_CAPABILITIES.enforcesReadOnly).toBe(false);
    expect(HC_WORKER_CAPABILITIES.enforcesWorktreeIsolation).toBe(false);
    const fixture = makePhase2Fixture("shared-checkout");
    const fake = createFakeHcPort({
      templates: ["claude"],
      successText: encodeFramedStructuredResult(JSON.stringify({ area: "auth" })),
    });
    const hc = createHcWorkerAdapter({
      port: fake,
      templates: [{ name: "claude", description: "claude", command: "claude", error: null }],
    });
    const launches: string[] = [];
    const host = await openPhase2Host(
      fixture,
      phase2SingleEvaluator({ role: "planner", prompt: "Write", write: "shared-checkout" }),
      {
        ...hc,
        launch: async (request) => {
          launches.push(request.launchId);
          return await hc.launch(request);
        },
      },
    );
    try {
      const admitted = await host.admit({
        requestId: "req-phase2-hc-owner-writer",
        source: PHASE2_SOURCE,
        cwd: fixture.project,
        input: { goal: "login" },
      });
      const state = await phase2WaitTerminal(host, admitted.runId);
      expect(state.status).toBe("completed");
      expect(launches).toEqual([`${admitted.runId}::0#1`]);
      expect(fake.launches).toHaveLength(1);
      expect(fake.launches[0]?.labels["argos/v2/mode"]).toBe("shared-checkout");
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]?.workerWriteMode).toBe("shared-checkout");
      expect(history?.workerAttempts[0]).toMatchObject({
        workerWriteMode: "shared-checkout",
        exclusiveCheckout: true,
        cleanup: "done",
        checkoutHeld: false,
      });
      expect(history?.workerAttempts[0]?.generation).toBeGreaterThan(0);
    } finally {
      await host.close();
    }

    for (const [label, policy, write, expectedCode] of [
      ["shared-under-read-only", "read-only", "shared-checkout", "policy_denied"],
      ["isolated-under-shared", "shared-checkout", "isolated-worktree", "policy_denied"],
      ["reader-under-isolated", "isolated-worktree", undefined, "write_mode_unsupported"],
    ] as const) {
      const refusedFixture = makePhase2Fixture(policy);
      const refusedFake = createFakeHcPort({ templates: ["claude"] });
      const refusedAdapter = createHcWorkerAdapter({
        port: refusedFake,
        templates: [{ name: "claude", description: "claude", command: "claude", error: null }],
      });
      const refusedLaunches: string[] = [];
      const refusedHost = await openPhase2Host(
        refusedFixture,
        phase2SingleEvaluator(
          write === undefined
            ? { role: "planner", prompt: "Read" }
            : { role: "planner", prompt: "Write", write },
        ),
        {
          ...refusedAdapter,
          launch: async (request) => {
            refusedLaunches.push(request.launchId);
            return await refusedAdapter.launch(request);
          },
        },
      );
      try {
        const admitted = await refusedHost.admit({
          requestId: `req-phase2-hc-refused-${label}`,
          source: PHASE2_SOURCE,
          cwd: refusedFixture.project,
          input: { goal: "login" },
        });
        const state = await phase2WaitTerminal(refusedHost, admitted.runId);
        if (expectedCode === "write_mode_unsupported") {
          expect(state.status, label).toBe("suspended");
          expect(state.suspensionReason, label).toContain("write_mode_unsupported");
        } else {
          expect(state.status, label).toBe("failed");
          expect(state.failure?.code, label).toBe(expectedCode);
        }
        expect(refusedLaunches, label).toEqual([]);
        expect(refusedFake.launches, label).toEqual([]);
        expect((await refusedHost.getHistory(admitted.runId))?.entries, label).toEqual([]);
      } finally {
        await refusedHost.close();
      }
    }
  });

  it("W03 keeps omitted/read-only calls readers and passes exact shared mode to a capable adapter", async () => {
    for (const [label, args, expected] of [
      ["omitted", { role: "planner", prompt: "Read" }, "read-only"],
      ["read-only", { role: "planner", prompt: "Read", write: "read-only" }, "read-only"],
      ["shared", { role: "planner", prompt: "Write", write: "shared-checkout" }, "shared-checkout"],
    ] as const) {
      const fixture = makePhase2Fixture("shared-checkout");
      const { adapter, launches } = phase2CapableAdapter({
        accessModes: ["read-only", "shared-checkout"],
      });
      const host = await openPhase2Host(
        fixture,
        phase2SingleEvaluator(args as Record<string, unknown>),
        adapter,
      );
      try {
        const admitted = await host.admit({
          requestId: `req-phase2-exact-${label}`,
          source: PHASE2_SOURCE,
          cwd: fixture.project,
          input: { goal: "login" },
        });
        const state = await phase2WaitTerminal(host, admitted.runId);
        expect(state.status, label).toBe("completed");
        expect(launches, label).toEqual([
          {
            workerWriteMode: expected,
            prompt: label === "shared" ? "Write" : "Read",
            branchPath: "",
            labelMode: expected,
          },
        ]);
        const history = await host.getHistory(admitted.runId);
        expect(history?.entries[0]?.workerWriteMode, label).toBe(expected);
        expect(history?.workerAttempts[0]?.workerWriteMode, label).toBe(expected);
        expect(history?.workerAttempts[0]?.labels["argos/v2/mode"], label).toBe(expected);
      } finally {
        await host.close();
      }
    }
  });

  it("reauthorizes after a wait and immediately before the launch fence, denying revoked writers with zero launches", async () => {
    // Revocation between two workflow operations blocks the second shared writer.
    {
      const fixture = makePhase2Fixture("shared-checkout");
      const { adapter, launches } = phase2CapableAdapter({
        accessModes: ["read-only", "shared-checkout"],
      });
      let revoked = false;
      const evaluator: V2WorkflowEvaluator = async (request) => {
        const first = request.history.find(
          (entry) => entry.kind === "agent" && entry.branchPath === "" && entry.ordinal === 0,
        );
        if (first === undefined) {
          return phase2EvaluateResult(request, {
            kind: "blocked",
            consumed: [],
            pendingKeys: [],
            commands: [
              {
                kind: "agent",
                branchPath: "",
                ordinal: 0,
                args: { role: "planner", prompt: "Read first" } as never,
                schema: PHASE2_PLAN_SCHEMA as never,
              },
            ],
          });
        }
        if (first.status === "pending") {
          return phase2EvaluateResult(request, {
            kind: "blocked",
            consumed: [phase2TraceOf(first)],
            pendingKeys: [first.key],
            commands: [],
          });
        }
        const second = request.history.find(
          (entry) => entry.kind === "agent" && entry.branchPath === "" && entry.ordinal === 1,
        );
        if (second === undefined) {
          if (!revoked) {
            revoked = true;
            writePhase2Policy(fixture, "read-only");
          }
          return phase2EvaluateResult(request, {
            kind: "blocked",
            consumed: [phase2TraceOf(first)],
            pendingKeys: [],
            commands: [
              {
                kind: "agent",
                branchPath: "",
                ordinal: 1,
                args: { role: "planner", prompt: "Write second", write: "shared-checkout" } as never,
                schema: PHASE2_PLAN_SCHEMA as never,
              },
            ],
          });
        }
        return phase2EvaluateResult(request, {
          kind: "complete",
          consumed: [phase2TraceOf(first), phase2TraceOf(second)],
          result: { done: true },
        });
      };
      const host = await openPhase2Host(fixture, evaluator, adapter);
      try {
        const admitted = await host.admit({
          requestId: "req-phase2-revoke-after-wait",
          source: PHASE2_SOURCE,
          cwd: fixture.project,
          input: { goal: "login" },
        });
        const state = await phase2WaitTerminal(host, admitted.runId);
        expect(state.status).toBe("suspended");
        expect(state.suspensionReason).toContain("policy_denied");
        expect(launches.map((launch) => launch.workerWriteMode)).toEqual(["read-only"]);
        const history = await host.getHistory(admitted.runId);
        expect(history?.entries).toHaveLength(1);
        expect(history?.entries[0]?.workerWriteMode).toBe("read-only");
      } finally {
        await host.close();
      }
    }

    // Revocation during preparation is rechecked inside the launch fence before crossing.
    {
      const fixture = makePhase2Fixture("shared-checkout");
      let releasePrepare: (() => void) | undefined;
      let prepareEntered = false;
      const gate = new Promise<void>((resolve) => {
        releasePrepare = resolve;
      });
      const { adapter, launches } = phase2CapableAdapter({
        accessModes: ["read-only", "shared-checkout"],
        prepare: async () => {
          prepareEntered = true;
          await gate;
        },
      });
      const host = await openPhase2Host(
        fixture,
        phase2SingleEvaluator({ role: "planner", prompt: "Write", write: "shared-checkout" }),
        adapter,
      );
      try {
        const admitted = await host.admit({
          requestId: "req-phase2-revoke-before-fence",
          source: PHASE2_SOURCE,
          cwd: fixture.project,
          input: { goal: "login" },
        });
        await phase2FlushUntil(() => prepareEntered, "prepare barrier");
        writePhase2Policy(fixture, "read-only");
        releasePrepare?.();
        const state = await phase2WaitTerminal(host, admitted.runId);
        expect(state.status).toBe("suspended");
        expect(state.suspensionReason).toContain("policy_denied");
        expect(launches).toEqual([]);
        const history = await host.getHistory(admitted.runId);
        expect(history?.entries[0]?.workerWriteMode).toBe("shared-checkout");
        expect(history?.workerAttempts[0]?.workerWriteMode).toBe("shared-checkout");
        expect(history?.workerAttempts[0]?.crossed).toBe(false);
      } finally {
        await host.close();
      }
    }
  });

  it("keeps cleanup and adoption on the frozen snapshot after a revocation", async () => {
    const fixture = makePhase2Fixture("shared-checkout");
    const { adapter, launches, cleanupModes } = phase2CapableAdapter({
      accessModes: ["read-only", "shared-checkout"],
      running: true,
    });
    const host = await openPhase2Host(
      fixture,
      phase2SingleEvaluator({ role: "planner", prompt: "Write", write: "shared-checkout" }),
      adapter,
    );
    try {
      const admitted = await host.admit({
        requestId: "req-phase2-cleanup-after-revocation",
        source: PHASE2_SOURCE,
        cwd: fixture.project,
        input: { goal: "login" },
      });
      await phase2FlushUntil(() => launches.length === 1, "shared writer launch");
      const history = await host.getHistory(admitted.runId);
      expect(history?.workerAttempts[0]).toMatchObject({
        workerWriteMode: "shared-checkout",
        crossed: true,
      });
      writePhase2Policy(fixture, "read-only");
      const cancelled = await host.cancel(admitted.runId);
      expect(cancelled.status).toBe("cancelled");
      await phase2FlushUntil(() => cleanupModes.length === 1, "cleanup after revocation");
      expect(launches.map((launch) => launch.workerWriteMode)).toEqual(["shared-checkout"]);
      expect(cleanupModes).toEqual(["shared-checkout"]);
      const after = await host.getHistory(admitted.runId);
      expect(after?.workerAttempts[0]?.workerWriteMode).toBe("shared-checkout");
      expect(after?.workerAttempts[0]?.cleanup).toBe("done");
    } finally {
      await host.close();
    }
  });

  it("resolves mixed parallel branches independently with exact requested modes and no group mode", async () => {
    const fixture = makePhase2Fixture("shared-checkout");
    const { adapter, launches } = phase2CapableAdapter({
      accessModes: ["read-only", "shared-checkout"],
      enforcesReadOnly: true,
    });
    const host = await openPhase2Host(fixture, phase2MixedBranchEvaluator(), adapter);
    try {
      const admitted = await host.admit({
        requestId: "req-phase2-mixed-branches",
        source: PHASE2_SOURCE,
        cwd: fixture.project,
        input: { goal: "login" },
      });
      const state = await phase2WaitTerminal(host, admitted.runId);
      expect(state.status).toBe("completed");
      expect(state.result?.value).toEqual({ rows: [{ area: "auth" }, { area: "auth" }] });
      expect(launches).toHaveLength(2);
      const byPrompt = new Map(launches.map((launch) => [launch.prompt, launch]));
      expect(byPrompt.get("Read branch")).toMatchObject({
        workerWriteMode: "read-only",
        branchPath: "0.0",
        labelMode: "read-only",
      });
      expect(byPrompt.get("Write branch")).toMatchObject({
        workerWriteMode: "shared-checkout",
        branchPath: "0.1",
        labelMode: "shared-checkout",
      });
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries.find((entry) => entry.kind === "parallel")?.workerWriteMode).toBeUndefined();
      const agents = history?.entries.filter((entry) => entry.kind === "agent") ?? [];
      expect(agents.map((entry) => [entry.branchPath, entry.workerWriteMode])).toEqual([
        ["0.0", "read-only"],
        ["0.1", "shared-checkout"],
      ]);
      expect(
        history?.workerAttempts.map((attempt) => [attempt.branchPath, attempt.workerWriteMode]),
      ).toEqual([
        ["0.0", "read-only"],
        ["0.1", "shared-checkout"],
      ]);
    } finally {
      await host.close();
    }
  });
});
