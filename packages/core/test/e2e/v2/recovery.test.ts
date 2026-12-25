/**
 * Phase 17 E2E recovery evidence: the §9 kill matrix for hc with an independent launch ledger
 * (kill after intent, after remote creation before reply and after settlement), plus edited
 * source, missing/restored runtime, revoked role and unavailable executor across restart.
 * Deterministic fake hc ports and fresh private homes only; no real hc core, model or v1 state.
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
import { createHcWorkerAdapter } from "../../../src/v2/adapters/hc.js";
import { encodeFramedStructuredResult } from "../../../src/v2/adapters/result.js";
import { createFakeHcPort } from "../../v2/fakes/hc.js";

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
const twoCallsSource = readFileSync(
  fileURLToPath(new URL("./fixtures/two-calls.ts.txt", import.meta.url)),
  "utf8",
);

const tempRoots: string[] = [];
const children = new Set<ChildProcess>();
const cleanupPids = new Set<number>();

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function psPidsContaining(needle: string): number[] {
  const result =
    process.platform === "darwin"
      ? spawnSync("ps", ["-ax", "-o", "pid=,args="], { encoding: "utf8" })
      : spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  const pids: number[] = [];
  for (const line of (result.stdout ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    if (match[2].includes(needle)) pids.push(Number(match[1]));
  }
  return pids;
}

function cleanupRoot(root: string): void {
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
  for (let attempt = 0; attempt < 5; attempt += 1) {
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
  for (const root of [...tempRoots]) cleanupRoot(root);
  const deadline = Date.now() + 5_000;
  for (;;) {
    const leftovers = tempRoots.flatMap((root) =>
      psPidsContaining(root).filter((pid) => pidAlive(pid)),
    );
    if (leftovers.length === 0) break;
    if (Date.now() > deadline) throw new Error(`processes still reference temp roots: ${leftovers.join(",")}`);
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

function makeTempRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(join("/tmp", prefix)));
  chmodSync(root, 0o700);
  tempRoots.push(root);
  return root;
}

interface CrashFixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
  readonly tmp: string;
  readonly fakeDir: string;
  readonly workflowFile: string;
  readonly ledgerPath: string;
  readonly bootstrapPath: string;
  readonly configPath: string;
}

function makeCrashFixture(): CrashFixture {
  const base = makeTempRoot("argos-v2-p17-rec-");
  const home = join(base, "v2home");
  const project = join(base, "project");
  const tmp = join(base, "tmp");
  const fakeDir = join(base, "fake-hc");
  for (const dir of [home, project, tmp, fakeDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const realProject = realpathSync(project);
  const workflowFile = join(realProject, "workflow.ts");
  writeFileSync(workflowFile, twoCallsSource, { mode: 0o600 });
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
      "import { createHash } from 'node:crypto';",
      "import { readFileSync } from 'node:fs';",
      "const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "const send = (message) => { if (typeof process.send === 'function') process.send(message); };",
      "let neverResolve; const never = new Promise((resolve) => { neverResolve = resolve; });",
      "let barrierUsed = false;",
      "async function arrive(name) {",
      "  if (barrierUsed) return;",
      "  barrierUsed = true;",
      "  send({ kind: 'v2.p17-rec.barrier', name });",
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
      "  send({ kind: 'v2.p17-rec.failed', status: started.kind, error: started.kind === 'refused' ? started.error : undefined });",
      "  process.exit(1);",
      "}",
      "process.on('message', (raw) => {",
      "  if (typeof raw === 'object' && raw !== null && raw.kind === 'v2.p17-rec.stop') void started.owner.stop();",
      "});",
      "send({ kind: 'v2.p17-rec.ready', pid: started.owner.pid });",
      "await started.owner.closed;",
      "process.exit(0);",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return { base, home, project: realProject, tmp, fakeDir, workflowFile, ledgerPath, bootstrapPath, configPath };
}

function minimalCrashEnv(fixture: CrashFixture): NodeJS.ProcessEnv {
  return {
    HOME: fixture.base,
    TMPDIR: fixture.tmp,
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    NODE_NO_WARNINGS: "1",
    ARGOS_V2_HOME: fixture.home,
    HC_SOCKET: join(fixture.base, "hc-private", "absent.sock"),
    XDG_CONFIG_HOME: join(fixture.base, "hc-private", "config"),
    XDG_STATE_HOME: join(fixture.base, "hc-private", "state"),
    XDG_RUNTIME_DIR: join(fixture.base, "hc-private", "run"),
    XDG_DATA_HOME: join(fixture.base, "hc-private", "data"),
    XDG_CACHE_HOME: join(fixture.base, "hc-private", "cache"),
  };
}

interface CrashOwner {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly messages: Array<Record<string, unknown>>;
  waitFor(predicate: (message: Record<string, unknown>) => boolean, label: string): Promise<Record<string, unknown>>;
  waitReady(): Promise<number>;
}

function startCrashOwner(fixture: CrashFixture, barrier: string): CrashOwner {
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
    env: minimalCrashEnv(fixture),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  children.add(child);
  if (typeof child.pid === "number") cleanupPids.add(child.pid);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const messages: Array<Record<string, unknown>> = [];
  const waiters = new Set<{
    readonly predicate: (message: Record<string, unknown>) => boolean;
    readonly resolve: (message: Record<string, unknown>) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  child.on("message", (raw: unknown) => {
    if (typeof raw !== "object" || raw === null) return;
    const record = raw as Record<string, unknown>;
    if (typeof record["kind"] !== "string") return;
    messages.push(record);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(record)) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(record);
      }
    }
  });
  child.on("exit", () => {
    children.delete(child);
    for (const waiter of [...waiters]) {
      clearTimeout(waiter.timer);
      waiters.delete(waiter);
      waiter.reject(new Error(`owner exited early: ${stderr.slice(0, 600)}`));
    }
  });
  const waitFor = (predicate: (message: Record<string, unknown>) => boolean, label: string): Promise<Record<string, unknown>> => {
    const existing = messages.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`timed out waiting for ${label}: ${stderr.slice(0, 600)}`));
      }, 60_000);
      const waiter = { predicate, resolve, reject, timer };
      waiters.add(waiter);
    });
  };
  return {
    child,
    pid: child.pid ?? 0,
    messages,
    waitFor,
    waitReady: async () => {
      const ready = await waitFor((message) => message["kind"] === "v2.p17-rec.ready", "owner ready");
      const pid = Number(ready["pid"]);
      if (Number.isInteger(pid) && pid > 0) cleanupPids.add(pid);
      return pid;
    },
  };
}

async function killCrashOwner(owner: CrashOwner): Promise<void> {
  try {
    owner.child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
  const deadline = Date.now() + 5_000;
  while (pidAlive(owner.pid) && Date.now() < deadline) await sleep(20);
  if (pidAlive(owner.pid)) throw new Error(`owner ${owner.pid} did not die`);
}

async function runCli(
  fixture: CrashFixture,
  args: readonly string[],
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: minimalCrashEnv(fixture),
      cwd: fixture.project,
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
    child.once("error", reject);
    child.once("exit", (code) => {
      children.delete(child);
      resolve({ code, stdout, stderr });
    });
  });
}

function ledgerRecords(fixture: CrashFixture): Array<{
  readonly address: string;
  readonly name: string;
  readonly labels: Record<string, string>;
}> {
  if (!existsSync(fixture.ledgerPath)) return [];
  const text = readFileSync(fixture.ledgerPath, "utf8").trim();
  if (text.length === 0) return [];
  return text
    .split("\n")
    .map((line) => JSON.parse(line) as { readonly address: string; readonly name: string; readonly labels: Record<string, string> });
}

function operationHash(runId: string, ordinal: number): string {
  return createHash("sha256").update(`${runId}::${String(ordinal)}`).digest("hex");
}

async function runCrashWindow(barrier: "after-intent" | "remote-created" | "after-settlement"): Promise<void> {
  const fixture = makeCrashFixture();
  const first = startCrashOwner(fixture, barrier);
  await first.waitReady();
  const requestId = `p17-${barrier}`;
  const submitted = await runCli(fixture, [
    "run",
    "workflow.ts",
    "--input-json",
    JSON.stringify({ goal: barrier }),
    "--request-id",
    requestId,
    "--json",
  ]);
  expect(submitted.code, submitted.stderr).toBe(0);
  const runId = (JSON.parse(submitted.stdout) as { readonly runId: string }).runId;
  await first.waitFor(
    (message) => message["kind"] === "v2.p17-rec.barrier" && message["name"] === barrier,
    `${barrier} barrier`,
  );
  const before = ledgerRecords(fixture);
  if (barrier === "after-intent") expect(before).toHaveLength(0);
  else expect(before).toHaveLength(1);
  await killCrashOwner(first);

  const restarted = startCrashOwner(fixture, "none");
  await restarted.waitReady();
  const waited = await runCli(fixture, ["wait", runId, "--timeout", "2m", "--json"]);
  expect(waited.code, waited.stderr).toBe(0);
  const waitedJson = JSON.parse(waited.stdout) as Record<string, unknown>;
  if (barrier === "after-intent") {
    // A possible launch with a later empty label scan holds the worker unresolved: no relaunch.
    expect(waitedJson).toMatchObject({ runId, status: "suspended", terminal: false });
    expect(ledgerRecords(fixture)).toHaveLength(0);
    const status = await runCli(fixture, ["status", runId, "--json"]);
    expect(status.code, status.stderr).toBe(0);
    const detail = JSON.parse(status.stdout) as {
      readonly run: {
        readonly attempts: Array<{
          readonly attempt: number;
          readonly crossed: boolean;
          readonly cleanup: string;
        }>;
      };
    };
    expect(detail.run.attempts).toHaveLength(1);
    expect(detail.run.attempts[0]).toMatchObject({ crossed: true, cleanup: "unresolved" });
    expect(ledgerRecords(fixture)).toHaveLength(0);
  } else {
    expect(waitedJson).toMatchObject({
      runId,
      status: "completed",
      terminal: true,
      result: {
        first: { step: 1, ok: true },
        second: { step: 2, ok: true },
        goal: barrier,
      },
    });
    const ledger = ledgerRecords(fixture);
    expect(ledger).toHaveLength(2);
    expect(new Set(ledger.map((record) => record.name)).size).toBe(2);
    expect(new Set(ledger.map((record) => record.labels["argos/v2/operation"]))).toEqual(
      new Set([operationHash(runId, 0), operationHash(runId, 1)]),
    );
    const status = await runCli(fixture, ["status", runId, "--json"]);
    expect(status.code, status.stderr).toBe(0);
    const detail = JSON.parse(status.stdout) as {
      readonly run: { readonly attempts: Array<{ readonly attempt: number; readonly cleanup: string }> };
    };
    expect(detail.run.attempts.every((attempt) => attempt.cleanup === "done")).toBe(true);
    if (barrier === "after-settlement") {
      // The first settled call was replayed from history without a second launch.
      const firstAddress = before[0]?.address as string;
      expect(ledger.filter((record) => record.address === firstAddress)).toHaveLength(1);
    }
  }
  await restarted.child.send({ kind: "v2.p17-rec.stop" });
  const deadline = Date.now() + 5_000;
  while (pidAlive(restarted.pid) && Date.now() < deadline) await sleep(20);
  try {
    restarted.child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

describe("Argos v2 Phase 17 E2E hc kill matrix and suspension recovery", () => {
  it("kills after intent, after remote creation before reply and after settlement with one hc launch per step", async () => {
    await runCrashWindow("after-intent");
    await runCrashWindow("remote-created");
    await runCrashWindow("after-settlement");
  }, 120_000);

  it("keeps the frozen source and rejects incompatible/resumed suspensions across restarts", async () => {
    const base = makeTempRoot("argos-v2-p17-rec-host-");
    const home = join(base, "v2home");
    const project = join(base, "project");
    mkdirSync(home, { mode: 0o700 });
    chmodSync(home, 0o700);
    mkdirSync(project, { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "policy.json"), `${JSON.stringify({
      version: 1,
      allowedProjectRoots: [realpathSync(project)],
      roles: { worker: { executor: "hc", target: "hc/claude" } },
      workers: { trust: "trusted", write: "read-only" },
      approvals: { mode: "voluntary" },
      limits: { ...V2_PROPOSED_LIMITS },
    }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(join(home, "policy.json"), 0o600);
    const workflowFile = join(project, "workflow.ts");
    const originalSource = [
      "import { workflow, z } from '@thaodangspace/argos-sdk';",
      "export default workflow({",
      "  input: z.object({ goal: z.string() }),",
      "  async run(ctx, { goal }) {",
      "    const first = await ctx.agent({ role: 'worker', prompt: `Original ${goal}`, output: z.object({ ok: z.boolean() }) });",
      "    return { first, original: true };",
      "  },",
      "});",
      "",
    ].join("\n");
    writeFileSync(workflowFile, originalSource, { mode: 0o600 });
    const ledger = join(base, "launches.jsonl");
    const makePort = () =>
      createFakeHcPort({
        statePath: join(base, "fake-hc"),
        ledgerPath: ledger,
        templates: ["claude"],
        successText: encodeFramedStructuredResult(JSON.stringify({ ok: true })),
      });
    const adapterFor = (port: ReturnType<typeof makePort>) =>
      createHcWorkerAdapter({
        port,
        templates: [{ name: "claude", description: "fixture", command: "claude", error: null }],
      });
    const openWith = async (options: {
      readonly adapters: Record<string, unknown>;
      readonly engineVersions?: {
        readonly sdk?: string;
        readonly compiler?: string;
        readonly runtime?: string;
      };
    }): Promise<V2Host> =>
      V2Host.open({
        home,
        clock: { now: () => 1_700_000_000_000 },
        authenticate: () => undefined,
        adapters: options.adapters as never,
        ...(options.engineVersions === undefined ? {} : { engineVersions: options.engineVersions }),
        workerPollMs: 10,
      });
    const launchesFor = (runId: string): number => {
      if (!existsSync(ledger)) return 0;
      return readFileSync(ledger, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { readonly labels?: Record<string, string> })
        .filter((record) => record.labels?.["argos/v2/run"] === runId).length;
    };
    const waitState = async (host: V2Host, runId: string, status: string) => {
      const deadline = Date.now() + 60_000;
      for (;;) {
        const state = await host.getRunState(runId);
        if (state?.status === status) return state;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${status}; got ${String(state?.status)}`);
        await sleep(20);
      }
    };

    // 1) Unavailable executor across restart: admitted run suspends adapter_missing; a missing
    // adapter on resume is refused version_incompatible; restoring the adapter completes.
    const port = makePort();
    const missingHost = await openWith({ adapters: {} });
    const firstRun = await missingHost.admit({
      requestId: "p17-unavailable",
      source: originalSource,
      cwd: project,
      input: { goal: "frozen" },
    });
    const suspended = await waitState(missingHost, firstRun.runId, "suspended");
    expect(suspended.suspensionReason).toContain("adapter_missing");
    await missingHost.close();

    // Edit the source while suspended; reopen without an adapter: resume cannot bypass mismatch.
    writeFileSync(workflowFile, `${originalSource}\n// edited while suspended\n`, { mode: 0o600 });
    const stillMissing = await openWith({ adapters: {} });
    await expect(stillMissing.resume(firstRun.runId)).rejects.toMatchObject({
      code: "version_incompatible",
    });
    const missingResumeSuspended = await stillMissing.getRunState(firstRun.runId);
    expect(missingResumeSuspended?.status).toBe("suspended");
    expect(launchesFor(firstRun.runId)).toBe(0);
    await closeHost(stillMissing);

    // A distinct SDK mismatch is refused on resume with zero launches and keeps the run suspended.
    const sdkIncompatible = await openWith({
      adapters: { hc: adapterFor(port) },
      engineVersions: { sdk: "v0.0.0-sdk-incompatible" },
    });
    await expect(sdkIncompatible.resume(firstRun.runId)).rejects.toMatchObject({
      code: "version_incompatible",
    });
    const sdkStillSuspended = await sdkIncompatible.getRunState(firstRun.runId);
    expect(sdkStillSuspended?.status).toBe("suspended");
    expect(launchesFor(firstRun.runId)).toBe(0);
    await closeHost(sdkIncompatible);

    // Incompatible runtime is refused on resume and leaves the run suspended with original bytes.
    const incompatible = await openWith({ adapters: { hc: adapterFor(port) }, engineVersions: { runtime: "v0.0.0-incompatible" } });
    await expect(incompatible.resume(firstRun.runId)).rejects.toMatchObject({ code: "version_incompatible" });
    const stillSuspended = await incompatible.getRunState(firstRun.runId);
    expect(stillSuspended?.status).toBe("suspended");
    expect(launchesFor(firstRun.runId)).toBe(0);
    await closeHost(incompatible);

    // Restored runtime and adapter revalidate the original frozen artifact and complete.
    const restored = await openWith({ adapters: { hc: adapterFor(port) } });
    await restored.resume(firstRun.runId);
    const completed = await waitState(restored, firstRun.runId, "completed");
    expect(completed.result?.value).toEqual({ first: { ok: true }, original: true });
    const archived = await restored.getArtifact((await restored.getRun(firstRun.runId))?.artifactDigest ?? "");
    expect(archived?.source.content).toBe(originalSource);
    expect(launchesFor(firstRun.runId)).toBe(1);
    await closeHost(restored);

    // 2) Revoked role during suspension denies resume; restoring the policy allows completion.
    const revokedRunPort = makePort();
    const missingAgain = await openWith({ adapters: {} });
    const secondRun = await missingAgain.admit({
      requestId: "p17-revoked",
      source: originalSource,
      cwd: project,
      input: { goal: "revoked" },
    });
    await waitState(missingAgain, secondRun.runId, "suspended");
    await missingAgain.close();
    writeFileSync(join(home, "policy.json"), `${JSON.stringify({
      version: 1,
      allowedProjectRoots: [realpathSync(project)],
      roles: { other: { executor: "hc", target: "hc/claude" } },
      workers: { trust: "trusted", write: "read-only" },
      approvals: { mode: "voluntary" },
      limits: { ...V2_PROPOSED_LIMITS },
    }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(join(home, "policy.json"), 0o600);
    const revokedHost = await openWith({ adapters: { hc: adapterFor(revokedRunPort) } });
    await expect(revokedHost.resume(secondRun.runId)).rejects.toMatchObject({ code: "policy_denied" });
    const afterDenied = await revokedHost.getRunState(secondRun.runId);
    expect(afterDenied?.status).toBe("suspended");
    expect(launchesFor(secondRun.runId)).toBe(0);
    expect(existsSync(ledger) ? readFileSync(ledger, "utf8") : "").not.toContain(secondRun.runId);
    await closeHost(revokedHost);
    writeFileSync(join(home, "policy.json"), `${JSON.stringify({
      version: 1,
      allowedProjectRoots: [realpathSync(project)],
      roles: { worker: { executor: "hc", target: "hc/claude" } },
      workers: { trust: "trusted", write: "read-only" },
      approvals: { mode: "voluntary" },
      limits: { ...V2_PROPOSED_LIMITS },
    }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(join(home, "policy.json"), 0o600);
    const repaired = await openWith({ adapters: { hc: adapterFor(revokedRunPort) } });
    await repaired.resume(secondRun.runId);
    const secondCompleted = await waitState(repaired, secondRun.runId, "completed");
    expect(secondCompleted.result?.value).toEqual({ first: { ok: true }, original: true });
    await closeHost(repaired);
  }, 120_000);
});

async function closeHost(host: V2Host): Promise<void> {
  try {
    await host.close();
  } catch {
    // Already closed.
  }
}
