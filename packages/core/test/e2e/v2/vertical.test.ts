/**
 * Phase 11 E2E vertical slice: real CLI clients against the authenticated auto-daemon, one
 * storage owner under a 20-client cold race, durable idempotency receipts, public bounded status,
 * terminal-only wait through real RPC, and the three crash windows against a file-backed test
 * executor with an independent launch ledger and named barriers. No fake env switch is shipped;
 * the test executor is injected into an in-test owner process. All sockets, homes and children
 * are fresh private temp resources cleaned in afterEach.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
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
import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const cliEntry = join(repoRoot, "packages/cli/dist/index.js");
const coreDist = join(repoRoot, "packages/core/dist/v2");
const hostModuleUrl = pathToFileURL(join(coreDist, "durable/host.js")).href;
const ownerModuleUrl = pathToFileURL(join(coreDist, "daemon/owner.js")).href;
const hcAdapterModuleUrl = pathToFileURL(join(coreDist, "adapters/hc.js")).href;
const resultModuleUrl = pathToFileURL(join(coreDist, "adapters/result.js")).href;
const fakeHcModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/test/v2/fakes/hc.ts"),
).href;
const sourceFixture = readFileSync(
  fileURLToPath(new URL("./fixtures/two-calls.ts.txt", import.meta.url)),
  "utf8",
);

const tempRoots: string[] = [];
const children = new Set<ChildProcess>();
const cleanupPids = new Set<number>();

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
}

function makeTempRoot(): string {
  const root = realpathSync(mkdtempSync(join("/tmp", "argos-v2-e2e-v11-")));
  chmodSync(root, 0o700);
  tempRoots.push(root);
  return root;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function psTable(): string {
  const result =
    process.platform === "darwin"
      ? spawnSync("ps", ["-ax", "-o", "pid=,args="], { encoding: "utf8" })
      : spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  return result.stdout ?? "";
}

function psPidsContaining(needle: string): number[] {
  const pids: number[] = [];
  for (const line of psTable().split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    if (match[2].includes(needle)) pids.push(Number(match[1]));
  }
  return pids;
}

async function waitPidDead(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (pidAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`pid ${String(pid)} did not exit`);
    await sleep(20);
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

function cleanupProcessTreeForRoot(root: string): void {
  for (const child of [...children]) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const pid of cleanupPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const leftovers = psPidsContaining(root).filter((pid) => pidAlive(pid));
    if (leftovers.length === 0) break;
    for (const pid of leftovers) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

afterEach(async () => {
  for (const root of [...tempRoots]) cleanupProcessTreeForRoot(root);
  const deadline = Date.now() + 5_000;
  for (;;) {
    const leftovers = tempRoots.flatMap((root) =>
      psPidsContaining(root).filter((pid) => pidAlive(pid)),
    );
    if (leftovers.length === 0) break;
    if (Date.now() > deadline) {
      throw new Error(`test processes still reference temp roots: ${leftovers.join(",")}`);
    }
    for (const pid of leftovers) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await sleep(25);
  }
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  children.clear();
  cleanupPids.clear();
});

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
  readonly workflowFile: string;
  readonly tmp: string;
  readonly fakeDir: string;
  readonly ledgerPath: string;
  readonly bootstrapPath: string;
  readonly configPath: string;
}

function makeFixture(): Fixture {
  const base = makeTempRoot();
  const home = join(base, "v2home");
  const project = join(base, "project");
  const tmp = join(base, "tmp");
  const fakeDir = join(base, "fake-hc");
  for (const dir of [home, project, tmp, fakeDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const realProject = realpathSync(project);
  const policy = {
    version: 1,
    allowedProjectRoots: [realProject],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  const workflowFile = join(realProject, "workflow.ts");
  writeFileSync(workflowFile, sourceFixture, { mode: 0o600 });
  const ledgerPath = join(base, "hc-launches.jsonl");
  const bootstrapPath = join(base, "owner-bootstrap.mjs");
  const configPath = join(base, "owner-config.json");
  writeFileSync(
    bootstrapPath,
    [
      `import { V2Host } from ${JSON.stringify(hostModuleUrl)};`,
      `import { startDaemonOwner } from ${JSON.stringify(ownerModuleUrl)};`,
      `import { createHcWorkerAdapter } from ${JSON.stringify(hcAdapterModuleUrl)};`,
      `import { encodeFramedStructuredResult } from ${JSON.stringify(resultModuleUrl)};`,
      `import { createFakeHcPort } from ${JSON.stringify(fakeHcModuleUrl)};`,
      `import { createHash } from "node:crypto";`,
      `import { readFileSync } from "node:fs";`,
      "const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "const send = (message) => { if (typeof process.send === 'function') process.send(message); };",
      "let neverResolve; const never = new Promise((resolve) => { neverResolve = resolve; });",
      "let barrierUsed = false;",
      "async function arrive(name) {",
      "  if (barrierUsed) return;",
      "  barrierUsed = true;",
      "  send({ kind: 'v2.v.barrier', name });",
      "  await never;",
      "}",
      "const barrier = config.barrier ?? 'none';",
      "function wrapPort(fake) {",
      "  return {",
      "    routingIdentity: fake.routingIdentity,",
      "    hello: () => fake.hello(),",
      "    serverStatus: () => fake.serverStatus(),",
      "    templatesList: () => fake.templatesList(),",
      "    runTerminal: (input) => fake.runTerminal(input),",
      "    getTerminal: (terminal) => fake.getTerminal(terminal),",
      "    listTerminals: (options) => fake.listTerminals(options),",
      "    sendText: (input) => fake.sendText(input),",
      "    readTerminal: async (terminal, options) => {",
      "      const found = fake.terminals().find((entry) => entry.address === terminal);",
      "      if (found === undefined) return await fake.readTerminal(terminal, options);",
      "      const labels = found.labels;",
      "      const runId = labels['argos/v2/run'];",
      "      const opHash = labels['argos/v2/operation'];",
      "      let step = 1;",
      "      for (const ordinal of [0, 1]) {",
      "        const hash = createHash('sha256').update(runId + '::' + String(ordinal)).digest('hex');",
      "        if (hash === opHash) step = ordinal + 1;",
      "      }",
      "      return { text: encodeFramedStructuredResult(JSON.stringify({ step, ok: true })), complete: true, how: 'screen', why: null };",
      "    },",
      "    killTerminal: (terminal) => fake.killTerminal(terminal),",
      "    removeTerminal: (terminal) => fake.removeTerminal(terminal),",
      "  };",
      "}",
      "const started = await startDaemonOwner({",
      "  home: config.home,",
      "  openHost: async (options) => {",
      "    const fake = createFakeHcPort({",
      "      statePath: config.fakeDir,",
      "      ledgerPath: config.ledgerPath,",
      "      templates: ['claude'],",
      "      ...(barrier === 'remote-created'",
      "        ? { onCreated: async () => { await arrive('remote-created'); } }",
      "        : {}),",
      "    });",
      "    const port = wrapPort(fake);",
      "    const baseAdapter = createHcWorkerAdapter({",
      "      port,",
      "      templates: [{ name: 'claude', description: 'fixture', command: 'claude', error: null }],",
      "    });",
      "    const adapter = {",
      "      ...baseAdapter,",
      "      async launch(request) {",
      "        if (barrier === 'after-intent') await arrive('after-intent');",
      "        return await baseAdapter.launch(request);",
      "      },",
      "    };",
      "    const hooks = {};",
      "    if (barrier === 'before-intent') hooks.beforeIntent = async () => { await arrive('before-intent'); };",
      "    if (barrier === 'after-settlement') hooks.afterSettlement = async () => { await arrive('after-settlement'); };",
      "    return await V2Host.open({",
      "      home: options.home,",
      "      clock: options.clock,",
      "      authenticate: () => undefined,",
      "      adapters: { hc: adapter },",
      "      workflowHooks: hooks,",
      "      workerPollMs: 10,",
      "    });",
      "  },",
      "});",
      "if (started.kind !== 'owner') {",
      "  send({ kind: 'v2.v.failed', status: started.kind, error: started.kind === 'refused' ? started.error : undefined });",
      "  process.exit(1);",
      "}",
      "send({ kind: 'v2.v.ready', pid: started.owner.pid });",
      "await started.owner.closed;",
      "process.exit(0);",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return {
    base,
    home,
    project: realProject,
    workflowFile,
    tmp,
    fakeDir,
    ledgerPath,
    bootstrapPath,
    configPath,
  };
}

function minimalEnv(fixture: Fixture): NodeJS.ProcessEnv {
  return {
    HOME: fixture.base,
    TMPDIR: fixture.tmp,
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    NODE_NO_WARNINGS: "1",
    ARGOS_V2_HOME: fixture.home,
    // Explicit private routing: discovery can only probe this absent temp socket, never an
    // operator/default hc core through inherited HC_*/XDG_* or /run/user.
    HC_SOCKET: join(fixture.base, "hc-private", "absent.sock"),
    XDG_CONFIG_HOME: join(fixture.base, "hc-private", "config"),
    XDG_STATE_HOME: join(fixture.base, "hc-private", "state"),
    XDG_RUNTIME_DIR: join(fixture.base, "hc-private", "run"),
    XDG_DATA_HOME: join(fixture.base, "hc-private", "data"),
    XDG_CACHE_HOME: join(fixture.base, "hc-private", "cache"),
  };
}

