/**
 * Phase 11 opt-in real hc smoke (`npm run test:v2:hc`).
 *
 * Requires operator-provisioned hc 0.1.23 (`HC_BIN` or the documented host/VM path). A missing or
 * wrong-version prerequisite fails — never skips. Creates only fresh private temp resources, an
 * isolated core/session/socket/config under that temp root with inherited routing cleared, and
 * one deterministic local fixture template (no model, no external agent, no user templates). The
 * CLI submits two sequential calls, the author exits, a new client retrieves the terminal value
 * via `wait`, and the journey repeats after the daemon dies. Only owned terminals, the isolated
 * core, daemons and temp root are cleaned up.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createHcClient, resolveHcSocket } from "../../../src/hc/client.js";
import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const cliEntry = join(repoRoot, "packages/cli/dist/index.js");
const workerFixture = fileURLToPath(new URL("./fixtures/hc-worker.mjs", import.meta.url));
const sourceFixture = fileURLToPath(new URL("./fixtures/two-calls.ts.txt", import.meta.url));
const reviewFixture = join(repoRoot, "packages/sdk/examples/review.ts");

const daemonPids = new Set<number>();
const cliChildren = new Set<ReturnType<typeof spawn>>();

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

function findHcBinary(): string {
  const explicit = process.env["HC_BIN"];
  const candidates = [
    ...(explicit === undefined || explicit.trim().length === 0 ? [] : [explicit.trim()]),
    process.platform === "darwin" ? "/Users/dt/.local/bin/hc" : "/home/dt/.local/bin/hc",
  ];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next documented prerequisite path.
    }
  }
  throw new Error(
    "real hc prerequisite missing: set HC_BIN or provision hc 0.1.23 at " +
      "/Users/dt/.local/bin/hc (macOS) or /home/dt/.local/bin/hc (Linux Orb argos-v2)",
  );
}

function runHc(hcBin: string, env: NodeJS.ProcessEnv, args: readonly string[]): {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
} {
  const result = spawnSync(hcBin, [...args], { env: { ...env }, encoding: "utf8", timeout: 60_000 });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function runGit(args: readonly string[], cwd: string, home: string): {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
} {
  const result = spawnSync("git", [...args], {
    cwd,
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: home,
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  cwd: string,
  timeoutMs = 150_000,
  stdinText?: string,
): Promise<CliResult> {
  if (!existsSync(cliEntry)) {
    return Promise.reject(new Error(`built v2 CLI entry is missing: ${cliEntry}`));
  }
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: { ...env },
      cwd,
      stdio: [stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    cliChildren.add(child);
    if (stdinText !== undefined && child.stdin !== null) child.stdin.end(stdinText);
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
      rejectRun(new Error(`CLI timed out after ${String(timeoutMs)} ms: ${args.join(" ")}`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      cliChildren.delete(child);
      resolveRun({ code, stdout, stderr });
    });
  });
}

async function waitPidDead(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (pidAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`pid ${String(pid)} did not exit`);
    await sleep(25);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

async function stopDaemonIfRunning(env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  try {
    await runCli(env, ["daemon", "stop", "--json"], cwd, 20_000);
  } catch {
    // Best effort cleanup.
  }
  for (const pid of [...daemonPids]) {
    if (pidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      try {
        await waitPidDead(pid);
      } catch {
        // Best effort cleanup.
      }
    }
  }
}

describe("v2 Phase 11 real hc vertical slice", () => {
  it(
    "runs the sequential two-call slice and the full §2 review workflow through an isolated real hc local fixture, survives daemon death and returns the terminal value to a new client",
    async () => {
      const hcBin = findHcBinary();
      const version = runHc(hcBin, { PATH: process.env["PATH"] ?? "/usr/bin:/bin" }, ["--version"]);
      expect(version.status).toBe(0);
      expect(version.stdout.trim()).toBe("hc 0.1.23");

      const root = realpathSync(mkdtempSync(join("/tmp", "argos-v2-hc-real-")));
      chmodSync(root, 0o700);
      const dirs = {
        home: join(root, "user-home"),
        v2home: join(root, "v2home"),
        project: join(root, "project"),
        config: join(root, "config"),
        state: join(root, "state"),
        run: join(root, "run"),
        data: join(root, "data"),
        cache: join(root, "cache"),
        tmp: join(root, "tmp"),
        worker: join(root, "worker"),
      };
      for (const dir of Object.values(dirs)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
      }
      const session = `argos-v2-p11-${randomBytes(4).toString("hex")}`;
      const env: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: dirs.home,
        LANG: "C",
        LC_ALL: "C",
        TZ: "UTC",
        TMPDIR: dirs.tmp,
        NODE_NO_WARNINGS: "1",
        HC_SESSION: session,
        XDG_CONFIG_HOME: dirs.config,
        XDG_STATE_HOME: dirs.state,
        XDG_RUNTIME_DIR: dirs.run,
        XDG_DATA_HOME: dirs.data,
        XDG_CACHE_HOME: dirs.cache,
        ARGOS_V2_HOME: dirs.v2home,
      };
      expect(env["HC_SOCKET"]).toBeUndefined();

      const endpoint = resolveHcSocket({ env, home: dirs.home });
      const expectedSocket = join(dirs.run, "herdr-core", `${session}.sock`);
      expect(endpoint.source).toBe("runtime_dir");
      expect(endpoint.socket).toBe(expectedSocket);
      expect(realpathSync(root)).toBe(root);
      expect(expectedSocket.startsWith(`${root}${sep}`)).toBe(true);
      expect(existsSync(expectedSocket)).toBe(false);

      let coreStarted = false;
      try {
        const workerPath = join(dirs.worker, "hc-worker.mjs");
        copyFileSync(workerFixture, workerPath);
        chmodSync(workerPath, 0o755);
        const templatesDir = join(dirs.config, "herdr-core", "templates");
        mkdirSync(templatesDir, { recursive: true, mode: 0o700 });
        chmodSync(dirname(templatesDir), 0o700);
        chmodSync(templatesDir, 0o700);
        const templateName = "argos-v2-smoke";
        const command = `"${process.execPath}" "${workerPath}"`;
        writeFileSync(
          join(templatesDir, `${templateName}.md`),
          [
            "---",
            `name: ${templateName}`,
            `description: "Argos v2 Phase 11 deterministic local fixture; no model or external agent"`,
            `command: ${command}`,
            "---",
            "",
          ].join("\n"),
          { mode: 0o600 },
        );

        const realProject = realpathSync(dirs.project);
        const policy = {
          version: 1,
          allowedProjectRoots: [realProject],
          roles: {
            worker: { executor: "hc", target: `hc/${templateName}` },
            planner: { executor: "hc", target: `hc/${templateName}` },
            reviewer: { executor: "hc", target: `hc/${templateName}` },
          },
          workers: { trust: "trusted", write: "read-only" },
          approvals: { mode: "voluntary" },
          limits: { ...V2_PROPOSED_LIMITS },
        };
        const policyPath = join(dirs.v2home, "policy.json");
        writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
        chmodSync(policyPath, 0o600);
        const workflowPath = join(realProject, "workflow.ts");
        writeFileSync(workflowPath, readFileSync(sourceFixture, "utf8"), { mode: 0o600 });
        const reviewSource = readFileSync(reviewFixture, "utf8");
        writeFileSync(join(realProject, "review.ts"), reviewSource, { mode: 0o600 });

        const started = runHc(hcBin, env, ["server", "start", "--json"]);
        expect(started.status, started.stderr).toBe(0);
        coreStarted = true;
        await waitFor(() => existsSync(expectedSocket), 10_000, "isolated hc socket");
        const socketStat = lstatSync(expectedSocket);
        expect(socketStat.isSocket()).toBe(true);
        const realSocket = realpathSync(expectedSocket);
        expect(realSocket.startsWith(`${root}${sep}`)).toBe(true);

        const client = createHcClient({ env, home: dirs.home });
        try {
          const hello = await client.hello();
          expect(hello.generation).toBe(1);
          expect(hello.version).toBe("0.1.23");
          const templates = await client.templatesList();
          expect(templates.map((template) => template.name)).toContain(templateName);
        } finally {
          await client.close();
        }

        const inputJson = JSON.stringify({ goal: "phase11" });
        const author = await runCli(
          env,
          [
            "run",
            "workflow.ts",
            "--input-json",
            inputJson,
            "--request-id",
            "hc-real-1",
            "--json",
          ],
          realProject,
        );
        expect(author.code, author.stderr).toBe(0);
        const admitted = JSON.parse(author.stdout) as { readonly runId: string; readonly status: string };
        expect(admitted.status).toBe("queued");
        expect(typeof admitted.runId).toBe("string");
        const runId = admitted.runId;

        const status0 = await runCli(env, ["daemon", "status", "--json"], realProject);
        expect(status0.code, status0.stderr).toBe(0);
        const owner0 = JSON.parse(status0.stdout) as { readonly running: boolean; readonly pid: number };
        expect(owner0.running).toBe(true);
        daemonPids.add(owner0.pid);

        const waited = await runCli(
          env,
          ["wait", runId, "--timeout", "2m", "--json"],
          realProject,
        );
        expect(waited.code, `wait stderr=${waited.stderr}`).toBe(0);
        const waitJson = JSON.parse(waited.stdout) as Record<string, unknown>;
        expect(waitJson).toMatchObject({
          runId,
          status: "completed",
          terminal: true,
          result: {
            first: { step: 1, ok: true },
            second: { step: 2, ok: true },
            goal: "phase11",
          },
        });

        const status1 = await runCli(env, ["status", runId, "--json"], realProject);
        expect(status1.code, status1.stderr).toBe(0);
        const statusJson = JSON.parse(status1.stdout) as {
          readonly run: {
            readonly operations: Array<Record<string, unknown>>;
            readonly attempts: Array<Record<string, unknown>>;
            readonly unresolvedWorkers: unknown[];
          };
        };
        expect(statusJson.run.operations.map((operation) => operation["status"])).toEqual([
          "settled",
          "settled",
        ]);
        expect(statusJson.run.operations.map((operation) => operation["target"])).toEqual([
          `hc/${templateName}`,
          `hc/${templateName}`,
        ]);
        expect(statusJson.run.attempts).toHaveLength(2);
        expect(statusJson.run.unresolvedWorkers).toEqual([]);
        expect(status1.stdout).not.toContain("Call one");
        expect(status1.stdout).not.toContain("Call two");

        const coreAfterFirst = createHcClient({ env, home: dirs.home });
        try {
          const serverStatus = await coreAfterFirst.serverStatus();
          expect(serverStatus.live).toBe(0);
          expect(serverStatus.finished).toBe(0);
        } finally {
          await coreAfterFirst.close();
        }

        // Kill the daemon (not the isolated hc core): a fresh client auto-starts a new owner,
        // resubmits the same request id idempotently, then completes a second real journey.
        process.kill(owner0.pid, "SIGKILL");
        await waitPidDead(owner0.pid);
        daemonPids.delete(owner0.pid);
        const duplicate = await runCli(
          env,
          [
            "run",
            "workflow.ts",
            "--input-json",
            inputJson,
            "--request-id",
            "hc-real-1",
            "--json",
          ],
          realProject,
        );
        expect(duplicate.code, duplicate.stderr).toBe(0);
        const duplicateJson = JSON.parse(duplicate.stdout) as { readonly runId: string };
        expect(duplicateJson.runId).toBe(runId);

        const author2 = await runCli(
          env,
          [
            "run",
            "workflow.ts",
            "--input-json",
            JSON.stringify({ goal: "phase11-second" }),
            "--request-id",
            "hc-real-2",
            "--json",
          ],
          realProject,
        );
        expect(author2.code, author2.stderr).toBe(0);
        const admitted2 = JSON.parse(author2.stdout) as { readonly runId: string; readonly status: string };
        expect(admitted2.status).toBe("queued");
        expect(admitted2.runId).not.toBe(runId);
        const status2 = await runCli(env, ["daemon", "status", "--json"], realProject);
        const owner2 = JSON.parse(status2.stdout) as { readonly pid: number };
        expect(owner2.pid).not.toBe(owner0.pid);
        daemonPids.add(owner2.pid);

        const waited2 = await runCli(
          env,
          ["wait", admitted2.runId, "--timeout", "2m", "--json"],
          realProject,
        );
        expect(waited2.code, waited2.stderr).toBe(0);
        const waitJson2 = JSON.parse(waited2.stdout) as Record<string, unknown>;
        expect(waitJson2).toMatchObject({
          runId: admitted2.runId,
          status: "completed",
          terminal: true,
          result: {
            first: { step: 1, ok: true },
            second: { step: 2, ok: true },
            goal: "phase11-second",
          },
        });
        const statusRun2 = await runCli(env, ["status", admitted2.runId, "--json"], realProject);
        const statusRun2Json = JSON.parse(statusRun2.stdout) as {
          readonly run: { readonly operations: Array<Record<string, unknown>> };
        };
        expect(statusRun2Json.run.operations.map((operation) => operation["status"])).toEqual([
          "settled",
          "settled",
        ]);

        // Phase 14 §2 journey through the same isolated real hc core and local fixture program
        // (no model): file validation, clear three-review pass, blocked accept with wait/watch,
        // stdin blocked reject, and an empty planner fan-out.
        const validated = await runCli(env, ["validate", "review.ts", "--json"], realProject);
        expect(validated.code, validated.stderr).toBe(0);
        expect((JSON.parse(validated.stdout) as Record<string, unknown>)["valid"]).toBe(true);

        const clearAuthor = await runCli(
          env,
          [
            "run",
            "review.ts",
            "--input-json",
            JSON.stringify({ goal: "Review the login flow" }),
            "--request-id",
            "hc-real-review-clear",
            "--json",
          ],
          realProject,
        );
        expect(clearAuthor.code, clearAuthor.stderr).toBe(0);
        const clearRun = JSON.parse(clearAuthor.stdout) as { readonly runId: string; readonly status: string };
        expect(clearRun.status).toBe("queued");
        const clearWait = await runCli(
          env,
          ["wait", clearRun.runId, "--until", "gate-or-terminal", "--timeout", "2m", "--json"],
          realProject,
        );
        expect(clearWait.code, clearWait.stderr).toBe(0);
        expect(JSON.parse(clearWait.stdout)).toMatchObject({
          runId: clearRun.runId,
          status: "completed",
          terminal: true,
          result: {
            result: "clear",
            reviews: [
              { blocked: false, summary: "login:ok" },
              { blocked: false, summary: "session:ok" },
            ],
          },
        });
        const clearWatch = await runCli(env, ["watch", clearRun.runId, "--jsonl"], realProject);
        expect(clearWatch.code, clearWatch.stderr).toBe(0);
        const clearWatchLines = clearWatch.stdout
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(clearWatchLines.some((line) => line["type"] === "event" && (line["event"] as Record<string, unknown>)["kind"] === "run_completed")).toBe(true);
        expect(clearWatchLines[clearWatchLines.length - 1]).toMatchObject({
          type: "watch_end",
          status: "completed",
          terminal: true,
        });
        expect(clearWatch.stdout).not.toContain("Review the login flow");
        expect(clearWatch.stdout).not.toContain("login:ok");

        const clearStatus = await runCli(env, ["status", clearRun.runId, "--json"], realProject);
        expect(clearStatus.code, clearStatus.stderr).toBe(0);
        const clearStatusJson = JSON.parse(clearStatus.stdout) as {
          readonly run: { readonly operations: Array<Record<string, unknown>>; readonly attempts: unknown[] };
        };
        expect(clearStatusJson.run.operations).toHaveLength(4);
        expect(clearStatusJson.run.attempts).toHaveLength(3);
        expect(clearStatus.stdout).not.toContain("Review the login flow");
        expect(clearStatus.stdout).not.toContain("login:ok");

        const acceptAuthor = await runCli(
          env,
          [
            "run",
            "review.ts",
            "--input-json",
            JSON.stringify({ goal: "Review the risks in login" }),
            "--request-id",
            "hc-real-review-accept",
            "--json",
          ],
          realProject,
        );
        expect(acceptAuthor.code, acceptAuthor.stderr).toBe(0);
        const acceptRun = JSON.parse(acceptAuthor.stdout) as { readonly runId: string };
        const acceptGateWait = await runCli(
          env,
          [
            "wait",
            acceptRun.runId,
            "--until",
            "gate-or-terminal",
            "--timeout",
            "2m",
            "--json",
          ],
          realProject,
        );
        expect(acceptGateWait.code, acceptGateWait.stderr).toBe(0);
        const acceptGateJson = JSON.parse(acceptGateWait.stdout) as {
          readonly status: string;
          readonly gates: Array<{ readonly gateId: string; readonly question: string; readonly status: string }>;
        };
        expect(acceptGateJson.status).toBe("waiting");
        expect(acceptGateJson.gates).toHaveLength(1);
        expect(acceptGateJson.gates[0]).toMatchObject({
          question: "Accept the reported risks?",
          status: "pending",
        });
        const acceptGateId = acceptGateJson.gates[0]?.gateId as string;
        const acceptStatus = await runCli(env, ["status", acceptRun.runId, "--json"], realProject);
        expect(acceptStatus.code, acceptStatus.stderr).toBe(0);
        const acceptStatusJson = JSON.parse(acceptStatus.stdout) as {
          readonly run: { readonly status: string; readonly gates: Array<Record<string, unknown>> };
        };
        expect(acceptStatusJson.run.status).toBe("waiting");
        expect(acceptStatusJson.run.gates[0]).toMatchObject({
          gateId: acceptGateId,
          status: "pending",
        });
        const acceptDecision = await runCli(
          env,
          ["decide", acceptRun.runId, acceptGateId, "accept", "--request-id", "hc-real-decide", "--json"],
          realProject,
        );
        expect(acceptDecision.code, acceptDecision.stderr).toBe(0);
        const acceptWatch = await runCli(
          env,
          ["watch", acceptRun.runId, "--jsonl"],
          realProject,
        );
        expect(acceptWatch.code, acceptWatch.stderr).toBe(0);
        expect(acceptWatch.stdout).toContain('"kind":"gate_decided"');
        expect(acceptWatch.stdout).toContain('"kind":"run_completed"');
        const acceptWait = await runCli(
          env,
          ["wait", acceptRun.runId, "--timeout", "2m", "--json"],
          realProject,
        );
        expect(acceptWait.code, acceptWait.stderr).toBe(0);
        expect(JSON.parse(acceptWait.stdout)).toMatchObject({
          runId: acceptRun.runId,
          status: "completed",
          terminal: true,
          result: {
            result: "accept",
            reviews: [
              { blocked: false, summary: "login:ok" },
              { blocked: true, summary: "billing:risk" },
            ],
          },
        });

        const rejectAuthor = await runCli(
          env,
          [
            "run",
            "-",
            "--input-json",
            JSON.stringify({ goal: "Review the risks in session" }),
            "--request-id",
            "hc-real-review-reject",
            "--json",
          ],
          realProject,
          150_000,
          reviewSource,
        );
        expect(rejectAuthor.code, rejectAuthor.stderr).toBe(0);
        const rejectRun = JSON.parse(rejectAuthor.stdout) as { readonly runId: string };
        const rejectGateWait = await runCli(
          env,
          [
            "wait",
            rejectRun.runId,
            "--until",
            "gate-or-terminal",
            "--timeout",
            "2m",
            "--json",
          ],
          realProject,
        );
        expect(rejectGateWait.code, rejectGateWait.stderr).toBe(0);
        const rejectGateJson = JSON.parse(rejectGateWait.stdout) as {
          readonly gates: Array<{ readonly gateId: string }>;
        };
        const rejectGateId = rejectGateJson.gates[0]?.gateId as string;
        const rejectDecision = await runCli(
          env,
          ["decide", rejectRun.runId, rejectGateId, "reject", "--request-id", "hc-real-reject-decide", "--json"],
          realProject,
        );
        expect(rejectDecision.code, rejectDecision.stderr).toBe(0);
        const rejectWait = await runCli(
          env,
          ["wait", rejectRun.runId, "--timeout", "2m", "--json"],
          realProject,
        );
        expect(rejectWait.code, rejectWait.stderr).toBe(0);
        expect(JSON.parse(rejectWait.stdout)).toMatchObject({
          runId: rejectRun.runId,
          status: "completed",
          terminal: true,
          result: {
            result: "reject",
            reviews: [
              { blocked: false, summary: "login:ok" },
              { blocked: true, summary: "billing:risk" },
            ],
          },
        });

        const zeroAuthor = await runCli(
          env,
          [
            "run",
            "review.ts",
            "--input-json",
            JSON.stringify({ goal: "Review zero areas" }),
            "--request-id",
            "hc-real-review-zero",
            "--json",
          ],
          realProject,
        );
        expect(zeroAuthor.code, zeroAuthor.stderr).toBe(0);
        const zeroRun = JSON.parse(zeroAuthor.stdout) as { readonly runId: string };
        const zeroWait = await runCli(
          env,
          ["wait", zeroRun.runId, "--timeout", "2m", "--json"],
          realProject,
        );
        expect(zeroWait.code, zeroWait.stderr).toBe(0);
        expect(JSON.parse(zeroWait.stdout)).toMatchObject({
          runId: zeroRun.runId,
          status: "completed",
          terminal: true,
          result: { result: "clear", reviews: [] },
        });
        const coreAfterReview = createHcClient({ env, home: dirs.home });
        try {
          const serverStatus = await coreAfterReview.serverStatus();
          expect(serverStatus.live).toBe(0);
          expect(serverStatus.finished).toBe(0);
        } finally {
          await coreAfterReview.close();
        }
      } finally {
        await stopDaemonIfRunning(env, dirs.project);
        if (coreStarted) {
          try {
            runHc(hcBin, env, ["server", "stop", "--json"]);
          } catch {
            // Best effort cleanup.
          }
          try {
            await waitFor(() => !existsSync(expectedSocket), 10_000, "isolated hc socket removal");
          } catch {
            // Fall through to owned-process cleanup below.
          }
        }
        for (const child of [...cliChildren]) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }
        cliChildren.clear();
        for (const pid of [...daemonPids]) {
          if (pidAlive(pid)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // Already gone.
            }
          }
        }
        daemonPids.clear();
        // Only kill processes that name this exact fresh temp root (never a host/default hc).
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const owned = psPidsContaining(root).filter((pid) => pidAlive(pid) && pid !== process.pid);
          if (owned.length === 0) break;
          for (const pid of owned) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // Already gone.
            }
          }
          await sleep(25);
        }
        rmSync(root, { recursive: true, force: true });
      }
    },
    240_000,
  );

describe("v2 Phase 7 W12 real hc writable workers on a shared checkout", () => {
  it(
    "runs a deterministic real hc writer once then a reader after verified cleanup in a disposable Git checkout while preserving originals",
    async () => {
      const hcBin = findHcBinary();
      const version = runHc(hcBin, { PATH: process.env["PATH"] ?? "/usr/bin:/bin" }, ["--version"]);
      expect(version.status).toBe(0);
      expect(version.stdout.trim()).toBe("hc 0.1.23");

      const root = realpathSync(mkdtempSync(join("/tmp", "argos-v2-hc-real-")));
      chmodSync(root, 0o700);
      const dirs = {
        home: join(root, "user-home"),
        v2home: join(root, "v2home"),
        project: join(root, "project"),
        config: join(root, "config"),
        state: join(root, "state"),
        run: join(root, "run"),
        data: join(root, "data"),
        cache: join(root, "cache"),
        tmp: join(root, "tmp"),
        worker: join(root, "worker"),
      };
      for (const dir of Object.values(dirs)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
      }
      const session = `argos-v2-w12-${randomBytes(4).toString("hex")}`;
      const env: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: dirs.home,
        LANG: "C",
        LC_ALL: "C",
        TZ: "UTC",
        TMPDIR: dirs.tmp,
        NODE_NO_WARNINGS: "1",
        HC_SESSION: session,
        XDG_CONFIG_HOME: dirs.config,
        XDG_STATE_HOME: dirs.state,
        XDG_RUNTIME_DIR: dirs.run,
        XDG_DATA_HOME: dirs.data,
        XDG_CACHE_HOME: dirs.cache,
        ARGOS_V2_HOME: dirs.v2home,
      };
      expect(env["HC_SOCKET"]).toBeUndefined();
      const endpoint = resolveHcSocket({ env, home: dirs.home });
      const expectedSocket = join(dirs.run, "herdr-core", `${session}.sock`);
      expect(endpoint.source).toBe("runtime_dir");
      expect(endpoint.socket).toBe(expectedSocket);
      expect(expectedSocket.startsWith(`${root}${sep}`)).toBe(true);
      expect(existsSync(expectedSocket)).toBe(false);

      let coreStarted = false;
      try {
        const workerPath = join(dirs.worker, "hc-worker.mjs");
        copyFileSync(workerFixture, workerPath);
        chmodSync(workerPath, 0o755);
        const templatesDir = join(dirs.config, "herdr-core", "templates");
        mkdirSync(templatesDir, { recursive: true, mode: 0o700 });
        chmodSync(dirname(templatesDir), 0o700);
        chmodSync(templatesDir, 0o700);
        const templateName = "argos-v2-w12";
        const command = `"${process.execPath}" "${workerPath}"`;
        writeFileSync(
          join(templatesDir, `${templateName}.md`),
          [
            "---",
            `name: ${templateName}`,
            `description: "Argos v2 Phase 7 W12 deterministic local fixture; no model or external agent"`,
            `command: ${command}`,
            "---",
            "",
          ].join("\n"),
          { mode: 0o600 },
        );

        const realProject = realpathSync(dirs.project);
        const originalText = "original line one\noriginal line two\n";
        const nestedText = "nested original\n";
        writeFileSync(join(realProject, "original.txt"), originalText, { mode: 0o600 });
        mkdirSync(join(realProject, "keep"), { recursive: true, mode: 0o700 });
        writeFileSync(join(realProject, "keep", "nested.txt"), nestedText, { mode: 0o600 });
        expect(runGit(["init", "-q", "."], realProject, dirs.home).status).toBe(0);
        expect(runGit(["config", "user.email", "w12@example.invalid"], realProject, dirs.home).status).toBe(0);
        expect(runGit(["config", "user.name", "Argos W12"], realProject, dirs.home).status).toBe(0);
        expect(runGit(["add", "original.txt", "keep/nested.txt"], realProject, dirs.home).status).toBe(0);
        expect(runGit(
          ["-c", "commit.gpgsign=false", "commit", "-qm", "W12 disposable baseline"],
          realProject,
          dirs.home,
        ).status).toBe(0);

        const writerSource = [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "export default workflow({",
          "  input: z.object({ prompt: z.string() }),",
          "  async run(ctx, { prompt }) {",
          "    const out = await ctx.agent({ role: 'writer', prompt, write: 'shared-checkout', output: z.object({ written: z.boolean() }) });",
          "    return { out };",
          "  },",
          "});",
          "",
        ].join("\n");
        const readerSource = [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "export default workflow({",
          "  input: z.object({ prompt: z.string() }),",
          "  async run(ctx, { prompt }) {",
          "    const out = await ctx.agent({ role: 'reader', prompt, write: 'read-only', output: z.object({ marker: z.string() }) });",
          "    return { out };",
          "  },",
          "});",
          "",
        ].join("\n");
        writeFileSync(join(realProject, "w12-writer.ts"), writerSource, { mode: 0o600 });
        writeFileSync(join(realProject, "w12-reader.ts"), readerSource, { mode: 0o600 });

        const policy = {
          version: 1,
          allowedProjectRoots: [realProject],
          roles: {
            writer: { executor: "hc", target: `hc/${templateName}` },
            reader: { executor: "hc", target: `hc/${templateName}` },
          },
          workers: { trust: "trusted", write: "shared-checkout" },
          approvals: { mode: "voluntary" },
          limits: { ...V2_PROPOSED_LIMITS },
        };
        const policyPath = join(dirs.v2home, "policy.json");
        writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
        chmodSync(policyPath, 0o600);

        const started = runHc(hcBin, env, ["server", "start", "--json"]);
        expect(started.status, started.stderr).toBe(0);
        coreStarted = true;
        await waitFor(() => existsSync(expectedSocket), 10_000, "isolated hc socket");
        const socketStat = lstatSync(expectedSocket);
        expect(socketStat.isSocket()).toBe(true);
        expect(realpathSync(expectedSocket).startsWith(`${root}${sep}`)).toBe(true);

        const writerRun = await runCli(
          env,
          [
            "run",
            "w12-writer.ts",
            "--input-json",
            JSON.stringify({ prompt: "W12-WRITER marker=w12-marker.txt ledger=w12-ledger.txt" }),
            "--request-id",
            "w12-writer-1",
            "--json",
          ],
          realProject,
        );
        expect(writerRun.code, writerRun.stderr).toBe(0);
        const writerAdmitted = JSON.parse(writerRun.stdout) as { readonly runId: string; readonly status: string };
        expect(writerAdmitted.status).toBe("queued");
        const ownerStatus = await runCli(env, ["daemon", "status", "--json"], realProject);
        expect(ownerStatus.code, ownerStatus.stderr).toBe(0);
        const ownerInfo = JSON.parse(ownerStatus.stdout) as { readonly pid: number };
        daemonPids.add(ownerInfo.pid);

        const writerWait = await runCli(
          env,
          ["wait", writerAdmitted.runId, "--timeout", "2m", "--json"],
          realProject,
        );
        expect(writerWait.code, writerWait.stderr).toBe(0);
        expect(JSON.parse(writerWait.stdout)).toMatchObject({
          runId: writerAdmitted.runId,
          status: "completed",
          terminal: true,
          result: { out: { written: true } },
        });

        let verifiedWriterStatus:
          | {
              readonly run: {
                readonly attempts: Array<Record<string, unknown>>;
                readonly checkout: { readonly requests: unknown[]; readonly enforcesReadOnly: boolean; readonly enforcesWorktreeIsolation: boolean };
                readonly unresolvedWorkers: unknown[];
              };
            }
          | undefined;
        await waitUntil(async () => {
          const status = await runCli(env, ["status", writerAdmitted.runId, "--json"], realProject);
          if (status.code !== 0) return false;
          const parsed = JSON.parse(status.stdout) as {
            readonly run: {
              readonly attempts: Array<Record<string, unknown>>;
              readonly checkout: { readonly requests: unknown[]; readonly enforcesReadOnly: boolean; readonly enforcesWorktreeIsolation: boolean };
              readonly unresolvedWorkers: unknown[];
            };
          };
          const attempt = parsed.run.attempts[0];
          if (
            attempt?.["workerWriteMode"] === "shared-checkout" &&
            attempt?.["cleanup"] === "done" &&
            attempt?.["stopVerified"] === true &&
            attempt?.["checkoutHeld"] === false &&
            parsed.run.checkout.requests.length === 0 &&
            parsed.run.unresolvedWorkers.length === 0
          ) {
            verifiedWriterStatus = parsed;
            return true;
          }
          return false;
        }, 30_000, "verified writer cleanup before reader");
        const writerStatus = verifiedWriterStatus as NonNullable<typeof verifiedWriterStatus>;
        expect(writerStatus.run.attempts).toHaveLength(1);
        expect(writerStatus.run.attempts[0]?.["generation"]).toBeGreaterThan(0);
        expect(writerStatus.run.checkout).toMatchObject({
          enforcesReadOnly: false,
          enforcesWorktreeIsolation: false,
          requests: [],
        });
        const writerStatusText = JSON.stringify(writerStatus);
        expect(writerStatusText).not.toContain("W12-WRITER");
        expect(writerStatusText).not.toContain("w12-marker");

        const coreAfterWriter = createHcClient({ env, home: dirs.home });
        try {
          const serverStatus = await coreAfterWriter.serverStatus();
          expect(serverStatus.live).toBe(0);
          expect(serverStatus.finished).toBe(0);
        } finally {
          await coreAfterWriter.close();
        }
        expect(readFileSync(join(realProject, "w12-ledger.txt"), "utf8")).toBe("writer-launch\n");
        expect(readFileSync(join(realProject, "w12-marker.txt"), "utf8")).toBe("written-once\n");

        const readerRun = await runCli(
          env,
          [
            "run",
            "w12-reader.ts",
            "--input-json",
            JSON.stringify({ prompt: "W12-READER marker=w12-marker.txt" }),
            "--request-id",
            "w12-reader-1",
            "--json",
          ],
          realProject,
        );
        expect(readerRun.code, readerRun.stderr).toBe(0);
        const readerAdmitted = JSON.parse(readerRun.stdout) as { readonly runId: string; readonly status: string };
        expect(readerAdmitted.status).toBe("queued");
        const readerWait = await runCli(
          env,
          ["wait", readerAdmitted.runId, "--timeout", "2m", "--json"],
          realProject,
        );
        expect(readerWait.code, readerWait.stderr).toBe(0);
        expect(JSON.parse(readerWait.stdout)).toMatchObject({
          runId: readerAdmitted.runId,
          status: "completed",
          terminal: true,
          result: { out: { marker: "written-once\n" } },
        });
        await waitUntil(async () => {
          const status = await runCli(env, ["status", readerAdmitted.runId, "--json"], realProject);
          if (status.code !== 0) return false;
          const parsed = JSON.parse(status.stdout) as {
            readonly run: { readonly attempts: Array<Record<string, unknown>> };
          };
          const attempt = parsed.run.attempts[0];
          return attempt?.["workerWriteMode"] === "read-only" && attempt?.["cleanup"] === "done" && attempt?.["stopVerified"] === true;
        }, 30_000, "reader verified cleanup");
        const coreAfterReader = createHcClient({ env, home: dirs.home });
        try {
          const serverStatus = await coreAfterReader.serverStatus();
          expect(serverStatus.live).toBe(0);
          expect(serverStatus.finished).toBe(0);
        } finally {
          await coreAfterReader.close();
        }

        expect(readFileSync(join(realProject, "original.txt"), "utf8")).toBe(originalText);
        expect(readFileSync(join(realProject, "keep", "nested.txt"), "utf8")).toBe(nestedText);
        expect(runGit(["diff", "--exit-code"], realProject, dirs.home)).toMatchObject({ status: 0, stdout: "" });
        expect(readFileSync(join(realProject, "w12-ledger.txt"), "utf8")).toBe("writer-launch\n");
        expect(readFileSync(join(realProject, "w12-marker.txt"), "utf8")).toBe("written-once\n");
      } finally {
        await stopDaemonIfRunning(env, dirs.project);
        if (coreStarted) {
          try {
            runHc(hcBin, env, ["server", "stop", "--json"]);
          } catch {
            // Best effort cleanup.
          }
          try {
            await waitFor(() => !existsSync(expectedSocket), 10_000, "isolated hc socket removal");
          } catch {
            // Fall through to owned-process cleanup below.
          }
        }
        for (const child of [...cliChildren]) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }
        cliChildren.clear();
        for (const pid of [...daemonPids]) {
          if (pidAlive(pid)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // Already gone.
            }
          }
        }
        daemonPids.clear();
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const owned = psPidsContaining(root).filter((pid) => pidAlive(pid) && pid !== process.pid);
          if (owned.length === 0) break;
          for (const pid of owned) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // Already gone.
            }
          }
          await sleep(25);
        }
        rmSync(root, { recursive: true, force: true });
      }
    },
    240_000,
  );
});
});
