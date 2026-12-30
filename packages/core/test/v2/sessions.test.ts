/**
 * Issue #56 session runtime, policy, contracts, hc adapter protocol and durable host tests.
 *
 * Process-free: the pinned SDK runtime runs in-process for deterministic history replay, the hc
 * adapter talks to the deterministic in-process fake port, and host tests use a scripted evaluator
 * plus a fake artifact provider. No socket, child process, real hc core or user home is touched.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { afterEach, describe, expect, it } from "vitest";

import {
  SESSION_RESUME_ID_LIMIT,
  normalizeAgentCommandArgs,
  schemaDigest,
  validateSchemaDescriptor,
  type ArtifactVersions,
  type SchemaDescriptor,
} from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { canonicalJson, canonicalJsonDigest } from "../../src/v2/json.js";
import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import {
  createPolicySnapshot,
  requireCurrentSessionTemplate,
  requireFrozenSessionTemplate,
  validateV2Policy,
} from "../../src/v2/policy.js";
import {
  HC_SESSION_CHECKOUT_NOTICE,
  HC_SESSION_PROMPT_PREFIX,
  createHcWorkerAdapter,
} from "../../src/v2/adapters/hc.js";
import {
  deriveWorkerLabels,
  deriveWorkerName,
  freezeWorkerAttemptIdentity,
} from "../../src/v2/adapters/registry.js";
import type {
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
} from "../../src/v2/adapters/port.js";
import {
  encodeFramedStructuredResult,
  parseBoundedSessionResult,
} from "../../src/v2/adapters/result.js";
import { PINNED_COMPILER_VERSION, PINNED_SDK_VERSION } from "../../src/v2/evaluator/compiler.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import { CHECKOUT_IDENTITY_VERSION, type CheckoutResolver } from "../../src/v2/platform/checkout.js";
import type { ArtifactProvider } from "../../src/v2/durable/admission.js";
import { V2Host } from "../../src/v2/durable/host.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import type { V2HistoryDocumentValue } from "../../src/v2/durable/documents.js";
import type { ReplayConsumedEntry, ReplayOutcome } from "../../src/v2/evaluator/bridge.js";
import { createFakeHcPort, type FakeHc } from "./fakes/hc.js";

const NOW = 1_700_000_000_000;
const PROJECT = "/tmp/argos-v2-session-project";
const OUT_SCHEMA: SchemaDescriptor = {
  kind: "object",
  shape: { step: { kind: "number" }, ok: { kind: "boolean" } },
};
const INPUT_SCHEMA: SchemaDescriptor = { kind: "object", shape: {} };
const VERSIONS: ArtifactVersions = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: process.version,
};

// ------------------------------------------------------------------ SDK runtime harness

interface SessionHandle {
  send(options: Record<string, unknown>): Promise<unknown>;
}
interface RuntimeContext {
  session(options: Record<string, unknown>): SessionHandle;
  parallel<T, R>(
    items: readonly T[],
    run: (item: T, index: number) => Promise<R> | R,
    options?: { readonly concurrency?: number },
  ): Promise<R[]>;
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
  readonly agentSessions?: boolean;
}): Promise<Record<string, unknown>> {
  const runtime = sdkRuntime();
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  delete globalRecord["__argosReplayOutcome"];
  const branchStorage = new AsyncLocalStorage<unknown>();
  const instance = runtime.createReplayRuntime({
    runId: "run-session",
    invocationId: "invocation-session",
    history: options.history,
    limits: { maxFanout: 12, maxConcurrentWorkersPerRun: 3 },
    ...(options.agentSessions === undefined ? {} : { agentSessions: options.agentSessions }),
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

function agentHistoryEntry(input: {
  readonly ordinal: number;
  readonly args: Record<string, unknown>;
  readonly schema: SchemaDescriptor;
  readonly status: "pending" | "settled" | "failed";
  readonly result?: unknown;
  readonly failure?: { readonly code: string; readonly message: string } | null;
  readonly sessionResumeId?: string;
}): Record<string, unknown> {
  const normalized = normalizeAgentCommandArgs(input.args);
  const entry: Record<string, unknown> = {
    key: `run-session::${String(input.ordinal)}`,
    branchPath: "",
    ordinal: input.ordinal,
    kind: "agent",
    status: input.status,
    argCanonical: canonicalJson(normalized),
    schemaCanonical: canonicalJson(input.schema),
    argDigest: canonicalJsonDigest(normalized),
    schemaDigest: schemaDigest(input.schema),
    branchCount: null,
    concurrency: null,
    result: input.status === "settled" ? (input.result ?? null) : null,
    failure: input.status === "failed" ? (input.failure ?? null) : null,
  };
  if (input.sessionResumeId !== undefined) entry["sessionResumeId"] = input.sessionResumeId;
  return entry;
}

describe("issue #56 SDK session runtime", () => {
  it("treats ctx.session as a handle factory and emits one session operation per send", async () => {
    const output = { descriptor: OUT_SCHEMA };
    const blocked = await runRuntime({
      history: [],
      run: async (ctx) => {
        const dev = ctx.session({
          role: "implementer",
          write: "shared-checkout",
          cwd: "/tmp/project",
          timeoutMs: 1_000,
        });
        const first = await dev.send({ prompt: "SECRET_ONE", output, timeoutMs: 500 });
        return { first };
      },
    });
    expect(blocked["kind"]).toBe("blocked");
    expect(blocked["commands"]).toEqual([
      {
        kind: "agent",
        branchPath: "",
        ordinal: 0,
        args: {
          role: "implementer",
          prompt: "SECRET_ONE",
          write: "shared-checkout",
          cwd: "/tmp/project",
          timeoutMs: 500,
          session: true,
        },
        schema: OUT_SCHEMA,
      },
    ]);
    expect(blocked["consumed"]).toEqual([]);
  });

  it("carries the private resume id into the next send and replays settled messages without resending", async () => {
    const output = { descriptor: OUT_SCHEMA };
    const baseOptions = {
      role: "implementer",
      write: "shared-checkout",
      cwd: "/tmp/project",
      timeoutMs: 1_000,
    };
    const firstArgs = {
      role: "implementer",
      prompt: "SECRET_ONE",
      write: "shared-checkout",
      cwd: "/tmp/project",
      timeoutMs: 500,
      session: true,
    };
    const secondArgs = {
      ...baseOptions,
      prompt: "SECRET_TWO",
      session: true,
      resume: "private-resume-1",
    };
    const workflow = async (ctx: RuntimeContext) => {
      const dev = ctx.session(baseOptions);
      const first = await dev.send({ prompt: "SECRET_ONE", output, timeoutMs: 500 });
      const second = await dev.send({ prompt: "SECRET_TWO", output });
      return { first, second };
    };

    const blocked = await runRuntime({
      history: [
        agentHistoryEntry({
          ordinal: 0,
          args: firstArgs,
          schema: OUT_SCHEMA,
          status: "settled",
          result: { step: 1, ok: true },
          sessionResumeId: "private-resume-1",
        }),
      ],
      run: workflow,
    });
    expect(blocked["kind"]).toBe("blocked");
    expect(blocked["commands"]).toEqual([
      {
        kind: "agent",
        branchPath: "",
        ordinal: 1,
        args: secondArgs,
        schema: OUT_SCHEMA,
      },
    ]);
    expect(blocked["consumed"]).toEqual([
      {
        key: "run-session::0",
        branchPath: "",
        ordinal: 0,
        kind: "agent",
        args: firstArgs,
        schema: OUT_SCHEMA,
      },
    ]);

    const completed = await runRuntime({
      history: [
        agentHistoryEntry({
          ordinal: 0,
          args: firstArgs,
          schema: OUT_SCHEMA,
          status: "settled",
          result: { step: 1, ok: true },
          sessionResumeId: "private-resume-1",
        }),
        agentHistoryEntry({
          ordinal: 1,
          args: secondArgs,
          schema: OUT_SCHEMA,
          status: "settled",
          result: { step: 2, ok: true },
          sessionResumeId: "private-resume-1",
        }),
      ],
      run: workflow,
    });
    expect(completed["kind"]).toBe("complete");
    expect(completed["result"]).toEqual({
      first: { step: 1, ok: true },
      second: { step: 2, ok: true },
    });
    expect(completed["commands"]).toBeUndefined();
    expect(JSON.stringify(completed["result"])).not.toContain("private-resume-1");
  });

  it("raises a typed catchable session_lost failure and never starts a replacement session", async () => {
    const output = { descriptor: OUT_SCHEMA };
    const firstArgs = { role: "implementer", prompt: "SECRET_ONE", session: true };
    const secondArgs = {
      role: "implementer",
      prompt: "SECRET_TWO",
      session: true,
      resume: "private-resume-1",
    };
    const outcome = await runRuntime({
      history: [
        agentHistoryEntry({
          ordinal: 0,
          args: firstArgs,
          schema: OUT_SCHEMA,
          status: "settled",
          result: { step: 1, ok: true },
          sessionResumeId: "private-resume-1",
        }),
        agentHistoryEntry({
          ordinal: 1,
          args: secondArgs,
          schema: OUT_SCHEMA,
          status: "failed",
          failure: { code: "session_lost", message: "the worker session is no longer available" },
        }),
      ],
      run: async (ctx) => {
        const dev = ctx.session({ role: "implementer" });
        const first = await dev.send({ prompt: "SECRET_ONE", output });
        try {
          await dev.send({ prompt: "SECRET_TWO", output });
          return { first, failed: false };
        } catch (error) {
          return {
            first,
            failed: true,
            code: (error as { readonly code?: string }).code,
          };
        }
      },
    });
    expect(outcome).toMatchObject({
      kind: "complete",
      result: { first: { step: 1, ok: true }, failed: true, code: "session_lost" },
    });
    expect(outcome["commands"]).toBeUndefined();
  });

  it("invalidates a session handle after a failed initial send and requires an explicit new handle", async () => {
    const output = { descriptor: OUT_SCHEMA };
    const firstArgs = { role: "implementer", prompt: "SECRET_ONE", session: true };
    const history = [
      agentHistoryEntry({
        ordinal: 0,
        args: firstArgs,
        schema: OUT_SCHEMA,
        status: "failed",
        failure: { code: "operation_failed", message: "initial send failed" },
      }),
    ];
    const reused = await runRuntime({
      history,
      run: async (ctx) => {
        const dev = ctx.session({ role: "implementer" });
        try {
          await dev.send({ prompt: "SECRET_ONE", output });
        } catch {
          // Expected typed failure; the handle is still invalidated below.
        }
        await dev.send({ prompt: "SECRET_TWO", output });
        return { ok: true };
      },
    });
    expect(reused).toMatchObject({
      kind: "fatal",
      code: "policy_violation",
      reason: "session_invalidated",
    });

    const fresh = await runRuntime({
      history,
      run: async (ctx) => {
        const dev = ctx.session({ role: "implementer" });
        try {
          await dev.send({ prompt: "SECRET_ONE", output });
        } catch {
          // The workflow may explicitly start a new handle after the failure.
        }
        const next = ctx.session({ role: "implementer" });
        return await next.send({ prompt: "SECRET_TWO", output });
      },
    });
    expect(fresh["kind"]).toBe("blocked");
    expect(fresh["commands"]).toEqual([
      {
        kind: "agent",
        branchPath: "",
        ordinal: 1,
        args: { role: "implementer", prompt: "SECRET_TWO", session: true },
        schema: OUT_SCHEMA,
      },
    ]);
  });

  it("invalidates a session handle after continuity loss including session_lost and requires a new handle", async () => {
    const output = { descriptor: OUT_SCHEMA };
    const firstArgs = { role: "implementer", prompt: "SECRET_ONE", session: true };
    const secondArgs = {
      role: "implementer",
      prompt: "SECRET_TWO",
      session: true,
      resume: "private-resume-1",
    };
    const firstSettled = agentHistoryEntry({
      ordinal: 0,
      args: firstArgs,
      schema: OUT_SCHEMA,
      status: "settled",
      result: { step: 1, ok: true },
      sessionResumeId: "private-resume-1",
    });
    for (const code of ["session_lost", "operation_failed"]) {
      const history = [
        firstSettled,
        agentHistoryEntry({
          ordinal: 1,
          args: secondArgs,
          schema: OUT_SCHEMA,
          status: "failed",
          failure: { code, message: `${code} failure` },
        }),
      ];
      const reused = await runRuntime({
        history,
        run: async (ctx) => {
          const dev = ctx.session({ role: "implementer" });
          await dev.send({ prompt: "SECRET_ONE", output });
          try {
            await dev.send({ prompt: "SECRET_TWO", output });
          } catch {
            // Expected typed failure; the handle is still invalidated below.
          }
          await dev.send({ prompt: "SECRET_THREE", output });
          return { ok: true };
        },
      });
      expect(reused).toMatchObject({
        kind: "fatal",
        code: "policy_violation",
        reason: "session_invalidated",
      });

      const fresh = await runRuntime({
        history,
        run: async (ctx) => {
          const dev = ctx.session({ role: "implementer" });
          await dev.send({ prompt: "SECRET_ONE", output });
          try {
            await dev.send({ prompt: "SECRET_TWO", output });
          } catch {
            // The workflow may explicitly start a new handle after continuity loss.
          }
          const next = ctx.session({ role: "implementer" });
          return await next.send({ prompt: "SECRET_THREE", output });
        },
      });
      expect(fresh["kind"]).toBe("blocked");
      expect(fresh["commands"]).toEqual([
        {
          kind: "agent",
          branchPath: "",
          ordinal: 2,
          args: { role: "implementer", prompt: "SECRET_THREE", session: true },
          schema: OUT_SCHEMA,
        },
      ]);
    }
  });

  it("refuses a session handle created in another workflow branch with session_branch", async () => {
    const parallelArgs = { items: ["branch"], concurrency: 1 };
    const parallelEntry = {
      key: "run-session::0",
      branchPath: "",
      ordinal: 0,
      kind: "parallel",
      status: "settled",
      argCanonical: canonicalJson(parallelArgs),
      schemaCanonical: null,
      argDigest: canonicalJsonDigest(parallelArgs),
      schemaDigest: null,
      branchCount: 1,
      concurrency: 1,
      result: null,
      failure: null,
    };
    const outcome = await runRuntime({
      history: [parallelEntry],
      run: async (ctx) => {
        const dev = ctx.session({ role: "implementer" });
        return await ctx.parallel(
          ["branch"],
          async () => await dev.send({ prompt: "SECRET", output: { descriptor: OUT_SCHEMA } }),
        );
      },
    });
    expect(outcome).toMatchObject({
      kind: "fatal",
      code: "policy_violation",
      reason: "session_branch",
    });
  });

  it("keeps pre-#56 artifacts without ctx.session support and rejects legacy session args", async () => {
    const legacy = await runRuntime({
      history: [],
      agentSessions: false,
      run: async (ctx) => {
        const dev = ctx.session({ role: "implementer" });
        return await dev.send({ prompt: "one", output: { descriptor: OUT_SCHEMA } });
      },
    });
    expect(legacy["kind"]).toBe("fatal");
    expect(legacy["code"]).toBe("policy_violation");
    expect(legacy["reason"]).toBe("unsupported_operation");
  });

  it("normalizes session args without changing legacy agent digests", () => {
    const legacy = { role: "implementer", prompt: "legacy" };
    expect(normalizeAgentCommandArgs(legacy)).toEqual(legacy);
    expect(normalizeAgentCommandArgs({ ...legacy, session: true })).toEqual({
      ...legacy,
      session: true,
    });
    expect(normalizeAgentCommandArgs({ ...legacy, session: true, resume: "r1" })).toEqual({
      ...legacy,
      session: true,
      resume: "r1",
    });
    expect(normalizeAgentCommandArgs({ ...legacy, write: "read-only" })).toEqual(legacy);
    for (const bad of [
      { ...legacy, session: false },
      { ...legacy, resume: "r1" },
      { ...legacy, session: true, resume: "" },
      { ...legacy, session: true, resume: "x".repeat(SESSION_RESUME_ID_LIMIT + 1) },
      { ...legacy, session: true, resume: "bad\0id" },
    ]) {
      expect(() => normalizeAgentCommandArgs(bad)).toThrow(ArgosV2Error);
    }
  });
});

// ------------------------------------------------------------------ policy

describe("issue #56 explicit session template policy", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function basePolicy(root: string, sessionTemplates?: unknown): Record<string, unknown> {
    return {
      version: 1,
      allowedProjectRoots: [root],
      roles: { implementer: { executor: "hc", target: "hc/session" } },
      workers: { trust: "trusted", write: "read-only" },
      approvals: { mode: "voluntary" },
      limits: { ...V2_PROPOSED_LIMITS },
      ...(sessionTemplates === undefined ? {} : { sessionTemplates }),
    };
  }

  it("freezes session-capable templates and refuses non-opted templates", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-session-policy-")));
    tempDirs.push(root);
    chmodSync(root, 0o700);
    const policy = validateV2Policy(basePolicy(root, ["hc/session", "hc/other"]));
    expect(policy.sessionTemplates).toEqual(["hc/other", "hc/session"]);
    const snapshot = createPolicySnapshot(
      policy,
      { projectRoot: root, matchedRoot: root },
      policy.limits,
    );
    expect(snapshot.sessionTemplates).toEqual(["hc/other", "hc/session"]);
    expect(() => requireFrozenSessionTemplate(snapshot, "hc/session")).not.toThrow();
    expect(() => requireCurrentSessionTemplate(policy, "hc/session")).not.toThrow();
    expect(() => requireFrozenSessionTemplate(snapshot, "hc/claude")).toThrow(/session-capable/);
    expect(() => requireCurrentSessionTemplate(policy, "hc/claude")).toThrow(/session-capable/);
    const { sessionTemplates: _legacyOmitted, ...legacySnapshot } = snapshot;
    expect(() => requireFrozenSessionTemplate(legacySnapshot, "hc/session")).toThrow(/session-capable/);
    for (const bad of [
      "hc/session",
      ["paseo/x"],
      ["hc/"],
      ["hc/a", "hc/a"],
      Array.from({ length: 65 }, (_, index) => `hc/t${String(index)}`),
    ]) {
      expect(() => validateV2Policy(basePolicy(root, bad))).toThrow(ArgosV2Error);
    }
  });
});

// ------------------------------------------------------------------ result parser and hc adapter

function frame(value: unknown): string {
  return encodeFramedStructuredResult(JSON.stringify(value));
}

function sessionPromptOf(prompt: string): {
  readonly prompt: string;
  readonly resume: string | null;
  readonly checkoutNotice: string | null;
} {
  expect(prompt.startsWith(HC_SESSION_PROMPT_PREFIX)).toBe(true);
  return JSON.parse(prompt.slice(HC_SESSION_PROMPT_PREFIX.length)) as {
    readonly prompt: string;
    readonly resume: string | null;
    readonly checkoutNotice: string | null;
  };
}

function identity(overrides: Partial<WorkerAttemptIdentity> = {}): WorkerAttemptIdentity {
  const base = {
    runId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    operationKey: "01ARZ3NDEKTSV4RRFFQ69G5FAV::0",
    invocationId: "inv:0",
    branchPath: "",
    ordinal: 0,
    kind: "agent" as const,
    attempt: 1,
    launchId: "01ARZ3NDEKTSV4RRFFQ69G5FAV::0#1",
    executor: "hc" as const,
    target: "hc/session",
    role: "implementer",
    args: { role: "implementer", prompt: "SECRET_PROMPT", session: true },
    schema: OUT_SCHEMA,
    argDigest: "a".repeat(64),
    schemaDigest: "b".repeat(64),
    projectRoot: PROJECT,
    projectMatchedRoot: PROJECT,
    workerWriteMode: "read-only" as const,
    limits: { ...V2_PROPOSED_LIMITS },
    deadlineAt: 1_900_000_000_000,
    requireCostCap: false,
  };
  const withFields = { ...base, ...overrides };
  const labels = deriveWorkerLabels({
    runId: withFields.runId,
    operationKey: withFields.operationKey,
    attempt: withFields.attempt,
    launchId: withFields.launchId,
    executor: withFields.executor,
    target: withFields.target,
    projectRoot: withFields.projectRoot,
    workerWriteMode: withFields.workerWriteMode,
  });
  return {
    ...withFields,
    name: overrides.name ?? deriveWorkerName(withFields.launchId),
    labels: overrides.labels ?? labels,
  };
}

function frozenIdentity(overrides: Partial<WorkerAttemptIdentity> = {}): WorkerAttemptIdentity {
  return freezeWorkerAttemptIdentity(identity(overrides));
}

const SESSION_TEMPLATE = {
  name: "session",
  description: "session fixture",
  command: "session",
  error: null as string | null,
};

async function prepareAndLaunch(
  adapter: WorkerAttemptAdapter,
  request: WorkerAttemptIdentity,
) {
  const prepared = await adapter.prepare?.(request);
  if (prepared === undefined) throw new Error("adapter has no prepare");
  if (prepared.status !== "ready") return prepared;
  return await adapter.launch(request);
}

describe("issue #56 hc adapter session protocol", () => {
  it("sends a private prompt envelope, parses the resume id privately and removes the terminal", async () => {
    const prompts: string[] = [];
    let fake: FakeHc | undefined;
    const base = createFakeHcPort({
      templates: [SESSION_TEMPLATE],
      successTextFor: (input) => {
        prompts.push(input.argv[1] ?? "");
        const envelope = sessionPromptOf(input.argv[1] ?? "");
        return frame({
          resume: envelope.resume ?? "resume-1",
          output: { step: envelope.resume === null ? 1 : 2, ok: true },
        });
      },
    });
    fake = base;
    const port = {
      ...base,
      async runTerminal(input: Parameters<FakeHc["runTerminal"]>[0]) {
        return await base.runTerminal(input);
      },
    };
    const adapter = createHcWorkerAdapter({ port, templates: [SESSION_TEMPLATE] });

    const first = frozenIdentity();
    const launched = await prepareAndLaunch(adapter, first);
    expect(launched.status).toBe("launched");
    if (launched.status !== "launched") return;
    expect(prompts).toHaveLength(1);
    expect(sessionPromptOf(prompts[0] ?? "")).toEqual({
      prompt: "SECRET_PROMPT",
      resume: null,
      checkoutNotice: null,
    });
    expect(await adapter.status(first, launched.handle)).toMatchObject({
      status: "terminal",
      ok: true,
    });
    const firstResult = await adapter.result(first, launched.handle);
    expect(firstResult).toEqual({
      status: "settled",
      value: { step: 1, ok: true },
      sessionResumeId: "resume-1",
    });
    expect(JSON.stringify(firstResult)).not.toContain("SECRET_PROMPT");
    expect(await adapter.cleanup(first, launched.handle)).toMatchObject({ status: "cleaned" });
    expect(fake?.terminals()).toHaveLength(0);

    const second = frozenIdentity({
      ordinal: 1,
      launchId: "01ARZ3NDEKTSV4RRFFQ69G5FAV::0#2",
      operationKey: "01ARZ3NDEKTSV4RRFFQ69G5FAV::0",
      args: {
        role: "implementer",
        prompt: "SECRET_PROMPT_TWO",
        session: true,
        resume: "resume-1",
      },
    });
    const launchedSecond = await prepareAndLaunch(adapter, second);
    expect(launchedSecond.status).toBe("launched");
    if (launchedSecond.status !== "launched") return;
    expect(prompts).toHaveLength(2);
    expect(sessionPromptOf(prompts[1] ?? "")).toEqual({
      prompt: "SECRET_PROMPT_TWO",
      resume: "resume-1",
      checkoutNotice: HC_SESSION_CHECKOUT_NOTICE,
    });
    expect(await adapter.status(second, launchedSecond.handle)).toMatchObject({
      status: "terminal",
      ok: true,
    });
    const secondResult = await adapter.result(second, launchedSecond.handle);
    expect(secondResult).toEqual({
      status: "settled",
      value: { step: 2, ok: true },
      sessionResumeId: "resume-1",
    });
    await adapter.cleanup(second, launchedSecond.handle);
    expect(fake?.terminals()).toHaveLength(0);
  });

  it("rejects ordinary prompts that start with the reserved session envelope prefix before launch", async () => {
    const fake = createFakeHcPort({ templates: [SESSION_TEMPLATE] });
    const adapter = createHcWorkerAdapter({ port: fake, templates: [SESSION_TEMPLATE] });
    const envelope = `${HC_SESSION_PROMPT_PREFIX}{"prompt":"spoof","resume":null,"checkoutNotice":null}`;
    // Template prompt normalization trims leading whitespace (including blank leading lines), so
    // each of these ordinary prompts would otherwise be recognized as a session envelope.
    const leadingWhitespace = [
      "",
      " ",
      "\t",
      " \t",
      "\n",
      "\n  ",
      "\t\n ",
      "\r\n",
      "\u00a0",
      "\u2028",
      "\uFEFF",
    ];
    for (const prefix of leadingWhitespace) {
      const request = frozenIdentity({
        args: {
          role: "implementer",
          prompt: `${prefix}${envelope}`,
        },
      });
      const result = await prepareAndLaunch(adapter, request);
      expect(result, JSON.stringify(prefix)).toMatchObject({
        status: "failed",
        failure: { code: "invalid_request" },
        confirmed: true,
        retryable: false,
      });
    }
    expect(fake.launches).toHaveLength(0);
    expect(fake.terminals()).toHaveLength(0);

    const sessionRequest = frozenIdentity({
      args: {
        role: "implementer",
        prompt: `${HC_SESSION_PROMPT_PREFIX}inside`,
        session: true,
      },
    });
    const launched = await prepareAndLaunch(adapter, sessionRequest);
    expect(launched.status).toBe("launched");
    expect(fake.launches).toHaveLength(1);
  });

  it("maps the lost-session protocol result to a confirmed non-retryable session_lost failure", async () => {
    const fake = createFakeHcPort({
      templates: [SESSION_TEMPLATE],
      successTextFor: () => frame({ sessionLost: true }),
    });
    const adapter = createHcWorkerAdapter({ port: fake, templates: [SESSION_TEMPLATE] });
    const request = frozenIdentity({
      args: {
        role: "implementer",
        prompt: "SECRET_PROMPT",
        session: true,
        resume: "private-resume-lost",
      },
    });
    const launched = await prepareAndLaunch(adapter, request);
    expect(launched.status).toBe("launched");
    if (launched.status !== "launched") return;
    expect(await adapter.status(request, launched.handle)).toMatchObject({
      status: "terminal",
      ok: true,
    });
    const result = await adapter.result(request, launched.handle);
    expect(result).toEqual({
      status: "failed",
      failure: { code: "session_lost", message: "the worker session is no longer available" },
      confirmed: true,
      retryable: false,
    });
    expect(JSON.stringify(result)).not.toContain("private-resume-lost");
  });

  it("adopts a session terminal after a lost launch reply without launching a replacement", async () => {
    const fake = createFakeHcPort({
      templates: [SESSION_TEMPLATE],
      launchBehaviour: "create-then-lost-reply",
      successTextFor: (input) => {
        const envelope = sessionPromptOf(input.argv[1] ?? "");
        return frame({
          resume: envelope.resume ?? "resume-adopt",
          output: { step: 1, ok: true },
        });
      },
    });
    const adapter = createHcWorkerAdapter({ port: fake, templates: [SESSION_TEMPLATE] });
    const request = frozenIdentity();
    const launched = await prepareAndLaunch(adapter, request);
    expect(launched.status).toBe("uncertain");
    const adopted = await adapter.adopt(request);
    expect(adopted.status).toBe("found");
    if (adopted.status !== "found") return;
    expect(fake.launches).toHaveLength(1);
    expect(await adapter.status(request, adopted.handle)).toMatchObject({
      status: "terminal",
      ok: true,
    });
    expect(await adapter.result(request, adopted.handle)).toEqual({
      status: "settled",
      value: { step: 1, ok: true },
      sessionResumeId: "resume-adopt",
    });
  });

  it("rejects malformed session result wrappers as invalid output", () => {
    expect(parseBoundedSessionResult(frame({ sessionLost: true }), OUT_SCHEMA, V2_PROPOSED_LIMITS)).toEqual({
      kind: "session_lost",
    });
    expect(
      parseBoundedSessionResult(
        frame({ resume: "r1", output: { step: 1, ok: true } }),
        OUT_SCHEMA,
        V2_PROPOSED_LIMITS,
      ),
    ).toEqual({
      kind: "settled",
      value: { step: 1, ok: true },
      sessionResumeId: "r1",
    });
    for (const bad of [
      frame({ resume: "r1" }),
      frame({ resume: "r1", output: { step: 1, ok: true }, extra: 1 }),
      frame({ resume: "", output: { step: 1, ok: true } }),
      frame({ sessionLost: false }),
      frame({ step: 1, ok: true }),
    ]) {
      expect(() => parseBoundedSessionResult(bad, OUT_SCHEMA, V2_PROPOSED_LIMITS)).toThrow(
        ArgosV2Error,
      );
    }
  });
});

// ------------------------------------------------------------------ host integration

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
}

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "argos-v2-session-host-"));
  tempDirs.push(base);
  chmodSync(base, 0o700);
  const home = join(base, "v2home");
  const project = join(base, "project");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  return { base, home, project };
}

function writePolicy(
  fixture: Fixture,
  options: {
    readonly sessionTemplates?: readonly string[];
    readonly workers?: { readonly trust: string; readonly write: string };
    readonly limits?: Record<string, unknown>;
  } = {},
): void {
  const policy = {
    version: 1,
    allowedProjectRoots: [realpathSync(fixture.project)],
    roles: { implementer: { executor: "hc", target: "hc/session" } },
    workers: options.workers ?? { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS, ...(options.limits ?? {}) },
    ...(options.sessionTemplates === undefined ? {} : { sessionTemplates: options.sessionTemplates }),
  };
  const path = join(fixture.home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function artifactProvider(): ArtifactProvider {
  return async (source: string) =>
    createArtifactEnvelope({
      source,
      compiled: '"use strict";exports.default={};',
      inputSchema: INPUT_SCHEMA,
      versions: VERSIONS,
      features: {
        agentOptionsCwd: 1,
        agentOptionsTimeoutMs: 1,
        gateOptionsWithComment: 1,
        agentSessions: 1,
      },
    });
}

function traceOf(entry: V2EvaluateRequest["history"][number]): ReplayConsumedEntry {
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

function sessionEvaluator(options: { readonly write?: "shared-checkout" } = {}): V2WorkflowEvaluator {
  const write = options.write === undefined ? {} : { write: options.write };
  return async (request) => {
    const outcome = (value: ReplayOutcome): V2EvaluateResult => ({
      ok: true,
      invocationId: request.invocationId,
      runId: request.runId,
      runtimeVersion: VERSIONS.runtime,
      outcome: value,
    });
    const history = request.history;
    const traces = history.map(traceOf);
    if (history.length === 0) {
      return outcome({
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "agent",
            branchPath: "",
            ordinal: 0,
            args: { role: "implementer", prompt: "SECRET_PROMPT_ONE", ...write, session: true },
            schema: OUT_SCHEMA,
          },
        ],
      });
    }
    const first = history[0] as V2EvaluateRequest["history"][number];
    if (history.length === 1) {
      if (first.status === "pending") {
        return outcome({ kind: "blocked", consumed: traces, pendingKeys: [first.key], commands: [] });
      }
      if (first.status === "failed") {
        return outcome({
          kind: "operation_failure",
          failure: first.failure ?? { code: "operation_failed", message: "failed" },
          consumed: traces,
        });
      }
      return outcome({
        kind: "blocked",
        consumed: traces,
        pendingKeys: [],
        commands: [
          {
            kind: "agent",
            branchPath: "",
            ordinal: 1,
            args: {
              role: "implementer",
              prompt: "SECRET_PROMPT_TWO",
              ...write,
              session: true,
              ...(first.sessionResumeId === undefined ? {} : { resume: first.sessionResumeId }),
            },
            schema: OUT_SCHEMA,
          },
        ],
      });
    }
    const second = history[1] as V2EvaluateRequest["history"][number];
    if (second.status === "pending") {
      return outcome({ kind: "blocked", consumed: traces, pendingKeys: [second.key], commands: [] });
    }
    if (second.status === "failed") {
      return outcome({
        kind: "complete",
        consumed: traces,
        result: {
          first: first.result,
          secondFailed: second.failure?.code ?? "operation_failed",
        },
      });
    }
    return outcome({
      kind: "complete",
      consumed: traces,
      result: { first: first.result, second: second.result },
    });
  };
}

async function openHost(
  fixture: Fixture,
  port: FakeHc,
  options: {
    readonly evaluator?: V2WorkflowEvaluator;
    readonly templates?: readonly { readonly name: string; readonly description: string; readonly command: string; readonly error: string | null }[];
    readonly checkoutResolver?: CheckoutResolver;
  } = {},
): Promise<V2Host> {
  const templates = options.templates ?? [SESSION_TEMPLATE];
  const host = await V2Host.open({
    home: fixture.home,
    clock: { now: () => NOW },
    authenticate: () => undefined,
    artifactProvider: artifactProvider(),
    adapters: { hc: createHcWorkerAdapter({ port, templates }) },
    workflowEvaluator: options.evaluator ?? sessionEvaluator(),
    workerPollMs: 1,
    ...(options.checkoutResolver === undefined ? {} : { checkoutResolver: options.checkoutResolver }),
  });
  openHosts.add(host);
  return host;
}

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

async function waitTerminal(host: V2Host, runId: string) {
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
  throw new Error("timed out waiting for terminal session run state");
}

afterEach(async () => {
  for (const host of [...openHosts]) await closeHost(host);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("issue #56 durable session sends", () => {
  it("runs each send as its own operation/attempt, carries the resume id privately and cleans terminals between sends", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { sessionTemplates: ["hc/session"] });
    const prompts: string[] = [];
    const liveAtLaunch: number[] = [];
    let fake: FakeHc | undefined;
    const base = createFakeHcPort({
      templates: [SESSION_TEMPLATE],
      successTextFor: (input) => {
        if (fake !== undefined) {
          liveAtLaunch.push(fake.terminals().filter((terminal) => terminal.state === "live").length);
        }
        prompts.push(input.argv[1] ?? "");
        const envelope = sessionPromptOf(input.argv[1] ?? "");
        return frame({
          resume: envelope.resume ?? "private-resume-1",
          output: { step: envelope.resume === null ? 1 : 2, ok: true },
        });
      },
    });
    fake = base;
    const host = await openHost(fixture, base);
    const admitted = await host.admit({
      requestId: "session-run-1",
      source: "export default workflow({});",
      cwd: fixture.project,
      input: {},
    });
    const state = await waitTerminal(host, admitted.runId);
    expect(state.status).toBe("completed");
    expect(state.result).toEqual({
      value: { first: { step: 1, ok: true }, second: { step: 2, ok: true } },
    });

    const history = await host.getHistory(admitted.runId);
    expect(history).toBeDefined();
    const entries = (history as V2HistoryDocumentValue).entries;
    expect(entries).toHaveLength(2);
    expect(entries[0]?.kind).toBe("agent");
    expect(entries[0]?.status).toBe("settled");
    expect(entries[1]?.kind).toBe("agent");
    expect(entries[1]?.status).toBe("settled");
    expect(entries[0]?.args).toMatchObject({ session: true });
    expect(entries[0]?.args).not.toHaveProperty("resume");
    expect(entries[1]?.args).toMatchObject({ session: true, resume: "private-resume-1" });
    expect(entries[0]?.sessionResumeId).toBe("private-resume-1");
    expect(entries[1]?.sessionResumeId).toBe("private-resume-1");
    expect(entries[0]?.launchIds).toHaveLength(1);
    expect(entries[1]?.launchIds).toHaveLength(1);
    expect(entries[0]?.launchIds[0]).not.toBe(entries[1]?.launchIds[0]);

    const attempts = (history as V2HistoryDocumentValue).workerAttempts;
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) {
      expect(attempt.cleanup).toBe("done");
      expect(attempt.stopVerified).toBe(true);
      expect(attempt.checkoutHeld).toBe(false);
    }
    expect(base.launches).toHaveLength(2);
    expect(base.terminals()).toHaveLength(0);
    expect(liveAtLaunch).toEqual([0, 0]);
    expect(prompts).toHaveLength(2);
    expect(sessionPromptOf(prompts[0] ?? "")).toEqual({
      prompt: "SECRET_PROMPT_ONE",
      resume: null,
      checkoutNotice: null,
    });
    expect(sessionPromptOf(prompts[1] ?? "")).toEqual({
      prompt: "SECRET_PROMPT_TWO",
      resume: "private-resume-1",
      checkoutNotice: HC_SESSION_CHECKOUT_NOTICE,
    });

    const inspection = await host.inspectRun(admitted.runId);
    const publicText = JSON.stringify({
      detail: inspection.state,
      events: inspection.events,
      checkout: inspection.checkout,
    });
    expect(publicText).not.toContain("private-resume-1");
    expect(publicText).not.toContain("SECRET_PROMPT_ONE");
    expect(publicText).not.toContain("SECRET_PROMPT_TWO");
  });

  it("refuses a template without explicit session opt-in with session_unsupported before launch", async () => {
    const fixture = makeFixture();
    writePolicy(fixture);
    const fake = createFakeHcPort({ templates: [SESSION_TEMPLATE] });
    const host = await openHost(fixture, fake);
    const admitted = await host.admit({
      requestId: "session-run-not-opted",
      source: "export default workflow({});",
      cwd: fixture.project,
      input: {},
    });
    const state = await waitTerminal(host, admitted.runId);
    expect(state.status).toBe("failed");
    expect(state.failure?.code).toBe("session_unsupported");
    expect(fake.launches).toHaveLength(0);
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries ?? []).toHaveLength(0);
  });

  it("acquires a fresh exclusive checkout lease for each shared-checkout session send", async () => {
    const fixture = makeFixture();
    const projectRoot = realpathSync(fixture.project);
    writePolicy(fixture, {
      sessionTemplates: ["hc/session"],
      workers: { trust: "trusted", write: "shared-checkout" },
    });
    const checkoutResolver: CheckoutResolver = (root) => ({
      ok: true,
      identity: {
        version: CHECKOUT_IDENTITY_VERSION,
        kind: "git-worktree",
        key: root,
        projectId: "1:1",
        rootId: "2:2",
        gitDir: join(root, ".git"),
        gitDirId: "3:3",
      },
    });
    const fake = createFakeHcPort({
      templates: [SESSION_TEMPLATE],
      successTextFor: (input) => {
        const envelope = sessionPromptOf(input.argv[1] ?? "");
        return frame({
          resume: envelope.resume ?? "private-resume-1",
          output: { step: envelope.resume === null ? 1 : 2, ok: true },
        });
      },
    });
    const host = await openHost(fixture, fake, {
      checkoutResolver,
      evaluator: sessionEvaluator({ write: "shared-checkout" }),
    });
    const admitted = await host.admit({
      requestId: "session-run-writer",
      source: "export default workflow({});",
      cwd: projectRoot,
      input: {},
    });
    const state = await waitTerminal(host, admitted.runId);
    expect(state.status).toBe("completed");
    const history = await host.getHistory(admitted.runId);
    const attempts = (history as V2HistoryDocumentValue).workerAttempts;
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) {
      expect(attempt.workerWriteMode).toBe("shared-checkout");
      expect(attempt.exclusiveCheckout).toBe(true);
      expect(attempt.cleanup).toBe("done");
      expect(attempt.stopVerified).toBe(true);
      expect(attempt.checkoutHeld).toBe(false);
    }
    expect((attempts[0]?.generation ?? 0)).toBeGreaterThanOrEqual(1);
    expect((attempts[1]?.generation ?? 0)).toBeGreaterThan(attempts[0]?.generation ?? 0);
    expect(fake.terminals()).toHaveLength(0);
    const inspection = await host.inspectRun(admitted.runId);
    expect(inspection.checkout.requests).toEqual([]);
  });

  it("returns typed session_lost without automatic retry so the workflow can decide", async () => {
    const fixture = makeFixture();
    writePolicy(fixture, { sessionTemplates: ["hc/session"] });
    const fake = createFakeHcPort({
      templates: [SESSION_TEMPLATE],
      successTextFor: (input) => {
        const envelope = sessionPromptOf(input.argv[1] ?? "");
        if (envelope.resume === null) {
          return frame({ resume: "private-resume-1", output: { step: 1, ok: true } });
        }
        return frame({ sessionLost: true });
      },
    });
    const host = await openHost(fixture, fake);
    const admitted = await host.admit({
      requestId: "session-run-lost",
      source: "export default workflow({});",
      cwd: fixture.project,
      input: {},
    });
    const state = await waitTerminal(host, admitted.runId);
    expect(state.status).toBe("completed");
    expect(state.result).toEqual({
      value: { first: { step: 1, ok: true }, secondFailed: "session_lost" },
    });
    const history = await host.getHistory(admitted.runId);
    expect(history?.entries[1]?.status).toBe("failed");
    expect(history?.entries[1]?.failure?.code).toBe("session_lost");
    expect(history?.entries[1]?.attempts).toBe(1);
    expect(history?.entries[1]?.launchIds).toHaveLength(1);
    expect(history?.entries[1]?.sessionResumeId).toBeUndefined();
    expect(fake.launches).toHaveLength(2);
    expect(fake.terminals()).toHaveLength(0);
  });
});
