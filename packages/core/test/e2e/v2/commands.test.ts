/**
 * End-to-end `ctx.exec` tests: real isolated compiler/replay, authenticated daemon, real CLI and
 * directly spawned operator-approved commands in private temp projects. Covers policy denial
 * before launch, nonzero exits, bounded output, allowArgs, timeout/failed-start typed failures,
 * replay without re-running, parallel execution and limits, writer checkout serialization,
 * status/watch redaction, and crash/restart suspension without silent relaunch.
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
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";
import { spawnLocalCommand } from "../../../src/v2/platform/helper.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const cliEntry = join(repoRoot, "packages/cli/dist/index.js");

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
  readonly marker: string;
  readonly log: string;
}

interface CommandPolicy {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly write?: "read-only" | "shared-checkout";
  readonly allowArgs?: boolean;
}

const tempRoots: string[] = [];
const children = new Set<ChildProcess>();
const extraPids = new Set<number>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function killProcessTreeForRoot(root: string): void {
  for (const child of [...children]) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const pid of extraPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const pid of psPidsContaining(root)) {
    if (pid === process.pid) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

afterEach(async () => {
  for (const root of [...tempRoots]) killProcessTreeForRoot(root);
  const deadline = Date.now() + 5_000;
  for (;;) {
    const leftovers = tempRoots.flatMap((root) =>
      psPidsContaining(root).filter((pid) => pid !== process.pid && pidAlive(pid)),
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
    await sleep(20);
  }
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  children.clear();
  extraPids.clear();
});

function nodeScript(script: string, ...args: string[]): string[] {
  return [process.execPath, "-e", script, ...args];
}

function makeFixture(options: {
  readonly commands:
    | Record<string, CommandPolicy>
    | ((paths: { readonly base: string; readonly marker: string; readonly log: string }) => Record<string, CommandPolicy>);
  readonly limits?: Record<string, number>;
  readonly workersWrite?: "read-only" | "shared-checkout";
  readonly git?: boolean;
}): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-e2e-exec-")));
  chmodSync(base, 0o700);
  tempRoots.push(base);
  const home = join(base, "v2home");
  const project = join(base, "project");
  const marker = join(base, "marker.log");
  const log = join(base, "events.log");
  const commands =
    typeof options.commands === "function"
      ? options.commands({ base, marker, log })
      : options.commands;
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  if (options.git === true) {
    const init = spawnSync("/usr/bin/git", ["init", "-q", "."], {
      cwd: project,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: base,
        LANG: "C",
        LC_ALL: "C",
        TZ: "UTC",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      encoding: "utf8",
    });
    if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
  }
  const policy = {
    version: 1,
    allowedProjectRoots: [project],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: options.workersWrite ?? "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS, ...(options.limits ?? {}) },
    commands,
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  return { base, home, project, marker, log };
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

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(
  fixture: Fixture,
  args: readonly string[],
  timeoutMs = 60_000,
): Promise<CliResult> {
  if (!existsSync(cliEntry)) {
    return Promise.reject(new Error(`built CLI is missing: ${cliEntry}`));
  }
  return new Promise<CliResult>((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: minimalEnv(fixture),
      cwd: fixture.project,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      reject(new Error(`CLI timed out: ${args.join(" ")}`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      children.delete(child);
      resolve({ code, stdout, stderr });
    });
  });
}

function writeWorkflow(fixture: Fixture, name: string, source: string): string {
  const file = join(fixture.project, name);
  writeFileSync(file, source, { mode: 0o600 });
  return file;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

async function submit(fixture: Fixture, file: string, requestId: string): Promise<string> {
  const result = await runCli(fixture, ["run", file, "--request-id", requestId, "--json"]);
  if (result.code !== 0) {
    throw new Error(`run ${file} failed (${String(result.code)}): ${result.stdout} ${result.stderr}`);
  }
  const parsed = JSON.parse(result.stdout) as { readonly runId: string };
  return parsed.runId;
}

async function waitRun(
  fixture: Fixture,
  runId: string,
  timeout = "20s",
): Promise<Record<string, unknown>> {
  const result = await runCli(fixture, ["wait", runId, "--timeout", timeout, "--json"]);
  if (result.code !== 0 && result.code !== 1) {
    throw new Error(`wait ${runId} failed (${String(result.code)}): ${result.stdout} ${result.stderr}`);
  }
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function statusOf(fixture: Fixture, runId: string): Promise<Record<string, unknown>> {
  const result = await runCli(fixture, ["status", runId, "--json"]);
  if (result.code !== 0) {
    throw new Error(`status ${runId} failed (${String(result.code)}): ${result.stdout} ${result.stderr}`);
  }
  return (JSON.parse(result.stdout) as { readonly run: Record<string, unknown> }).run;
}

describe("ctx.exec with operator-approved commands", () => {
  it("denies unapproved commands/args before launch and enforces non-Git writer refusal", async () => {
    const fixture = makeFixture({
      commands: ({ marker }) => ({
        mark: {
          argv: nodeScript(
            `require('fs').appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`,
          ),
          timeoutMs: 5_000,
        },
        writer: {
          argv: nodeScript(
            `require('fs').appendFileSync(${JSON.stringify(marker)}, 'writer\\n')`,
          ),
          timeoutMs: 5_000,
          write: "shared-checkout",
        },
      }),
      workersWrite: "shared-checkout",
    });

    const denied = writeWorkflow(
      fixture,
      "denied.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  await ctx.exec({ command: 'not-approved' });",
        "  return {};",
        "} });",
        "",
      ].join("\n"),
    );
    const deniedId = await submit(fixture, denied, "deny-command");
    const deniedWait = await waitRun(fixture, deniedId);
    expect(deniedWait).toMatchObject({
      status: "failed",
      failure: { code: "policy_denied" },
    });
    expect(existsSync(fixture.marker)).toBe(false);
    const deniedStatus = await statusOf(fixture, deniedId);
    expect(deniedStatus["operations"]).toEqual([]);

    const deniedArgs = writeWorkflow(
      fixture,
      "denied-args.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  await ctx.exec({ command: 'mark', args: ['extra'] });",
        "  return {};",
        "} });",
        "",
      ].join("\n"),
    );
    const deniedArgsId = await submit(fixture, deniedArgs, "deny-args");
    const deniedArgsWait = await waitRun(fixture, deniedArgsId);
    expect(deniedArgsWait).toMatchObject({
      status: "failed",
      failure: { code: "policy_denied" },
    });
    expect(existsSync(fixture.marker)).toBe(false);

    const writer = writeWorkflow(
      fixture,
      "writer.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  await ctx.exec({ command: 'writer' });",
        "  return {};",
        "} });",
        "",
      ].join("\n"),
    );
    const writerId = await submit(fixture, writer, "writer-non-git");
    const writerWait = await waitRun(fixture, writerId);
    expect(writerWait["status"]).toBe("suspended");
    expect(String(writerWait["suspensionReason"])).toContain("write_mode_unsupported");
    expect(existsSync(fixture.marker)).toBe(false);
    await runCli(fixture, ["cancel", writerId, "--json"]);
    await runCli(fixture, ["daemon", "stop", "--json"]);
  });

  it("runs commands, returns nonzero results, replays stored results and redacts output in status/watch", async () => {
    const fixture = makeFixture({
      commands: ({ marker }) => ({
        mark: {
          argv: nodeScript(
            `const fs=require('fs'); fs.appendFileSync(${JSON.stringify(marker)}, 'mark\\n'); console.log('TAIL-MARKER-SENTINEL')`,
          ),
          timeoutMs: 5_000,
        },
        fail: {
          argv: nodeScript(
            "console.log('FAIL-OUT-SENTINEL'); console.error('FAIL-ERR-SENTINEL'); process.exit(7)",
          ),
          timeoutMs: 5_000,
        },
        echo: {
          argv: nodeScript("process.stdout.write(process.argv.slice(1).join(','))", "base"),
          timeoutMs: 5_000,
          allowArgs: true,
        },
        slow: {
          argv: nodeScript("setTimeout(() => {}, 5000)"),
          timeoutMs: 150,
        },
        missing: {
          argv: ["/nonexistent/argos-command-missing"],
          timeoutMs: 1_000,
        },
        noisy: {
          argv: nodeScript(
            "process.stdout.write('N'.repeat(20000) + 'NOISY-END-SENTINEL')",
          ),
          timeoutMs: 5_000,
        },
      }),
    });

    const workflow = writeWorkflow(
      fixture,
      "exec.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  const first = await ctx.exec({ command: 'mark' });",
        "  const second = await ctx.exec({ command: 'fail' });",
        "  const third = await ctx.exec({ command: 'echo', args: ['one', 'two'] });",
        "  let timeoutCode = '';",
        "  let startCode = '';",
        "  try { await ctx.exec({ command: 'slow' }); } catch (error) { timeoutCode = (error as { code: string }).code; }",
        "  try { await ctx.exec({ command: 'missing' }); } catch (error) { startCode = (error as { code: string }).code; }",
        "  const fourth = await ctx.exec({ command: 'noisy' });",
        "  return { first, second, third, fourth, timeoutCode, startCode };",
        "} });",
        "",
      ].join("\n"),
    );
    const runId = await submit(fixture, workflow, "exec-basic");
    const wait = await waitRun(fixture, runId, "30s");
    expect(wait["status"], JSON.stringify(wait)).toBe("completed");
    expect(wait["result"]).toMatchObject({
      first: { exitCode: 0, outputTail: "TAIL-MARKER-SENTINEL\n", outputTruncated: false },
      second: { exitCode: 7, outputTruncated: false },
      third: { exitCode: 0, outputTail: "base,one,two", outputTruncated: false },
      fourth: { exitCode: 0, outputTruncated: true },
      timeoutCode: "attempt_timeout",
      startCode: "operation_failed",
    });
    const second = (wait["result"] as { second: { outputTail: string } }).second;
    expect(second.outputTail).toContain("FAIL-OUT-SENTINEL");
    expect(second.outputTail).toContain("FAIL-ERR-SENTINEL");
    const fourth = (wait["result"] as { fourth: { outputTail: string } }).fourth;
    expect(fourth.outputTail.endsWith("NOISY-END-SENTINEL")).toBe(true);
    expect(fourth.outputTail.length).toBeLessThan(20_000);
    expect(readFileSync(fixture.marker, "utf8").trimEnd().split("\n")).toEqual(["mark"]);

    const statusResult = await runCli(fixture, ["status", runId, "--json"]);
    expect(statusResult.code, statusResult.stderr).toBe(0);
    const status = (JSON.parse(statusResult.stdout) as { run: { operations: Array<Record<string, unknown>> } }).run;
    expect(status.operations.map((operation) => operation["kind"])).toEqual([
      "exec",
      "exec",
      "exec",
      "exec",
      "exec",
      "exec",
    ]);
    expect(status.operations.map((operation) => operation["command"])).toEqual([
      "mark",
      "fail",
      "echo",
      "slow",
      "missing",
      "noisy",
    ]);
    expect(status.operations[0]?.["exitCode"]).toBe(0);
    expect(status.operations[1]?.["exitCode"]).toBe(7);
    expect(status.operations[2]?.["exitCode"]).toBe(0);
    expect(status.operations[3]?.["exitCode"]).toBeNull();
    expect(status.operations[4]?.["exitCode"]).toBeNull();
    expect(status.operations[5]?.["exitCode"]).toBe(0);
    for (const operation of status.operations) {
      const timing = operation["timing"] as { startedAt: number | null; updatedAt: number | null };
      expect(typeof timing.startedAt).toBe("number");
      expect(typeof timing.updatedAt).toBe("number");
    }
    const statusText = statusResult.stdout;
    for (const sentinel of ["TAIL-MARKER-SENTINEL", "FAIL-OUT-SENTINEL", "FAIL-ERR-SENTINEL", "NOISY-END-SENTINEL"]) {
      expect(statusText).not.toContain(sentinel);
    }
    const humanStatus = await runCli(fixture, ["status", runId]);
    expect(humanStatus.code).toBe(0);
    expect(humanStatus.stdout).toContain("command=mark exitCode=0");
    expect(humanStatus.stdout).toContain("command=fail exitCode=7");
    expect(humanStatus.stdout).not.toContain("TAIL-MARKER-SENTINEL");

    const watchJson = await runCli(fixture, ["watch", runId, "--snapshot", "--jsonl"]);
    expect(watchJson.code, watchJson.stderr).toBe(0);
    const snapshots = watchJson.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(snapshots[0]).toMatchObject({ type: "snapshot" });
    expect(watchJson.stdout).toContain('"command":"mark"');
    expect(watchJson.stdout).toContain('"exitCode":7');
    expect(watchJson.stdout).not.toContain("TAIL-MARKER-SENTINEL");
    expect(watchJson.stdout).not.toContain("FAIL-OUT-SENTINEL");
    expect(watchJson.stdout).not.toContain("NOISY-END-SENTINEL");

    const watchEvents = await runCli(fixture, ["watch", runId, "--jsonl"]);
    expect(watchEvents.code, watchEvents.stderr).toBe(0);
    expect(watchEvents.stdout).toContain('"command":"mark"');
    expect(watchEvents.stdout).toContain('"exitCode":7');
    expect(watchEvents.stdout).toContain('"durationMs"');
    expect(watchEvents.stdout).not.toContain("TAIL-MARKER-SENTINEL");
    expect(watchEvents.stdout).not.toContain("FAIL-OUT-SENTINEL");
    expect(watchEvents.stdout).not.toContain("NOISY-END-SENTINEL");

    const watchHuman = await runCli(fixture, ["watch", runId]);
    expect(watchHuman.code).toBe(0);
    expect(watchHuman.stdout).toContain("command=mark");
    expect(watchHuman.stdout).toContain("exitCode=7");
    expect(watchHuman.stdout).not.toContain("TAIL-MARKER-SENTINEL");

    await runCli(fixture, ["daemon", "stop", "--json"]);
  });

  it("runs ctx.exec in ctx.parallel under operation/worker limits and serializes writer checkout", async () => {
    const parallelFixture = makeFixture({
      commands: ({ log }) => ({
        mark: {
          argv: nodeScript(
            `const fs=require('fs'); fs.appendFileSync(${JSON.stringify(log)}, 'start '+Date.now()+'\\n'); setTimeout(() => { fs.appendFileSync(${JSON.stringify(log)}, 'end '+Date.now()+'\\n'); console.log('done'); }, 80)`,
          ),
          timeoutMs: 5_000,
        },
      }),
    });

    const parallelWorkflow = writeWorkflow(
      parallelFixture,
      "parallel.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  return ctx.parallel([0, 1, 2], async () => ctx.exec({ command: 'mark' }), { concurrency: 2 });",
        "} });",
        "",
      ].join("\n"),
    );
    const parallelRunId = await submit(parallelFixture, parallelWorkflow, "parallel-exec");
    const parallelWait = await waitRun(parallelFixture, parallelRunId, "30s");
    expect(parallelWait["status"], JSON.stringify(parallelWait)).toBe("completed");
    const rows = parallelWait["result"] as Array<{ exitCode: number }>;
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.exitCode === 0)).toBe(true);
    const parallelStatus = await statusOf(parallelFixture, parallelRunId);
    const parallelOperations = parallelStatus["operations"] as Array<{ kind: string }>;
    expect(parallelOperations.filter((operation) => operation.kind === "exec")).toHaveLength(3);
    expect(parallelOperations.filter((operation) => operation.kind === "parallel")).toHaveLength(1);
    const budgets = parallelStatus["budgets"] as {
      reservations: { operations: number; activeWorkers: number };
    };
    expect(budgets.reservations.operations).toBe(4);
    expect(budgets.reservations.activeWorkers).toBe(0);
    const logLines = readFileSync(parallelFixture.log, "utf8").trimEnd().split("\n");
    expect(logLines.filter((line) => line.startsWith("start")).length).toBe(3);
    expect(logLines.filter((line) => line.startsWith("end")).length).toBe(3);
    await runCli(parallelFixture, ["daemon", "stop", "--json"]);

    // Operation limit: parallel container + two exec branches exceed maxOperations=2 -> zero runs.
    const limitFixture = makeFixture({
      commands: ({ marker }) => ({
        mark: {
          argv: nodeScript(`require('fs').appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`),
          timeoutMs: 5_000,
        },
      }),
      limits: { maxOperations: 2 },
    });
    const limitWorkflow = writeWorkflow(
      limitFixture,
      "limit.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  return ctx.parallel([0, 1], async () => ctx.exec({ command: 'mark' }));",
        "} });",
        "",
      ].join("\n"),
    );
    const limitRunId = await submit(limitFixture, limitWorkflow, "exec-operation-limit");
    const limitWait = await waitRun(limitFixture, limitRunId);
    expect(limitWait).toMatchObject({ status: "failed", failure: { code: "operation_limit" } });
    expect(existsSync(limitFixture.marker)).toBe(false);
    await runCli(limitFixture, ["daemon", "stop", "--json"]);

    // Writers share the durable checkout queue: two writer commands never overlap.
    const writerFixture = makeFixture({
      commands: ({ log }) => ({
        wa: {
          argv: nodeScript(
            `const fs=require('fs'); fs.appendFileSync(${JSON.stringify(log)}, 'start a '+Date.now()+'\\n'); setTimeout(() => { fs.appendFileSync(${JSON.stringify(log)}, 'end a '+Date.now()+'\\n'); console.log('a'); }, 120)`,
          ),
          timeoutMs: 5_000,
          write: "shared-checkout",
        },
        wb: {
          argv: nodeScript(
            `const fs=require('fs'); fs.appendFileSync(${JSON.stringify(log)}, 'start b '+Date.now()+'\\n'); setTimeout(() => { fs.appendFileSync(${JSON.stringify(log)}, 'end b '+Date.now()+'\\n'); console.log('b'); }, 120)`,
          ),
          timeoutMs: 5_000,
          write: "shared-checkout",
        },
      }),
      workersWrite: "shared-checkout",
      git: true,
    });
    const writerWorkflow = writeWorkflow(
      writerFixture,
      "writers.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  return ctx.parallel(['wa', 'wb'], async (command) => ctx.exec({ command }), { concurrency: 2 });",
        "} });",
        "",
      ].join("\n"),
    );
    const writerRunId = await submit(writerFixture, writerWorkflow, "writer-queue");
    const writerWait = await waitRun(writerFixture, writerRunId, "30s");
    expect(writerWait["status"], JSON.stringify(writerWait)).toBe("completed");
    const writerLog = readFileSync(writerFixture.log, "utf8").trimEnd().split("\n");
    expect(writerLog).toHaveLength(4);
    const intervals = new Map<string, { start?: number; end?: number }>();
    for (const line of writerLog) {
      const [kind, tag, time] = line.split(" ");
      const entry = intervals.get(tag ?? "") ?? {};
      if (kind === "start") entry.start = Number(time);
      else entry.end = Number(time);
      intervals.set(tag ?? "", entry);
    }
    const ordered = [...intervals.values()].sort((left, right) => (left.start ?? 0) - (right.start ?? 0));
    expect(ordered).toHaveLength(2);
    expect((ordered[0]?.end ?? 0) <= (ordered[1]?.start ?? 0)).toBe(true);
    await runCli(writerFixture, ["daemon", "stop", "--json"]);
  });

  it("suspends launch_uncertain on daemon death without relaunching the command", async () => {
    let pidFile = "";
    const fixture = makeFixture({
      commands: ({ base, marker }) => {
        pidFile = join(base, "command.pid");
        return {
          hang: {
            argv: nodeScript(
              `const fs=require('fs'); fs.appendFileSync(${JSON.stringify(marker)}, 'started\\n'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)`,
            ),
            timeoutMs: 60_000,
          },
        };
      },
    });
    const workflow = writeWorkflow(
      fixture,
      "hang.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  await ctx.exec({ command: 'hang' });",
        "  return { done: true };",
        "} });",
        "",
      ].join("\n"),
    );
    const runId = await submit(fixture, workflow, "exec-crash");
    await waitUntil(
      () => existsSync(fixture.marker) && existsSync(pidFile),
      "command to start",
    );
    const commandPid = Number(readFileSync(pidFile, "utf8"));
    extraPids.add(commandPid);
    await waitUntil(
      async () => {
        const status = await statusOf(fixture, runId);
        const attempts = status["attempts"] as Array<{ phase?: string; crossed?: boolean }>;
        return attempts.some((attempt) => attempt.crossed === true);
      },
      "command launch crossing",
    );
    const daemonStatus = await runCli(fixture, ["daemon", "status", "--json"]);
    expect(daemonStatus.code, daemonStatus.stderr).toBe(0);
    const daemonPid = (JSON.parse(daemonStatus.stdout) as { pid?: number }).pid;
    expect(typeof daemonPid).toBe("number");
    process.kill(daemonPid as number, "SIGKILL");
    await waitUntil(() => !pidAlive(daemonPid as number), "daemon death");
    await waitUntil(
      async () => {
        const result = await runCli(fixture, ["status", runId, "--json"]);
        if (result.code !== 0) return false;
        const run = (JSON.parse(result.stdout) as { run: Record<string, unknown> }).run;
        return run["status"] === "suspended";
      },
      "suspended after restart",
    );
    const suspended = await statusOf(fixture, runId);
    expect(suspended["status"]).toBe("suspended");
    expect(String(suspended["suspensionReason"])).toContain("launch_uncertain");
    const suspendedAttempts = suspended["attempts"] as Array<{ phase: string; cleanup: string }>;
    expect(suspendedAttempts.some((attempt) => attempt.phase === "suspended")).toBe(true);
    expect(
      (suspended["unresolvedWorkers"] as Array<Record<string, unknown>>).some(
        (worker) => worker["executor"] === "command",
      ),
    ).toBe(true);
    expect(readFileSync(fixture.marker, "utf8").trimEnd().split("\n")).toEqual(["started"]);

    const resume = await runCli(fixture, ["resume", runId, "--json"]);
    if (resume.code !== 0) {
      throw new Error(`resume failed (${String(resume.code)}): ${resume.stdout} ${resume.stderr}`);
    }
    await sleep(500);
    const afterResume = await statusOf(fixture, runId);
    expect(afterResume["status"]).toBe("suspended");
    expect(String(afterResume["suspensionReason"])).toContain("launch_uncertain");
    expect(readFileSync(fixture.marker, "utf8").trimEnd().split("\n")).toEqual(["started"]);
    await runCli(fixture, ["cancel", runId, "--json"]);
    try {
      process.kill(commandPid, "SIGKILL");
    } catch {
      // Already exited.
    }
    await runCli(fixture, ["daemon", "stop", "--json"]);
  });

  it("suspends after a graceful daemon stop while a command is running", async () => {
    let pidFile = "";
    const fixture = makeFixture({
      commands: ({ base, marker }) => {
        pidFile = join(base, "graceful.pid");
        return {
          hang: {
            argv: nodeScript(
              `const fs=require('fs'); fs.appendFileSync(${JSON.stringify(marker)}, 'started\\n'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)`,
            ),
            timeoutMs: 60_000,
          },
        };
      },
    });
    const workflow = writeWorkflow(
      fixture,
      "graceful.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  await ctx.exec({ command: 'hang' });",
        "  return { done: true };",
        "} });",
        "",
      ].join("\n"),
    );
    const runId = await submit(fixture, workflow, "exec-graceful-stop");
    await waitUntil(() => existsSync(fixture.marker) && existsSync(pidFile), "command start");
    const commandPid = Number(readFileSync(pidFile, "utf8"));
    extraPids.add(commandPid);
    await waitUntil(
      async () => {
        const status = await statusOf(fixture, runId);
        const attempts = status["attempts"] as Array<{ crossed?: boolean }>;
        return attempts.some((attempt) => attempt.crossed === true);
      },
      "command launch crossing",
    );
    const stop = await runCli(fixture, ["daemon", "stop", "--json"]);
    if (stop.code !== 0) {
      throw new Error(`daemon stop failed (${String(stop.code)}): ${stop.stdout} ${stop.stderr}`);
    }
    const daemonStatus = await runCli(fixture, ["daemon", "status", "--json"]);
    expect(JSON.parse(daemonStatus.stdout)["running"]).toBe(false);
    await waitUntil(
      async () => {
        const result = await runCli(fixture, ["status", runId, "--json"]);
        if (result.code !== 0) return false;
        const run = (JSON.parse(result.stdout) as { run: Record<string, unknown> }).run;
        return run["status"] === "suspended";
      },
      "suspended after graceful restart",
    );
    const status = await statusOf(fixture, runId);
    expect(String(status["suspensionReason"])).toContain("launch_uncertain");
    expect(readFileSync(fixture.marker, "utf8").trimEnd().split("\n")).toEqual(["started"]);
    try {
      process.kill(commandPid, "SIGKILL");
    } catch {
      // Already exited.
    }
    await runCli(fixture, ["cancel", runId, "--json"]);
    await runCli(fixture, ["daemon", "stop", "--json"]);
  });

  it("runs ctx.exec in an authorized per-call cwd and denies an outside cwd before launch", async () => {
    const fixture = makeFixture({
      commands: ({ marker }) => ({
        where: {
          argv: nodeScript(
            `require('fs').appendFileSync(${JSON.stringify(marker)}, process.cwd() + '\\n')`,
          ),
          timeoutMs: 5_000,
        },
      }),
    });
    const subdir = join(fixture.project, "sub");
    mkdirSync(subdir, { mode: 0o700 });
    const workflow = writeWorkflow(
      fixture,
      "exec-cwd.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  const result = await ctx.exec({ command: 'where', cwd: " + JSON.stringify(subdir) + " });",
        "  return { result };",
        "} });",
        "",
      ].join("\n"),
    );
    const runId = await submit(fixture, workflow, "exec-cwd-subdir");
    const waited = await waitRun(fixture, runId);
    expect(waited["status"]).toBe("completed");
    expect(readFileSync(fixture.marker, "utf8").trimEnd()).toBe(realpathSync(subdir));
    const history = await statusOf(fixture, runId);
    expect(history["status"]).toBe("completed");

    const denied = writeWorkflow(
      fixture,
      "exec-cwd-denied.ts",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  await ctx.exec({ command: 'where', cwd: " + JSON.stringify(fixture.base) + " });",
        "  return {};",
        "} });",
        "",
      ].join("\n"),
    );
    const deniedId = await submit(fixture, denied, "exec-cwd-outside");
    const deniedWait = await waitRun(fixture, deniedId);
    expect(deniedWait).toMatchObject({
      status: "failed",
      failure: { code: "policy_denied" },
    });
    expect(readFileSync(fixture.marker, "utf8").trimEnd()).toBe(realpathSync(subdir));
    await runCli(fixture, ["daemon", "stop", "--json"]);
  });
});

describe("local command process lifecycle", () => {
  it("does not signal a stale PID or group after exit when stdio close is delayed", async () => {
    const fixture = makeFixture({ commands: {} });
    const pidFile = join(fixture.base, "local-command-pids.json");
    const script = [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)', process.argv[1]], { stdio: ['ignore', 1, 2] });",
      "fs.writeFileSync(process.argv[2], JSON.stringify({ root: process.pid, holder: holder.pid }));",
      "process.stdout.write('ROOT-OUT\\n');",
      "process.exit(0);",
    ].join("\n");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(minimalEnv(fixture))) {
      if (value !== undefined) env[key] = value;
    }
    const proc = spawnLocalCommand({
      argv: [process.execPath, "-e", script, fixture.base, pidFile],
      cwd: fixture.project,
      env,
      maxTailBytes: 4_096,
    });
    const ready = await proc.ready;
    expect(ready.ok).toBe(true);
    const rootPid = ready.pid as number;
    await waitUntil(() => existsSync(pidFile), "root and holder pids");
    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { readonly root: number; readonly holder: number };
    expect(pids.root).toBe(rootPid);
    extraPids.add(pids.holder);
    await waitUntil(() => !pidAlive(rootPid), "root command exit");
    // Let Node deliver the root `exit` event while the holder keeps stdout open.
    await sleep(100);
    expect(proc.isExited()).toBe(false);
    expect(pidAlive(pids.holder)).toBe(true);

    proc.kill();
    await sleep(100);
    expect(pidAlive(pids.holder)).toBe(true);

    const closed = await proc.closed;
    expect(closed).toEqual({ code: 0, signal: null, spawnError: false, completedAt: expect.any(Number) });
    expect(proc.isExited()).toBe(true);
    expect(proc.snapshotTail(4_096).text).toContain("ROOT-OUT");
    await waitUntil(() => !pidAlive(pids.holder), "holder exit");
  });
});
