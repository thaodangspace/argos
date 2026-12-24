/**
 * Phase 10 end-to-end worker-process tests: a real owner process drives the hc adapter through
 * the deterministic fake hc port (file-backed terminal state plus an independent JSONL launch
 * ledger), uses named IPC barriers around remote creation/cancellation/reply release, and proves
 * unique adoption after SIGKILL, zero launches after the cancellation fence, cleanup on success
 * and explicit unresolved cleanup without claiming rollback. Every child and temporary home is
 * removed in afterEach; no live hc core, socket or external agent is used.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const hostModuleUrl = pathToFileURL(join(repoRoot, "packages/core/dist/v2/durable/host.js")).href;
const hcAdapterModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/dist/v2/adapters/hc.js"),
).href;
const fakeHcModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/test/v2/fakes/hc.ts"),
).href;
const ownerModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/dist/v2/daemon/owner.js"),
).href;

const SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: z.object({ areas: z.array(z.string()).max(4) }) });",
  "    return { plan };",
  "  },",
  "});",
  "",
].join("\n");

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
  readonly sourceFile: string;
  readonly fakeDir: string;
  readonly ledgerPath: string;
  readonly stateFile: string;
  readonly bootstrapPath: string;
}

interface OwnerMessage {
  readonly kind: string;
  readonly name?: string;
  readonly status?: string;
  readonly runId?: string;
  readonly snapshot?: unknown;
  readonly error?: string;
}

const tempDirs: string[] = [];
const children = new Set<ChildProcess>();

function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "argos-v2-phase10-e2e-"));
  tempDirs.push(base);
  chmodSync(base, 0o700);
  const home = join(base, "v2home");
  const project = join(base, "project");
  const fakeDir = join(base, "fake-hc");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  mkdirSync(fakeDir, { recursive: true, mode: 0o700 });
  const policy = {
    version: 1,
    allowedProjectRoots: [project],
    roles: { planner: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  const sourceFile = join(project, "workflow.ts");
  writeFileSync(sourceFile, SOURCE, { mode: 0o600 });
  const ledgerPath = join(base, "hc-launches.jsonl");
  const stateFile = join(fakeDir, "fake-hc-state.json");
  const bootstrapPath = join(base, "owner-bootstrap.mjs");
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
      "const home = arg('--home');",
      "const cwd = arg('--cwd');",
      "const requestId = arg('--request-id');",
      "const sourceFile = arg('--source');",
      "const fakeDir = arg('--fake-dir');",
      "const ledgerPath = arg('--ledger');",
      "const launchMode = arg('--launch-mode') ?? 'normal';",
      "const holdCreated = arg('--hold-created') === '1';",
      "const cleanupFailure = arg('--cleanup-failure') ?? 'none';",
      "const outcome = arg('--outcome') ?? 'success';",
      "const send = (message) => {",
      "  if (typeof process.send === 'function') process.send(message);",
      "};",
      "let neverResolve;",
      "const never = new Promise((resolve) => { neverResolve = resolve; });",
      "let runId;",
      "let doneSent = false;",
      "const resultBody = JSON.stringify({ areas: ['auth', 'session'] });",
      "const resultBytes = Buffer.from(resultBody, 'utf8');",
      "const resultDigest = createHash('sha256').update(resultBytes).digest('hex');",
      "const successText = 'ARGOS_V2_RESULT_BEGIN bytes=' + String(resultBytes.byteLength) + ' sha256=' + resultDigest + '\\n' + resultBody + '\\nARGOS_V2_RESULT_END\\n';",
      "const fake = createFakeHcPort({",
      "  statePath: fakeDir,",
      "  ledgerPath,",
      "  templates: ['claude'],",
      "  launchBehaviour: launchMode,",
      "  outcomes: [outcome],",
      "  cleanupFailure,",
      "  successText,",
      "  onCreated: async () => {",
      "    send({ kind: 'v2.hc.barrier', name: 'remote-created' });",
      "    if (holdCreated) await never;",
      "  },",
      "});",
      "const adapter = createHcWorkerAdapter({",
      "  port: fake,",
      "  templates: [{ name: 'claude', description: 'claude', command: 'claude', error: null }],",
      "});",
      "const host = await V2Host.open({",
      "  home,",
      "  authenticate: () => undefined,",
      "  adapters: { hc: adapter },",
      "  workerPollMs: 10,",
      "});",
      "const source = readFileSync(sourceFile, 'utf8');",
      "const admitted = await host.admit({ requestId, source, cwd, input: { goal: 'login flow' } });",
      "runId = admitted.runId;",
      "send({ kind: 'v2.hc.admitted', runId });",
      "async function pollDone() {",
      "  if (!doneSent) {",
      "    const state = await host.getRunState(runId);",
      "    if (state !== undefined && (state.status === 'completed' || state.status === 'failed' || state.status === 'suspended')) {",
      "      doneSent = true;",
      "      send({ kind: 'v2.hc.done', runId, status: state.status });",
      "      return;",
      "    }",
      "  }",
      "  setTimeout(() => { void pollDone(); }, 20);",
      "}",
      "void pollDone();",
      "process.on('message', async (message) => {",
      "  if (typeof message !== 'object' || message === null) return;",
      "  const kind = message.kind;",
      "  if (kind === 'v2.hc.cancel') {",
      "    try {",
      "      const result = await host.cancel(runId);",
      "      send({ kind: 'v2.hc.cancelled', runId, status: result.status });",
      "    } catch (error) {",
      "      send({ kind: 'v2.hc.error', runId, error: error?.code ?? 'error' });",
      "    }",
      "    return;",
      "  }",
      "  if (kind === 'v2.hc.release-reply') {",
      "    fake.releaseLaunchReply();",
      "    send({ kind: 'v2.hc.reply-released', runId });",
      "    return;",
      "  }",
      "  if (kind === 'v2.hc.snapshot') {",
      "    const history = await host.getHistory(runId);",
      "    const snapshot = history === undefined ? null : {",
      "      status: history.status,",
      "      failure: history.failure === null ? null : history.failure.code,",
      "      resultPresent: history.result !== null,",
      "      fenceCancelled: history.fence.cancelled,",
      "      entries: history.entries.map((entry) => ({",
      "        status: entry.status,",
      "        attempt: entry.attempt,",
      "        attempts: entry.attempts,",
      "        launchCount: entry.launchIds.length,",
      "        attemptFailures: entry.attemptFailures.map((failure) => failure.failure.code),",
      "      })),",
      "      attempts: history.workerAttempts.map((attempt) => ({",
      "        launchId: attempt.launchId,",
      "        attempt: attempt.attempt,",
      "        phase: attempt.phase,",
      "        crossed: attempt.crossed,",
      "        cleanup: attempt.cleanup,",
      "        hasHandle: attempt.handle !== null,",
      "        name: attempt.name,",
      "      })),",
      "      unresolved: history.unresolvedWorkers.map((worker) => ({",
      "        launchId: worker.launchId,",
      "        attempt: worker.attempt,",
      "        executor: worker.executor,",
      "        target: worker.target,",
      "        name: worker.name,",
      "        hasHandle: worker.handle !== null,",
      "      })),",
      "    };",
      "    send({ kind: 'v2.hc.snapshot', runId, snapshot });",
      "    return;",
      "  }",
      "  if (kind === 'v2.hc.shutdown') {",
      "    await host.close();",
      "    send({ kind: 'v2.hc.closed', runId });",
      "    setTimeout(() => process.exit(0), 10);",
      "  }",
      "});",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return { base, home, project, sourceFile, fakeDir, ledgerPath, stateFile, bootstrapPath };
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
  readonly messages: OwnerMessage[];
  send(message: Record<string, unknown>): void;
  waitForMessage(
    predicate: (message: OwnerMessage) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<OwnerMessage>;
  waitExit(): Promise<{ readonly code: number | null; readonly signal: string | null }>;
}

function spawnOwner(
  fixture: Fixture,
  options: {
    readonly requestId: string;
    readonly launchMode?: string;
    readonly holdCreated?: boolean;
    readonly cleanupFailure?: string;
    readonly outcome?: string;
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
    "--fake-dir",
    fixture.fakeDir,
    "--ledger",
    fixture.ledgerPath,
    "--launch-mode",
    options.launchMode ?? "normal",
    "--hold-created",
    options.holdCreated === true ? "1" : "0",
    "--cleanup-failure",
    options.cleanupFailure ?? "none",
    "--outcome",
    options.outcome ?? "success",
  ];
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: ownerEnvironment(fixture.base),
  });
  children.add(child);
  const messages: OwnerMessage[] = [];
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  let resolveExit: ((value: { readonly code: number | null; readonly signal: string | null }) => void) | undefined;
  const exited = new Promise<{ readonly code: number | null; readonly signal: string | null }>((resolve) => {
    resolveExit = resolve;
  });
  const waiters = new Set<{
    readonly predicate: (message: OwnerMessage) => boolean;
    readonly resolve: (message: OwnerMessage) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  child.on("message", (raw: unknown) => {
    if (typeof raw !== "object" || raw === null) return;
    const record = raw as Record<string, unknown>;
    if (typeof record["kind"] !== "string") return;
    const message: OwnerMessage = {
      kind: record["kind"] as string,
      ...(typeof record["name"] === "string" ? { name: record["name"] } : {}),
      ...(typeof record["status"] === "string" ? { status: record["status"] } : {}),
      ...(typeof record["runId"] === "string" ? { runId: record["runId"] } : {}),
      ...(typeof record["error"] === "string" ? { error: record["error"] } : {}),
      ...(record["snapshot"] === undefined ? {} : { snapshot: record["snapshot"] }),
    };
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
      const wrapped = (message: OwnerMessage) => {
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
    send: (message) => {
      if (typeof child.send === "function") child.send(message);
    },
    waitForMessage,
    waitExit: () => exited,
  };
}

function ledgerRecords(path: string): Array<{ readonly address: string; readonly name: string; readonly labels: Record<string, string> }> {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  if (text.length === 0) return [];
  return text.split("\n").map((line) => JSON.parse(line) as { readonly address: string; readonly name: string; readonly labels: Record<string, string> });
}

function stateTerminals(path: string): Array<{ readonly address: string; readonly state: string; readonly reason: string | null }> {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { readonly terminals?: unknown };
  return Array.isArray(parsed.terminals)
    ? (parsed.terminals as Array<{ readonly address: string; readonly state: string; readonly reason: string | null }>)
    : [];
}

async function killOwner(handle: OwnerHandle): Promise<void> {
  if (handle.child.exitCode === null && handle.child.signalCode === null) {
    handle.child.kill("SIGKILL");
  }
  await handle.waitExit();
}

async function shutdownOwner(handle: OwnerHandle): Promise<void> {
  handle.send({ kind: "v2.hc.shutdown" });
  await handle.waitForMessage((message) => message.kind === "v2.hc.closed", "owner shutdown");
  await handle.waitExit();
}

afterEach(async () => {
  for (const child of [...children]) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    children.delete(child);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2 Phase 10 hc worker process recovery and cancellation", () => {
  it(
    "kills after remote creation before the launch reply, then adopts the unique labelled terminal without a second launch and cleans it up",
    async () => {
      const fixture = makeFixture();
      const first = spawnOwner(fixture, {
        requestId: "req-hc-kill-adopt",
        launchMode: "normal",
        holdCreated: true,
      });
      await first.waitForMessage(
        (message) => message.kind === "v2.hc.barrier" && message.name === "remote-created",
        "remote creation barrier",
      );
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      expect(stateTerminals(fixture.stateFile)).toHaveLength(1);
      await killOwner(first);
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);

      const restarted = spawnOwner(fixture, {
        requestId: "req-hc-kill-adopt",
        launchMode: "normal",
        holdCreated: false,
      });
      const done = await restarted.waitForMessage(
        (message) => message.kind === "v2.hc.done",
        "restarted completion",
      );
      expect(done.status).toBe("completed");
      restarted.send({ kind: "v2.hc.snapshot" });
      const snapshotMessage = await restarted.waitForMessage(
        (message) => message.kind === "v2.hc.snapshot",
        "restarted snapshot",
      );
      const snapshot = snapshotMessage.snapshot as {
        status: string;
        resultPresent: boolean;
        entries: Array<{ status: string; attempt: number; attempts: number; launchCount: number }>;
        attempts: Array<{ launchId: string; attempt: number; phase: string; crossed: boolean; cleanup: string }>;
        unresolved: unknown[];
      };
      expect(snapshot.status).toBe("completed");
      expect(snapshot.resultPresent).toBe(true);
      expect(snapshot.entries).toMatchObject([
        { status: "settled", attempt: 1, attempts: 1, launchCount: 1 },
      ]);
      expect(snapshot.attempts).toMatchObject([
        { launchId: expect.stringContaining("#1"), attempt: 1, phase: "settled", crossed: true, cleanup: "done" },
      ]);
      expect(snapshot.unresolved).toHaveLength(0);
      const ledger = ledgerRecords(fixture.ledgerPath);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]?.labels["argos/v2/attempt"]).toBe("1");
      expect(ledger[0]?.name).toMatch(/^argos-[0-9a-f]{16}$/u);
      expect(stateTerminals(fixture.stateFile)).toHaveLength(0);
      await shutdownOwner(restarted);
    },
    120_000,
  );

  it(
    "races cancellation with a delayed launch reply, removes the in-flight terminal after the fence and never launches again",
    async () => {
      const fixture = makeFixture();
      const owner = spawnOwner(fixture, {
        requestId: "req-hc-cancel-delayed",
        launchMode: "hold-reply",
        outcome: "running",
      });
      await owner.waitForMessage((message) => message.kind === "v2.hc.admitted", "admission");
      await owner.waitForMessage(
        (message) => message.kind === "v2.hc.barrier" && message.name === "remote-created",
        "remote creation barrier",
      );
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      owner.send({ kind: "v2.hc.cancel" });
      const cancelled = await owner.waitForMessage(
        (message) => message.kind === "v2.hc.cancelled",
        "cancellation completion",
      );
      expect(cancelled.status).toBe("cancelled");
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      expect(stateTerminals(fixture.stateFile)).toHaveLength(0);

      owner.send({ kind: "v2.hc.release-reply" });
      await owner.waitForMessage(
        (message) => message.kind === "v2.hc.reply-released",
        "delayed reply release",
      );
      owner.send({ kind: "v2.hc.snapshot" });
      const snapshotMessage = await owner.waitForMessage(
        (message) => message.kind === "v2.hc.snapshot",
        "cancelled snapshot",
      );
      const snapshot = snapshotMessage.snapshot as {
        status: string;
        resultPresent: boolean;
        fenceCancelled: boolean;
        attempts: Array<{ attempt: number; crossed: boolean; cleanup: string }>;
        unresolved: unknown[];
      };
      expect(snapshot.status).toBe("cancelled");
      expect(snapshot.resultPresent).toBe(false);
      expect(snapshot.fenceCancelled).toBe(true);
      expect(snapshot.attempts).toMatchObject([{ attempt: 1, crossed: true, cleanup: "done" }]);
      expect(snapshot.unresolved).toHaveLength(0);
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      expect(stateTerminals(fixture.stateFile)).toHaveLength(0);
      await shutdownOwner(owner);
    },
    120_000,
  );

  it(
    "records explicit unresolved cleanup after cancellation when terminal removal is refused",
    async () => {
      const fixture = makeFixture();
      const owner = spawnOwner(fixture, {
        requestId: "req-hc-unresolved",
        launchMode: "hold-reply",
        outcome: "running",
        cleanupFailure: "remove",
      });
      await owner.waitForMessage((message) => message.kind === "v2.hc.admitted", "admission");
      await owner.waitForMessage(
        (message) => message.kind === "v2.hc.barrier" && message.name === "remote-created",
        "remote creation barrier",
      );
      owner.send({ kind: "v2.hc.cancel" });
      const cancelled = await owner.waitForMessage(
        (message) => message.kind === "v2.hc.cancelled",
        "cancellation completion",
      );
      expect(cancelled.status).toBe("cancelled");
      owner.send({ kind: "v2.hc.snapshot" });
      const snapshotMessage = await owner.waitForMessage(
        (message) => message.kind === "v2.hc.snapshot",
        "unresolved snapshot",
      );
      const snapshot = snapshotMessage.snapshot as {
        status: string;
        fenceCancelled: boolean;
        attempts: Array<{ cleanup: string; hasHandle: boolean }>;
        unresolved: Array<{ launchId: string; attempt: number; executor: string; target: string; hasHandle: boolean }>;
      };
      expect(snapshot.status).toBe("cancelled");
      expect(snapshot.fenceCancelled).toBe(true);
      expect(snapshot.attempts).toMatchObject([{ cleanup: "unresolved", hasHandle: true }]);
      expect(snapshot.unresolved).toHaveLength(1);
      expect(snapshot.unresolved[0]).toMatchObject({
        launchId: expect.stringContaining("#1"),
        attempt: 1,
        executor: "hc",
        target: "hc/claude",
        hasHandle: true,
      });
      const ledger = ledgerRecords(fixture.ledgerPath);
      expect(ledger).toHaveLength(1);
      const remaining = stateTerminals(fixture.stateFile);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.state).toBe("finished");
      expect(remaining[0]?.reason).toBe("killed");
      owner.send({ kind: "v2.hc.release-reply" });
      await owner.waitForMessage(
        (message) => message.kind === "v2.hc.reply-released",
        "delayed reply release",
      );
      await shutdownOwner(owner);
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
    },
    120_000,
  );

  it(
    "forwards injected adapters and workerPollMs through startDaemonOwner defaultOpenHost",
    async () => {
      const fixture = makeFixture();
      const ownerBootstrapPath = join(fixture.base, "default-owner-bootstrap.mjs");
      writeFileSync(
        ownerBootstrapPath,
        [
          `import { startDaemonOwner } from ${JSON.stringify(ownerModuleUrl)};`,
          `import { createHcWorkerAdapter } from ${JSON.stringify(hcAdapterModuleUrl)};`,
          `import { createFakeHcPort } from ${JSON.stringify(fakeHcModuleUrl)};`,
          `import { readFileSync } from "node:fs";`,
          "function arg(name) {",
          "  const index = process.argv.indexOf(name);",
          "  return index === -1 ? undefined : process.argv[index + 1];",
          "}",
          "const home = arg('--home');",
          "const cwd = arg('--cwd');",
          "const requestId = arg('--request-id');",
          "const sourceFile = arg('--source');",
          "const fakeDir = arg('--fake-dir');",
          "const ledgerPath = arg('--ledger');",
          "const pollMs = Number(arg('--poll-ms'));",
          "const send = (message) => { if (typeof process.send === 'function') process.send(message); };",
          "const delays = [];",
          "const clock = {",
          "  now: () => Date.now(),",
          "  setTimer(callback, delayMs, options) {",
          "    delays.push(delayMs);",
          "    const timer = setTimeout(callback, delayMs);",
          "    timer.unref?.();",
          "    return () => clearTimeout(timer);",
          "  },",
          "};",
          "const fake = createFakeHcPort({",
          "  statePath: fakeDir,",
          "  ledgerPath,",
          "  templates: ['claude'],",
          "  outcomes: ['running'],",
          "});",
          "const adapter = createHcWorkerAdapter({",
          "  port: fake,",
          "  templates: [{ name: 'claude', description: 'claude', command: 'claude', error: null }],",
          "});",
          "let ownerRef;",
          "const started = await startDaemonOwner({",
          "  home,",
          "  clock,",
          "  adapters: { hc: adapter },",
          "  workerPollMs: pollMs,",
          "  acquireLock: async () => ({",
          "    kind: 'acquired',",
          "    lock: { path: 'test.lock', pid: process.pid, mechanism: 'fcntl', release: async () => undefined },",
          "  }),",
          "  recover: async ({ host }) => {",
          "    const source = readFileSync(sourceFile, 'utf8');",
          "    const admitted = await host.admit({ requestId, source, cwd, input: { goal: 'login flow' } });",
          "    for (let attempt = 0; attempt < 1000; attempt += 1) {",
          "      if (delays.includes(pollMs) && fake.launches.length === 1) break;",
          "      await new Promise((resolve) => setTimeout(resolve, 10));",
          "    }",
          "    send({",
          "      kind: 'v2.owner.injected',",
          "      runId: admitted.runId,",
          "      launches: fake.launches.length,",
          "      pollObserved: delays.includes(pollMs),",
          "    });",
          "  },",
          "});",
          "if (started.kind !== 'owner') {",
          "  send({ kind: 'v2.owner.failed', status: started.kind });",
          "  process.exit(1);",
          "}",
          "ownerRef = started.owner;",
          "send({ kind: 'v2.owner.ready', pid: started.owner.pid });",
          "process.on('message', async (message) => {",
          "  if (typeof message !== 'object' || message === null) return;",
          "  if (message.kind === 'v2.owner.stop') {",
          "    await ownerRef.stop();",
          "    send({ kind: 'v2.owner.closed' });",
          "    setTimeout(() => process.exit(0), 10);",
          "  }",
          "});",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      const child = spawn(
        process.execPath,
        [
          ownerBootstrapPath,
          "--home",
          fixture.home,
          "--cwd",
          fixture.project,
          "--request-id",
          "req-default-owner-injection",
          "--source",
          fixture.sourceFile,
          "--fake-dir",
          fixture.fakeDir,
          "--ledger",
          fixture.ledgerPath,
          "--poll-ms",
          "23",
        ],
        { stdio: ["ignore", "pipe", "pipe", "ipc"], env: ownerEnvironment(fixture.base) },
      );
      children.add(child);
      const messages: OwnerMessage[] = [];
      const waiters = new Set<{
        readonly predicate: (message: OwnerMessage) => boolean;
        readonly resolve: (message: OwnerMessage) => void;
        readonly reject: (error: Error) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }>();
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("message", (raw: unknown) => {
        if (typeof raw !== "object" || raw === null) return;
        const record = raw as Record<string, unknown>;
        if (typeof record["kind"] !== "string") return;
        const message = record as unknown as OwnerMessage;
        messages.push(message);
        for (const waiter of waiters) {
          if (waiter.predicate(message)) {
            clearTimeout(waiter.timer);
            waiters.delete(waiter);
            waiter.resolve(message);
          }
        }
      });
      const exited = new Promise<{ readonly code: number | null }>((resolve) => {
        child.on("exit", (code) => {
          children.delete(child);
          resolve({ code });
          for (const waiter of waiters) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error(`default owner exited early; stderr=${stderr.slice(0, 800)}`));
            waiters.delete(waiter);
          }
        });
      });
      const waitFor = (predicate: (message: OwnerMessage) => boolean, label: string): Promise<OwnerMessage> => {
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
          }, 60_000);
          const wrapped = (message: OwnerMessage) => {
            const matched = predicate(message);
            if (matched) clearTimeout(timer);
            return matched;
          };
          waiters.add({ predicate: wrapped, resolve, reject, timer });
        });
      };
      try {
        const injected = await waitFor((message) => message.kind === "v2.owner.injected", "default owner injection");
        const injectedRecord = injected as unknown as {
          readonly launches?: number;
          readonly pollObserved?: boolean;
        };
        expect(injectedRecord.launches).toBe(1);
        expect(injectedRecord.pollObserved).toBe(true);
        expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
        await waitFor((message) => message.kind === "v2.owner.ready", "default owner ready");
        if (typeof child.send === "function") child.send({ kind: "v2.owner.stop" });
        await waitFor((message) => message.kind === "v2.owner.closed", "default owner closed");
        const exit = await exited;
        expect(exit.code).toBe(0);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }
        await exited.catch(() => undefined);
      }
    },
    120_000,
  );
});
