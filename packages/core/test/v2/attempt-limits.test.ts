/**
 * Issue #53 attempt-limit tests (process-free).
 *
 * Covers the 8-hour `attemptMs` ceiling with a 30-minute example, per-call `timeoutMs`
 * parsing/replay gating via frozen artifact features, host-side refusal above policy,
 * run-deadline precedence, and start-time/limit preservation across daemon reopen using a
 * deterministic fake clock and in-process worker ledger. No process, socket or real worker is
 * used.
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
  normalizeAgentCommandArgs,
  normalizeExecCommandArgs,
  schemaDigest,
  validateArtifactEnvelope,
  validateCommandEnvelope,
  V2_CONTRACT_VERSION,
  V2_LIMITS,
  V2_PROTOCOL_MAJOR,
  type ArtifactEnvelope,
  type SchemaDescriptor,
} from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { canonicalJson, canonicalJsonDigest, JSON_MAX_DEPTH } from "../../src/v2/json.js";
import { validatePolicyLimits, V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import { loadV2Policy } from "../../src/v2/policy.js";
import { V2Host, type V2Clock, type V2HostOptions } from "../../src/v2/durable/host.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../src/v2/durable/root.js";
import type { WorkerAttemptAdapter, WorkerAttemptIdentity, WorkerHandle } from "../../src/v2/adapters/port.js";
import {
  COMMAND_ROUTING_IDENTITY,
  COMMAND_WORKER_CAPABILITIES,
} from "../../src/v2/adapters/command.js";
import type { JsonValue } from "../../src/v2/json.js";
import type { ArtifactProvider } from "../../src/v2/durable/admission.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import {
  PINNED_COMPILER_VERSION,
  PINNED_SDK_VERSION,
} from "../../src/v2/evaluator/compiler.js";
import {
  ReplayAgentCommandDraftSchema,
  ReplayExecCommandDraftSchema,
  validateReplayRequest,
  type HelperReplayRequest,
  type ReplayConsumedEntry,
  type ReplayOutcome,
} from "../../src/v2/evaluator/bridge.js";
import { validateHistoryDocument } from "../../src/v2/durable/history.js";

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-attempt-limits-")));
  tempDirs.push(base);
  chmodSync(base, 0o700);
  return base;
}

function makeDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
}

function makeFixture(limits: Partial<typeof V2_PROPOSED_LIMITS> = {}, commands?: Record<string, unknown>): Fixture {
  const base = makeTempBase();
  const home = makeDir(join(base, "home"));
  const project = makeDir(join(base, "project"));
  const fixture = { base, home, project };
  writePolicy(fixture, limits, commands);
  return fixture;
}

function writePolicy(
  fixture: Fixture,
  limits: Partial<typeof V2_PROPOSED_LIMITS> = {},
  commands?: Record<string, unknown>,
): void {
  const policy = {
    version: 1,
    allowedProjectRoots: [fixture.project],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS, ...limits },
    ...(commands === undefined ? {} : { commands }),
  };
  const path = join(fixture.home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function artifactProvider(): ArtifactProvider {
  return async () =>
    createArtifactEnvelope({
      source: SOURCE,
      compiled: '"use strict";exports.default={};',
      inputSchema: INPUT_SCHEMA,
      versions: VERSIONS,
    });
}

class FakeClock implements V2Clock {
  #now: number;
  #sequence = 0;
  #timers = new Map<
    number,
    { readonly at: number; readonly order: number; readonly callback: () => void }
  >();

  constructor(start: number) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  setTimer(callback: () => void, delayMs: number): () => void {
    const id = ++this.#sequence;
    this.#timers.set(id, {
      at: this.#now + Math.max(0, delayMs),
      order: id,
      callback,
    });
    return () => {
      this.#timers.delete(id);
    };
  }

  clearTimers(): void {
    this.#timers.clear();
  }

  setNow(target: number): void {
    this.#now = Math.max(this.#now, target);
  }

  async advanceTo(target: number): Promise<void> {
    this.#now = Math.max(this.#now, target);
    for (;;) {
      const due = [...this.#timers.entries()]
        .filter(([, timer]) => timer.at <= this.#now)
        .sort((left, right) => left[1].at - right[1].at || left[1].order - right[1].order);
      if (due.length === 0) break;
      for (const [id, timer] of due) {
        this.#timers.delete(id);
        timer.callback();
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface LedgerRecord {
  readonly handle: WorkerHandle;
  completeAt?: number;
  readonly value: JsonValue;
}

function createLedgerAdapter(clock: V2Clock) {
  const records = new Map<string, LedgerRecord>();
  const launchRequests: WorkerAttemptIdentity[] = [];
  let launches = 0;
  let statusCalls = 0;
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
      accessModes: ["read-only", "shared-checkout"],
      enforcesReadOnly: false,
      enforcesWorktreeIsolation: false,
    },
    async adopt(request) {
      const record = records.get(request.launchId);
      return record === undefined
        ? { status: "absent" as const }
        : { status: "found" as const, handle: record.handle };
    },
    async launch(request) {
      launches += 1;
      const handle: WorkerHandle = {
        address: `fake:${String(launches)}`,
        name: request.name,
        target: request.target,
        projectRoot: request.projectRoot,
      };
      records.set(request.launchId, { handle, value: { ok: true } });
      launchRequests.push(request);
      return { status: "launched" as const, handle };
    },
    async status(request, handle) {
      statusCalls += 1;
      const record = records.get(request.launchId);
      if (record === undefined || record.handle.address !== handle.address) {
        return { status: "uncertain" as const, reason: "ledger record is missing" };
      }
      if (record.completeAt === undefined || clock.now() < record.completeAt) {
        return { status: "running" as const };
      }
      return {
        status: "terminal" as const,
        exitCode: 0,
        signal: null,
        reason: "exited",
        protocolState: "exited",
        ok: true,
        completedAt: record.completeAt,
      };
    },
    async result(request, handle) {
      const record = records.get(request.launchId);
      if (record === undefined || record.handle.address !== handle.address) {
        return {
          status: "failed" as const,
          failure: { code: "operation_failed" as const, message: "ledger record is missing" },
          confirmed: true,
          retryable: false,
        };
      }
      return { status: "settled" as const, value: record.value };
    },
    async cleanup(request, handle) {
      const record = records.get(request.launchId);
      if (record === undefined || record.handle.address !== handle.address) {
        return { status: "unresolved" as const, reason: "ledger record is missing" };
      }
      records.delete(request.launchId);
      return { status: "cleaned" as const };
    },
  };
  return {
    adapter,
    records,
    launchRequests,
    get launches() {
      return launches;
    },
    get statusCalls() {
      return statusCalls;
    },
  };
}

function createCommandLedgerAdapter() {
  const launches: WorkerAttemptIdentity[] = [];
  let sequence = 0;
  const adapter: WorkerAttemptAdapter = {
    executor: "command",
    routingIdentity: COMMAND_ROUTING_IDENTITY,
    capabilities: COMMAND_WORKER_CAPABILITIES,
    async adopt() {
      return { status: "uncertain" as const, reason: "local command cannot be adopted" };
    },
    async launch(request) {
      launches.push(request);
      sequence += 1;
      return {
        status: "launched" as const,
        handle: {
          address: `cmd-term-${String(sequence)}`,
          name: request.name,
          target: request.target,
          projectRoot: request.projectRoot,
        },
      };
    },
    async status() {
      return {
        status: "terminal" as const,
        exitCode: 0,
        signal: null,
        reason: "exited",
        protocolState: "exited",
        ok: true,
      };
    },
    async result() {
      return {
        status: "settled" as const,
        value: { exitCode: 0, outputTail: "ok\n", outputTruncated: false },
      };
    },
    async cleanup() {
      return { status: "cleaned" as const };
    },
  };
  return { adapter, launches };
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

interface CallSpec {
  readonly kind: "agent" | "exec";
  readonly timeoutMs?: number;
}

function singleCallEvaluator(spec: CallSpec): V2WorkflowEvaluator {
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
                prompt: "Long task",
                ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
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
              command: "echo",
              args: [],
              ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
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
      return evaluateResult(request, {
        kind: "operation_failure",
        consumed: [trace],
        failure: entry.failure ?? { code: "operation_failed", message: "failed" },
      });
    }
    return evaluateResult(request, { kind: "complete", consumed: [trace], result: entry.result });
  };
}

function commandForCall(
  spec: CallSpec,
  ordinal: number,
): Extract<ReplayOutcome, { readonly kind: "blocked" }>["commands"][number] {
  if (spec.kind === "agent") {
    return {
      kind: "agent",
      branchPath: "",
      ordinal,
      args: {
        role: "worker",
        prompt: "Long task",
        ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
      } as never,
      schema: OUTPUT_SCHEMA as never,
    };
  }
  return {
    kind: "exec",
    branchPath: "",
    ordinal,
    args: {
      command: "echo",
      args: [],
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
    } as never,
    schema: null,
  };
}

function sequentialCallEvaluator(specs: readonly CallSpec[]): V2WorkflowEvaluator {
  return async (request) => {
    const consumed = request.history.map(traceOf);
    for (let ordinal = 0; ordinal < specs.length; ordinal += 1) {
      const entry = request.history.find(
        (candidate) => candidate.branchPath === "" && candidate.ordinal === ordinal,
      );
      if (entry === undefined) {
        return evaluateResult(request, {
          kind: "blocked",
          consumed,
          pendingKeys: [],
          commands: [commandForCall(specs[ordinal] as CallSpec, ordinal)],
        });
      }
      if (entry.status === "pending") {
        return evaluateResult(request, {
          kind: "blocked",
          consumed,
          pendingKeys: [entry.key],
          commands: [],
        });
      }
      if (entry.status === "failed") {
        return evaluateResult(request, {
          kind: "operation_failure",
          consumed,
          failure: entry.failure ?? { code: "operation_failed", message: "failed" },
        });
      }
    }
    const last = request.history.find(
      (candidate) => candidate.branchPath === "" && candidate.ordinal === specs.length - 1,
    );
    return evaluateResult(request, { kind: "complete", consumed, result: last?.result ?? null });
  };
}

async function openHost(
  fixture: Fixture,
  options: {
    readonly adapter: WorkerAttemptAdapter;
    readonly evaluator: V2WorkflowEvaluator;
    readonly clock: V2Clock;
    readonly commandAdapter?: WorkerAttemptAdapter;
  },
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    clock: options.clock,
    authenticate: () => undefined,
    artifactProvider: artifactProvider(),
    adapters: { hc: options.adapter },
    ...(options.commandAdapter === undefined ? {} : { commandAdapter: options.commandAdapter }),
    workflowEvaluator: options.evaluator,
    workerPollMs: 1_000,
  });
  openHosts.add(host);
  return host;
}

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

function admitRequest(fixture: Fixture, requestId: string) {
  return { requestId, source: SOURCE, cwd: fixture.project, input: {} };
}

async function flushUntil(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 12_000; attempt += 1) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitTerminal(host: V2Host, runId: string) {
  let state: Awaited<ReturnType<V2Host["getRunState"]>>;
  await flushUntil(async () => {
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
  readonly agentOptionsTimeoutMs?: boolean;
}): Promise<Record<string, unknown>> {
  const runtime = sdkRuntime();
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  delete globalRecord["__argosReplayOutcome"];
  const branchStorage = new AsyncLocalStorage<unknown>();
  const instance = runtime.createReplayRuntime({
    runId: "run-timeout",
    invocationId: "invocation-timeout",
    history: options.history,
    limits: { maxFanout: 12, maxConcurrentWorkersPerRun: 3 },
    ...(options.agentOptionsTimeoutMs === undefined
      ? {}
      : { agentOptionsTimeoutMs: options.agentOptionsTimeoutMs }),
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
    kind === "agent" ? normalizeAgentCommandArgs(args) : normalizeExecCommandArgs(args);
  return {
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "command",
    invocationId: "invocation-timeout",
    runId: "run-timeout",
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

describe("issue #53 attempt limits and per-call timeoutMs", () => {
  it("raises the attemptMs ceiling to 8 hours while a 4-hour policy and 30-minute example load", () => {
    expect(V2_LIMITS.attemptMs).toBe(8 * HOUR);
    expect(V2_PROPOSED_LIMITS.attemptMs).toBe(8 * HOUR);
    const atCeiling = validatePolicyLimits({ ...V2_PROPOSED_LIMITS, attemptMs: 8 * HOUR });
    expect(atCeiling.attemptMs).toBe(8 * HOUR);
    const fourHours = validatePolicyLimits({ ...V2_PROPOSED_LIMITS, attemptMs: 4 * HOUR });
    expect(fourHours.attemptMs).toBe(4 * HOUR);
    const example = validatePolicyLimits({ ...V2_PROPOSED_LIMITS, attemptMs: 30 * MINUTE });
    expect(example.attemptMs).toBe(30 * MINUTE);
    expectCode(
      () => validatePolicyLimits({ ...V2_PROPOSED_LIMITS, attemptMs: 8 * HOUR + 1 }),
      "limit_exceeds_ceiling",
    );
    const fixture = makeFixture({ attemptMs: 4 * HOUR });
    expect(loadV2Policy(fixture.home).limits.attemptMs).toBe(4 * HOUR);
    writePolicy(fixture, { attemptMs: 30 * MINUTE });
    expect(loadV2Policy(fixture.home).limits.attemptMs).toBe(30 * MINUTE);
  });

  it("adds timeoutMs only when provided so legacy args and digests stay byte-identical", async () => {
    const output = { descriptor: OUTPUT_SCHEMA };
    const legacyArgs = { role: "worker", prompt: "Long task" };
    const legacyDigest = canonicalJsonDigest(legacyArgs);
    expect(normalizeAgentCommandArgs(legacyArgs)).toEqual(legacyArgs);
    expect(canonicalJsonDigest(normalizeAgentCommandArgs(legacyArgs))).toBe(legacyDigest);

    const omitted = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.agent({ ...legacyArgs, output });
        return { ok: true };
      },
    });
    expect(omitted["commands"]).toEqual([
      { kind: "agent", branchPath: "", ordinal: 0, args: legacyArgs, schema: OUTPUT_SCHEMA },
    ]);

    const agentTimeout = 45 * MINUTE;
    const withAgentTimeout = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.agent({ ...legacyArgs, output, timeoutMs: agentTimeout });
        return { ok: true };
      },
    });
    expect(withAgentTimeout["commands"]).toEqual([
      {
        kind: "agent",
        branchPath: "",
        ordinal: 0,
        args: { ...legacyArgs, timeoutMs: agentTimeout },
        schema: OUTPUT_SCHEMA,
      },
    ]);

    const execWithTimeout = await runRuntime({
      history: [],
      run: async (ctx) => {
        await ctx.exec({ command: "echo", args: ["ok"], timeoutMs: agentTimeout });
        return { ok: true };
      },
    });
    expect(execWithTimeout["commands"]).toEqual([
      {
        kind: "exec",
        branchPath: "",
        ordinal: 0,
        args: { command: "echo", args: ["ok"], timeoutMs: agentTimeout },
        schema: null,
      },
    ]);

    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "100", undefined]) {
      const outcome = await runRuntime({
        history: [],
        run: async (ctx) => {
          await ctx.agent({ ...legacyArgs, output, timeoutMs });
          return { ok: true };
        },
      });
      expect(outcome).toMatchObject({ kind: "fatal", code: "policy_violation" });
      const execOutcome = await runRuntime({
        history: [],
        run: async (ctx) => {
          await ctx.exec({ command: "echo", timeoutMs });
          return { ok: true };
        },
      });
      expect(execOutcome).toMatchObject({ kind: "fatal", code: "policy_violation" });
    }

    expect(normalizeAgentCommandArgs({ ...legacyArgs, timeoutMs: agentTimeout })).toEqual({
      ...legacyArgs,
      timeoutMs: agentTimeout,
    });
    expect(normalizeExecCommandArgs({ command: "echo", timeoutMs: agentTimeout })).toEqual({
      command: "echo",
      args: [],
      timeoutMs: agentTimeout,
    });
    for (const bad of [
      { ...legacyArgs, timeoutMs: "100" },
      { ...legacyArgs, timeoutMs: 0 },
      { ...legacyArgs, timeoutMs: 1.5 },
      { ...legacyArgs, timeoutMs: Number.MAX_SAFE_INTEGER + 1 },
      { ...legacyArgs, timeoutMs: undefined },
      { ...legacyArgs, timeoutMs: agentTimeout, extra: true },
    ]) {
      expectCode(() => normalizeAgentCommandArgs(bad), "invalid_command");
      expectCode(() => validateCommandEnvelope(commandFor("agent", bad, OUTPUT_SCHEMA)), "invalid_command");
    }
    for (const bad of [
      { command: "echo", timeoutMs: "100" },
      { command: "echo", timeoutMs: 0 },
      { command: "echo", timeoutMs: 1.5 },
      { command: "echo", timeoutMs: undefined },
      { command: "echo", timeoutMs: agentTimeout, extra: true },
    ]) {
      expectCode(() => normalizeExecCommandArgs(bad), "invalid_command");
      expectCode(() => validateCommandEnvelope(commandFor("exec", bad, null)), "invalid_command");
    }

    const agentArgs = { ...legacyArgs, timeoutMs: agentTimeout };
    const execArgs = { command: "echo", args: ["ok"], timeoutMs: agentTimeout };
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
    const replayRequest: HelperReplayRequest = {
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "helper_request",
      channelId: "0".repeat(32),
      mode: "replay",
      invocationId: "invocation-timeout",
      runId: "run-timeout",
      compiled: "exports.default = {};",
      sdkRuntime: "(function(){return {}})()",
      input: {},
      history: [],
      wallMs: 1_000,
      maxFanout: 12,
      maxConcurrentWorkersPerRun: 3,
      agentOptionsTimeoutMs: true,
    };
    expect(() => validateReplayRequest(replayRequest)).not.toThrow();

    // History validation accepts the new optional attemptMs field and preserves legacy attempts.
    const history = validateHistoryDocument(
      {
        version: 1,
        runId: "run-timeout",
        status: "running",
        cursor: 2,
        createdAt: NOW,
        updatedAt: NOW,
        deadlineAt: NOW + HOUR,
        artifactDigest: "a".repeat(64),
        versions: { sdk: "0.1.6", compiler: "7.0.2", runtime: "v26.0.0" },
        started: true,
        entries: [
          {
            key: "run-timeout::0",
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
            launchIds: ["run-timeout::0#1"],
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
        workerAttempts: [
          {
            launchId: "run-timeout::0#1",
            operationKey: "run-timeout::0",
            invocationId: "inv:0",
            branchPath: "",
            ordinal: 0,
            attempt: 1,
            executor: "hc",
            target: "hc/claude",
            role: "worker",
            projectRoot: "/tmp/project",
            projectMatchedRoot: "/tmp/project",
            workerWriteMode: "read-only",
            exclusiveCheckout: false,
            checkoutHeld: false,
            name: "argos-worker",
            labels: { "argos/v2/launch": "x" },
            phase: "intended",
            crossed: false,
            routingDigest: null,
            handle: null,
            failure: null,
            retryEligible: false,
            cleanup: "none",
            cleanupReason: null,
            attemptMs: 45 * MINUTE,
            startedAt: NOW,
            updatedAt: NOW,
          },
        ],
        unresolvedWorkers: [],
      },
      "run-timeout",
    );
    expect(history.workerAttempts[0]?.attemptMs).toBe(45 * MINUTE);
  });

  it("keeps timeoutMs ignored for legacy artifacts and honors it for the post-#53 feature marker", async () => {
    const output = { descriptor: OUTPUT_SCHEMA };
    const legacyArgs = { role: "worker", prompt: "Legacy first" };
    const legacyHistory = [
      {
        key: "run-timeout::0",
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
    const optionsVariable = { ...legacyArgs, output, timeoutMs: 45 * MINUTE };

    const settled = await runRuntime({
      history: legacyHistory,
      agentOptionsTimeoutMs: false,
      run: async (ctx) => {
        const value = await ctx.agent(optionsVariable);
        return { value };
      },
    });
    expect(settled).toMatchObject({ kind: "complete", result: { value: { ok: true } } });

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

    const futureLegacy = await runRuntime({
      history: legacyHistory,
      agentOptionsTimeoutMs: false,
      run: async (ctx) => {
        await ctx.agent({ role: "worker", prompt: "Legacy first", output });
        await ctx.agent({ ...legacyArgs, prompt: "Legacy second", output, timeoutMs: 45 * MINUTE });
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
          args: { role: "worker", prompt: "Legacy second" },
        },
      ],
    });
    const futureCurrent = await runRuntime({
      history: legacyHistory,
      agentOptionsTimeoutMs: true,
      run: async (ctx) => {
        await ctx.agent({ role: "worker", prompt: "Legacy first", output });
        await ctx.agent({ ...legacyArgs, prompt: "Legacy second", output, timeoutMs: 45 * MINUTE });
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
          args: { role: "worker", prompt: "Legacy second", timeoutMs: 45 * MINUTE },
        },
      ],
    });

    const ignoredMalformed = await runRuntime({
      history: [],
      agentOptionsTimeoutMs: false,
      run: async (ctx) => {
        await ctx.agent({ role: "worker", prompt: "Legacy", output, timeoutMs: undefined });
        return { done: true };
      },
    });
    expect(ignoredMalformed).toMatchObject({
      kind: "blocked",
      commands: [{ args: { role: "worker", prompt: "Legacy" } }],
    });
    const currentMalformed = await runRuntime({
      history: [],
      agentOptionsTimeoutMs: true,
      run: async (ctx) => {
        await ctx.agent({ role: "worker", prompt: "Legacy", output, timeoutMs: undefined });
        return { done: true };
      },
    });
    expect(currentMalformed).toMatchObject({ kind: "fatal", code: "policy_violation" });

    // Pre-#53 exec parsing keeps the #52 strict keys and rejects timeoutMs until marked current.
    const legacyExec = await runRuntime({
      history: [],
      agentOptionsTimeoutMs: false,
      run: async (ctx) => {
        await ctx.exec({ command: "echo", args: ["ok"], timeoutMs: 45 * MINUTE });
        return { done: true };
      },
    });
    expect(legacyExec).toMatchObject({
      kind: "fatal",
      code: "policy_violation",
      reason: "invalid_arguments",
    });
    const currentExec = await runRuntime({
      history: [],
      agentOptionsTimeoutMs: true,
      run: async (ctx) => {
        await ctx.exec({ command: "echo", args: ["ok"], timeoutMs: 45 * MINUTE });
        return { done: true };
      },
    });
    expect(currentExec).toMatchObject({
      kind: "blocked",
      commands: [
        {
          kind: "exec",
          args: { command: "echo", args: ["ok"], timeoutMs: 45 * MINUTE },
        },
      ],
    });

    const artifact = createArtifactEnvelope({
      source: SOURCE,
      compiled: '"use strict";exports.default={};',
      inputSchema: INPUT_SCHEMA,
      versions: VERSIONS,
      features: { agentOptionsCwd: 1, agentOptionsTimeoutMs: 1 },
    }) as ArtifactEnvelope;
    expect(validateArtifactEnvelope(artifact).features).toEqual({
      agentOptionsCwd: 1,
      agentOptionsTimeoutMs: 1,
    });
    const previous = createArtifactEnvelope({
      source: SOURCE,
      compiled: '"use strict";exports.default={};',
      inputSchema: INPUT_SCHEMA,
      versions: VERSIONS,
      features: { agentOptionsCwd: 1 },
    });
    expect(validateArtifactEnvelope(previous).features).toEqual({ agentOptionsCwd: 1 });
    const raw = JSON.parse(JSON.stringify(artifact)) as Record<string, unknown>;
    raw["features"] = { agentOptionsTimeoutMs: 2 };
    expectCode(() => validateArtifactEnvelope(raw), "invalid_artifact");
    expect(canonicalJson(legacyArgs, { maxDepth: JSON_MAX_DEPTH })).toBe(
      canonicalJson(normalizeAgentCommandArgs(legacyArgs), { maxDepth: JSON_MAX_DEPTH }),
    );
  });

  it("runs a 4-hour policy attempt past 30 minutes with a fake clock", async () => {
    const fixture = makeFixture({ attemptMs: 4 * HOUR, runDeadlineMs: 24 * HOUR });
    const clock = new FakeClock(NOW);
    const ledger = createLedgerAdapter(clock);
    const host = await openHost(fixture, {
      adapter: ledger.adapter,
      evaluator: singleCallEvaluator({ kind: "agent", timeoutMs: 2 * HOUR }),
      clock,
    });
    const admitted = await host.admit(admitRequest(fixture, "req-past-30m"));
    await flushUntil(() => ledger.launchRequests.length === 1, "launch");
    const record = [...ledger.records.values()][0] as LedgerRecord;
    const completeAt = NOW + 40 * MINUTE;
    record.completeAt = completeAt;
    await clock.advanceTo(NOW + 30 * MINUTE + 1);
    expect((await host.getRunState(admitted.runId))?.status).toBe("running");
    await clock.advanceTo(completeAt);
    const state = await waitTerminal(host, admitted.runId);
    expect(state.status).toBe("completed");
    expect(state.result).toEqual({ value: { ok: true } });
    const history = await host.getHistory(admitted.runId);
    expect(history?.workerAttempts[0]).toMatchObject({
      startedAt: NOW,
      attemptMs: 2 * HOUR,
      phase: "settled",
    });
    expect(ledger.launches).toBe(1);
    await closeHost(host);
    expect(clock.now()).toBe(completeAt);
  });

  it("refuses a call timeoutMs above the policy attemptMs before launch", async () => {
    const fixture = makeFixture(
      { attemptMs: 4 * HOUR, runDeadlineMs: 24 * HOUR },
      { echo: { argv: ["/bin/echo", "ok"], timeoutMs: 5_000, write: "read-only" } },
    );
    const clock = new FakeClock(NOW);
    const ledger = createLedgerAdapter(clock);
    const host = await openHost(fixture, {
      adapter: ledger.adapter,
      evaluator: singleCallEvaluator({ kind: "agent", timeoutMs: 5 * HOUR }),
      clock,
    });
    const admitted = await host.admit(admitRequest(fixture, "req-call-over-policy"));
    const failed = await waitTerminal(host, admitted.runId);
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("limit_broadening");
    expect(ledger.launches).toBe(0);
    expect((await host.getHistory(admitted.runId))?.entries).toHaveLength(0);
    await closeHost(host);

    const execFixture = makeFixture(
      { attemptMs: 4 * HOUR, runDeadlineMs: 24 * HOUR },
      { echo: { argv: ["/bin/echo", "ok"], timeoutMs: 5_000, write: "read-only" } },
    );
    const execClock = new FakeClock(NOW);
    const execLedger = createLedgerAdapter(execClock);
    const execHost = await openHost(execFixture, {
      adapter: execLedger.adapter,
      evaluator: singleCallEvaluator({ kind: "exec", timeoutMs: 5 * HOUR }),
      clock: execClock,
    });
    const execAdmitted = await execHost.admit(admitRequest(execFixture, "req-exec-over-policy"));
    const execFailed = await waitTerminal(execHost, execAdmitted.runId);
    expect(execFailed.status).toBe("failed");
    expect(execFailed.failure?.code).toBe("limit_broadening");
    expect(execLedger.launches).toBe(0);
    await closeHost(execHost);
  });

  it("still ends the attempt at the run deadline when that comes first", async () => {
    const fixture = makeFixture({ attemptMs: 4 * HOUR, runDeadlineMs: HOUR });
    const clock = new FakeClock(NOW);
    const ledger = createLedgerAdapter(clock);
    const host = await openHost(fixture, {
      adapter: ledger.adapter,
      evaluator: singleCallEvaluator({ kind: "agent", timeoutMs: 3 * HOUR }),
      clock,
    });
    const admitted = await host.admit(admitRequest(fixture, "req-run-deadline-first"));
    await flushUntil(() => ledger.launchRequests.length === 1, "launch");
    await clock.advanceTo(NOW + HOUR - 1);
    expect((await host.getRunState(admitted.runId))?.status).toBe("running");
    await clock.advanceTo(NOW + HOUR);
    const failed = await waitTerminal(host, admitted.runId);
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("run_deadline_exceeded");
    expect(ledger.launches).toBe(1);
    await closeHost(host);
  });

  it("keeps the original start time and attempt limit across daemon reopen", async () => {
    const fixture = makeFixture({ attemptMs: 4 * HOUR, runDeadlineMs: 24 * HOUR });
    const clock = new FakeClock(NOW);
    const ledger = createLedgerAdapter(clock);
    const evaluator = singleCallEvaluator({ kind: "agent", timeoutMs: 45 * MINUTE });
    const host = await openHost(fixture, { adapter: ledger.adapter, evaluator, clock });
    const admitted = await host.admit(admitRequest(fixture, "req-reopen-attempt-limit"));
    await flushUntil(() => ledger.launchRequests.length === 1, "launch");
    const before = await host.getHistory(admitted.runId);
    expect(before?.workerAttempts[0]).toMatchObject({
      startedAt: NOW,
      attemptMs: 45 * MINUTE,
    });
    await clock.advanceTo(NOW + 20 * MINUTE);
    expect((await host.getRunState(admitted.runId))?.status).toBe("running");
    const statusCallsBeforeClose = ledger.statusCalls;
    await closeHost(host);
    clock.clearTimers();
    writePolicy(fixture, { attemptMs: 10 * MINUTE, runDeadlineMs: 24 * HOUR });

    const reopened = await openHost(fixture, { adapter: ledger.adapter, evaluator, clock });
    await flushUntil(() => ledger.statusCalls > statusCallsBeforeClose, "recovered status poll");
    expect(ledger.launches).toBe(1);
    const after = await reopened.getHistory(admitted.runId);
    expect(after?.workerAttempts[0]).toMatchObject({
      startedAt: NOW,
      attemptMs: 45 * MINUTE,
    });
    // The tighter current policy (10 minutes) does not shorten the existing attempt.
    expect((await reopened.getRunState(admitted.runId))?.status).toBe("running");
    await clock.advanceTo(NOW + 45 * MINUTE - 1);
    expect((await reopened.getRunState(admitted.runId))?.status).toBe("running");
    await clock.advanceTo(NOW + 45 * MINUTE);
    const failed = await waitTerminal(reopened, admitted.runId);
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("attempt_timeout");
    expect(ledger.launches).toBe(1);
    const finalHistory = await reopened.getHistory(admitted.runId);
    expect(finalHistory?.entries[0]).toMatchObject({
      status: "failed",
      failure: { code: "attempt_timeout" },
    });
    await closeHost(reopened);
  });

  it("does not launch when the attempt deadline elapses during the launch-fence recheck", async () => {
    const fixture = makeFixture({ attemptMs: 30 * MINUTE, runDeadlineMs: 24 * HOUR });
    const clock = new FakeClock(NOW);
    const ledger = createLedgerAdapter(clock);
    let armed = false;
    let recheckAdvances = 0;
    const adapter: WorkerAttemptAdapter = {
      ...ledger.adapter,
      async prepare() {
        armed = true;
        return { status: "ready" as const };
      },
      isCompatible() {
        if (armed) {
          armed = false;
          recheckAdvances += 1;
          clock.setNow(NOW + 30 * MINUTE);
        }
        return true;
      },
    };
    const host = await openHost(fixture, {
      adapter,
      evaluator: singleCallEvaluator({ kind: "agent" }),
      clock,
    });
    const admitted = await host.admit(admitRequest(fixture, "req-recheck-deadline"));
    const failed = await waitTerminal(host, admitted.runId);
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("attempt_timeout");
    expect(recheckAdvances).toBe(1);
    expect(ledger.launches).toBe(0);
    expect(ledger.launchRequests).toEqual([]);
    const history = await host.getHistory(admitted.runId);
    expect(history?.workerAttempts[0]).toMatchObject({
      startedAt: NOW,
      attemptMs: 30 * MINUTE,
      crossed: false,
      phase: "failed",
      failure: { code: "attempt_timeout" },
      cleanup: "done",
    });
    expect(history?.unresolvedWorkers).toEqual([]);
    await closeHost(host);
  });

  it("keeps a reopened attempt's frozen limit while a subsequent attempt obeys tighter current policy", async () => {
    const fixture = makeFixture({ attemptMs: 4 * HOUR, runDeadlineMs: 24 * HOUR });
    const clock = new FakeClock(NOW);
    const ledger = createLedgerAdapter(clock);
    const evaluator = sequentialCallEvaluator([
      { kind: "agent", timeoutMs: 45 * MINUTE },
      { kind: "agent", timeoutMs: 45 * MINUTE },
    ]);
    const host = await openHost(fixture, { adapter: ledger.adapter, evaluator, clock });
    const admitted = await host.admit(admitRequest(fixture, "req-reopen-subsequent-tighter"));
    await flushUntil(() => ledger.launchRequests.length === 1, "first launch");
    const firstRecord = [...ledger.records.values()][0] as LedgerRecord;
    firstRecord.completeAt = NOW + 28 * MINUTE;
    await clock.advanceTo(NOW + 20 * MINUTE + 1);
    expect((await host.getRunState(admitted.runId))?.status).toBe("running");
    const statusCallsBeforeClose = ledger.statusCalls;
    await closeHost(host);
    clock.clearTimers();
    writePolicy(fixture, { attemptMs: 20 * MINUTE, runDeadlineMs: 24 * HOUR });

    const reopened = await openHost(fixture, { adapter: ledger.adapter, evaluator, clock });
    await flushUntil(() => ledger.statusCalls > statusCallsBeforeClose, "recovered status poll");
    expect(ledger.launches).toBe(1);
    expect((await reopened.getRunState(admitted.runId))?.status).toBe("running");
    await clock.advanceTo(NOW + 28 * MINUTE);
    await flushUntil(() => ledger.launchRequests.length === 2, "second launch");
    const secondLaunch = ledger.launchRequests[1] as WorkerAttemptIdentity;
    expect(secondLaunch.limits.attemptMs).toBe(20 * MINUTE);
    const secondHistory = await reopened.getHistory(admitted.runId);
    const firstAttempt = secondHistory?.workerAttempts.find(
      (attempt) => attempt.launchId === ledger.launchRequests[0]?.launchId,
    );
    const secondAttempt = secondHistory?.workerAttempts.find(
      (attempt) => attempt.launchId === secondLaunch.launchId,
    );
    expect(firstAttempt).toMatchObject({
      startedAt: NOW,
      attemptMs: 45 * MINUTE,
      phase: "settled",
    });
    expect(secondAttempt).toMatchObject({
      startedAt: NOW + 28 * MINUTE,
      attemptMs: 20 * MINUTE,
    });
    const secondStartedAt = secondAttempt?.startedAt as number;
    await clock.advanceTo(secondStartedAt + 20 * MINUTE - 1);
    expect((await reopened.getRunState(admitted.runId))?.status).toBe("running");
    await clock.advanceTo(secondStartedAt + 20 * MINUTE);
    const failed = await waitTerminal(reopened, admitted.runId);
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("attempt_timeout");
    expect(ledger.launches).toBe(2);
    const finalHistory = await reopened.getHistory(admitted.runId);
    expect(
      finalHistory?.workerAttempts.find((attempt) => attempt.launchId === secondLaunch.launchId),
    ).toMatchObject({
      attemptMs: 20 * MINUTE,
      phase: "failed",
      failure: { code: "attempt_timeout" },
    });
    await closeHost(reopened);
  });

  it("runs a valid narrowed exec through launch and settlement with the policy, grant and call minimum", async () => {
    const cases = [
      {
        label: "call",
        policyAttemptMs: 45 * MINUTE,
        grantTimeoutMs: 30 * MINUTE,
        callTimeoutMs: 15 * MINUTE,
        expectedAttemptMs: 15 * MINUTE,
      },
      {
        label: "grant",
        policyAttemptMs: 45 * MINUTE,
        grantTimeoutMs: 10 * MINUTE,
        callTimeoutMs: 20 * MINUTE,
        expectedAttemptMs: 10 * MINUTE,
      },
      {
        label: "policy",
        policyAttemptMs: 12 * MINUTE,
        grantTimeoutMs: 30 * MINUTE,
        callTimeoutMs: undefined,
        expectedAttemptMs: 12 * MINUTE,
      },
    ] as const;
    for (const testCase of cases) {
      const fixture = makeFixture(
        { attemptMs: testCase.policyAttemptMs, runDeadlineMs: 24 * HOUR },
        {
          echo: {
            argv: ["/bin/echo", "ok"],
            timeoutMs: testCase.grantTimeoutMs,
            write: "read-only",
          },
        },
      );
      const clock = new FakeClock(NOW);
      const ledger = createLedgerAdapter(clock);
      const command = createCommandLedgerAdapter();
      const host = await openHost(fixture, {
        adapter: ledger.adapter,
        commandAdapter: command.adapter,
        evaluator: singleCallEvaluator({
          kind: "exec",
          ...(testCase.callTimeoutMs === undefined ? {} : { timeoutMs: testCase.callTimeoutMs }),
        }),
        clock,
      });
      const admitted = await host.admit(
        admitRequest(fixture, `req-exec-min-${testCase.label}`),
      );
      const state = await waitTerminal(host, admitted.runId);
      expect(state.status, testCase.label).toBe("completed");
      expect(command.launches, testCase.label).toHaveLength(1);
      expect(command.launches[0]?.limits.attemptMs, testCase.label).toBe(
        testCase.expectedAttemptMs,
      );
      expect(command.launches[0]?.command?.timeoutMs, testCase.label).toBe(
        testCase.grantTimeoutMs,
      );
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries[0], testCase.label).toMatchObject({ status: "settled" });
      expect(history?.workerAttempts[0], testCase.label).toMatchObject({
        attemptMs: testCase.expectedAttemptMs,
        startedAt: NOW,
        phase: "settled",
      });
      await closeHost(host);
    }
  });
});
