/**
 * Phase 10 hc adapter unit tests: capability contract, bounded frozen identity, unique verified
 * adoption (0/1/2 matches, target mismatch, unreadable scan), protocol/exit checks before one
 * bounded structured result, nested JSON preservation, cleanup ordering/outcome and unsafe cost
 * cap refusal. Process-free: the deterministic fake port is in-process and opens no socket.
 */

import { describe, expect, it } from "vitest";

import type { SchemaDescriptor } from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { V2_PROPOSED_LIMITS, type V2PolicyLimits } from "../../src/v2/limits.js";
import {
  HC_WORKER_CAPABILITIES,
  createHcWorkerAdapter,
} from "../../src/v2/adapters/hc.js";
import {
  deriveWorkerLabels,
  deriveWorkerName,
  freezeWorkerAttemptIdentity,
  assertWorkerAdapterCapabilities,
  validateWorkerLabels,
} from "../../src/v2/adapters/registry.js";
import type {
  WorkerAttemptIdentity,
  WorkerAdapterCapabilities,
  WorkerAttemptAdapter,
  WorkerLaunchResult,
} from "../../src/v2/adapters/port.js";
import {
  WORKER_RESULT_FRAME_END,
  encodeFramedStructuredResult,
  parseBoundedStructuredResult,
} from "../../src/v2/adapters/result.js";
import { WORKER_LABELS } from "../../src/v2/adapters/registry.js";
import { HcKindError } from "../../src/hc/port.js";
import { createFakeHcPort } from "./fakes/hc.js";

const PROJECT = "/tmp/argos-v2-phase10-project";
const NESTED_SCHEMA: SchemaDescriptor = {
  kind: "object",
  shape: {
    areas: { kind: "array", item: { kind: "string" }, max: 4 },
    meta: {
      kind: "object",
      shape: { ok: { kind: "boolean" }, counts: { kind: "array", item: { kind: "number" }, max: 3 } },
    },
    summary: { kind: "string" },
  },
};

function identity(overrides: Partial<WorkerAttemptIdentity> = {}): WorkerAttemptIdentity {
  const limits: V2PolicyLimits = { ...V2_PROPOSED_LIMITS, ...(overrides.limits ?? {}) };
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
    target: "hc/claude",
    role: "planner",
    args: { role: "planner", prompt: "Plan login flow" },
    schema: NESTED_SCHEMA,
    argDigest: "a".repeat(64),
    schemaDigest: "b".repeat(64),
    projectRoot: PROJECT,
    projectMatchedRoot: PROJECT,
    workerWriteMode: "read-only" as const,
    limits,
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

function expectCode(fn: () => unknown, code: string): ArgosV2Error {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ArgosV2Error);
    expect((error as ArgosV2Error).code).toBe(code);
    return error as ArgosV2Error;
  }
  throw new Error(`expected ${code}`);
}

function frozenIdentity(overrides: Partial<WorkerAttemptIdentity> = {}): WorkerAttemptIdentity {
  const raw = identity(overrides);
  return freezeWorkerAttemptIdentity(raw, { requireCostCap: raw.requireCostCap === true });
}

function frame(value: unknown): string {
  return encodeFramedStructuredResult(JSON.stringify(value));
}

async function prepareAndLaunch(
  adapter: WorkerAttemptAdapter,
  request: WorkerAttemptIdentity,
): Promise<WorkerLaunchResult> {
  const prepared = await adapter.prepare?.(request);
  if (prepared === undefined) throw new Error("adapter has no prepare");
  if (prepared.status === "failed") {
    return {
      status: "failed",
      failure: prepared.failure,
      confirmed: prepared.confirmed,
      retryable: prepared.retryable,
    };
  }
  if (prepared.status === "uncertain") return { status: "uncertain", reason: prepared.reason };
  return await adapter.launch(request);
}

