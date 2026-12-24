/**
 * Phase 8 E2E verification: real detached auto-daemon processes over private Unix sockets.
 *
 * Runs only through the separate E2E project after a build:
 *   npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/daemon.test.ts
 *
 * Every home is a short temporary directory under /tmp; no v1 state, operator home, real credential
 * or existing service is opened or touched. All spawned children, detached owners and temporary
 * homes are cleaned up after each test.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  computeDaemonProof,
  createDaemonNonce,
  ensureDaemonToken,
  readDaemonToken,
  verifyDaemonProof,
} from "../../../src/v2/daemon/auth.js";
import { createHcWorkerAdapter } from "../../../src/v2/adapters/hc.js";
import { encodeFramedStructuredResult } from "../../../src/v2/adapters/result.js";
import { V2Host } from "../../../src/v2/durable/host.js";
import {
  startDaemonOwner,
  type DaemonClock,
  type DaemonLockResult,
  type V2DaemonHost,
  type V2DaemonOwner,
} from "../../../src/v2/daemon/owner.js";
import {
  V2_DAEMON_HANDSHAKE_TIMEOUT_MS,
  V2_DAEMON_MAX_CONNECTIONS,
  V2_DAEMON_MAX_PENDING_REQUESTS,
  V2_DAEMON_WRITE_TIMEOUT_MS,
} from "../../../src/v2/daemon/server.js";
import { openV2Home, type V2HomeIdentity } from "../../../src/v2/home.js";
import type { JsonValue } from "../../../src/v2/json.js";
import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";
import { tryAcquireDaemonLock } from "../../../src/v2/platform/lock.js";
import { daemonPaths, type DaemonPaths } from "../../../src/v2/platform/socket.js";
import { daemonCallOnce, daemonProbe } from "../../../src/v2/rpc/client.js";
import {
  RpcFrameDecoder,
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  encodeRpcWireFrame,
} from "../../../src/v2/rpc/protocol.js";
import { createFakeHcPort } from "../../v2/fakes/hc.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const cliEntry = join(repoRoot, "packages/cli/dist/index.js");
const coreDist = join(repoRoot, "packages/core/dist");
const lockModulePath = join(coreDist, "v2/platform/lock.js");
const clientModulePath = join(coreDist, "v2/rpc/client.js");
const SIMPLE_AGENT_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const first = await ctx.agent({ role: 'planner', prompt: `Call one for ${goal}`, output: z.object({ ok: z.boolean() }) });",
  "    return { first };",
  "  },",
  "});",
  "",
].join("\n");

const tempRoots: string[] = [];
const spawnedChildren = new Set<ChildProcess>();
const cleanupPids = new Set<number>();
const cleanupGroups = new Set<number>();

function makeTempRoot(): string {
  const root = realpathSync(mkdtempSync(join("/tmp", "argos-v2-e2e-d-")));
  chmodSync(root, 0o700);
  tempRoots.push(root);
  return root;
}

function makeHome(root: string, name = "home"): string {
  const home = join(root, name);
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  return realpathSync(home);
}

function minimalEnv(root: string, home?: string): NodeJS.ProcessEnv {
  return {
    HOME: root,
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    TMPDIR: "/tmp",
    NODE_NO_WARNINGS: "1",
    ...(home === undefined ? {} : { ARGOS_V2_HOME: home }),
    // Explicit private routing: automatic tests can only probe this absent private socket and
    // never an operator/default hc core through inherited HC_*/XDG_* or /run/user.
    HC_SOCKET: join(root, "private-hc", "absent.sock"),
    XDG_CONFIG_HOME: join(root, "private-hc", "config"),
    XDG_STATE_HOME: join(root, "private-hc", "state"),
    XDG_RUNTIME_DIR: join(root, "private-hc", "run"),
    XDG_DATA_HOME: join(root, "private-hc", "data"),
    XDG_CACHE_HOME: join(root, "private-hc", "cache"),
  };
}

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

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

async function waitPidDead(pid: number, timeoutMs = 5_000): Promise<void> {
  await waitFor(() => !pidAlive(pid), timeoutMs, `pid ${String(pid)} to exit`);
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

function psArgs(pid: number): string | undefined {
  const result = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  return result.status === 0 ? (result.stdout ?? "").trim() : undefined;
}

function psTty(pid: number): string {
  const result = spawnSync("ps", ["-o", "tty=", "-p", String(pid)], { encoding: "utf8" });
  return (result.stdout ?? "").trim();
}

function readLine(child: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolveLine, rejectLine) => {
    let buffer = "";
    let settled = false;
    const finish = (error: Error | null, line?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      if (error !== null) rejectLine(error);
      else resolveLine(line ?? "");
    };
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString("utf8");
      const index = buffer.indexOf("\n");
      if (index >= 0) finish(null, buffer.slice(0, index));
    };
    const timer = setTimeout(() => finish(new Error("child did not reach its barrier")), timeoutMs);
    child.stdout?.on("data", onData);
    child.once("error", (error) => finish(error));
    child.once("exit", (code, signal) => {
      const index = buffer.indexOf("\n");
      if (index >= 0) finish(null, buffer.slice(0, index));
      else finish(new Error(`child exited before barrier (${String(code)}/${String(signal)})`));
    });
  });
}

