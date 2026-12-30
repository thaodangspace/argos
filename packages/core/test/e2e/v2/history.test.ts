/**
 * Phase 9 end-to-end history tests with the real supervised replay helper and real SIGKILL.
 *
 * One owner process is killed at named durable barriers (before intent, after intent and after
 * settlement); a fresh host resumes the same home, replays committed values without relaunching
 * settled effects, and an independent file ledger counts effects across both lifetimes.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  validateArtifactEnvelope,
  type ArtifactVersions,
} from "../../../src/v2/contracts.js";
import type { WorkerPortResult } from "../../../src/v2/adapters/port.js";
import { createArtifactEnvelope } from "../../../src/v2/evaluator/artifact.js";
import { V2Host, type V2HostOptions } from "../../../src/v2/durable/host.js";
import { validateHistoryDocument } from "../../../src/v2/durable/history.js";
import { canonicalJsonDigest } from "../../../src/v2/json.js";
import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";
import { cleanupNativeMonitorCache } from "../../../src/v2/platform/native.js";
import { createTestWorkerPort } from "../../v2/fakes/worker.js";
import { preSandboxRemovalFixture } from "./fixtures/pre-sandbox-removal.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const hostModuleUrl = pathToFileURL(join(repoRoot, "packages/core/dist/v2/durable/host.js")).href;
const workerModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/test/v2/fakes/worker.ts"),
).href;

const NOW = 1_700_000_000_000;
const SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: z.object({ areas: z.array(z.string()).max(12) }) });",
  "    const review = await ctx.agent({ role: 'reviewer', prompt: `Review ${plan.areas.join(',')} for ${goal}`, output: z.object({ blocked: z.boolean(), summary: z.string() }) });",
  "    return { plan, review };",
  "  },",
  "});",
  "",
].join("\n");
const EDITED_SOURCE = SOURCE.replace(
  "return { plan, review };",
  "return { hijacked: true };",
);

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
  readonly sourceFile: string;
  readonly ledgerPath: string;
  readonly bootstrapPath: string;
}

const tempDirs: string[] = [];
const children = new Set<ChildProcess>();
const openHosts = new Set<V2Host>();

function makeFixture(policyRoles?: Record<string, { readonly executor: string; readonly target: string }>): Fixture {
  const base = mkdtempSync(join(tmpdir(), "argos-v2-phase9-e2e-"));
  tempDirs.push(base);
  chmodSync(base, 0o700);
  const home = join(base, "v2home");
  const project = join(base, "project");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  const policy = {
    version: 1,
    allowedProjectRoots: [project],
    roles: policyRoles ?? {
      planner: { executor: "hc", target: "hc/planner" },
      reviewer: { executor: "hc", target: "hc/reviewer" },
    },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  const sourceFile = join(project, "workflow.ts");
  writeFileSync(sourceFile, SOURCE, { mode: 0o600 });
  const ledgerPath = join(base, "ledger.jsonl");
  const bootstrapPath = join(base, "owner-bootstrap.mjs");
  writeFileSync(
    bootstrapPath,
    [
      `import { V2Host } from ${JSON.stringify(hostModuleUrl)};`,
      `import { createTestWorkerPort } from ${JSON.stringify(workerModuleUrl)};`,
      `import { readFileSync } from "node:fs";`,
      "function arg(name) {",
      "  const index = process.argv.indexOf(name);",
      "  return index === -1 ? undefined : process.argv[index + 1];",
      "}",
      "const home = arg('--home');",
      "const cwd = arg('--cwd');",
      "const requestId = arg('--request-id');",
      "const sourceFile = arg('--source');",
      "const ledgerPath = arg('--ledger');",
      "const barrier = arg('--barrier') ?? 'none';",
      "const pauseEffect = arg('--pause-effect') === '1';",
      "let pendingBarrier;",
      "const barrierWait = new Promise((resolve) => { pendingBarrier = resolve; });",
      "async function arrive(name) {",
      "  if (typeof process.send === 'function') process.send({ kind: 'v2.history.barrier', name });",
      "  await barrierWait;",
      "}",
      "const hooks = {};",
      "if (barrier === 'before-intent') hooks.beforeIntent = () => arrive('before-intent');",
      "if (barrier === 'after-intent') hooks.afterIntent = () => arrive('after-intent');",
      "if (barrier === 'after-settlement') hooks.afterSettlement = async () => {",
      "  if (!globalThis.__firstSettlementBarrier) {",
      "    globalThis.__firstSettlementBarrier = true;",
      "    await arrive('after-settlement');",
      "  }",
      "};",
      "const port = createTestWorkerPort({",
      "  executor: 'hc',",
      "  ledgerPath,",
      "  ...(pauseEffect ? { beforeEffect: () => new Promise(() => {}) } : {}),",
      "  respond: async (request) => {",
      "    if (request.role === 'planner') return { status: 'settled', value: { areas: ['auth', 'session'] } };",
      "    if (request.role === 'reviewer') {",
      "      if (!request.args.prompt.includes('Review auth,session for login flow')) {",
      "        return { status: 'failed', failure: { code: 'invalid_output', message: 'replayed prompt mismatch' } };",
      "      }",
      "      return { status: 'settled', value: { blocked: false, summary: 'clear' } };",
      "    }",
      "    return { status: 'failed', failure: { code: 'operation_failed', message: 'unknown role' } };",
      "  },",
      "});",
      "const host = await V2Host.open({",
      "  home,",
      "  clock: { now: () => 1700000000000 },",
      "  authenticate: () => undefined,",
      "  adapters: { hc: port },",
      "  workflowHooks: hooks,",
      "});",
      "try {",
      "  const source = readFileSync(sourceFile, 'utf8');",
      "  await host.admit({ requestId, source, cwd, input: { goal: 'login flow' } });",
      "  if (barrier === 'none') {",
      "    for (let attempt = 0; attempt < 4000; attempt += 1) {",
      "      const state = await host.getRunState((await host.listRunIds())[0]);",
      "      if (state !== undefined && (state.status === 'completed' || state.status === 'failed')) {",
      "        if (typeof process.send === 'function') process.send({ kind: 'v2.history.done', status: state.status });",
      "        break;",
      "      }",
      "      await new Promise((resolve) => setTimeout(resolve, 10));",
      "    }",
      "  } else {",
      "    await new Promise(() => {});",
      "  }",
      "} finally {",
      "  if (barrier === 'none') await host.close();",
      "}",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return { base, home, project, sourceFile, ledgerPath, bootstrapPath };
}

function writeFixturePolicy(
  fixture: Fixture,
  roles: Record<string, { readonly executor: string; readonly target: string }> = {
    planner: { executor: "hc", target: "hc/planner" },
    reviewer: { executor: "hc", target: "hc/reviewer" },
  },
): void {
  const policy = {
    version: 1,
    allowedProjectRoots: [fixture.project],
    roles,
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const policyPath = join(fixture.home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
}

function ownerEnvironment(base: string): NodeJS.ProcessEnv {
  return {
    HOME: base,
    TMPDIR: tmpdir(),
    PATH: process.env["PATH"] ?? "",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    NODE_NO_WARNINGS: "1",
  };
}

interface OwnerHandle {
  readonly child: ChildProcess;
  readonly messages: unknown[];
  waitForMessage(
    predicate: (message: { readonly kind: string; readonly name?: string; readonly status?: string }) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<{ readonly kind: string; readonly name?: string; readonly status?: string }>;
  waitExit(): Promise<{ readonly code: number | null; readonly signal: string | null }>;
  stderrText(): string;
}

function spawnOwner(
  fixture: Fixture,
  options: {
    readonly requestId: string;
    readonly barrier?: "none" | "before-intent" | "after-intent" | "after-settlement";
    readonly pauseEffect?: boolean;
  },
): OwnerHandle {
  const args = [
    fixture.bootstrapPath,
    "--home",
    fixture.home,
    "--cwd",
    fixture.project,
    "--request-id",
    options.requestId,
    "--source",
    fixture.sourceFile,
    "--ledger",
    fixture.ledgerPath,
    "--barrier",
    options.barrier ?? "none",
    "--pause-effect",
    options.pauseEffect === true ? "1" : "0",
  ];
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: ownerEnvironment(fixture.base),
  });
  children.add(child);
  const messages: Array<{ readonly kind: string; readonly name?: string; readonly status?: string }> = [];
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  let resolveExit: ((value: { readonly code: number | null; readonly signal: string | null }) => void) | undefined;
  const exited = new Promise<{ readonly code: number | null; readonly signal: string | null }>((resolve) => {
    resolveExit = resolve;
  });
  child.on("message", (message: unknown) => {
    if (typeof message === "object" && message !== null) {
      const record = message as { readonly kind?: unknown; readonly name?: unknown; readonly status?: unknown };
      if (typeof record.kind === "string") {
        const entry = {
          kind: record.kind,
          ...(typeof record.name === "string" ? { name: record.name } : {}),
          ...(typeof record.status === "string" ? { status: record.status } : {}),
        };
        messages.push(entry);
        for (const waiter of waiters) {
          if (waiter.predicate(entry)) {
            waiters.delete(waiter);
            waiter.resolve(entry);
          }
        }
      }
    }
  });
  const waiters = new Set<{
    readonly predicate: (message: { readonly kind: string; readonly name?: string; readonly status?: string }) => boolean;
    readonly resolve: (message: { readonly kind: string; readonly name?: string; readonly status?: string }) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  child.on("exit", (code, signal) => {
    children.delete(child);
    resolveExit?.({ code, signal });
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`owner exited before expected message; stderr=${stderr.slice(0, 800)}`));
      waiters.delete(waiter);
    }
  });
  const waitForMessage: OwnerHandle["waitForMessage"] = (predicate, label, timeoutMs = 60_000) => {
    const existing = messages.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        for (const waiter of waiters) {
          if (waiter.predicate === wrapped) {
            waiters.delete(waiter);
            waiter.reject(new Error(`timed out waiting for ${label}; stderr=${stderr.slice(0, 800)}`));
          }
        }
      }, timeoutMs);
      const wrapped = (message: { readonly kind: string; readonly name?: string; readonly status?: string }) => {
        const matched = predicate(message);
        if (matched) clearTimeout(timer);
        return matched;
      };
      waiters.add({ predicate: wrapped, resolve, reject, timer });
    });
  };
  return {
    child,
    messages,
    waitForMessage,
    waitExit: () => exited,
    stderrText: () => stderr,
  };
}

function ledgerRecords(path: string): Array<{ readonly operationKey: string; readonly role: string }> {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  if (text.length === 0) return [];
  return text.split("\n").map((line) => JSON.parse(line) as { readonly operationKey: string; readonly role: string });
}

function testRespond(request: { readonly role: string; readonly args: unknown }): WorkerPortResult {
  const args = request.args as { readonly prompt?: string };
  if (request.role === "planner") {
    return { status: "settled", value: { areas: ["auth", "session"] } };
  }
  if (request.role === "reviewer") {
    if (!(args.prompt ?? "").includes("Review auth,session for login flow")) {
      return { status: "failed", failure: { code: "invalid_output", message: "replayed prompt mismatch" } };
    }
    return { status: "settled", value: { blocked: false, summary: "clear" } };
  }
  return { status: "failed", failure: { code: "operation_failed", message: "unknown role" } };
}

async function waitForGateFrontier(host: V2Host, runId: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const history = await host.getHistory(runId);
    if (
      history !== undefined &&
      history.entries.length === 2 &&
      history.entries[0]?.status === "settled" &&
      history.entries[1]?.kind === "gate" &&
      history.entries[1]?.status === "pending"
    ) {
      return;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for gate frontier of ${runId}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function waitForHistoryDigest(host: V2Host, runId: string, digest: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const history = await host.getHistory(runId);
    if (history !== undefined && canonicalJsonDigest(history) === digest) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for resumed history digest of ${runId}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function waitForDone(host: V2Host, runId: string): Promise<NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const state = await host.getRunState(runId);
    if (state !== undefined && (state.status === "completed" || state.status === "failed" || state.status === "suspended")) return state;
    if (Date.now() > deadline) throw new Error(`timed out waiting for terminal state of ${runId}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

async function openResumedHostWithAdapters(
  fixture: Fixture,
  adapters: V2HostOptions["adapters"],
  ledgerPath = fixture.ledgerPath,
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    clock: { now: () => NOW },
    authenticate: () => undefined,
    adapters: adapters ?? {},
  });
  openHosts.add(host);
  return host;
}

async function openResumedHost(fixture: Fixture, ledgerPath = fixture.ledgerPath): Promise<V2Host> {
  const port = createTestWorkerPort({
    executor: "hc",
    ledgerPath,
    respond: async (request) => testRespond(request),
  });
  return openResumedHostWithAdapters(fixture, { hc: port }, ledgerPath);
}

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

async function killOwner(handle: OwnerHandle): Promise<void> {
  if (handle.child.exitCode === null && handle.child.signalCode === null) {
    handle.child.kill("SIGKILL");
  }
  await handle.waitExit();
}

afterEach(async () => {
  for (const host of [...openHosts]) {
    openHosts.delete(host);
    try {
      await host.close();
    } catch {
      // A failed assertion can leave a host open; the temp tree is removed below.
    }
  }
  for (const child of [...children]) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    children.delete(child);
  }
  cleanupNativeMonitorCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2 Phase 9 real-helper history across SIGKILL", () => {
  it(
    "kills before intent, then replays both sequential effects exactly once from the frozen artifact",
    async () => {
      const fixture = makeFixture();
      const owner = spawnOwner(fixture, {
        requestId: "req-e2e-before-intent",
        barrier: "before-intent",
      });
      await owner.waitForMessage(
        (message) => message.kind === "v2.history.barrier" && message.name === "before-intent",
        "before-intent barrier",
      );
      await killOwner(owner);
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(0);

      const host = await openResumedHost(fixture);
      const runIds = await host.listRunIds();
      expect(runIds).toHaveLength(1);
      const runId = runIds[0] as string;
      const state = await waitForDone(host, runId);
      expect(state.status).toBe("completed");
      expect(state.result).toEqual({
        value: {
          plan: { areas: ["auth", "session"] },
          review: { blocked: false, summary: "clear" },
        },
      });
      const records = ledgerRecords(fixture.ledgerPath);
      expect(records.map((record) => [record.operationKey, record.role])).toEqual([
        [`${runId}::0`, "planner"],
        [`${runId}::1`, "reviewer"],
      ]);
      const history = await host.getHistory(runId);
      expect(history?.entries.map((entry) => entry.status)).toEqual(["settled", "settled"]);
      expect((await host.inspectCounts()).tasks).toMatchObject({ root: 1, total: 3 });
      await closeHost(host);
    },
    120_000,
  );

  it(
    "kills after intent before the effect, edits the source while parked, and reuses the one child task",
    async () => {
      const fixture = makeFixture();
      const owner = spawnOwner(fixture, {
        requestId: "req-e2e-after-intent",
        barrier: "after-intent",
        pauseEffect: true,
      });
      await owner.waitForMessage(
        (message) => message.kind === "v2.history.barrier" && message.name === "after-intent",
        "after-intent barrier",
      );
      await killOwner(owner);
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(0);
      // Edit the source file while the run is parked; the frozen artifact must be reused.
      writeFileSync(fixture.sourceFile, EDITED_SOURCE, { mode: 0o600 });

      const host = await openResumedHost(fixture);
      const runId = (await host.listRunIds())[0] as string;
      const state = await waitForDone(host, runId);
      expect(state.status).toBe("completed");
      expect(state.result).toEqual({
        value: {
          plan: { areas: ["auth", "session"] },
          review: { blocked: false, summary: "clear" },
        },
      });
      const records = ledgerRecords(fixture.ledgerPath);
      expect(records).toHaveLength(2);
      expect(records.map((record) => record.role)).toEqual(["planner", "reviewer"]);
      const history = await host.getHistory(runId);
      expect(history?.entries).toHaveLength(2);
      expect(history?.entries[0]?.launchIds).toEqual([`${runId}::0#1`]);
      const counts = await host.inspectCounts();
      expect(counts.tasks).toMatchObject({ root: 1, total: 3 });
      expect(counts.tasks.byKind).toEqual([
        { kind: "argos.v2.operation", total: 2, live: 0 },
        { kind: "argos.v2.root", total: 1, live: 0 },
      ]);
      const run = await host.getRun(runId);
      const artifact = await host.getArtifact(run?.artifactDigest ?? "");
      expect(artifact?.source.content).toBe(SOURCE);
      expect(artifact?.source.content).not.toContain("hijacked");
      await closeHost(host);
    },
    120_000,
  );

  it(
    "kills after the first settlement and replays the stored value without relaunching the first effect",
    async () => {
      const fixture = makeFixture();
      const owner = spawnOwner(fixture, {
        requestId: "req-e2e-after-settlement",
        barrier: "after-settlement",
      });
      await owner.waitForMessage(
        (message) => message.kind === "v2.history.barrier" && message.name === "after-settlement",
        "after-settlement barrier",
      );
      await killOwner(owner);
      expect(ledgerRecords(fixture.ledgerPath).map((record) => record.role)).toEqual(["planner"]);

      const host = await openResumedHost(fixture);
      const runId = (await host.listRunIds())[0] as string;
      const state = await waitForDone(host, runId);
      expect(state.status).toBe("completed");
      expect(state.result).toEqual({
        value: {
          plan: { areas: ["auth", "session"] },
          review: { blocked: false, summary: "clear" },
        },
      });
      const records = ledgerRecords(fixture.ledgerPath);
      expect(records.map((record) => record.role)).toEqual(["planner", "reviewer"]);
      expect(records).toHaveLength(2);
      const history = await host.getHistory(runId);
      expect(history?.entries.map((entry) => [entry.key, entry.status])).toEqual([
        [`${runId}::0`, "settled"],
        [`${runId}::1`, "settled"],
      ]);
      expect(history?.entries[0]?.result).toEqual({ areas: ["auth", "session"] });
      expect((await host.inspectCounts()).tasks).toMatchObject({ root: 1, total: 3 });
      await closeHost(host);
    },
    120_000,
  );

  it(
    "suspends on a missing adapter with the real helper, rejects incompatible resume and completes after repair",
    async () => {
      const fixture = makeFixture({
        planner: { executor: "hc", target: "hc/planner" },
        reviewer: { executor: "paseo", target: "paseo/reviewer" },
      });
      const plannerPort = createTestWorkerPort({
        executor: "hc",
        respond: async () => ({ status: "settled", value: { areas: ["auth"] } }),
      });
      const reviewerPort = createTestWorkerPort({
        executor: "paseo",
        respond: async () => ({ status: "settled", value: { blocked: false, summary: "ok" } }),
      });
      const host = await V2Host.open({
        home: fixture.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: plannerPort },
        internalTestPolicyExecutors: ["hc", "paseo"],
      });
      openHosts.add(host);
      const admitted = await host.admit({
        requestId: "req-e2e-suspend",
        source: SOURCE,
        cwd: fixture.project,
        input: { goal: "login flow" },
      });
      const suspended = await waitForDone(host, admitted.runId);
      expect(suspended.status).toBe("suspended");
      expect(suspended.suspensionReason).toContain("adapter_missing");
      expect(plannerPort.calls).toHaveLength(1);
      await expect(host.resume(admitted.runId)).rejects.toMatchObject({ code: "version_incompatible" });
      await closeHost(host);
      // Edit the source while suspended; original frozen bytes still govern the resumed run.
      writeFileSync(fixture.sourceFile, EDITED_SOURCE, { mode: 0o600 });

      const incompatible = await V2Host.open({
        home: fixture.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: plannerPort, paseo: reviewerPort },
        internalTestPolicyExecutors: ["hc", "paseo"],
        engineVersions: { runtime: "v0.0.0-incompatible" },
      });
      openHosts.add(incompatible);
      await expect(incompatible.resume(admitted.runId)).rejects.toMatchObject({
        code: "version_incompatible",
      });
      await closeHost(incompatible);

      const repaired = await V2Host.open({
        home: fixture.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: plannerPort, paseo: reviewerPort },
        internalTestPolicyExecutors: ["hc", "paseo"],
      });
      openHosts.add(repaired);
      await repaired.resume(admitted.runId);
      const completed = await waitForDone(repaired, admitted.runId);
      expect(completed.status).toBe("completed");
      expect(completed.result).toEqual({
        value: { plan: { areas: ["auth"] }, review: { blocked: false, summary: "ok" } },
      });
      expect(plannerPort.calls).toHaveLength(1);
      expect(reviewerPort.calls).toHaveLength(1);
      const history = await repaired.getHistory(admitted.runId);
      expect(history?.entries.map((entry) => entry.status)).toEqual(["settled", "settled"]);
      const run = await repaired.getRun(admitted.runId);
      const artifact = await repaired.getArtifact(run?.artifactDigest ?? "");
      expect(artifact?.source.content).toBe(SOURCE);
      await closeHost(repaired);
    },
    120_000,
  );

  it(
    "suspends after intent when the current role grant was revoked across restart and resumes once after repair",
    async () => {
      const fixture = makeFixture();
      const owner = spawnOwner(fixture, {
        requestId: "req-e2e-post-intent-revoke",
        barrier: "after-intent",
        pauseEffect: true,
      });
      await owner.waitForMessage(
        (message) => message.kind === "v2.history.barrier" && message.name === "after-intent",
        "after-intent barrier",
      );
      await killOwner(owner);
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(0);
      writeFixturePolicy(fixture, {
        reviewer: { executor: "hc", target: "hc/reviewer" },
      });

      const host = await openResumedHost(fixture);
      const runId = (await host.listRunIds())[0] as string;
      const suspended = await waitForDone(host, runId);
      expect(suspended.status).toBe("suspended");
      expect(suspended.suspensionReason).toContain("policy_denied");
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(0);
      await expect(host.resume(runId)).rejects.toMatchObject({ code: "policy_denied" });
      expect((await host.getRunState(runId))?.status).toBe("suspended");
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(0);

      writeFixturePolicy(fixture);
      expect((await host.resume(runId)).status).toBe("running");
      const completed = await waitForDone(host, runId);
      expect(completed.status).toBe("completed");
      expect(completed.result).toEqual({
        value: {
          plan: { areas: ["auth", "session"] },
          review: { blocked: false, summary: "clear" },
        },
      });
      const records = ledgerRecords(fixture.ledgerPath);
      expect(records.map((record) => [record.operationKey, record.role])).toEqual([
        [`${runId}::0`, "planner"],
        [`${runId}::1`, "reviewer"],
      ]);
      const history = await host.getHistory(runId);
      expect(history?.entries.map((entry) => entry.status)).toEqual(["settled", "settled"]);
      await closeHost(host);
    },
    120_000,
  );

  it(
    "suspends after intent when the adapter is removed across restart and resumes once after it is registered again",
    async () => {
      const fixture = makeFixture();
      const owner = spawnOwner(fixture, {
        requestId: "req-e2e-post-intent-adapter",
        barrier: "after-intent",
        pauseEffect: true,
      });
      await owner.waitForMessage(
        (message) => message.kind === "v2.history.barrier" && message.name === "after-intent",
        "after-intent barrier",
      );
      await killOwner(owner);
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(0);

      const missing = await openResumedHostWithAdapters(fixture, {});
      const runId = (await missing.listRunIds())[0] as string;
      const suspended = await waitForDone(missing, runId);
      expect(suspended.status).toBe("suspended");
      expect(suspended.suspensionReason).toContain("adapter_missing");
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(0);
      await expect(missing.resume(runId)).rejects.toMatchObject({ code: "version_incompatible" });
      expect((await missing.getRunState(runId))?.status).toBe("suspended");
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(0);
      await closeHost(missing);

      const repaired = await openResumedHost(fixture);
      expect((await repaired.resume(runId)).status).toBe("running");
      const completed = await waitForDone(repaired, runId);
      expect(completed.status).toBe("completed");
      expect(completed.result).toEqual({
        value: {
          plan: { areas: ["auth", "session"] },
          review: { blocked: false, summary: "clear" },
        },
      });
      const records = ledgerRecords(fixture.ledgerPath);
      expect(records.map((record) => [record.operationKey, record.role])).toEqual([
        [`${runId}::0`, "planner"],
        [`${runId}::1`, "reviewer"],
      ]);
      const history = await repaired.getHistory(runId);
      expect(history?.entries.map((entry) => entry.status)).toEqual(["settled", "settled"]);
      await closeHost(repaired);
    },
    120_000,
  );

  it(
    "resumes the frozen pre-sandbox-removal artifact across reopen without relaunching the settled operation",
    async () => {
      const fixture = makeFixture({ planner: { executor: "hc", target: "hc/planner" } });
      const capturedArtifact = validateArtifactEnvelope(
        JSON.parse(JSON.stringify(preSandboxRemovalFixture.artifact)) as never,
      );
      expect(canonicalJsonDigest(capturedArtifact)).toBe(preSandboxRemovalFixture.artifactDigest);
      expect(capturedArtifact.source.content).toBe(preSandboxRemovalFixture.source);
      expect(capturedArtifact.compiled.content).toBe(preSandboxRemovalFixture.artifact.compiled.content);
      const capturedHistory = validateHistoryDocument(
        JSON.parse(JSON.stringify(preSandboxRemovalFixture.completedHistory)) as unknown,
        preSandboxRemovalFixture.runId,
      );
      expect(canonicalJsonDigest(capturedHistory)).toBe(
        preSandboxRemovalFixture.provenance.completedHistoryDigest,
      );
      const derivedArtifact = createArtifactEnvelope({
        source: capturedArtifact.source.content,
        compiled: capturedArtifact.compiled.content,
        inputSchema: capturedArtifact.inputSchema,
        versions: { ...capturedArtifact.versions, runtime: process.version },
      });
      const plannerPort = createTestWorkerPort({
        executor: "hc",
        ledgerPath: fixture.ledgerPath,
        respond: async (request) => {
          if (request.role === "planner") return { status: "settled", value: { area: "auth" } };
          return { status: "failed", failure: { code: "operation_failed", message: "unknown role" } };
        },
      });
      const firstHost = await V2Host.open({
        home: fixture.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: plannerPort },
        artifactProvider: async (source) => {
          expect(source).toBe(preSandboxRemovalFixture.source);
          return JSON.parse(JSON.stringify(derivedArtifact)) as typeof derivedArtifact;
        },
        workerPollMs: 1,
      });
      let runId = "";
      let waitingHistoryDigest = "";
      let waitingArtifactDigest = "";
      try {
        const admitted = await firstHost.admit({
          requestId: preSandboxRemovalFixture.requestId,
          source: preSandboxRemovalFixture.source,
          cwd: fixture.project,
          input: preSandboxRemovalFixture.input,
        });
        runId = admitted.runId;
        await waitForGateFrontier(firstHost, runId);
        expect(plannerPort.calls.map((call) => call.role)).toEqual(["planner"]);
        const waitingHistory = await firstHost.getHistory(runId);
        expect(waitingHistory?.entries.map((entry) => [entry.kind, entry.status])).toEqual([
          ["agent", "settled"],
          ["gate", "pending"],
        ]);
        expect(waitingHistory).toBeDefined();
        if (waitingHistory === undefined) return;
        waitingHistoryDigest = canonicalJsonDigest(waitingHistory);
        const run = await firstHost.getRun(runId);
        waitingArtifactDigest = run?.artifactDigest ?? "";
        const artifact = await firstHost.getArtifact(waitingArtifactDigest);
        expect(artifact?.source.content).toBe(preSandboxRemovalFixture.source);
        expect(artifact?.compiled.content).toBe(capturedArtifact.compiled.content);
        expect(artifact?.versions).toEqual({
          ...capturedArtifact.versions,
          runtime: process.version,
        });
        const gates = await firstHost.listRunGates(runId);
        expect(gates).toHaveLength(1);
        expect(gates[0]?.status).toBe("pending");
      } finally {
        await firstHost.close();
      }

      // Edit the source while parked; reopening must replay the frozen artifact without compiling.
      writeFileSync(fixture.sourceFile, EDITED_SOURCE, { mode: 0o600 });
      const reopenPort = createTestWorkerPort({
        executor: "hc",
        ledgerPath: fixture.ledgerPath,
        respond: async () => ({
          status: "failed",
          failure: { code: "operation_failed", message: "settled operation must not relaunch" },
        }),
      });
      const reopened = await V2Host.open({
        home: fixture.home,
        clock: { now: () => NOW + 100_000 },
        authenticate: () => undefined,
        adapters: { hc: reopenPort },
        artifactProvider: async () => {
          throw new Error("resume must not recompile the frozen artifact");
        },
        workerPollMs: 1,
      });
      openHosts.add(reopened);
      try {
        await waitForHistoryDigest(reopened, runId, waitingHistoryDigest);
        expect(reopenPort.calls).toEqual([]);
        expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
        const gates = await reopened.listRunGates(runId);
        expect(gates).toHaveLength(1);
        expect(gates[0]?.status).toBe("pending");
        const run = await reopened.getRun(runId);
        expect(run?.artifactDigest).toBe(waitingArtifactDigest);
        const artifact = await reopened.getArtifact(run?.artifactDigest ?? "");
        expect(artifact?.source.content).toBe(preSandboxRemovalFixture.source);
        expect(artifact?.compiled.content).toBe(capturedArtifact.compiled.content);
        await reopened.decideGate(runId, gates[0]?.gateId ?? "", "accept");
        const terminal = await waitForDone(reopened, runId);
        expect(terminal.status).toBe("completed");
        expect(terminal.result?.value).toEqual({
          plan: { area: "auth" },
          decision: "accept",
        });
        expect(reopenPort.calls).toEqual([]);
        expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      } finally {
        await closeHost(reopened);
      }
    },
    120_000,
  );
});
