/**
 * Phase 14 end-to-end §2 journey: the exact review workflow through the built v2 CLI, an
 * authenticated auto-daemon with an injected deterministic local hc fake (no real hc core, no
 * model, no network), file and stdin submission, zero/three reviews, reverse completions, gate
 * accept/reject, a decision injected between wait snapshot and follow-up read, cursor reconnect
 * and expiration, timeout-without-cancel, reviewer failure and event privacy. Every home, socket,
 * child and temporary root is private and cleaned in afterEach; automatic runs route hc probing
 * to an explicitly absent private socket.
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
import { createServer, type Socket } from "node:net";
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
const reviewSource = readFileSync(
  join(repoRoot, "packages/sdk/examples/review.ts"),
  "utf8",
);

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
  readonly tmp: string;
  readonly fakeDir: string;
  readonly ledgerPath: string;
  readonly bootstrapPath: string;
  readonly configPath: string;
}

interface OwnerHandle {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly messages: Array<Record<string, unknown>>;
  waitFor(predicate: (message: Record<string, unknown>) => boolean, label: string): Promise<Record<string, unknown>>;
  send(message: Record<string, unknown>): void;
  waitExit(): Promise<void>;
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

function makeFixture(options: { readonly limits?: Record<string, unknown> } = {}): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-e2e-p14-")));
  chmodSync(base, 0o700);
  tempRoots.push(base);
  const home = join(base, "v2home");
  const project = join(base, "project");
  const tmp = join(base, "tmp");
  const fakeDir = join(base, "fake-hc");
  for (const dir of [home, project, tmp, fakeDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const realProject = realpathSync(project);
  mkdirSync(join(project, ".argos"), { recursive: true, mode: 0o700 });
  writeFileSync(join(project, "review.ts"), reviewSource, { mode: 0o600 });
  const policy = {
    version: 1,
    allowedProjectRoots: [realProject],
    roles: {
      planner: { executor: "hc", target: "hc/claude" },
      reviewer: { executor: "hc", target: "hc/claude" },
    },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS, ...(options.limits ?? {}) },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  const bootstrapPath = join(base, "owner-bootstrap.mjs");
  writeFileSync(
    bootstrapPath,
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
      "function promptOf(request) {",
      "  const args = request.args;",
      "  return args && typeof args === 'object' && typeof args.prompt === 'string' ? args.prompt : '';",
      "}",
      "function plannerAreas(goal) {",
      "  const lower = goal.toLowerCase();",
      "  if (lower.includes('zero') || lower.includes('nothing')) return [];",
      "  if (lower.includes('blocked') || lower.includes('risk')) return ['auth', 'billing'];",
      "  if (lower.includes('failure') || lower.includes('fail')) return ['good', 'bad'];",
      "  if (lower.includes('reverse')) return ['a', 'b', 'c'];",
      "  return ['a', 'b', 'c'];",
      "}",
      "let fake = null;",
      "let inspectBarrierArmed = false;",
      "let inspectBarrierUsed = false;",
      "let inspectRelease = null;",
      "const started = await startDaemonOwner({",
      "  home: config.home,",
      "  ...(config.idleExitMs === undefined ? {} : { idleExitMs: config.idleExitMs }),",
      "  openHost: async (options) => {",
      "    fake = createFakeHcPort({",
      "      statePath: config.fakeDir,",
      "      ledgerPath: config.ledgerPath,",
      "      templates: ['claude'],",
      "      outcomes: config.hold === true ? ['running'] : [],",
      "      successText: mkframe(JSON.stringify({ ok: true })),",
      "      onCreated: async (record) => {",
      "        send({ kind: 'v2.journey.launched', address: record.address, index: record.index, labels: record.labels });",
      "      },",
      "    });",
      "    const templates = [{ name: 'claude', description: 'fixture', command: 'claude', error: null }];",
      "    const base = createHcWorkerAdapter({ port: fake, templates });",
      "    const adapter = {",
      "      ...base,",
      "      capabilities: { ...base.capabilities, enforcesReadOnly: true },",
      "      async result(request, handle) {",
      "        const prompt = promptOf(request);",
      "        if (request.role === 'planner') {",
      "          return { status: 'settled', value: { areas: plannerAreas(prompt) } };",
      "        }",
      "        if (request.role === 'reviewer') {",
      "          if (/^Work\\s/.test(prompt)) return { status: 'settled', value: { ok: true } };",
      "          const match = /^Review\\s+(.+?)\\s+for:\\s*(.+)$/s.exec(prompt);",
      "          const area = match ? match[1].trim() : prompt;",
      "          const goal = match ? match[2].trim() : '';",
      "          if (/^bad$/i.test(area) || /failure|fail/i.test(goal)) {",
      "            return { status: 'failed', failure: { code: 'invalid_output', message: 'reviewer failed' }, confirmed: true, retryable: false };",
      "          }",
      "          const blocked = /billing|risk|blocked/i.test(area);",
      "          return { status: 'settled', value: { blocked, summary: area + (blocked ? ':risk' : ':ok') } };",
      "        }",
      "        return await base.result(request, handle);",
      "      },",
      "    };",
      "    const host = await V2Host.open({",
      "      home: options.home,",
      "      clock: options.clock,",
      "      authenticate: () => undefined,",
      "      adapters: { hc: adapter },",
      "      workerPollMs: 10,",
      "    });",
      "    const originalInspect = host.inspectRun.bind(host);",
      "    host.inspectRun = async (runId) => {",
      "      const snapshot = await originalInspect(runId);",
      "      if (inspectBarrierArmed && !inspectBarrierUsed) {",
      "        inspectBarrierUsed = true;",
      "        inspectBarrierArmed = false;",
      "        send({ kind: 'v2.journey.inspect-barrier', runId });",
      "        await new Promise((resolve) => { inspectRelease = resolve; });",
      "        inspectRelease = null;",
      "      }",
      "      return snapshot;",
      "    };",
      "    return host;",
      "  },",
      "});",
      "if (started.kind !== 'owner') {",
      "  send({ kind: 'v2.journey.failed', status: started.kind, error: started.kind === 'refused' ? started.error : undefined });",
      "  process.exit(1);",
      "}",
      "process.on('message', (raw) => {",
      "  if (typeof raw !== 'object' || raw === null) return;",
      "  if (raw.kind === 'v2.journey.release' && fake !== null) {",
      "    fake.releaseTerminal(raw.address, { text: mkframe(JSON.stringify({ ok: true })) });",
      "    send({ kind: 'v2.journey.released', address: raw.address });",
      "  }",
      "  if (raw.kind === 'v2.journey.arm-inspect') {",
      "    inspectBarrierArmed = true;",
      "    inspectBarrierUsed = false;",
      "    send({ kind: 'v2.journey.inspect-armed' });",
      "  }",
      "  if (raw.kind === 'v2.journey.release-inspect' && inspectRelease !== null) {",
      "    inspectRelease();",
      "    send({ kind: 'v2.journey.inspect-released' });",
      "  }",
      "  if (raw.kind === 'v2.journey.stop') {",
      "    void started.owner.stop();",
      "  }",
      "});",
      "send({ kind: 'v2.journey.ready', pid: started.owner.pid });",
      "await started.owner.closed;",
      "process.exit(0);",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return {
    base,
    home,
    project,
    tmp,
    fakeDir,
    ledgerPath: join(base, "hc-launches.jsonl"),
    bootstrapPath,
    configPath: join(base, "owner-config.json"),
  };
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

function startOwner(fixture: Fixture, config: Record<string, unknown> = {}): OwnerHandle {
  writeFileSync(
    fixture.configPath,
    `${JSON.stringify({
      home: fixture.home,
      fakeDir: fixture.fakeDir,
      ledgerPath: fixture.ledgerPath,
      ...config,
    })}\n`,
    { mode: 0o600 },
  );
  const child = spawn(process.execPath, [fixture.bootstrapPath, fixture.configPath], {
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
      waiter.reject(new Error(`owner exited early: ${stderr.slice(0, 800)}`));
      waiters.delete(waiter);
    }
  });
  const waitFor = (
    predicate: (message: Record<string, unknown>) => boolean,
    label: string,
  ): Promise<Record<string, unknown>> => {
    const existing = messages.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        for (const waiter of [...waiters]) {
          if (waiter.predicate === wrapped) {
            waiters.delete(waiter);
            reject(new Error(`timed out waiting for ${label}; stderr=${stderr.slice(0, 1200)}`));
          }
        }
      }, 30_000);
      const wrapped = (message: Record<string, unknown>): boolean => predicate(message);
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
    send(message: Record<string, unknown>) {
      child.send(message);
    },
    waitExit: () => exited,
  };
}

async function startReadyOwner(
  fixture: Fixture,
  config: Record<string, unknown> = {},
): Promise<OwnerHandle> {
  const handle = startOwner(fixture, config);
  const ready = await handle.waitFor((message) => message["kind"] === "v2.journey.ready", "owner ready");
  if (typeof ready["pid"] === "number") cleanupPids.add(ready["pid"]);
  return handle;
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
  options: {
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly stdin?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<CliResult> {
  if (!existsSync(cliEntry)) {
    return Promise.reject(new Error(`built v2 CLI entry is missing: ${cliEntry}`));
  }
  return new Promise<CliResult>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: options.env ?? minimalEnv(fixture),
      cwd: options.cwd ?? fixture.project,
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    children.add(child);
    if (typeof child.pid === "number") cleanupPids.add(child.pid);
    if (options.stdin !== undefined && child.stdin !== null) {
      child.stdin.end(options.stdin);
    }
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

async function cliOk<T>(fixture: Fixture, args: readonly string[], options: { readonly expectedCode?: number; readonly timeoutMs?: number; readonly stdin?: string } = {}): Promise<T> {
  const result = await runCli(fixture, args, options);
  expect(result.code, `${args.join(" ")}: stderr=${result.stderr} stdout=${result.stdout.slice(0, 800)}`).toBe(options.expectedCode ?? 0);
  return JSON.parse(result.stdout) as T;
}

async function submit(
  fixture: Fixture,
  options: { readonly file?: string; readonly stdin?: string; readonly goal?: string; readonly requestId: string },
): Promise<{ readonly runId: string; readonly status: string }> {
  const source = options.file ?? "-";
  const result = await runCli(
    fixture,
    [
      "run",
      source,
      ...(options.goal === undefined ? [] : ["--input-json", JSON.stringify({ goal: options.goal })]),
      "--request-id",
      options.requestId,
      "--json",
    ],
    options.stdin === undefined ? {} : { stdin: options.stdin },
  );
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return JSON.parse(result.stdout) as { readonly runId: string; readonly status: string };
}

async function statusOf(fixture: Fixture, runId: string) {
  const result = await cliOk<{
    readonly run: {
      readonly runId: string;
      readonly status: string;
      readonly cursor: number;
      readonly failure: { readonly code: string; readonly message: string } | null;
      readonly gates?: Array<Record<string, unknown>>;
      readonly operations?: Array<Record<string, unknown>>;
      readonly attempts?: Array<Record<string, unknown>>;
    };
  }>(fixture, ["status", runId, "--json"]);
  return result.run;
}

async function gateList(fixture: Fixture): Promise<Array<Record<string, unknown>>> {
  const result = await cliOk<{ readonly gates: Array<Record<string, unknown>> }>(fixture, ["gates", "--json"]);
  return result.gates;
}

function ledgerRecords(fixture: Fixture): Array<Record<string, unknown>> {
  if (!existsSync(fixture.ledgerPath)) return [];
  return readFileSync(fixture.ledgerPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function parseJsonl(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function eventLines(lines: readonly Record<string, unknown>[]): Array<Record<string, unknown>> {
  return lines.filter((line) => line["type"] === "event");
}

describe("v2 Phase 14 E2E journey", () => {
  it(
    "runs the exact §2 review workflow from file and stdin: three reviews clear, zero areas, duplicate/conflict, status and watch privacy",
    async () => {
      const fixture = makeFixture();
      const owner = await startReadyOwner(fixture);

      const validated = await cliOk<{ readonly valid: boolean }>(fixture, ["validate", "review.ts", "--json"]);
      expect(validated.valid).toBe(true);

      const author = await submit(fixture, {
        file: "review.ts",
        goal: "Review the login flow",
        requestId: "journey-file-1",
      });
      expect(author.status).toBe("queued");
      const waited = await cliOk<Record<string, unknown>>(fixture, [
        "wait",
        author.runId,
        "--until",
        "gate-or-terminal",
        "--timeout",
        "30s",
        "--json",
      ], { timeoutMs: 40_000 });
      expect(waited).toMatchObject({
        runId: author.runId,
        status: "completed",
        terminal: true,
        result: {
          result: "clear",
          reviews: [
            { blocked: false, summary: "a:ok" },
            { blocked: false, summary: "b:ok" },
            { blocked: false, summary: "c:ok" },
          ],
        },
      });
      expect(ledgerRecords(fixture)).toHaveLength(4);

      const status = await statusOf(fixture, author.runId);
      expect(status.status).toBe("completed");
      expect(status.operations).toHaveLength(5);
      expect(status.operations?.map((operation) => operation["kind"])).toEqual([
        "agent",
        "parallel",
        "agent",
        "agent",
        "agent",
      ]);
      expect(status.operations?.map((operation) => operation["branchPath"])).toEqual([
        "",
        "",
        "1.0",
        "1.1",
        "1.2",
      ]);
      expect(status.operations?.every((operation) => operation["status"] === "settled")).toBe(true);
      expect(status.operations?.filter((operation) => operation["kind"] === "agent").every((operation) => operation["target"] === "hc/claude")).toBe(true);
      expect(status.attempts).toHaveLength(4);
      expect(status.gates).toEqual([]);
      const statusText = JSON.stringify(status);
      expect(statusText).not.toContain("Review the login flow");
      expect(statusText).not.toContain("a:ok");

      const watchResult = await runCli(fixture, ["watch", author.runId, "--jsonl"]);
      expect(watchResult.code, watchResult.stderr).toBe(0);
      const lines = parseJsonl(watchResult.stdout);
      const events = eventLines(lines);
      expect(events.length).toBeGreaterThanOrEqual(7);
      const cursors = events.map((line) => line["cursor"] as number);
      for (let index = 1; index < cursors.length; index += 1) {
        expect(cursors[index]).toBeGreaterThan(cursors[index - 1] as number);
      }
      expect(events[events.length - 1]?.["event"]).toMatchObject({ kind: "run_completed" });
      expect(lines[lines.length - 1]).toMatchObject({
        type: "watch_end",
        runId: author.runId,
        status: "completed",
        cursor: status.cursor,
        terminal: true,
      });
      expect(watchResult.stdout).not.toContain("Review the login flow");
      expect(watchResult.stdout).not.toContain("a:ok");
      expect(watchResult.stdout).not.toContain("review.ts");

      // Duplicate request returns the original run; changed payload is request_conflict.
      const duplicate = await submit(fixture, {
        file: "review.ts",
        goal: "Review the login flow",
        requestId: "journey-file-1",
      });
      expect(duplicate.runId).toBe(author.runId);
      const conflict = await runCli(fixture, [
        "run",
        "review.ts",
        "--input-json",
        JSON.stringify({ goal: "different" }),
        "--request-id",
        "journey-file-1",
        "--json",
      ]);
      expect(conflict.code).toBe(2);
      expect((JSON.parse(conflict.stdout) as Record<string, unknown>)["code"]).toBe("request_conflict");

      // Same source via stdin uses identical validation, snapshot and retention semantics.
      const stdinRun = await submit(fixture, {
        stdin: reviewSource,
        goal: "Review zero areas",
        requestId: "journey-stdin-zero",
      });
      const zeroWaited = await cliOk<Record<string, unknown>>(fixture, [
        "wait",
        stdinRun.runId,
        "--until",
        "gate-or-terminal",
        "--timeout",
        "30s",
        "--json",
      ], { timeoutMs: 40_000 });
      expect(zeroWaited).toMatchObject({
        runId: stdinRun.runId,
        status: "completed",
        terminal: true,
        result: { result: "clear", reviews: [] },
      });
      expect(ledgerRecords(fixture)).toHaveLength(5);
      const zeroStatus = await statusOf(fixture, stdinRun.runId);
      expect(zeroStatus.operations).toHaveLength(2);
      expect(zeroStatus.operations?.map((operation) => operation["kind"])).toEqual(["agent", "parallel"]);
      expect(zeroStatus.operations?.find((operation) => operation["kind"] === "parallel")).toMatchObject({
        branchCount: 0,
        concurrency: 0,
      });
      expect(zeroStatus.attempts).toHaveLength(1);

      const stop = await runCli(fixture, ["daemon", "stop", "--json"]);
      expect(stop.code, stop.stderr).toBe(0);
      await owner.waitExit();
    },
    180_000,
  );

  it(
    "settles three reviewers in reverse completion order with input order and bounded worker releases",
    async () => {
      const fixture = makeFixture();
      const owner = await startReadyOwner(fixture, { hold: true });
      const admitted = await submit(fixture, {
        file: "review.ts",
        goal: "Review reverse order",
        requestId: "journey-reverse",
      });
      await owner.waitFor(
        (message) => message["kind"] === "v2.journey.launched" && typeof message["index"] === "number",
        "planner launch",
      );
      const plannerMessage = owner.messages.find((message) => message["kind"] === "v2.journey.launched");
      const plannerAddress = plannerMessage?.["address"] as string;
      // Release planner first, then wait for the three reviewers to launch.
      owner.send({ kind: "v2.journey.release", address: plannerAddress });
      await owner.waitFor(
        (message) => message["kind"] === "v2.journey.released" && message["address"] === plannerAddress,
        "planner released",
      );
      await owner.waitFor(
        (message) =>
          message["kind"] === "v2.journey.launched" &&
          owner.messages.filter((entry) => entry["kind"] === "v2.journey.launched").length >= 4,
        "reviewers launched",
      );
      const launched = owner.messages
        .filter((message) => message["kind"] === "v2.journey.launched")
        .map((message) => ({
          address: message["address"] as string,
          index: message["index"] as number,
        }));
      expect(launched).toHaveLength(4);
      // Capture reviewer addresses in launch order.
      const reviewers = launched
        .map((entry) => entry.address)
        .filter((address) => address !== plannerAddress);
      expect(new Set(reviewers).size).toBe(3);
      for (const address of [...reviewers].reverse()) {
        owner.send({ kind: "v2.journey.release", address });
        await owner.waitFor(
          (message) => message["kind"] === "v2.journey.released" && message["address"] === address,
          `release ${address}`,
        );
      }
      const waited = await cliOk<Record<string, unknown>>(fixture, [
        "wait",
        admitted.runId,
        "--until",
        "gate-or-terminal",
        "--timeout",
        "30s",
        "--json",
      ], { timeoutMs: 40_000 });
      expect(waited).toMatchObject({
        status: "completed",
        result: {
          result: "clear",
          reviews: [
            { blocked: false, summary: "a:ok" },
            { blocked: false, summary: "b:ok" },
            { blocked: false, summary: "c:ok" },
          ],
        },
      });
      expect(ledgerRecords(fixture)).toHaveLength(4);
      const stop = await runCli(fixture, ["daemon", "stop", "--json"]);
      expect(stop.code, stop.stderr).toBe(0);
      await owner.waitExit();
    },
    180_000,
  );

  it(
    "handles gate accept without losing a decision between snapshot and subscription, rejects after reconnect, and times out without cancelling",
    async () => {
      const fixture = makeFixture();
      const owner = await startReadyOwner(fixture, { inspectBarrier: true });

      // Accept with the decision injected while the wait snapshot barrier is held.
      const accepted = await submit(fixture, {
        file: "review.ts",
        goal: "Review blocked login",
        requestId: "journey-accept",
      });
      const gateWait = await cliOk<Record<string, unknown>>(fixture, [
        "wait",
        accepted.runId,
        "--until",
        "gate-or-terminal",
        "--timeout",
        "30s",
        "--json",
      ], { timeoutMs: 40_000 });
      expect(gateWait).toMatchObject({
        runId: accepted.runId,
        status: "waiting",
        terminal: false,
      });
      const gates = gateWait["gates"] as Array<Record<string, unknown>>;
      expect(gates).toHaveLength(1);
      expect(gates[0]).toMatchObject({
        runId: accepted.runId,
        question: "Accept the reported risks?",
        choices: ["accept", "reject"],
        status: "pending",
      });
      const gateId = gates[0]?.["gateId"] as string;

      owner.send({ kind: "v2.journey.arm-inspect" });
      await owner.waitFor((message) => message["kind"] === "v2.journey.inspect-armed", "inspect armed");
      const waitPromise = runCli(fixture, [
        "wait",
        accepted.runId,
        "--timeout",
        "20s",
        "--json",
      ], { timeoutMs: 30_000 });
      await owner.waitFor((message) => message["kind"] === "v2.journey.inspect-barrier", "wait snapshot barrier");
      const decided = await cliOk<Record<string, unknown>>(fixture, [
        "decide",
        accepted.runId,
        gateId,
        "accept",
        "--request-id",
        "journey-accept-decide",
        "--json",
      ]);
      expect(decided).toMatchObject({ runId: accepted.runId, gateId, decision: "accept" });
      owner.send({ kind: "v2.journey.release-inspect" });
      const waitResult = await waitPromise;
      expect(waitResult.code, waitResult.stderr).toBe(0);
      expect(JSON.parse(waitResult.stdout)).toMatchObject({
        runId: accepted.runId,
        status: "completed",
        terminal: true,
        result: { result: "accept", reviews: [{ blocked: false }, { blocked: true, summary: "billing:risk" }] },
      });

      // Reject: timeout never cancels; watch disconnects, then strictly resumes after its cursor.
      const rejected = await submit(fixture, {
        file: "review.ts",
        goal: "Review blocked reject",
        requestId: "journey-reject",
      });
      const rejectGateWait = await cliOk<Record<string, unknown>>(fixture, [
        "wait",
        rejected.runId,
        "--until",
        "gate-or-terminal",
        "--timeout",
        "30s",
        "--json",
      ], { timeoutMs: 40_000 });
      const rejectGateId = (rejectGateWait["gates"] as Array<Record<string, unknown>>)[0]?.["gateId"] as string;
      const timedOut = await runCli(fixture, [
        "wait",
        rejected.runId,
        "--timeout",
        "1s",
        "--json",
      ]);
      expect(timedOut.code).toBe(4);
      expect(JSON.parse(timedOut.stdout)).toMatchObject({
        code: "timed_out",
        runId: rejected.runId,
      });
      expect((await statusOf(fixture, rejected.runId)).status).toBe("waiting");
      expect((await gateList(fixture)).some((gate) => gate["runId"] === rejected.runId && gate["status"] === "pending")).toBe(true);

      const streamed = spawn(process.execPath, [cliEntry, "watch", rejected.runId, "--jsonl"], {
        env: minimalEnv(fixture),
        cwd: fixture.project,
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.add(streamed);
      if (typeof streamed.pid === "number") cleanupPids.add(streamed.pid);
      let streamedOut = "";
      streamed.stdout?.on("data", (chunk: Buffer) => {
        streamedOut += chunk.toString("utf8");
      });
      const deadline = Date.now() + 20_000;
      let lastCursor = 0;
      for (;;) {
        const lines = parseJsonl(streamedOut);
        const pendingEvent = lines.find(
          (line) => line["type"] === "event" && (line["event"] as Record<string, unknown>)["kind"] === "gate_pending",
        );
        if (pendingEvent !== undefined) {
          lastCursor = pendingEvent["cursor"] as number;
          break;
        }
        if (Date.now() > deadline) throw new Error(`watch did not stream gate_pending: ${streamedOut}`);
        await sleep(25);
      }
      expect(lastCursor).toBeGreaterThan(0);
      streamed.kill("SIGKILL");
      await new Promise<void>((resolve) => streamed.once("exit", () => resolve()));
      children.delete(streamed);

      const rejectDecided = await cliOk<Record<string, unknown>>(fixture, [
        "decide",
        rejected.runId,
        rejectGateId,
        "reject",
        "--request-id",
        "journey-reject-decide",
        "--json",
      ]);
      expect(rejectDecided).toMatchObject({ decision: "reject" });
      const resumedRun = await runCli(fixture, [
        "watch",
        rejected.runId,
        "--after",
        String(lastCursor),
        "--jsonl",
      ]);
      expect(resumedRun.code, resumedRun.stderr).toBe(0);
      const resumedLines = parseJsonl(resumedRun.stdout);
      const resumedEvents = eventLines(resumedLines);
      expect(resumedEvents.length).toBeGreaterThanOrEqual(2);
      expect(resumedEvents.every((line) => (line["cursor"] as number) > lastCursor)).toBe(true);
      expect(resumedEvents.some((line) => (line["event"] as Record<string, unknown>)["kind"] === "gate_decided")).toBe(true);
      expect(resumedEvents.some((line) => (line["event"] as Record<string, unknown>)["kind"] === "run_completed")).toBe(true);
      expect(resumedEvents.some((line) => (line["event"] as Record<string, unknown>)["kind"] === "gate_pending")).toBe(false);
      expect(resumedLines[resumedLines.length - 1]).toMatchObject({ type: "watch_end", status: "completed", terminal: true });

      const finalRejected = await cliOk<Record<string, unknown>>(fixture, [
        "wait",
        rejected.runId,
        "--timeout",
        "10s",
        "--json",
      ]);
      expect(finalRejected).toMatchObject({
        status: "completed",
        result: { result: "reject", reviews: [{ blocked: false }, { blocked: true }] },
      });

      const stop = await runCli(fixture, ["daemon", "stop", "--json"]);
      expect(stop.code, stop.stderr).toBe(0);
      await owner.waitExit();
    },
    180_000,
  );

  it(
    "fails the run on an uncaught reviewer failure and keeps failed status readable with exit 0",
    async () => {
      const fixture = makeFixture();
      const owner = await startReadyOwner(fixture);
      const admitted = await submit(fixture, {
        file: "review.ts",
        goal: "Reviewer failure case",
        requestId: "journey-failure",
      });
      const waitResult = await runCli(fixture, [
        "wait",
        admitted.runId,
        "--until",
        "gate-or-terminal",
        "--timeout",
        "30s",
        "--json",
      ], { timeoutMs: 40_000 });
      expect(waitResult.code).toBe(1);
      const waitJson = JSON.parse(waitResult.stdout) as Record<string, unknown>;
      expect(waitJson).toMatchObject({
        runId: admitted.runId,
        status: "failed",
        terminal: true,
        failure: { code: "parallel_failed" },
      });
      expect(waitJson["result"]).toBeUndefined();
      expect(String((waitJson["failure"] as Record<string, unknown>)["message"])).toContain("invalid_output");

      const statusResult = await runCli(fixture, ["status", admitted.runId, "--json"]);
      expect(statusResult.code, statusResult.stderr).toBe(0);
      const statusJson = JSON.parse(statusResult.stdout) as {
        readonly run: {
          readonly status: string;
          readonly failure: { code: string; message: string };
          readonly operations: Array<Record<string, unknown>>;
          readonly gates: unknown[];
        };
      };
      expect(statusJson.run.status).toBe("failed");
      expect(statusJson.run.failure.code).toBe("parallel_failed");
      expect(statusJson.run.operations.find((op) => op["branchPath"] === "1.1")).toMatchObject({
        kind: "agent",
        status: "failed",
        failureCode: "invalid_output",
      });
      expect(statusJson.run.gates).toEqual([]);
      expect(statusResult.stdout).not.toContain("Reviewer failure case");
      expect(statusResult.stdout).not.toContain("good:ok");

      const watchResult = await runCli(fixture, ["watch", admitted.runId, "--jsonl"]);
      expect(watchResult.code, watchResult.stderr).toBe(0);
      const events = eventLines(parseJsonl(watchResult.stdout));
      expect(events.some((line) => (line["event"] as Record<string, unknown>)["kind"] === "operation_failed")).toBe(true);
      expect(events.some((line) => (line["event"] as Record<string, unknown>)["kind"] === "run_failed")).toBe(true);
      expect(watchResult.stdout).not.toContain("Reviewer failure case");
      expect(watchResult.stdout).not.toContain("invalid_output: reviewer failed");

      const stop = await runCli(fixture, ["daemon", "stop", "--json"]);
      expect(stop.code, stop.stderr).toBe(0);
      await owner.waitExit();
    },
    180_000,
  );

  it(
    "refuses an expired cursor, serves an explicit fresh snapshot, and detaches a slow watcher without blocking commits",
    async () => {
      const fixture = makeFixture({ limits: { queuedEvents: 6 } });
      const owner = await startReadyOwner(fixture);
      const admitted = await submit(fixture, {
        file: "review.ts",
        goal: "Review the login flow",
        requestId: "journey-expire",
      });
      await cliOk<Record<string, unknown>>(fixture, [
        "wait",
        admitted.runId,
        "--timeout",
        "30s",
        "--json",
      ], { timeoutMs: 40_000 });
      const status = await statusOf(fixture, admitted.runId);
      expect(status.cursor).toBeGreaterThan(6);
      const expired = await runCli(fixture, [
        "watch",
        admitted.runId,
        "--after",
        "1",
        "--jsonl",
      ]);
      expect(expired.code).toBe(1);
      expect(expired.stdout).toBe("");
      expect(JSON.parse(expired.stderr.trim())).toMatchObject({
        code: "cursor_expired",
        runId: admitted.runId,
      });
      const snapshot = await runCli(fixture, [
        "watch",
        admitted.runId,
        "--after",
        "1",
        "--snapshot",
        "--jsonl",
      ]);
      expect(snapshot.code, snapshot.stderr).toBe(0);
      const snapshotLines = parseJsonl(snapshot.stdout);
      expect(snapshotLines[0]).toMatchObject({
        type: "snapshot",
        run: {
          runId: admitted.runId,
          status: "completed",
          cursor: status.cursor,
        },
      });
      expect(snapshotLines[snapshotLines.length - 1]).toMatchObject({
        type: "watch_end",
        status: "completed",
        terminal: true,
      });

      // A slow watcher is paused after the first event frame; the server detaches the stalled
      // stream (bounded queue/write budget) instead of letting it block durable transitions.
      const manySource = [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({",
        "  input: z.object({}),",
        "  async run(ctx) {",
        "    const decision = await ctx.gate({ question: 'Run the many-agent pass?', choices: ['go'] });",
        "    const outer = await ctx.parallel([0,1,2,3,4,5,6,7,8,9,10,11], async oi => {",
        "      return await ctx.parallel([0,1,2,3,4,5,6], async ii => {",
        "        return await ctx.agent({ role: 'reviewer', prompt: `Work ${oi}-${ii}`, output: z.object({ ok: z.boolean() }) });",
        "      }, { concurrency: 3 });",
        "    }, { concurrency: 3 });",
        "    return { decision, outer };",
        "  },",
        "});",
        "",
      ].join("\n");
      writeFileSync(join(fixture.project, "many.ts"), manySource, { mode: 0o600 });
      const manyRun = await submit(fixture, {
        file: "many.ts",
        requestId: "journey-many",
      });
      const manyGate = await cliOk<Record<string, unknown>>(fixture, [
        "wait",
        manyRun.runId,
        "--until",
        "gate-or-terminal",
        "--timeout",
        "30s",
        "--json",
      ], { timeoutMs: 40_000 });
      const manyGateId = (manyGate["gates"] as Array<Record<string, unknown>>)[0]?.["gateId"] as string;
      expect(typeof manyGateId).toBe("string");
      const watched = spawn(process.execPath, [cliEntry, "watch", manyRun.runId, "--jsonl"], {
        env: minimalEnv(fixture),
        cwd: fixture.project,
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.add(watched);
      if (typeof watched.pid === "number") cleanupPids.add(watched.pid);
      let watchedErr = "";
      let watchedOut = "";
      watched.stdout?.on("data", (chunk: Buffer) => {
        watchedOut += chunk.toString("utf8");
      });
      watched.stderr?.on("data", (chunk: Buffer) => {
        watchedErr += chunk.toString("utf8");
      });
      const firstLineDeadline = Date.now() + 15_000;
      while (!watchedOut.includes("\n")) {
        if (Date.now() > firstLineDeadline) throw new Error(`slow watcher never connected: ${watchedErr}`);
        await sleep(10);
      }
      process.kill(watched.pid as number, "SIGSTOP");
      // Release the run's gate: the many-agent workflow commits hundreds of events while the
      // watcher is stopped. Durable transitions must not be held by the slow peer.
      await cliOk<Record<string, unknown>>(fixture, [
        "decide",
        manyRun.runId,
        manyGateId,
        "go",
        "--request-id",
        "journey-many-decide",
        "--json",
      ]);
      const manyFinished = await cliOk<Record<string, unknown>>(fixture, [
        "wait",
        manyRun.runId,
        "--timeout",
        "30s",
        "--json",
      ], { timeoutMs: 40_000 });
      expect(manyFinished).toMatchObject({ status: "completed", terminal: true });
      const manyStatus = await statusOf(fixture, manyRun.runId);
      expect(manyStatus.operations?.length).toBe(98);
      await sleep(6_000);
      process.kill(watched.pid as number, "SIGCONT");
      const exitDeadline = Date.now() + 12_000;
      while (watched.exitCode === null && watched.signalCode === null) {
        if (Date.now() > exitDeadline) {
          watched.kill("SIGKILL");
          throw new Error("the slow watcher was not detached by the daemon");
        }
        await sleep(50);
      }
      children.delete(watched);
      expect(watched.exitCode, `stderr=${watchedErr}`).toBe(3);
      expect(JSON.parse(watchedErr.trim())).toMatchObject({ code: "daemon_unavailable" });

      const stop = await runCli(fixture, ["daemon", "stop", "--json"]);
      expect(stop.code, stop.stderr).toBe(0);
      await owner.waitExit();
    },
    180_000,
  );

  it(
    "times wait --timeout as one absolute deadline across delayed daemon readiness",
    async () => {
      const fixture = makeFixture();
      const hangBase = mkdtempSync(join(tmpdir(), "argos-hang-"));
      chmodSync(hangBase, 0o700);
      tempRoots.push(hangBase);
      const socketPath = join(hangBase, "h.sock");
      const openSockets = new Set<Socket>();
      const server = createServer((socket) => {
        openSockets.add(socket);
        socket.on("error", () => undefined);
        socket.on("close", () => openSockets.delete(socket));
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => resolve());
      });
      try {
        const started = Date.now();
        const result = await runCli(
          fixture,
          ["wait", "run-delayed", "--timeout", "300ms", "--json"],
          { env: { ...minimalEnv(fixture), HC_SOCKET: socketPath }, timeoutMs: 10_000 },
        );
        const elapsed = Date.now() - started;
        expect(result.code, result.stderr).toBe(4);
        expect(JSON.parse(result.stdout)).toMatchObject({
          code: "timed_out",
          runId: "run-delayed",
        });
        expect(elapsed).toBeGreaterThanOrEqual(150);
        expect(elapsed).toBeLessThan(5_000);
      } finally {
        for (const socket of openSockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    30_000,
  );

  it(
    "detaches a real running watch CLI whose stdout pipe is unread while durable commits continue",
    async () => {
      const fixture = makeFixture();
      const owner = await startReadyOwner(fixture);
      try {
        const question = "Q".repeat(500);
        const choices = Array.from({ length: 16 }, (_, index) =>
          `${String.fromCharCode(65 + index)}${"c".repeat(63)}`,
        );
        const declarations = Array.from({ length: 80 }, (_, index) => `d${String(index)}`);
        const source = [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "export default workflow({",
          "  input: z.object({}),",
          "  async run(ctx) {",
          `    const q = ${JSON.stringify(question)};`,
          `    const choices = ${JSON.stringify(choices)};`,
          ...declarations.map((name) =>
            `    const ${name} = await ctx.gate({ question: q, choices });`,
          ),
          `    return { decisions: [${declarations.join(", ")}] };`,
          "  },",
          "});",
          "",
        ].join("\n");
        writeFileSync(join(fixture.project, "many-gates.ts"), source, { mode: 0o600 });
        const run = await submit(fixture, {
          file: "many-gates.ts",
          requestId: "journey-unread-stdout",
        });
        const comment = "m".repeat(500);
        const decidedBy = "b".repeat(128);
        const decidedVia = "v".repeat(128);
        for (let index = 0; index < 79; index += 1) {
          const gateWait = await cliOk<Record<string, unknown>>(
            fixture,
            ["wait", run.runId, "--until", "gate-or-terminal", "--timeout", "20s", "--json"],
            { timeoutMs: 30_000 },
          );
          const gate = (gateWait["gates"] as Array<Record<string, unknown>>)[0];
          expect(gate?.["status"]).toBe("pending");
          await cliOk(fixture, [
            "decide",
            run.runId,
            gate?.["gateId"] as string,
            choices[0] as string,
            "--comment",
            comment,
            "--decided-by",
            decidedBy,
            "--decided-via",
            decidedVia,
            "--request-id",
            `journey-unread-setup-${String(index)}`,
            "--json",
          ]);
        }
        const finalGateWait = await cliOk<Record<string, unknown>>(
          fixture,
          ["wait", run.runId, "--until", "gate-or-terminal", "--timeout", "10s", "--json"],
          { timeoutMs: 20_000 },
        );
        const finalGate = (finalGateWait["gates"] as Array<Record<string, unknown>>)[0];
        expect(finalGate?.["status"]).toBe("pending");
        const statusRaw = await runCli(fixture, ["status", run.runId, "--json"]);
        expect(statusRaw.code, statusRaw.stderr).toBe(0);
        const statusParsed = JSON.parse(statusRaw.stdout) as {
          readonly run: Record<string, unknown>;
        };
        const snapshotBytes = Buffer.byteLength(JSON.stringify(statusParsed.run), "utf8");
        expect(snapshotBytes).toBeGreaterThan(190_000);
        expect(JSON.stringify(statusParsed.run)).not.toContain(comment);
        expect(statusParsed.run["operations"]).toHaveLength(80);
        expect(statusParsed.run["gates"]).toHaveLength(80);

        owner.send({ kind: "v2.journey.arm-inspect" });
        await owner.waitFor(
          (message) => message["kind"] === "v2.journey.inspect-armed",
          "inspect barrier armed",
        );
        const watched = spawn(
          process.execPath,
          [cliEntry, "watch", run.runId, "--snapshot", "--jsonl"],
          {
            env: minimalEnv(fixture),
            cwd: fixture.project,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        children.add(watched);
        if (typeof watched.pid === "number") cleanupPids.add(watched.pid);
        watched.stdout?.pause();
        let watchedErr = "";
        watched.stderr?.on("data", (chunk: Buffer) => {
          watchedErr += chunk.toString("utf8");
        });
        await owner.waitFor(
          (message) => message["kind"] === "v2.journey.inspect-barrier",
          "watch snapshot barrier",
        );
        owner.send({ kind: "v2.journey.release-inspect" });
        await owner.waitFor(
          (message) => message["kind"] === "v2.journey.inspect-released",
          "watch snapshot barrier released",
        );

        const commitStarted = Date.now();
        await cliOk(fixture, [
          "decide",
          run.runId,
          finalGate?.["gateId"] as string,
          choices[0] as string,
          "--request-id",
          "journey-unread-stdout-final",
          "--json",
        ]);
        const finished = await cliOk<Record<string, unknown>>(
          fixture,
          ["wait", run.runId, "--timeout", "20s", "--json"],
          { timeoutMs: 30_000 },
        );
        expect(finished).toMatchObject({ status: "completed", terminal: true });
        expect(Date.now() - commitStarted).toBeLessThan(4_000);
        const finalStatus = await statusOf(fixture, run.runId);
        expect(finalStatus.status).toBe("completed");

        const exitDeadline = Date.now() + 15_000;
        while (watched.exitCode === null && watched.signalCode === null) {
          if (Date.now() > exitDeadline) {
            watched.kill("SIGKILL");
            throw new Error("the unread-stdout watcher was not detached in bounded time");
          }
          await sleep(50);
        }
        children.delete(watched);
        watched.stdout?.destroy();
        expect(watched.exitCode, `stderr=${watchedErr}`).toBe(3);
        expect(JSON.parse(watchedErr.trim())).toMatchObject({ code: "daemon_unavailable" });

        const stop = await runCli(fixture, ["daemon", "stop", "--json"]);
        expect(stop.code, stop.stderr).toBe(0);
        await owner.waitExit();
      } catch (error) {
        try {
          await runCli(fixture, ["daemon", "stop", "--json"]);
        } catch {
          // Best effort owner cleanup; afterEach kills remaining owned processes.
        }
        throw error;
      }
    },
    180_000,
  );
});