interface CliResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<CliResult> {
  if (!existsSync(cliEntry)) {
    return Promise.reject(new Error(`built v2 CLI entry is missing: ${cliEntry}`));
  }
  return new Promise<CliResult>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: { ...env },
      cwd: "/",
      stdio: ["ignore", "pipe", "pipe"],
    });
    spawnedChildren.add(child);
    if (typeof child.pid === "number") cleanupPids.add(child.pid);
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
      rejectRun(new Error(`CLI did not exit within ${String(timeoutMs)} ms: ${args.join(" ")}`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

function spawnTracked(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd = "/",
): ChildProcess {
  const child = spawn(command, [...args], {
    env: { ...env },
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  spawnedChildren.add(child);
  if (typeof child.pid === "number") cleanupPids.add(child.pid);
  child.stderr?.resume();
  return child;
}

function cleanupProcessTreeForRoot(root: string): void {
  for (const pid of cleanupPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const group of cleanupGroups) {
    try {
      process.kill(-group, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const child of spawnedChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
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
  for (const root of [...tempRoots]) {
    cleanupProcessTreeForRoot(root);
  }
  // Wait until no process still names a temp root, then remove all temp trees.
  const deadline = Date.now() + 5_000;
  for (;;) {
    const leftovers = tempRoots.flatMap((root) =>
      psPidsContaining(root).filter((pid) => pidAlive(pid)),
    );
    if (leftovers.length === 0) break;
    if (Date.now() > deadline) {
      throw new Error(`test processes still reference temp homes: ${leftovers.join(",")}`);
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
  spawnedChildren.clear();
  cleanupPids.clear();
  cleanupGroups.clear();
});

function parseJsonLine(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

function writePolicy(
  root: string,
  home: string,
  roles: Record<string, { readonly executor: string; readonly target: string }> = {
    planner: { executor: "hc", target: "hc/claude-opus-high" },
    reviewer: { executor: "hc", target: "hc/claude" },
  },
): { readonly project: string } {
  const project = join(root, "project");
  mkdirSync(project, { mode: 0o700 });
  chmodSync(project, 0o700);
  const realProject = realpathSync(project);
  const policy = {
    version: 1,
    allowedProjectRoots: [realProject],
    roles,
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  return { project: realProject };
}

async function rawSocketExchange(socketPath: string, request: unknown): Promise<unknown> {
  const socket = createConnection({ path: socketPath });
  try {
    await new Promise<void>((resolveConnect, rejectConnect) => {
      socket.once("connect", () => resolveConnect());
      socket.once("error", rejectConnect);
    });
    const decoder = new RpcFrameDecoder();
    const responsePromise = new Promise<unknown>((resolveFrame, rejectFrame) => {
      let settled = false;
      const finish = (error: Error | null, value?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error !== null) rejectFrame(error);
        else resolveFrame(value);
      };
      const timer = setTimeout(() => finish(new Error("raw socket response timed out")), 2_000);
      socket.on("data", (chunk: Buffer) => {
        try {
          const frames = decoder.push(chunk);
          if (frames.length > 0) finish(null, frames[0]);
        } catch (error) {
          finish(error instanceof Error ? error : new Error("frame decode failed"));
        }
      });
      socket.once("error", (error) => finish(error));
      socket.once("close", () => finish(new Error("socket closed before response")));
    });
    socket.write(Buffer.from(encodeRpcWireFrame(request)));
    return await responsePromise;
  } finally {
    socket.destroy();
  }
}

describe("Argos v2 E2E authenticated auto-daemon", () => {
  it(
    "races 20 cold CLI clients to one detached owner with no inherited terminal or token leak",
    async () => {
      const root = makeTempRoot();
      const home = join(root, "home");
      const env = minimalEnv(root, home);
      const clients = 20;
      const started = Date.now();
      const results = await Promise.all(
        Array.from({ length: clients }, () =>
          runCli(["daemon", "start", "--home", home, "--json"], env, 30_000),
        ),
      );
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(30_000);
      for (const result of results) {
        expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
        const parsed = parseJsonLine(result.stdout);
        expect(parsed["running"]).toBe(true);
        expect(parsed["ready"]).toBe(true);
        expect(parsed["protocol"]).toBe(V2_PROTOCOL_MAJOR);
        expect(parsed["version"]).toBe(V2_CONTRACT_VERSION);
      }
      const ownerPids = new Set(results.map((result) => parseJsonLine(result.stdout)["pid"]));
      expect(ownerPids.size).toBe(1);
      const ownerPid = [...ownerPids][0] as number;
      expect(typeof ownerPid).toBe("number");
      cleanupPids.add(ownerPid);
      const homeReal = realpathSync(home);

      const token = readFileSync(join(homeReal, "daemon.token"), "utf8").trim();
      expect(token).toMatch(/^[0-9a-f]{64}$/u);
      expect((statSync(homeReal).mode & 0o777).toString(8)).toBe("700");
      expect((statSync(join(homeReal, "daemon.token")).mode & 0o777).toString(8)).toBe("600");
      expect((statSync(join(homeReal, "daemon.json")).mode & 0o777).toString(8)).toBe("600");
      expect((lstatSync(join(homeReal, "daemon.sock")).mode & 0o777).toString(8)).toBe("600");
      expect(lstatSync(join(homeReal, "daemon.sock")).isSocket()).toBe(true);
      expect((statSync(join(homeReal, "argos.sqlite")).mode & 0o777).toString(8)).toBe("600");
      expect((statSync(join(homeReal, "argos-v2-identity.json")).mode & 0o777).toString(8)).toBe("600");
      const metadata = parseJsonLine(readFileSync(join(homeReal, "daemon.json"), "utf8"));
      expect(metadata["pid"]).toBe(ownerPid);
      expect(readFileSync(join(homeReal, "daemon.json"), "utf8")).not.toContain(token);
      for (const result of results) {
        expect(result.stdout).not.toContain(token);
        expect(result.stderr).not.toContain(token);
      }
      const ownerArgs = psArgs(ownerPid) ?? "";
      expect(ownerArgs).toContain("daemon __serve");
      expect(ownerArgs).toContain(`--home ${homeReal}`);
      expect(ownerArgs).not.toContain(token);
      // Detached with disconnected stdio: no controlling terminal attached to the owner.
      const tty = psTty(ownerPid);
      expect(tty).not.toMatch(/ttys|pts|\/dev\//u);
      // Only the winner owner remains; racing candidates exited without opening storage.
      await waitFor(
        () => psPidsContaining(homeReal).filter((pid) => pidAlive(pid)).length === 1,
        5_000,
        "racing candidates to exit",
      );
      expect(pidAlive(ownerPid)).toBe(true);

      // The author CLI exited; a fresh passive status joins the same living owner.
      const status = await runCli(["daemon", "status", "--home", home, "--json"], env);
      expect(status.code, status.stderr).toBe(0);
      const statusJson = parseJsonLine(status.stdout);
      expect(statusJson["running"]).toBe(true);
      expect(statusJson["pid"]).toBe(ownerPid);
      expect(status.stdout).not.toContain(token);

      const stop = await runCli(["daemon", "stop", "--home", home, "--json"], env);
      expect(stop.code, stop.stderr).toBe(0);
      const stopJson = parseJsonLine(stop.stdout);
      expect(stopJson["stopped"]).toBe(true);
      await waitPidDead(ownerPid);
      expect(existsSync(join(homeReal, "daemon.sock"))).toBe(false);
      expect(existsSync(join(homeReal, "daemon.json"))).toBe(false);
      expect(stop.stdout).not.toContain(token);
      expect(stop.stderr).not.toContain(token);
    },
    90_000,
  );

  it(
    "survives author exit after admission, intentional stop and SIGKILL without cancelling the run",
    async () => {
      const root = makeTempRoot();
      const home = makeHome(root);
      const env = minimalEnv(root, home);
      const { project } = writePolicy(root, home);
      const simpleSourcePath = join(root, "simple-agent.ts");
      writeFileSync(simpleSourcePath, SIMPLE_AGENT_SOURCE, { mode: 0o600 });

      const start1 = await runCli(["daemon", "start", "--home", home, "--json"], env, 40_000);
      expect(start1.code, start1.stderr).toBe(0);
      const started1 = parseJsonLine(start1.stdout);
      const pid1 = Number(started1["pid"]);
      cleanupPids.add(pid1);
      const metadata1 = parseJsonLine(readFileSync(join(home, "daemon.json"), "utf8"));
      expect(metadata1["pid"]).toBe(pid1);
      const token = readFileSync(join(home, "daemon.token"), "utf8").trim();

      // Author process submits one frozen run and exits immediately after admission.
      const authorScript = [
        "import { readFileSync } from 'node:fs';",
        "import { pathToFileURL } from 'node:url';",
        "const [clientPath, homePath, projectPath, sourcePath] = process.argv.slice(1);",
        "const client = await import(pathToFileURL(clientPath).href);",
        "const source = readFileSync(sourcePath, 'utf8');",
        "const env = { ...process.env, ARGOS_V2_HOME: homePath };",
        "const attempt = await client.daemonCallOnce({ home: homePath, env }, 'run.submit', {",
        "  requestId: 'author-1', source, cwd: projectPath, input: { goal: 'Review login flow' },",
        "}, { id: 'author-rpc-1' });",
        "process.stdout.write(JSON.stringify(attempt) + '\\n');",
        "process.exit(attempt.kind === 'ok' ? 0 : 1);",
      ].join("\n");
      const author = spawnTracked(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          authorScript,
          clientModulePath,
          home,
          project,
          simpleSourcePath,
        ],
        env,
      );
      let authorOut = "";
      author.stdout?.on("data", (chunk: Buffer) => {
        authorOut += chunk.toString("utf8");
      });
      const authorExit = await new Promise<number | null>((resolveExit) =>
        author.once("exit", (code) => resolveExit(code)),
      );
      expect(authorExit, authorOut).toBe(0);
      const submitted = JSON.parse(authorOut.trim()) as Record<string, unknown>;
      expect(submitted["kind"]).toBe("ok");
      const submittedResult = submitted["result"] as Record<string, unknown>;
      const runId = submittedResult["runId"];
      expect(typeof runId).toBe("string");
      expect(submittedResult["status"]).toBe("queued");
      expect(pidAlive(pid1)).toBe(true);

      // A fresh client retrieves the admitted run after the author is gone.
      const { daemonCallOnce } = (await import(
        pathToFileURL(clientModulePath).href
      )) as typeof import("../../../src/v2/rpc/client.js");
      let queriedStatus: string | undefined;
      let queriedReason: unknown;
      const suspendedDeadline = Date.now() + 15_000;
      for (;;) {
        const queried = await daemonCallOnce(
          { home, env, timeoutMs: 5_000 },
          "run.status",
          { runId },
        );
        expect(queried.kind).toBe("ok");
        if (queried.kind === "ok") {
          const result = queried.result as Record<string, unknown>;
          const run = result["run"] as Record<string, unknown>;
          expect(run["runId"]).toBe(runId);
          queriedStatus = String(run["status"]);
          queriedReason = run["suspensionReason"];
          if (queriedStatus === "suspended") break;
        }
        if (Date.now() > suspendedDeadline) break;
        await sleep(25);
      }
      expect(queriedStatus).toBe("suspended");
      expect(String(queriedReason)).toContain("adapter_missing");
      expect(String(queriedReason)).toContain("hc");

      // Intentional stop closes storage without cancelling; restart keeps the same run/receipt.
      const stop = await runCli(["daemon", "stop", "--home", home, "--json"], env);
      expect(stop.code, stop.stderr).toBe(0);
      await waitPidDead(pid1);
      expect(existsSync(join(home, "daemon.sock"))).toBe(false);

      const start2 = await runCli(["daemon", "start", "--home", home, "--json"], env, 40_000);
      expect(start2.code, start2.stderr).toBe(0);
      const pid2 = Number(parseJsonLine(start2.stdout)["pid"]);
      cleanupPids.add(pid2);
      expect(pid2).not.toBe(pid1);
      expect(readFileSync(join(home, "daemon.token"), "utf8").trim()).toBe(token);

      const afterRestart = await daemonCallOnce(
        { home, env, timeoutMs: 5_000 },
        "run.status",
        { runId },
      );
      expect(afterRestart.kind).toBe("ok");
      if (afterRestart.kind === "ok") {
        const run = (afterRestart.result as Record<string, unknown>)["run"] as Record<string, unknown>;
        expect(run["status"]).toBe("suspended");
        expect(String(run["suspensionReason"])).toContain("adapter_missing");
      }
      const duplicate = await daemonCallOnce(
        { home, env, timeoutMs: 30_000 },
        "run.submit",
        {
          requestId: "author-1",
          source: SIMPLE_AGENT_SOURCE,
          cwd: project,
          input: { goal: "Review login flow" },
        },
      );
      expect(duplicate.kind).toBe("ok");
      if (duplicate.kind === "ok") {
        expect((duplicate.result as Record<string, unknown>)["runId"]).toBe(runId);
      }
      const listed = await daemonCallOnce({ home, env, timeoutMs: 5_000 }, "run.list", {});
      expect(listed.kind).toBe("ok");
      if (listed.kind === "ok") {
        expect(((listed.result as Record<string, unknown>)["runs"] as unknown[]).length).toBe(1);
      }

      // Owner SIGKILL leaves stale metadata/socket; the OS releases the lock and a new owner recovers.
      process.kill(pid2, "SIGKILL");
      await waitPidDead(pid2);
      expect(lstatSync(join(home, "daemon.sock")).isSocket()).toBe(true);
      expect(parseJsonLine(readFileSync(join(home, "daemon.json"), "utf8"))["pid"]).toBe(pid2);
      const start3 = await runCli(["daemon", "start", "--home", home, "--json"], env, 40_000);
      expect(start3.code, start3.stderr).toBe(0);
      const pid3 = Number(parseJsonLine(start3.stdout)["pid"]);
      cleanupPids.add(pid3);
      expect(pid3).not.toBe(pid2);
      expect(parseJsonLine(readFileSync(join(home, "daemon.json"), "utf8"))["pid"]).toBe(pid3);
      expect(readFileSync(join(home, "daemon.token"), "utf8").trim()).toBe(token);
      const afterKill = await daemonCallOnce(
        { home, env, timeoutMs: 5_000 },
        "run.status",
        { runId },
      );
      expect(afterKill.kind).toBe("ok");
      if (afterKill.kind === "ok") {
        expect(((afterKill.result as Record<string, unknown>)["run"] as Record<string, unknown>)["runId"]).toBe(
          runId,
        );
      }
      const stop3 = await runCli(["daemon", "stop", "--home", home, "--json"], env);
      expect(stop3.code, stop3.stderr).toBe(0);
      await waitPidDead(pid3);
    },
    120_000,
  );

  it(
    "keeps a missing real hc deterministic (suspended adapter_missing, never admission-only) and recovers on explicit resume",
    async () => {
      const root = makeInProcessRoot();
      const home = makeHome(root);
      const env = inProcessEnv(root, home);
      const { project } = writePolicy(root, home, {
        planner: { executor: "hc", target: "hc/claude-opus-high" },
      });

      const start = await runCli(["daemon", "start", "--home", home, "--json"], env, 40_000);
      expect(start.code, start.stderr).toBe(0);
      const pid = Number(parseJsonLine(start.stdout)["pid"]);
      cleanupPids.add(pid);

      const submitted = await daemonCallOnce(
        { home, env, timeoutMs: 30_000 },
        "run.submit",
        {
          requestId: "missing-hc-1",
          source: SIMPLE_AGENT_SOURCE,
          cwd: project,
          input: { goal: "missing-hc" },
        },
      );
      expect(submitted.kind).toBe("ok");
      if (submitted.kind !== "ok") throw new Error("expected admitted run");
      const admitted = submitted.result as { readonly runId: string; readonly status: string };
      expect(admitted.status).toBe("queued");
      const runId = admitted.runId;

      const deadline = Date.now() + 15_000;
      let status = "queued";
      let suspensionReason: unknown;
      for (;;) {
        const queried = await daemonCallOnce(
          { home, env, timeoutMs: 5_000 },
          "run.status",
          { runId },
        );
        expect(queried.kind).toBe("ok");
        if (queried.kind === "ok") {
          const run = (queried.result as Record<string, unknown>)["run"] as Record<string, unknown>;
          status = String(run["status"]);
          suspensionReason = run["suspensionReason"];
          if (status === "suspended") break;
        }
        if (Date.now() > deadline) break;
        await sleep(25);
      }
      expect(status).toBe("suspended");
      expect(String(suspensionReason)).toContain("adapter_missing");
      expect(String(suspensionReason)).toContain("hc");

      const stop = await runCli(["daemon", "stop", "--home", home, "--json"], env);
      expect(stop.code, stop.stderr).toBe(0);
      await waitPidDead(pid);

      const fake = createFakeHcPort({
        templates: [{ name: "claude-opus-high", command: "claude-opus-high", error: null }],
        successText: encodeFramedStructuredResult(JSON.stringify({ ok: true })),
      });
      const template = {
        name: "claude-opus-high",
        description: "fixture",
        command: "claude-opus-high",
        error: null,
      };
      const started = await startDaemonOwner({
        home,
        env,
        openHost: async (options) =>
          V2Host.open({
            home: options.home,
            ...(options.env === undefined ? {} : { env: options.env }),
            clock: options.clock,
            authenticate: options.authenticate ?? (() => undefined),
            adapters: { hc: createHcWorkerAdapter({ port: fake, templates: [template] }) },
            workerPollMs: 10,
          }),
      });
      expect(started.kind).toBe("owner");
      if (started.kind !== "owner") throw new Error("expected recovery owner");
      inProcessOwners.add(started.owner);

      const resumed = await runCli(["resume", runId, "--home", home, "--json"], env);
      expect(resumed.code, resumed.stderr).toBe(0);
      const waited = await runCli(
        ["wait", runId, "--timeout", "30s", "--home", home, "--json"],
        env,
        45_000,
      );
      expect(waited.code, waited.stderr).toBe(0);
      expect(JSON.parse(waited.stdout)).toMatchObject({
        runId,
        status: "completed",
        terminal: true,
        result: { first: { ok: true } },
      });
    },
    120_000,
  );

  it(
    "bounds readiness at 10 s, refuses long socket paths, and keeps passive commands side-effect free",
    async () => {
      const root = makeTempRoot();
      const home = makeHome(root);
      const env = minimalEnv(root, home);
      const holderScriptPath = join(root, "holder.mjs");
      writeFileSync(
        holderScriptPath,
        [
          `const lock = await import(${JSON.stringify(pathToFileURL(lockModulePath).href)});`,
          "const result = await lock.tryAcquireDaemonLock(process.argv[2]);",
          "process.stdout.write(JSON.stringify({ kind: result.kind }) + '\\n');",
          "if (result.kind === 'acquired') setInterval(() => {}, 1000);",
          "else process.exit(2);",
        ].join("\n"),
        { mode: 0o600 },
      );
      const holder = spawnTracked(
        process.execPath,
        [holderScriptPath, join(home, "daemon.lock")],
        env,
      );
      const holderLine = await readLine(holder, 20_000);
      expect(JSON.parse(holderLine)).toEqual({ kind: "acquired" });
      const holderPid = Number(holder.pid);
      expect(pidAlive(holderPid)).toBe(true);

      const startedAt = Date.now();
      const blocked = await runCli(["daemon", "start", "--home", home, "--json"], env, 30_000);
      const elapsed = Date.now() - startedAt;
      expect(blocked.code).toBe(3);
      const blockedJson = parseJsonLine(blocked.stdout);
      expect(blockedJson["code"]).toBe("daemon_unavailable");
      expect(elapsed).toBeGreaterThanOrEqual(9_000);
      expect(elapsed).toBeLessThan(15_000);
      expect(existsSync(join(home, "argos.sqlite"))).toBe(false);
      expect(existsSync(join(home, "daemon.json"))).toBe(false);
      expect(existsSync(join(home, "daemon.sock"))).toBe(false);
      expect(existsSync(join(home, "daemon.token"))).toBe(false);
      expect(pidAlive(holderPid)).toBe(true);
      expect(psPidsContaining(home).filter((pid) => pidAlive(pid))).toContain(holderPid);

      holder.kill("SIGKILL");
      await waitPidDead(holderPid);
      const afterRelease = await runCli(["daemon", "start", "--home", home, "--json"], env);
      expect(afterRelease.code, afterRelease.stderr).toBe(0);
      const releasedPid = Number(parseJsonLine(afterRelease.stdout)["pid"]);
      cleanupPids.add(releasedPid);
      const stopReleased = await runCli(["daemon", "stop", "--home", home, "--json"], env);
      expect(stopReleased.code, stopReleased.stderr).toBe(0);
      await waitPidDead(releasedPid);

      // Passive status/stop on a missing home create nothing and start no daemon.
      const passiveRoot = makeTempRoot();
      const passiveHome = join(passiveRoot, "home");
      const passiveEnv = minimalEnv(passiveRoot, passiveHome);
      const passiveStatus = await runCli(
        ["daemon", "status", "--home", passiveHome, "--json"],
        passiveEnv,
        5_000,
      );
      expect(passiveStatus.code).toBe(0);
      expect(parseJsonLine(passiveStatus.stdout)["running"]).toBe(false);
      const passiveStop = await runCli(
        ["daemon", "stop", "--home", passiveHome, "--json"],
        passiveEnv,
        5_000,
      );
      expect(passiveStop.code).toBe(0);
      const passiveStopJson = parseJsonLine(passiveStop.stdout);
      expect(passiveStopJson["running"]).toBe(false);
      expect(passiveStopJson["stopped"]).toBe(false);
      expect(existsSync(passiveHome)).toBe(false);
      expect(readdirSync(passiveRoot)).toEqual([]);
      expect(psPidsContaining(passiveRoot).filter((pid) => pidAlive(pid))).toEqual([]);

      // Overlong socket path is refused before lock, token, database or metadata creation.
      const longRoot = makeTempRoot();
      let longHome = longRoot;
      let remaining = 110 - Buffer.byteLength(longRoot, "utf8");
      while (remaining > 0) {
        const segment = "p".repeat(Math.min(remaining > 1 ? remaining - 1 : remaining, 60));
        longHome = join(longHome, segment);
        remaining -= segment.length + 1;
      }
      mkdirSync(longHome, { recursive: true, mode: 0o700 });
      chmodSync(longHome, 0o700);
      const realLongHome = realpathSync(longHome);
      expect(Buffer.byteLength(join(realLongHome, "daemon.sock"), "utf8")).toBeGreaterThan(103);
      const longEnv = minimalEnv(longRoot, realLongHome);
      const longResult = await runCli(
        ["daemon", "start", "--home", realLongHome, "--json"],
        longEnv,
      );
      expect(longResult.code).toBe(2);
      expect(parseJsonLine(longResult.stdout)["code"]).toBe("invalid_request");
      expect(existsSync(join(realLongHome, "daemon.lock"))).toBe(false);
      expect(existsSync(join(realLongHome, "daemon.token"))).toBe(false);
      expect(existsSync(join(realLongHome, "argos.sqlite"))).toBe(false);
      expect(existsSync(join(realLongHome, "daemon.json"))).toBe(false);
      expect(existsSync(join(realLongHome, "daemon.sock"))).toBe(false);
      expect(psPidsContaining(longRoot).filter((pid) => pidAlive(pid))).toEqual([]);
    },
    60_000,
  );

  it(
    "refuses wrong token, home, protocol and invalid peers without spawning or replacing metadata",
    async () => {
      const root = makeTempRoot();
      const home = makeHome(root);
      const env = minimalEnv(root, home);
      const start = await runCli(["daemon", "start", "--home", home, "--json"], env);
      expect(start.code, start.stderr).toBe(0);
      const ownerPid = Number(parseJsonLine(start.stdout)["pid"]);
      cleanupPids.add(ownerPid);
      const token = readFileSync(join(home, "daemon.token"), "utf8").trim();
      const metadataBefore = readFileSync(join(home, "daemon.json"), "utf8");
      expect(metadataBefore).not.toContain(token);
      const ownerArgs = psArgs(ownerPid) ?? "";
      expect(ownerArgs).not.toContain(token);

      // A tampered token refuses CLI status/start without spawning a competitor or replacing metadata.
      writeFileSync(join(home, "daemon.token"), `${"0".repeat(64)}\n`, { mode: 0o600 });
      chmodSync(join(home, "daemon.token"), 0o600);
      const wrongTokenStatus = await runCli(["daemon", "status", "--home", home, "--json"], env);
      expect(wrongTokenStatus.code).toBe(3);
      expect(parseJsonLine(wrongTokenStatus.stdout)["code"]).toBe("unauthorized");
      expect(wrongTokenStatus.stdout).not.toContain(token);
      const wrongTokenStart = await runCli(["daemon", "start", "--home", home, "--json"], env);
      expect(wrongTokenStart.code).toBe(3);
      expect(parseJsonLine(wrongTokenStart.stdout)["code"]).toBe("unauthorized");
      expect(wrongTokenStart.stdout).not.toContain(token);
      expect(wrongTokenStart.stderr).not.toContain(token);
      expect(readFileSync(join(home, "daemon.json"), "utf8")).toBe(metadataBefore);
      expect(psPidsContaining(home).filter((pid) => pidAlive(pid)).length).toBe(1);
      writeFileSync(join(home, "daemon.token"), `${token}\n`, { mode: 0o600 });
      chmodSync(join(home, "daemon.token"), 0o600);

      // Raw wrong protocol/home handshakes against the running daemon are refused without metadata changes.
      const wrongProtocol = (await rawSocketExchange(join(home, "daemon.sock"), {
        protocol: V2_PROTOCOL_MAJOR + 1,
        version: V2_CONTRACT_VERSION,
        type: "request",
        id: "raw-proto",
        method: "daemon.hello",
        params: { home, homeIdentity: "", token },
      })) as Record<string, unknown>;
      expect(wrongProtocol["ok"]).toBe(false);
      expect((wrongProtocol["error"] as Record<string, unknown>)["code"]).toBe("protocol_incompatible");
      const wrongHome = (await rawSocketExchange(join(home, "daemon.sock"), {
        protocol: V2_PROTOCOL_MAJOR,
        version: V2_CONTRACT_VERSION,
        type: "request",
        id: "raw-home",
        method: "daemon.hello",
        params: {
          home: "/tmp/argos-v2-other-home",
          homeIdentity: "f".repeat(64),
          clientNonce: createDaemonNonce(),
        },
      })) as Record<string, unknown>;
      expect(wrongHome["ok"]).toBe(false);
      expect((wrongHome["error"] as Record<string, unknown>)["code"]).toBe("home_mismatch");
      expect(readFileSync(join(home, "daemon.json"), "utf8")).toBe(metadataBefore);
      expect(psPidsContaining(home).filter((pid) => pidAlive(pid)).length).toBe(1);

      // Foreign incompatible responders on otherwise absent homes: CLI start refuses without
      // spawning an owner or creating storage/metadata/lock.
      const fakeScriptPath = join(root, "fake-peer.mjs");
      writeFileSync(
        fakeScriptPath,
        [
          "import net from 'node:net';",
          "import fs from 'node:fs';",
          "const [socketPath, mode] = process.argv.slice(2);",
          "const server = net.createServer((socket) => {",
          "  socket.on('error', () => {});",
          "  let buffer = Buffer.alloc(0);",
          "  socket.on('data', (chunk) => {",
          "    buffer = Buffer.concat([buffer, chunk]);",
          "    if (buffer.length < 4) return;",
          "    const len = buffer.readUInt32BE(0);",
          "    if (buffer.length < 4 + len) return;",
          "    const request = JSON.parse(buffer.subarray(4, 4 + len).toString('utf8'));",
          "    const response = mode === 'protocol'",
          "      ? { protocol: 2, version: 1, type: 'response', id: request.id, ok: true, result: {} }",
          "      : { protocol: 1, version: 1, type: 'response', id: request.id, ok: true, result: { home: '/tmp/wrong-home', homeIdentity: '0'.repeat(64), serverNonce: '0'.repeat(32), serverProof: '0'.repeat(64) } };",
          "    const payload = Buffer.from(JSON.stringify(response), 'utf8');",
          "    const header = Buffer.allocUnsafe(4);",
          "    header.writeUInt32BE(payload.length, 0);",
          "    socket.write(Buffer.concat([header, payload]));",
          "    buffer = Buffer.alloc(0);",
          "  });",
          "});",
          "server.listen(socketPath, () => {",
          "  fs.chmodSync(socketPath, 0o600);",
          "  process.stdout.write(JSON.stringify({ listening: true }) + '\\n');",
          "});",
          "setInterval(() => {}, 1000);",
        ].join("\n"),
        { mode: 0o600 },
      );

      for (const [mode, expectedCode] of [
        ["protocol", "protocol_incompatible"],
        ["home", "home_mismatch"],
      ] as const) {
        const fakeRoot = makeTempRoot();
        const fakeHome = makeHome(fakeRoot);
        writeFileSync(join(fakeHome, "daemon.token"), `${"a".repeat(64)}\n`, { mode: 0o600 });
        chmodSync(join(fakeHome, "daemon.token"), 0o600);
        const fakeServer = spawnTracked(
          process.execPath,
          [fakeScriptPath, join(fakeHome, "daemon.sock"), mode],
          minimalEnv(fakeRoot, fakeHome),
        );
        const line = await readLine(fakeServer, 10_000);
        expect(JSON.parse(line)).toEqual({ listening: true });
        const fakeResult = await runCli(
          ["daemon", "start", "--home", fakeHome, "--json"],
          minimalEnv(fakeRoot, fakeHome),
          15_000,
        );
        expect(fakeResult.code).toBe(3);
        expect(parseJsonLine(fakeResult.stdout)["code"]).toBe(expectedCode);
        expect(existsSync(join(fakeHome, "daemon.lock"))).toBe(false);
        expect(existsSync(join(fakeHome, "argos.sqlite"))).toBe(false);
        expect(existsSync(join(fakeHome, "daemon.json"))).toBe(false);
        expect(psPidsContaining(fakeRoot).filter((pid) => pidAlive(pid))).toEqual([Number(fakeServer.pid)]);
        fakeServer.kill("SIGKILL");
        await waitPidDead(Number(fakeServer.pid));
      }

      const stop = await runCli(["daemon", "stop", "--home", home, "--json"], env);
      expect(stop.code, stop.stderr).toBe(0);
      await waitPidDead(ownerPid);
    },
    90_000,
  );
});

// ---------------------------------------------------------------------------------------------
// In-process owner/socket fixtures moved from the CLI unit suite plus defensive hardening tests.
// ---------------------------------------------------------------------------------------------

const inProcessTempRoots: string[] = [];
const inProcessOwners = new Set<V2DaemonOwner>();
const rawClients = new Set<RawClient>();
const extraServers = new Set<Server>();

function makeInProcessRoot(): string {
  const root = realpathSync(mkdtempSync(join("/tmp", "argos-v2-e2e-u-")));
  chmodSync(root, 0o700);
  inProcessTempRoots.push(root);
  return root;
}

function inProcessEnv(base: string, home: string): NodeJS.ProcessEnv {
  return {
    HOME: base,
    ARGOS_V2_HOME: home,
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    HC_SOCKET: join(base, "private-hc", "absent.sock"),
    XDG_CONFIG_HOME: join(base, "private-hc", "config"),
    XDG_STATE_HOME: join(base, "private-hc", "state"),
    XDG_RUNTIME_DIR: join(base, "private-hc", "run"),
    XDG_DATA_HOME: join(base, "private-hc", "data"),
    XDG_CACHE_HOME: join(base, "private-hc", "cache"),
  };
}

class ControlledClock implements DaemonClock {
  #now = 1_700_000_000_000;
  #sequence = 0;
  #timers: Array<{
    readonly due: number;
    readonly order: number;
    readonly callback: () => void;
    cancelled: boolean;
  }> = [];

  now(): number {
    return this.#now;
  }

  setTimer(
    callback: () => void,
    delayMs: number,
    _options: { readonly background: boolean },
  ): () => void {
    this.#sequence += 1;
    const timer = {
      due: this.#now + delayMs,
      order: this.#sequence,
      callback,
      cancelled: false,
    };
    this.#timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }

  advance(ms: number): void {
    this.#now += ms;
    for (;;) {
      const due = this.#timers
        .filter((timer) => !timer.cancelled && timer.due <= this.#now)
        .sort((left, right) => left.due - right.due || left.order - right.order)[0];
      if (due === undefined) return;
      this.#timers = this.#timers.filter((timer) => timer !== due);
      if (!due.cancelled) due.callback();
    }
  }
}

async function flushAsync(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface FakeHost extends V2DaemonHost {
  readonly runs: Map<string, { runId: string; status: string; createdAt: number; updatedAt: number }>;
  readonly admitCalls: Array<{ requestId: string; source: string; cwd: string }>;
  closed: boolean;
}

function makeFakeHost(options: {
  readonly admit?: (
    request: { requestId: string; source: string; cwd: string },
    host: FakeHost,
  ) => Promise<{ runId: string; status: string }>;
} = {}): FakeHost {
  const runs = new Map<string, { runId: string; status: string; createdAt: number; updatedAt: number }>();
  const admitCalls: Array<{ requestId: string; source: string; cwd: string }> = [];
  const host: FakeHost = {
    runs,
    admitCalls,
    closed: false,
    async admit(request) {
      admitCalls.push({ requestId: request.requestId, source: request.source, cwd: request.cwd });
      if (options.admit !== undefined) return await options.admit(request, host);
      const runId = `run-${String(runs.size + 1)}`;
      const now = 1_700_000_000_000;
      runs.set(runId, { runId, status: "queued", createdAt: now, updatedAt: now });
      return { runId, status: "queued" };
    },
    async getRun(runId) {
      return runs.get(runId);
    },
    async listRunIds() {
      return [...runs.keys()];
    },
    async close() {
      host.closed = true;
    },
  };
  return host;
}

interface FakeLockState {
  released: boolean;
  hostClosedWhenReleased: boolean;
}

function fakeLockProvider(host: FakeHost): { readonly state: FakeLockState; readonly acquire: () => Promise<DaemonLockResult> } {
  const state: FakeLockState = { released: false, hostClosedWhenReleased: false };
  const acquire = async (): Promise<DaemonLockResult> => {
    state.released = false;
    state.hostClosedWhenReleased = false;
    return {
      kind: "acquired",
      lock: {
        path: "fake.lock",
        pid: process.pid,
        mechanism: "fcntl",
        release: async () => {
          state.hostClosedWhenReleased = host.closed;
          state.released = true;
        },
      },
    };
  };
  return { state, acquire };
}

async function startFixtureOwner(
  options: {
    readonly host?: FakeHost;
    readonly clock?: DaemonClock;
    readonly idleExitMs?: number;
    readonly hasActiveWork?: () => boolean | Promise<boolean>;
    readonly recover?: (context: { readonly home: V2DaemonOwner["home"] }) => void;
  } = {},
): Promise<{
  readonly base: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly owner: V2DaemonOwner;
  readonly host: FakeHost;
  readonly lock: FakeLockState;
  readonly clock: ControlledClock;
}> {
  const base = makeInProcessRoot();
  const home = join(base, "home");
  const env = inProcessEnv(base, home);
  const host = options.host ?? makeFakeHost();
  const lock = fakeLockProvider(host);
  const clock = new ControlledClock();
  const result = await startDaemonOwner({
    home,
    env,
    clock: options.clock ?? clock,
    ...(options.idleExitMs === undefined ? {} : { idleExitMs: options.idleExitMs }),
    openHost: async () => host,
    acquireLock: lock.acquire,
    ...(options.hasActiveWork === undefined ? {} : { hasActiveWork: options.hasActiveWork }),
    ...(options.recover === undefined ? {} : { recover: (context) => options.recover?.(context) }),
  });
  if (result.kind !== "owner") {
    throw new Error(`fixture owner start failed: ${result.kind === "refused" ? result.error.code : result.kind}`);
  }
  inProcessOwners.add(result.owner);
  return { base, home, env, owner: result.owner, host, lock: lock.state, clock };
}

class RawClient {
  readonly #socket: Socket;
  readonly #decoder = new RpcFrameDecoder();
  readonly #frames: JsonValue[] = [];
  #waiter:
    | { readonly resolve: (value: JsonValue) => void; readonly reject: (error: Error) => void }
    | undefined;
  #closed = false;
  readonly closedPromise: Promise<void>;

  private constructor(socket: Socket) {
    this.#socket = socket;
    let resolveClosed: (() => void) | undefined;
    this.closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    socket.on("data", (chunk: Buffer) => {
      let frames: JsonValue[];
      try {
        frames = this.#decoder.push(chunk);
      } catch (error) {
        this.#fail(error instanceof Error ? error : new Error("decode failed"));
        return;
      }
      for (const frame of frames) {
        if (this.#waiter !== undefined) {
          const waiter = this.#waiter;
          this.#waiter = undefined;
          waiter.resolve(frame);
        } else {
          this.#frames.push(frame);
        }
      }
    });
    socket.on("error", (error) => this.#fail(error));
    socket.on("close", () => {
      this.#closed = true;
      resolveClosed?.();
      this.#fail(new Error("raw client socket closed"));
    });
  }

  static async connect(socketPath: string): Promise<RawClient> {
    const socket = createConnection({ path: socketPath });
    await new Promise<void>((resolveConnect, rejectConnect) => {
      socket.once("connect", () => resolveConnect());
      socket.once("error", rejectConnect);
    });
    const client = new RawClient(socket);
    rawClients.add(client);
    return client;
  }

  get socket(): Socket {
    return this.#socket;
  }

  #fail(error: Error): void {
    if (this.#waiter !== undefined) {
      const waiter = this.#waiter;
      this.#waiter = undefined;
      waiter.reject(error);
    }
  }

  async send(value: unknown): Promise<void> {
    this.#socket.write(Buffer.from(encodeRpcWireFrame(value)));
  }

  async sendRawBytes(bytes: Buffer): Promise<void> {
    this.#socket.write(bytes);
  }

  async read(timeoutMs = 2_000): Promise<JsonValue> {
    const existing = this.#frames.shift();
    if (existing !== undefined) return existing;
    if (this.#closed) throw new Error("raw client socket closed");
    return await new Promise<JsonValue>((resolveFrame, rejectFrame) => {
      const timer = setTimeout(() => {
        if (this.#waiter !== undefined) this.#waiter = undefined;
        rejectFrame(new Error("timed out reading a raw frame"));
      }, timeoutMs);
      this.#waiter = {
        resolve: (value) => {
          clearTimeout(timer);
          resolveFrame(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectFrame(error);
        },
      };
    });
  }

  destroy(): void {
    rawClients.delete(this);
    this.#socket.destroy();
  }

  close(): void {
    rawClients.delete(this);
    this.#socket.destroy();
  }
}

async function rawAuthenticate(
  client: RawClient,
  home: V2HomeIdentity,
  token: string,
  overrides: {
    readonly home?: string;
    readonly homeIdentity?: string;
    readonly token?: string;
    readonly clientNonce?: string;
  } = {},
): Promise<{ readonly challenge: Record<string, unknown>; readonly final?: Record<string, unknown> }> {
  const clientNonce = overrides.clientNonce ?? createDaemonNonce();
  await client.send({
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "request",
    id: "hello-challenge",
    method: "daemon.hello",
    params: {
      home: overrides.home ?? home.realPath,
      homeIdentity: overrides.homeIdentity ?? home.identity,
      clientNonce,
    },
  });
  const challenge = (await client.read()) as Record<string, unknown>;
  if (challenge["ok"] !== true) return { challenge };
  const challengeResult = challenge["result"] as Record<string, unknown>;
  const serverNonce = String(challengeResult["serverNonce"]);
  const context = {
    home: home.realPath,
    homeIdentity: home.identity,
    clientNonce,
    serverNonce,
  };
  const expectedServerProof = computeDaemonProof("server", token, context);
  expect(verifyDaemonProof(String(challengeResult["serverProof"]), expectedServerProof)).toBe(true);
  await client.send({
    protocol: V2_PROTOCOL_MAJOR,
    version: V2_CONTRACT_VERSION,
    type: "request",
    id: "hello-proof",
    method: "daemon.hello",
    params: {
      home: overrides.home ?? home.realPath,
      homeIdentity: overrides.homeIdentity ?? home.identity,
      clientNonce,
      serverNonce,
      clientProof: computeDaemonProof("client", overrides.token ?? token, context),
    },
  });
  const final = (await client.read()) as Record<string, unknown>;
  return { challenge, final };
}

function captureCliIo(): { readonly io: { stdout(text: string): void; stderr(text: string): void }; readonly stdout: string; readonly stderr: string } {
  const state = { stdout: "", stderr: "" };
  return {
    io: {
      stdout: (text) => {
        state.stdout += text;
      },
      stderr: (text) => {
        state.stderr += text;
      },
    },
    get stdout() {
      return state.stdout;
    },
    get stderr() {
      return state.stderr;
    },
  };
}

interface CliIoShape {
  stdout(text: string): void;
  stderr(text: string): void;
}

interface CliIndexModule {
  runV2Cli(
    argv: readonly string[],
    io: CliIoShape,
    runtime?: { readonly env?: NodeJS.ProcessEnv },
  ): Promise<number>;
}

interface CliDaemonModule {
  runDaemonCommand(
    argv: readonly string[],
    io: CliIoShape,
    options?: {
      readonly env?: NodeJS.ProcessEnv;
      readonly passiveTimeoutMs?: number;
      readonly stopTimeoutMs?: number;
    },
  ): Promise<number>;
}

interface CliConnectModule {
  ensureV2Daemon(options: {
    readonly home?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly expectedUid?: number;
    readonly readinessTimeoutMs?: number;
    readonly onCandidateSpawned?: (pid: number | undefined) => void;
  }): Promise<{
    readonly hello: { readonly home: string; readonly pid: number; readonly instanceId: string; readonly ready: boolean; readonly draining: boolean };
    readonly startedCandidate: boolean;
    readonly waitedMs: number;
  }>;
  callV2Daemon(
    method: string,
    params: unknown,
    options?: {
      readonly home?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly expectedUid?: number;
      readonly readinessTimeoutMs?: number;
      readonly timeoutMs?: number;
      readonly rpcRequestId?: string;
    },
  ): Promise<unknown>;
}

let cachedCliModules:
  | {
      readonly index: CliIndexModule;
      readonly daemon: CliDaemonModule;
      readonly connect: CliConnectModule;
    }
  | undefined;

async function loadCliModules(): Promise<{
  readonly index: CliIndexModule;
  readonly daemon: CliDaemonModule;
  readonly connect: CliConnectModule;
}> {
  if (cachedCliModules !== undefined) return cachedCliModules;
  const cliDist = join(repoRoot, "packages/cli/dist");
  const v2Dist = join(cliDist, "v2");
  const index = (await import(pathToFileURL(join(cliDist, "index.js")).href)) as CliIndexModule;
  const daemon = (await import(pathToFileURL(join(v2Dist, "daemon.js")).href)) as CliDaemonModule;
  const connect = (await import(pathToFileURL(join(v2Dist, "connect.js")).href)) as CliConnectModule;
  cachedCliModules = { index, daemon, connect };
  return cachedCliModules;
}

afterEach(async () => {
  for (const client of [...rawClients]) client.close();
  rawClients.clear();
  for (const server of [...extraServers]) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  extraServers.clear();
  for (const owner of [...inProcessOwners]) {
    try {
      await withTimeout(owner.stop(), 3_000, "owner stop");
    } catch {
      // Best effort cleanup.
    }
  }
  inProcessOwners.clear();
  for (const root of inProcessTempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function mkdirPrivate(path: string): void {
  mkdirSync(path, { mode: 0o700 });
  chmodSync(path, 0o700);
}

type FakeReply =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
  | "drop"
  | "close";

interface FakeRequestRecord {
  readonly connection: number;
  readonly id: string;
  readonly method: string;
  readonly params: unknown;
}

interface FakeFrameRecord {
  readonly connection: number;
  readonly text: string;
}

interface FakeDaemonServerOptions {
  readonly socketPath: string;
  readonly home: V2HomeIdentity;
  readonly token: string;
  readonly pid?: number;
  readonly instanceId?: string;
  readonly getHelloState?: (connection: number) => { readonly ready: boolean; readonly draining: boolean };
  readonly challengeResult?: (base: {
    readonly home: string;
    readonly homeIdentity: string;
    readonly serverNonce: string;
    readonly serverProof: string;
  }) => unknown;
  readonly challengeError?: { readonly code: string; readonly message: string };
  readonly handler?: (context: {
    readonly connection: number;
    readonly request: FakeRequestRecord;
    readonly server: FakeDaemonServer;
  }) => FakeReply;
}

class FakeDaemonServer {
  readonly #options: FakeDaemonServerOptions;
  readonly #server: Server;
  readonly sockets = new Set<Socket>();
  readonly requests: FakeRequestRecord[] = [];
  readonly frames: FakeFrameRecord[] = [];
  connections = 0;
  pid: number;
  instanceId: string;
  ready: boolean;
  draining: boolean;
  #closed = false;
  #listenPromise: Promise<void> | undefined;

  constructor(options: FakeDaemonServerOptions) {
    this.#options = options;
    this.pid = options.pid ?? process.pid;
    this.instanceId = options.instanceId ?? "a".repeat(16);
    this.ready = true;
    this.draining = false;
    this.#server = createServer((socket) => this.#accept(socket));
    this.#server.on("error", () => undefined);
  }

  listen(): Promise<void> {
    if (this.#listenPromise !== undefined) return this.#listenPromise;
    this.#listenPromise = new Promise<void>((resolveListen, rejectListen) => {
      this.#server.once("error", rejectListen);
      this.#server.listen(this.#options.socketPath, () => {
        this.#server.off("error", rejectListen);
        chmodSync(this.#options.socketPath, 0o600);
        resolveListen();
      });
    });
    extraServers.add(this.#server);
    return this.#listenPromise;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    extraServers.delete(this.#server);
    for (const socket of [...this.sockets]) {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    }
    this.sockets.clear();
    await new Promise<void>((resolveClose) => {
      this.#server.close(() => resolveClose());
    });
  }

  #write(socket: Socket, id: string, response: FakeReply): void {
    if (socket.destroyed || response === "drop" || response === "close") {
      if (response === "drop" || response === "close") socket.destroy();
      return;
    }
    const envelope = response.ok
      ? {
          protocol: V2_PROTOCOL_MAJOR,
          version: V2_CONTRACT_VERSION,
          type: "response",
          id,
          ok: true,
          result: response.result,
        }
      : {
          protocol: V2_PROTOCOL_MAJOR,
          version: V2_CONTRACT_VERSION,
          type: "response",
          id,
          ok: false,
          error: response.error,
        };
    try {
      socket.write(Buffer.from(encodeRpcWireFrame(envelope)));
    } catch {
      socket.destroy();
    }
  }

  #accept(socket: Socket): void {
    this.connections += 1;
    const connection = this.connections;
    this.sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => {
      this.sockets.delete(socket);
    });
    const decoder = new RpcFrameDecoder();
    let authenticated = false;
    let pending: { readonly clientNonce: string; readonly serverNonce: string } | undefined;
    socket.on("data", (chunk: Buffer) => {
      let frames: JsonValue[];
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        this.frames.push({ connection, text: JSON.stringify(frame) });
        if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
          socket.destroy();
          return;
        }
        const record = frame as Record<string, unknown>;
        const id = typeof record["id"] === "string" ? record["id"] : "invalid";
        const method = typeof record["method"] === "string" ? record["method"] : "";
        const params = (record["params"] ?? {}) as Record<string, unknown>;
        this.requests.push({ connection, id, method, params });
        if (method === "daemon.hello") {
          if (pending === undefined) {
            if (this.#options.challengeError !== undefined) {
              this.#write(socket, id, {
                ok: false,
                error: this.#options.challengeError,
              });
              return;
            }
            if (
              params["home"] !== this.#options.home.realPath ||
              params["homeIdentity"] !== this.#options.home.identity
            ) {
              this.#write(socket, id, {
                ok: false,
                error: { code: "home_mismatch", message: "fake home mismatch" },
              });
              return;
            }
            const clientNonce = String(params["clientNonce"]);
            const serverNonce = createDaemonNonce();
            const context = {
              home: this.#options.home.realPath,
              homeIdentity: this.#options.home.identity,
              clientNonce,
              serverNonce,
            };
            const base = {
              ...context,
              serverProof: computeDaemonProof("server", this.#options.token, context),
            };
            const result = this.#options.challengeResult?.(base) ?? {
              home: base.home,
              homeIdentity: base.homeIdentity,
              serverNonce: base.serverNonce,
              serverProof: base.serverProof,
            };
            pending = { clientNonce, serverNonce };
            this.#write(socket, id, { ok: true, result });
            continue;
          }
          const clientNonce = String(params["clientNonce"]);
          const serverNonce = String(params["serverNonce"]);
          if (clientNonce !== pending.clientNonce || serverNonce !== pending.serverNonce) {
            this.#write(socket, id, {
              ok: false,
              error: { code: "unauthorized", message: "fake nonce mismatch" },
            });
            continue;
          }
          const expected = computeDaemonProof("client", this.#options.token, {
            home: this.#options.home.realPath,
            homeIdentity: this.#options.home.identity,
            clientNonce,
            serverNonce,
          });
          if (!verifyDaemonProof(String(params["clientProof"]), expected)) {
            this.#write(socket, id, {
              ok: false,
              error: { code: "unauthorized", message: "fake proof refused" },
            });
            continue;
          }
          authenticated = true;
          pending = undefined;
          const state = this.#options.getHelloState?.(connection) ?? {
            ready: this.ready,
            draining: this.draining,
          };
          this.#write(socket, id, {
            ok: true,
            result: {
              home: this.#options.home.realPath,
              homeIdentity: this.#options.home.identity,
              pid: this.pid,
              instanceId: this.instanceId,
              startedAt: 1,
              ready: state.ready,
              draining: state.draining,
            },
          });
          continue;
        }
        if (!authenticated) {
          this.#write(socket, id, {
            ok: false,
            error: { code: "unauthorized", message: "fake handshake required" },
          });
          continue;
        }
        const request: FakeRequestRecord = { connection, id, method, params };
        if (this.#options.handler !== undefined) {
          const reply = this.#options.handler({ connection, request, server: this });
          this.#write(socket, id, reply);
          continue;
        }
        if (method === "daemon.status") {
          this.#write(socket, id, {
            ok: true,
            result: {
              home: this.#options.home.realPath,
              homeIdentity: this.#options.home.identity,
              pid: this.pid,
              instanceId: this.instanceId,
              startedAt: 1,
              ready: this.ready,
              draining: this.draining,
              clients: 0,
              inFlight: 0,
              activeWork: false,
              idleExitMs: 300_000,
            },
          });
          continue;
        }
        if (method === "daemon.stop") {
          this.#write(socket, id, {
            ok: true,
            result: { stopping: true, pid: this.pid, instanceId: this.instanceId },
          });
          continue;
        }
        if (method === "run.submit") {
          this.#write(socket, id, { ok: true, result: { runId: "run-fake", status: "queued" } });
          continue;
        }
        this.#write(socket, id, {
          ok: false,
          error: { code: "method_not_allowed", message: "fake unsupported method" },
        });
      }
    });
  }
}

