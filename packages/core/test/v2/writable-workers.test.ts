/**
 * Phase 1 writable-workers unit tests (process-free).
 *
 * Covers the optional per-call `write` intent: SDK runtime validation on ordinary and parallel
 * branch calls, old omitted/read-only byte and digest compatibility, legacy fixture validation,
 * bridge/history decoding, and replay divergence before any command is emitted. No process,
 * socket, home or real executor is used.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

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
