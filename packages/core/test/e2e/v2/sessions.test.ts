/**
 * End-to-end issue #56 session workflow test through the real isolated compiler/replay helper,
 * the real hc worker adapter and the deterministic fake hc port (file-backed state plus an
 * independent launch ledger). A crash after the first send settles must not resend it; the
 * restarted owner continues the same private session resume id for the second send.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const hostModuleUrl = pathToFileURL(join(repoRoot, "packages/core/dist/v2/durable/host.js")).href;
const hcAdapterModuleUrl = pathToFileURL(join(repoRoot, "packages/core/dist/v2/adapters/hc.js")).href;
const fakeHcModuleUrl = pathToFileURL(join(repoRoot, "packages/core/test/v2/fakes/hc.ts")).href;
const workerFixture = fileURLToPath(new URL("./fixtures/hc-worker.mjs", import.meta.url));

const SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const dev = ctx.session({ role: 'implementer' });",
  "    const output = z.object({ step: z.number(), ok: z.boolean() });",
  "    const first = await dev.send({ prompt: `SECRET_ONE ${goal}`, output });",
  "    const decision = await ctx.gate({ question: 'Continue?', choices: ['yes', 'no'] });",
  "    if (decision !== 'yes') return { first, second: null };",
  "    const second = await dev.send({ prompt: `SECRET_TWO ${goal}`, output });",
  "    return { first, second };",
  "  },",
  "});",
  "",
].join("\n");

const SINGLE_SEND_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const dev = ctx.session({ role: 'implementer' });",
  "    const output = z.object({ step: z.number(), ok: z.boolean() });",
  "    const first = await dev.send({ prompt: `Call one ${goal}`, output });",
  "    return { first };",
  "  },",
  "});",
  "",
].join("\n");

const PARALLEL_SESSION_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ names: z.array(z.string()) }),",
  "  async run(ctx, { names }) {",
  "    const branches = await ctx.parallel(names, async (name) => {",
  "      const dev = ctx.session({ role: 'implementer' });",
  "      const first = await dev.send({",
  "        prompt: `Call one ${name}`,",
  "        output: z.object({ step: z.number(), ok: z.boolean() }),",
  "      });",
  "      const second = await dev.send({",
  "        prompt: `Call two ${name}`,",
  "        output: z.object({ step: z.number(), ok: z.boolean() }),",
  "      });",
  "      return { first, second };",
  "    });",
  "    return { branches };",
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
  readonly workerPath: string;
}

interface FixtureOptions {
  readonly source?: string;
}

interface OwnerMessage {
  readonly kind: string;
  readonly name?: string;
  readonly runId?: string;
  readonly status?: string;
  readonly snapshot?: unknown;
  readonly publicText?: string;
  readonly error?: string;
}

const tempDirs: string[] = [];
const children = new Set<ChildProcess>();

function makeFixture(options: FixtureOptions = {}): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-e2e-session-")));
  chmodSync(base, 0o700);
  tempDirs.push(base);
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
    roles: { implementer: { executor: "hc", target: "hc/session" } },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
    sessionTemplates: ["hc/session"],
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  const sourceFile = join(project, "workflow.ts");
  writeFileSync(sourceFile, options.source ?? SOURCE, { mode: 0o600 });
  const workerDir = join(base, "worker");
  mkdirSync(workerDir, { recursive: true, mode: 0o700 });
  chmodSync(workerDir, 0o700);
  const workerPath = join(workerDir, "hc-worker.mjs");
  copyFileSync(workerFixture, workerPath);
  chmodSync(workerPath, 0o755);
  const ledgerPath = join(base, "hc-launches.jsonl");
  const stateFile = join(fakeDir, "fake-hc-state.json");
  const bootstrapPath = join(base, "owner-bootstrap.mjs");
  writeFileSync(
    bootstrapPath,
    [
      `import { V2Host } from ${JSON.stringify(hostModuleUrl)};`,
      `import { createHcWorkerAdapter } from ${JSON.stringify(hcAdapterModuleUrl)};`,
      `import { createFakeHcPort } from ${JSON.stringify(fakeHcModuleUrl)};`,
      "import { spawnSync } from 'node:child_process';",
      "import { createHash } from 'node:crypto';",
      "import { readFileSync } from 'node:fs';",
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
      "const sessionMode = arg('--session-mode') ?? 'two-step';",
      "const launchMode = arg('--launch-mode') ?? 'normal';",
      "const outcomes = JSON.parse(arg('--outcomes') ?? '[]');",
      "const barrierOnCreated = arg('--barrier-on-created') === '1';",
      "const workerPath = arg('--worker');",
      "const input = JSON.parse(arg('--input-json') ?? '{\"goal\":\"session-e2e\"}');",
      "const send = (message) => { if (typeof process.send === 'function') process.send(message); };",
      "function frame(value) {",
      "  const body = JSON.stringify(value);",
      "  const bytes = Buffer.from(body, 'utf8');",
      "  const digest = createHash('sha256').update(bytes).digest('hex');",
      "  return 'ARGOS_V2_RESULT_BEGIN bytes=' + String(bytes.byteLength) + ' sha256=' + digest + '\\n' + body + '\\nARGOS_V2_RESULT_END\\n';",
      "}",
      "const PREFIX = 'ARGOS_V2_SESSION_V1 ';",
      "const fake = createFakeHcPort({",
      "  statePath: fakeDir,",
      "  ledgerPath,",
      "  templates: ['session'],",
      "  launchBehaviour: launchMode,",
      "  ...(outcomes.length === 0 ? {} : { outcomes }),",
      "  ...(barrierOnCreated ? { onCreated: async () => { send({ kind: 'v2.session.barrier', name: 'remote-created' }); } } : {}),",
      "  successTextFor: (runInput) => {",
      "    if (sessionMode === 'fixture') {",
      "      const result = spawnSync(process.execPath, [workerPath], { input: runInput.argv[1] ?? '', encoding: 'utf8' });",
      "      if (result.status !== 0) throw new Error('worker fixture failed: ' + String(result.stderr ?? '').trim());",
      "      const output = String(result.stdout ?? '');",
      "      const beginMarker = 'ARGOS_V2_RESULT_BEGIN';",
      "      const endMarker = 'ARGOS_V2_RESULT_END';",
      "      const begin = output.indexOf(beginMarker);",
      "      const end = output.indexOf(endMarker, begin);",
      "      if (begin === -1 || end === -1) throw new Error('worker fixture produced no framed result');",
      "      return output.slice(begin, end + endMarker.length);",
      "    }",
      "    const text = runInput.argv[1] ?? '';",
      "    if (!text.startsWith(PREFIX)) throw new Error('missing session prompt envelope');",
      "    const envelope = JSON.parse(text.slice(PREFIX.length));",
      "    if (envelope.resume === null) {",
      "      return frame({ resume: 'private-resume-1', output: { step: 1, ok: true } });",
      "    }",
      "    if (envelope.resume !== 'private-resume-1' || envelope.checkoutNotice === null) {",
      "      return frame({ sessionLost: true });",
      "    }",
      "    return frame({ resume: 'private-resume-1', output: { step: 2, ok: true } });",
      "  },",
      "});",
      "const adapter = createHcWorkerAdapter({",
      "  port: fake,",
      "  templates: [{ name: 'session', description: 'session fixture', command: 'session', error: null }],",
      "});",
      "const host = await V2Host.open({",
      "  home,",
      "  authenticate: () => undefined,",
      "  adapters: { hc: adapter },",
      "  workerPollMs: 10,",
      "});",
      "const source = readFileSync(sourceFile, 'utf8');",
      "const admitted = await host.admit({ requestId, source, cwd, input });",
      "const runId = admitted.runId;",
      "send({ kind: 'v2.session.admitted', runId });",
      "let readySent = false;",
      "let doneSent = false;",
      "function snapshotOf(inspection) {",
      "  const history = inspection.history;",
      "  return {",
      "    status: inspection.state?.status ?? null,",
      "    result: inspection.state?.result ?? null,",
      "    failure: inspection.state?.failure ?? null,",
      "    entries: history === undefined ? [] : history.entries.map((entry) => ({",
      "      kind: entry.kind,",
      "      ordinal: entry.ordinal,",
      "      branchPath: entry.branchPath,",
      "      status: entry.status,",
      "      failure: entry.failure?.code ?? null,",
      "      attempts: entry.attempts,",
      "      launchCount: entry.launchIds.length,",
      "      session: entry.args?.session === true,",
      "      resume: typeof entry.args?.resume === 'string' ? entry.args.resume : null,",
      "      sessionResumeId: typeof entry.sessionResumeId === 'string' ? entry.sessionResumeId : null,",
      "    })),",
      "    attempts: history === undefined ? [] : history.workerAttempts.map((attempt) => ({",
      "      operationKey: attempt.operationKey,",
      "      cleanup: attempt.cleanup,",
      "      stopVerified: attempt.stopVerified === true,",
      "      checkoutHeld: attempt.checkoutHeld,",
      "    })),",
      "  };",
      "}",
      "async function poll() {",
      "  const inspection = await host.inspectRun(runId);",
      "  const history = inspection.history;",
      "  if (!readySent && history !== undefined) {",
      "    const first = history.entries.find((entry) => entry.ordinal === 0 && entry.branchPath === '');",
      "    const pendingGate = history.entries.find((entry) => entry.kind === 'gate' && entry.status === 'pending');",
      "    if (first?.status === 'settled' && pendingGate !== undefined) {",
      "      readySent = true;",
      "      send({ kind: 'v2.session.ready', runId });",
      "    }",
      "  }",
      "  const state = inspection.state;",
      "  if (!doneSent && state !== undefined && ['completed', 'failed', 'suspended', 'cancelled'].includes(state.status)) {",
      "    doneSent = true;",
      "    send({",
      "      kind: 'v2.session.done',",
      "      runId,",
      "      status: state.status,",
      "      snapshot: snapshotOf(inspection),",
      "      publicText: JSON.stringify({ state, events: inspection.events, checkout: inspection.checkout }),",
      "    });",
      "    return;",
      "  }",
      "  setTimeout(() => { void poll(); }, 20);",
      "}",
      "void poll();",
      "process.on('message', async (message) => {",
      "  if (typeof message !== 'object' || message === null) return;",
      "  if (message.kind === 'v2.session.decide') {",
      "    try {",
      "      const inspection = await host.inspectRun(runId);",
      "      const pending = inspection.history?.entries.find((entry) => entry.kind === 'gate' && entry.status === 'pending');",
      "      if (pending?.gateId === null || pending?.gateId === undefined) throw new Error('gate_missing');",
      "      await host.decideGate(runId, pending.gateId, 'yes', { decidedBy: 'operator', decidedVia: 'e2e' });",
      "      send({ kind: 'v2.session.decided', runId });",
      "    } catch (error) {",
      "      send({ kind: 'v2.session.error', runId, error: error?.code ?? 'error' });",
      "    }",
      "    return;",
      "  }",
      "  if (message.kind === 'v2.session.cancel') {",
      "    try {",
      "      const result = await host.cancel(runId);",
      "      send({ kind: 'v2.session.cancelled', runId, status: result.status });",
      "    } catch (error) {",
      "      send({ kind: 'v2.session.error', runId, error: error?.code ?? 'error' });",
      "    }",
      "    return;",
      "  }",
      "  if (message.kind === 'v2.session.release-reply') {",
      "    fake.releaseLaunchReply();",
      "    send({ kind: 'v2.session.reply-released', runId });",
      "    return;",
      "  }",
      "  if (message.kind === 'v2.session.shutdown') {",
      "    await host.close();",
      "    send({ kind: 'v2.session.closed', runId });",
      "    setTimeout(() => process.exit(0), 10);",
      "  }",
      "});",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return { base, home, project, sourceFile, fakeDir, ledgerPath, stateFile, bootstrapPath, workerPath };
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

interface OwnerSpawnOptions {
  readonly sessionMode?: "two-step" | "fixture";
  readonly launchBehaviour?: "normal" | "create-then-lost-reply" | "hold-reply" | "lost-reply-no-create";
  readonly outcomes?: readonly string[];
  readonly barrierOnCreated?: boolean;
  readonly input?: Record<string, unknown>;
}

function spawnOwner(
  fixture: Fixture,
  requestId: string,
  options: OwnerSpawnOptions = {},
): OwnerHandle {
  const child = spawn(
    process.execPath,
    [
      fixture.bootstrapPath,
      "--home",
      fixture.home,
      "--cwd",
      fixture.project,
      "--request-id",
      requestId,
      "--source",
      fixture.sourceFile,
      "--fake-dir",
      fixture.fakeDir,
      "--ledger",
      fixture.ledgerPath,
      "--session-mode",
      options.sessionMode ?? "two-step",
      "--launch-mode",
      options.launchBehaviour ?? "normal",
      "--outcomes",
      JSON.stringify(options.outcomes ?? []),
      "--barrier-on-created",
      options.barrierOnCreated === true ? "1" : "0",
      "--worker",
      fixture.workerPath,
      "--input-json",
      JSON.stringify(options.input ?? { goal: "session-e2e" }),
    ],
    {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: ownerEnvironment(fixture.base),
    },
  );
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
      ...(typeof record["runId"] === "string" ? { runId: record["runId"] } : {}),
      ...(typeof record["status"] === "string" ? { status: record["status"] } : {}),
      ...(typeof record["error"] === "string" ? { error: record["error"] } : {}),
      ...(typeof record["publicText"] === "string" ? { publicText: record["publicText"] } : {}),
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
  const waitForMessage: OwnerHandle["waitForMessage"] = (predicate, label, timeoutMs = 120_000) => {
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

function ledgerRecords(path: string): Array<{ readonly address: string; readonly name: string }> {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  if (text.length === 0) return [];
  return text.split("\n").map((line) => JSON.parse(line) as { readonly address: string; readonly name: string });
}

function stateTerminals(path: string): Array<{ readonly address: string; readonly state: string }> {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { readonly terminals?: unknown };
  return Array.isArray(parsed.terminals)
    ? (parsed.terminals as Array<{ readonly address: string; readonly state: string }>)
    : [];
}

function runWorkerFixture(prompt: string): { readonly status: number | null; readonly stderr: string; readonly body: unknown } {
  const result = spawnSync(process.execPath, [workerFixture], {
    input: prompt,
    encoding: "utf8",
    timeout: 30_000,
  });
  const stdout = result.stdout ?? "";
  const beginMarker = "ARGOS_V2_RESULT_BEGIN";
  const endMarker = "ARGOS_V2_RESULT_END";
  const begin = stdout.indexOf(beginMarker);
  const end = stdout.indexOf(endMarker, begin);
  if (result.status !== 0 || begin === -1 || end === -1) {
    return { status: result.status, stderr: result.stderr ?? "", body: null };
  }
  const lines = stdout.slice(begin, end + endMarker.length).trim().split("\n");
  expect(lines[0]).toMatch(/^ARGOS_V2_RESULT_BEGIN bytes=\d+ sha256=[0-9a-f]{64}$/u);
  expect(lines[lines.length - 1]).toBe("ARGOS_V2_RESULT_END");
  return {
    status: result.status,
    stderr: result.stderr ?? "",
    body: JSON.parse(lines.slice(1, -1).join("\n")) as unknown,
  };
}

async function killOwner(handle: OwnerHandle): Promise<void> {
  if (handle.child.exitCode === null && handle.child.signalCode === null) {
    handle.child.kill("SIGKILL");
  }
  await handle.waitExit();
}

async function shutdownOwner(handle: OwnerHandle): Promise<void> {
  handle.send({ kind: "v2.session.shutdown" });
  await handle.waitForMessage((message) => message.kind === "v2.session.closed", "owner shutdown");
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


describe("v2 issue #56 hc-worker.mjs fixture session protocol", () => {
  it("handles session envelopes and ordinary prompts through disposable local processes", () => {
    const first = runWorkerFixture(
      `ARGOS_V2_SESSION_V1 ${JSON.stringify({
        prompt: "Call one local",
        resume: null,
        checkoutNotice: null,
      })}`,
    );
    expect(first.status, first.stderr).toBe(0);
    const firstBody = first.body as {
      readonly resume: string;
      readonly output: { readonly step: number; readonly ok: boolean };
    };
    expect(firstBody.output).toEqual({ step: 1, ok: true });
    expect(firstBody.resume).toMatch(/^fixture-resume-[0-9a-f]{16}$/u);

    const second = runWorkerFixture(
      `ARGOS_V2_SESSION_V1 ${JSON.stringify({
        prompt: "Call two local",
        resume: firstBody.resume,
        checkoutNotice:
          "the checkout is not held between messages; files may have changed since the previous message",
      })}`,
    );
    expect(second.status, second.stderr).toBe(0);
    expect(second.body).toEqual({
      resume: firstBody.resume,
      output: { step: 2, ok: true },
    });

    const lost = runWorkerFixture(
      `ARGOS_V2_SESSION_V1 ${JSON.stringify({
        prompt: "session lost",
        resume: firstBody.resume,
        checkoutNotice:
          "the checkout is not held between messages; files may have changed since the previous message",
      })}`,
    );
    expect(lost.status, lost.stderr).toBe(0);
    expect(lost.body).toEqual({ sessionLost: true });

    const ordinary = runWorkerFixture("Call one");
    expect(ordinary.status, ordinary.stderr).toBe(0);
    expect(ordinary.body).toEqual({ step: 1, ok: true });
  });
});

describe("v2 issue #56 session process recovery, cancellation and parallel branches", () => {
  it(
    "does not resend a settled session message after daemon death and continues with the private resume id",
    async () => {
      const fixture = makeFixture();
      const first = spawnOwner(fixture, "req-session-crash");
      const admitted = await first.waitForMessage(
        (message) => message.kind === "v2.session.admitted",
        "admission",
      );
      expect(admitted.runId).toBeDefined();
      await first.waitForMessage(
        (message) => message.kind === "v2.session.ready",
        "first session send settled and gate pending",
      );
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      await killOwner(first);
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);

      const restarted = spawnOwner(fixture, "req-session-crash");
      const readmitted = await restarted.waitForMessage(
        (message) => message.kind === "v2.session.admitted",
        "restarted admission",
      );
      expect(readmitted.runId).toBe(admitted.runId);
      await restarted.waitForMessage(
        (message) => message.kind === "v2.session.ready",
        "restarted ready with gate pending",
      );
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);

      restarted.send({ kind: "v2.session.decide" });
      await restarted.waitForMessage(
        (message) => message.kind === "v2.session.decided",
        "gate decision",
      );
      const done = await restarted.waitForMessage(
        (message) => message.kind === "v2.session.done",
        "restarted completion",
      );
      expect(done.status).toBe("completed");
      const snapshot = done.snapshot as {
        status: string;
        result: { value: { first: unknown; second: unknown } };
        entries: Array<{
          kind: string;
          ordinal: number;
          status: string;
          attempts: number;
          launchCount: number;
          session: boolean;
          resume: string | null;
          sessionResumeId: string | null;
        }>;
        attempts: Array<{ operationKey: string; cleanup: string; stopVerified: boolean; checkoutHeld: boolean }>;
      };
      expect(snapshot.status).toBe("completed");
      expect(snapshot.result.value).toEqual({
        first: { step: 1, ok: true },
        second: { step: 2, ok: true },
      });
      const agentEntries = snapshot.entries.filter((entry) => entry.kind === "agent");
      expect(agentEntries).toHaveLength(2);
      expect(agentEntries[0]).toMatchObject({
        ordinal: 0,
        status: "settled",
        attempts: 1,
        launchCount: 1,
        session: true,
        resume: null,
        sessionResumeId: "private-resume-1",
      });
      expect(agentEntries[1]).toMatchObject({
        ordinal: 2,
        status: "settled",
        attempts: 1,
        launchCount: 1,
        session: true,
        resume: "private-resume-1",
        sessionResumeId: "private-resume-1",
      });
      expect(snapshot.attempts).toHaveLength(2);
      for (const attempt of snapshot.attempts) {
        expect(attempt.cleanup).toBe("done");
        expect(attempt.stopVerified).toBe(true);
        expect(attempt.checkoutHeld).toBe(false);
      }
      const ledger = ledgerRecords(fixture.ledgerPath);
      expect(ledger).toHaveLength(2);
      const state = JSON.parse(readFileSync(fixture.stateFile, "utf8")) as {
        terminals?: Array<{ readonly address: string }>;
      };
      // The fake port reconstructs a missing terminal from its ledger on restart, so assert the
      // second launch's own terminal was removed rather than that the fake state file is empty.
      expect((state.terminals ?? []).some((terminal) => terminal.address === ledger[1]?.address)).toBe(false);
      expect(done.publicText ?? "").not.toContain("private-resume-1");
      expect(done.publicText ?? "").not.toContain("SECRET_ONE");
      expect(done.publicText ?? "").not.toContain("SECRET_TWO");
      await shutdownOwner(restarted);
    },
    180_000,
  );

  it(
    "adopts the delivered session terminal after a crash before settlement and keeps exactly one launch",
    async () => {
      const fixture = makeFixture({ source: SINGLE_SEND_SOURCE });
      const first = spawnOwner(fixture, "req-session-pre-settlement", {
        sessionMode: "fixture",
        launchBehaviour: "hold-reply",
        barrierOnCreated: true,
      });
      const admitted = await first.waitForMessage(
        (message) => message.kind === "v2.session.admitted",
        "admission",
      );
      await first.waitForMessage(
        (message) => message.kind === "v2.session.barrier" && message.name === "remote-created",
        "session delivery barrier",
      );
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      await killOwner(first);
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);

      const restarted = spawnOwner(fixture, "req-session-pre-settlement", {
        sessionMode: "fixture",
      });
      const readmitted = await restarted.waitForMessage(
        (message) => message.kind === "v2.session.admitted",
        "restarted admission",
      );
      expect(readmitted.runId).toBe(admitted.runId);
      const done = await restarted.waitForMessage(
        (message) => message.kind === "v2.session.done",
        "restarted completion",
      );
      expect(done.status).toBe("completed");
      const snapshot = done.snapshot as {
        status: string;
        result: { value: { first: { step: number; ok: boolean } } };
        entries: Array<{
          status: string;
          attempts: number;
          launchCount: number;
          session: boolean;
          resume: string | null;
          sessionResumeId: string | null;
        }>;
        attempts: Array<{ cleanup: string; stopVerified: boolean; checkoutHeld: boolean }>;
      };
      expect(snapshot.status).toBe("completed");
      expect(snapshot.result.value).toEqual({ first: { step: 1, ok: true } });
      expect(snapshot.entries).toHaveLength(1);
      expect(snapshot.entries[0]).toMatchObject({
        status: "settled",
        attempts: 1,
        launchCount: 1,
        session: true,
        resume: null,
      });
      expect(snapshot.entries[0]?.sessionResumeId).toMatch(/^fixture-resume-/u);
      expect(snapshot.attempts).toHaveLength(1);
      expect(snapshot.attempts[0]).toMatchObject({
        cleanup: "done",
        stopVerified: true,
        checkoutHeld: false,
      });
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      expect(stateTerminals(fixture.stateFile)).toHaveLength(0);
      expect(done.publicText ?? "").not.toContain(snapshot.entries[0]?.sessionResumeId ?? "none");
      expect(done.publicText ?? "").not.toContain("Call one");
      await shutdownOwner(restarted);
    },
    180_000,
  );

  it(
    "cancels an in-flight session send, cleans the terminal and never relaunches",
    async () => {
      const fixture = makeFixture({ source: SINGLE_SEND_SOURCE });
      const owner = spawnOwner(fixture, "req-session-cancel", {
        sessionMode: "fixture",
        launchBehaviour: "hold-reply",
        outcomes: ["running"],
        barrierOnCreated: true,
      });
      await owner.waitForMessage(
        (message) => message.kind === "v2.session.admitted",
        "admission",
      );
      await owner.waitForMessage(
        (message) => message.kind === "v2.session.barrier" && message.name === "remote-created",
        "session delivery barrier",
      );
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      owner.send({ kind: "v2.session.cancel" });
      const cancelled = await owner.waitForMessage(
        (message) => message.kind === "v2.session.cancelled",
        "cancellation",
      );
      expect(cancelled.status).toBe("cancelled");
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      expect(stateTerminals(fixture.stateFile)).toHaveLength(0);

      owner.send({ kind: "v2.session.release-reply" });
      await owner.waitForMessage(
        (message) => message.kind === "v2.session.reply-released",
        "delayed launch reply release",
      );
      const done = await owner.waitForMessage(
        (message) => message.kind === "v2.session.done",
        "cancelled terminal state",
      );
      expect(done.status).toBe("cancelled");
      const snapshot = done.snapshot as {
        status: string;
        attempts: Array<{ cleanup: string }>;
      };
      expect(snapshot.status).toBe("cancelled");
      expect(snapshot.attempts).toMatchObject([{ cleanup: "done" }]);
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(1);
      expect(stateTerminals(fixture.stateFile)).toHaveLength(0);
      await shutdownOwner(owner);
    },
    180_000,
  );

  it(
    "keeps session continuity branch-local across parallel branches with the hc-worker fixture",
    async () => {
      const fixture = makeFixture({ source: PARALLEL_SESSION_SOURCE });
      const owner = spawnOwner(fixture, "req-session-parallel", {
        sessionMode: "fixture",
        input: { names: ["alpha", "beta"] },
      });
      await owner.waitForMessage(
        (message) => message.kind === "v2.session.admitted",
        "admission",
      );
      const done = await owner.waitForMessage(
        (message) => message.kind === "v2.session.done",
        "parallel completion",
        180_000,
      );
      expect(done.status).toBe("completed");
      const snapshot = done.snapshot as {
        status: string;
        result: {
          value: {
            branches: Array<{
              first: { step: number; ok: boolean };
              second: { step: number; ok: boolean };
            }>;
          };
        };
        entries: Array<{
          kind: string;
          branchPath: string;
          ordinal: number;
          status: string;
          attempts: number;
          launchCount: number;
          session: boolean;
          resume: string | null;
          sessionResumeId: string | null;
        }>;
        attempts: Array<{ cleanup: string; stopVerified: boolean; checkoutHeld: boolean }>;
      };
      expect(snapshot.status).toBe("completed");
      expect(snapshot.result.value).toEqual({
        branches: [
          { first: { step: 1, ok: true }, second: { step: 2, ok: true } },
          { first: { step: 1, ok: true }, second: { step: 2, ok: true } },
        ],
      });
      const agentEntries = snapshot.entries.filter((entry) => entry.kind === "agent");
      expect(agentEntries).toHaveLength(4);
      const alphaFirst = agentEntries.find(
        (entry) => entry.branchPath === "0.0" && entry.ordinal === 0,
      );
      const alphaSecond = agentEntries.find(
        (entry) => entry.branchPath === "0.0" && entry.ordinal === 1,
      );
      const betaFirst = agentEntries.find(
        (entry) => entry.branchPath === "0.1" && entry.ordinal === 0,
      );
      const betaSecond = agentEntries.find(
        (entry) => entry.branchPath === "0.1" && entry.ordinal === 1,
      );
      for (const first of [alphaFirst, betaFirst]) {
        expect(first).toMatchObject({
          status: "settled",
          attempts: 1,
          launchCount: 1,
          session: true,
          resume: null,
        });
        expect(first?.sessionResumeId).toMatch(/^fixture-resume-[0-9a-f]{16}$/u);
      }
      expect(alphaFirst?.sessionResumeId).not.toBe(betaFirst?.sessionResumeId);
      expect(alphaSecond).toMatchObject({
        status: "settled",
        attempts: 1,
        launchCount: 1,
        session: true,
        resume: alphaFirst?.sessionResumeId,
        sessionResumeId: alphaFirst?.sessionResumeId,
      });
      expect(betaSecond).toMatchObject({
        status: "settled",
        attempts: 1,
        launchCount: 1,
        session: true,
        resume: betaFirst?.sessionResumeId,
        sessionResumeId: betaFirst?.sessionResumeId,
      });
      expect(snapshot.attempts).toHaveLength(4);
      for (const attempt of snapshot.attempts) {
        expect(attempt.cleanup).toBe("done");
        expect(attempt.stopVerified).toBe(true);
        expect(attempt.checkoutHeld).toBe(false);
      }
      expect(ledgerRecords(fixture.ledgerPath)).toHaveLength(4);
      expect(stateTerminals(fixture.stateFile)).toHaveLength(0);
      expect(done.publicText ?? "").not.toContain(alphaFirst?.sessionResumeId ?? "none");
      expect(done.publicText ?? "").not.toContain(betaFirst?.sessionResumeId ?? "none");
      expect(done.publicText ?? "").not.toContain("Call one");
      await shutdownOwner(owner);
    },
    180_000,
  );

});