async function makeFakeHomeServer(
  options: {
    readonly token?: string;
    readonly instanceId?: string;
    readonly pid?: number;
    readonly getHelloState?: (connection: number) => { readonly ready: boolean; readonly draining: boolean };
    readonly challengeResult?: FakeDaemonServerOptions["challengeResult"];
    readonly challengeError?: FakeDaemonServerOptions["challengeError"];
    readonly handler?: FakeDaemonServerOptions["handler"];
  } = {},
): Promise<{
  readonly root: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly identity: V2HomeIdentity;
  readonly token: string;
  readonly server: FakeDaemonServer;
}> {
  const root = makeInProcessRoot();
  const home = join(root, "home");
  mkdirPrivate(home);
  const token = options.token ?? "a".repeat(64);
  writeFileSync(join(home, "daemon.token"), `${token}\n`, { mode: 0o600 });
  chmodSync(join(home, "daemon.token"), 0o600);
  const identity = openV2Home({ home, create: false });
  const server = new FakeDaemonServer({
    socketPath: join(identity.realPath, "daemon.sock"),
    home: identity,
    token,
    ...(options.instanceId === undefined ? {} : { instanceId: options.instanceId }),
    ...(options.pid === undefined ? {} : { pid: options.pid }),
    ...(options.getHelloState === undefined ? {} : { getHelloState: options.getHelloState }),
    ...(options.challengeResult === undefined ? {} : { challengeResult: options.challengeResult }),
    ...(options.challengeError === undefined ? {} : { challengeError: options.challengeError }),
    ...(options.handler === undefined ? {} : { handler: options.handler }),
  });
  await server.listen();
  return { root, home: identity.realPath, env: inProcessEnv(root, identity.realPath), identity, token, server };
}

