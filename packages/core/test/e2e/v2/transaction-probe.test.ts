/**
 * Argos v2 Phase 2 E2E feasibility probe: atomic task and history commits.
 *
 * Runs only through the separate E2E project:
 *   npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/transaction-probe.test.ts
 *
 * Every scenario uses a fresh file-backed SQLite database under an isolated temporary home. No v1
 * state, token, database or real credential is read or written. Owner processes are killed at named
 * IPC barriers (never after a delay) and every child/temp fixture is cleaned up.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  AssistantEntry,
  Harness,
  NestedCallDoc,
  ToolTask,
  createRegistry,
  defineExtension,
  type CommitChange,
  type CommitPublication,
  type Report,
  type TaskId,
  type TaskRecord,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import {
  createNamedBarriers,
  spawnOwnerProcess,
  type OwnerProcess,
} from "./probes/barrier.js";
import {
  CHILD_TASK_NAME,
  OWNER_SCENARIOS,
  PROBE_FAILURE_CODE,
  PROBE_SUCCESS_VALUE,
  ROOT_TASK_NAME,
  canonicalDigest,
  createProbeStubModels,
  isProbeError,
  openProbeHost,
  operationKeyFor,
  ownerBarrierName,
  probeAdmitInput,
  type AdmitInput,
  type OwnerScenario,
  type ProbeCounts,
  type ProbeHost,
  type ProbeHostOptions,
  type ProbeOutcomeKind,
} from "./probes/transaction-host.js";

const CONTEXT = BACKGROUND_CONTEXT;
const transactionHostPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "probes",
  "transaction-host.ts",
);

const tempHomes: string[] = [];
const openHosts = new Set<ProbeHost>();
const owners = new Set<OwnerProcess>();

function makeTempHome(prefix = "argos-v2-tx-"): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  tempHomes.push(directory);
  return directory;
}

async function openHost(
  home: string,
  options: Omit<ProbeHostOptions, "home"> = {},
): Promise<ProbeHost> {
  const host = await openProbeHost({ home, ...options });
  openHosts.add(host);
  return host;
}

async function closeHost(host: ProbeHost): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

function ownerEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    TMPDIR: tmpdir(),
    PATH: process.env["PATH"] ?? "",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    NODE_NO_WARNINGS: "1",
  };
}

function spawnOwner(scenario: OwnerScenario, outcome: ProbeOutcomeKind, home: string): OwnerProcess {
  const owner = spawnOwnerProcess({
    entryPath: transactionHostPath,
    args: ["--scenario", scenario, "--outcome", outcome, "--home", home],
    env: ownerEnvironment(home),
  });
  owners.add(owner);
  return owner;
}

afterEach(async () => {
  for (const host of [...openHosts]) {
    try {
      await host.close();
    } catch {
      // A failed assertion can leave a host open; the temp tree is removed below.
    }
  }
  openHosts.clear();
  for (const owner of [...owners]) {
    try {
      await owner.killOwner();
    } catch {
      // Already exited.
    }
  }
  owners.clear();
  while (tempHomes.length > 0) {
    const directory = tempHomes.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

const ZERO_RESERVATIONS = { operations: 0, workers: 0, attempts: 0, activeWorkers: 0 };

function expectSettledCounts(
  counts: ProbeCounts,
  input: AdmitInput,
  outcome: ProbeOutcomeKind,
): void {
  const key = operationKeyFor(
    input.runId,
    input.operation.branchPath,
    input.operation.ordinal,
  );
  expect(counts.effectsPresent).toBe(true);
  expect(counts.runId).toBe(input.runId);
  expect(counts.status).toBe(outcome === "success" ? "settled" : "failed");
  expect(counts.totalTasks).toBe(2);
  expect(counts.rootTasks).toBe(1);
  expect(counts.childTasks).toBe(1);
  expect(counts.rootTaskIds).toHaveLength(1);
  expect(counts.childTaskIds).toHaveLength(1);
  expect(counts.liveTasks).toBe(0);
  expect(counts.orphanChildTasks).toBe(0);
  expect(counts.childrenWithoutIntent).toBe(0);
  expect(counts.intentsWithoutChild).toBe(0);
  expect(counts.receipts).toBe(1);
  expect(counts.receiptKeys).toEqual([input.requestId]);
  expect(counts.intents).toBe(1);
  expect(counts.intentKeys).toEqual([key]);
  expect(counts.operations).toHaveLength(1);
  const operation = counts.operations[0];
  expect(operation).toBeDefined();
  if (operation === undefined) return;
  expect(operation.key).toBe(key);
  expect(operation.branchPath).toBe(input.operation.branchPath);
  expect(operation.ordinal).toBe(input.operation.ordinal);
  expect(operation.argDigest).toBe(input.operation.argDigest);
  expect(operation.childTaskId).toBe(counts.childTaskIds[0]);
  expect(operation.outcome).toBe(outcome === "success" ? "success" : "failure");
  expect(operation.status).toBe(outcome === "success" ? "settled" : "failed");
  if (outcome === "success") {
    expect(operation.result).toBe(PROBE_SUCCESS_VALUE);
    expect(operation.failure).toBeNull();
    expect(counts.result).toEqual({ kind: "success", value: PROBE_SUCCESS_VALUE });
    expect(counts.rootOutcomeStatus).toBe("completed");
    expect(counts.rootOutcomeResult).toEqual({ kind: "success", value: PROBE_SUCCESS_VALUE });
    expect(counts.rootOutcomeError).toBeNull();
  } else {
    expect(operation.result).toBeNull();
    expect(operation.failure).toEqual({
      code: PROBE_FAILURE_CODE,
      message: PROBE_FAILURE_CODE,
    });
    expect(counts.result).toEqual({
      kind: "failure",
      code: PROBE_FAILURE_CODE,
      message: PROBE_FAILURE_CODE,
    });
    expect(counts.rootOutcomeStatus).toBe("failed");
    expect(counts.rootOutcomeResult).toBeNull();
    expect(counts.rootOutcomeError).toBe(PROBE_FAILURE_CODE);
  }
  expect(counts.reservations).toEqual({
    operations: 1,
    workers: 1,
    attempts: 1,
    activeWorkers: 0,
  });
  expect(counts.events).toBe(3);
  expect(counts.cursors).toEqual([1, 2, 3]);
  expect(counts.eventTypes).toEqual(["run_admitted", "dispatch_intent", "settlement"]);
  expect(counts.cursor).toBe(3);
  expect(counts.fenceCancelled).toBe(false);

  const root = counts.taskSummaries.find((task) => task.kind === ROOT_TASK_NAME);
  const child = counts.taskSummaries.find((task) => task.kind === CHILD_TASK_NAME);
  expect(root).toBeDefined();
  expect(child).toBeDefined();
  if (root !== undefined) {
    expect(root.owner).toBeNull();
    expect(root.status).toBe("terminal");
    expect(root.outcomeStatus).toBe(outcome === "success" ? "completed" : "failed");
    expect(root.outcomeError).toBe(outcome === "success" ? null : PROBE_FAILURE_CODE);
  }
  if (child !== undefined) {
    expect(child.owner).toBe(counts.rootTaskIds[0]);
    expect(child.status).toBe("terminal");
    expect(child.outcomeStatus).toBe(outcome === "success" ? "completed" : "failed");
    expect(child.outcomeError).toBe(outcome === "success" ? null : PROBE_FAILURE_CODE);
  }
}

function expectCountsZero(counts: ProbeCounts): void {
  expect(counts.effectsPresent).toBe(false);
  expect(counts.totalTasks).toBe(0);
  expect(counts.rootTasks).toBe(0);
  expect(counts.childTasks).toBe(0);
  expect(counts.liveTasks).toBe(0);
  expect(counts.receipts).toBe(0);
  expect(counts.receiptKeys).toEqual([]);
  expect(counts.intents).toBe(0);
  expect(counts.intentKeys).toEqual([]);
  expect(counts.operations).toEqual([]);
  expect(counts.reservations).toEqual(ZERO_RESERVATIONS);
  expect(counts.events).toBe(0);
  expect(counts.cursors).toEqual([]);
  expect(counts.eventTypes).toEqual([]);
  expect(counts.cursor).toBe(0);
  expect(counts.status).toBeNull();
  expect(counts.result).toBeNull();
  expect(counts.fenceCancelled).toBe(false);
}

function changesOf(pub: CommitPublication, type: CommitChange["type"]): CommitChange[] {
  return pub.changes.filter((change) => change.type === type);
}

function taskChange(pub: CommitPublication, taskId: number): Extract<CommitChange, { type: "task" }> | undefined {
  return pub.changes.find(
    (change): change is Extract<CommitChange, { type: "task" }> =>
      change.type === "task" && change.value.id === taskId,
  );
}

type DocumentChange = Extract<CommitChange, { type: "document"; kind: "change" }>;

function docChange(
  pub: CommitPublication,
  kind: string,
  predicate: (change: DocumentChange) => boolean = () => true,
): DocumentChange | undefined {
  return pub.changes.find(
    (change): change is DocumentChange =>
      change.type === "document" &&
      change.kind === "change" &&
      change.record.kind === kind &&
      predicate(change),
  );
}

describe("v2 Phase 2 atomic task and history commits", () => {
  it("admits run, root task, and receipt together and rejects conflicting or repeated requests", async () => {
    const home = makeTempHome();
    const host = await openHost(home);
    const input = probeAdmitInput("admission", "success");

    const first = await host.admit(input);
    expect(first).toEqual({
      runId: input.runId,
      rootTaskId: expect.any(String),
      created: true,
    });

    const admitted = await host.count({
      runId: input.runId,
      requestIds: [input.requestId],
    });
    expect(admitted.effectsPresent).toBe(true);
    expect(admitted.totalTasks).toBe(1);
    expect(admitted.rootTasks).toBe(1);
    expect(admitted.childTasks).toBe(0);
    expect(admitted.liveTasks).toBe(1);
    expect(admitted.receipts).toBe(1);
    expect(admitted.intents).toBe(0);
    expect(admitted.reservations).toEqual(ZERO_RESERVATIONS);
    expect(admitted.events).toBe(1);
    expect(admitted.cursors).toEqual([1]);
    expect(admitted.eventTypes).toEqual(["run_admitted"]);
    expect(admitted.cursor).toBe(1);
    expect(admitted.status).toBe("admitted");
    expect(admitted.result).toBeNull();
    expect(admitted.rootOutcomeStatus).toBeNull();
    expect(admitted.taskSummaries[0]).toMatchObject({
      kind: ROOT_TASK_NAME,
      owner: null,
      status: "pending",
      phase: "dispatch",
    });

    const repeated = await host.admit(input);
    expect(repeated).toEqual({
      runId: first.runId,
      rootTaskId: first.rootTaskId,
      created: false,
    });
    const afterRepeat = await host.count({
      runId: input.runId,
      requestIds: [input.requestId],
    });
    expect(afterRepeat.totalTasks).toBe(1);
    expect(afterRepeat.receipts).toBe(1);
    expect(afterRepeat.events).toBe(1);

    const conflicting: AdmitInput = {
      ...input,
      runId: "run-conflict-alternate",
      payload: { ...(input.payload as Record<string, JsonValue>), changed: true },
    };
    let conflictError: unknown;
    try {
      await host.admit(conflicting);
    } catch (error) {
      conflictError = error;
    }
    expect(isProbeError(conflictError)).toBe(true);
    if (isProbeError(conflictError)) expect(conflictError.code).toBe("request_conflict");
    const afterConflict = await host.count({
      runId: input.runId,
      requestIds: [input.requestId, conflicting.requestId],
    });
    expect(afterConflict.totalTasks).toBe(1);
    expect(afterConflict.receipts).toBe(1);
    expect(afterConflict.events).toBe(1);
    expect(afterConflict.rootTaskIds).toEqual([first.rootTaskId]);
    const receipt = await host.snapshotReceipt(input.requestId);
    expect(receipt?.payloadDigest).toBe(canonicalDigest(input.payload));
    expect(receipt?.runId).toBe(input.runId);

    host.resume();
    const settled = await host.waitForTerminal(input.runId);
    expect(settled.outcomeStatus).toBe("completed");
    await closeHost(host);

    const reopened = await openHost(home);
    expectSettledCounts(
      await reopened.count({ runId: input.runId, requestIds: [input.requestId] }),
      input,
      "success",
    );
    await closeHost(reopened);
    console.info("[v2-probe] admission group: one task + one receipt + one event after reopen");
  });

  it("serializes concurrent duplicate admissions to one run and receipt", async () => {
    const home = makeTempHome();
    const host = await openHost(home);
    const input = probeAdmitInput("duplicate-concurrent", "success");
    const [left, right] = await Promise.all([host.admit(input), host.admit(input)]);
    expect(left.runId).toBe(right.runId);
    expect(left.rootTaskId).toBe(right.rootTaskId);
    expect([left.created, right.created].sort()).toEqual([false, true]);
    const counts = await host.count({ runId: input.runId, requestIds: [input.requestId] });
    expect(counts.totalTasks).toBe(1);
    expect(counts.receipts).toBe(1);
    expect(counts.events).toBe(1);
    await closeHost(host);
  });

  it("proves success and stable failure transaction groups with one history and cursor", async () => {
    for (const outcome of ["success", "failure"] as const) {
      const home = makeTempHome();
      const host = await openHost(home);
      const input = probeAdmitInput("settlement", outcome);
      const publications: CommitPublication[] = [];
      let admittedRootId: number | undefined;
      let resolveTerminal: (() => void) | undefined;
      const terminalPromise = new Promise<void>((resolve) => {
        resolveTerminal = resolve;
      });
      const terminalObservation = host.harness.observeCommits({
        advance(publication) {
          publications.push(publication);
          if (
            admittedRootId !== undefined &&
            publication.changes.some(
              (change) =>
                change.type === "task" &&
                change.value.id === admittedRootId &&
                change.value.state.status === "terminal",
            )
          ) {
            resolveTerminal?.();
          }
        },
        end() {
          // Session closes at the end of the test.
        },
      });
      const admitted = await host.admit(input);
      admittedRootId = Number(admitted.rootTaskId);
      host.resume();
      await host.waitForTerminal(input.runId);
      await terminalPromise;
      terminalObservation.detach();

      const documentKinds = new Set(
        publications.flatMap((publication) =>
          publication.changes
            .filter(
              (change): change is DocumentChange =>
                change.type === "document" && change.kind === "change",
            )
            .map((change) => change.record.kind),
        ),
      );
      expect([...documentKinds].sort()).toEqual([
        "argos.v2.probe.effects",
        "argos.v2.probe.receipts",
      ]);

      const rootId = Number(admitted.rootTaskId);
      const rootKey = operationKeyFor(
        input.runId,
        input.operation.branchPath,
        input.operation.ordinal,
      );
      const admissionCommit = publications.find(
        (publication) =>
          taskChange(publication, rootId)?.value.kind === ROOT_TASK_NAME &&
          taskChange(publication, rootId)?.value.state.status === "pending",
      );
      expect(admissionCommit).toBeDefined();
      if (admissionCommit !== undefined) {
        expect(
          docChange(admissionCommit, "argos.v2.probe.receipts", (change) => {
            const value = change.value as { runId?: unknown };
            return value.runId === input.runId;
          }),
        ).toBeDefined();
        expect(docChange(admissionCommit, "argos.v2.probe.effects")).toBeDefined();
      }

      const dispatchCommit = publications.find((publication) => {
        const root = taskChange(publication, rootId);
        const effect = docChange(publication, "argos.v2.probe.effects");
        const childTask = changesOf(publication, "task").find(
          (change) => change.type === "task" && change.value.kind === CHILD_TASK_NAME,
        );
        if (root === undefined || effect === undefined || childTask === undefined) return false;
        if (root.value.state.status !== "waiting") return false;
        const checkpoint = root.value.state.checkpoint as {
          phase?: unknown;
          cursor?: unknown;
        };
        const value = effect.value as {
          cursor?: unknown;
          reservations?: unknown;
          intents?: unknown;
        };
        return (
          checkpoint.phase === "settle" &&
          checkpoint.cursor === 2 &&
          value.cursor === 2 &&
          Array.isArray(value.intents) &&
          value.intents.length === 1 &&
          value.reservations !== undefined
        );
      });
      expect(dispatchCommit, "dispatch group must be one commit").toBeDefined();

      const settlementCommit = publications.find((publication) => {
        const root = taskChange(publication, rootId);
        const effect = docChange(publication, "argos.v2.probe.effects");
        if (root === undefined || effect === undefined) return false;
        if (root.value.state.status !== "running") return false;
        const checkpoint = root.value.state.checkpoint as {
          phase?: unknown;
          cursor?: unknown;
        };
        const value = effect.value as {
          cursor?: unknown;
          result?: unknown;
          operations?: Array<{ status?: unknown }>;
          events?: Array<{ type?: unknown }>;
        };
        return (
          checkpoint.phase === "done" &&
          checkpoint.cursor === 3 &&
          value.cursor === 3 &&
          value.result !== null &&
          Array.isArray(value.operations) &&
          value.operations[0]?.status !== "intended" &&
          Array.isArray(value.events) &&
          value.events[value.events.length - 1]?.type === "settlement"
        );
      });
      expect(settlementCommit, "settlement group must be one commit").toBeDefined();

      const childTaskId = changesOf(
        dispatchCommit as CommitPublication,
        "task",
      ).find((change) => change.type === "task" && change.value.kind === CHILD_TASK_NAME);
      expect(childTaskId).toBeDefined();
      expect(
        docChange(dispatchCommit as CommitPublication, "argos.v2.probe.effects", (change) => {
          const value = change.value as { intents?: Array<{ key?: unknown }> };
          return value.intents?.[0]?.key === rootKey;
        }),
      ).toBeDefined();

      await closeHost(host);
      const reopened = await openHost(home);
      const counts = await reopened.count({ runId: input.runId, requestIds: [input.requestId] });
      expectSettledCounts(counts, input, outcome);
      await closeHost(reopened);
      console.info(`[v2-probe] settlement group outcome=${outcome} commits=${publications.length} events=${counts.events}`);
    }
  });

  it("injects an exception inside the admission commit and leaves no durable trace", async () => {
    const home = makeTempHome();
    const host = await openHost(home, { faults: { admission: true } });
    const input = probeAdmitInput("inject-admission", "success");
    let error: unknown;
    try {
      await host.admit(input);
    } catch (cause) {
      error = cause;
    }
    expect(isProbeError(error)).toBe(true);
    if (isProbeError(error)) expect(error.code).toBe("injected_commit");
    expect(host.faults.admission).toBe(false);
    expectCountsZero(await host.count({ runId: input.runId, requestIds: [input.requestId] }));
    await closeHost(host);

    const reopened = await openHost(home);
    expectCountsZero(await reopened.count({ runId: input.runId, requestIds: [input.requestId] }));
    const admitted = await reopened.admit(input);
    expect(admitted.created).toBe(true);
    reopened.resume();
    await reopened.waitForTerminal(input.runId);
    await closeHost(reopened);

    const final = await openHost(home);
    expectSettledCounts(
      await final.count({ runId: input.runId, requestIds: [input.requestId] }),
      input,
      "success",
    );
    await closeHost(final);
  });

  it("injects an exception inside the dispatch commit and retries it exactly once", async () => {
    const home = makeTempHome();
    const barrier = createNamedBarriers();
    const host = await openHost(home, {
      faults: { dispatch: true },
      hooks: {
        afterInjectedAbort: async (key) => {
          expect(key).toBe("dispatch");
          await barrier.arrive("after-injected-abort:dispatch");
        },
      },
    });
    const input = probeAdmitInput("inject-dispatch", "success");
    await host.admit(input);
    host.resume();
    await barrier.waitFor("after-injected-abort:dispatch");
    try {
      const during = await host.count({ runId: input.runId, requestIds: [input.requestId] });
      expect(during.effectsPresent).toBe(true);
      expect(during.totalTasks).toBe(1);
      expect(during.rootTasks).toBe(1);
      expect(during.childTasks).toBe(0);
      expect(during.receipts).toBe(1);
      expect(during.intents).toBe(0);
      expect(during.operations).toEqual([]);
      expect(during.reservations).toEqual(ZERO_RESERVATIONS);
      expect(during.events).toBe(1);
      expect(during.eventTypes).toEqual(["run_admitted"]);
      expect(during.cursor).toBe(1);
      expect(host.faults.dispatch).toBe(false);
    } finally {
      barrier.release("after-injected-abort:dispatch");
    }
    await host.waitForTerminal(input.runId);
    await closeHost(host);

    const reopened = await openHost(home);
    const counts = await reopened.count({ runId: input.runId, requestIds: [input.requestId] });
    expectSettledCounts(counts, input, "success");
    expect(counts.totalTasks).toBe(2);
    expect(counts.intents).toBe(1);
    expect(counts.events).toBe(3);
    await closeHost(reopened);
  });

  it("injects an exception inside the settlement commit and exposes no provisional result", async () => {
    for (const outcome of ["success", "failure"] as const) {
      const home = makeTempHome();
      const barrier = createNamedBarriers();
      const host = await openHost(home, {
        faults: { settlement: true },
        hooks: {
          afterInjectedAbort: async (key) => {
            expect(key).toBe("settlement");
            await barrier.arrive("after-injected-abort:settlement");
          },
        },
      });
      const input = probeAdmitInput("inject-settlement", outcome);
      await host.admit(input);
      host.resume();
      await barrier.waitFor("after-injected-abort:settlement");
      try {
        const during = await host.count({ runId: input.runId, requestIds: [input.requestId] });
        expect(during.effectsPresent).toBe(true);
        expect(during.totalTasks).toBe(2);
        expect(during.rootTasks).toBe(1);
        expect(during.childTasks).toBe(1);
        expect(during.receipts).toBe(1);
        expect(during.intents).toBe(1);
        expect(during.operations).toHaveLength(1);
        expect(during.operations[0]?.status).toBe("intended");
        expect(during.operations[0]?.result).toBeNull();
        expect(during.operations[0]?.failure).toBeNull();
        expect(during.reservations).toEqual({
          operations: 1,
          workers: 1,
          attempts: 1,
          activeWorkers: 1,
        });
        expect(during.events).toBe(2);
        expect(during.eventTypes).toEqual(["run_admitted", "dispatch_intent"]);
        expect(during.cursor).toBe(2);
        expect(during.result).toBeNull();
        expect(during.status).toBe("waiting");
        expect(host.faults.settlement).toBe(false);
      } finally {
        barrier.release("after-injected-abort:settlement");
      }
      await host.waitForTerminal(input.runId);
      await closeHost(host);

      const reopened = await openHost(home);
      const counts = await reopened.count({ runId: input.runId, requestIds: [input.requestId] });
      expectSettledCounts(counts, input, outcome);
      expect(counts.events).toBe(3);
      await closeHost(reopened);
      console.info(`[v2-probe] injected settlement abort outcome=${outcome} left no provisional result`);
    }
  });

  it("invalidates an uncommitted dispatch when a concurrent fence commits", async () => {
    const home = makeTempHome();
    const barrier = createNamedBarriers();
    const host = await openHost(home, {
      hooks: {
        beforeDispatchCommit: async () => {
          await barrier.arrive("before-dispatch-commit");
        },
      },
    });
    const input = probeAdmitInput("fence", "success");
    await host.admit(input);
    host.resume();
    await barrier.waitFor("before-dispatch-commit");
    try {
      await host.fenceRun(input.runId, 2_000);
      const fenced = await host.count({ runId: input.runId, requestIds: [input.requestId] });
      expect(fenced.fenceCancelled).toBe(true);
      expect(fenced.status).toBe("cancelled");
      expect(fenced.events).toBe(2);
      expect(fenced.eventTypes).toEqual(["run_admitted", "run_cancelled"]);
      expect(fenced.intents).toBe(0);
    } finally {
      barrier.release("before-dispatch-commit");
    }
    const settled = await host.waitForTerminal(input.runId);
    expect(settled.outcomeStatus).toBe("aborted");
    await closeHost(host);

    const reopened = await openHost(home);
    const counts = await reopened.count({ runId: input.runId, requestIds: [input.requestId] });
    expect(counts.effectsPresent).toBe(true);
    expect(counts.totalTasks).toBe(1);
    expect(counts.rootTasks).toBe(1);
    expect(counts.childTasks).toBe(0);
    expect(counts.liveTasks).toBe(0);
    expect(counts.orphanChildTasks).toBe(0);
    expect(counts.childrenWithoutIntent).toBe(0);
    expect(counts.intentsWithoutChild).toBe(0);
    expect(counts.receipts).toBe(1);
    expect(counts.intents).toBe(0);
    expect(counts.intentKeys).toEqual([]);
    expect(counts.operations).toEqual([]);
    expect(counts.reservations).toEqual(ZERO_RESERVATIONS);
    expect(counts.events).toBe(2);
    expect(counts.cursors).toEqual([1, 2]);
    expect(counts.eventTypes).toEqual(["run_admitted", "run_cancelled"]);
    expect(counts.cursor).toBe(2);
    expect(counts.status).toBe("cancelled");
    expect(counts.result).toBeNull();
    expect(counts.fenceCancelled).toBe(true);
    expect(counts.rootOutcomeStatus).toBe("aborted");
    expect(counts.rootOutcomeResult).toEqual({ cancelled: true });
    await closeHost(reopened);
  });

  for (const scenario of OWNER_SCENARIOS) {
    for (const outcome of ["success", "failure"] as const) {
      it(
        `keeps or drops the ${scenario} commit as one unit across SIGKILL (${outcome})`,
        async () => {
          const home = makeTempHome();
          const input = probeAdmitInput(scenario, outcome);
          const owner = spawnOwner(scenario, outcome, home);
          await owner.waitForBarrier(ownerBarrierName(scenario));
          const exited = await owner.killOwner();
          expect(exited.signal).toBe("SIGKILL");
          expect(owner.stderr()).not.toContain("[v2-probe-owner]");

          const host = await openHost(home);
          const before = await host.count({
            runId: input.runId,
            requestIds: [input.requestId],
          });

          switch (scenario) {
            case "admission-before-commit": {
              expectCountsZero(before);
              const admitted = await host.admit(input);
              expect(admitted.created).toBe(true);
              host.resume();
              await host.waitForTerminal(input.runId);
              break;
            }
            case "admission-after-commit": {
              expect(before.effectsPresent).toBe(true);
              expect(before.totalTasks).toBe(1);
              expect(before.rootTasks).toBe(1);
              expect(before.childTasks).toBe(0);
              expect(before.receipts).toBe(1);
              expect(before.events).toBe(1);
              expect(before.cursors).toEqual([1]);
              expect(before.eventTypes).toEqual(["run_admitted"]);
              expect(before.cursor).toBe(1);
              expect(before.intents).toBe(0);
              expect(before.reservations).toEqual(ZERO_RESERVATIONS);
              expect(before.status).toBe("admitted");
              expect(before.result).toBeNull();
              host.resume();
              await host.waitForTerminal(input.runId);
              break;
            }
            case "dispatch-before-commit": {
              expect(before.effectsPresent).toBe(true);
              expect(before.totalTasks).toBe(1);
              expect(before.rootTasks).toBe(1);
              expect(before.childTasks).toBe(0);
              expect(before.receipts).toBe(1);
              expect(before.events).toBe(1);
              expect(before.eventTypes).toEqual(["run_admitted"]);
              expect(before.cursor).toBe(1);
              expect(before.intents).toBe(0);
              expect(before.operations).toEqual([]);
              expect(before.reservations).toEqual(ZERO_RESERVATIONS);
              expect(before.status).toBe("admitted");
              expect(before.result).toBeNull();
              host.resume();
              await host.waitForTerminal(input.runId);
              break;
            }
            case "dispatch-after-commit": {
              expect(before.effectsPresent).toBe(true);
              expect(before.totalTasks).toBe(2);
              expect(before.rootTasks).toBe(1);
              expect(before.childTasks).toBe(1);
              expect(before.orphanChildTasks).toBe(0);
              expect(before.childrenWithoutIntent).toBe(0);
              expect(before.intentsWithoutChild).toBe(0);
              expect(before.receipts).toBe(1);
              expect(before.events).toBe(2);
              expect(before.cursors).toEqual([1, 2]);
              expect(before.eventTypes).toEqual(["run_admitted", "dispatch_intent"]);
              expect(before.cursor).toBe(2);
              expect(before.intents).toBe(1);
              expect(before.operations).toHaveLength(1);
              expect(before.operations[0]?.status).toBe("intended");
              expect(before.operations[0]?.childTaskId).toBe(before.childTaskIds[0]);
              expect(before.reservations).toEqual({
                operations: 1,
                workers: 1,
                attempts: 1,
                activeWorkers: 1,
              });
              expect(before.status).toBe("waiting");
              expect(before.result).toBeNull();
              const root = before.taskSummaries.find((task) => task.kind === ROOT_TASK_NAME);
              expect(root?.status).toBe("waiting");
              expect(root?.phase).toBe("settle");
              host.resume();
              await host.waitForTerminal(input.runId);
              break;
            }
            case "settlement-before-commit": {
              expect(before.effectsPresent).toBe(true);
              expect(before.totalTasks).toBe(2);
              expect(before.rootTasks).toBe(1);
              expect(before.childTasks).toBe(1);
              expect(before.orphanChildTasks).toBe(0);
              expect(before.receipts).toBe(1);
              expect(before.events).toBe(2);
              expect(before.eventTypes).toEqual(["run_admitted", "dispatch_intent"]);
              expect(before.cursor).toBe(2);
              expect(before.intents).toBe(1);
              expect(before.operations).toHaveLength(1);
              expect(before.operations[0]?.status).toBe("intended");
              expect(before.operations[0]?.result).toBeNull();
              expect(before.operations[0]?.failure).toBeNull();
              expect(before.reservations).toEqual({
                operations: 1,
                workers: 1,
                attempts: 1,
                activeWorkers: 1,
              });
              expect(before.status).toBe("waiting");
              expect(before.result).toBeNull();
              const child = before.taskSummaries.find((task) => task.kind === CHILD_TASK_NAME);
              expect(child?.status).toBe("terminal");
              expect(child?.outcomeStatus).toBe(outcome === "success" ? "completed" : "failed");
              host.resume();
              await host.waitForTerminal(input.runId);
              break;
            }
            case "settlement-after-commit": {
              expect(before.effectsPresent).toBe(true);
              expect(before.totalTasks).toBe(2);
              expect(before.rootTasks).toBe(1);
              expect(before.childTasks).toBe(1);
              expect(before.orphanChildTasks).toBe(0);
              expect(before.receipts).toBe(1);
              expect(before.events).toBe(3);
              expect(before.cursors).toEqual([1, 2, 3]);
              expect(before.eventTypes).toEqual([
                "run_admitted",
                "dispatch_intent",
                "settlement",
              ]);
              expect(before.cursor).toBe(3);
              expect(before.intents).toBe(1);
              expect(before.operations).toHaveLength(1);
              expect(before.operations[0]?.status).toBe(
                outcome === "success" ? "settled" : "failed",
              );
              expect(before.operations[0]?.outcome).toBe(outcome);
              expect(before.reservations).toEqual({
                operations: 1,
                workers: 1,
                attempts: 1,
                activeWorkers: 0,
              });
              expect(before.status).toBe(outcome === "success" ? "settled" : "failed");
              expect(before.result).toEqual(
                outcome === "success"
                  ? { kind: "success", value: PROBE_SUCCESS_VALUE }
                  : {
                      kind: "failure",
                      code: PROBE_FAILURE_CODE,
                      message: PROBE_FAILURE_CODE,
                    },
              );
              expect(before.rootOutcomeStatus).toBeNull();
              const root = before.taskSummaries.find((task) => task.kind === ROOT_TASK_NAME);
              expect(["pending", "running"]).toContain(root?.status);
              expect(root?.phase).toBe("done");
              host.resume();
              await host.waitForTerminal(input.runId);
              break;
            }
          }

          await closeHost(host);
          const reopened = await openHost(home);
          const final = await reopened.count({ runId: input.runId, requestIds: [input.requestId] });
          expectSettledCounts(final, input, outcome);
          await closeHost(reopened);
          console.info(
            `[v2-probe] sigkill ${scenario} outcome=${outcome} tasks=${final.totalTasks} events=${final.events} cursor=${final.cursor}`,
          );
        },
        60_000,
      );
    }
  }

  it("records one authoritative history where native nested-call replay is caller-local", async () => {
    const home = makeTempHome();
    const native = await openNativeNestedHarness(home);
    try {
      const reports: Report[] = [];
      native.reports = reports;
      const parentIds: number[] = [];
      const publications: CommitPublication[] = [];
      let resolveParents: (() => void) | undefined;
      const parentsTerminal = new Promise<void>((resolve) => {
        resolveParents = resolve;
      });
      const seenParents = new Set<number>();
      const observation = native.harness.observeCommits({
        advance(publication) {
          publications.push(publication);
          for (const change of publication.changes) {
            if (
              change.type === "task" &&
              change.value.kind === "pi.tool" &&
              change.value.owner === undefined &&
              change.value.state.status === "terminal" &&
              (change.value.input as { kind?: unknown }).kind === "model"
            ) {
              seenParents.add(Number(change.value.id));
              if (seenParents.size >= 2) resolveParents?.();
            }
          }
        },
        end() {
          // Session closes at the end of the test.
        },
      });

      const entries: number[] = [];
      await native.root.commit(async (tx) => {
        const first = await tx.appendEntry(AssistantEntry, native.root.id, {
          model: [
            {
              role: "assistant",
              content: [
                { type: "toolCall", id: "call1", name: "probe_fanout", arguments: {} },
              ],
            } as never,
          ],
        });
        const second = await tx.appendEntry(AssistantEntry, native.root.id, {
          model: [
            {
              role: "assistant",
              content: [
                { type: "toolCall", id: "call2", name: "probe_fanout", arguments: {} },
              ],
            } as never,
          ],
        });
        entries.push(Number(first.id), Number(second.id));
      }, CONTEXT);
      await native.harness.commit(async (tx) => {
        parentIds.push(
          Number(
            (await tx.createTask(
              ToolTask,
              { kind: "model", assistant: Number(entries[0]) as never, callId: "call1" },
              { ownership: { kind: "conversation" }, conversationId: native.root.id },
            )) as unknown as number,
          ),
          Number(
            (await tx.createTask(
              ToolTask,
              { kind: "model", assistant: Number(entries[1]) as never, callId: "call2" },
              { ownership: { kind: "conversation" }, conversationId: native.root.id },
            )) as unknown as number,
          ),
        );
      }, CONTEXT);
      native.harness.resume();
      await parentsTerminal;
      observation.detach();

      const tasks = await scanAllTasks(native.harness);
      const parentRecords = tasks.filter(
        (record) =>
          record.kind === "pi.tool" &&
          record.owner === undefined &&
          (record.input as { kind?: unknown }).kind === "model",
      );
      const childRecords = tasks.filter(
        (record) =>
          record.kind === "pi.tool" &&
          record.owner !== undefined &&
          (record.input as { kind?: unknown }).kind === "nested",
      );
      expect(parentRecords.map((record) => record.id).sort()).toEqual([...parentIds].sort());
      expect(childRecords).toHaveLength(4);
      for (const parentId of parentIds) {
        const children = childRecords.filter((record) => Number(record.owner) === parentId);
        expect(children).toHaveLength(2);
        const keys = children
          .map((record) => (record.input as { key?: unknown }).key)
          .sort();
        expect(keys).toEqual(["1", "branch:0"]);
        for (const child of children) {
          const input = child.input as {
            key: string;
            parent: number;
            parentCallId: string;
            call: { id: string; name: string; arguments: Record<string, JsonValue> };
            runId?: unknown;
            branchPath?: unknown;
            ordinal?: unknown;
            argDigest?: unknown;
          };
          expect(input.parent).toBe(parentId);
          expect(input.parentCallId).toMatch(/^call[12]$/u);
          expect(input.call.id).toBe(`${input.parentCallId}/${input.key}`);
          expect(input.runId).toBeUndefined();
          expect(input.branchPath).toBeUndefined();
          expect(input.ordinal).toBeUndefined();
          expect(input.argDigest).toBeUndefined();
          expect(input.call.name).toBe("probe_echo");
        }
      }

      const branchChild = childRecords.find(
        (record) => (record.input as { key?: unknown }).key === "branch:0",
      );
      expect(branchChild).toBeDefined();
      if (branchChild !== undefined) {
        const parentId = Number(branchChild.owner);
        const createCommit = publications.find((publication) => {
          const createdTask = changesOf(publication, "task").some(
            (change) =>
              change.type === "task" &&
              change.value.id === branchChild.id &&
              change.value.kind === "pi.tool",
          );
          const createdDoc = docChange(
            publication,
            "pi.tool.nested-call",
            (change) =>
              change.record.key === "branch:0" &&
              change.record.scope.kind === "task" &&
              change.record.scope.taskId === parentId,
          );
          return createdTask && createdDoc !== undefined;
        });
        expect(
          createCommit,
          "native nested creation commits child task and caller NestedCallDoc together",
        ).toBeDefined();

        const settleCommit = publications.find((publication) => {
          const childTerminal = changesOf(publication, "task").some(
            (change) =>
              change.type === "task" &&
              change.value.id === branchChild.id &&
              change.value.state.status === "terminal",
          );
          const resultDoc = docChange(
            publication,
            "pi.tool.nested-call",
            (change) =>
              change.record.key === "branch:0" &&
              change.record.scope.kind === "task" &&
              change.record.scope.taskId === parentId &&
              typeof (change.value as { result?: unknown }).result === "object" &&
              (change.value as { result?: unknown }).result !== null,
          );
          return childTerminal && resultDoc !== undefined;
        });
        expect(
          settleCommit,
          "native nested settlement commits terminal child and caller result together",
        ).toBeDefined();
        if (settleCommit !== undefined) {
          const resultChange = docChange(
            settleCommit,
            "pi.tool.nested-call",
            (change) =>
              change.record.key === "branch:0" &&
              change.record.scope.kind === "task" &&
              change.record.scope.taskId === parentId,
          );
          const result = (resultChange?.value as {
            result?: { isError?: unknown; details?: { value?: unknown } };
          }).result;
          expect(result?.isError).toBe(false);
          expect(result?.details).toEqual({ value: 7 });
        }
      }

      for (const pub of publications) {
        for (const change of pub.changes) {
          if (change.type === "document" && change.kind === "change") {
            expect(change.record.kind.startsWith("argos.v2.probe")).toBe(false);
            if (change.record.kind === "pi.tool.nested-call") {
              expect(change.record.scope.kind).toBe("task");
            }
          }
        }
      }
      expect(
        await native.harness.snapshot(NestedCallDoc, parentIds[0] as TaskId, "branch:0", CONTEXT),
      ).toBeUndefined();
      expect(
        await native.harness.snapshot(NestedCallDoc, parentIds[1] as TaskId, "branch:0", CONTEXT),
      ).toBeUndefined();
      expect(reports).toEqual([]);
      console.info(
        `[v2-probe] native nested-call comparison parents=2 nested=4 commits=${publications.length}`,
      );
    } finally {
      await native.harness.close(CONTEXT);
    }

    const reopened = await openNativeNestedHarness(home);
    try {
      const tasks = await scanAllTasks(reopened.harness);
      expect(tasks.filter((record) => record.kind === "pi.tool")).toHaveLength(6);
    } finally {
      await reopened.harness.close(CONTEXT);
    }
  });
});

// ------------------------------------------------------------------ native nested-call harness

interface NativeHarness {
  readonly harness: Harness;
  readonly root: Awaited<ReturnType<Harness["root"]>>;
  reports: Report[];
}

const echoTool = {
  name: "probe_echo",
  description: "Echo a number back as tool details",
  parameters: {
    type: "object",
    properties: { value: { type: "number" } },
    required: ["value"],
    additionalProperties: false,
  },
  async execute(args: unknown, _api: ToolExecutionApi): Promise<ToolExecutionResult> {
    const value =
      typeof args === "object" &&
      args !== null &&
      typeof (args as { value?: unknown }).value === "number"
        ? (args as { value: number }).value
        : 0;
    return { output: [{ type: "text", text: `echo:${String(value)}` }], details: { value } };
  },
} as unknown as ToolRegistration;

const fanoutTool = {
  name: "probe_fanout",
  description: "Make two nested calls, one with an explicit key and one with the default order key",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  async execute(
    _args: unknown,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<ToolExecutionResult> {
    const explicit = await api.executeTool("probe_echo", { value: 7 }, context, {
      key: "branch:0",
    });
    const implicit = await api.executeTool("probe_echo", { value: 9 }, context);
    return {
      output: [{ type: "text", text: "fanned out" }],
      details: {
        explicitTaskId: String(explicit.taskId),
        implicitTaskId: String(implicit.taskId),
      },
    };
  },
} as unknown as ToolRegistration;

async function openNativeNestedHarness(home: string): Promise<NativeHarness> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const storage = await openNodeSqliteStorage(join(home, "native-probe.sqlite"));
  const registry = createRegistry();
  registry.install(defineExtension({ name: "probe-native", tools: [fanoutTool, echoTool] }));
  const reports: Report[] = [];
  const harness = await Harness.open(
    storage,
    {
      models: createProbeStubModels(),
      registry,
      now: () => 1_000,
      onReport: (report) => {
        reports.push(report);
      },
    },
    CONTEXT,
  );
  const root = await harness.root(CONTEXT);
  return { harness, root, reports };
}

async function scanAllTasks(
  harness: Harness,
): Promise<TaskRecord<JsonValue, JsonValue, JsonValue>[]> {
  return harness.commit(async (tx) => {
    const records: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
    let cursor: Parameters<typeof tx.scanTasks>[2];
    for (;;) {
      const page = await tx.scanTasks({}, 100, cursor);
      records.push(...page.items);
      if (page.next === undefined) break;
      cursor = page.next;
    }
    return records;
  }, CONTEXT);
}
