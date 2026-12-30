/**
 * Issue #52 per-call `cwd` unit/regression tests (process-free).
 *
 * Covers SDK runtime + wire/replay contracts, frozen/current allowed-root checks, per-call
 * checkout queue scoping across distinct worktrees, symlink/subdirectory aliases, `ctx.exec`
 * cwd propagation, lost-reply adoption/cleanup and inspection-hold acknowledgement using the
 * call's cwd. No process, socket, real Git or external executor is used.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { afterEach, describe, expect, it } from "vitest";

import {
  CwdPathSchema,
  normalizeAgentCommandArgs,
  normalizeExecCommandArgs,
  validateCommandEnvelope,
  schemaDigest,
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  type SchemaDescriptor,
} from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { canonicalJson, canonicalJsonDigest, JSON_MAX_DEPTH } from "../../src/v2/json.js";
import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import { V2Host, type V2Clock } from "../../src/v2/durable/host.js";
import {
  evaluatorHistory,
  historyEntryDigests,
  validateHistoryDocument,
} from "../../src/v2/durable/history.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import {
  ReplayAgentCommandDraftSchema,
  ReplayExecCommandDraftSchema,
  validateReplayRequest,
  type HelperReplayRequest,
  type ReplayConsumedEntry,
  type ReplayOutcome,
} from "../../src/v2/evaluator/bridge.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import {
  PINNED_COMPILER_VERSION,
  PINNED_SDK_VERSION,
} from "../../src/v2/evaluator/compiler.js";
import {
  CHECKOUT_IDENTITY_VERSION,
  type CheckoutIdentitySnapshot,
  type CheckoutResolver,
} from "../../src/v2/platform/checkout.js";
import {
  COMMAND_ROUTING_IDENTITY,
  COMMAND_WORKER_CAPABILITIES,
} from "../../src/v2/adapters/command.js";
import type {
  WorkerAdapterCapabilities,
  WorkerAdoptionResult,
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
  WorkerAttemptOutcome,
  WorkerCleanupResult,
  WorkerHandle,
  WorkerLaunchResult,
  WorkerPrepareResult,
  WorkerStatusResult,
} from "../../src/v2/adapters/port.js";
import type { WorkerWriteMode } from "../../src/v2/policy.js";
import { createFakeHcPort } from "./fakes/hc.js";
import { createHcWorkerAdapter } from "../../src/v2/adapters/hc.js";
import { encodeFramedStructuredResult } from "../../src/v2/adapters/result.js";
import type { V2WorkerAttemptState } from "../../src/v2/durable/documents.js";
import { checkoutPublicRef } from "../../src/v2/durable/checkout.js";

const NOW = 1_700_000_000_000;
const SOURCE = "export default {};\n";
const INPUT_SCHEMA = { kind: "object" as const, shape: {} };
const OUTPUT_SCHEMA: SchemaDescriptor = {
  kind: "object",
  shape: { ok: { kind: "boolean" } },
};
const VERSIONS = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: process.version,
};

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

afterEach(async () => {
  for (const host of [...openHosts]) {
    openHosts.delete(host);
    try {
      await host.close();
    } catch {
      // Best effort cleanup after a failed assertion.
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempBase(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-cwd-")));
  tempDirs.push(base);
  chmodSync(base, 0o700);
  return base;
}

function makeDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function gitIdentity(
  projectRoot: string,
  key: string,
  rootId: string,
): CheckoutIdentitySnapshot {
  return {
    version: CHECKOUT_IDENTITY_VERSION,
    kind: "git-worktree",
    key,
    projectId: `1:${String(projectRoot.length)}`,
    rootId,
    gitDir: `${key}/.git`,
    gitDirId: "3:3",
  };
}

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly worktreeA: string;
  readonly worktreeB: string;
  readonly subA: string;
  readonly aliasA: string;
  readonly outside: string;
  readonly escapeLink: string;
  readonly resolver: CheckoutResolver;
}

function makeFixture(
  options: {
    readonly write?: WorkerWriteMode;
    readonly allowedRoots?: (fixture: {
      readonly worktreeA: string;
      readonly worktreeB: string;
      readonly base: string;
    }) => readonly string[];
    readonly commands?: Record<string, unknown>;
  } = {},
): Fixture {
  const base = makeTempBase();
  const home = makeDir(join(base, "home"));
  const worktreeA = makeDir(join(base, "worktree-a"));
  const worktreeB = makeDir(join(base, "worktree-b"));
  const subA = makeDir(join(worktreeA, "sub"));
  const aliasA = join(base, "alias-a");
  symlinkSync(worktreeA, aliasA, "dir");
  const outside = makeDir(join(base, "outside"));
  const escapeLink = join(worktreeA, "escape");
  symlinkSync(outside, escapeLink, "dir");
  const fixture: Fixture = {
    base,
    home,
    worktreeA,
    worktreeB,
    subA,
    aliasA,
    outside,
    escapeLink,
    resolver: (projectRoot) => {
      if (projectRoot === worktreeA || projectRoot === subA) {
        return { ok: true, identity: gitIdentity(projectRoot, worktreeA, "10:10") };
      }
      if (projectRoot === worktreeB) {
        return { ok: true, identity: gitIdentity(projectRoot, worktreeB, "20:20") };
      }
      return { ok: true, identity: gitIdentity(projectRoot, projectRoot, "30:30") };
    },
  };
  writePolicy(fixture, {
    write: options.write ?? "shared-checkout",
    allowedRoots:
      options.allowedRoots?.({ worktreeA, worktreeB, base }) ?? [worktreeA, worktreeB],
    ...(options.commands === undefined ? {} : { commands: options.commands }),
  });
  return fixture;
}

function writePolicy(
  fixture: Fixture,
  options: {
    readonly write?: WorkerWriteMode;
    readonly allowedRoots?: readonly string[];
    readonly commands?: Record<string, unknown>;
    readonly limits?: Partial<typeof V2_PROPOSED_LIMITS>;
  } = {},
): void {
  const policy = {
    version: 1,
    allowedProjectRoots: options.allowedRoots ?? [fixture.worktreeA, fixture.worktreeB],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: options.write ?? "shared-checkout" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS, ...(options.limits ?? {}) },
    ...(options.commands === undefined ? {} : { commands: options.commands }),
  };
  const path = join(fixture.home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function artifactProvider() {
  return async () =>
    createArtifactEnvelope({
      source: SOURCE,
      compiled: '"use strict";exports.default={};',
      inputSchema: INPUT_SCHEMA,
      versions: VERSIONS,
    });
}

function evaluateResult(request: V2EvaluateRequest, outcome: ReplayOutcome): V2EvaluateResult {
  return {
    ok: true,
    invocationId: request.invocationId,
    runId: request.runId,
    runtimeVersion: VERSIONS.runtime,
    outcome,
  };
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

interface SingleSpec {
  readonly kind: "agent" | "exec";
  readonly prompt?: string;
  readonly write?: WorkerWriteMode;
  readonly cwd?: string;
  readonly command?: string;
  readonly catchFailure?: boolean;
}

function queuedSingleEvaluator(specs: SingleSpec[]): V2WorkflowEvaluator {
  const byRun = new Map<string, SingleSpec>();
  return async (request) => {
    let spec = byRun.get(request.runId);
    if (spec === undefined) {
      spec = specs.shift();
      if (spec === undefined) throw new Error("no evaluator spec queued for run");
      byRun.set(request.runId, spec);
    }
    return await singleEvaluator(spec)(request);
  };
}

function singleEvaluator(spec: SingleSpec): V2WorkflowEvaluator {
  return async (request) => {
    const entry = request.history.find(
      (candidate) => candidate.branchPath === "" && candidate.ordinal === 0,
    );
    if (entry === undefined) {
      if (spec.kind === "agent") {
        return evaluateResult(request, {
          kind: "blocked",
          consumed: [],
          pendingKeys: [],
          commands: [
            {
              kind: "agent",
              branchPath: "",
              ordinal: 0,
              args: {
                role: "worker",
                prompt: spec.prompt ?? "Work",
                ...(spec.write === undefined ? {} : { write: spec.write }),
                ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
              } as never,
              schema: OUTPUT_SCHEMA as never,
            },
          ],
        });
      }
      return evaluateResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "exec",
            branchPath: "",
            ordinal: 0,
            args: {
              command: spec.command ?? "echo",
              args: [],
              ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
            } as never,
            schema: null,
          },
        ],
      });
    }
    const trace = traceOf(entry);
    if (entry.status === "pending") {
      return evaluateResult(request, {
        kind: "blocked",
        consumed: [trace],
        pendingKeys: [entry.key],
        commands: [],
      });
    }
    if (entry.status === "failed") {
      if (spec.catchFailure === true) {
        return evaluateResult(request, {
          kind: "complete",
          consumed: [trace],
          result: { caught: entry.failure },
        });
      }
      return evaluateResult(request, {
        kind: "operation_failure",
        consumed: [trace],
        failure: entry.failure ?? { code: "operation_failed", message: "failed" },
      });
    }
    return evaluateResult(request, { kind: "complete", consumed: [trace], result: entry.result });
  };
}

interface BranchSpec {
  readonly kind: "agent" | "exec";
  readonly prompt?: string;
  readonly write?: WorkerWriteMode;
  readonly cwd?: string;
  readonly command?: string;
}

function parallelEvaluator(specs: readonly BranchSpec[]): V2WorkflowEvaluator {
  return async (request) => {
    const container = request.history.find(
      (entry) => entry.branchPath === "" && entry.ordinal === 0,
    );
    if (container === undefined) {
      return evaluateResult(request, {
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "parallel",
            branchPath: "",
            ordinal: 0,
            args: {
              items: specs.map((spec, index) => spec.prompt ?? spec.command ?? `item-${String(index)}`),
              concurrency: Math.min(Math.max(1, specs.length), 3),
            } as never,
            schema: null,
          },
        ],
      });
    }
    const traces = request.history.map(traceOf);
    const branches = specs.map((_, index) =>
      request.history.find(
        (entry) => entry.branchPath === `0.${String(index)}` && entry.ordinal === 0,
      ),
    );
    const pendingKeys = request.history
      .filter((entry) => entry.status === "pending")
      .map((entry) => entry.key);
    const commands: Extract<ReplayOutcome, { kind: "blocked" }>["commands"] = [];
    for (let index = 0; index < specs.length; index += 1) {
      if (branches[index] !== undefined) continue;
      const spec = specs[index] as BranchSpec;
      if (spec.kind === "agent") {
        commands.push({
          kind: "agent",
          branchPath: `0.${String(index)}`,
          ordinal: 0,
          args: {
            role: "worker",
            prompt: spec.prompt ?? `Work ${String(index)}`,
            ...(spec.write === undefined ? {} : { write: spec.write }),
            ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
          } as never,
          schema: OUTPUT_SCHEMA as never,
        });
      } else {
        commands.push({
          kind: "exec",
          branchPath: `0.${String(index)}`,
          ordinal: 0,
          args: {
            command: spec.command ?? "echo",
            args: [],
            ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
          } as never,
          schema: null,
        });
      }
    }
    if (commands.length > 0 || pendingKeys.length > 0) {
      return evaluateResult(request, {
        kind: "blocked",
        consumed: traces,
        pendingKeys,
        commands,
      });
    }
    return evaluateResult(request, {
      kind: "complete",
      consumed: traces,
      result: { rows: branches.map((entry) => entry?.result ?? null) },
    });
  };
}

interface LedgerRecord {
  readonly request: WorkerAttemptIdentity;
  readonly address: string;
  readonly handle: WorkerHandle;
  exited: boolean;
  removed: boolean;
  outcome: WorkerAttemptOutcome;
}

function createLedgerAdapter(options: {
  readonly enforcesReadOnly?: boolean;
  readonly prepare?: (request: WorkerAttemptIdentity) => Promise<WorkerPrepareResult>;
  readonly adopt?: (request: WorkerAttemptIdentity) => Promise<WorkerAdoptionResult>;
  readonly resultOutcome?: (request: WorkerAttemptIdentity) => WorkerAttemptOutcome;
} = {}) {
  let sequence = 0;
  const records = new Map<string, LedgerRecord>();
  const launches: WorkerAttemptIdentity[] = [];
  const stops: string[] = [];
  const active = new Map<string, string>();
  let maxActive = 0;
  const capabilities: WorkerAdapterCapabilities = {
    executor: "hc",
    identity: "labels",
    adoption: "verified-unique",
    status: "poll",
    result: "structured-json",
    cleanup: "kill-then-remove",
    metering: "none",
    accessModes: ["read-only", "shared-checkout"],
    enforcesReadOnly: options.enforcesReadOnly === true,
    enforcesWorktreeIsolation: false,
  };
  const adapter: WorkerAttemptAdapter = {
    executor: "hc",
    routingIdentity: "c".repeat(64),
    capabilities,
    ...(options.prepare === undefined ? {} : { prepare: options.prepare }),
    async adopt(request): Promise<WorkerAdoptionResult> {
      if (options.adopt !== undefined) return await options.adopt(request);
      return { status: "absent" };
    },
    async launch(request): Promise<WorkerLaunchResult> {
      launches.push(request);
      sequence += 1;
      const address = `cwd-term-${String(sequence)}`;
      const handle: WorkerHandle = {
        address,
        name: request.name,
        target: request.target,
        projectRoot: request.projectRoot,
      };
      const record: LedgerRecord = {
        request,
        address,
        handle,
        exited: false,
        removed: false,
        outcome: options.resultOutcome?.(request) ?? { status: "settled", value: { ok: true } },
      };
      records.set(request.launchId, record);
      active.set(request.launchId, address);
      if (active.size > maxActive) maxActive = active.size;
      return { status: "launched", handle };
    },
    async status(_request, handle): Promise<WorkerStatusResult> {
      const record = [...records.values()].find((candidate) => candidate.address === handle.address);
      if (record === undefined) return { status: "uncertain", reason: "terminal identity is missing" };
      if (!record.exited) return { status: "running" };
      return {
        status: "terminal",
        exitCode: 0,
        signal: null,
        reason: "exited",
        protocolState: null,
        ok: true,
      };
    },
    async result(_request, handle): Promise<WorkerAttemptOutcome> {
      const record = [...records.values()].find((candidate) => candidate.address === handle.address);
      if (record === undefined || !record.exited) {
        throw new Error("result read before terminal exit");
      }
      return record.outcome;
    },
    async cleanup(_request, handle): Promise<WorkerCleanupResult> {
      const record = [...records.values()].find((candidate) => candidate.address === handle.address);
      if (record === undefined || record.removed) return { status: "absent" };
      record.removed = true;
      stops.push(record.address);
      active.delete(record.request.launchId);
      return { status: "cleaned" };
    },
  };
  return {
    adapter,
    launches,
    stops,
    activeCount: () => active.size,
    maxActive: () => maxActive,
    finish: (launchId: string, outcome?: WorkerAttemptOutcome): void => {
      const record = records.get(launchId);
      if (record === undefined) throw new Error(`unknown launch ${launchId}`);
      record.exited = true;
      if (outcome !== undefined) record.outcome = outcome;
    },
  };
}

function createCommandAdapter() {
  const launches: WorkerAttemptIdentity[] = [];
  let sequence = 0;
  const adapter: WorkerAttemptAdapter = {
    executor: "command",
    routingIdentity: COMMAND_ROUTING_IDENTITY,
    capabilities: COMMAND_WORKER_CAPABILITIES,
    async adopt(): Promise<WorkerAdoptionResult> {
      return { status: "uncertain", reason: "local command cannot be adopted" };
    },
    async launch(request): Promise<WorkerLaunchResult> {
      launches.push(request);
      sequence += 1;
      return {
        status: "launched",
        handle: {
          address: `cmd-term-${String(sequence)}`,
          name: request.name,
          target: request.target,
          projectRoot: request.projectRoot,
        },
      };
    },
    async status(): Promise<WorkerStatusResult> {
      return {
        status: "terminal",
        exitCode: 0,
        signal: null,
        reason: null,
        protocolState: null,
        ok: true,
      };
    },
    async result(): Promise<WorkerAttemptOutcome> {
      return {
        status: "settled",
        value: { exitCode: 0, outputTail: "ok\n", outputTruncated: false },
      };
    },
    async cleanup(): Promise<WorkerCleanupResult> {
      return { status: "cleaned" };
    },
  };
  return { adapter, launches };
}

async function openHost(
  fixture: Fixture,
  options: {
    readonly evaluator: V2WorkflowEvaluator;
    readonly adapter: WorkerAttemptAdapter;
    readonly commandAdapter?: WorkerAttemptAdapter;
    readonly clock?: V2Clock;
  },
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    clock: options.clock ?? { now: () => NOW },
    authenticate: () => undefined,
    adapters: { hc: options.adapter },
    ...(options.commandAdapter === undefined ? {} : { commandAdapter: options.commandAdapter }),
    artifactProvider: artifactProvider(),
    workflowEvaluator: options.evaluator,
    workerPollMs: 1,
    checkoutResolver: fixture.resolver,
  });
  openHosts.add(host);
  return host;
}

async function closeHost(host: V2Host): Promise<void> {
  openHosts.delete(host);
  await host.close();
}

function admitRequest(fixture: Fixture, requestId: string) {
  return { requestId, source: SOURCE, cwd: fixture.worktreeA, input: {} };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

async function waitTerminal(host: V2Host, runId: string) {
  let state: Awaited<ReturnType<V2Host["getRunState"]>>;
  await waitFor(async () => {
    state = await host.getRunState(runId);
    return (
      state !== undefined &&
      (state.status === "completed" ||
        state.status === "failed" ||
        state.status === "suspended" ||
        state.status === "cancelled")
    );
  }, "terminal run state");
  return state as NonNullable<typeof state>;
}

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

// ------------------------------------------------------------------ SDK runtime + contracts

interface RuntimeContext {
  agent(options: Record<string, unknown>): Promise<unknown>;
  exec(options: Record<string, unknown>): Promise<unknown>;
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
  readonly runId?: string;
  readonly agentOptionsCwd?: boolean;
}): Promise<Record<string, unknown>> {
  const runtime = sdkRuntime();
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  delete globalRecord["__argosReplayOutcome"];
  const branchStorage = new AsyncLocalStorage<unknown>();
  const instance = runtime.createReplayRuntime({
    runId: options.runId ?? "run-cwd",
    invocationId: "invocation-cwd",
    history: options.history,
    limits: { maxFanout: 12, maxConcurrentWorkersPerRun: 3 },
    ...(options.agentOptionsCwd === undefined
      ? {}
      : { agentOptionsCwd: options.agentOptionsCwd }),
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

function commandFor(
  kind: "agent" | "exec",
  args: Record<string, unknown>,
  schema: SchemaDescriptor | null,
): Record<string, unknown> {
  const normalized =
    kind === "agent"
      ? normalizeAgentCommandArgs(args)
      : normalizeExecCommandArgs(args);
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "command",
    invocationId: "invocation-cwd",
    runId: "run-cwd",
    branchPath: "",
    ordinal: 0,
    kind,
    args: normalized,
    schema,
    argDigest: canonicalJsonDigest(normalized),
    schemaDigest: schema === null ? null : schemaDigest(schema),
    branchCount: null,
    concurrency: null,
  };
}

describe("issue #52 per-call cwd runtime and contracts", () => {
  it("adds cwd only when provided so legacy args and digests stay byte-identical", async () => {
    const output = { descriptor: OUTPUT_SCHEMA };
    const oldArgs = { role: "planner", prompt: "Plan legacy" };
    const oldDigest = canonicalJsonDigest(oldArgs);
    const omitted = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.agent({ ...oldArgs, output });
        return { ok: true };
      },
    });
    expect(omitted["commands"]).toEqual([
      {
        kind: "agent",
        branchPath: "",
        ordinal: 0,
        args: oldArgs,
        schema: OUTPUT_SCHEMA,
      },
    ]);
    const withCwd = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.agent({ ...oldArgs, output, cwd: "/abs/project-b" });
        return { ok: true };
      },
    });
    expect(withCwd["commands"]).toEqual([
      {
        kind: "agent",
        branchPath: "",
        ordinal: 0,
        args: { ...oldArgs, cwd: "/abs/project-b" },
        schema: OUTPUT_SCHEMA,
      },
    ]);
    const withWrite = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.agent({
          ...oldArgs,
          output,
          write: "shared-checkout",
          cwd: "/abs/project-b",
        });
        return { ok: true };
      },
    });
    expect(withWrite["commands"]).toEqual([
      {
        kind: "agent",
        branchPath: "",
        ordinal: 0,
        args: { ...oldArgs, write: "shared-checkout", cwd: "/abs/project-b" },
        schema: OUTPUT_SCHEMA,
      },
    ]);

    const execOmitted = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.exec({ command: "echo", args: ["ok"] });
        return { ok: true };
      },
    });
    expect(execOmitted["commands"]).toEqual([
      {
        kind: "exec",
        branchPath: "",
        ordinal: 0,
        args: { command: "echo", args: ["ok"] },
        schema: null,
      },
    ]);
    const execWithCwd = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.exec({ command: "echo", args: ["ok"], cwd: "/abs/project-b" });
        return { ok: true };
      },
    });
    expect(execWithCwd["commands"]).toEqual([
      {
        kind: "exec",
        branchPath: "",
        ordinal: 0,
        args: { command: "echo", args: ["ok"], cwd: "/abs/project-b" },
        schema: null,
      },
    ]);

    expect(normalizeAgentCommandArgs(oldArgs)).toEqual(oldArgs);
    expect(canonicalJsonDigest(normalizeAgentCommandArgs(oldArgs))).toBe(oldDigest);
    expect(normalizeExecCommandArgs({ command: "echo" })).toEqual({ command: "echo", args: [] });

    for (const cwd of ["relative", "", "/bad\0path", `/${"x".repeat(1_024)}`, 1, null]) {
      const outcome = await runRuntime({
        history: [],
        run: async (ctx) => {
          await ctx.agent({ ...oldArgs, output, cwd });
          return { ok: true };
        },
      });
      expect(outcome).toMatchObject({ kind: "fatal", code: "policy_violation" });
      const execOutcome = await runRuntime({
        history: [],
        run: async (ctx) => {
          await ctx.exec({ command: "echo", cwd });
          return { ok: true };
        },
      });
      expect(execOutcome).toMatchObject({ kind: "fatal", code: "policy_violation" });
    }
    const undefinedOwn = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.agent({ ...oldArgs, output, cwd: undefined });
        return { ok: true };
      },
    });
    expect(undefinedOwn).toMatchObject({ kind: "fatal", code: "policy_violation" });
  });

  it("keeps legacy agent options cwd ignored for pre-#52 artifacts (settled and future calls)", async () => {
    const output = { descriptor: OUTPUT_SCHEMA };
    const legacyArgs = { role: "planner", prompt: "Legacy first" };
    const legacyHistory = [
      {
        key: "run-cwd::0",
        branchPath: "",
        ordinal: 0,
        kind: "agent",
        status: "settled",
        argCanonical: canonicalJson(legacyArgs),
        schemaCanonical: canonicalJson(OUTPUT_SCHEMA),
        argDigest: canonicalJsonDigest(legacyArgs),
        schemaDigest: schemaDigest(OUTPUT_SCHEMA),
        branchCount: null,
        concurrency: null,
        result: { ok: true },
        failure: null,
      },
    ];
    const optionsVariable = { ...legacyArgs, output, cwd: "/abs/project-b" };

    // A settled legacy call with an extra cwd property on its options variable replays intact.
    const settled = await runRuntime({
      history: legacyHistory,
      agentOptionsCwd: false,
      run: async (ctx) => {
        const value = await ctx.agent(optionsVariable);
        return { value };
      },
    });
    expect(settled).toMatchObject({ kind: "complete", result: { value: { ok: true } } });

    // Without the frozen legacy gate the new parser would add cwd and diverge before dispatch.
    const diverged = await runRuntime({
      history: legacyHistory,
      run: async (ctx) => {
        await ctx.agent(optionsVariable);
        return { ok: true };
      },
    });
    expect(diverged).toMatchObject({
      kind: "fatal",
      code: "nondeterministic_workflow",
      reason: "argument",
    });

    // Future calls in an already admitted legacy run keep ignoring extra cwd too.
    const futureLegacy = await runRuntime({
      history: legacyHistory,
      agentOptionsCwd: false,
      run: async (ctx) => {
        await ctx.agent({ role: "planner", prompt: "Legacy first", output });
        await ctx.agent({
          role: "planner",
          prompt: "Legacy second",
          output,
          cwd: "/abs/project-b",
        });
        return { done: true };
      },
    });
    expect(futureLegacy).toMatchObject({
      kind: "blocked",
      commands: [
        {
          kind: "agent",
          branchPath: "",
          ordinal: 1,
          args: { role: "planner", prompt: "Legacy second" },
        },
      ],
    });
    const futureCurrent = await runRuntime({
      history: legacyHistory,
      run: async (ctx) => {
        await ctx.agent({ role: "planner", prompt: "Legacy first", output });
        await ctx.agent({
          role: "planner",
          prompt: "Legacy second",
          output,
          cwd: "/abs/project-b",
        });
        return { done: true };
      },
    });
    expect(futureCurrent).toMatchObject({
      kind: "blocked",
      commands: [
        {
          kind: "agent",
          branchPath: "",
          ordinal: 1,
          args: { role: "planner", prompt: "Legacy second", cwd: "/abs/project-b" },
        },
      ],
    });

    // The legacy parser ignores malformed extra cwd while the current parser rejects it.
    const ignoredMalformed = await runRuntime({
      history: [],
      agentOptionsCwd: false,
      run: async (ctx) => {
        await ctx.agent({ role: "planner", prompt: "Legacy", output, cwd: undefined });
        return { done: true };
      },
    });
    expect(ignoredMalformed).toMatchObject({
      kind: "blocked",
      commands: [{ args: { role: "planner", prompt: "Legacy" } }],
    });
    const currentMalformed = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.agent({ role: "planner", prompt: "Legacy", output, cwd: undefined });
        return { done: true };
      },
    });
    expect(currentMalformed).toMatchObject({ kind: "fatal", code: "policy_violation" });

    // Legacy ctx.exec keeps its pre-#52 strict option keys and rejects a cwd property.
    const legacyExec = await runRuntime({
      history: [],
      agentOptionsCwd: false,
      run: async (ctx) => {
        await ctx.exec({ command: "echo", args: ["ok"], cwd: "/abs/project-b" });
        return { done: true };
      },
    });
    expect(legacyExec).toMatchObject({
      kind: "fatal",
      code: "policy_violation",
      reason: "invalid_arguments",
    });
  });

  it("bounds cwd in UTF-16 code units consistently across runtime and contracts", async () => {
    const output = { descriptor: OUTPUT_SCHEMA };
    const boundary = "/" + "é".repeat(1023);
    expect(boundary.length).toBe(1024);
    expect(Buffer.byteLength(boundary, "utf8")).toBeGreaterThan(1024);
    const tooLong = boundary + "é";
    const emojiBoundary = "/" + "😀".repeat(511) + "x";
    expect(emojiBoundary.length).toBe(1024);
    const emojiTooLong = emojiBoundary + "x";

    expect(CwdPathSchema.safeParse(boundary).success).toBe(true);
    expect(CwdPathSchema.safeParse(tooLong).success).toBe(false);
    expect(CwdPathSchema.safeParse(emojiBoundary).success).toBe(true);
    expect(CwdPathSchema.safeParse(emojiTooLong).success).toBe(false);
    expect(normalizeAgentCommandArgs({ role: "planner", prompt: "Do", cwd: boundary })).toEqual({
      role: "planner",
      prompt: "Do",
      cwd: boundary,
    });
    expect(normalizeExecCommandArgs({ command: "echo", cwd: boundary })).toEqual({
      command: "echo",
      args: [],
      cwd: boundary,
    });
    for (const cwd of [tooLong, emojiTooLong]) {
      expectCode(
        () => normalizeAgentCommandArgs({ role: "planner", prompt: "Do", cwd }),
        "invalid_command",
      );
      expectCode(() => normalizeExecCommandArgs({ command: "echo", cwd }), "invalid_command");
      const agentOutcome = await runRuntime({
        history: [],
        run: async (ctx) => {
          await ctx.agent({ role: "planner", prompt: "Do", output, cwd });
          return { done: true };
        },
      });
      expect(agentOutcome).toMatchObject({ kind: "fatal", code: "policy_violation" });
      const execOutcome = await runRuntime({
        history: [],
        run: async (ctx) => {
          await ctx.exec({ command: "echo", cwd });
          return { done: true };
        },
      });
      expect(execOutcome).toMatchObject({ kind: "fatal", code: "policy_violation" });
    }
    const accepted = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.agent({ role: "planner", prompt: "Do", output, cwd: boundary });
        return { done: true };
      },
    });
    expect(accepted).toMatchObject({
      kind: "blocked",
      commands: [
        {
          kind: "agent",
          args: { role: "planner", prompt: "Do", cwd: boundary },
        },
      ],
    });
    const execAccepted = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.exec({ command: "echo", cwd: emojiBoundary });
        return { done: true };
      },
    });
    expect(execAccepted).toMatchObject({
      kind: "blocked",
      commands: [
        {
          kind: "exec",
          args: { command: "echo", args: [], cwd: emojiBoundary },
        },
      ],
    });
  });

  it("normalizes, validates and replays cwd in agent/exec contracts and history", async () => {
    const agentArgs = { role: "worker", prompt: "Do", cwd: "/abs/project-b" };
    expect(normalizeAgentCommandArgs(agentArgs)).toEqual(agentArgs);
    expect(normalizeAgentCommandArgs({ ...agentArgs, write: "read-only" })).toEqual(agentArgs);
    expect(
      normalizeAgentCommandArgs({ ...agentArgs, write: "shared-checkout" }),
    ).toEqual({ ...agentArgs, write: "shared-checkout" });
    for (const bad of [
      { role: "worker", prompt: "Do", cwd: "rel" },
      { role: "worker", prompt: "Do", cwd: "/x\0y" },
      { role: "worker", prompt: "Do", cwd: "" },
      { role: "worker", prompt: "Do", cwd: undefined },
      { role: "worker", prompt: "Do", cwd: 1 },
      { role: "worker", prompt: "Do", cwd: "/x", extra: true },
    ]) {
      expectCode(() => normalizeAgentCommandArgs(bad), "invalid_command");
      expectCode(() => validateCommandEnvelope(commandFor("agent", bad, OUTPUT_SCHEMA)), "invalid_command");
    }
    const agentEnvelope = validateCommandEnvelope(commandFor("agent", agentArgs, OUTPUT_SCHEMA));
    expect(agentEnvelope.kind).toBe("agent");
    if (agentEnvelope.kind === "agent") {
      expect(agentEnvelope.args).toEqual(agentArgs);
      expect(agentEnvelope.argDigest).toBe(canonicalJsonDigest(agentArgs));
    }

    const execArgs = { command: "echo", args: ["ok"], cwd: "/abs/project-b" };
    expect(normalizeExecCommandArgs(execArgs)).toEqual(execArgs);
    expect(normalizeExecCommandArgs({ command: "echo", cwd: "/abs/project-b" })).toEqual({
      command: "echo",
      args: [],
      cwd: "/abs/project-b",
    });
    for (const bad of [
      { command: "echo", cwd: "rel" },
      { command: "echo", cwd: "/x\0y" },
      { command: "echo", cwd: undefined },
      { command: "echo", cwd: 1 },
      { command: "echo", cwd: "/x", extra: true },
    ]) {
      expectCode(() => normalizeExecCommandArgs(bad), "invalid_command");
      expectCode(() => validateCommandEnvelope(commandFor("exec", bad, null)), "invalid_command");
    }
    const execEnvelope = validateCommandEnvelope(commandFor("exec", execArgs, null));
    expect(execEnvelope.kind).toBe("exec");
    if (execEnvelope.kind === "exec") {
      expect(execEnvelope.args).toEqual(execArgs);
    }

    expect(
      ReplayAgentCommandDraftSchema.safeParse({
        kind: "agent",
        branchPath: "",
        ordinal: 0,
        args: agentArgs,
        schema: OUTPUT_SCHEMA,
      }).success,
    ).toBe(true);
    expect(
      ReplayExecCommandDraftSchema.safeParse({
        kind: "exec",
        branchPath: "",
        ordinal: 0,
        args: execArgs,
        schema: null,
      }).success,
    ).toBe(true);

    // History entries carrying cwd validate without any internal project fields, and replay
    // canonical/digest checks include cwd.
    const history = validateHistoryDocument(
      {
        version: 1,
        runId: "run-cwd",
        status: "waiting",
        cursor: 2,
        createdAt: NOW,
        updatedAt: NOW,
        deadlineAt: NOW + 60_000,
        artifactDigest: "a".repeat(64),
        versions: { sdk: "0.1.6", compiler: "7.0.2", runtime: "v26.0.0" },
        started: true,
        entries: [
          {
            key: "run-cwd::0",
            invocationId: "inv:0",
            branchPath: "",
            ordinal: 0,
            kind: "agent",
            args: agentArgs,
            schema: OUTPUT_SCHEMA,
            argDigest: canonicalJsonDigest(agentArgs),
            schemaDigest: schemaDigest(OUTPUT_SCHEMA),
            executor: "hc",
            target: "hc/claude",
            exclusiveCheckout: false,
            reservationReleased: false,
            branchCount: null,
            concurrency: null,
            gateId: null,
            wakeAt: null,
            status: "pending",
            attempt: 1,
            attempts: 1,
            childTaskId: "7",
            launchIds: ["run-cwd::0#1"],
            result: null,
            failure: null,
            attemptFailures: [],
          },
        ],
        reservations: { operations: 1, workers: 1, attempts: 1, activeWorkers: 1 },
        result: null,
        failure: null,
        fence: { cancelled: false, at: null },
        suspension: null,
        workerAttempts: [],
        unresolvedWorkers: [],
      },
      "run-cwd",
    );
    expect(history.entries[0]?.args).toEqual(agentArgs);
    const projected = evaluatorHistory(history.entries);
    expect(projected[0]?.argCanonical).toBe(canonicalJson(agentArgs));
    expect(historyEntryDigests({ args: agentArgs as never, schema: OUTPUT_SCHEMA as never })).toEqual({
      argDigest: canonicalJsonDigest(agentArgs),
      schemaDigest: schemaDigest(OUTPUT_SCHEMA),
    });
    const replayRequest: HelperReplayRequest = {
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "helper_request",
      channelId: "0".repeat(32),
      mode: "replay",
      invocationId: "invocation-cwd",
      runId: "run-cwd",
      compiled: "exports.default = {};",
      sdkRuntime: "(function(){return {}})()",
      input: {},
      history: projected.map((entry) => ({ ...entry, key: `run-cwd:${entry.branchPath}:0` })),
      wallMs: 1_000,
      maxFanout: 12,
      maxConcurrentWorkersPerRun: 3,
      agentOptionsCwd: false,
    };
    expect(() => validateReplayRequest(replayRequest)).not.toThrow();

    // Replay compatibility: old history without cwd still matches an omitted-cwd call, while a
    // cwd-bearing call diverges before any new command is emitted.
    const oldArgs = { role: "planner", prompt: "Plan legacy" };
    const output = { descriptor: OUTPUT_SCHEMA };
    const legacyHistory = [
      {
        key: "run-cwd::0",
        branchPath: "",
        ordinal: 0,
        kind: "agent",
        status: "settled",
        argCanonical: canonicalJson(oldArgs),
        schemaCanonical: canonicalJson(OUTPUT_SCHEMA),
        argDigest: canonicalJsonDigest(oldArgs),
        schemaDigest: schemaDigest(OUTPUT_SCHEMA),
        branchCount: null,
        concurrency: null,
        result: { ok: true },
        failure: null,
      },
    ];
    const replayedLegacy = await runRuntime({
      history: legacyHistory,
      run: async (ctx) => {
        const result = await ctx.agent({ ...oldArgs, output });
        return result;
      },
    });
    expect(replayedLegacy).toMatchObject({ kind: "complete", result: { ok: true } });
    const diverged = await runRuntime({
      history: legacyHistory,
      run: async (ctx) => {
        await ctx.agent({ ...oldArgs, output, cwd: "/abs/project-b" });
        return { ok: true };
      },
    });
    expect(diverged).toMatchObject({
      kind: "fatal",
      code: "nondeterministic_workflow",
      reason: "argument",
    });
  });
});

// ------------------------------------------------------------------ host dispatch, queue, adoption, hold

describe("issue #52 per-call cwd host behavior", () => {
  it("resolves explicit cwd symlink/.. with native POSIX semantics before launch", async () => {
    const fixture = makeFixture();
    const subB = makeDir(join(fixture.worktreeB, "sub"));
    const toB = join(fixture.worktreeA, "to-b");
    symlinkSync(subB, toB, "dir");
    const ledger = createLedgerAdapter();
    const host = await openHost(fixture, {
      evaluator: singleEvaluator({
        kind: "agent",
        prompt: "Native",
        write: "shared-checkout",
        cwd: `${toB}/..`,
      }),
      adapter: ledger.adapter,
    });
    try {
      const admitted = await host.admit(admitRequest(fixture, "req-cwd-native-dotdot"));
      await waitFor(() => ledger.launches.length === 1, "native dotdot launch");
      const launch = ledger.launches[0] as WorkerAttemptIdentity & {
        readonly checkout?: CheckoutIdentitySnapshot;
      };
      expect(launch.projectRoot).toBe(fixture.worktreeB);
      expect(launch.checkout?.key).toBe(fixture.worktreeB);
      ledger.finish(launch.launchId);
      expect((await waitTerminal(host, admitted.runId)).status).toBe("completed");
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]?.projectRoot).toBe(fixture.worktreeB);
      expect(history?.entries[0]?.checkout?.key).toBe(fixture.worktreeB);
    } finally {
      await closeHost(host);
    }

    // A path that lexically collapses to the allowed root but POSIX-resolves outside is denied.
    const deniedFixture = makeFixture();
    const deniedLedger = createLedgerAdapter();
    const deniedHost = await openHost(deniedFixture, {
      evaluator: singleEvaluator({
        kind: "agent",
        prompt: "Escape",
        write: "shared-checkout",
        cwd: `${deniedFixture.escapeLink}/..`,
      }),
      adapter: deniedLedger.adapter,
    });
    try {
      const admitted = await deniedHost.admit(admitRequest(deniedFixture, "req-cwd-native-escape"));
      const state = await waitTerminal(deniedHost, admitted.runId);
      expect(state.status).toBe("failed");
      expect(state.failure?.code).toBe("policy_denied");
      expect(deniedLedger.launches).toEqual([]);
    } finally {
      await closeHost(deniedHost);
    }
  });

  it("refuses a queued call when its symlink cwd is retargeted before launch", async () => {
    const fixture = makeFixture();
    const retarget = join(fixture.base, "retarget");
    symlinkSync(fixture.worktreeA, retarget, "dir");
    const ledger = createLedgerAdapter();
    const evaluator = queuedSingleEvaluator([
      { kind: "agent", prompt: "Holder", write: "shared-checkout", cwd: fixture.worktreeA },
      { kind: "agent", prompt: "Queued", write: "shared-checkout", cwd: retarget },
    ]);
    const host = await openHost(fixture, { evaluator, adapter: ledger.adapter });
    try {
      const holder = await host.admit(admitRequest(fixture, "req-cwd-retarget-holder"));
      await waitFor(() => ledger.launches.length === 1, "holder launch");
      const queued = await host.admit(admitRequest(fixture, "req-cwd-retarget-queued"));
      await waitFor(async () => {
        const history = await host.getHistory(queued.runId);
        return (
          history?.entries.length === 1 &&
          history.entries[0]?.status === "pending" &&
          history.workerAttempts.length === 0
        );
      }, "queued call waiting");
      const before = await host.getHistory(queued.runId);
      expect(before?.entries[0]?.projectRoot).toBe(fixture.worktreeA);
      expect(before?.entries[0]?.checkout?.key).toBe(fixture.worktreeA);

      unlinkSync(retarget);
      symlinkSync(fixture.worktreeB, retarget, "dir");

      const state = await waitTerminal(host, queued.runId);
      expect(state.status).toBe("suspended");
      expect(state.suspensionReason).toContain("project_not_allowed");
      expect(ledger.launches).toHaveLength(1);
      const inspection = await host.inspectRun(queued.runId);
      expect(inspection.checkout?.requests ?? []).toEqual([]);

      ledger.finish(ledger.launches[0]!.launchId);
      expect((await waitTerminal(host, holder.runId)).status).toBe("completed");
      expect(ledger.launches).toHaveLength(1);
    } finally {
      await closeHost(host);
    }
  });

  it("preserves a queued call cwd and checkout across reopen", async () => {
    const fixture = makeFixture();
    const ledger = createLedgerAdapter();
    const evaluator = queuedSingleEvaluator([
      { kind: "agent", prompt: "Holder", write: "shared-checkout", cwd: fixture.worktreeA },
      { kind: "agent", prompt: "Queued", write: "shared-checkout", cwd: fixture.subA },
    ]);
    const first = await openHost(fixture, { evaluator, adapter: ledger.adapter });
    let holderId = "";
    let queuedId = "";
    try {
      const holder = await first.admit(admitRequest(fixture, "req-cwd-reopen-holder"));
      holderId = holder.runId;
      await waitFor(() => ledger.launches.length === 1, "holder launch");
      const queued = await first.admit(admitRequest(fixture, "req-cwd-reopen-queued"));
      queuedId = queued.runId;
      await waitFor(async () => {
        const history = await first.getHistory(queuedId);
        return (
          history?.entries.length === 1 &&
          history.entries[0]?.status === "pending" &&
          history.workerAttempts.length === 0
        );
      }, "queued call waiting before reopen");
      const before = await first.getHistory(queuedId);
      expect(before?.entries[0]?.projectRoot).toBe(fixture.subA);
      expect(before?.entries[0]?.checkout?.key).toBe(fixture.worktreeA);
      expect(ledger.launches).toHaveLength(1);
    } finally {
      await closeHost(first);
    }

    const reopened = await openHost(fixture, { evaluator, adapter: ledger.adapter });
    try {
      await waitFor(async () => {
        return (await reopened.getRunState(holderId))?.status === "running";
      }, "holder recovered after reopen");
      expect(ledger.launches).toHaveLength(1);
      const queuedHistory = await reopened.getHistory(queuedId);
      expect(queuedHistory?.entries[0]?.projectRoot).toBe(fixture.subA);
      expect(queuedHistory?.entries[0]?.checkout?.key).toBe(fixture.worktreeA);

      ledger.finish(ledger.launches[0]!.launchId);
      await waitFor(() => ledger.launches.length === 2, "queued call launch after reopen");
      const launch = ledger.launches[1] as WorkerAttemptIdentity & {
        readonly checkout?: CheckoutIdentitySnapshot;
      };
      expect(launch.runId).toBe(queuedId);
      expect(launch.projectRoot).toBe(fixture.subA);
      expect(launch.checkout?.key).toBe(fixture.worktreeA);
      ledger.finish(launch.launchId);
      expect((await waitTerminal(reopened, holderId)).status).toBe("completed");
      expect((await waitTerminal(reopened, queuedId)).status).toBe("completed");
    } finally {
      await closeHost(reopened);
    }
  });

  it("refuses a cwd outside allowed roots or a symlink that escapes them with policy_denied before launch", async () => {
    for (const label of ["outside", "symlink-escape"] as const) {
      const fixture = makeFixture();
      const ledger = createLedgerAdapter();
      const host = await openHost(fixture, {
        evaluator: singleEvaluator({
          kind: "agent",
          prompt: "Write",
          write: "shared-checkout",
          cwd: label === "outside" ? fixture.outside : fixture.escapeLink,
        }),
        adapter: ledger.adapter,
      });
      try {
        const admitted = await host.admit(admitRequest(fixture, `req-cwd-denied-${label}`));
        const state = await waitTerminal(host, admitted.runId);
        expect(state.status, label).toBe("failed");
        expect(state.failure?.code, label).toBe("policy_denied");
        expect(ledger.launches, label).toEqual([]);
        expect((await host.getHistory(admitted.runId))?.entries, label).toEqual([]);
      } finally {
        await closeHost(host);
      }
    }
  });

  it("checks frozen and current allowed roots before launch", async () => {
    // Frozen expansion never authorizes a cwd that was outside the admitted snapshot.
    {
      const fixture = makeFixture();
      writePolicy(fixture, { allowedRoots: [fixture.worktreeA] });
      const ledger = createLedgerAdapter();
      const host = await openHost(fixture, {
        evaluator: async (request) => {
          writePolicy(fixture, { allowedRoots: [fixture.worktreeA, fixture.worktreeB] });
          return await singleEvaluator({
            kind: "agent",
            prompt: "Write",
            write: "shared-checkout",
            cwd: fixture.worktreeB,
          })(request);
        },
        adapter: ledger.adapter,
      });
      try {
        const admitted = await host.admit(admitRequest(fixture, "req-cwd-expansion"));
        const state = await waitTerminal(host, admitted.runId);
        expect(state.status).toBe("failed");
        expect(state.failure?.code).toBe("policy_denied");
        expect(ledger.launches).toEqual([]);
      } finally {
        await closeHost(host);
      }
    }

    // Current revocation suspends policy_denied inside the launch fence before any launch.
    {
      const fixture = makeFixture();
      let releasePrepare: (() => void) | undefined;
      let prepareEntered = false;
      const gate = new Promise<void>((resolve) => {
        releasePrepare = resolve;
      });
      const ledger = createLedgerAdapter({
        prepare: async () => {
          prepareEntered = true;
          await gate;
          return { status: "ready" };
        },
      });
      const host = await openHost(fixture, {
        evaluator: singleEvaluator({
          kind: "agent",
          prompt: "Write",
          write: "shared-checkout",
          cwd: fixture.worktreeB,
        }),
        adapter: ledger.adapter,
      });
      try {
        const admitted = await host.admit(admitRequest(fixture, "req-cwd-revoked"));
        await waitFor(() => prepareEntered, "prepare barrier");
        writePolicy(fixture, { allowedRoots: [fixture.worktreeA] });
        releasePrepare?.();
        const state = await waitTerminal(host, admitted.runId);
        expect(state.status).toBe("suspended");
        expect(state.suspensionReason).toContain("policy_denied");
        expect(ledger.launches).toEqual([]);
        const history = await host.getHistory(admitted.runId);
        expect(history?.workerAttempts[0]?.crossed).toBe(false);
        expect(history?.workerAttempts[0]?.projectRoot).toBe(fixture.worktreeB);
      } finally {
        await closeHost(host);
      }
    }
  });

  it("overlaps writers on distinct call worktrees and serializes aliases/subdirectories of one worktree", async () => {
    // Distinct worktrees run concurrently in one workflow.
    {
      const fixture = makeFixture();
      const ledger = createLedgerAdapter();
      const host = await openHost(fixture, {
        evaluator: parallelEvaluator([
          { kind: "agent", prompt: "Write A", write: "shared-checkout", cwd: fixture.worktreeA },
          { kind: "agent", prompt: "Write B", write: "shared-checkout", cwd: fixture.worktreeB },
        ]),
        adapter: ledger.adapter,
      });
      try {
        const admitted = await host.admit(admitRequest(fixture, "req-cwd-two-worktrees"));
        await waitFor(() => ledger.launches.length === 2, "two distinct worktree launches");
        expect(ledger.activeCount()).toBe(2);
        expect(ledger.maxActive()).toBe(2);
        expect(new Set(ledger.launches.map((launch) => launch.projectRoot))).toEqual(
          new Set([fixture.worktreeA, fixture.worktreeB]),
        );
        expect(
          new Set(
            ledger.launches.map(
              (launch) =>
                (launch as WorkerAttemptIdentity & { readonly checkout?: CheckoutIdentitySnapshot })
                  .checkout?.key,
            ),
          ),
        ).toEqual(new Set([fixture.worktreeA, fixture.worktreeB]));
        for (const launch of ledger.launches) ledger.finish(launch.launchId);
        expect((await waitTerminal(host, admitted.runId)).status).toBe("completed");
      } finally {
        await closeHost(host);
      }
    }

    // Root, subdirectory and symlink aliases share one worktree and serialize.
    {
      const fixture = makeFixture();
      const ledger = createLedgerAdapter();
      const host = await openHost(fixture, {
        evaluator: parallelEvaluator([
          { kind: "agent", prompt: "Write root", write: "shared-checkout", cwd: fixture.worktreeA },
          { kind: "agent", prompt: "Write sub", write: "shared-checkout", cwd: fixture.subA },
          { kind: "agent", prompt: "Write alias", write: "shared-checkout", cwd: fixture.aliasA },
        ]),
        adapter: ledger.adapter,
      });
      try {
        const admitted = await host.admit(admitRequest(fixture, "req-cwd-aliases"));
        await waitFor(() => ledger.launches.length === 1, "first alias writer launch");
        for (let index = 0; index < 3; index += 1) {
          await waitFor(() => ledger.launches.length === index + 1, `writer launch ${String(index + 1)}`);
          expect(ledger.activeCount()).toBe(1);
          expect(ledger.maxActive()).toBe(1);
          const launch = ledger.launches[index] as WorkerAttemptIdentity;
          expect(
            (launch as WorkerAttemptIdentity & { readonly checkout?: CheckoutIdentitySnapshot })
              .checkout?.key,
          ).toBe(fixture.worktreeA);
          ledger.finish(launch.launchId);
        }
        expect((await waitTerminal(host, admitted.runId)).status).toBe("completed");
        expect(ledger.launches.map((launch) => launch.projectRoot)).toEqual([
          fixture.worktreeA,
          fixture.subA,
          realpathSync(fixture.aliasA),
        ]);
      } finally {
        await closeHost(host);
      }
    }
  });

  it("uses the call cwd for ctx.exec launch and checkout queue scope", async () => {
    const fixture = makeFixture({
      commands: {
        echo: { argv: ["/bin/echo", "ok"], timeoutMs: 1_000, write: "shared-checkout" },
      },
    });
    const commandAdapter = createCommandAdapter();
    const ledger = createLedgerAdapter();
    const host = await openHost(fixture, {
      evaluator: singleEvaluator({ kind: "exec", command: "echo", cwd: fixture.worktreeB }),
      adapter: ledger.adapter,
      commandAdapter: commandAdapter.adapter,
    });
    try {
      const admitted = await host.admit(admitRequest(fixture, "req-cwd-exec"));
      const state = await waitTerminal(host, admitted.runId);
      expect(state.status).toBe("completed");
      expect(commandAdapter.launches).toHaveLength(1);
      expect(commandAdapter.launches[0]?.projectRoot).toBe(fixture.worktreeB);
      expect(
        (commandAdapter.launches[0] as WorkerAttemptIdentity & {
          readonly checkout?: CheckoutIdentitySnapshot;
        }).checkout?.key,
      ).toBe(fixture.worktreeB);
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries[0]?.args).toMatchObject({
        command: "echo",
        args: [],
        cwd: fixture.worktreeB,
      });
      expect(history?.entries[0]?.projectRoot).toBe(fixture.worktreeB);
      expect(history?.entries[0]?.checkout?.key).toBe(fixture.worktreeB);
      expect(history?.workerAttempts[0]?.projectRoot).toBe(fixture.worktreeB);
    } finally {
      await closeHost(host);
    }

    // An exec cwd outside the allowed roots is refused policy_denied before launch.
    const deniedFixture = makeFixture({
      commands: {
        echo: { argv: ["/bin/echo", "ok"], timeoutMs: 1_000, write: "shared-checkout" },
      },
    });
    const deniedCommand = createCommandAdapter();
    const deniedLedger = createLedgerAdapter();
    const deniedHost = await openHost(deniedFixture, {
      evaluator: singleEvaluator({
        kind: "exec",
        command: "echo",
        cwd: deniedFixture.outside,
      }),
      adapter: deniedLedger.adapter,
      commandAdapter: deniedCommand.adapter,
    });
    try {
      const admitted = await deniedHost.admit(admitRequest(deniedFixture, "req-cwd-exec-denied"));
      const state = await waitTerminal(deniedHost, admitted.runId);
      expect(state.status).toBe("failed");
      expect(state.failure?.code).toBe("policy_denied");
      expect(deniedCommand.launches).toEqual([]);
    } finally {
      await closeHost(deniedHost);
    }
  });

  it("adopts a lost hc reply and cleans up after restart using the call cwd", async () => {
    const successText = encodeFramedStructuredResult(JSON.stringify({ ok: true }));
    const templates = [{ name: "claude", description: "", command: "claude", error: null }];

    // In-run lost reply: the unique terminal is adopted only when the call cwd matches.
    {
      const fixture = makeFixture();
      const fake = createFakeHcPort({
        templates: ["claude"],
        launchBehaviour: "create-then-lost-reply",
        successText,
      });
      const adapter = createHcWorkerAdapter({ port: fake, templates });
      const host = await openHost(fixture, {
        evaluator: singleEvaluator({
          kind: "agent",
          prompt: "Write",
          write: "shared-checkout",
          cwd: fixture.worktreeB,
        }),
        adapter,
      });
      try {
        const admitted = await host.admit(admitRequest(fixture, "req-cwd-adopt-lost"));
        const state = await waitTerminal(host, admitted.runId);
        expect(state.status).toBe("completed");
        expect(fake.launches).toHaveLength(1);
        expect(fake.launches[0]?.cwd).toBe(fixture.worktreeB);
        expect(fake.removes).toHaveLength(1);
        const history = await host.getHistory(admitted.runId);
        expect(history?.workerAttempts[0]).toMatchObject({
          projectRoot: fixture.worktreeB,
          phase: "settled",
          cleanup: "done",
          crossed: true,
        });
        expect(history?.workerAttempts[0]?.checkout?.key).toBe(fixture.worktreeB);
      } finally {
        await closeHost(host);
      }
    }

    // Restart cleanup adopts by the frozen call cwd from history, not the run root.
    {
      const fixture = makeFixture();
      const statePath = join(fixture.base, "fake-hc-state");
      const ledgerPath = join(fixture.base, "fake-hc-ledger.jsonl");
      const fake = createFakeHcPort({
        templates: ["claude"],
        statePath,
        ledgerPath,
        launchBehaviour: "create-then-lost-reply",
        labelScanFailure: "transport",
        successText,
      });
      const host = await openHost(fixture, {
        evaluator: singleEvaluator({
          kind: "agent",
          prompt: "Write",
          write: "shared-checkout",
          cwd: fixture.worktreeB,
        }),
        adapter: createHcWorkerAdapter({ port: fake, templates }),
      });
      let runId = "";
      try {
        const admitted = await host.admit(admitRequest(fixture, "req-cwd-adopt-restart"));
        runId = admitted.runId;
        const suspended = await waitTerminal(host, runId);
        expect(suspended.status).toBe("suspended");
        expect(suspended.suspensionReason).toContain("launch_uncertain");
        expect(fake.launches).toHaveLength(1);
        expect(fake.launches[0]?.cwd).toBe(fixture.worktreeB);
      } finally {
        await closeHost(host);
      }

      const restartedFake = createFakeHcPort({
        templates: ["claude"],
        statePath,
        ledgerPath,
        successText,
      });
      const reopened = await openHost(fixture, {
        evaluator: singleEvaluator({
          kind: "agent",
          prompt: "Write",
          write: "shared-checkout",
          cwd: fixture.worktreeB,
        }),
        adapter: createHcWorkerAdapter({ port: restartedFake, templates }),
      });
      try {
        await reopened.cancel(runId);
        await waitFor(async () => {
          const history = await reopened.getHistory(runId);
          return history?.workerAttempts[0]?.cleanup === "done";
        }, "restart adoption cleanup");
        const history = await reopened.getHistory(runId);
        expect(history?.unresolvedWorkers).toEqual([]);
        expect(history?.workerAttempts[0]).toMatchObject({
          projectRoot: fixture.worktreeB,
          cleanup: "done",
          stopVerified: true,
        });
        expect(restartedFake.removes).toHaveLength(1);
        expect(restartedFake.launches).toHaveLength(1);
      } finally {
        await closeHost(reopened);
      }
    }
  });

  it("uses the call cwd for an inspection hold, blocks only its worktree and acknowledges it", async () => {
    const fixture = makeFixture();
    const ledger = createLedgerAdapter({
      resultOutcome: (request) => {
        const prompt = (request.args as { readonly prompt?: unknown }).prompt;
        return prompt === "Write"
          ? {
              status: "failed",
              failure: { code: "invalid_output", message: "invalid framed result" },
              confirmed: true,
              retryable: true,
            }
          : { status: "settled", value: { ok: true } };
      },
    });
    const evaluator = queuedSingleEvaluator([
      {
        kind: "agent",
        prompt: "Write",
        write: "shared-checkout",
        cwd: fixture.worktreeB,
        catchFailure: true,
      },
      {
        kind: "agent",
        prompt: "Successor B",
        write: "shared-checkout",
        cwd: fixture.worktreeB,
      },
      {
        kind: "agent",
        prompt: "Other A",
        write: "shared-checkout",
        cwd: fixture.worktreeA,
      },
    ]);
    const host = await openHost(fixture, { evaluator, adapter: ledger.adapter });
    try {
      const admitted = await host.admit(admitRequest(fixture, "req-cwd-hold"));
      await waitFor(() => ledger.launches.length === 1, "hold writer launch");
      ledger.finish(ledger.launches[0]!.launchId);
      const completed = await waitTerminal(host, admitted.runId);
      expect(completed.status).toBe("completed");
      await waitFor(async () => {
        const history = await host.getHistory(admitted.runId);
        return history?.workerAttempts[0]?.cleanup === "done";
      }, "hold cleanup");
      const heldHistory = await host.getHistory(admitted.runId);
      const attempt = heldHistory?.workerAttempts[0] as V2WorkerAttemptState;
      expect(attempt).toMatchObject({
        projectRoot: fixture.worktreeB,
        inspectionHold: true,
        checkoutHeld: true,
        cleanup: "done",
      });
      expect(attempt.checkout?.key).toBe(fixture.worktreeB);
      const inspection = await host.inspectRun(admitted.runId);
      const held = inspection.checkout?.requests.find((request) => request.state === "held");
      expect(held).toMatchObject({
        state: "held",
        reason: "inspection_hold",
        attemptId: attempt.launchId,
        generation: attempt.generation,
      });
      const heldRef = held?.checkout as string;
      expect(heldRef).toBe(
        checkoutPublicRef(host.home.identity, fixture.worktreeB, attempt.checkout?.rootId),
      );

      // A writer on the same worktree waits behind the hold; a writer on another worktree runs.
      const successor = await host.admit({
        requestId: "req-cwd-hold-successor-b",
        source: SOURCE,
        cwd: fixture.worktreeA,
        input: {},
      });
      await waitFor(async () => {
        const history = await host.getHistory(successor.runId);
        return history?.entries.length === 1 && history.workerAttempts.length === 0;
      }, "same-worktree successor queued");
      expect(ledger.launches).toHaveLength(1);
      const other = await host.admit({
        requestId: "req-cwd-hold-other-a",
        source: SOURCE,
        cwd: fixture.worktreeA,
        input: {},
      });
      await waitFor(() => ledger.launches.length === 2, "other worktree writer launch");
      expect(ledger.launches[1]?.runId).toBe(other.runId);
      expect(ledger.launches[1]?.projectRoot).toBe(fixture.worktreeA);
      ledger.finish(ledger.launches[1]!.launchId);
      expect((await waitTerminal(host, other.runId)).status).toBe("completed");
      expect(ledger.launches).toHaveLength(2);

      const acknowledged = await host.acknowledgeCheckout(
        admitted.runId,
        attempt.launchId,
        attempt.generation as number,
        heldRef,
      );
      expect(acknowledged).toMatchObject({
        runId: admitted.runId,
        attempt: attempt.launchId,
        checkout: heldRef,
        mode: "shared-checkout",
      });
      expect((await host.getHistory(admitted.runId))?.workerAttempts[0]).toMatchObject({
        inspectionHold: false,
        checkoutHeld: false,
      });
      await waitFor(() => ledger.launches.length === 3, "successor launch after acknowledge");
      expect(ledger.launches[2]?.runId).toBe(successor.runId);
      expect(ledger.launches[2]?.projectRoot).toBe(fixture.worktreeB);
      ledger.finish(ledger.launches[2]!.launchId);
      expect((await waitTerminal(host, successor.runId)).status).toBe("completed");
    } finally {
      await closeHost(host);
    }
  });
});