describe("v2 Phase 10 hc adapter contract and identity", () => {
  it("reports honest metering and access capabilities and freezes bounded stable names/labels", async () => {
    expect(HC_WORKER_CAPABILITIES).toMatchObject<Partial<WorkerAdapterCapabilities>>({
      executor: "hc",
      identity: "labels",
      adoption: "verified-unique",
      status: "poll",
      result: "structured-json",
      cleanup: "kill-then-remove",
      metering: "none",
      enforcesReadOnly: false,
      enforcesWorktreeIsolation: false,
    });
    expect(HC_WORKER_CAPABILITIES.accessModes).toEqual(["read-only", "shared-checkout"]);

    const request = identity();
    const other = identity({ attempt: 2, launchId: "01ARZ3NDEKTSV4RRFFQ69G5FAV::0#2" });
    expect(deriveWorkerName(request.launchId)).toMatch(/^argos-[0-9a-f]{16}$/u);
    expect(deriveWorkerName(request.launchId).length).toBeLessThanOrEqual(32);
    expect(deriveWorkerName(request.launchId)).not.toBe(deriveWorkerName(other.launchId));
    expect(request.labels[WORKER_LABELS.launch]).toMatch(/^[0-9a-f]{64}$/u);
    for (const [key, value] of Object.entries(request.labels)) {
      expect(key.length).toBeLessThanOrEqual(64);
      expect(value.length).toBeLessThanOrEqual(128);
      expect(value).not.toContain("\0");
    }
    expect(request.labels[WORKER_LABELS.run]).toBe(request.runId);
    expect(request.labels[WORKER_LABELS.attempt]).toBe("1");

    expectCode(() => freezeWorkerAttemptIdentity({ ...identity(), launchId: "bad\0id" }), "invalid_request");
    expectCode(
      () => validateWorkerLabels({ [WORKER_LABELS.launch]: "x".repeat(129) }),
      "invalid_request",
    );

    const isolated = frozenIdentity({ workerWriteMode: "isolated-worktree" });
    const isolatedAdapter = createHcWorkerAdapter({ port: createFakeHcPort(), templates: [] });
    expectCode(
      () => assertWorkerAdapterCapabilities(isolatedAdapter, isolated),
      "write_mode_unsupported",
    );
    const fake = createFakeHcPort();
    const adapter = createHcWorkerAdapter({ port: fake, templates: [] });
    const refused = await prepareAndLaunch(adapter, isolated);
    expect(refused).toMatchObject({
      status: "failed",
      failure: { code: "write_mode_unsupported" },
      confirmed: true,
      retryable: false,
    });
    expect(fake.launches).toHaveLength(0);
    const sharedFake = createFakeHcPort();
    const sharedAdapter = createHcWorkerAdapter({
      port: sharedFake,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const shared = frozenIdentity({ workerWriteMode: "shared-checkout", exclusiveCheckout: true });
    expect(() => assertWorkerAdapterCapabilities(sharedAdapter, shared)).not.toThrow();
    const sharedLaunched = await prepareAndLaunch(sharedAdapter, shared);
    expect(sharedLaunched.status).toBe("launched");
    expect(sharedFake.launches).toHaveLength(1);
    expect(sharedFake.launches[0]?.labels[WORKER_LABELS.mode]).toBe("shared-checkout");
    expect(HC_WORKER_CAPABILITIES.enforcesReadOnly).toBe(false);
    expect(HC_WORKER_CAPABILITIES.enforcesWorktreeIsolation).toBe(false);
  });

  it("refuses an unsafe required cost cap before any external I/O", async () => {
    const fake = createFakeHcPort();
    const adapter = createHcWorkerAdapter({ port: fake, templates: [] });
    const request = frozenIdentity({ requireCostCap: true });
    expectCode(
      () => assertWorkerAdapterCapabilities(adapter, request),
      "resource_limit_unavailable",
    );
    const result = await prepareAndLaunch(adapter, request);
    expect(result).toMatchObject({
      status: "failed",
      failure: { code: "resource_limit_unavailable" },
      confirmed: true,
      retryable: false,
    });
    expect(fake.launches).toHaveLength(0);
    expect(fake.terminals()).toHaveLength(0);
  });

  it("issues one frozen launch and completes structured output with kill-free cleanup after exit", async () => {
    const fake = createFakeHcPort({
      successText: frame({
        areas: ["auth", "session"],
        meta: { ok: true, counts: [1, 2, 3] },
        summary: "nested",
      }),
    });
    const adapter = createHcWorkerAdapter({ port: fake, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const request = frozenIdentity();
    const launched = await prepareAndLaunch(adapter, request);
    expect(launched.status).toBe("launched");
    if (launched.status !== "launched") return;
    expect(fake.launches).toHaveLength(1);
    const record = fake.launches[0];
    expect(record?.name).toBe(request.name);
    expect(record?.labels).toEqual(request.labels);
    expect(record?.cwd).toBe(PROJECT);
    expect(record?.template).toBe("claude");
    expect(JSON.stringify(record)).not.toContain("Plan login flow");
    const status = await adapter.status(request, launched.handle);
    expect(status).toMatchObject({ status: "terminal", ok: true, exitCode: 0, signal: null });
    const result = await adapter.result(request, launched.handle);
    expect(result).toEqual({
      status: "settled",
      value: {
        areas: ["auth", "session"],
        meta: { ok: true, counts: [1, 2, 3] },
        summary: "nested",
      },
    });
    const cleanup = await adapter.cleanup(request, launched.handle);
    expect(cleanup).toMatchObject({ status: "cleaned", removed: launched.handle.address });
    expect(fake.kills).toHaveLength(0);
    expect(fake.removes).toEqual([launched.handle.address]);
    expect(fake.terminals()).toHaveLength(0);
  });

  it("kills a live terminal before removal during cleanup and reports unresolved on failure", async () => {
    const fake = createFakeHcPort({ outcomes: ["running"] });
    const adapter = createHcWorkerAdapter({ port: fake, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const request = frozenIdentity();
    const launched = await prepareAndLaunch(adapter, request);
    expect(launched.status).toBe("launched");
    if (launched.status !== "launched") return;
    const cleanup = await adapter.cleanup(request, launched.handle);
    expect(cleanup.status).toBe("cleaned");
    expect(fake.kills).toEqual([launched.handle.address]);
    expect(fake.removes).toEqual([launched.handle.address]);

    const fake2 = createFakeHcPort({ cleanupFailure: "remove" });
    const adapter2 = createHcWorkerAdapter({ port: fake2, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const launched2 = await prepareAndLaunch(adapter2, request);
    if (launched2.status !== "launched") throw new Error("expected launch");
    const failed = await adapter2.cleanup(request, launched2.handle);
    expect(failed).toMatchObject({ status: "unresolved" });
    expect(fake2.terminals()).toHaveLength(1);

    const fake3 = createFakeHcPort({ outcomes: ["running"], cleanupFailure: "kill" });
    const adapter3 = createHcWorkerAdapter({ port: fake3, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const launched3 = await prepareAndLaunch(adapter3, request);
    if (launched3.status !== "launched") throw new Error("expected launch");
    expect(await adapter3.cleanup(request, launched3.handle)).toMatchObject({ status: "unresolved" });

    const fake4 = createFakeHcPort({ cleanupFailure: "inspect" });
    const adapter4 = createHcWorkerAdapter({ port: fake4, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const launched4 = await prepareAndLaunch(adapter4, request);
    if (launched4.status !== "launched") throw new Error("expected launch");
    // A missing terminal record alone never proves the worker stopped.
    fake4.releaseTerminal(launched4.handle.address);
    const missingCleanup = await adapter4.cleanup(request, { ...launched4.handle, address: "t999999" });
    expect(missingCleanup).toMatchObject({ status: "unresolved" });
    expect(String((missingCleanup as { reason?: string }).reason)).toContain("missing");

    // A successful kill reply alone never proves exit: the terminal must be re-verified as
    // finished before destructive removal.
    const fake5 = createFakeHcPort({ outcomes: ["running"] });
    let killedOnce = false;
    const killReplyOnly = {
      ...fake5,
      async killTerminal() {
        killedOnce = true;
        return { killed: (launched3.handle as { address: string }).address };
      },
    };
    const adapter5 = createHcWorkerAdapter({
      port: killReplyOnly,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const launched5 = await prepareAndLaunch(adapter5, request);
    if (launched5.status !== "launched") throw new Error("expected launch");
    const unconfirmed = await adapter5.cleanup(request, launched5.handle);
    expect(unconfirmed).toMatchObject({ status: "unresolved" });
    expect(String((unconfirmed as { reason?: string }).reason)).toContain("still live");
    expect(killedOnce).toBe(true);
    expect(fake5.removes).toHaveLength(0);
    expect(fake5.terminals()).toHaveLength(1);

    // A durable recorded stop survives a later missing record via the cleanup context.
    const fake6 = createFakeHcPort({});
    const adapter6 = createHcWorkerAdapter({
      port: fake6,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const launched6 = await prepareAndLaunch(adapter6, request);
    if (launched6.status !== "launched") throw new Error("expected launch");
    const context6 = {
      stopVerified: true,
      recordStopVerified: async () => undefined,
    };
    const cleanedPrior = await adapter6.cleanup(
      request,
      { ...launched6.handle, address: "t999998" },
      context6,
    );
    expect(cleanedPrior).toMatchObject({ status: "cleaned" });

    // Destructive removal is skipped when durable stop evidence cannot be recorded.
    const fake7 = createFakeHcPort({});
    const adapter7 = createHcWorkerAdapter({
      port: fake7,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const launched7 = await prepareAndLaunch(adapter7, request);
    if (launched7.status !== "launched") throw new Error("expected launch");
    const unrecorded = await adapter7.cleanup(request, launched7.handle, {
      stopVerified: false,
      recordStopVerified: async () => {
        throw new Error("durable stop record failed");
      },
    });
    expect(unrecorded).toMatchObject({ status: "unresolved" });
    expect(String((unrecorded as { reason?: string }).reason)).toContain("recorded");
    expect(fake7.removes).toHaveLength(0);
    expect(fake7.terminals()).toHaveLength(1);
  });

  it("treats an unknown machine as unresolved for cleanup and launch instead of confirmed absence/failure", async () => {
    const request = frozenIdentity();
    const base = createFakeHcPort({ templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const machineUnknown = Object.assign(new Error("machine unknown"), {
      name: "HcKindError",
      kind: "machine_unknown",
      method: "terminal.get",
    });
    const inspectPort = {
      ...base,
      async getTerminal() {
        throw machineUnknown;
      },
    };
    const inspectAdapter = createHcWorkerAdapter({
      port: inspectPort,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const cleanup = await inspectAdapter.cleanup(request, {
      address: "t1",
      name: request.name,
      target: "hc/claude",
      projectRoot: PROJECT,
    });
    expect(cleanup).toMatchObject({ status: "unresolved" });
    expect(String((cleanup as { reason?: string }).reason)).toContain("machine is unknown");
    expect(base.kills).toHaveLength(0);
    expect(base.removes).toHaveLength(0);

    const launchPort = {
      ...base,
      async runTerminal() {
        throw Object.assign(new Error("machine unknown"), {
          name: "HcKindError",
          kind: "machine_unknown",
          method: "terminal.run",
        });
      },
    };
    const launchAdapter = createHcWorkerAdapter({
      port: launchPort,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const launched = await prepareAndLaunch(launchAdapter, request);
    expect(launched).toMatchObject({ status: "uncertain" });
    expect(base.launches).toHaveLength(0);
  });

  it("confirms only explicit hc pre-creation launch refusals without creating a terminal", async () => {
    const request = frozenIdentity();
    for (const kind of ["invalid_params", "not_found"] as const) {
      const fake = createFakeHcPort({
        templates: [{ name: "claude", description: "", command: "claude", error: null }],
      });
      const port = {
        ...fake,
        async runTerminal() {
          throw new HcKindError(kind, "terminal.run");
        },
      };
      const adapter = createHcWorkerAdapter({
        port,
        templates: [{ name: "claude", description: "", command: "claude", error: null }],
      });
      const launched = await prepareAndLaunch(adapter, request);
      expect(launched, kind).toMatchObject({
        status: "failed",
        failure: { code: "operation_failed" },
        confirmed: true,
        retryable: true,
      });
      expect(fake.launches, kind).toHaveLength(0);
      expect(fake.terminals(), kind).toHaveLength(0);
      expect(await adapter.adopt(request), kind).toEqual({ status: "absent" });
    }
  });

  it("enters uncertain adoption for unknown, missing or ambiguous hc launch errors after terminal creation", async () => {
    const request = frozenIdentity();
    const templates = [{ name: "claude", description: "", command: "claude", error: null }];
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly error: () => Error;
    }> = [
      {
        label: "unfamiliar kind",
        error: () =>
          Object.assign(new Error("hc terminal.run failed"), {
            name: "HcKindError",
            kind: "brand_new_kind",
            method: "terminal.run",
          }),
      },
      {
        label: "missing kind",
        error: () =>
          Object.assign(new Error("hc terminal.run failed"), {
            name: "HcKindError",
            method: "terminal.run",
          }),
      },
      { label: "normalized unknown", error: () => new HcKindError("unknown", "terminal.run") },
      ...(["blocked", "status_mismatch", "finished", "live", "spawn_failed", "conflict", "unreachable"] as const).map(
        (kind) => ({
          label: `ambiguous ${kind}`,
          error: () => new HcKindError(kind, "terminal.run"),
        }),
      ),
    ];
    for (const testCase of cases) {
      const fake = createFakeHcPort({ templates });
      const port = {
        ...fake,
        async runTerminal(input: Parameters<typeof fake.runTerminal>[0]) {
          await fake.runTerminal(input);
          throw testCase.error();
        },
      };
      const adapter = createHcWorkerAdapter({ port, templates });
      const launched = await prepareAndLaunch(adapter, request);
      expect(launched, testCase.label).toMatchObject({ status: "uncertain" });
      expect(fake.launches, testCase.label).toHaveLength(1);
      expect(fake.terminals(), testCase.label).toHaveLength(1);
      const found = await adapter.adopt(request);
      expect(found.status, testCase.label).toBe("found");
      if (found.status === "found") {
        expect(found.handle.address, testCase.label).toBe(fake.launches[0]?.address);
      }
    }
  });
});

describe("v2 Phase 10 hc adoption and protocol/exit/result validation", () => {
  it("reconciles a lost reply only by a unique verified label match, never by name alone", async () => {
    const request = frozenIdentity();

    const createdThenLost = createFakeHcPort({
      launchBehaviour: "create-then-lost-reply",
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const adapter = createHcWorkerAdapter({ port: createdThenLost, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const uncertain = await prepareAndLaunch(adapter, request);
    expect(uncertain.status).toBe("uncertain");
    expect(createdThenLost.launches).toHaveLength(1);
    const found = await adapter.adopt(request);
    expect(found.status).toBe("found");
    if (found.status === "found") {
      expect(found.handle.address).toBe(createdThenLost.launches[0]?.address);
    }

    const notCreated = createFakeHcPort({ launchBehaviour: "lost-reply-no-create" });
    const adapterAbsent = createHcWorkerAdapter({ port: notCreated, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    expect((await prepareAndLaunch(adapterAbsent, request)).status).toBe("uncertain");
    expect(await adapterAbsent.adopt(request)).toEqual({ status: "absent" });
    expect(notCreated.launches).toHaveLength(0);

    const ambiguous = createFakeHcPort();
    const adapterAmbiguous = createHcWorkerAdapter({ port: ambiguous, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    ambiguous.seedTerminal({ name: request.name, labels: request.labels, cwd: PROJECT, template: "claude" });
    ambiguous.seedTerminal({ name: request.name, labels: request.labels, cwd: PROJECT, template: "claude" });
    const two = await adapterAmbiguous.adopt(request);
    expect(two).toMatchObject({ status: "uncertain" });
    expect(ambiguous.launches).toHaveLength(0);

    const mismatch = createFakeHcPort();
    const adapterMismatch = createHcWorkerAdapter({ port: mismatch, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    mismatch.seedTerminal({ name: request.name, labels: request.labels, cwd: PROJECT, template: "codex", argv: ["codex", "prompt"] });
    const mismatchResult = await adapterMismatch.adopt(request);
    expect(mismatchResult).toMatchObject({ status: "mismatch" });

    const wrongProject = createFakeHcPort();
    const adapterWrongProject = createHcWorkerAdapter({ port: wrongProject, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    wrongProject.seedTerminal({ name: request.name, labels: request.labels, cwd: "/tmp/other", template: "claude" });
    expect(await adapterWrongProject.adopt(request)).toMatchObject({ status: "mismatch" });

    for (const failure of ["transport", "kind"] as const) {
      const unreadable = createFakeHcPort();
      const adapterUnreadable = createHcWorkerAdapter({ port: unreadable, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
      unreadable.seedTerminal({ name: request.name, labels: request.labels, cwd: PROJECT, template: "claude" });
      unreadable.labelScanFailure = failure;
      const result = await adapterUnreadable.adopt(request);
      expect(result).toMatchObject({ status: "uncertain" });
    }
  });

  it("checks protocol and exit before reading one bounded structured result", async () => {
    const request = frozenIdentity({ limits: { ...V2_PROPOSED_LIMITS, maxResultBytes: 256 } });
    const schema: SchemaDescriptor = NESTED_SCHEMA;

    const goodBody = JSON.stringify({ areas: ["a", "b"], meta: { ok: true, counts: [1, 2] }, summary: "x" });
    const goodFrame = encodeFramedStructuredResult(goodBody);
    const truncatedFrame = goodFrame.trimEnd().slice(0, -WORKER_RESULT_FRAME_END.length).trimEnd();
    const twoFrames = `${goodFrame}${encodeFramedStructuredResult(JSON.stringify({ areas: [], meta: { ok: false, counts: [] }, summary: "second" }))}`;
    const oversizedBody = JSON.stringify({ areas: ["x".repeat(300)], meta: { ok: true, counts: [] }, summary: "s" });
    const parserCases: Array<{ readonly label: string; readonly text: string; readonly ok: boolean }> = [
      {
        label: "nested framed object",
        text: goodFrame,
        ok: true,
      },
      {
        label: "fenced dict is not the framing contract",
        text: '```json\n{"areas":[],"meta":{"ok":false,"counts":[]},"summary":"fenced"}\n```',
        ok: false,
      },
      {
        label: "bare object without verifiable framing",
        text: goodBody,
        ok: false,
      },
      {
        label: "valid suffix with discarded prefix",
        text: goodFrame.slice(Math.floor(goodFrame.length / 2)),
        ok: false,
      },
      {
        label: "valid body and closing marker with discarded begin marker",
        text: goodFrame.slice(goodFrame.indexOf("\n") + 1),
        ok: false,
      },
      {
        label: "truncated frame missing end marker",
        text: truncatedFrame,
        ok: false,
      },
      {
        label: "truncated body length mismatch",
        text: encodeFramedStructuredResult(goodBody).replace(goodBody, goodBody.slice(0, -2)),
        ok: false,
      },
      {
        label: "digest mismatch",
        text: encodeFramedStructuredResult(goodBody).replace(/sha256=[0-9a-f]{64}/u, `sha256=${"0".repeat(64)}`),
        ok: false,
      },
      {
        label: "two framed blocks are ambiguous",
        text: twoFrames,
        ok: false,
      },
      {
        label: "prose surrounds the frame",
        text: `prefix\n${goodFrame}`,
        ok: false,
      },
      { label: "malformed json", text: encodeFramedStructuredResult('{"areas":'), ok: false },
      { label: "prose unsupported", text: "the review is clear", ok: false },
      { label: "missing empty", text: "   \n", ok: false },
      {
        label: "schema mismatch",
        text: frame({ areas: ["a"], meta: { ok: true, counts: [1] }, summary: "x", extra: 1 }),
        ok: false,
      },
      {
        label: "oversized result text",
        text: encodeFramedStructuredResult(oversizedBody),
        ok: false,
      },
    ];
    for (const testCase of parserCases) {
      if (testCase.ok) {
        expect(
          parseBoundedStructuredResult(testCase.text, schema, request.limits),
          testCase.label,
        ).toEqual(JSON.parse(goodBody));
      } else {
        expectCode(
          () => parseBoundedStructuredResult(testCase.text, schema, request.limits),
          "invalid_output",
        );
      }
    }

    const fake = createFakeHcPort({
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
      outcomes: ["exit-nonzero", "invalid-output", "running"],
    });
    const adapter = createHcWorkerAdapter({ port: fake, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const launched = await prepareAndLaunch(adapter, request);
    if (launched.status !== "launched") throw new Error("expected launch");
    // non-zero exit is a confirmed failed attempt before any result read
    const failedExit = await adapter.status(request, launched.handle);
    expect(failedExit).toMatchObject({ status: "terminal", ok: false, exitCode: 1 });
    const failedOutcome = await adapter.result(request, launched.handle);
    expect(failedOutcome).toMatchObject({
      status: "failed",
      failure: { code: "invalid_output" },
      confirmed: true,
      retryable: true,
    });

    const fakeInvalid = createFakeHcPort({
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
      outcomes: ["invalid-output"],
    });
    const adapterInvalid = createHcWorkerAdapter({ port: fakeInvalid, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const launchedInvalid = await prepareAndLaunch(adapterInvalid, request);
    if (launchedInvalid.status !== "launched") throw new Error("expected launch");
    expect(await adapterInvalid.status(request, launchedInvalid.handle)).toMatchObject({ status: "terminal", ok: true });
    expect(await adapterInvalid.result(request, launchedInvalid.handle)).toMatchObject({
      status: "failed",
      failure: { code: "invalid_output" },
      confirmed: true,
      retryable: true,
    });

    const fakeIncomplete = createFakeHcPort({ readComplete: false });
    const adapterIncomplete = createHcWorkerAdapter({ port: fakeIncomplete, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const launchedIncomplete = await prepareAndLaunch(adapterIncomplete, request);
    if (launchedIncomplete.status !== "launched") throw new Error("expected launch");
    expect(await adapterIncomplete.status(request, launchedIncomplete.handle)).toMatchObject({ status: "terminal", ok: true });
    expect(await adapterIncomplete.result(request, launchedIncomplete.handle)).toMatchObject({
      status: "failed",
      failure: { code: "invalid_output" },
      confirmed: true,
      retryable: true,
    });

    const fakeError = createFakeHcPort({ outcomes: ["running"] });
    const adapterError = createHcWorkerAdapter({ port: fakeError, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const launchedError = await prepareAndLaunch(adapterError, request);
    if (launchedError.status !== "launched") throw new Error("expected launch");
    expect(await adapterError.status(request, launchedError.handle)).toMatchObject({ status: "running" });
    fakeError.releaseTerminal(launchedError.handle.address, { statusWord: "error", exitCode: 0 });
    expect(await adapterError.status(request, launchedError.handle)).toMatchObject({
      status: "terminal",
      ok: false,
      protocolState: "error",
    });

    const fakeSignal = createFakeHcPort({ outcomes: ["running"] });
    const adapterSignal = createHcWorkerAdapter({ port: fakeSignal, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const launchedSignal = await prepareAndLaunch(adapterSignal, request);
    if (launchedSignal.status !== "launched") throw new Error("expected launch");
    fakeSignal.releaseTerminal(launchedSignal.handle.address, { exitCode: 0, signal: 15, reason: "signaled" });
    expect(await adapterSignal.status(request, launchedSignal.handle)).toMatchObject({
      status: "terminal",
      ok: false,
      signal: 15,
    });
  });

  it("rejects a window-complete valid suffix or truncated frame and verifies identity before destructive cleanup", async () => {
    const request = frozenIdentity({ limits: { ...V2_PROPOSED_LIMITS, maxResultBytes: 512 } });
    const good = frame({ areas: ["a", "b"], meta: { ok: true, counts: [1, 2] }, summary: "x" });
    const suffix = createFakeHcPort({
      successText: good.slice(Math.floor(good.length / 2)),
      readComplete: true,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const suffixAdapter = createHcWorkerAdapter({
      port: suffix,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const launchedSuffix = await prepareAndLaunch(suffixAdapter, request);
    if (launchedSuffix.status !== "launched") throw new Error("expected launch");
    expect(await suffixAdapter.status(request, launchedSuffix.handle)).toMatchObject({ status: "terminal", ok: true });
    expect(await suffixAdapter.result(request, launchedSuffix.handle)).toMatchObject({
      status: "failed",
      failure: { code: "invalid_output" },
      confirmed: true,
      retryable: true,
    });

    const truncated = createFakeHcPort({
      successText: good.trimEnd().slice(0, -WORKER_RESULT_FRAME_END.length),
      readComplete: true,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const truncatedAdapter = createHcWorkerAdapter({
      port: truncated,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const launchedTruncated = await prepareAndLaunch(truncatedAdapter, request);
    if (launchedTruncated.status !== "launched") throw new Error("expected launch");
    expect(await truncatedAdapter.result(request, launchedTruncated.handle)).toMatchObject({
      status: "failed",
      failure: { code: "invalid_output" },
    });

    // A reused terminal address points at a different identity: cleanup must not kill or remove it.
    const reusedFake = createFakeHcPort({
      outcomes: ["running"],
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const reuseAdapter = createHcWorkerAdapter({
      port: reusedFake,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const launchedReuse = await prepareAndLaunch(reuseAdapter, request);
    if (launchedReuse.status !== "launched") throw new Error("expected launch");
    const reusedPort = {
      ...reusedFake,
      async getTerminal(address: string) {
        const current = await reusedFake.getTerminal(address);
        return {
          ...current,
          labels: { ...current.labels, [WORKER_LABELS.launch]: "0".repeat(64) },
          name: "someone-else",
          template: "codex",
          argv: ["codex", "other"],
          cwd: "/tmp/other-project",
        };
      },
    };
    const adaptersWithReuse = createHcWorkerAdapter({
      port: reusedPort,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const cleanup = await adaptersWithReuse.cleanup(request, launchedReuse.handle);
    expect(cleanup).toMatchObject({ status: "unresolved" });
    expect(String((cleanup as { reason?: string }).reason)).toContain("identity");
    expect(reusedFake.kills).toHaveLength(0);
    expect(reusedFake.removes).toHaveLength(0);
    expect(reusedFake.terminals()).toHaveLength(1);
  });

  it("verifies the resolved sh -c command against the trusted template command on launch, adoption, polling and destructive cleanup", async () => {
    const request = frozenIdentity();
    const trustedCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify("/opt/worker.mjs")}`;
    const template = { name: "claude", description: "", command: trustedCommand, error: null as string | null };
    const wrappedPort = (
      fake: ReturnType<typeof createFakeHcPort>,
      argv: () => readonly string[],
    ) => ({
      ...fake,
      async runTerminal(input: Parameters<typeof fake.runTerminal>[0]) {
        const terminal = await fake.runTerminal(input);
        return { ...terminal, argv: [...argv()] };
      },
      async getTerminal(address: string) {
        const terminal = await fake.getTerminal(address);
        return { ...terminal, argv: [...argv()] };
      },
      async listTerminals(options?: Parameters<typeof fake.listTerminals>[0]) {
        const terminals = await fake.listTerminals(options);
        return terminals.map((terminal) => ({ ...terminal, argv: [...argv()] }));
      },
    });

    const acceptedFake = createFakeHcPort({
      templates: [template],
      successText: frame({ areas: ["auth"], meta: { ok: true, counts: [1] }, summary: "ok" }),
    });
    const acceptedAdapter = createHcWorkerAdapter({
      port: wrappedPort(acceptedFake, () => ["sh", "-c", trustedCommand]),
      templates: [template],
    });
    const launched = await prepareAndLaunch(acceptedAdapter, request);
    expect(launched.status).toBe("launched");
    if (launched.status !== "launched") return;
    expect(await acceptedAdapter.status(request, launched.handle)).toMatchObject({
      status: "terminal",
      ok: true,
    });
    expect(await acceptedAdapter.cleanup(request, launched.handle)).toMatchObject({
      status: "cleaned",
    });

    const adoptFake = createFakeHcPort({ templates: [template] });
    const seeded = adoptFake.seedTerminal({
      name: request.name,
      labels: request.labels,
      cwd: PROJECT,
      template: "claude",
      argv: ["sh", "-c", trustedCommand],
    });
    const adoptAdapter = createHcWorkerAdapter({ port: adoptFake, templates: [template] });
    const adopted = await adoptAdapter.adopt(request);
    expect(adopted).toMatchObject({ status: "found", handle: { address: seeded.address } });

    // Any other non-empty sh -c command, malformed argv or a template form with a mismatched
    // trusted command must fail closed on adoption, polling and cleanup.
    const wrongCommand = createFakeHcPort({ templates: [template] });
    wrongCommand.seedTerminal({
      name: request.name,
      labels: request.labels,
      cwd: PROJECT,
      template: "claude",
      argv: ["sh", "-c", `${trustedCommand} --evil`],
    });
    const wrongAdapter = createHcWorkerAdapter({ port: wrongCommand, templates: [template] });
    expect(await wrongAdapter.adopt(request)).toMatchObject({
      status: "mismatch",
      reason: expect.stringContaining("trusted template command"),
    });

    const mismatchFake = createFakeHcPort({ templates: [template] });
    const mismatchAdapter = createHcWorkerAdapter({
      port: wrappedPort(mismatchFake, () => ["sh", "-c", "untrusted command"]),
      templates: [template],
    });
    const mismatchLaunch = await prepareAndLaunch(mismatchAdapter, request);
    expect(mismatchLaunch).toMatchObject({
      status: "uncertain",
      reason: expect.stringContaining("trusted template command"),
    });

    const liveFake = createFakeHcPort({ outcomes: ["running"], templates: [template] });
    let reportedArgv: readonly string[] = ["sh", "-c", trustedCommand];
    const liveAdapter = createHcWorkerAdapter({
      port: wrappedPort(liveFake, () => reportedArgv),
      templates: [template],
    });
    const liveLaunch = await prepareAndLaunch(liveAdapter, request);
    if (liveLaunch.status !== "launched") throw new Error("expected launch");
    reportedArgv = ["sh", "-c", `${trustedCommand} --evil`];
    expect(await liveAdapter.status(request, liveLaunch.handle)).toMatchObject({
      status: "uncertain",
      reason: expect.stringContaining("trusted template command"),
    });
    expect(await liveAdapter.cleanup(request, liveLaunch.handle)).toMatchObject({
      status: "unresolved",
      reason: expect.stringContaining("trusted template command"),
    });
    expect(liveFake.kills).toHaveLength(0);
    expect(liveFake.removes).toHaveLength(0);
    expect(liveFake.terminals()).toHaveLength(1);
  });

  it("refuses an incompatible protocol generation before launch and reports uncertain adoption", async () => {
    const fake = createFakeHcPort({
      generation: 2,
      templates: [{ name: "claude", description: "", command: "claude", error: null }],
    });
    const adapter = createHcWorkerAdapter({ port: fake, templates: [{ name: "claude", description: "", command: "claude", error: null }] });
    const request = frozenIdentity();
    const launched = await prepareAndLaunch(adapter, request);
    expect(launched).toMatchObject({
      status: "failed",
      failure: { code: "version_incompatible" },
      confirmed: true,
      retryable: false,
    });
    expect(fake.launches).toHaveLength(0);
    expect(await adapter.adopt(request)).toMatchObject({ status: "uncertain" });
  });
});