async function createFakeSocketPeer(
  root: string,
  home: string,
  mode: "protocol" | "home",
): Promise<{ readonly socketPath: string; readonly close: () => Promise<void>; readonly connections: () => number }> {
  const socketPath = join(home, "daemon.sock");
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.on("error", () => undefined);
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0);
      if (buffer.length < 4 + length) return;
      let request: Record<string, unknown> = {};
      try {
        request = JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = typeof request["id"] === "string" ? request["id"] : "x";
      const response =
        mode === "protocol"
          ? {
              protocol: 2,
              version: 1,
              type: "response",
              id,
              ok: true,
              result: {},
            }
          : {
              protocol: 1,
              version: 1,
              type: "response",
              id,
              ok: true,
              result: {
                home: "/tmp/argos-v2-wrong-home",
                homeIdentity: "0".repeat(64),
                serverNonce: "0".repeat(32),
                serverProof: "0".repeat(64),
              },
            };
      socket.write(Buffer.from(encodeRpcWireFrame(response)));
      buffer = Buffer.alloc(0);
    });
  });
  extraServers.add(server);
  await new Promise<void>((resolveListen) => server.listen(socketPath, () => resolveListen()));
  chmodSync(socketPath, 0o600);
  return {
    socketPath,
    connections: () => connections,
    close: async () => {
      extraServers.delete(server);
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

describe("v2 daemon in-process owner lifecycle, auth and CLI coverage", () => {
  it("starts privately, restores before readiness, keeps alive for clients and drains on controlled idle", async () => {
    let recovered = 0;
    let recoveredBeforeListen = false;
    const fixture = await startFixtureOwner({
      idleExitMs: 1_000,
      recover: (context) => {
        recovered += 1;
        recoveredBeforeListen = !existsSync(join(context.home.path, "daemon.sock"));
      },
    });
    expect(recovered).toBe(1);
    expect(recoveredBeforeListen).toBe(true);
    expect(fixture.owner.home.path).toBe(fixture.home);
    expect(fixture.lock.released).toBe(false);
    expect((statSync(fixture.owner.paths.home).mode & 0o777).toString(8)).toBe("700");
    expect((statSync(fixture.owner.paths.tokenPath).mode & 0o777).toString(8)).toBe("600");
    expect((lstatSync(fixture.owner.paths.socketPath).mode & 0o777).toString(8)).toBe("600");
    expect(lstatSync(fixture.owner.paths.socketPath).isSocket()).toBe(true);
    expect((statSync(fixture.owner.paths.metadataPath).mode & 0o777).toString(8)).toBe("600");
    const token = readFileSync(fixture.owner.paths.tokenPath, "utf8").trim();
    expect(token).toMatch(/^[0-9a-f]{64}$/u);
    expect(readFileSync(fixture.owner.paths.metadataPath, "utf8")).not.toContain(token);
    const held = await RawClient.connect(fixture.owner.paths.socketPath);
    const status = await daemonCallOnce(
      { home: fixture.home, env: fixture.env, timeoutMs: 1_000 },
      "daemon.status",
      {},
    );
    expect(status.kind).toBe("ok");
    if (status.kind === "ok") {
      const result = status.result as Record<string, unknown>;
      expect(result["clients"]).toBeGreaterThanOrEqual(2);
      expect(result["draining"]).toBe(false);
    }
    fixture.clock.advance(5_000);
    await flushAsync();
    expect(fixture.host.closed).toBe(false);
    expect(existsSync(fixture.owner.paths.metadataPath)).toBe(true);
    held.close();
    await flushAsync();
    fixture.clock.advance(999);
    await flushAsync();
    expect(fixture.host.closed).toBe(false);
    expect(existsSync(fixture.owner.paths.metadataPath)).toBe(true);
    fixture.clock.advance(1);
    await withTimeout(fixture.owner.closed, 2_000, "idle drain");
    expect(fixture.host.closed).toBe(true);
    expect(fixture.lock.released).toBe(true);
    expect(fixture.lock.hostClosedWhenReleased).toBe(true);
    expect(existsSync(fixture.owner.paths.metadataPath)).toBe(false);
    expect(existsSync(fixture.owner.paths.socketPath)).toBe(false);
  });

  it("keeps the owner alive while work is active and drains only after the work ends", async () => {
    let active = true;
    const fixture = await startFixtureOwner({
      idleExitMs: 1_000,
      hasActiveWork: async () => active,
    });
    fixture.clock.advance(1_000);
    await flushAsync();
    expect(fixture.host.closed).toBe(false);
    expect(existsSync(fixture.owner.paths.metadataPath)).toBe(true);
    fixture.clock.advance(10_000);
    await flushAsync();
    expect(fixture.host.closed).toBe(false);
    active = false;
    fixture.owner.notifyWorkChanged();
    fixture.clock.advance(999);
    await flushAsync();
    expect(fixture.host.closed).toBe(false);
    fixture.clock.advance(1);
    await withTimeout(fixture.owner.closed, 2_000, "idle drain after work");
    expect(fixture.host.closed).toBe(true);
    expect(fixture.lock.released).toBe(true);
    expect(fixture.lock.hostClosedWhenReleased).toBe(true);
  });

  it("serializes drain with an in-flight admission, rejects new work, and never cancels a disconnect", async () => {
    let admitStartedResolve: (() => void) | undefined;
    const admitStarted = new Promise<void>((resolve) => {
      admitStartedResolve = resolve;
    });
    let releaseAdmit: (() => void) | undefined;
    const admitGate = new Promise<void>((resolve) => {
      releaseAdmit = resolve;
    });
    const host = makeFakeHost({
      admit: async (_request, fake) => {
        admitStartedResolve?.();
        await admitGate;
        const run = { runId: "run-drained", status: "queued", createdAt: 1, updatedAt: 1 };
        fake.runs.set(run.runId, run);
        return { runId: run.runId, status: run.status };
      },
    });
    const fixture = await startFixtureOwner({ host, idleExitMs: 1_000, hasActiveWork: () => false });
    const token = readFileSync(fixture.owner.paths.tokenPath, "utf8").trim();

    const submitter = await RawClient.connect(fixture.owner.paths.socketPath);
    const hello = await rawAuthenticate(submitter, fixture.owner.home, token);
    expect(hello.final?.["ok"]).toBe(true);
    await submitter.send({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "submit-1",
      method: "run.submit",
      params: { requestId: "pending-1", source: "export default 1;", cwd: "/tmp" },
    });
    await withTimeout(admitStarted, 2_000, "admission start");
    submitter.destroy();
    await flushAsync();
    expect(fixture.host.closed).toBe(false);
    expect(host.admitCalls).toHaveLength(1);

    fixture.clock.advance(5_000);
    await flushAsync();
    expect(fixture.host.closed).toBe(false);
    expect(existsSync(fixture.owner.paths.metadataPath)).toBe(true);

    const stopper = await RawClient.connect(fixture.owner.paths.socketPath);
    const stopperHello = await rawAuthenticate(stopper, fixture.owner.home, token);
    expect(stopperHello.final?.["ok"]).toBe(true);
    await stopper.send({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "stop-1",
      method: "daemon.stop",
      params: {},
    });
    const stopResponse = (await stopper.read()) as Record<string, unknown>;
    expect(stopResponse["ok"]).toBe(true);
    await flushAsync();
    expect(fixture.host.closed).toBe(false);

    const newcomer = await RawClient.connect(fixture.owner.paths.socketPath);
    const drainingHello = await rawAuthenticate(newcomer, fixture.owner.home, token);
    expect(drainingHello.final?.["ok"]).toBe(true);
    const drainedResult = drainingHello.final?.["result"] as Record<string, unknown>;
    expect(drainedResult["draining"]).toBe(true);
    expect(drainedResult["ready"]).toBe(false);
    await newcomer.send({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "submit-2",
      method: "run.submit",
      params: { requestId: "rejected-1", source: "export default 1;", cwd: "/tmp" },
    });
    const rejected = (await newcomer.read()) as Record<string, unknown>;
    expect(rejected["ok"]).toBe(false);
    const error = rejected["error"] as Record<string, unknown>;
    expect(error["code"]).toBe("lock_unavailable");
    expect(host.admitCalls).toHaveLength(1);

    releaseAdmit?.();
    await withTimeout(fixture.owner.closed, 3_000, "owner close after admission");
    expect(host.closed).toBe(true);
    expect(fixture.lock.released).toBe(true);
    expect(fixture.lock.hostClosedWhenReleased).toBe(true);
    expect(host.runs.get("run-drained")?.status).toBe("queued");
    expect(existsSync(fixture.owner.paths.metadataPath)).toBe(false);
    expect(existsSync(fixture.owner.paths.socketPath)).toBe(false);
    expect(host.admitCalls.every((call) => call.requestId === "pending-1")).toBe(true);
  });

  it("authenticates before methods and refuses wrong token/home/protocol or oversized frames without metadata changes", async () => {
    const fixture = await startFixtureOwner({ idleExitMs: 1_000 });
    const cli = await loadCliModules();
    const token = readFileSync(fixture.owner.paths.tokenPath, "utf8").trim();
    const metadataBefore = readFileSync(fixture.owner.paths.metadataPath, "utf8");

    const unauthenticated = await RawClient.connect(fixture.owner.paths.socketPath);
    await unauthenticated.send({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "pre-1",
      method: "daemon.status",
      params: {},
    });
    const pre = (await unauthenticated.read()) as Record<string, unknown>;
    expect(pre["ok"]).toBe(false);
    expect((pre["error"] as Record<string, unknown>)["code"]).toBe("unauthorized");

    const wrongToken = await RawClient.connect(fixture.owner.paths.socketPath);
    const wrongTokenAuth = await rawAuthenticate(wrongToken, fixture.owner.home, token, {
      token: "0".repeat(64),
    });
    const wrongTokenResponse = wrongTokenAuth.final;
    expect(wrongTokenResponse?.["ok"]).toBe(false);
    expect((wrongTokenResponse?.["error"] as Record<string, unknown>)["code"]).toBe("unauthorized");

    const wrongHome = await RawClient.connect(fixture.owner.paths.socketPath);
    const wrongHomeAuth = await rawAuthenticate(wrongHome, fixture.owner.home, token, {
      home: "/tmp/argos-v2-other-home",
      homeIdentity: "f".repeat(64),
    });
    expect(wrongHomeAuth.challenge["ok"]).toBe(false);
    expect((wrongHomeAuth.challenge["error"] as Record<string, unknown>)["code"]).toBe("home_mismatch");
    expect(wrongHomeAuth.final).toBeUndefined();

    const wrongProtocol = await RawClient.connect(fixture.owner.paths.socketPath);
    await wrongProtocol.send({
      protocol: V2_PROTOCOL_MAJOR + 1,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "proto-1",
      method: "daemon.hello",
      params: {
        home: fixture.owner.home.realPath,
        homeIdentity: fixture.owner.home.identity,
        clientNonce: createDaemonNonce(),
      },
    });
    const protocolResponse = (await wrongProtocol.read()) as Record<string, unknown>;
    expect(protocolResponse["ok"]).toBe(false);
    expect((protocolResponse["error"] as Record<string, unknown>)["code"]).toBe("protocol_incompatible");

    const oversized = await RawClient.connect(fixture.owner.paths.socketPath);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(1_048_577, 0);
    await oversized.sendRawBytes(header);
    const oversizedResponse = (await oversized.read()) as Record<string, unknown>;
    expect(oversizedResponse["ok"]).toBe(false);
    expect((oversizedResponse["error"] as Record<string, unknown>)["code"]).toBe("frame_too_large");

    expect(readFileSync(fixture.owner.paths.metadataPath, "utf8")).toBe(metadataBefore);
    expect(fixture.host.closed).toBe(false);

    const statusIo = captureCliIo();
    const statusExit = await cli.index.runV2Cli(["daemon", "status", "--json"], statusIo.io, {
      env: fixture.env,
    });
    expect(statusExit).toBe(0);
    const statusJson = JSON.parse(statusIo.stdout) as Record<string, unknown>;
    expect(statusJson["running"]).toBe(true);
    expect(statusJson["pid"]).toBe(process.pid);
    expect(statusIo.stdout).not.toContain(token);
    expect(statusIo.stderr).not.toContain(token);

    writeFileSync(fixture.owner.paths.tokenPath, `${"1".repeat(64)}\n`, { mode: 0o600 });
    chmodSync(fixture.owner.paths.tokenPath, 0o600);
    const wrongTokenIo = captureCliIo();
    const wrongTokenExit = await cli.index.runV2Cli(["daemon", "status", "--json"], wrongTokenIo.io, {
      env: fixture.env,
    });
    expect(wrongTokenExit).toBe(3);
    expect((JSON.parse(wrongTokenIo.stdout) as Record<string, unknown>)["code"]).toBe("unauthorized");
    expect(wrongTokenIo.stdout).not.toContain(token);
    expect(readFileSync(fixture.owner.paths.metadataPath, "utf8")).toBe(metadataBefore);

    let spawnedCallbacks = 0;
    await expect(
      cli.connect.ensureV2Daemon({
        home: fixture.home,
        env: fixture.env,
        readinessTimeoutMs: 500,
        onCandidateSpawned: () => {
          spawnedCallbacks += 1;
        },
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(spawnedCallbacks).toBe(0);
    expect(readFileSync(fixture.owner.paths.metadataPath, "utf8")).toBe(metadataBefore);
    writeFileSync(fixture.owner.paths.tokenPath, `${token}\n`, { mode: 0o600 });
    chmodSync(fixture.owner.paths.tokenPath, 0o600);
    const restoredStatus = await daemonCallOnce(
      { home: fixture.home, env: fixture.env, timeoutMs: 1_000 },
      "daemon.status",
      {},
    );
    expect(restoredStatus.kind).toBe("ok");
  });

  it("rejects an incompatible foreign peer without spawning or replacing metadata", async () => {
    const cli = await loadCliModules();
    for (const [mode, expectedCode] of [
      ["protocol", "protocol_incompatible"],
      ["home", "home_mismatch"],
    ] as const) {
      const base = makeInProcessRoot();
      const home = join(base, "home");
      mkdirPrivate(home);
      writeFileSync(join(home, "daemon.token"), `${"a".repeat(64)}\n`, { mode: 0o600 });
      chmodSync(join(home, "daemon.token"), 0o600);
      const peer = await createFakeSocketPeer(base, home, mode);
      let spawned = 0;
      await expect(
        cli.connect.ensureV2Daemon({
          home,
          env: inProcessEnv(base, home),
          readinessTimeoutMs: 800,
          onCandidateSpawned: () => {
            spawned += 1;
          },
        }),
      ).rejects.toMatchObject({ code: expectedCode });
      expect(spawned).toBe(0);
      expect(peer.connections()).toBeGreaterThan(0);
      expect(existsSync(join(home, "daemon.lock"))).toBe(false);
      expect(existsSync(join(home, "argos.sqlite"))).toBe(false);
      expect(existsSync(join(home, "daemon.json"))).toBe(false);
      expect(readFileSync(join(home, "daemon.token"), "utf8").trim()).toBe("a".repeat(64));
      await peer.close();
    }
  });

  it("reuses the same RPC envelope and request ids across a transport retry", async () => {
    const cli = await loadCliModules();
    let submits = 0;
    const fake = await makeFakeHomeServer({
      handler: ({ connection, request }) => {
        if (request.method === "run.submit") {
          submits += 1;
          if (submits === 1) return "drop";
          return { ok: true, result: { runId: "run-retried", status: "queued" } };
        }
        return {
          ok: false,
          error: { code: "method_not_allowed", message: `unexpected ${request.method} on ${String(connection)}` },
        };
      },
    });
    const result = await cli.connect.callV2Daemon(
      "run.submit",
      { requestId: "same-request", source: "export default 1;", cwd: "/tmp" },
      {
        home: fake.home,
        env: fake.env,
        readinessTimeoutMs: 2_000,
        timeoutMs: 3_000,
        rpcRequestId: "same-envelope",
      },
    );
    expect(result).toEqual({ runId: "run-retried", status: "queued" });
    const observed = fake.server.requests.filter((request) => request.method === "run.submit");
    expect(observed).toHaveLength(2);
    expect(observed[0]?.id).toBe("same-envelope");
    expect(observed[1]?.id).toBe("same-envelope");
    expect((observed[0]?.params as Record<string, unknown>)["requestId"]).toBe("same-request");
    expect((observed[1]?.params as Record<string, unknown>)["requestId"]).toBe("same-request");
    expect(existsSync(join(fake.home, "daemon.lock"))).toBe(false);
    expect(existsSync(join(fake.home, "argos.sqlite"))).toBe(false);
    expect(existsSync(join(fake.home, "daemon.json"))).toBe(false);
    await fake.server.close();
  });

  it("stops an in-process owner through passive CLI status and stop and releases the lock last", async () => {
    const fixture = await startFixtureOwner({ idleExitMs: 1_000 });
    const cli = await loadCliModules();
    const token = readFileSync(fixture.owner.paths.tokenPath, "utf8").trim();
    const statusIo = captureCliIo();
    expect(
      await cli.daemon.runDaemonCommand(["status", "--json"], statusIo.io, { env: fixture.env }),
    ).toBe(0);
    expect((JSON.parse(statusIo.stdout) as Record<string, unknown>)["running"]).toBe(true);
    const stopIo = captureCliIo();
    expect(
      await cli.daemon.runDaemonCommand(["stop", "--json"], stopIo.io, {
        env: fixture.env,
        stopTimeoutMs: 3_000,
      }),
    ).toBe(0);
    const stopped = JSON.parse(stopIo.stdout) as Record<string, unknown>;
    expect(stopped["stopped"]).toBe(true);
    expect(stopped["pid"]).toBe(process.pid);
    expect(stopIo.stdout).not.toContain(token);
    expect(stopIo.stderr).not.toContain(token);
    await withTimeout(fixture.owner.closed, 2_000, "owner closed after CLI stop");
    expect(fixture.host.closed).toBe(true);
    expect(fixture.lock.released).toBe(true);
    expect(fixture.lock.hostClosedWhenReleased).toBe(true);
    expect(existsSync(fixture.owner.paths.metadataPath)).toBe(false);
    expect(existsSync(fixture.owner.paths.socketPath)).toBe(false);
    expect((statSync(fixture.owner.paths.tokenPath).mode & 0o777).toString(8)).toBe("600");
    expect(readFileSync(fixture.owner.paths.tokenPath, "utf8").trim()).toBe(token);
  });
});

describe("v2 daemon reconnect on pre-admission drain and stop replacement", () => {
  it("reconnects when a call crosses readiness into a draining handshake, reusing ids within the deadline", async () => {
    const cli = await loadCliModules();
    const fake = await makeFakeHomeServer({
      getHelloState: (connection) => {
        if (connection === 2) return { ready: false, draining: true };
        return { ready: true, draining: false };
      },
    });
    const result = await cli.connect.callV2Daemon(
      "run.submit",
      { requestId: "same-request", source: "export default 1;", cwd: "/tmp" },
      {
        home: fake.home,
        env: fake.env,
        readinessTimeoutMs: 2_000,
        timeoutMs: 3_000,
        rpcRequestId: "same-envelope",
      },
    );
    expect(result).toEqual({ runId: "run-fake", status: "queued" });
    const submits = fake.server.requests.filter((request) => request.method === "run.submit");
    expect(submits).toHaveLength(1);
    expect(submits[0]?.id).toBe("same-envelope");
    expect((submits[0]?.params as Record<string, unknown>)["requestId"]).toBe("same-request");
    expect(fake.server.connections).toBe(4);
    expect(existsSync(join(fake.home, "daemon.lock"))).toBe(false);
    expect(existsSync(join(fake.home, "argos.sqlite"))).toBe(false);
    expect(existsSync(join(fake.home, "daemon.json"))).toBe(false);
    await fake.server.close();
  });

  it("reconnects after an explicit pre-admission drain refusal with the same ids inside the original deadline", async () => {
    const cli = await loadCliModules();
    let submits = 0;
    const fake = await makeFakeHomeServer({
      handler: ({ request }) => {
        if (request.method === "run.submit") {
          submits += 1;
          if (submits === 1) {
            return {
              ok: false,
              error: {
                code: "lock_unavailable",
                message: "the daemon is draining and rejects new work",
              },
            };
          }
          return { ok: true, result: { runId: "run-reconnected", status: "queued" } };
        }
        return {
          ok: false,
          error: { code: "method_not_allowed", message: `unexpected ${request.method}` },
        };
      },
    });
    const started = Date.now();
    const result = await cli.connect.callV2Daemon(
      "run.submit",
      { requestId: "same-request", source: "export default 1;", cwd: "/tmp" },
      {
        home: fake.home,
        env: fake.env,
        readinessTimeoutMs: 2_000,
        timeoutMs: 3_000,
        rpcRequestId: "drain-envelope",
      },
    );
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(result).toEqual({ runId: "run-reconnected", status: "queued" });
    const observed = fake.server.requests.filter((request) => request.method === "run.submit");
    expect(observed).toHaveLength(2);
    expect(observed[0]?.id).toBe("drain-envelope");
    expect(observed[1]?.id).toBe("drain-envelope");
    expect((observed[0]?.params as Record<string, unknown>)["requestId"]).toBe("same-request");
    expect((observed[1]?.params as Record<string, unknown>)["requestId"]).toBe("same-request");
    expect(observed[0]?.connection).not.toBe(observed[1]?.connection);
    expect(fake.server.connections).toBe(4);
    await fake.server.close();
  });

  it("never retries unrelated refusals and keeps the original error code", async () => {
    const cli = await loadCliModules();
    const fake = await makeFakeHomeServer({
      handler: ({ request }) => {
        if (request.method === "run.submit") {
          return {
            ok: false,
            error: { code: "policy_denied", message: "the role grant is missing" },
          };
        }
        return {
          ok: false,
          error: { code: "method_not_allowed", message: `unexpected ${request.method}` },
        };
      },
    });
    await expect(
      cli.connect.callV2Daemon(
        "run.submit",
        { requestId: "denied-request", source: "export default 1;", cwd: "/tmp" },
        {
          home: fake.home,
          env: fake.env,
          readinessTimeoutMs: 2_000,
          timeoutMs: 3_000,
          rpcRequestId: "denied-envelope",
        },
      ),
    ).rejects.toMatchObject({ code: "policy_denied" });
    const observed = fake.server.requests.filter((request) => request.method === "run.submit");
    expect(observed).toHaveLength(1);
    expect(fake.server.connections).toBe(2);
    await fake.server.close();
  });

  it("acknowledges an accepted stop even when another owner already replaced the endpoint", async () => {
    const cli = await loadCliModules();
    const fake = await makeFakeHomeServer({
      instanceId: "1".repeat(16),
      pid: process.pid,
      handler: ({ server, request }) => {
        if (request.method === "daemon.stop") {
          const oldInstance = server.instanceId;
          const result = { stopping: true, pid: server.pid, instanceId: oldInstance };
          server.instanceId = "2".repeat(16);
          return { ok: true, result };
        }
        return {
          ok: false,
          error: { code: "method_not_allowed", message: `unexpected ${request.method}` },
        };
      },
    });
    const io = captureCliIo();
    const started = Date.now();
    const exit = await cli.daemon.runDaemonCommand(["stop", "--json"], io.io, {
      env: fake.env,
      stopTimeoutMs: 500,
    });
    expect(exit).toBe(0);
    expect(Date.now() - started).toBeLessThan(500);
    const output = JSON.parse(io.stdout) as Record<string, unknown>;
    expect(output["stopped"]).toBe(true);
    expect(output["instanceId"]).toBe("1".repeat(16));
    expect(fake.server.requests.some((request) => request.method === "daemon.stop")).toBe(true);
    await fake.server.close();
  });
});

describe("v2 daemon handshake, token and lock hardening", () => {
  it("refuses a foreign server that cannot prove the token before any client proof is sent", async () => {
    const cli = await loadCliModules();
    const fake = await makeFakeHomeServer({
      challengeResult: (base) => ({
        home: base.home,
        homeIdentity: base.homeIdentity,
        serverNonce: base.serverNonce,
        serverProof: "0".repeat(64),
      }),
    });
    await expect(
      cli.connect.ensureV2Daemon({
        home: fake.home,
        env: fake.env,
        readinessTimeoutMs: 500,
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    const hellos = fake.server.requests.filter((request) => request.method === "daemon.hello");
    expect(hellos).toHaveLength(1);
    expect(hellos[0]?.params).not.toHaveProperty("token");
    expect(hellos[0]?.params).not.toHaveProperty("clientProof");
    expect(fake.server.frames.every((frame) => !frame.text.includes(fake.token))).toBe(true);
    await fake.server.close();
  });

  it("never relays untrusted handshake diagnostics or credentials", async () => {
    const cli = await loadCliModules();
    const marker = "UNTRUSTED_DIAGNOSTIC_MARKER";
    const fake = await makeFakeHomeServer({
      challengeError: { code: "unauthorized", message: marker },
    });
    let caught: unknown;
    try {
      await cli.connect.ensureV2Daemon({
        home: fake.home,
        env: fake.env,
        readinessTimeoutMs: 500,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "unauthorized" });
    const message = caught instanceof Error ? caught.message : "";
    expect(message).not.toContain(marker);
    expect(message).not.toContain(fake.token);
    expect(fake.server.frames.every((frame) => !frame.text.includes(fake.token))).toBe(true);
    await fake.server.close();
  });

  it("rejects a replayed client proof on a fresh connection without changing metadata", async () => {
    const fixture = await startFixtureOwner({ idleExitMs: 100_000 });
    const token = readFileSync(fixture.owner.paths.tokenPath, "utf8").trim();
    const metadataBefore = readFileSync(fixture.owner.paths.metadataPath, "utf8");
    const clientNonce = createDaemonNonce();

    const first = await RawClient.connect(fixture.owner.paths.socketPath);
    await first.send({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "replay-challenge-1",
      method: "daemon.hello",
      params: { home: fixture.owner.home.realPath, homeIdentity: fixture.owner.home.identity, clientNonce },
    });
    const firstChallenge = (await first.read()) as Record<string, unknown>;
    expect(firstChallenge["ok"]).toBe(true);
    const firstChallengeResult = firstChallenge["result"] as Record<string, unknown>;
    const serverNonce = String(firstChallengeResult["serverNonce"]);
    const context = {
      home: fixture.owner.home.realPath,
      homeIdentity: fixture.owner.home.identity,
      clientNonce,
      serverNonce,
    };
    const proofParams = {
      home: fixture.owner.home.realPath,
      homeIdentity: fixture.owner.home.identity,
      clientNonce,
      serverNonce,
      clientProof: computeDaemonProof("client", token, context),
    };
    await first.send({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "replay-proof-1",
      method: "daemon.hello",
      params: proofParams,
    });
    const firstFinal = (await first.read()) as Record<string, unknown>;
    expect(firstFinal["ok"]).toBe(true);
    const captured = JSON.stringify(proofParams);
    expect(captured).not.toContain(token);

    const second = await RawClient.connect(fixture.owner.paths.socketPath);
    await second.send({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "replay-challenge-2",
      method: "daemon.hello",
      params: { home: fixture.owner.home.realPath, homeIdentity: fixture.owner.home.identity, clientNonce },
    });
    const secondChallenge = (await second.read()) as Record<string, unknown>;
    expect(secondChallenge["ok"]).toBe(true);
    const secondChallengeResult = secondChallenge["result"] as Record<string, unknown>;
    expect(String(secondChallengeResult["serverNonce"])).not.toBe(serverNonce);
    await second.send({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "replay-proof-2",
      method: "daemon.hello",
      params: proofParams,
    });
    const replayResponse = (await second.read()) as Record<string, unknown>;
    expect(replayResponse["ok"]).toBe(false);
    expect((replayResponse["error"] as Record<string, unknown>)["code"]).toBe("unauthorized");
    expect(readFileSync(fixture.owner.paths.metadataPath, "utf8")).toBe(metadataBefore);
    expect(fixture.host.closed).toBe(false);
  });

  it("bounds and validates token reads and refuses malformed nonempty tokens without mutation", () => {
    const root = makeInProcessRoot();
    const home = join(root, "home");
    mkdirPrivate(home);
    const paths = daemonPaths(home);
    const uid = process.geteuid?.() ?? process.getuid?.();

    writeFileSync(paths.tokenPath, "not-a-valid-token\n", { mode: 0o644 });
    chmodSync(paths.tokenPath, 0o644);
    const malformedBefore = readFileSync(paths.tokenPath, "utf8");
    expect(() => ensureDaemonToken(paths, uid)).toThrowError(
      expect.objectContaining({ code: "token_invalid" }),
    );
    expect(readFileSync(paths.tokenPath, "utf8")).toBe(malformedBefore);
    expect(lstatSync(paths.tokenPath).mode & 0o777).toBe(0o644);
    expect(readdirSync(home)).toEqual(["daemon.token"]);

    rmSync(paths.tokenPath, { force: true });
    const sentinel = join(home, "sentinel-hardlink");
    writeFileSync(sentinel, "not-a-valid-token\n", { mode: 0o644 });
    chmodSync(sentinel, 0o644);
    linkSync(sentinel, paths.tokenPath);
    expect(() => ensureDaemonToken(paths, uid)).toThrowError(
      expect.objectContaining({ code: "token_invalid" }),
    );
    expect(lstatSync(sentinel).mode & 0o777).toBe(0o644);
    expect(lstatSync(paths.tokenPath).mode & 0o777).toBe(0o644);
    expect(readFileSync(sentinel, "utf8")).toBe("not-a-valid-token\n");
    rmSync(paths.tokenPath, { force: true });
    rmSync(sentinel, { force: true });

    const target = join(root, "token-link-target");
    writeFileSync(target, "not-a-valid-token\n", { mode: 0o644 });
    chmodSync(target, 0o644);
    symlinkSync(target, paths.tokenPath);
    expect(() => ensureDaemonToken(paths, uid)).toThrowError(
      expect.objectContaining({ code: "token_invalid" }),
    );
    expect(() => readDaemonToken(paths, uid)).toThrowError(
      expect.objectContaining({ code: "token_invalid" }),
    );
    expect(lstatSync(paths.tokenPath).isSymbolicLink()).toBe(true);
    expect(lstatSync(target).mode & 0o777).toBe(0o644);
    expect(readFileSync(target, "utf8")).toBe("not-a-valid-token\n");
    rmSync(paths.tokenPath, { force: true });
    rmSync(target, { force: true });

    writeFileSync(paths.tokenPath, "", { mode: 0o600 });
    chmodSync(paths.tokenPath, 0o600);
    truncateSync(paths.tokenPath, 1024 * 1024 * 1024);
    const started = Date.now();
    expect(() => ensureDaemonToken(paths, uid)).toThrowError(
      expect.objectContaining({ code: "token_invalid" }),
    );
    expect(() => readDaemonToken(paths, uid)).toThrowError(
      expect.objectContaining({ code: "token_invalid" }),
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(lstatSync(paths.tokenPath).size).toBe(1024 * 1024 * 1024);
    rmSync(paths.tokenPath, { force: true });

    const valid = "c".repeat(64);
    writeFileSync(paths.tokenPath, `${valid}\n`, { mode: 0o644 });
    chmodSync(paths.tokenPath, 0o644);
    expect(() => readDaemonToken(paths, uid)).toThrowError(
      expect.objectContaining({ code: "token_invalid" }),
    );
    expect(lstatSync(paths.tokenPath).mode & 0o777).toBe(0o644);
    expect(ensureDaemonToken(paths, uid)).toBe(valid);
    expect(lstatSync(paths.tokenPath).mode & 0o777).toBe(0o600);
    expect(readDaemonToken(paths, uid)).toBe(valid);
  });

  it("leaves refused lock sentinels untouched, refuses a same-process reattempt and still excludes a second process", async () => {
    const root = makeInProcessRoot();
    const uid = process.geteuid?.() ?? process.getuid?.() ?? 0;

    const hardSentinel = join(root, "lock-hard-sentinel");
    const hardLock = join(root, "lock-hard");
    writeFileSync(hardSentinel, "sentinel-hard\n", { mode: 0o644 });
    chmodSync(hardSentinel, 0o644);
    linkSync(hardSentinel, hardLock);
    const hardResult = await tryAcquireDaemonLock(hardLock, { expectedUid: uid });
    expect(hardResult.kind).toBe("unavailable");
    expect(lstatSync(hardSentinel).mode & 0o777).toBe(0o644);
    expect(lstatSync(hardLock).mode & 0o777).toBe(0o644);
    expect(readFileSync(hardSentinel, "utf8")).toBe("sentinel-hard\n");
    rmSync(hardLock, { force: true });
    rmSync(hardSentinel, { force: true });

    const foreignLock = join(root, "lock-foreign");
    writeFileSync(foreignLock, "sentinel-foreign\n", { mode: 0o644 });
    chmodSync(foreignLock, 0o644);
    const foreignResult = await tryAcquireDaemonLock(foreignLock, { expectedUid: uid + 1 });
    expect(foreignResult.kind).toBe("unavailable");
    expect(lstatSync(foreignLock).mode & 0o777).toBe(0o644);
    expect(readFileSync(foreignLock, "utf8")).toBe("sentinel-foreign\n");

    const linkTarget = join(root, "lock-link-target");
    const linkLock = join(root, "lock-link");
    writeFileSync(linkTarget, "sentinel-link\n", { mode: 0o644 });
    chmodSync(linkTarget, 0o644);
    symlinkSync(linkTarget, linkLock);
    const linkResult = await tryAcquireDaemonLock(linkLock, { expectedUid: uid });
    expect(linkResult.kind).toBe("unavailable");
    expect(lstatSync(linkLock).isSymbolicLink()).toBe(true);
    expect(lstatSync(linkTarget).mode & 0o777).toBe(0o644);
    expect(readFileSync(linkTarget, "utf8")).toBe("sentinel-link\n");

    const dirLock = join(root, "lock-directory");
    mkdirSync(dirLock, { mode: 0o755 });
    chmodSync(dirLock, 0o755);
    const dirResult = await tryAcquireDaemonLock(dirLock, { expectedUid: uid });
    expect(dirResult.kind).toBe("unavailable");
    expect(lstatSync(dirLock).mode & 0o777).toBe(0o755);

    const home = join(root, "home");
    mkdirPrivate(home);
    const lockPath = join(home, "daemon.lock");
    const first = await tryAcquireDaemonLock(lockPath, { expectedUid: uid });
    expect(first.kind).toBe("acquired");
    if (first.kind !== "acquired") throw new Error("first lock acquisition failed");
    expect(lstatSync(lockPath).mode & 0o777).toBe(0o600);
    const second = await tryAcquireDaemonLock(lockPath, { expectedUid: uid });
    expect(second.kind).toBe("busy");
    expect(lstatSync(lockPath).mode & 0o777).toBe(0o600);
    expect(await lockAttemptInChild(root, lockPath)).toEqual({ kind: "busy" });
    await first.lock.release();
    expect(await lockAttemptInChild(root, lockPath)).toEqual({ kind: "acquired" });
    expect(lstatSync(lockPath).mode & 0o777).toBe(0o600);
    const reacquired = await tryAcquireDaemonLock(lockPath, { expectedUid: uid });
    expect(reacquired.kind).toBe("acquired");
    if (reacquired.kind === "acquired") await reacquired.lock.release();
  });
});

let lockAttemptCounter = 0;

async function lockAttemptInChild(
  root: string,
  lockPath: string,
): Promise<{ readonly kind: string; readonly code?: string }> {
  lockAttemptCounter += 1;
  const scriptPath = join(root, `lock-attempt-${String(lockAttemptCounter)}.mjs`);
  writeFileSync(
    scriptPath,
    [
      `const lock = await import(${JSON.stringify(pathToFileURL(lockModulePath).href)});`,
      "const uid = typeof process.geteuid === 'function' ? process.geteuid() : process.getuid();",
      "const result = await lock.tryAcquireDaemonLock(process.argv[2], { expectedUid: uid });",
      "if (result.kind === 'acquired') await result.lock.release();",
      "process.stdout.write(JSON.stringify({ kind: result.kind, ...(result.code === undefined ? {} : { code: result.code }) }) + '\\n');",
    ].join("\n"),
    { mode: 0o600 },
  );
  const child = spawnTracked(process.execPath, [scriptPath, lockPath], minimalEnv(root));
  const line = await readLine(child, 30_000);
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  }
  rmSync(scriptPath, { force: true });
  return JSON.parse(line) as { readonly kind: string; readonly code?: string };
}

describe("v2 daemon server defensive limits and deadlines", () => {
  it("caps concurrent connections and rejects excess peers without disturbing held ones", async () => {
    const fixture = await startFixtureOwner({ idleExitMs: 100_000 });
    const held: RawClient[] = [];
    for (let index = 0; index < V2_DAEMON_MAX_CONNECTIONS; index += 1) {
      held.push(await RawClient.connect(fixture.owner.paths.socketPath));
    }
    expect(held.every((client) => !client.socket.destroyed)).toBe(true);
    const rejected = await new Promise<"rejected" | "kept">((resolveOutcome) => {
      const socket = createConnection({ path: fixture.owner.paths.socketPath });
      let settled = false;
      const finish = (outcome: "rejected" | "kept"): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolveOutcome(outcome);
      };
      const timer = setTimeout(() => finish("kept"), 1_500);
      socket.once("close", () => finish("rejected"));
      socket.once("error", () => finish("rejected"));
    });
    expect(rejected).toBe("rejected");
    expect(held.every((client) => !client.socket.destroyed)).toBe(true);
    // A held client still authenticates and works while excess connections are refused.
    const token = readFileSync(fixture.owner.paths.tokenPath, "utf8").trim();
    const auth = await rawAuthenticate(held[0] as RawClient, fixture.owner.home, token);
    expect(auth.final?.["ok"]).toBe(true);
    expect(fixture.host.closed).toBe(false);
    for (const client of held) client.close();
  });

  it("caps pending work per connection, backpressures reads and never cancels an accepted admission", async () => {
    let admitStartedResolve: (() => void) | undefined;
    const admitStarted = new Promise<void>((resolve) => {
      admitStartedResolve = resolve;
    });
    let releaseAdmit: (() => void) | undefined;
    const admitGate = new Promise<void>((resolve) => {
      releaseAdmit = resolve;
    });
    const host = makeFakeHost({
      admit: async (_request, fake) => {
        admitStartedResolve?.();
        await admitGate;
        const run = { runId: "run-pending", status: "queued", createdAt: 1, updatedAt: 1 };
        fake.runs.set(run.runId, run);
        return { runId: run.runId, status: run.status };
      },
    });
    const fixture = await startFixtureOwner({ host, idleExitMs: 100_000, hasActiveWork: () => false });
    const token = readFileSync(fixture.owner.paths.tokenPath, "utf8").trim();
    const client = await RawClient.connect(fixture.owner.paths.socketPath);
    const auth = await rawAuthenticate(client, fixture.owner.home, token);
    expect(auth.final?.["ok"]).toBe(true);
    await client.send({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "accepted-1",
      method: "run.submit",
      params: { requestId: "pending-1", source: "export default 1;", cwd: "/tmp" },
    });
    await withTimeout(admitStarted, 2_000, "admission start");
    const burst = Buffer.concat(
      Array.from({ length: V2_DAEMON_MAX_PENDING_REQUESTS + 4 }, (_, index) =>
        Buffer.from(
          encodeRpcWireFrame({
            protocol: V2_PROTOCOL_MAJOR,
            version: V2_CONTRACT_VERSION,
            type: "request",
            id: `burst-${String(index)}`,
            method: "daemon.status",
            params: {},
          }),
        ),
      ),
    );
    await client.sendRawBytes(burst);
    const rejected = (await client.read(3_000)) as Record<string, unknown>;
    expect(rejected["ok"]).toBe(false);
    expect((rejected["error"] as Record<string, unknown>)["code"]).toBe("invalid_request");
    await withTimeout(client.closedPromise, 2_000, "over-cap connection close");
    releaseAdmit?.();
    await flushAsync(16);
    expect(host.admitCalls).toHaveLength(1);
    expect(host.runs.get("run-pending")?.status).toBe("queued");

    // Exactly the cap in one chunk is queued, paused, drained and answered in order.
    const second = await RawClient.connect(fixture.owner.paths.socketPath);
    const secondAuth = await rawAuthenticate(second, fixture.owner.home, token);
    expect(secondAuth.final?.["ok"]).toBe(true);
    const atCap = Buffer.concat(
      Array.from({ length: V2_DAEMON_MAX_PENDING_REQUESTS }, (_, index) =>
        Buffer.from(
          encodeRpcWireFrame({
            protocol: V2_PROTOCOL_MAJOR,
            version: V2_CONTRACT_VERSION,
            type: "request",
            id: `cap-${String(index)}`,
            method: "daemon.status",
            params: {},
          }),
        ),
      ),
    );
    await second.sendRawBytes(atCap);
    for (let index = 0; index < V2_DAEMON_MAX_PENDING_REQUESTS; index += 1) {
      const response = (await second.read(3_000)) as Record<string, unknown>;
      expect(response["ok"]).toBe(true);
      expect(response["id"]).toBe(`cap-${String(index)}`);
    }
    expect(fixture.host.closed).toBe(false);
    second.close();
  });

  it("bounds stalled handshakes, detaches them on timeout and lets graceful stop ignore them", async () => {
    const fixture = await startFixtureOwner({ idleExitMs: 1_000 });
    const stalled = await RawClient.connect(fixture.owner.paths.socketPath);
    fixture.clock.advance(1_000);
    await flushAsync();
    expect(fixture.host.closed).toBe(false);
    await withTimeout(
      stalled.closedPromise,
      V2_DAEMON_HANDSHAKE_TIMEOUT_MS + 2_000,
      "stalled handshake timeout close",
    );
    await flushAsync();
    expect(fixture.host.closed).toBe(false);
    fixture.clock.advance(999);
    await flushAsync();
    expect(fixture.host.closed).toBe(false);
    fixture.clock.advance(1);
    await withTimeout(fixture.owner.closed, 2_000, "idle drain after stalled handshake timeout");
    expect(fixture.host.closed).toBe(true);
    expect(fixture.lock.released).toBe(true);
    expect(fixture.lock.hostClosedWhenReleased).toBe(true);

    const quick = await startFixtureOwner({ idleExitMs: 100_000 });
    const stalledAgain = await RawClient.connect(quick.owner.paths.socketPath);
    const started = Date.now();
    await withTimeout(quick.owner.stop(), 1_500, "graceful stop with stalled handshake");
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(quick.host.closed).toBe(true);
    expect(quick.lock.released).toBe(true);
    expect(quick.lock.hostClosedWhenReleased).toBe(true);
    await withTimeout(stalledAgain.closedPromise, 1_000, "stalled socket close on stop");
    expect(existsSync(quick.owner.paths.socketPath)).toBe(false);
  });

  it("bounds stalled response writes with a deadline without cancelling accepted work and keeps the lock until storage closes", async () => {
    const host = makeFakeHost();
    const now = 1_700_000_000_000;
    const runCount = 9_500;
    for (let index = 0; index < runCount; index += 1) {
      const runId = `run-${String(index).padStart(5, "0")}`;
      host.runs.set(runId, { runId, status: "cancelled", createdAt: now, updatedAt: now });
    }
    let listStartedResolve: (() => void) | undefined;
    const listStarted = new Promise<void>((resolve) => {
      listStartedResolve = resolve;
    });
    const originalList = host.listRunIds.bind(host);
    host.listRunIds = async () => {
      listStartedResolve?.();
      return await originalList();
    };
    const fixture = await startFixtureOwner({ host, idleExitMs: 100_000, hasActiveWork: () => false });
    const token = readFileSync(fixture.owner.paths.tokenPath, "utf8").trim();
    const client = await RawClient.connect(fixture.owner.paths.socketPath);
    const auth = await rawAuthenticate(client, fixture.owner.home, token);
    expect(auth.final?.["ok"]).toBe(true);
    client.socket.pause();
    await client.send({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "request",
      id: "list-stalled",
      method: "run.list",
      params: {},
    });
    await withTimeout(listStarted, 5_000, "list request started");
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 100));
    const started = Date.now();
    await withTimeout(
      fixture.owner.stop(),
      V2_DAEMON_WRITE_TIMEOUT_MS + 3_000,
      "graceful stop with stalled response write",
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(V2_DAEMON_WRITE_TIMEOUT_MS + 2_500);
    expect(host.closed).toBe(true);
    expect(fixture.lock.released).toBe(true);
    expect(fixture.lock.hostClosedWhenReleased).toBe(true);
    expect(existsSync(fixture.owner.paths.metadataPath)).toBe(false);
    expect(existsSync(fixture.owner.paths.socketPath)).toBe(false);
    expect(host.admitCalls).toEqual([]);
  });
});

describe("v2 daemon client endpoint validation before credentials", () => {
  it("refuses non-socket, symlinked and non-private endpoints without connecting, spawning or mutating the token", async () => {
    const cli = await loadCliModules();
    const base = makeInProcessRoot();
    const home = join(base, "home");
    mkdirPrivate(home);
    const token = "e".repeat(64);
    writeFileSync(join(home, "daemon.token"), "not-a-valid-token\n", { mode: 0o600 });
    chmodSync(join(home, "daemon.token"), 0o600);
    const socketPath = join(home, "daemon.sock");
    writeFileSync(socketPath, "not-a-socket\n", { mode: 0o600 });
    chmodSync(socketPath, 0o600);
    let spawned = 0;
    await expect(
      cli.connect.ensureV2Daemon({
        home,
        env: inProcessEnv(base, home),
        readinessTimeoutMs: 500,
        onCandidateSpawned: () => {
          spawned += 1;
        },
      }),
    ).rejects.toMatchObject({ code: "daemon_unavailable" });
    expect(spawned).toBe(0);
    expect(readFileSync(join(home, "daemon.token"), "utf8")).toBe("not-a-valid-token\n");
    expect(existsSync(join(home, "daemon.lock"))).toBe(false);
    expect(existsSync(join(home, "daemon.json"))).toBe(false);
    rmSync(socketPath, { force: true });

    // A symlinked endpoint is refused without connecting to the target listener.
    const target = join(base, "target.sock");
    let targetConnections = 0;
    const targetServer = createServer((socket) => {
      targetConnections += 1;
      socket.on("error", () => undefined);
      socket.destroy();
    });
    extraServers.add(targetServer);
    await new Promise<void>((resolveListen) => targetServer.listen(target, () => resolveListen()));
    chmodSync(target, 0o600);
    symlinkSync(target, socketPath);
    await expect(
      cli.connect.ensureV2Daemon({
        home,
        env: inProcessEnv(base, home),
        readinessTimeoutMs: 500,
        onCandidateSpawned: () => {
          spawned += 1;
        },
      }),
    ).rejects.toMatchObject({ code: "daemon_unavailable" });
    expect(targetConnections).toBe(0);
    expect(spawned).toBe(0);
    expect(lstatSync(socketPath).isSymbolicLink()).toBe(true);
    rmSync(socketPath, { force: true });

    // A real socket with a loose mode is also refused before the token is read or used.
    const loose = await makeFakeHomeServer({ token });
    chmodSync(join(loose.home, "daemon.sock"), 0o644);
    await expect(
      cli.connect.ensureV2Daemon({
        home: loose.home,
        env: loose.env,
        readinessTimeoutMs: 500,
        onCandidateSpawned: () => {
          spawned += 1;
        },
      }),
    ).rejects.toMatchObject({ code: "daemon_unavailable" });
    expect(loose.server.connections).toBe(0);
    expect(spawned).toBe(0);
    expect(readFileSync(join(loose.home, "daemon.token"), "utf8").trim()).toBe(token);
    expect(lstatSync(join(loose.home, "daemon.sock")).mode & 0o777).toBe(0o644);
    expect(existsSync(join(loose.home, "daemon.lock"))).toBe(false);
    expect(existsSync(join(loose.home, "daemon.json"))).toBe(false);
    await loose.server.close();
  });
});
