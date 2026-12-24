/**
 * Phase 12 end-to-end parallel tests: real isolated compiler/replay helper, deterministic fake
 * hc port with an independent JSONL launch ledger and file-backed terminal state, named IPC
 * barriers and one owner-process SIGKILL/restart at capacity. No live hc core, socket, external
 * agent, operator home or v1 state is used; every child and temporary home is cleaned in afterEach.
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { V2Host } from "../../../src/v2/durable/host.js";
import { createHcWorkerAdapter } from "../../../src/v2/adapters/hc.js";
import { encodeFramedStructuredResult } from "../../../src/v2/adapters/result.js";
import type { WorkerAttemptAdapter } from "../../../src/v2/adapters/port.js";
import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";
import { createFakeHcPort } from "../../v2/fakes/hc.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const hostModuleUrl = pathToFileURL(join(repoRoot, "packages/core/dist/v2/durable/host.js")).href;
const hcAdapterModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/dist/v2/adapters/hc.js"),
).href;
const fakeHcModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/test/v2/fakes/hc.ts"),
).href;

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
}

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();
const children = new Set<ChildProcess>();

function makeFixture(
  policyOverrides: {
    readonly roles?: Record<string, { readonly executor: string; readonly target: string }>;
    readonly limits?: Record<string, unknown>;
    readonly workers?: { readonly trust: string; readonly write: string };
  } = {},
): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-e2e-p12-")));
  chmodSync(base, 0o700);
  tempDirs.push(base);
  const home = join(base, "v2home");
  const project = join(base, "project");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  const limits = { ...V2_PROPOSED_LIMITS, ...(policyOverrides.limits ?? {}) };
  const policy = {
    version: 1,
    allowedProjectRoots: [project],
    roles: policyOverrides.roles ?? { worker: { executor: "hc", target: "hc/claude" } },
    workers: policyOverrides.workers ?? { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits,
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  return { base, home, project };
}

function frame(value: unknown): string {
  return encodeFramedStructuredResult(JSON.stringify(value));
}

function promptOf(request: { readonly args: unknown }): unknown {
  const args = request.args;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
  return (args as Record<string, unknown>)["prompt"];
}

function templates() {
  return [{ name: "claude", description: "claude", command: "claude", error: null as string | null }];
}

function adapterFor(
  fake: ReturnType<typeof createFakeHcPort>,
  options: {
    readonly enforceReadOnly: boolean;
    readonly statusOverride?: (
      request: Parameters<WorkerAttemptAdapter["status"]>[0],
      handle: Parameters<WorkerAttemptAdapter["status"]>[1],
    ) => Promise<ReturnType<WorkerAttemptAdapter["status"]>> | undefined;
  },
): WorkerAttemptAdapter {
  const base = createHcWorkerAdapter({ port: fake, templates: templates() });
  const withCapabilities =
    options.enforceReadOnly === true
      ? { ...base, capabilities: { ...base.capabilities, enforcesReadOnly: true } }
      : base;
  if (options.statusOverride === undefined) return withCapabilities;
  return {
    ...withCapabilities,
    async status(request, handle) {
      const override = await options.statusOverride?.(request, handle);
      if (override !== undefined) return override;
      return await base.status(request, handle);
    },
  };
}

function parallelSource(concurrency: number): string {
  return [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({ items: z.array(z.string()) }),",
    "  async run(ctx, { items }) {",
    "    const results = await ctx.parallel(items, async item => {",
    "      return ctx.agent({",
    "        role: 'worker', prompt: `Work ${item}`,",
    "        output: z.object({ tag: z.string() }),",
    "      });",
    "    }, { concurrency: " + String(concurrency) + " });",
    "    return { results };",
    "  },",
    "});",
    "",
  ].join("\n");
}

const NESTED_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    const rows = await ctx.parallel(['a', 'b'], async area => {",
  "      const checks = await ctx.parallel(['x', 'y'], async check => {",
  "        return ctx.agent({",
  "          role: 'worker', prompt: `${area}:${check}`,",
  "          output: z.object({ tag: z.string() }),",
  "        });",
  "      }, { concurrency: 2 });",
  "      return { area, checks };",
  "    }, { concurrency: 2 });",
  "    return { rows };",
  "  },",
  "});",
  "",
].join("\n");

const MUTABLE_CAPTURE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ items: z.array(z.string()) }),",
  "  async run(ctx, { items }) {",
  "    let total = 0;",
  "    const results = await ctx.parallel(items, async item => {",
  "      total += 1;",
  "      return ctx.agent({ role: 'worker', prompt: item + ':' + total, output: z.object({ tag: z.string() }) });",
  "    }, { concurrency: 2 });",
  "    return { total, results };",
  "  },",
  "});",
  "",
].join("\n");

const CAUGHT_PARALLEL_FAILURE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ items: z.array(z.string()) }),",
  "  async run(ctx, { items }) {",
  "    try {",
  "      await ctx.parallel(items, async item => {",
  "        return ctx.agent({ role: 'worker', prompt: `Work ${item}`, output: z.object({ tag: z.string() }) });",
  "      }, { concurrency: 3 });",
  "      return { caught: false, codes: [] as string[], failureCodes: [] as string[] };",
  "    } catch (error) {",
  "      const aggregate = error as { errors: Array<{ code: string }>; failures: Array<{ code: string }> };",
  "      return { caught: true, codes: aggregate.errors.map(entry => entry.code), failureCodes: aggregate.failures.map(entry => entry.code) };",
  "    }",
  "  },",
  "});",
  "",
].join("\n");

const PARALLEL_THEN_GATE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    const results = await ctx.parallel([], async () => null, { concurrency: 1 });",
  "    const decision = await ctx.gate({ question: 'Accept?', choices: ['accept', 'reject'] });",
  "    return { results, decision };",
  "  },",
  "});",
  "",
].join("\n");

async function openHost(
  fixture: Fixture,
  fake: ReturnType<typeof createFakeHcPort>,
  options: { readonly enforceReadOnly: boolean } = { enforceReadOnly: true },
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    authenticate: () => undefined,
    adapters: { hc: adapterFor(fake, options) },
    workerPollMs: 5,
  });
  openHosts.add(host);
  return host;
}

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

function admitRequest(
  fixture: Fixture,
  requestId: string,
  source: string,
  input: unknown = { items: ["a"] },
) {
  return { requestId, source, cwd: fixture.project, input };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForTerminal(host: V2Host, runId: string) {
  let found: NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>> | undefined;
  await waitUntil(async () => {
    const state = await host.getRunState(runId);
    if (
      state !== undefined &&
      (state.status === "completed" ||
        state.status === "failed" ||
        state.status === "suspended" ||
        state.status === "cancelled")
    ) {
      found = state;
      return true;
    }
    return false;
  }, "terminal run state");
  return found as NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>;
}

async function expectReject(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect((error as { code?: string }).code, String(error)).toBe(code);
    return;
  }
  throw new Error(`expected rejection ${code}`);
}

function ledgerRecords(base: string): Array<Record<string, unknown>> {
  const path = join(base, "parallel-launches.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function killChild(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

afterEach(async () => {
  for (const host of [...openHosts]) {
    try {
      await host.close();
    } catch {
      // Best effort.
    }
    openHosts.delete(host);
  }
  for (const child of [...children]) {
    killChild(child);
    children.delete(child);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2 Phase 12 E2E parallel execution", () => {
  it(
    "runs 0, 1, 3 and 12 items with bounded workers and refuses 13 before any worker",
    async () => {
      const fixture = makeFixture();
      const fake = createFakeHcPort({ outcomes: [], successText: frame({ tag: "ok" }) });
      const host = await openHost(fixture, fake, { enforceReadOnly: true });

      const zero = await host.admit(admitRequest(fixture, "p12-zero", parallelSource(3), { items: [] }));
      expect((await waitForTerminal(host, zero.runId)).status).toBe("completed");
      expect(fake.launches).toHaveLength(0);
      let history = await host.getHistory(zero.runId);
      expect(history?.entries).toHaveLength(1);
      expect(history?.entries[0]).toMatchObject({ kind: "parallel", branchCount: 0, concurrency: 0 });
      expect(history?.reservations).toEqual({ operations: 1, workers: 0, attempts: 0, activeWorkers: 0 });

      const one = await host.admit(admitRequest(fixture, "p12-one", parallelSource(3), { items: ["a"] }));
      expect((await waitForTerminal(host, one.runId)).result?.value).toEqual({
        results: [{ tag: "ok" }],
      });
      expect(fake.launches).toHaveLength(1);
      history = await host.getHistory(one.runId);
      expect(history?.entries.map((entry) => entry.branchPath)).toEqual(["", "0.0"]);

      const three = await host.admit(
        admitRequest(fixture, "p12-three", parallelSource(3), { items: ["a", "b", "c"] }),
      );
      expect((await waitForTerminal(host, three.runId)).result?.value).toEqual({
        results: [{ tag: "ok" }, { tag: "ok" }, { tag: "ok" }],
      });
      expect(fake.launches).toHaveLength(4);
      history = await host.getHistory(three.runId);
      expect(history?.entries.map((entry) => entry.branchPath)).toEqual(["", "0.0", "0.1", "0.2"]);
      expect(history?.entries[0]).toMatchObject({ branchCount: 3, concurrency: 3 });
      expect(history?.reservations).toEqual({ operations: 4, workers: 3, attempts: 3, activeWorkers: 0 });

      const thirteen = await host.admit(
        admitRequest(
          fixture,
          "p12-thirteen",
          parallelSource(3),
          { items: Array.from({ length: 13 }, (_, index) => `i${String(index)}`) },
        ),
      );
      const failed = await waitForTerminal(host, thirteen.runId);
      expect(failed.status).toBe("failed");
      expect(failed.failure?.code).toBe("fanout_limit");
      expect(fake.launches).toHaveLength(4);
      expect((await host.getHistory(thirteen.runId))?.entries).toHaveLength(0);
      await closeHost(host);
    },
    90_000,
  );

  it(
    "completes 3 branches in reverse order, preserves input order and bounds 12 items to 3 active workers",
    async () => {
      const fixture = makeFixture();
      const fake = createFakeHcPort({ outcomes: ["running"] });
      const host = await openHost(fixture, fake, { enforceReadOnly: true });

      const three = await host.admit(
        admitRequest(fixture, "p12-reverse", parallelSource(3), { items: ["a", "b", "c"] }),
      );
      await waitUntil(() => fake.launches.length === 3, "three reverse-completion launches");
      let history = await host.getHistory(three.runId);
      expect(history?.reservations.activeWorkers).toBe(3);
      for (const index of [2, 1, 0]) {
        const record = fake.launches[index];
        if (record !== undefined) {
          fake.releaseTerminal(record.address, { text: frame({ tag: String(index) }) });
        }
      }
      const threeState = await waitForTerminal(host, three.runId);
      expect(threeState.status).toBe("completed");
      expect(threeState.result?.value).toEqual({
        results: [{ tag: "0" }, { tag: "1" }, { tag: "2" }],
      });
      history = await host.getHistory(three.runId);
      expect(history?.entries.map((entry) => entry.branchPath)).toEqual(["", "0.0", "0.1", "0.2"]);
      expect(history?.reservations).toEqual({ operations: 4, workers: 3, attempts: 3, activeWorkers: 0 });

      const beforeLaunches = fake.launches.length;
      const twelve = await host.admit(
        admitRequest(
          fixture,
          "p12-twelve",
          parallelSource(3),
          { items: Array.from({ length: 12 }, (_, index) => `i${String(index)}`) },
        ),
      );
      await waitUntil(() => fake.launches.length - beforeLaunches === 3, "twelve-item first wave");
      let released = 0;
      for (let index = 0; index < 11; index += 1) {
        await waitUntil(
          () => fake.launches.length - beforeLaunches === Math.min(12, 3 + index),
          `twelve-item wave ${String(index + 1)}`,
        );
        const record = fake.launches[beforeLaunches + index];
        if (record !== undefined) {
          fake.releaseTerminal(record.address, { text: frame({ tag: String(index) }) });
          released += 1;
        }
        await waitUntil(
          () => fake.launches.length - beforeLaunches - released <= 3,
          "bounded active workers",
        );
      }
      await waitUntil(() => fake.launches.length - beforeLaunches === 12, "twelve-item all launched");
      const remaining = fake.launches.slice(beforeLaunches + released);
      for (const record of remaining) {
        const index = fake.launches.indexOf(record);
        if (index >= 0) {
          fake.releaseTerminal(record.address, {
            text: frame({ tag: String(index - beforeLaunches) }),
          });
        }
      }
      const twelveState = await waitForTerminal(host, twelve.runId);
      expect(twelveState.status).toBe("completed");
      const rows = (twelveState.result?.value as { results: Array<{ tag: string }> }).results;
      expect(rows.map((entry) => entry.tag)).toEqual(
        Array.from({ length: 12 }, (_, index) => String(index)),
      );
      expect(fake.launches.length - beforeLaunches).toBe(12);
      history = await host.getHistory(twelve.runId);
      expect(history?.entries[0]).toMatchObject({ kind: "parallel", branchCount: 12, concurrency: 3 });
      expect(history?.entries.map((entry) => entry.branchPath)).toEqual([
        "",
        ...Array.from({ length: 12 }, (_, index) => `0.${String(index)}`),
      ]);
      expect(history?.reservations).toEqual({
        operations: 13,
        workers: 12,
        attempts: 12,
        activeWorkers: 0,
      });
      await closeHost(host);
    },
    120_000,
  );

  it(
    "honours a lower requested concurrency and runs nested fan-out with stable branch paths",
    async () => {
      const fixture = makeFixture();
      const fake = createFakeHcPort({ outcomes: ["running"] });
      const host = await openHost(fixture, fake, { enforceReadOnly: true });
      const before = fake.launches.length;
      const lower = await host.admit(
        admitRequest(fixture, "p12-lower", parallelSource(2), {
          items: ["a", "b", "c", "d", "e"],
        }),
      );
      await waitUntil(() => fake.launches.length - before === 2, "two-worker wave");
      let history = await host.getHistory(lower.runId);
      expect(history?.entries[0]).toMatchObject({ kind: "parallel", branchCount: 5, concurrency: 2 });
      expect(history?.reservations.activeWorkers).toBe(2);
      for (let index = 0; index < 5; index += 1) {
        await waitUntil(
          () => fake.launches.length - before === Math.min(5, 2 + index),
          `lower-concurrency launch ${String(index + 1)}`,
        );
        const record = fake.launches[before + index];
        if (record !== undefined) {
          fake.releaseTerminal(record.address, { text: frame({ tag: String(index) }) });
        }
      }
      const lowerState = await waitForTerminal(host, lower.runId);
      expect(lowerState.status).toBe("completed");
      expect(
        (lowerState.result?.value as { results: Array<{ tag: string }> }).results.map((entry) => entry.tag),
      ).toEqual(["0", "1", "2", "3", "4"]);
      expect(fake.launches.length - before).toBe(5);
      await closeHost(host);

      const nestedFixture = makeFixture();
      const nestedFake = createFakeHcPort({ outcomes: [], successText: frame({ tag: "ok" }) });
      const nestedHost = await openHost(nestedFixture, nestedFake, { enforceReadOnly: true });
      const nested = await nestedHost.admit(
        admitRequest(nestedFixture, "p12-nested", NESTED_SOURCE, {}),
      );
      const nestedState = await waitForTerminal(nestedHost, nested.runId);
      expect(nestedState.status).toBe("completed");
      expect(nestedState.result?.value).toEqual({
        rows: [
          { area: "a", checks: [{ tag: "ok" }, { tag: "ok" }] },
          { area: "b", checks: [{ tag: "ok" }, { tag: "ok" }] },
        ],
      });
      expect(nestedFake.launches).toHaveLength(4);
      history = await nestedHost.getHistory(nested.runId);
      expect(history?.entries.map((entry) => entry.branchPath).sort()).toEqual(
        ["", "0.0", "0.1", "0.0/0.0", "0.0/0.1", "0.1/0.0", "0.1/0.1"].sort(),
      );
      expect(history?.entries.map((entry) => entry.kind).filter((kind) => kind === "parallel")).toHaveLength(3);
      expect(history?.reservations).toEqual({ operations: 7, workers: 4, attempts: 4, activeWorkers: 0 });
      await closeHost(nestedHost);
    },
    120_000,
  );

  it(
    "refuses mutable captures before any artifact and runs an empty parallel then direct gate without workers",
    async () => {
      const fixture = makeFixture();
      const fake = createFakeHcPort({ outcomes: [], successText: frame({ tag: "ok" }) });
      const host = await openHost(fixture, fake, { enforceReadOnly: true });
      await expectReject(
        host.admit(admitRequest(fixture, "p12-mutable", MUTABLE_CAPTURE_SOURCE, { items: ["a", "b"] })),
        "shared_mutation",
      );
      expect(fake.launches).toHaveLength(0);
      const counts = await host.inspectCounts();
      expect(counts.tasks.total).toBe(0);
      expect(counts.documents).toMatchObject({ runs: 0, artifacts: 0, receipts: 0 });

      const admitted = await host.admit(
        admitRequest(fixture, "p13-gate", PARALLEL_THEN_GATE_SOURCE, {}),
      );
      let gateId: string | undefined;
      await waitUntil(async () => {
        const gates = await host.listGates(admitted.runId);
        gateId = gates[0]?.gateId;
        return gateId !== undefined && (await host.getRunState(admitted.runId))?.status === "waiting";
      }, "pending gate after empty parallel");
      expect(fake.launches).toHaveLength(0);
      await host.decideGate(admitted.runId, gateId as string, "accept", {
        clientRequestId: "p13-parallel-empty-gate",
      });
      const terminal = await waitForTerminal(host, admitted.runId);
      expect(terminal.status).toBe("completed");
      expect(terminal.result?.value).toEqual({ results: [], decision: "accept" });
      expect(fake.launches).toHaveLength(0);
      expect((await host.getHistory(admitted.runId))?.entries.map((entry) => entry.kind)).toEqual([
        "parallel",
        "gate",
      ]);
      expect((await host.inspectCounts()).tasks).toMatchObject({ total: 2, root: 1 });
      await closeHost(host);
    },
    90_000,
  );

  it(
    "settles one success and two failures into a typed ordered aggregate and never turns a failed review into a clean result",
    async () => {
      const fixture = makeFixture({ limits: { maxAttemptsPerCall: 1 } });
      const fake = createFakeHcPort({ outcomes: [], successText: frame({ tag: "ok" }) });
      const branchAdapter = (port: ReturnType<typeof createFakeHcPort>): WorkerAttemptAdapter => {
        const base = adapterFor(port, { enforceReadOnly: true });
        return {
          ...base,
          async result(request, handle) {
            const prompt = promptOf(request);
            if (prompt === "Work a") return { status: "settled", value: { tag: "ok" } };
            if (prompt === "Work b") {
              return {
                status: "failed",
                failure: { code: "invalid_output", message: "bad output" },
                confirmed: true,
                retryable: false,
              } as never;
            }
            if (prompt === "Work c") {
              return {
                status: "failed",
                failure: { code: "operation_failed", message: "worker failed" },
                confirmed: true,
                retryable: false,
              } as never;
            }
            return await base.result(request, handle);
          },
        };
      };
      const host = await V2Host.open({
        home: fixture.home,
        authenticate: () => undefined,
        adapters: { hc: branchAdapter(fake) },
        workerPollMs: 5,
      });
      openHosts.add(host);
      const failed = await host.admit(
        admitRequest(fixture, "p12-two-fail", parallelSource(3), { items: ["a", "b", "c"] }),
      );
      const state = await waitForTerminal(host, failed.runId);
      expect(state.status).toBe("failed");
      expect(state.failure?.code).toBe("parallel_failed");
      expect(state.result).toBeNull();
      const message = state.failure?.message ?? "";
      const invalidIndex = message.indexOf("invalid_output");
      const operationIndex = message.indexOf("operation_failed");
      expect(invalidIndex).toBeGreaterThanOrEqual(0);
      expect(operationIndex).toBeGreaterThan(invalidIndex);
      const history = await host.getHistory(failed.runId);
      expect(history?.entries.filter((entry) => entry.kind === "agent").map((entry) => entry.status)).toEqual([
        "settled",
        "failed",
        "failed",
      ]);
      expect(history?.entries.filter((entry) => entry.kind === "agent").map((entry) => entry.branchPath)).toEqual([
        "0.0",
        "0.1",
        "0.2",
      ]);
      expect(fake.launches).toHaveLength(3);
      await closeHost(host);

      const caughtFixture = makeFixture({ limits: { maxAttemptsPerCall: 1 } });
      const caughtFake = createFakeHcPort({ outcomes: [], successText: frame({ tag: "ok" }) });
      const caughtBase = adapterFor(caughtFake, { enforceReadOnly: true });
      const caughtAdapter: WorkerAttemptAdapter = {
        ...caughtBase,
        async result(request, handle) {
          const prompt = promptOf(request);
          if (prompt === "Work a") return { status: "settled", value: { tag: "ok" } };
          if (prompt === "Work b") {
            return {
              status: "failed",
              failure: { code: "invalid_output", message: "bad output" },
              confirmed: true,
              retryable: false,
            } as never;
          }
          if (prompt === "Work c") {
            return {
              status: "failed",
              failure: { code: "operation_failed", message: "worker failed" },
              confirmed: true,
              retryable: false,
            } as never;
          }
          return await caughtBase.result(request, handle);
        },
      };
      const caughtHost = await V2Host.open({
        home: caughtFixture.home,
        authenticate: () => undefined,
        adapters: { hc: caughtAdapter },
        workerPollMs: 5,
      });
      openHosts.add(caughtHost);
      const caught = await caughtHost.admit(
        admitRequest(caughtFixture, "p12-caught", CAUGHT_PARALLEL_FAILURE_SOURCE, {
          items: ["a", "b", "c"],
        }),
      );
      const caughtState = await waitForTerminal(caughtHost, caught.runId);
      expect(caughtState.status).toBe("completed");
      expect(caughtState.result?.value).toEqual({
        caught: true,
        codes: ["invalid_output", "operation_failed"],
        failureCodes: ["invalid_output", "operation_failed"],
      });
      await closeHost(caughtHost);
    },
    90_000,
  );

  it(
    "suspends on one lost branch worker without relaunching it and records the unresolved worker",
    async () => {
      const fixture = makeFixture();
      const fake = createFakeHcPort({ outcomes: ["running"] });
      const base = createHcWorkerAdapter({ port: fake, templates: templates() });
      const adapter: WorkerAttemptAdapter = {
        ...base,
        capabilities: { ...base.capabilities, enforcesReadOnly: true },
        async status(request, handle) {
          if (promptOf(request) === "Work lost") {
            return { status: "uncertain", reason: "worker lost" };
          }
          return await base.status(request, handle);
        },
      };
      const host = await V2Host.open({
        home: fixture.home,
        authenticate: () => undefined,
        adapters: { hc: adapter },
        workerPollMs: 5,
      });
      openHosts.add(host);
      const admitted = await host.admit(
        admitRequest(fixture, "p12-worker-loss", parallelSource(3), { items: ["a", "lost", "c"] }),
      );
      await waitUntil(() => fake.launches.length === 3, "three launched branches");
      for (const index of [0, 2]) {
        const record = fake.launches[index];
        if (record !== undefined) {
          fake.releaseTerminal(record.address, { text: frame({ tag: String(index) }) });
        }
      }
      await waitUntil(async () => {
        const current = await host.getHistory(admitted.runId);
        if (current === undefined) return false;
        const settled = current.entries.filter(
          (entry) => entry.kind === "agent" && entry.status === "settled",
        );
        return settled.length === 2 && current.unresolvedWorkers.length === 1;
      }, "other branches settled and unresolved recorded");
      const state = await host.getRunState(admitted.runId);
      expect(state?.status).toBe("suspended");
      expect(state?.suspensionReason).toContain("launch_uncertain");
      expect(state?.result).toBeNull();
      expect(fake.launches).toHaveLength(3);
      const history = await host.getHistory(admitted.runId);
      expect(history?.entries.filter((entry) => entry.kind === "agent").map((entry) => entry.status)).toEqual([
        "settled",
        "pending",
        "settled",
      ]);
      expect(history?.unresolvedWorkers).toHaveLength(1);
      expect(history?.unresolvedWorkers[0]?.operationKey).toContain(":0.1:0");
      expect(history?.reservations.activeWorkers).toBe(1);
      await host.cancel(admitted.runId);
      await flushCleanup(fake);
      expect(fake.launches).toHaveLength(3);
      await closeHost(host);
    },
    90_000,
  );

  it(
    "fences cancellation during fan-out with no further launch and cleans every live terminal",
    async () => {
      const fixture = makeFixture();
      const fake = createFakeHcPort({ outcomes: ["running"] });
      const host = await openHost(fixture, fake, { enforceReadOnly: true });
      const admitted = await host.admit(
        admitRequest(fixture, "p12-cancel", parallelSource(3), {
          items: ["a", "b", "c", "d", "e"],
        }),
      );
      await waitUntil(() => fake.launches.length === 3, "three active branches");
      expect((await host.getHistory(admitted.runId))?.reservations.activeWorkers).toBe(3);
      const cancelled = await host.cancel(admitted.runId);
      expect(cancelled).toEqual({ runId: admitted.runId, status: "cancelled" });
      await flushCleanup(fake);
      expect(fake.launches).toHaveLength(3);
      expect(fake.terminals()).toHaveLength(0);
      const state = await host.getRunState(admitted.runId);
      expect(state?.status).toBe("cancelled");
      expect(state?.result).toBeNull();
      const history = await host.getHistory(admitted.runId);
      expect(history?.fence.cancelled).toBe(true);
      expect(history?.entries.filter((entry) => entry.kind === "agent")).toHaveLength(3);
      expect(history?.entries.filter((entry) => entry.kind === "agent").every((entry) => entry.status === "pending")).toBe(true);
      expect(history?.reservations.activeWorkers).toBe(0);
      await closeHost(host);
    },
    90_000,
  );

  it(
    "runs two simultaneous runs sharing one home under the combined home worker budget",
    async () => {
      const fixture = makeFixture({ limits: { maxWorkersPerHome: 6 } });
      const fake = createFakeHcPort({ outcomes: ["running"] });
      const host = await openHost(fixture, fake, { enforceReadOnly: true });
      const [first, second] = await Promise.all([
        host.admit(admitRequest(fixture, "p12-sim-a", parallelSource(3), { items: ["a", "b", "c"] })),
        host.admit(admitRequest(fixture, "p12-sim-b", parallelSource(3), { items: ["a", "b", "c"] })),
      ]);
      await waitUntil(() => fake.launches.length === 6, "six simultaneous launches");
      for (const runId of [first.runId, second.runId]) {
        const history = await host.getHistory(runId);
        expect(history?.reservations.activeWorkers).toBe(3);
      }
      for (const record of fake.launches) {
        fake.releaseTerminal(record.address, { text: frame({ tag: "ok" }) });
      }
      const firstState = await waitForTerminal(host, first.runId);
      const secondState = await waitForTerminal(host, second.runId);
      expect(firstState.status).toBe("completed");
      expect(secondState.status).toBe("completed");
      for (const state of [firstState, secondState]) {
        expect((state.result?.value as { results: unknown[] }).results).toHaveLength(3);
      }
      expect(fake.launches).toHaveLength(6);
      for (const runId of [first.runId, second.runId]) {
        const history = await host.getHistory(runId);
        expect(history?.reservations.activeWorkers).toBe(0);
        expect(history?.reservations.operations).toBe(4);
        expect(history?.reservations.workers).toBe(3);
      }
      await closeHost(host);
    },
    90_000,
  );

  it(
    "refuses isolated-worktree parallel work on a shared checkout before any launch",
    async () => {
      const fixture = makeFixture({
        workers: { trust: "trusted", write: "isolated-worktree" },
      });
      const fake = createFakeHcPort({ outcomes: [], successText: frame({ tag: "ok" }) });
      const host = await openHost(fixture, fake, { enforceReadOnly: true });
      const admitted = await host.admit(
        admitRequest(fixture, "p12-isolated", parallelSource(1), { items: ["a"] }),
      );
      const state = await waitForTerminal(host, admitted.runId);
      expect(state.status).toBe("suspended");
      expect(state.suspensionReason).toContain("write_mode_unsupported");
      expect(fake.launches).toHaveLength(0);
      expect((await host.getHistory(admitted.runId))?.entries).toHaveLength(0);
      await closeHost(host);
    },
    90_000,
  );

  it(
    "recovers an owner SIGKILL at 3 active workers without duplicate reservations or a fourth launch",
    async () => {
      const fixture = makeFixture();
      const sourceFile = join(fixture.base, "parallel.ts");
      writeFileSync(sourceFile, parallelSource(3), { mode: 0o600 });
      const fakeDir = join(fixture.base, "fake-hc");
      const ledgerPath = join(fixture.base, "parallel-launches.jsonl");
      mkdirSync(fakeDir, { recursive: true, mode: 0o700 });
      const bootstrapPath = join(fixture.base, "owner-bootstrap.mjs");
      writeFileSync(
        bootstrapPath,
        [
          `import { V2Host } from ${JSON.stringify(hostModuleUrl)};`,
          `import { createHcWorkerAdapter } from ${JSON.stringify(hcAdapterModuleUrl)};`,
          `import { createFakeHcPort } from ${JSON.stringify(fakeHcModuleUrl)};`,
          `import { createHash } from "node:crypto";`,
          `import { readFileSync } from "node:fs";`,
          "function arg(name) {",
          "  const index = process.argv.indexOf(name);",
          "  return index === -1 ? undefined : process.argv[index + 1];",
          "}",
          "const send = (message) => { if (typeof process.send === 'function') process.send(message); };",
          "const home = arg('--home');",
          "const cwd = arg('--cwd');",
          "const requestId = arg('--request-id');",
          "const sourceFile = arg('--source');",
          "const fakeDir = arg('--fake-dir');",
          "const ledgerPath = arg('--ledger');",
          "const mkframe = (body) => {",
          "  const bytes = Buffer.from(body, 'utf8');",
          "  const digest = createHash('sha256').update(bytes).digest('hex');",
          "  return 'ARGOS_V2_RESULT_BEGIN bytes=' + String(bytes.length) + ' sha256=' + digest + '\\n' + body + '\\nARGOS_V2_RESULT_END\\n';",
          "};",
          "const fake = createFakeHcPort({",
          "  statePath: fakeDir,",
          "  ledgerPath,",
          "  templates: ['claude'],",
          "  outcomes: ['running'],",
          "  successText: mkframe(JSON.stringify({ tag: 'loaded' })),",
          "  onCreated: async (record) => {",
          "    send({ kind: 'v2.parallel.barrier', name: 'remote-created', address: record.address, index: record.index, runId: undefined });",
          "  },",
          "});",
          "const base = createHcWorkerAdapter({ port: fake, templates: [{ name: 'claude', description: 'claude', command: 'claude', error: null }] });",
          "const statusSeen = new Set();",
          "const adapter = {",
          "  ...base,",
          "  capabilities: { ...base.capabilities, enforcesReadOnly: true },",
          "  async status(request, handle) {",
          "    if (!statusSeen.has(request.operationKey)) {",
          "      statusSeen.add(request.operationKey);",
          "      send({ kind: 'v2.parallel.barrier', name: 'status', operationKey: request.operationKey, branchPath: request.branchPath });",
          "    }",
          "    return await base.status(request, handle);",
          "  },",
          "};",
          "const host = await V2Host.open({ home, authenticate: () => undefined, adapters: { hc: adapter }, workerPollMs: 10 });",
          "const source = readFileSync(sourceFile, 'utf8');",
          "const admitted = await host.admit({ requestId, source, cwd, input: { items: ['a', 'b', 'c', 'd'] } });",
          "const runId = admitted.runId;",
          "send({ kind: 'v2.parallel.admitted', runId });",
          "let doneSent = false;",
          "async function pollDone() {",
          "  if (!doneSent) {",
          "    const state = await host.getRunState(runId);",
          "    if (state !== undefined && (state.status === 'completed' || state.status === 'failed' || state.status === 'suspended' || state.status === 'cancelled')) {",
          "      doneSent = true;",
          "      send({ kind: 'v2.parallel.done', runId, status: state.status, state });",
          "      return;",
          "    }",
          "  }",
          "  setTimeout(() => { void pollDone(); }, 20);",
          "}",
          "void pollDone();",
          "process.on('message', async (raw) => {",
          "  if (typeof raw !== 'object' || raw === null) return;",
          "  const message = raw;",
          "  if (message.kind === 'v2.parallel.snapshot') {",
          "    try {",
          "      const history = await host.getHistory(runId);",
          "      const state = await host.getRunState(runId);",
          "      send({",
          "        kind: 'v2.parallel.snapshot',",
          "        id: message.id,",
          "        runId,",
          "        state: state ?? null,",
          "        snapshot: history === undefined ? null : {",
          "          status: history.status,",
          "          reservations: history.reservations,",
          "          entries: history.entries.map((entry) => ({",
          "            key: entry.key, branchPath: entry.branchPath, kind: entry.kind, status: entry.status,",
          "            attempt: entry.attempt, attempts: entry.attempts, launchIds: entry.launchIds,",
          "          })),",
          "          attempts: history.workerAttempts.map((attempt) => ({",
          "            launchId: attempt.launchId, operationKey: attempt.operationKey, attempt: attempt.attempt,",
          "            phase: attempt.phase, crossed: attempt.crossed, cleanup: attempt.cleanup,",
          "          })),",
          "          unresolved: history.unresolvedWorkers.length,",
          "        },",
          "      });",
          "    } catch (error) {",
          "      send({ kind: 'v2.parallel.error', id: message.id, error: error && error.code ? error.code : 'error' });",
          "    }",
          "    return;",
          "  }",
          "  if (message.kind === 'v2.parallel.release') {",
          "    fake.releaseTerminal(message.address, { text: mkframe(JSON.stringify(message.value)) });",
          "    send({ kind: 'v2.parallel.released', id: message.id, address: message.address });",
          "    return;",
          "  }",
          "  if (message.kind === 'v2.parallel.stop') {",
          "    await host.close();",
          "    send({ kind: 'v2.parallel.stopped', id: message.id });",
          "    setTimeout(() => process.exit(0), 10);",
          "  }",
          "});",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );

      const env: NodeJS.ProcessEnv = {
        HOME: fixture.base,
        TMPDIR: tmpdir(),
        PATH: process.env["PATH"] ?? "",
        LANG: "C",
        LC_ALL: "C",
        TZ: "UTC",
        NODE_NO_WARNINGS: "1",
      };
      interface OwnerMessage {
        readonly kind: string;
        readonly name?: string;
        readonly address?: string;
        readonly index?: number;
        readonly runId?: string;
        readonly id?: string;
        readonly operationKey?: string;
        readonly branchPath?: string;
        readonly error?: string;
        readonly state?: unknown;
        readonly snapshot?: unknown;
      }
      function spawnOwner(): {
        child: ChildProcess;
        waitFor(predicate: (message: OwnerMessage) => boolean, label: string, timeoutMs?: number): Promise<OwnerMessage>;
        send(message: Record<string, unknown>): void;
        killAndWait(): Promise<void>;
        exit: Promise<{ code: number | null; signal: string | null }>;
      } {
        const child = spawn(
          process.execPath,
          [
            bootstrapPath,
            "--home",
            fixture.home,
            "--cwd",
            fixture.project,
            "--request-id",
            "p12-restart-capacity",
            "--source",
            sourceFile,
            "--fake-dir",
            fakeDir,
            "--ledger",
            ledgerPath,
          ],
          { stdio: ["ignore", "pipe", "pipe", "ipc"], env },
        );
        children.add(child);
        const messages: OwnerMessage[] = [];
        let stderr = "";
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        const waiters = new Set<{
          predicate: (message: OwnerMessage) => boolean;
          resolve: (message: OwnerMessage) => void;
          reject: (error: Error) => void;
          timer: ReturnType<typeof setTimeout>;
        }>();
        let resolveExit: ((value: { code: number | null; signal: string | null }) => void) | undefined;
        const exit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
          resolveExit = resolve;
        });
        child.on("message", (raw: unknown) => {
          if (typeof raw !== "object" || raw === null) return;
          const message = raw as OwnerMessage;
          messages.push(message);
          for (const waiter of waiters) {
            if (waiter.predicate(message)) {
              clearTimeout(waiter.timer);
              waiters.delete(waiter);
              waiter.resolve(message);
            }
          }
        });
        child.on("exit", (code, signal) => {
          children.delete(child);
          for (const waiter of waiters) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error(`owner exited early (${String(code)}/${String(signal)}): ${stderr}`));
          }
          waiters.clear();
          resolveExit?.({ code, signal });
        });
        return {
          child,
          exit,
          send(message) {
            child.send(message);
          },
          waitFor(predicate, label, timeoutMs = 30_000) {
            const existing = messages.find(predicate);
            if (existing !== undefined) return Promise.resolve(existing);
            return new Promise<OwnerMessage>((resolve, reject) => {
              const timer = setTimeout(() => {
                waiters.delete(waiter);
                reject(new Error(`timed out waiting for ${label}; stderr=${stderr}`));
              }, timeoutMs);
              const waiter = {
                predicate,
                resolve,
                reject,
                timer,
              };
              waiters.add(waiter);
            });
          },
          async killAndWait() {
            killChild(child);
            await exit;
          },
        };
      }
      let requestCounter = 0;
      async function snapshot(owner: ReturnType<typeof spawnOwner>) {
        requestCounter += 1;
        const id = `snap-${String(requestCounter)}`;
        owner.send({ kind: "v2.parallel.snapshot", id });
        const message = await owner.waitFor(
          (candidate) => candidate.kind === "v2.parallel.snapshot" && candidate.id === id,
          `snapshot ${id}`,
        );
        if (message.error !== undefined) throw new Error(`snapshot failed: ${message.error}`);
        return message as {
          readonly snapshot: {
            readonly status: string;
            readonly reservations: { readonly operations: number; readonly workers: number; readonly attempts: number; readonly activeWorkers: number };
            readonly entries: Array<{ readonly key: string; readonly branchPath: string; readonly kind: string; readonly status: string; readonly attempt: number; readonly attempts: number; readonly launchIds: string[] }>;
            readonly attempts: Array<{ readonly launchId: string; readonly operationKey: string; readonly attempt: number; readonly phase: string; readonly crossed: boolean; readonly cleanup: string }>;
            readonly unresolved: number;
          } | null;
          readonly state: { readonly status: string; readonly result: { readonly value: unknown } | null } | null;
        };
      }

      // Owner 1: kill at the named barrier after the third remote terminal is durably created.
      const owner1 = spawnOwner();
      const firstBarriers = await Promise.all([
        owner1.waitFor((m) => m.kind === "v2.parallel.barrier" && m.name === "remote-created", "launch 1", 60_000),
        owner1.waitFor((m) => m.kind === "v2.parallel.barrier" && m.name === "remote-created" && m.index === 1, "launch 2", 60_000),
        owner1.waitFor((m) => m.kind === "v2.parallel.barrier" && m.name === "remote-created" && m.index === 2, "launch 3", 60_000),
      ]);
      expect(firstBarriers.map((entry) => entry.index)).toEqual([0, 1, 2]);
      await owner1.killAndWait();
      expect(ledgerRecords(fixture.base)).toHaveLength(3);

      // Owner 2: reopen the same home, recover the 3 live reservations and adopt the terminals.
      const owner2 = spawnOwner();
      const admitted2 = await owner2.waitFor((m) => m.kind === "v2.parallel.admitted", "owner2 admitted", 60_000);
      const runId = admitted2.runId as string;
      expect(typeof runId).toBe("string");
      await Promise.all([
        owner2.waitFor((m) => m.kind === "v2.parallel.barrier" && m.name === "status" && m.branchPath === "0.0", "recovered status 1", 60_000),
        owner2.waitFor((m) => m.kind === "v2.parallel.barrier" && m.name === "status" && m.branchPath === "0.1", "recovered status 2", 60_000),
        owner2.waitFor((m) => m.kind === "v2.parallel.barrier" && m.name === "status" && m.branchPath === "0.2", "recovered status 3", 60_000),
      ]);
      let recovered = await snapshot(owner2);
      expect(recovered.snapshot?.reservations.activeWorkers).toBe(3);
      expect(ledgerRecords(fixture.base)).toHaveLength(3);
      expect(recovered.snapshot?.entries.filter((entry) => entry.kind === "agent")).toHaveLength(3);
      expect(recovered.snapshot?.entries.filter((entry) => entry.kind === "agent").every((entry) => entry.status === "pending")).toBe(true);
      expect(recovered.snapshot?.attempts.every((attempt) => attempt.attempt === 1)).toBe(true);

      // Release the first terminal: exactly one slot frees and the fourth branch launches once.
      const records = ledgerRecords(fixture.base);
      const firstAddress = records[0]?.["address"] as string;
      requestCounter += 1;
      const releaseId = `rel-${String(requestCounter)}`;
      owner2.send({
        kind: "v2.parallel.release",
        id: releaseId,
        address: firstAddress,
        value: { tag: "0" },
      });
      await owner2.waitFor(
        (m) => m.kind === "v2.parallel.released" && m.id === releaseId,
        "release 0 ack",
      );
      const fourth = await owner2.waitFor(
        (m) => m.kind === "v2.parallel.barrier" && m.name === "remote-created" && m.index === 3,
        "fourth launch after release",
        60_000,
      );
      expect(fourth.index).toBe(3);
      expect(ledgerRecords(fixture.base)).toHaveLength(4);
      await waitUntil(async () => {
        const state = await snapshot(owner2);
        recovered = state;
        return (
          state.snapshot?.entries.filter((entry) => entry.kind === "agent").length === 4 &&
          state.snapshot.reservations.activeWorkers === 3
        );
      }, "fourth branch reservation at capacity");
      expect(recovered.snapshot?.reservations.activeWorkers).toBe(3);
      expect(recovered.snapshot?.attempts.filter((attempt) => attempt.launchId.endsWith("#1")).length).toBe(4);

      // Release the remaining terminals; all four branches complete with input-ordered results.
      const remaining = ledgerRecords(fixture.base).slice(1);
      for (const record of remaining) {
        requestCounter += 1;
        const id = `rel-${String(requestCounter)}`;
        const index = record["index"] as number;
        owner2.send({
          kind: "v2.parallel.release",
          id,
          address: record["address"],
          value: { tag: String(index) },
        });
        await owner2.waitFor((m) => m.kind === "v2.parallel.released" && m.id === id, `release ${String(index)}`);
      }
      const done = await owner2.waitFor(
        (m) => m.kind === "v2.parallel.done" && m.runId === runId,
        "owner2 completed run",
        60_000,
      );
      expect(done.state).toMatchObject({
        status: "completed",
        result: { value: { results: [{ tag: "0" }, { tag: "1" }, { tag: "2" }, { tag: "3" }] } },
      });
      const finalSnapshot = await snapshot(owner2);
      expect(finalSnapshot.snapshot?.reservations).toEqual({
        operations: 5,
        workers: 4,
        attempts: 4,
        activeWorkers: 0,
      });
      expect(ledgerRecords(fixture.base)).toHaveLength(4);
      const launchIds = finalSnapshot.snapshot?.attempts.map((attempt) => attempt.launchId) ?? [];
      expect(new Set(launchIds).size).toBe(4);
      requestCounter += 1;
      const stopId = `stop-${String(requestCounter)}`;
      owner2.send({ kind: "v2.parallel.stop", id: stopId });
      await owner2.waitFor((m) => m.kind === "v2.parallel.stopped" && m.id === stopId, "owner2 stopped");
      await owner2.exit;
    },
    180_000,
  );

  it(
    "keeps branch-local async continuation identity across nested parallel reverse settlement and rejects bracket-selected capture mutation",
    async () => {
      const branchSource = [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({",
        "  input: z.object({}),",
        "  async run(ctx) {",
        "    const rows = await ctx.parallel(['a', 'b'], async area => {",
        "      const first = await ctx.agent({ role: 'worker', prompt: `${area}:1`, output: z.object({ tag: z.string() }) });",
        "      const second = await ctx.agent({ role: 'worker', prompt: `${area}:2:${first.tag}`, output: z.object({ tag: z.string() }) });",
        "      const checks = await ctx.parallel(['x', 'y'], async check => {",
        "        return ctx.agent({ role: 'worker', prompt: `${area}:${check}`, output: z.object({ tag: z.string() }) });",
        "      }, { concurrency: 2 });",
        "      const after = await ctx.agent({ role: 'worker', prompt: `${area}:after:${second.tag}`, output: z.object({ tag: z.string() }) });",
        "      return { area, first, second, checks, after };",
        "    }, { concurrency: 2 });",
        "    const final = await ctx.agent({ role: 'worker', prompt: `final:${rows.map(row => row.after.tag).join(',')}`, output: z.object({ tag: z.string() }) });",
        "    return { rows, final };",
        "  },",
        "});",
        "",
      ].join("\n");
      const fixture = makeFixture();
      const fake = createFakeHcPort({ outcomes: ["running"] });
      const host = await openHost(fixture, fake, { enforceReadOnly: true });
      const admitted = await host.admit(admitRequest(fixture, "p12-branch-identity", branchSource, {}));
      const released = new Set<string>();
      await waitUntil(async () => {
        const state = await host.getRunState(admitted.runId);
        if (state?.status === "completed" || state?.status === "failed") return true;
        const pending = fake.launches.filter((record) => !released.has(record.address));
        for (const record of pending.reverse()) {
          fake.releaseTerminal(record.address, { text: frame({ tag: "ok" }) });
          released.add(record.address);
        }
        return false;
      }, "reverse-settled nested branch run", 60_000);
      const state = await waitForTerminal(host, admitted.runId);
      expect(state.status).toBe("completed");
      expect(state.result?.value).toEqual({
        rows: [
          {
            area: "a",
            first: { tag: "ok" },
            second: { tag: "ok" },
            checks: [{ tag: "ok" }, { tag: "ok" }],
            after: { tag: "ok" },
          },
          {
            area: "b",
            first: { tag: "ok" },
            second: { tag: "ok" },
            checks: [{ tag: "ok" }, { tag: "ok" }],
            after: { tag: "ok" },
          },
        ],
        final: { tag: "ok" },
      });
      expect(fake.launches).toHaveLength(11);
      const history = await host.getHistory(admitted.runId);
      const keys = history?.entries.map((entry) => `${entry.branchPath}:${String(entry.ordinal)}`).sort();
      expect(keys).toEqual(
        [
          ":0",
          ":1",
          "0.0:0",
          "0.0:1",
          "0.0:2",
          "0.0:3",
          "0.0/2.0:0",
          "0.0/2.1:0",
          "0.1:0",
          "0.1:1",
          "0.1:2",
          "0.1:3",
          "0.1/2.0:0",
          "0.1/2.1:0",
        ].sort(),
      );
      await closeHost(host);

      const bracketSource = [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({",
        "  input: z.object({ items: z.array(z.string()) }),",
        "  async run(ctx, { items }) {",
        "    const results = await ctx.parallel(items, async item => {",
        "      items['push']('leak');",
        "      return ctx.agent({ role: 'worker', prompt: item, output: z.object({ tag: z.string() }) });",
        "    }, { concurrency: 2 });",
        "    return { items, results };",
        "  },",
        "});",
        "",
      ].join("\n");
      const secondFixture = makeFixture();
      const secondFake = createFakeHcPort({ outcomes: [], successText: frame({ tag: "ok" }) });
      const secondHost = await openHost(secondFixture, secondFake, { enforceReadOnly: true });
      await expectReject(
        secondHost.admit(
          admitRequest(secondFixture, "p12-bracket-mutation", bracketSource, { items: ["a", "b"] }),
        ),
        "shared_mutation",
      );
      expect(secondFake.launches).toHaveLength(0);
      expect((await secondHost.inspectCounts()).tasks.total).toBe(0);
      await closeHost(secondHost);
    },
    180_000,
  );
});

async function flushCleanup(fake: ReturnType<typeof createFakeHcPort>): Promise<void> {
  await waitUntil(() => fake.terminals().length === 0, "worker terminal cleanup");
}
