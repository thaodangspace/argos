/**
 * Phase 5 checkout recovery E2E evidence with real daemon/CLI processes killed at named barriers.
 *
 * Uses disposable Git repositories, fresh private homes and deterministic in-process hc doubles
 * with an independent launch ledger and persisted terminal state. No real hc core, user home,
 * socket or network service is touched. Covers pre-launch, launch-before-receipt,
 * result-before-stop and post-settlement replay barriers with one writer launch per step.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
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

import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const cliEntry = join(repoRoot, "packages/cli/dist/index.js");
const coreDist = join(repoRoot, "packages/core/dist/v2");
const hostModuleUrl = pathToFileURL(join(coreDist, "durable/host.js")).href;
const ownerModuleUrl = pathToFileURL(join(coreDist, "daemon/owner.js")).href;
const resultModuleUrl = pathToFileURL(join(coreDist, "adapters/result.js")).href;
const fakeHcModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/test/v2/fakes/hc.ts"),
).href;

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
    void attempt;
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  chmodSync(root, 0o700);
  tempRoots.push(root);
  return root;
}

function makeDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function git(args: readonly string[], cwd: string, envHome: string): void {
  const result = spawnSync("/usr/bin/git", args, {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: envHome,
      LANG: "C",
      LC_ALL: "C",
      TZ: "UTC",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
  }
}

const writerSource = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const out = await ctx.agent({ role: 'worker', prompt: goal, write: 'shared-checkout', output: z.object({ areas: z.array(z.string()) }) });",
  "    return { out };",
  "  },",
  "});",
  "",
].join("\n");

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
  const base = makeTempRoot("argos-v2-p5-rec-");
  const home = makeDir(join(base, "v2home"));
  const project = makeDir(join(base, "repo"));
  const tmp = makeDir(join(base, "tmp"));
  const fakeDir = makeDir(join(base, "fake-hc"));
  const gitHome = makeDir(join(base, "git-home"));
  git(["init", "-q", "."], project, gitHome);
  writeFileSync(join(project, "original.txt"), "original\n", { mode: 0o600 });
  git(["add", "original.txt"], project, gitHome);
  git(
    ["-c", "user.name=Argos Test", "-c", "user.email=argos-test@example.invalid", "commit", "-q", "-m", "init"],
    project,
    gitHome,
  );
  const workflowFile = join(project, "workflow.ts");
  writeFileSync(workflowFile, writerSource, { mode: 0o600 });
  const policy = {
    version: 1,
    allowedProjectRoots: [project],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: "shared-checkout" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  const ledgerPath = join(base, "launches.jsonl");
  const bootstrapPath = join(base, "owner-bootstrap.mjs");
  const configPath = join(base, "owner-config.json");
  writeFileSync(
    bootstrapPath,
    [
      `import { V2Host } from ${JSON.stringify(hostModuleUrl)};`,
      `import { startDaemonOwner } from ${JSON.stringify(ownerModuleUrl)};`,
      `import { parseBoundedStructuredResult } from ${JSON.stringify(resultModuleUrl)};`,
      `import { createFakeHcPort } from ${JSON.stringify(fakeHcModuleUrl)};`,
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "const send = (message) => { if (typeof process.send === 'function') process.send(message); };",
      "let neverResolve; const never = new Promise((resolve) => { neverResolve = resolve; });",
      "let barrierUsed = false;",
      "async function arrive(name) {",
      "  if (barrierUsed) return;",
      "  barrierUsed = true;",
      "  send({ kind: 'v2.p5.barrier', name });",
      "  await never;",
      "}",
      "const barrier = config.barrier ?? 'none';",
      "const started = await startDaemonOwner({",
      "  home: config.home,",
      "  openHost: async (options) => {",
      "    const port = createFakeHcPort({",
      "      statePath: config.fakeDir,",
      "      ledgerPath: config.ledgerPath,",
      "      templates: ['claude'],",
      "      ...(Array.isArray(config.outcomes) ? { outcomes: config.outcomes } : {}),",
      "      onCreated: async (record) => {",
      "        if (config.marker === true) {",
      "          writeFileSync(record.cwd + '/writer-marker.txt', 'survives\\n', { mode: 0o600 });",
      "        }",
      "        if (barrier === 'launch-before-receipt') await arrive('launch-before-receipt');",
      "      },",
      "    });",
      "    const adapter = {",
      "      executor: 'hc',",
      "      routingIdentity: port.routingIdentity,",
      "      capabilities: {",
      "        executor: 'hc',",
      "        identity: 'labels',",
      "        adoption: 'verified-unique',",
      "        status: 'poll',",
      "        result: 'structured-json',",
      "        cleanup: 'kill-then-remove',",
      "        metering: 'none',",
      "        accessModes: ['read-only', 'shared-checkout'],",
      "        enforcesReadOnly: false,",
      "        enforcesWorktreeIsolation: false,",
      "      },",
      "      async prepare(request) {",
      "        if (barrier === 'prelaunch') await arrive('prelaunch');",
      "        const hello = await port.hello();",
      "        if (hello.generation !== 1) {",
      "          return { status: 'failed', failure: { code: 'version_incompatible', message: 'incompatible core' }, confirmed: true, retryable: false };",
      "        }",
      "        if (typeof request.name !== 'string' || typeof request.schema !== 'object' || request.schema === null) {",
      "          return { status: 'failed', failure: { code: 'invalid_request', message: 'invalid worker request' }, confirmed: true, retryable: false };",
      "        }",
      "        if (!request.target.startsWith('hc/')) {",
      "          return { status: 'failed', failure: { code: 'invalid_request', message: 'target must be hc/<template>' }, confirmed: true, retryable: false };",
      "        }",
      "        return { status: 'ready' };",
      "      },",
      "      async adopt(request) {",
      "        const launchLabel = request.labels['argos/v2/launch'];",
      "        const listed = await port.listTerminals({ all: true, labels: { 'argos/v2/launch': launchLabel } });",
      "        const matches = listed.filter((terminal) => Object.entries(request.labels).every(([key, value]) => terminal.labels[key] === value));",
      "        if (matches.length === 0) return { status: 'absent' };",
      "        if (matches.length > 1) return { status: 'uncertain', reason: 'multiple terminals match frozen launch labels' };",
      "        const terminal = matches[0];",
      "        if (terminal.name !== request.name || terminal.cwd !== request.projectRoot) {",
      "          return { status: 'mismatch', reason: 'terminal identity does not match frozen launch' };",
      "        }",
      "        return { status: 'found', handle: { address: terminal.address, name: terminal.name, target: request.target, projectRoot: request.projectRoot } };",
      "      },",
      "      async launch(request) {",
      "        const template = request.target.slice('hc/'.length);",
      "        const prompt = request.args && typeof request.args === 'object' ? request.args.prompt : undefined;",
      "        const terminal = await port.runTerminal({ argv: [template, prompt], cwd: request.projectRoot, name: request.name, labels: { ...request.labels } });",
      "        if (terminal.name !== request.name || terminal.cwd !== request.projectRoot) {",
      "          return { status: 'uncertain', reason: 'terminal identity does not match frozen launch' };",
      "        }",
      "        return { status: 'launched', handle: { address: terminal.address, name: terminal.name, target: request.target, projectRoot: request.projectRoot } };",
      "      },",
      "      async status(request, handle) {",
      "        const terminal = await port.getTerminal(handle.address);",
      "        if (terminal.state !== 'finished') return { status: 'running' };",
      "        const ok = terminal.exit_code === 0 && terminal.signal === null && (terminal.status === null || terminal.status.state === 'done');",
      "        return { status: 'terminal', exitCode: terminal.exit_code, signal: terminal.signal, reason: terminal.reason, protocolState: terminal.status ? terminal.status.state : null, ok };",
      "      },",
      "      async result(request, handle) {",
      "        const read = await port.readTerminal(handle.address, { lines: 0 });",
      "        if (read.complete === false) {",
      "          return { status: 'failed', failure: { code: 'invalid_output', message: 'incomplete output window' }, confirmed: true, retryable: true };",
      "        }",
      "        try {",
      "          const value = parseBoundedStructuredResult(read.text, request.schema, request.limits);",
      "          return { status: 'settled', value };",
      "        } catch {",
      "          return { status: 'failed', failure: { code: 'invalid_output', message: 'invalid structured output' }, confirmed: true, retryable: true };",
      "        }",
      "      },",
      "      async cleanup(request, handle, context) {",
      "        if (barrier === 'result-before-exit') await arrive('result-before-exit');",
      "        if (barrier === 'cancel-delayed') await arrive('cancel-delayed');",
      "        let terminal;",
      "        try {",
      "          terminal = await port.getTerminal(handle.address);",
      "        } catch (error) {",
      "          if (error && error.kind === 'not_found') {",
      "            return context && context.stopVerified === true",
      "              ? { status: 'cleaned' }",
      "              : { status: 'unresolved', reason: 'terminal record is missing' };",
      "          }",
      "          return { status: 'unresolved', reason: 'terminal inspection failed' };",
      "        }",
      "        if (terminal.name !== request.name || terminal.cwd !== request.projectRoot) {",
      "          return { status: 'unresolved', reason: 'terminal identity mismatch' };",
      "        }",
      "        if (terminal.state === 'live') {",
      "          try { await port.killTerminal(handle.address); } catch (error) {",
      "            if (!(error && error.kind === 'not_found' && context && context.stopVerified === true)) {",
      "              return { status: 'unresolved', reason: 'kill reply did not confirm exit' };",
      "            }",
      "            return { status: 'cleaned' };",
      "          }",
      "          try {",
      "            terminal = await port.getTerminal(handle.address);",
      "          } catch {",
      "            return { status: 'unresolved', reason: 'exit could not be verified after kill' };",
      "          }",
      "          if (terminal.state !== 'finished') {",
      "            return { status: 'unresolved', reason: 'terminal is still live after kill' };",
      "          }",
      "        }",
      "        if (context) {",
      "          try { await context.recordStopVerified(); } catch {",
      "            return { status: 'unresolved', reason: 'verified stop could not be recorded' };",
      "          }",
      "        }",
      "        try {",
      "          await port.removeTerminal(handle.address);",
      "          return { status: 'cleaned' };",
      "        } catch (error) {",
      "          if (error && error.kind === 'not_found') return { status: 'cleaned' };",
      "          return { status: 'unresolved', reason: 'remove failed' };",
      "        }",
      "      },",
      "    };",
      "    return await V2Host.open({",
      "      home: options.home,",
      "      clock: options.clock,",
      "      authenticate: () => undefined,",
      "      adapters: { hc: adapter },",
      "      workerPollMs: 10,",
      "    });",
      "  },",
      "});",
      "if (started.kind !== 'owner') {",
      "  send({ kind: 'v2.p5.failed', status: started.kind, error: started.kind === 'refused' ? started.error : undefined });",
      "  process.exit(1);",
      "}",
      "process.on('message', (raw) => {",
      "  if (typeof raw === 'object' && raw !== null && raw.kind === 'v2.p5.stop') void started.owner.stop();",
      "});",
      "send({ kind: 'v2.p5.ready', pid: started.owner.pid });",
      "await started.owner.closed;",
      "process.exit(0);",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return { base, home, project, tmp, fakeDir, workflowFile, ledgerPath, bootstrapPath, configPath };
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

function startCrashOwner(
  fixture: CrashFixture,
  barrier: string,
  extras: { readonly outcomes?: readonly string[]; readonly marker?: boolean } = {},
): CrashOwner {
  writeFileSync(
    fixture.configPath,
    `${JSON.stringify({
      home: fixture.home,
      fakeDir: fixture.fakeDir,
      ledgerPath: fixture.ledgerPath,
      barrier,
      ...(extras.outcomes === undefined ? {} : { outcomes: extras.outcomes }),
      ...(extras.marker === undefined ? {} : { marker: extras.marker }),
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
      waiter.reject(new Error(`owner exited early: ${stderr.slice(0, 600)} ${JSON.stringify(messages.slice(-2))}`));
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
      const ready = await waitFor((message) => message["kind"] === "v2.p5.ready", "owner ready");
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

function startCli(
  fixture: CrashFixture,
  args: readonly string[],
): {
  readonly child: ChildProcess;
  readonly done: Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>;
} {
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
  const done = new Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => {
        children.delete(child);
        resolve({ code, stdout, stderr });
      });
    },
  );
  return { child, done };
}

async function runCli(
  fixture: CrashFixture,
  args: readonly string[],
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return await startCli(fixture, args).done;
}

function ledgerRecords(fixture: CrashFixture): Array<Record<string, unknown>> {
  if (!existsSync(fixture.ledgerPath)) return [];
  const text = readFileSync(fixture.ledgerPath, "utf8").trim();
  if (text.length === 0) return [];
  return text.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function runKillScenario(
  barrier: "prelaunch" | "launch-before-receipt" | "result-before-exit",
): Promise<void> {
  const fixture = makeCrashFixture();
  const first = startCrashOwner(fixture, barrier);
  await first.waitReady();
  const requestId = `p5-${barrier}`;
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
    (message) => message["kind"] === "v2.p5.barrier" && message["name"] === barrier,
    `${barrier} barrier`,
  );
  const before = ledgerRecords(fixture);
  if (barrier === "prelaunch") expect(before).toHaveLength(0);
  else expect(before).toHaveLength(1);
  await killCrashOwner(first);

  const restarted = startCrashOwner(fixture, "none");
  await restarted.waitReady();
  const waited = await runCli(fixture, ["wait", runId, "--timeout", "2m", "--json"]);
  expect(waited.code, `${waited.stderr} ${waited.stdout}`).toBe(0);
  const waitedJson = JSON.parse(waited.stdout) as Record<string, unknown>;
  expect(waitedJson).toMatchObject({ runId, status: "completed", terminal: true });
  expect(JSON.stringify(waitedJson)).toContain("out");
  const ledger = ledgerRecords(fixture);
  expect(ledger).toHaveLength(1);
  expect(ledger[0]?.["address"]).toBeDefined();
  if (before.length > 0) expect(ledger[0]?.["address"]).toBe(before[0]?.["address"]);
  expect(new Set(ledger.map((record) => record["address"])).size).toBe(1);

  // Post-settlement barrier: kill again after settlement, reopen and replay with no new launch.
  await killCrashOwner(restarted);
  const third = startCrashOwner(fixture, "none");
  await third.waitReady();
  const replayed = await runCli(fixture, ["wait", runId, "--timeout", "2m", "--json"]);
  expect(replayed.code, replayed.stderr).toBe(0);
  expect(JSON.parse(replayed.stdout)).toMatchObject({ runId, status: "completed", terminal: true });
  expect(ledgerRecords(fixture)).toHaveLength(1);
  const status = await runCli(fixture, ["status", runId, "--json"]);
  expect(status.code, `${status.stderr} ${status.stdout}`).toBe(0);
  expect(JSON.parse(status.stdout)).toMatchObject({ run: { status: "completed" } });
  await third.child.send({ kind: "v2.p5.stop" });
  const deadline = Date.now() + 5_000;
  while (pidAlive(third.pid) && Date.now() < deadline) await sleep(20);
  try {
    third.child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}


async function runInvalidOutputSurvivingMarkerScenario(): Promise<void> {
  const fixture = makeCrashFixture();
  const first = startCrashOwner(fixture, "result-before-exit", {
    outcomes: ["invalid-output"],
    marker: true,
  });
  await first.waitReady();
  const submitted = await runCli(fixture, [
    "run",
    "workflow.ts",
    "--input-json",
    JSON.stringify({ goal: "surviving marker" }),
    "--request-id",
    "p5-invalid-output",
    "--json",
  ]);
  expect(submitted.code, submitted.stderr).toBe(0);
  const runId = (JSON.parse(submitted.stdout) as { readonly runId: string }).runId;
  await first.waitFor(
    (message) => message["kind"] === "v2.p5.barrier" && message["name"] === "result-before-exit",
    "result-before-exit barrier",
  );
  expect(ledgerRecords(fixture)).toHaveLength(1);
  expect(existsSync(join(fixture.project, "writer-marker.txt"))).toBe(true);
  await killCrashOwner(first);

  const restarted = startCrashOwner(fixture, "none", { outcomes: ["invalid-output"], marker: true });
  await restarted.waitReady();
  const waited = await runCli(fixture, ["wait", runId, "--timeout", "2m", "--json"]);
  const waitedJson = JSON.parse(waited.stdout) as Record<string, unknown>;
  expect(waitedJson).toMatchObject({ runId, status: "failed", terminal: true });
  expect(ledgerRecords(fixture)).toHaveLength(1);
  expect(readFileSync(join(fixture.project, "writer-marker.txt"), "utf8")).toBe("survives\n");
  const status = await runCli(fixture, ["status", runId, "--json"]);
  expect(status.code, `${status.stderr} ${status.stdout}`).toBe(0);
  const detail = JSON.parse(status.stdout) as {
    readonly run: { readonly attempts: Array<Record<string, unknown>> };
  };
  expect(detail.run.attempts).toHaveLength(1);
  expect(detail.run.attempts[0]).toMatchObject({ cleanup: "done", crossed: true });

  // The held writer checkout blocks a successor writer with zero additional launches.
  const successor = await runCli(fixture, [
    "run",
    "workflow.ts",
    "--input-json",
    JSON.stringify({ goal: "blocked successor" }),
    "--request-id",
    "p5-invalid-output-successor",
    "--json",
  ]);
  expect(successor.code, successor.stderr).toBe(0);
  await sleep(200);
  expect(ledgerRecords(fixture)).toHaveLength(1);
  const successorId = (JSON.parse(successor.stdout) as { readonly runId: string }).runId;
  const statusSuccessor = await runCli(fixture, ["status", successorId, "--json"]);
  expect(statusSuccessor.code, `${statusSuccessor.stderr} ${statusSuccessor.stdout}`).toBe(0);
  expect(JSON.parse(statusSuccessor.stdout)).toMatchObject({
    run: { status: "running" },
  });
  await runCli(fixture, ["cancel", successorId, "--json"]);
  await restarted.child.send({ kind: "v2.p5.stop" });
  const deadline = Date.now() + 5_000;
  while (pidAlive(restarted.pid) && Date.now() < deadline) await sleep(20);
  try {
    restarted.child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

async function runCancelDelayedStopScenario(): Promise<void> {
  const fixture = makeCrashFixture();
  const first = startCrashOwner(fixture, "cancel-delayed", { outcomes: ["running"] });
  await first.waitReady();
  const submitted = await runCli(fixture, [
    "run",
    "workflow.ts",
    "--input-json",
    JSON.stringify({ goal: "cancel delayed stop" }),
    "--request-id",
    "p5-cancel-delayed",
    "--json",
  ]);
  expect(submitted.code, submitted.stderr).toBe(0);
  const runId = (JSON.parse(submitted.stdout) as { readonly runId: string }).runId;
  const launchDeadline = Date.now() + 30_000;
  while (ledgerRecords(fixture).length === 0 && Date.now() < launchDeadline) await sleep(20);
  expect(ledgerRecords(fixture)).toHaveLength(1);
  // Let the driver adopt/poll the live terminal before cancelling.
  await sleep(100);
  const cancelCli = startCli(fixture, ["cancel", runId, "--json"]);
  await first.waitFor(
    (message) => message["kind"] === "v2.p5.barrier" && message["name"] === "cancel-delayed",
    "cancel-delayed barrier",
  );
  expect(ledgerRecords(fixture)).toHaveLength(1);
  await killCrashOwner(first);
  try {
    cancelCli.child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
  await cancelCli.done.catch(() => undefined);

  const restarted = startCrashOwner(fixture, "none", { outcomes: ["running"] });
  await restarted.waitReady();
  await sleep(300);
  const status = await runCli(fixture, ["status", runId, "--json"]);
  expect(status.code, `${status.stderr} ${status.stdout}`).toBe(0);
  const detail = JSON.parse(status.stdout) as {
    readonly run: { readonly status: string; readonly attempts: Array<Record<string, unknown>> };
  };
  expect(detail.run.status).toBe("cancelled");
  expect(detail.run.attempts).toHaveLength(1);
  expect(detail.run.attempts[0]).toMatchObject({ cleanup: "done" });
  expect(ledgerRecords(fixture)).toHaveLength(1);

  // Successor writer waits even after verified cleanup because the cancelled writer is held.
  const successor = await runCli(fixture, [
    "run",
    "workflow.ts",
    "--input-json",
    JSON.stringify({ goal: "blocked after cancel" }),
    "--request-id",
    "p5-cancel-delayed-successor",
    "--json",
  ]);
  expect(successor.code, successor.stderr).toBe(0);
  await sleep(200);
  expect(ledgerRecords(fixture)).toHaveLength(1);
  const successorId = (JSON.parse(successor.stdout) as { readonly runId: string }).runId;
  await runCli(fixture, ["cancel", successorId, "--json"]);
  await restarted.child.send({ kind: "v2.p5.stop" });
  const deadline = Date.now() + 5_000;
  while (pidAlive(restarted.pid) && Date.now() < deadline) await sleep(20);
  try {
    restarted.child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

describe("Phase 5 writable checkout recovery barriers", () => {
  it(
    "kills and reopens at pre-launch, launch-before-receipt and result-before-stop with one writer launch",
    async () => {
      await runKillScenario("prelaunch");
      await runKillScenario("launch-before-receipt");
      await runKillScenario("result-before-exit");
    },
    180_000,
  );

  it(
    "preserves a surviving marker under an inspection hold across daemon death",
    async () => {
      await runInvalidOutputSurvivingMarkerScenario();
    },
    120_000,
  );

  it(
    "delays a cancelled writer stop across daemon death and keeps the hold",
    async () => {
      await runCancelDelayedStopScenario();
    },
    120_000,
  );
});
