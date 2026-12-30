/**
 * Phase 13 end-to-end waits tests: real isolated compiler/replay helper, authenticated daemon,
 * real CLI and private Unix sockets. Covers pending gates across graceful stop and SIGKILL,
 * first-winner decisions with receipt replay, sleep wake recovery with the original absolute
 * instant, run deadline during sleep, simultaneous waiting and runnable branches, idle-exit
 * prevention and nested sleep branches. Every home/temp root is private and cleaned in afterEach;
 * automatic daemon tests always route hc probing to an explicitly absent private socket.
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
const hcAdapterModuleUrl = pathToFileURL(join(coreDist, "adapters/hc.js")).href;
const fakeHcModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/test/v2/fakes/hc.ts"),
).href;

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
}

const tempRoots: string[] = [];
const children = new Set<ChildProcess>();
const cleanupPids = new Set<number>();

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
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

function makeFixture(
  options: {
    readonly roles?: Record<string, { readonly executor: string; readonly target: string }>;
    readonly limits?: Record<string, unknown>;
  } = {},
): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-e2e-p13-")));
  chmodSync(base, 0o700);
  tempRoots.push(base);
  const home = join(base, "v2home");
  const project = join(base, "project");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  const policy = {
    version: 1,
    allowedProjectRoots: [project],
    roles: options.roles ?? { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS, ...(options.limits ?? {}) },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  return { base, home, project };
}

function minimalEnv(fixture: Fixture): NodeJS.ProcessEnv {
  return {
    HOME: fixture.base,
    TMPDIR: tmpdir(),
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

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

async function waitPidDead(pid: number, timeoutMs = 8_000): Promise<void> {
  await waitUntil(() => !pidAlive(pid), `pid ${String(pid)} to exit`, timeoutMs);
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
  options: { readonly cwd?: string; readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<CliResult> {
  if (!existsSync(cliEntry)) {
    return Promise.reject(new Error(`built v2 CLI entry is missing: ${cliEntry}`));
  }
  return new Promise<CliResult>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: options.env ?? minimalEnv(fixture),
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

function writeWorkflow(fixture: Fixture, name: string, source: string): string {
  const file = join(fixture.project, name);
  writeFileSync(file, source, { mode: 0o600 });
  return file;
}

async function submit(
  fixture: Fixture,
  file: string,
  requestId: string,
  input: unknown = {},
): Promise<{ readonly runId: string; readonly status: string }> {
  const result = await runCli(fixture, [
    "run",
    file,
    "--input-json",
    JSON.stringify(input),
    "--request-id",
    requestId,
    "--json",
  ]);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as { readonly runId: string; readonly status: string };
}

async function cliJson<T>(
  fixture: Fixture,
  args: readonly string[],
  options: { readonly expectedCode?: number; readonly timeoutMs?: number } = {},
): Promise<T> {
  const result = await runCli(fixture, args, {
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  expect(result.code, `${args.join(" ")}: stderr=${result.stderr} stdout=${result.stdout.slice(0, 500)}`).toBe(options.expectedCode ?? 0);
  return JSON.parse(result.stdout) as T;
}

async function statusOf(fixture: Fixture, runId: string) {
  const result = await cliJson<{
    readonly run: {
      readonly runId: string;
      readonly status: string;
      readonly updatedAt: number;
      readonly deadlineAt?: number | null;
      readonly deadlineRemainingMs?: number;
      readonly deadlinePaused?: boolean;
      readonly deadlinePausedAt?: number;
      readonly failure: { readonly code: string } | null;
      readonly result?: { readonly value: unknown };
      readonly gates?: readonly Record<string, unknown>[];
      readonly operations?: readonly Record<string, unknown>[];
    };
  }>(fixture, ["status", runId, "--json"]);
  return result.run;
}

async function gateList(fixture: Fixture): Promise<
  Array<{
    readonly runId: string;
    readonly gateId: string;
    readonly operationKey: string;
    readonly question: string;
    readonly choices: string[];
    readonly status: string;
    readonly branchPath: string;
  }>
> {
  const result = await cliJson<{
    readonly gates: Array<{
      readonly runId: string;
      readonly gateId: string;
      readonly operationKey: string;
      readonly question: string;
      readonly choices: string[];
      readonly status: string;
      readonly branchPath: string;
    }>;
  }>(fixture, ["gates", "--json"]);
  return result.gates;
}

async function daemonPid(fixture: Fixture): Promise<number> {
  const result = await cliJson<{ readonly running: boolean; readonly pid?: number }>(
    fixture,
    ["daemon", "status", "--json"],
  );
  if (typeof result.pid !== "number") throw new Error("daemon is not running");
  cleanupPids.add(result.pid);
  return result.pid;
}

async function stopDaemon(fixture: Fixture): Promise<void> {
  const result = await runCli(fixture, ["daemon", "stop", "--json"]);
  expect(result.code, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout) as { readonly pid?: number };
  if (typeof parsed.pid === "number") await waitPidDead(parsed.pid);
}

const GATE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    const decision = await ctx.gate({ question: 'Accept the reported risks?', choices: ['accept', 'reject'] });",
  "    return { decision };",
  "  },",
  "});",
  "",
].join("\n");

const GATE_TWO_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    const decision = await ctx.gate({ question: 'Accept the reported risks?', choices: ['accept', 'reject'] });",
  "    const second = await ctx.gate({ question: 'Second confirmation?', choices: ['confirm'] });",
  "    return { decision, second };",
  "  },",
  "});",
  "",
].join("\n");

const GATE_COMMENT_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    const answer = await ctx.gate({ question: 'Is this plan correct?', choices: ['accept', 'revise'], withComment: true });",
  "    return { answer };",
  "  },",
  "});",
  "",
].join("\n");

function sleepSource(ms: number): string {
  return [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({}),",
    "  async run(ctx) {",
    `    await ctx.sleep(${String(ms)});`,
    "    return { slept: true };",
    "  },",
    "});",
    "",
  ].join("\n");
}

const PARALLEL_GATE_AGENT_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    const results = await ctx.parallel(['gate', 'agent'], async kind => {",
  "      if (kind === 'gate') {",
  "        return await ctx.gate({ question: 'Proceed?', choices: ['yes', 'no'] });",
  "      }",
  "      return await ctx.agent({ role: 'worker', prompt: 'Work', output: z.object({ ok: z.boolean() }) });",
  "    }, { concurrency: 2 });",
  "    return { results };",
  "  },",
  "});",
  "",
].join("\n");

const PARALLEL_TWO_GATES_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    const results = await ctx.parallel(['left', 'right'], async side => {",
  "      const first = await ctx.gate({ question: 'First ' + side, choices: ['ok'] });",
  "      if (side === 'left') {",
  "        const next = await ctx.gate({ question: 'Next after left', choices: ['next'] });",
  "        return first + ':' + next;",
  "      }",
  "      return first;",
  "    }, { concurrency: 2 });",
  "    return { results };",
  "  },",
  "});",
  "",
].join("\n");

const NESTED_SLEEP_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    const rows = await ctx.parallel(['a', 'b'], async area => {",
  "      return await ctx.parallel([1, 2], async n => {",
  "        await ctx.sleep(n * 15);",
  "        return area + '-' + String(n);",
  "      }, { concurrency: 2 });",
  "    }, { concurrency: 2 });",
  "    return { rows };",
  "  },",
  "});",
  "",
].join("\n");

interface OwnerHandle {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly messages: Array<Record<string, unknown>>;
  waitFor(predicate: (message: Record<string, unknown>) => boolean, label: string): Promise<Record<string, unknown>>;
  release(address: string): void;
  waitExit(): Promise<void>;
}

function writeBootstrap(fixture: Fixture): { readonly script: string; readonly configPath: string } {
  const script = join(fixture.base, "owner-bootstrap.mjs");
  const configPath = join(fixture.base, "owner-config.json");
  writeFileSync(
    script,
    [
      `import { V2Host } from ${JSON.stringify(hostModuleUrl)};`,
      `import { startDaemonOwner } from ${JSON.stringify(ownerModuleUrl)};`,
      `import { createHcWorkerAdapter } from ${JSON.stringify(hcAdapterModuleUrl)};`,
      `import { createFakeHcPort } from ${JSON.stringify(fakeHcModuleUrl)};`,
      `import { createHash } from "node:crypto";`,
      `import { readFileSync } from "node:fs";`,
      "const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "const send = (message) => { if (typeof process.send === 'function') process.send(message); };",
      "const mkframe = (body) => {",
      "  const bytes = Buffer.from(body, 'utf8');",
      "  const digest = createHash('sha256').update(bytes).digest('hex');",
      "  return 'ARGOS_V2_RESULT_BEGIN bytes=' + String(bytes.length) + ' sha256=' + digest + '\\n' + body + '\\nARGOS_V2_RESULT_END\\n';",
      "};",
      "let fake = null;",
      "const started = await startDaemonOwner({",
      "  home: config.home,",
      "  ...(config.idleExitMs === undefined ? {} : { idleExitMs: config.idleExitMs }),",
      "  openHost: async (options) => {",
      "    if (config.fakeHc === true) {",
      "      fake = createFakeHcPort({",
      "        statePath: config.fakeDir,",
      "        ledgerPath: config.ledgerPath,",
      "        templates: ['claude'],",
      "        outcomes: ['running'],",
      "        successText: mkframe(JSON.stringify({ ok: true })),",
      "        onCreated: async (record) => {",
      "          send({ kind: 'v2.wait.launched', address: record.address });",
      "        },",
      "      });",
      "      const base = createHcWorkerAdapter({",
      "        port: fake,",
      "        templates: [{ name: 'claude', description: 'fixture', command: 'claude', error: null }],",
      "      });",
      "      const adapter = { ...base, capabilities: { ...base.capabilities, enforcesReadOnly: true } };",
      "      return await V2Host.open({",
      "        home: options.home,",
      "        clock: options.clock,",
      "        authenticate: () => undefined,",
      "        adapters: { hc: adapter },",
      "        workerPollMs: 10,",
      "      });",
      "    }",
      "    return await V2Host.open({",
      "      home: options.home,",
      "      clock: options.clock,",
      "      authenticate: () => undefined,",
      "      adapters: {},",
      "    });",
      "  },",
      "});",
      "if (started.kind !== 'owner') {",
      "  send({ kind: 'v2.wait.failed', status: started.kind, error: started.kind === 'refused' ? started.error : undefined });",
      "  process.exit(1);",
      "}",
      "process.on('message', (raw) => {",
      "  if (typeof raw !== 'object' || raw === null) return;",
      "  if (raw.kind === 'v2.wait.release' && fake !== null) {",
      "    fake.releaseTerminal(raw.address, { text: mkframe(JSON.stringify({ ok: true })) });",
      "    send({ kind: 'v2.wait.released', address: raw.address });",
      "  }",
      "  if (raw.kind === 'v2.wait.stop') {",
      "    void started.owner.stop();",
      "  }",
      "});",
      "send({ kind: 'v2.wait.ready', pid: started.owner.pid });",
      "await started.owner.closed;",
      "process.exit(0);",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return { script, configPath };
}

function startBootstrap(
  fixture: Fixture,
  config: Record<string, unknown>,
): OwnerHandle {
  const { script, configPath } = writeBootstrap(fixture);
  writeFileSync(configPath, `${JSON.stringify({ home: fixture.home, ...config })}\n`, { mode: 0o600 });
  const child = spawn(process.execPath, [script, configPath], {
    env: minimalEnv(fixture),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  children.add(child);
  if (typeof child.pid === "number") cleanupPids.add(child.pid);
  const messages: Array<Record<string, unknown>> = [];
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const waiters = new Set<{
    readonly predicate: (message: Record<string, unknown>) => boolean;
    readonly resolve: (message: Record<string, unknown>) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  let resolveExit: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  child.on("message", (raw: unknown) => {
    if (typeof raw !== "object" || raw === null) return;
    const message = raw as Record<string, unknown>;
    messages.push(message);
    for (const waiter of [...waiters]) {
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
    for (const waiter of [...waiters]) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`bootstrap exited early: ${stderr.slice(0, 800)}`));
      waiters.delete(waiter);
    }
  });
  const waitFor = (predicate: (message: Record<string, unknown>) => boolean, label: string) => {
    const existing = messages.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const wrapped = (message: Record<string, unknown>): boolean => predicate(message);
      const timer = setTimeout(() => {
        for (const waiter of [...waiters]) {
          if (waiter.predicate === wrapped) {
            waiters.delete(waiter);
            reject(new Error(`timed out waiting for ${label}; stderr=${stderr.slice(0, 800)}`));
          }
        }
      }, 30_000);
      const waiter = {
        predicate: wrapped,
        resolve: (message: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(message);
        },
        reject: (error: Error) => reject(error),
        timer,
      };
      waiters.add(waiter);
    });
  };
  return {
    child,
    pid: child.pid as number,
    messages,
    waitFor,
    release(address: string) {
      child.send({ kind: "v2.wait.release", address });
    },
    waitExit: () => exited,
  };
}

async function startReadyBootstrap(
  fixture: Fixture,
  config: Record<string, unknown>,
): Promise<OwnerHandle> {
  const handle = startBootstrap(fixture, config);
  const ready = await handle.waitFor((message) => message["kind"] === "v2.wait.ready", "owner ready");
  if (typeof ready["pid"] === "number") cleanupPids.add(ready["pid"]);
  return handle;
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

function ledgerRecords(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("v2 Phase 13 E2E waits", () => {
  it(
    "persists a pending gate across graceful stop, accepts the first winner, replays one receipt and writes no duplicate gate",
    async () => {
      const fixture = makeFixture();
      const workflow = writeWorkflow(fixture, "gate.ts", GATE_TWO_SOURCE);
      const admitted = await submit(fixture, workflow, "p13-gate-stop");
      await waitUntil(async () => (await gateList(fixture)).length === 1, "pending first gate");
      const gate = (await gateList(fixture))[0] as {
        gateId: string;
        runId: string;
        operationKey: string;
        question: string;
      };
      expect(gate.question).toContain("Accept");
      expect(gate.runId).toBe(admitted.runId);
      const waiting = await statusOf(fixture, admitted.runId);
      expect(waiting.status).toBe("waiting");
      expect(waiting.operations).toHaveLength(1);
      expect(waiting.operations?.[0]).toMatchObject({
        kind: "gate",
        status: "pending",
        gateId: gate.gateId,
      });
      expect(waiting.deadlinePaused).toBe(true);
      expect(typeof waiting.deadlinePausedAt).toBe("number");
      expect(waiting.deadlineRemainingMs).toBeGreaterThan(0);
      const pausedRemaining = waiting.deadlineRemainingMs;
      const pausedAt = waiting.deadlinePausedAt;
      const pid = await daemonPid(fixture);
      await stopDaemon(fixture);
      expect(pidAlive(pid)).toBe(false);

      // A fresh daemon (auto-started by the read) restores the same pending gate, not cancelled.
      const restoredGates = await gateList(fixture);
      expect(restoredGates).toHaveLength(1);
      expect(restoredGates[0]?.gateId).toBe(gate.gateId);
      const restoredStatus = await statusOf(fixture, admitted.runId);
      expect(restoredStatus.status).toBe("waiting");
      expect(restoredStatus.deadlinePaused).toBe(true);
      expect(restoredStatus.deadlinePausedAt).toBe(pausedAt);
      expect(restoredStatus.deadlineRemainingMs).toBe(pausedRemaining);
      const restartedPid = await daemonPid(fixture);
      expect(restartedPid).not.toBe(pid);

      const decided = await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        gate.gateId,
        "accept",
        "--comment",
        "risk accepted",
        "--request-id",
        "p13-decide-1",
        "--json",
      ]);
      expect(decided).toMatchObject({
        runId: admitted.runId,
        gateId: gate.gateId,
        decision: "accept",
        comment: "risk accepted",
      });
      const replay = await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        gate.gateId,
        "accept",
        "--comment",
        "risk accepted",
        "--request-id",
        "p13-decide-1",
        "--json",
      ]);
      expect(replay).toEqual(decided);
      await waitUntil(async () => {
        const gates = await gateList(fixture);
        return gates.length === 1 && Boolean(gates[0]?.question.includes("Second"));
      }, "pending second gate");
      const secondGate = (await gateList(fixture))[0] as { gateId: string };
      const conflict = await runCli(fixture, [
        "decide",
        admitted.runId,
        gate.gateId,
        "reject",
        "--json",
      ]);
      expect(conflict.code).toBe(1);
      expect((JSON.parse(conflict.stdout) as Record<string, unknown>)["code"]).toBe(
        "gate_already_decided",
      );
      await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        secondGate.gateId,
        "confirm",
        "--request-id",
        "p13-decide-2",
        "--json",
      ]);
      const waited = await cliJson<Record<string, unknown>>(
        fixture,
        ["wait", admitted.runId, "--timeout", "10s", "--json"],
        { timeoutMs: 20_000 },
      );
      expect(waited).toMatchObject({
        status: "completed",
        terminal: true,
        result: { decision: "accept", second: "confirm" },
      });
      expect(await gateList(fixture)).toHaveLength(0);
      const finalStatus = await statusOf(fixture, admitted.runId);
      expect(finalStatus.operations).toHaveLength(2);
      expect(finalStatus.operations?.every((operation) => operation["status"] === "settled")).toBe(true);
      expect(finalStatus.gates).toHaveLength(2);
      expect(finalStatus.gates?.every((entry) => entry["status"] === "decided")).toBe(true);
      await stopDaemon(fixture);

      const { V2Host } = await import("../../../src/v2/durable/host.js");
      const host = await V2Host.open({
        home: fixture.home,
        authenticate: () => undefined,
        mode: "workflow",
        adapters: {},
      });
      try {
        const history = await host.getHistory(admitted.runId);
        expect(history?.entries).toHaveLength(2);
        expect(history?.entries.map((entry) => entry.status)).toEqual(["settled", "settled"]);
        expect(history?.entries.map((entry) => entry.result)).toEqual(["accept", "confirm"]);
        expect(await host.listRunGates(admitted.runId)).toHaveLength(2);
        expect((await host.getEvents(admitted.runId)).filter((event) => event.event.kind === "gate_decided")).toHaveLength(2);
        const counts = await host.inspectCounts();
        expect(counts.tasks).toMatchObject({ total: 3, live: 0, root: 1 });
        expect(counts.documents).toMatchObject({ runs: 1, receipts: 1 });
      } finally {
        await host.close();
      }
    },
    120_000,
  );

  it(
    "commits opted-in gate comments into the result, refuses over-limit comments without truncation and hides comments from status/watch",
    async () => {
      const fixture = makeFixture();
      const workflow = writeWorkflow(fixture, "gate-comment.ts", GATE_COMMENT_SOURCE);
      const admitted = await submit(fixture, workflow, "p13-gate-comment");
      await waitUntil(async () => (await gateList(fixture)).length === 1, "pending comment gate");
      const gate = (await gateList(fixture))[0] as { gateId: string; status: string };
      expect(gate.status).toBe("pending");
      const comment = "Split phase 2. PRIVATE_COMMENT_SENTINEL_55";
      const decided = await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        gate.gateId,
        "revise",
        "--comment",
        comment,
        "--request-id",
        "p13-gate-comment-decide",
        "--json",
      ]);
      expect(decided).toMatchObject({ decision: "revise", comment });
      const replay = await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        gate.gateId,
        "revise",
        "--comment",
        comment,
        "--request-id",
        "p13-gate-comment-decide",
        "--json",
      ]);
      expect(replay).toEqual(decided);
      const waited = await cliJson<Record<string, unknown>>(
        fixture,
        ["wait", admitted.runId, "--timeout", "10s", "--json"],
        { timeoutMs: 20_000 },
      );
      expect(waited).toMatchObject({
        status: "completed",
        terminal: true,
        result: { answer: { choice: "revise", comment } },
      });
      const finalStatus = await statusOf(fixture, admitted.runId);
      expect(finalStatus.gates?.[0]).toMatchObject({ status: "decided", decision: "revise" });
      expect(finalStatus.gates?.[0]).not.toHaveProperty("comment");
      expect(JSON.stringify(finalStatus)).not.toContain(comment);
      const watched = await runCli(fixture, ["watch", admitted.runId, "--jsonl"]);
      expect(watched.code, watched.stderr).toBe(0);
      expect(watched.stdout).toContain('"kind":"gate_decided"');
      expect(watched.stdout).not.toContain(comment);

      const limitRun = await submit(fixture, workflow, "p13-gate-comment-limit");
      await waitUntil(async () => (await gateList(fixture)).length === 1, "pending limit gate");
      const limitGate = (await gateList(fixture))[0] as { gateId: string };
      const tooLong = "c".repeat(4_001);
      const refused = await cliJson<Record<string, unknown>>(
        fixture,
        ["decide", limitRun.runId, limitGate.gateId, "revise", "--comment", tooLong, "--json"],
        { expectedCode: 2 },
      );
      expect(refused["code"]).toBe("invalid_request");
      expect(String(refused["message"])).toContain("4000");
      expect((await gateList(fixture))[0]?.gateId).toBe(limitGate.gateId);
      const atLimit = "c".repeat(4_000);
      await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        limitRun.runId,
        limitGate.gateId,
        "revise",
        "--comment",
        atLimit,
        "--json",
      ]);
      const limitWaited = await cliJson<Record<string, unknown>>(
        fixture,
        ["wait", limitRun.runId, "--timeout", "10s", "--json"],
        { timeoutMs: 20_000 },
      );
      expect(limitWaited).toMatchObject({
        status: "completed",
        terminal: true,
        result: { answer: { choice: "revise", comment: atLimit } },
      });
      expect(JSON.stringify(await statusOf(fixture, limitRun.runId))).not.toContain(atLimit);
    },
    120_000,
  );

  it(
    "restores a pending gate across SIGKILL and decides it once without duplicate gates or child tasks",
    async () => {
      const fixture = makeFixture();
      const workflow = writeWorkflow(fixture, "gate-kill.ts", GATE_SOURCE);
      const admitted = await submit(fixture, workflow, "p13-gate-kill");
      await waitUntil(async () => (await gateList(fixture)).length === 1, "pending gate before kill");
      const gateId = (await gateList(fixture))[0]?.gateId as string;
      const pid = await daemonPid(fixture);
      process.kill(pid, "SIGKILL");
      await waitPidDead(pid);

      const restored = await gateList(fixture);
      expect(restored).toHaveLength(1);
      expect(restored[0]?.gateId).toBe(gateId);
      expect((await statusOf(fixture, admitted.runId)).status).toBe("waiting");
      await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        gateId,
        "accept",
        "--request-id",
        "p13-gate-kill-decide",
        "--json",
      ]);
      const waited = await cliJson<Record<string, unknown>>(
        fixture,
        ["wait", admitted.runId, "--timeout", "10s", "--json"],
        { timeoutMs: 20_000 },
      );
      expect(waited).toMatchObject({ status: "completed", result: { decision: "accept" } });
      const finalStatus = await statusOf(fixture, admitted.runId);
      expect(finalStatus.operations).toHaveLength(1);
      expect(finalStatus.gates).toHaveLength(1);
      expect(await gateList(fixture)).toHaveLength(0);
      await stopDaemon(fixture);
    },
    120_000,
  );

  it(
    "keeps the original sleep wake instant across an early restart and settles overdue recovery without restarting",
    async () => {
      const fixture = makeFixture();
      const earlyWorkflow = writeWorkflow(fixture, "sleep-early.ts", sleepSource(2500));
      const early = await submit(fixture, earlyWorkflow, "p13-sleep-early");
      let wakeAt = 0;
      await waitUntil(async () => {
        const status = await statusOf(fixture, early.runId);
        const sleepOp = status.operations?.find((operation) => operation["kind"] === "sleep");
        if (typeof sleepOp?.["wakeAt"] === "number") wakeAt = sleepOp["wakeAt"] as number;
        return wakeAt > 0;
      }, "sleep operation wakeAt");
      expect(wakeAt).toBeGreaterThan(Date.now() - 2_000);
      const earlyPid = await daemonPid(fixture);
      process.kill(earlyPid, "SIGKILL");
      await waitPidDead(earlyPid);
      // Restart early, before the original wake instant.
      const stillPending = await statusOf(fixture, early.runId);
      if (Date.now() < wakeAt) expect(stillPending.status).toBe("waiting");
      const earlyOperation = (await statusOf(fixture, early.runId)).operations?.find(
        (operation) => operation["kind"] === "sleep",
      );
      expect(earlyOperation?.["wakeAt"]).toBe(wakeAt);
      const earlyWaited = await cliJson<Record<string, unknown>>(
        fixture,
        ["wait", early.runId, "--timeout", "10s", "--json"],
        { timeoutMs: 20_000 },
      );
      expect(earlyWaited).toMatchObject({ status: "completed", result: { slept: true } });
      expect(Date.now()).toBeGreaterThanOrEqual(wakeAt);
      const earlyStatus = await statusOf(fixture, early.runId);
      expect(earlyStatus.operations).toHaveLength(1);
      expect(earlyStatus.operations?.[0]?.["wakeAt"]).toBe(wakeAt);

      const overdueWorkflow = writeWorkflow(fixture, "sleep-overdue.ts", sleepSource(3000));
      const overdue = await submit(fixture, overdueWorkflow, "p13-sleep-overdue");
      let overdueWakeAt = 0;
      await waitUntil(async () => {
        const status = await statusOf(fixture, overdue.runId);
        const sleepOp = status.operations?.find((operation) => operation["kind"] === "sleep");
        if (typeof sleepOp?.["wakeAt"] === "number") overdueWakeAt = sleepOp["wakeAt"] as number;
        return overdueWakeAt > 0;
      }, "overdue sleep wakeAt");
      const overduePid = await daemonPid(fixture);
      process.kill(overduePid, "SIGKILL");
      await waitPidDead(overduePid);
      await waitUntil(() => Date.now() > overdueWakeAt + 150, "sleep wake instant to pass while down");
      const restartStarted = Date.now();
      const overdueWaited = await cliJson<Record<string, unknown>>(
        fixture,
        ["wait", overdue.runId, "--timeout", "10s", "--json"],
        { timeoutMs: 20_000 },
      );
      expect(overdueWaited).toMatchObject({ status: "completed", result: { slept: true } });
      expect(Date.now() - restartStarted).toBeLessThan(2_800);
      const overdueStatus = await statusOf(fixture, overdue.runId);
      expect(overdueStatus.operations).toHaveLength(1);
      expect(overdueStatus.operations?.[0]?.["wakeAt"]).toBe(overdueWakeAt);
      await stopDaemon(fixture);
    },
    120_000,
  );

  it(
    "fails the run at the earlier deadline during a long sleep",
    async () => {
      const fixture = makeFixture({ limits: { runDeadlineMs: 700 } });
      const workflow = writeWorkflow(fixture, "sleep-deadline.ts", sleepSource(60_000));
      const admitted = await submit(fixture, workflow, "p13-sleep-deadline");
      const started = Date.now();
      const failed = await waitUntil(
        async () => (await statusOf(fixture, admitted.runId)).status === "failed",
        "run deadline failure",
        10_000,
      );
      void failed;
      const finalStatus = await statusOf(fixture, admitted.runId);
      expect(Date.now() - started).toBeGreaterThanOrEqual(500);
      expect(finalStatus.status).toBe("failed");
      expect(finalStatus.failure?.code).toBe("run_deadline_exceeded");
      expect(finalStatus.operations).toHaveLength(1);
      expect(finalStatus.operations?.[0]).toMatchObject({ kind: "sleep", status: "pending" });
      await stopDaemon(fixture);
    },
    120_000,
  );

  it(
    "keeps a runnable agent branch running while a gate waits, becomes waiting after it settles, then decides once with no duplicate worker",
    async () => {
      const fixture = makeFixture();
      const workflow = writeWorkflow(fixture, "parallel-gate-agent.ts", PARALLEL_GATE_AGENT_SOURCE);
      const fakeDir = join(fixture.base, "fake-hc");
      const ledgerPath = join(fixture.base, "hc-launches.jsonl");
      mkdirSync(fakeDir, { recursive: true, mode: 0o700 });
      const owner = await startReadyBootstrap(fixture, {
        fakeHc: true,
        fakeDir,
        ledgerPath,
      });
      const admitted = await submit(fixture, workflow, "p13-parallel-gate-agent");
      const launched = await owner.waitFor(
        (message) => message["kind"] === "v2.wait.launched",
        "agent launch",
      );
      const address = launched["address"] as string;
      await waitUntil(async () => (await gateList(fixture)).length === 1, "gate pending beside agent");
      const gate = (await gateList(fixture))[0] as { gateId: string };
      const running = await statusOf(fixture, admitted.runId);
      expect(running.status).toBe("running");
      expect(running.operations?.filter((operation) => operation["status"] === "pending")).toHaveLength(2);
      expect(ledgerRecords(ledgerPath)).toHaveLength(1);

      owner.release(address);
      await waitUntil(async () => (await statusOf(fixture, admitted.runId)).status === "waiting", "waiting after agent settled");
      const waiting = await statusOf(fixture, admitted.runId);
      expect(waiting.status).toBe("waiting");
      expect(waiting.operations?.find((operation) => operation["kind"] === "agent")).toMatchObject({
        status: "settled",
      });
      expect(waiting.operations?.find((operation) => operation["kind"] === "gate")).toMatchObject({
        status: "pending",
      });
      expect(ledgerRecords(ledgerPath)).toHaveLength(1);

      await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        gate.gateId,
        "yes",
        "--request-id",
        "p13-parallel-decide",
        "--json",
      ]);
      const waited = await cliJson<Record<string, unknown>>(
        fixture,
        ["wait", admitted.runId, "--timeout", "10s", "--json"],
        { timeoutMs: 20_000 },
      );
      expect(waited).toMatchObject({
        status: "completed",
        result: { results: ["yes", { ok: true }] },
      });
      const finalStatus = await statusOf(fixture, admitted.runId);
      expect(finalStatus.operations).toHaveLength(3);
      expect(ledgerRecords(ledgerPath)).toHaveLength(1);
      expect(await gateList(fixture)).toHaveLength(0);
      const stop = await runCli(fixture, ["daemon", "stop", "--json"]);
      expect(stop.code, stop.stderr).toBe(0);
      await owner.waitExit();
    },
    120_000,
  );

  it(
    "runs sleep inside nested parallel branches with stable branch paths and no duplicate timers",
    async () => {
      const fixture = makeFixture();
      const workflow = writeWorkflow(fixture, "nested-sleep.ts", NESTED_SLEEP_SOURCE);
      const admitted = await submit(fixture, workflow, "p13-nested-sleep");
      const waited = await cliJson<Record<string, unknown>>(
        fixture,
        ["wait", admitted.runId, "--timeout", "10s", "--json"],
        { timeoutMs: 20_000 },
      );
      expect(waited).toMatchObject({
        status: "completed",
        result: { rows: [["a-1", "a-2"], ["b-1", "b-2"]] },
      });
      const status = await statusOf(fixture, admitted.runId);
      expect(status.operations).toHaveLength(7);
      expect(status.operations?.filter((operation) => operation["kind"] === "parallel")).toHaveLength(3);
      expect(
        status.operations
          ?.filter((operation) => operation["kind"] === "sleep")
          .map((operation) => operation["branchPath"])
          .sort(),
      ).toEqual(["0.0/0.0", "0.0/0.1", "0.1/0.0", "0.1/0.1"]);
      expect(status.operations?.filter((operation) => operation["kind"] === "sleep").every((operation) => operation["status"] === "settled")).toBe(true);
      await stopDaemon(fixture);
    },
    120_000,
  );

  it(
    "keeps a daemon alive while a gate is pending and idle-exits after it completes, checkpoints pending work",
    async () => {
      const fixture = makeFixture();
      const workflow = writeWorkflow(fixture, "gate-idle.ts", GATE_SOURCE);
      const owner = await startReadyBootstrap(fixture, { idleExitMs: 250 });
      const admitted = await submit(fixture, workflow, "p13-gate-idle");
      await waitUntil(async () => (await gateList(fixture)).length === 1, "pending gate");
      const gateId = (await gateList(fixture))[0]?.gateId as string;
      await sleep(700);
      expect(pidAlive(owner.pid)).toBe(true);
      const daemonStatus = await cliJson<{ readonly running: boolean; readonly activeWork: boolean }>(
        fixture,
        ["daemon", "status", "--json"],
      );
      expect(daemonStatus).toMatchObject({ running: true, activeWork: true });
      expect((await statusOf(fixture, admitted.runId)).status).toBe("waiting");

      await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        gateId,
        "accept",
        "--request-id",
        "p13-idle-decide",
        "--json",
      ]);
      const waited = await cliJson<Record<string, unknown>>(
        fixture,
        ["wait", admitted.runId, "--timeout", "10s", "--json"],
        { timeoutMs: 20_000 },
      );
      expect(waited).toMatchObject({ status: "completed", result: { decision: "accept" } });
      await owner.waitExit();
      expect(pidAlive(owner.pid)).toBe(false);
      expect((await statusOf(fixture, admitted.runId)).status).toBe("completed");
      await stopDaemon(fixture);
    },
    120_000,
  );
  it(
    "evaluates the decided gate's branch continuation before its pending sibling and survives restart without duplicate waits",
    async () => {
      const fixture = makeFixture();
      const workflow = writeWorkflow(fixture, "parallel-two-gates.ts", PARALLEL_TWO_GATES_SOURCE);
      const admitted = await submit(fixture, workflow, "p13-parallel-two-gates");
      await waitUntil(async () => (await gateList(fixture)).length === 2, "two pending parallel gates");
      const initial = await gateList(fixture);
      const leftFirst = initial.find((gate) => gate.question === "First left");
      const rightFirst = initial.find((gate) => gate.question === "First right");
      expect(leftFirst).toBeDefined();
      expect(rightFirst).toBeDefined();
      expect(leftFirst?.branchPath).toBe("0.0");
      expect(rightFirst?.branchPath).toBe("0.1");

      await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        leftFirst?.gateId as string,
        "ok",
        "--request-id",
        "p13-parallel-left-first",
        "--json",
      ]);
      // The next gate in the left branch must appear while the right branch's first gate is undecided.
      await waitUntil(async () => {
        const gates = await gateList(fixture);
        return (
          gates.length === 2 &&
          gates.some((gate) => gate.question === "Next after left") &&
          gates.some((gate) => gate.question === "First right")
        );
      }, "left branch continuation gate before sibling decision");
      const afterLeft = await gateList(fixture);
      const nextLeft = afterLeft.find((gate) => gate.question === "Next after left");
      const stillRight = afterLeft.find((gate) => gate.question === "First right");
      expect(nextLeft?.branchPath).toBe("0.0");
      expect(stillRight?.gateId).toBe(rightFirst?.gateId);
      const waitingStatus = await statusOf(fixture, admitted.runId);
      expect(waitingStatus.status).toBe("waiting");
      expect(waitingStatus.operations).toHaveLength(4);
      expect(
        waitingStatus.operations?.filter((operation) => operation["kind"] === "gate"),
      ).toHaveLength(3);

      // SIGKILL while both continuations are pending; restart must restore the same gates without
      // new gates, operations or duplicate wait children.
      const pid = await daemonPid(fixture);
      process.kill(pid, "SIGKILL");
      await waitPidDead(pid);
      const restored = await gateList(fixture);
      expect(restored).toHaveLength(2);
      expect(restored.find((gate) => gate.question === "Next after left")?.gateId).toBe(
        nextLeft?.gateId,
      );
      expect(restored.find((gate) => gate.question === "First right")?.gateId).toBe(
        rightFirst?.gateId,
      );
      const afterRestart = await statusOf(fixture, admitted.runId);
      expect(afterRestart.status).toBe("waiting");
      expect(afterRestart.operations).toHaveLength(4);

      await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        nextLeft?.gateId as string,
        "next",
        "--request-id",
        "p13-parallel-left-next",
        "--json",
      ]);
      await waitUntil(async () => {
        const gates = await gateList(fixture);
        return gates.length === 1 && gates[0]?.question === "First right";
      }, "left continuation settled while sibling gate remains");
      await waitUntil(
        async () => (await statusOf(fixture, admitted.runId)).status === "waiting",
        "waiting status with sibling gate remaining",
      );
      expect((await statusOf(fixture, admitted.runId)).status).toBe("waiting");
      await cliJson<Record<string, unknown>>(fixture, [
        "decide",
        admitted.runId,
        rightFirst?.gateId as string,
        "ok",
        "--request-id",
        "p13-parallel-right-first",
        "--json",
      ]);
      const waited = await cliJson<Record<string, unknown>>(
        fixture,
        ["wait", admitted.runId, "--timeout", "10s", "--json"],
        { timeoutMs: 20_000 },
      );
      expect(waited).toMatchObject({
        status: "completed",
        terminal: true,
        result: { results: ["ok:next", "ok"] },
      });
      expect(await gateList(fixture)).toHaveLength(0);
      const finalStatus = await statusOf(fixture, admitted.runId);
      expect(finalStatus.operations).toHaveLength(4);
      expect(finalStatus.gates).toHaveLength(3);
      expect(finalStatus.gates?.every((gate) => gate["status"] === "decided")).toBe(true);
      await stopDaemon(fixture);

      const { V2Host } = await import("../../../src/v2/durable/host.js");
      const host = await V2Host.open({
        home: fixture.home,
        authenticate: () => undefined,
        mode: "workflow",
        adapters: {},
      });
      try {
        const history = await host.getHistory(admitted.runId);
        expect(history?.entries).toHaveLength(4);
        expect(history?.entries.filter((entry) => entry.kind === "gate")).toHaveLength(3);
        expect(history?.entries.filter((entry) => entry.kind === "gate").every((entry) => entry.status === "settled")).toBe(true);
        const events = await host.getEvents(admitted.runId);
        expect(events.filter((event) => event.event.kind === "gate_pending")).toHaveLength(3);
        expect(events.filter((event) => event.event.kind === "gate_decided")).toHaveLength(3);
        expect(await host.listRunGates(admitted.runId)).toHaveLength(3);
        expect((await host.inspectCounts()).tasks).toMatchObject({ total: 4, root: 1, live: 0 });
      } finally {
        await host.close();
      }
    },
    120_000,
  );

});