interface CliResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(
  fixture: Fixture,
  args: readonly string[],
  options: { readonly cwd?: string; readonly timeoutMs?: number } = {},
): Promise<CliResult> {
  if (!existsSync(cliEntry)) {
    return Promise.reject(new Error(`built v2 CLI entry is missing: ${cliEntry}`));
  }
  return new Promise<CliResult>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: { ...minimalEnv(fixture) },
      cwd: options.cwd ?? fixture.project,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    if (typeof child.pid === "number") cleanupPids.add(child.pid);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timeoutMs = options.timeoutMs ?? 60_000;
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      rejectRun(new Error(`CLI timed out after ${String(timeoutMs)} ms: ${args.join(" ")}`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      children.delete(child);
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

interface BootstrapMessage {
  readonly kind: string;
  readonly name?: string;
  readonly pid?: number;
  readonly status?: string;
  readonly error?: unknown;
}

interface BootstrapHandle {
  readonly child: ChildProcess;
  readonly messages: BootstrapMessage[];
  waitFor(predicate: (message: BootstrapMessage) => boolean, label: string): Promise<BootstrapMessage>;
  waitExit(): Promise<void>;
}

function spawnBootstrap(fixture: Fixture, barrier: string): BootstrapHandle {
  writeFileSync(
    fixture.configPath,
    `${JSON.stringify({
      home: fixture.home,
      fakeDir: fixture.fakeDir,
      ledgerPath: fixture.ledgerPath,
      barrier,
    })}\n`,
    { mode: 0o600 },
  );
  const child = spawn(process.execPath, [fixture.bootstrapPath, fixture.configPath], {
    env: minimalEnv(fixture),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  children.add(child);
  if (typeof child.pid === "number") cleanupPids.add(child.pid);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const messages: BootstrapMessage[] = [];
  const waiters = new Set<{
    readonly predicate: (message: BootstrapMessage) => boolean;
    readonly resolve: (message: BootstrapMessage) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  let resolveExit: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  child.on("message", (raw: unknown) => {
    if (typeof raw !== "object" || raw === null) return;
    const record = raw as Record<string, unknown>;
    if (typeof record["kind"] !== "string") return;
    const message: BootstrapMessage = {
      kind: record["kind"],
      ...(typeof record["name"] === "string" ? { name: record["name"] } : {}),
      ...(typeof record["pid"] === "number" ? { pid: record["pid"] } : {}),
      ...(typeof record["status"] === "string" ? { status: record["status"] } : {}),
      ...(record["error"] === undefined ? {} : { error: record["error"] }),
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
  child.on("exit", () => {
    children.delete(child);
    resolveExit?.();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`bootstrap exited early; stderr=${stderr.slice(0, 800)}`));
      waiters.delete(waiter);
    }
  });
  const waitFor: BootstrapHandle["waitFor"] = (predicate, label) => {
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
      const wrapped = (message: BootstrapMessage): boolean => {
        const matched = predicate(message);
        if (matched) clearTimeout(timer);
        return matched;
      };
      waiters.add({ predicate: wrapped, resolve, reject, timer });
    });
  };
  return { child, messages, waitFor, waitExit: () => exited };
}

async function startBootstrap(fixture: Fixture, barrier: string): Promise<BootstrapHandle> {
  const handle = spawnBootstrap(fixture, barrier);
  const ready = await handle.waitFor((message) => message.kind === "v2.v.ready", "owner ready");
  if (typeof ready.pid === "number") cleanupPids.add(ready.pid);
  return handle;
}

async function killHandle(handle: BootstrapHandle): Promise<void> {
  if (handle.child.exitCode === null && handle.child.signalCode === null) {
    handle.child.kill("SIGKILL");
  }
  await handle.waitExit();
}

function ledgerRecords(fixture: Fixture): Array<{
  readonly name: string;
  readonly address: string;
  readonly labels: Record<string, string>;
}> {
  if (!existsSync(fixture.ledgerPath)) return [];
  const text = readFileSync(fixture.ledgerPath, "utf8").trim();
  if (text.length === 0) return [];
  return text
    .split("\n")
    .map((line) => JSON.parse(line) as { readonly name: string; readonly address: string; readonly labels: Record<string, string> });
}

async function submitCli(
  fixture: Fixture,
  requestId: string,
  goal: string,
): Promise<{ readonly runId: string; readonly status: string }> {
  const result = await runCli(fixture, [
    "run",
    "workflow.ts",
    "--input-json",
    JSON.stringify({ goal }),
    "--request-id",
    requestId,
    "--json",
  ]);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as { readonly runId: string; readonly status: string };
}

async function waitCli(fixture: Fixture, runId: string): Promise<CliResult> {
  return await runCli(fixture, ["wait", runId, "--timeout", "2m", "--json"], {
    timeoutMs: 150_000,
  });
}

async function assertCompletedRun(
  fixture: Fixture,
  runId: string,
  goal: string,
): Promise<void> {
  const waited = await waitCli(fixture, runId);
  expect(waited.code, waited.stderr).toBe(0);
  const result = JSON.parse(waited.stdout) as Record<string, unknown>;
  expect(result["runId"]).toBe(runId);
  expect(result["status"]).toBe("completed");
  expect(result["terminal"]).toBe(true);
  expect(result["result"]).toEqual({
    first: { step: 1, ok: true },
    second: { step: 2, ok: true },
    goal,
  });

  const status = await runCli(fixture, ["status", runId, "--json"]);
  expect(status.code, status.stderr).toBe(0);
  const statusJson = JSON.parse(status.stdout) as {
    readonly run: {
      readonly status: string;
      readonly operations: Array<Record<string, unknown>>;
      readonly attempts: Array<Record<string, unknown>>;
      readonly unresolvedWorkers: unknown[];
    };
  };
  expect(statusJson.run.status).toBe("completed");
  expect(statusJson.run.operations).toHaveLength(2);
  expect(statusJson.run.operations.map((operation) => operation["status"])).toEqual([
    "settled",
    "settled",
  ]);
  expect(statusJson.run.operations.map((operation) => operation["target"])).toEqual([
    "hc/claude",
    "hc/claude",
  ]);
  expect(statusJson.run.attempts).toHaveLength(2);
  expect(statusJson.run.attempts.every((attempt) => attempt["phase"] === "settled")).toBe(true);
  expect(statusJson.run.unresolvedWorkers).toEqual([]);
  const statusText = status.stdout;
  for (const privateText of ["Call one", "Call two", "phase11", "workflow.ts"]) {
    expect(statusText).not.toContain(privateText);
  }
}

function operationLabel(runId: string, ordinal: number): string {
  return createHash("sha256").update(`${runId}::${String(ordinal)}`).digest("hex");
}

describe("v2 Phase 11 vertical CLI slice", () => {
  it(
    "races 20 cold real CLI clients to one owner and admits one run and receipt per payload/id",
    async () => {
      const fixture = makeFixture();
      const clientCount = 20;
      const plans: Array<{ readonly index: number; readonly id: string; readonly goal: string }> = [];
      for (let index = 0; index < clientCount; index += 1) {
        const slot = index % 10;
        plans.push({ index, id: `race-${String(slot)}`, goal: `goal-${String(slot)}` });
      }
      const results = await Promise.all(
        plans.map(async (plan) => ({
          plan,
          result: await runCli(
            fixture,
            [
              "run",
              "workflow.ts",
              "--input-json",
              JSON.stringify({ goal: plan.goal }),
              "--request-id",
              plan.id,
              "--json",
            ],
            { timeoutMs: 120_000 },
          ),
        })),
      );
      // Admission returns queued; a receipt replay reads the run's current status.
      const queuedIds = new Set<string>();
      const runIdById = new Map<string, string>();
      for (const { plan, result } of results) {
        expect(result.code, `client ${String(plan.index)}: ${result.stderr}`).toBe(0);
        const parsed = JSON.parse(result.stdout) as { readonly runId: string; readonly status: string };
        expect(["queued", "suspended"]).toContain(parsed.status);
        if (parsed.status === "queued") queuedIds.add(plan.id);
        const previous = runIdById.get(plan.id);
        if (previous === undefined) runIdById.set(plan.id, parsed.runId);
        else expect(parsed.runId).toBe(previous);
      }
      expect(new Set(runIdById.values()).size).toBe(10);
      expect(queuedIds).toEqual(new Set(runIdById.keys()));

      const status = await runCli(fixture, ["daemon", "status", "--json"]);
      expect(status.code, status.stderr).toBe(0);
      const ownerStatus = JSON.parse(status.stdout) as { readonly running: boolean; readonly pid: number };
      expect(ownerStatus.running).toBe(true);
      const ownerPid = ownerStatus.pid;
      cleanupPids.add(ownerPid);
      const metadata = JSON.parse(readFileSync(join(fixture.home, "daemon.json"), "utf8")) as {
        readonly pid: number;
      };
      expect(metadata.pid).toBe(ownerPid);
      const owners = psPidsContaining(fixture.home).filter((pid) => pidAlive(pid));
      expect(owners).toContain(ownerPid);

      // The fixture's private hc socket is absent. Check every run, even if both clients
      // saw queued, then replay one request after advancement without depending on race timing.
      for (const runId of runIdById.values()) {
        await expect.poll(async () => {
          const detail = await runCli(fixture, ["status", runId, "--json"]);
          expect(detail.code, detail.stderr).toBe(0);
          return (JSON.parse(detail.stdout) as { run: unknown }).run;
        }, { timeout: 10_000 }).toMatchObject({
          status: "suspended",
          suspensionReason: expect.stringMatching(/^adapter_missing:/),
        });
      }
      expect(await submitCli(fixture, "race-0", "goal-0")).toEqual({
        runId: runIdById.get("race-0"),
        status: "suspended",
      });

      const list = await runCli(fixture, ["ls", "--json"]);
      expect(list.code, list.stderr).toBe(0);
      const listed = JSON.parse(list.stdout) as { readonly runs: Array<{ readonly runId: string }> };
      expect(listed.runs).toHaveLength(10);
      expect(new Set(listed.runs.map((run) => run.runId))).toEqual(new Set(runIdById.values()));
      expect(list.stdout).not.toContain("workflow.ts");
      expect(list.stdout).not.toContain("goal-");

      const stop = await runCli(fixture, ["daemon", "stop", "--json"]);
      expect(stop.code, stop.stderr).toBe(0);
      await waitPidDead(ownerPid);
      expect(
        psPidsContaining(fixture.home).filter((pid) => pidAlive(pid) && pid !== process.pid),
      ).toEqual([]);

      const host = await V2Host.open({
        home: fixture.home,
        authenticate: () => undefined,
      });
      try {
        const counts = await host.inspectCounts();
        expect(counts.documents).toEqual({
          runs: 10,
          artifacts: 1,
          receipts: 10,
          events: 10,
          indexes: 1,
        });
        expect(counts.tasks).toMatchObject({ total: 10, live: 10, root: 10 });
        const indexIds = await host.listRunIds();
        expect(indexIds).toHaveLength(10);
        for (const [requestId, runId] of runIdById) {
          const receipt = await host.getReceipt(requestId);
          expect(receipt?.runId).toBe(runId);
        }
      } finally {
        await host.close();
      }
    },
    120_000,
  );

  it(
    "permits direct gate/sleep programs, rejects ambiguous context access before any artifact/run/worker, and ignores mentions in strings/comments",
    async () => {
      const fixture = makeFixture();
      const owner = await startBootstrap(fixture, "none");
      const firstAgent =
        "    const first = await ctx.agent({ role: 'worker', prompt: `Call one for ${goal}`, output: z.object({ step: z.number(), ok: z.boolean() }) });";
      const header = [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({",
        "  input: z.object({ goal: z.string() }),",
      ];
      const cases: Array<{ readonly name: string; readonly source: string }> = [
        {
          name: "aliased context",
          source: [
            ...header,
            "  async run(ctx, { goal }) {",
            firstAgent,
            "    const alias = ctx;",
            "    const decision = await alias.gate({ question: 'Accept?', choices: ['accept', 'reject'] });",
            "    return { first, decision };",
            "  },",
            "});",
            "",
          ].join("\n"),
        },
        {
          name: "destructured context operation",
          source: [
            ...header,
            "  async run(ctx, { goal }) {",
            firstAgent,
            "    const { gate } = ctx;",
            "    const decision = await gate({ question: 'Accept?', choices: ['accept', 'reject'] });",
            "    return { first, decision };",
            "  },",
            "});",
            "",
          ].join("\n"),
        },
        {
          name: "bracket access",
          source: [
            ...header,
            "  async run(ctx, { goal }) {",
            firstAgent,
            "    const decision = await ctx['gate']({ question: 'Accept?', choices: ['accept', 'reject'] });",
            "    return { first, decision };",
            "  },",
            "});",
            "",
          ].join("\n"),
        },
        {
          name: "optional access",
          source: [
            ...header,
            "  async run(ctx, { goal }) {",
            firstAgent,
            "    const decision = await ctx?.gate({ question: 'Accept?', choices: ['accept', 'reject'] });",
            "    return { first, decision };",
            "  },",
            "});",
            "",
          ].join("\n"),
        },
      ];
      let index = 0;
      for (const testCase of cases) {
        index += 1;
        const file = join(fixture.project, `ambiguous-${String(index)}.ts`);
        writeFileSync(file, testCase.source, { mode: 0o600 });
        const submitted = await runCli(fixture, [
          "run",
          file,
          "--input-json",
          '{"goal":"unsupported"}',
          "--request-id",
          `vert-ambiguous-${String(index)}`,
          "--json",
        ]);
        expect(submitted.code, `${testCase.name}: ${submitted.stderr}`).toBe(2);
        expect((JSON.parse(submitted.stdout) as Record<string, unknown>)["code"], testCase.name).toBe(
          "policy_violation",
        );
      }
      expect(ledgerRecords(fixture)).toHaveLength(0);
      const list = await runCli(fixture, ["ls", "--json"]);
      expect(list.code, list.stderr).toBe(0);
      expect((JSON.parse(list.stdout) as { readonly runs: unknown[] }).runs).toEqual([]);

      // Direct gate and sleep programs and a renamed context parameter are now supported and
      // validate offline before any worker is launched.
      const supported: Array<{ readonly name: string; readonly source: string }> = [
        {
          name: "direct gate after earlier agent",
          source: [
            ...header,
            "  async run(ctx, { goal }) {",
            firstAgent,
            "    const decision = await ctx.gate({ question: 'Accept?', choices: ['accept', 'reject'] });",
            "    return { first, decision };",
            "  },",
            "});",
            "",
          ].join("\n"),
        },
        {
          name: "renamed context parameter",
          source: [
            ...header,
            "  async run(context, { goal }) {",
            "    const first = await context.agent({ role: 'worker', prompt: `Call one for ${goal}`, output: z.object({ step: z.number(), ok: z.boolean() }) });",
            "    const decision = await context.gate({ question: 'Accept?', choices: ['accept', 'reject'] });",
            "    return { first, decision };",
            "  },",
            "});",
            "",
          ].join("\n"),
        },
        {
          name: "sleep inside template interpolation",
          source: [
            ...header,
            "  async run(ctx, { goal }) {",
            firstAgent,
            "    const text = `slept ${await ctx.sleep(1)}`;",
            "    return { first, text };",
            "  },",
            "});",
            "",
          ].join("\n"),
        },
      ];
      for (let supportedIndex = 0; supportedIndex < supported.length; supportedIndex += 1) {
        const testCase = supported[supportedIndex] as { readonly name: string; readonly source: string };
        const file = join(fixture.project, `supported-${String(supportedIndex + 1)}.ts`);
        writeFileSync(file, testCase.source, { mode: 0o600 });
        const validated = await runCli(fixture, ["validate", file, "--json"]);
        expect(validated.code, `${testCase.name}: ${validated.stdout}${validated.stderr}`).toBe(0);
        expect((JSON.parse(validated.stdout) as Record<string, unknown>)["valid"]).toBe(true);
      }
      expect(ledgerRecords(fixture)).toHaveLength(0);
      const stillEmpty = await runCli(fixture, ["ls", "--json"]);
      expect(stillEmpty.code, stillEmpty.stderr).toBe(0);
      expect((JSON.parse(stillEmpty.stdout) as { readonly runs: unknown[] }).runs).toEqual([]);

      // Mentions in ordinary strings, comments and template text are not code and must not refuse
      // a valid program; the interpreter still rejects any dynamic unsupported operation.
      const safeFile = join(fixture.project, "safe-mentions.ts");
      writeFileSync(
        safeFile,
        [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "// ctx.gate({ question: 'comment', choices: ['x'] }) ctx.parallel ctx.sleep",
          "/* ctx.gate(ctx.sleep(1)) */",
          "export default workflow({",
          "  input: z.object({ goal: z.string() }),",
          "  async run(ctx, { goal }) {",
          "    const note = 'ctx.gate(' + \"ctx.parallel(\" + `ctx.sleep ${goal}`;",
          "    const first = await ctx.agent({ role: 'worker', prompt: `Call one for ${goal} ${note}`, output: z.object({ step: z.number(), ok: z.boolean() }) });",
          "    return { first, note };",
          "  },",
          "});",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      const safe = await runCli(fixture, [
        "run",
        safeFile,
        "--input-json",
        '{"goal":"safe"}',
        "--request-id",
        "vert-safe-mentions",
        "--json",
      ]);
      expect(safe.code, safe.stderr).toBe(0);
      const safeRunId = (JSON.parse(safe.stdout) as { readonly runId: string }).runId;
      const waited = await waitCli(fixture, safeRunId);
      expect(waited.code, waited.stderr).toBe(0);
      expect(ledgerRecords(fixture)).toHaveLength(1);
      await killHandle(owner);
    },
    120_000,
  );

  it(
    "recovers a run killed before dispatch intent with zero launches and exactly two remote calls after restart",
    async () => {
      const fixture = makeFixture();
      const first = await startBootstrap(fixture, "before-intent");
      const submitted = await submitCli(fixture, "vert-before-intent", "before-intent");
      const runId = submitted.runId;
      await first.waitFor(
        (message) => message.kind === "v2.v.barrier" && message.name === "before-intent",
        "before-intent barrier",
      );
      expect(ledgerRecords(fixture)).toHaveLength(0);
      await killHandle(first);
      expect(ledgerRecords(fixture)).toHaveLength(0);

      const restarted = await startBootstrap(fixture, "none");
      await assertCompletedRun(fixture, runId, "before-intent");
      const ledger = ledgerRecords(fixture);
      expect(ledger).toHaveLength(2);
      expect(new Set(ledger.map((record) => record.name)).size).toBe(2);
      expect(ledger.map((record) => record.labels["argos/v2/operation"]).sort()).toEqual(
        [operationLabel(runId, 0), operationLabel(runId, 1)].sort(),
      );
      await killHandle(restarted);
    },
    120_000,
  );

  it(
    "holds a committed launch crossing with no observed terminal as launch_uncertain across restart and launches nothing",
    async () => {
      const fixture = makeFixture();
      const first = await startBootstrap(fixture, "after-intent");
      const submitted = await submitCli(fixture, "vert-after-intent", "after-intent");
      const runId = submitted.runId;
      await first.waitFor(
        (message) => message.kind === "v2.v.barrier" && message.name === "after-intent",
        "after-intent barrier",
      );
      expect(ledgerRecords(fixture)).toHaveLength(0);
      await killHandle(first);
      expect(ledgerRecords(fixture)).toHaveLength(0);

      const restarted = await startBootstrap(fixture, "none");
      const waited = await waitCli(fixture, runId);
      expect(waited.code, waited.stderr).toBe(0);
      const result = JSON.parse(waited.stdout) as Record<string, unknown>;
      expect(result).toMatchObject({ runId, status: "suspended", terminal: false });
      expect(result["suspensionReason"]).toContain("launch_uncertain");
      expect(ledgerRecords(fixture)).toHaveLength(0);

      const status = await runCli(fixture, ["status", runId, "--json"]);
      expect(status.code, status.stderr).toBe(0);
      const statusJson = JSON.parse(status.stdout) as {
        readonly run: {
          readonly status: string;
          readonly attempts: Array<Record<string, unknown>>;
          readonly unresolvedWorkers: Array<Record<string, unknown>>;
        };
      };
      expect(statusJson.run.status).toBe("suspended");
      expect(statusJson.run.attempts).toHaveLength(1);
      expect(statusJson.run.attempts[0]).toMatchObject({
        crossed: true,
        cleanup: "unresolved",
      });
      expect(statusJson.run.unresolvedWorkers).toHaveLength(1);
      expect(statusJson.run.unresolvedWorkers[0]?.["reason"]).toContain("launch_uncertain");
      expect(ledgerRecords(fixture)).toHaveLength(0);
      await killHandle(restarted);
    },
    120_000,
  );

  it(
    "kills after remote creation before the launch reply, adopts the labelled terminal and cleans it up on restart",
    async () => {
      const fixture = makeFixture();
      const first = await startBootstrap(fixture, "remote-created");
      const submitted = await submitCli(fixture, "vert-remote-created", "remote-created");
      const runId = submitted.runId;
      await first.waitFor(
        (message) => message.kind === "v2.v.barrier" && message.name === "remote-created",
        "remote-created barrier",
      );
      expect(ledgerRecords(fixture)).toHaveLength(1);
      const createdAddress = ledgerRecords(fixture)[0]?.address;
      await killHandle(first);

      const restarted = await startBootstrap(fixture, "none");
      await assertCompletedRun(fixture, runId, "remote-created");
      const ledger = ledgerRecords(fixture);
      expect(ledger).toHaveLength(2);
      expect(ledger.filter((record) => record.address === createdAddress)).toHaveLength(1);
      expect(ledger.map((record) => record.labels["argos/v2/operation"]).sort()).toEqual(
        [operationLabel(runId, 0), operationLabel(runId, 1)].sort(),
      );
      const status = await runCli(fixture, ["status", runId, "--json"]);
      const parsed = JSON.parse(status.stdout) as {
        readonly run: {
          readonly attempts: Array<{ readonly crossed: boolean; readonly cleanup: string; readonly attempt: number }>;
        };
      };
      expect(parsed.run.attempts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ attempt: 1, crossed: true, cleanup: "done" }),
        ]),
      );
      await killHandle(restarted);
    },
    120_000,
  );

  it(
    "kills after the first settlement, replays the stored value without relaunch and finishes the second call",
    async () => {
      const fixture = makeFixture();
      const first = await startBootstrap(fixture, "after-settlement");
      const submitted = await submitCli(fixture, "vert-after-settlement", "after-settlement");
      const runId = submitted.runId;
      await first.waitFor(
        (message) => message.kind === "v2.v.barrier" && message.name === "after-settlement",
        "after-settlement barrier",
      );
      expect(ledgerRecords(fixture)).toHaveLength(1);
      await killHandle(first);
      expect(ledgerRecords(fixture)).toHaveLength(1);

      const restarted = await startBootstrap(fixture, "none");
      await assertCompletedRun(fixture, runId, "after-settlement");
      const ledger = ledgerRecords(fixture);
      expect(ledger).toHaveLength(2);
      expect(ledger.map((record) => record.labels["argos/v2/operation"]).sort()).toEqual(
        [operationLabel(runId, 0), operationLabel(runId, 1)].sort(),
      );
      await killHandle(restarted);
    },
    120_000,
  );
});
