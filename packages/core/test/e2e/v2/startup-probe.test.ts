/**
 * Argos v2 Phase 4 E2E feasibility probe: single ownership, cold-start races and detached startup.
 *
 * Runs only through the separate E2E project:
 *   npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/startup-probe.test.ts
 *
 * Every home lives under /tmp (short Unix socket paths) and is removed after each test. No v1
 * state, credential or real project is touched; synthetic tokens only.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { spawnOwnerProcess, type OwnerProcess } from "./probes/barrier.js";
import * as clients from "./probes/clients.js";
import * as owner from "./probes/owner.js";
import { buildNativeProbeAddon, cleanupNativeProbeAddonCache } from "./probes/supervised.js";

const probesDir = resolve(fileURLToPath(new URL(".", import.meta.url)), "probes");
const ownerEntry = join(probesDir, "owner.ts");
const clientsEntry = join(probesDir, "clients.ts");

const tempRoots: string[] = [];
let nativeAddonDir: string | undefined;
let nativeAddonPath = "";
const spawnedOwners = new Set<OwnerProcess>();
const spawnedChildren = new Set<ChildProcess>();
const cleanupPids = new Set<number>();
const cleanupGroups = new Set<number>();

function makeTempRoot(prefix = "argos-v2-s-"): string {
  const root = realpathSync(mkdtempSync(join("/tmp", prefix)));
  tempRoots.push(root);
  return root;
}

function makeHome(prefix = "argos-v2-s-"): string {
  const home = join(makeTempRoot(prefix), "home");
  mkdirSync(home, { mode: 0o700 });
  return realpathSync(home);
}

function minimalEnv(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    TMPDIR: "/tmp",
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    NODE_NO_WARNINGS: "1",
    ...(nativeAddonPath.length === 0 ? {} : { ARGOS_V2_PROBE_NATIVE_ADDON: nativeAddonPath }),
  };
}

beforeAll(() => {
  nativeAddonDir = realpathSync(mkdtempSync(join("/tmp", "argos-v2-native-")));
  const built = buildNativeProbeAddon(nativeAddonDir);
  if (!built.ok || built.path === undefined) {
    throw new Error(built.error?.message ?? "native probe addon build failed");
  }
  nativeAddonPath = built.path;
});

afterAll(() => {
  cleanupNativeProbeAddonCache();
  if (nativeAddonDir !== undefined) rmSync(nativeAddonDir, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

async function waitForPidDead(pid: number, timeoutMs = 5_000): Promise<void> {
  await waitForCondition(() => !pidAlive(pid), timeoutMs, `pid ${String(pid)} to exit`);
}

function psTable(): string {
  const args = process.platform === "darwin" ? ["-ax", "-o", "pid=,args="] : ["-eo", "pid=,args="];
  const result = spawnSync("ps", args, { encoding: "utf8" });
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

function processGroupOf(pid: number): number | undefined {
  const result = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
  const trimmed = (result.stdout ?? "").trim();
  if (trimmed.length === 0) return undefined;
  const value = Number(trimmed.split(/\s+/u)[0]);
  return Number.isInteger(value) ? value : undefined;
}

function releaseBarrier(ownerProcess: OwnerProcess, name: string): void {
  ownerProcess.releaseBarrier(name);
}

async function readyOwner(ownerProcess: OwnerProcess): Promise<void> {
  await ownerProcess.waitForBarrier("after-lock");
  ownerProcess.releaseBarrier("after-lock");
  await ownerProcess.waitForBarrier("ready");
  ownerProcess.releaseBarrier("ready");
}

function spawnBarrierOwner(home: string, extraArgs: readonly string[] = []): OwnerProcess {
  const ownerProcess = spawnOwnerProcess({
    entryPath: ownerEntry,
    args: ["--home", home, "--barriers", ...extraArgs],
    env: minimalEnv(home),
    cwd: "/tmp",
  });
  spawnedOwners.add(ownerProcess);
  cleanupPids.add(Number(ownerProcess.child.pid));
  return ownerProcess;
}

interface IpcMessage {
  readonly kind?: string;
  readonly stage?: string;
  readonly action?: string;
  readonly [key: string]: unknown;
}

interface ClientHandle {
  readonly child: ChildProcess;
  readonly messages: IpcMessage[];
  waitMessage(predicate: (message: IpcMessage) => boolean, timeoutMs?: number): Promise<IpcMessage>;
  send(message: Record<string, unknown>): void;
  waitExit(timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnClientProcess(
  args: readonly string[],
  options: { readonly detached?: boolean; readonly readyBarrier?: boolean } = {},
): ClientHandle {
  const child = spawn(process.execPath, [clientsEntry, ...args], {
    env: minimalEnv("/tmp"),
    cwd: "/tmp",
    detached: options.detached ?? false,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  spawnedChildren.add(child);
  if (typeof child.pid === "number") cleanupPids.add(child.pid);
  const messages: IpcMessage[] = [];
  const waiters: Array<{
    readonly predicate: (message: IpcMessage) => boolean;
    readonly resolve: (message: IpcMessage) => void;
  }> = [];
  let exitRecord: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once("exit", (code, signal) => {
      exitRecord = { code, signal };
      resolveExit(exitRecord);
    });
  });
  child.on("message", (raw: unknown) => {
    if (raw === null || typeof raw !== "object") return;
    const message = raw as IpcMessage;
    messages.push(message);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (waiter !== undefined && waiter.predicate(message)) {
        waiters.splice(index, 1);
        waiter.resolve(message);
      }
    }
  });
  let stderrText = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf8");
  });
  return {
    child,
    messages,
    waitMessage(predicate, timeoutMs = 15_000) {
      const existing = messages.find(predicate);
      if (existing !== undefined) return Promise.resolve(existing);
      if (exitRecord !== undefined) {
        return Promise.reject(new Error(`client exited before message; stderr: ${stderrText}`));
      }
      return new Promise<IpcMessage>((resolveMessage, reject) => {
        const waiter = {
          predicate,
          resolve: (message: IpcMessage) => {
            clearTimeout(timer);
            resolveMessage(message);
          },
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`timed out waiting for client message; stderr: ${stderrText}`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    send(message) {
      child.send(message);
    },
    waitExit(timeoutMs = 15_000) {
      if (exitRecord !== undefined) return Promise.resolve(exitRecord);
      return new Promise((resolveExit, reject) => {
        const timer = setTimeout(() => reject(new Error(`client did not exit; stderr: ${stderrText}`)), timeoutMs);
        void exitPromise.then((record) => {
          clearTimeout(timer);
          resolveExit(record);
        });
      });
    },
  };
}

function ownerLedger(home: string): Array<Record<string, unknown>> {
  const path = owner.ownerPaths(home).ledgerPath;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function ledgerEventNames(home: string): string[] {
  return ownerLedger(home).map((entry) => String(entry["event"]));
}

function openCall(home: string, request: Record<string, unknown>, options?: clients.OwnerCallOptions) {
  return clients.ownerCall(home, request, options);
}

interface StaleEndpoint {
  readonly socketPath: string;
  readonly metadataPath: string;
}

async function createStaleEndpoint(home: string): Promise<StaleEndpoint> {
  const paths = owner.ownerPaths(home);
  const holder = spawn(process.execPath, [
    "-e",
    [
      "const net=require('node:net');",
      "const server=net.createServer();",
      "server.listen(process.argv[1],()=>{console.log('listening');});",
      "setInterval(()=>{},1000);",
    ].join(""),
    paths.socketPath,
  ], { stdio: ["ignore", "pipe", "ignore"] });
  spawnedChildren.add(holder);
  if (typeof holder.pid === "number") cleanupPids.add(holder.pid);
  await new Promise<void>((resolveListen, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error("stale socket holder did not listen")), 5_000);
    holder.stdout?.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (text.includes("listening")) {
        clearTimeout(timer);
        resolveListen();
      }
    });
    holder.once("error", reject);
  });
  holder.kill("SIGKILL");
  await new Promise<void>((resolveExit) => holder.once("exit", () => resolveExit()));
  writeFileSync(
    paths.metadataPath,
    `${JSON.stringify({ version: 1, pid: process.pid, protocol: 1, home, socket: paths.socketPath }, null, 2)}\n`,
    { mode: 0o600 },
  );
  writeFileSync(paths.tokenPath, "stale-token-synthetic-0000000000000000000000000000000000000000\n", { mode: 0o600 });
  return { socketPath: paths.socketPath, metadataPath: paths.metadataPath };
}

async function startDelayedHelloServer(
  socketPath: string,
  home: string,
  delayMs: number,
): Promise<ChildProcess> {
  const script = [
    "const net=require('node:net');const fs=require('node:fs');",
    "const socketPath=process.argv[1];const home=process.argv[2];const delay=Number(process.argv[3]);",
    "try{fs.unlinkSync(socketPath);}catch{}",
    "const server=net.createServer((socket)=>{",
    "  let buffer=Buffer.alloc(0);",
    "  socket.on('data',(chunk)=>{buffer=Buffer.concat([buffer,chunk]);if(buffer.length<4)return;const len=buffer.readUInt32BE(0);if(buffer.length<4+len)return;",
    "    setTimeout(()=>{const payload=Buffer.from(JSON.stringify({ok:true,protocol:1,home,pid:process.pid,dbOpened:false}));const header=Buffer.allocUnsafe(4);header.writeUInt32BE(payload.length,0);try{socket.write(Buffer.concat([header,payload]));}catch{}},delay);",
    "  });",
    "  socket.on('error',()=>{});",
    "});",
    "server.listen(socketPath,()=>{try{fs.chmodSync(socketPath,0o600);}catch{}process.stdout.write('listening\\n');});",
    "setInterval(()=>{},1000);",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", script, socketPath, home, String(delayMs)], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  spawnedChildren.add(child);
  if (typeof child.pid === "number") cleanupPids.add(child.pid);
  await new Promise<void>((resolveListen, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error("delayed hello server did not listen")), 5_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (text.includes("listening")) {
        clearTimeout(timer);
        resolveListen();
      }
    });
    child.once("error", reject);
  });
  return child;
}

async function waitForNoProbeProcess(home: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const leftovers = psPidsContaining(home).filter((pid) => pidAlive(pid));
    if (leftovers.length === 0) return;
    if (Date.now() > deadline) {
      throw new Error(`probe processes still reference ${home}: ${leftovers.join(",")}`);
    }
    await sleep(25);
  }
}

afterEach(async () => {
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
  for (const ownerProcess of spawnedOwners) {
    try {
      await ownerProcess.killOwner();
    } catch {
      // Already exited.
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
  for (const root of tempRoots) {
    // Kill any late detached candidate owner (or its lock helper) still naming this home.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const leftovers = psPidsContaining(root);
      if (leftovers.length === 0) break;
      for (const pid of leftovers) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await sleep(25);
    }
    await waitForNoProbeProcess(root, 5_000);
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots.length = 0;
  spawnedOwners.clear();
  spawnedChildren.clear();
  cleanupPids.clear();
  cleanupGroups.clear();
});

describe("v2 Phase 4 single ownership and detached startup", () => {
  it(
    "compares OS-released local lock mechanisms and selects one that a child cannot inherit",
    async () => {
      const root = makeTempRoot("argos-v2-lock-");
      const comparison = await owner.runLockMechanismComparison(root, { nativeAddonPath });
      expect(comparison.fcntl.acquired).toBe(true);
      expect(comparison.fcntl.refusedWhileHeld).toBe(true);
      expect(comparison.fcntl.releasedAfterHolderKill).toBe(true);
      expect(comparison.fcntl.inheritedByForkedChild).toBe(false);
      expect(comparison.fcntl.freeWhileChildAlive).toBe(true);
      expect(comparison.fcntl.staleLockFileBlocks).toBe(false);

      expect(comparison.flock.acquired).toBe(true);
      expect(comparison.flock.refusedWhileHeld).toBe(true);
      expect(comparison.flock.releasedAfterHolderKill).toBe(false);
      expect(comparison.flock.inheritedByForkedChild).toBe(true);
      expect(comparison.flock.freeWhileChildAlive).toBe(false);

      expect(comparison.wxLockfile.staleAfterOwnerDeath).toBe(true);
      expect(comparison.unixSocket.stalePathAfterOwnerDeath).toBe(true);
      expect(comparison.unixSocket.connectRefusedAfterOwnerDeath).toBe(true);
      expect(comparison.unixSocket.rebindRefusedUntilUnlink).toBe(true);
      expect(owner.SELECTED_LOCK_MECHANISM).toBe("fcntl");
      console.info(`[v2-phase4] lock comparison ${JSON.stringify(comparison)}`);
    },
    30_000,
  );

  it(
    "acquires the exclusive owner lock before opening SQLite or removing stale endpoint metadata",
    async () => {
      const home = makeHome();
      const paths = owner.ownerPaths(home);
      const stale = await createStaleEndpoint(home);
      const staleMetadata = readFileSync(stale.metadataPath, "utf8");
      const staleToken = readFileSync(paths.tokenPath, "utf8");
      const ownerProcess = spawnBarrierOwner(home);

      await ownerProcess.waitForBarrier("after-lock");
      try {
        expect(existsSync(paths.dbPath)).toBe(false);
        expect(existsSync(stale.socketPath)).toBe(true);
        expect(readFileSync(stale.metadataPath, "utf8")).toBe(staleMetadata);
        expect(readFileSync(paths.tokenPath, "utf8")).toBe(staleToken);
        expect(ledgerEventNames(home)).toEqual(["locked"]);
        expect(existsSync(paths.lockPath)).toBe(true);

        // A competing cold candidate cannot remove metadata, open SQLite or replace the endpoint.
        const loser = spawnOwnerProcess({
          entryPath: ownerEntry,
          args: ["--home", home],
          env: minimalEnv(home),
          cwd: "/tmp",
        });
        spawnedOwners.add(loser);
        cleanupPids.add(Number(loser.child.pid));
        const loserExit = await loser.exited;
        expect(loserExit.code).toBe(0);
        expect(existsSync(paths.dbPath)).toBe(false);
        expect(readFileSync(stale.metadataPath, "utf8")).toBe(staleMetadata);
        expect(existsSync(stale.socketPath)).toBe(true);
        expect(ledgerEventNames(home)).toEqual(["locked"]);
      } finally {
        ownerProcess.releaseBarrier("after-lock");
      }

      await ownerProcess.waitForBarrier("ready");
      ownerProcess.releaseBarrier("ready");
      const readyDetail = ownerProcess.child.pid;
      expect(typeof readyDetail).toBe("number");
      const events = ledgerEventNames(home);
      expect(events[0]).toBe("locked");
      expect(events.indexOf("db_opened")).toBeGreaterThan(0);
      expect(events.indexOf("stale_removed")).toBeGreaterThan(0);
      expect(events.indexOf("listening")).toBeGreaterThan(events.indexOf("db_opened"));
      expect(events.indexOf("ready")).toBeGreaterThan(events.indexOf("listening"));

      expect(existsSync(paths.dbPath)).toBe(true);
      expect((statSync(paths.dbPath).mode & 0o777).toString(8)).toBe("600");
      expect((statSync(paths.lockPath).mode & 0o777).toString(8)).toBe("600");
      expect((statSync(paths.tokenPath).mode & 0o777).toString(8)).toBe("600");
      expect((statSync(paths.metadataPath).mode & 0o777).toString(8)).toBe("600");
      const metadata = JSON.parse(readFileSync(paths.metadataPath, "utf8")) as Record<string, unknown>;
      expect(metadata["pid"]).toBe(ownerProcess.child.pid);
      expect(metadata["protocol"]).toBe(owner.PROTOCOL_MAJOR);
      expect(lstatSync(paths.socketPath).isSocket()).toBe(true);
      expect((lstatSync(paths.socketPath).mode & 0o777).toString(8)).toBe("600");
      expect((statSync(home).mode & 0o777).toString(8)).toBe("700");
      const token = readFileSync(paths.tokenPath, "utf8").trim();
      expect(token).toMatch(/^[0-9a-f]{64}$/u);
      expect(readFileSync(paths.metadataPath, "utf8")).not.toContain(token);
      expect(readFileSync(paths.ledgerPath, "utf8")).not.toContain(token);

      const status = await openCall(home, { op: "status" });
      expect(status.ok).toBe(true);
      if (status.ok) {
        expect(status.response["pid"]).toBe(ownerProcess.child.pid);
        expect(status.response["dbOpened"]).toBe(true);
        expect(status.response["home"]).toBe(home);
        expect(status.response["protocol"]).toBe(owner.PROTOCOL_MAJOR);
      }
      expect(ownerProcess.stderr()).not.toContain(token);
    },
    30_000,
  );

  it(
    "races 20 simultaneous cold clients to exactly one owner and admits distinct and duplicate requests",
    async () => {
      const root = makeTempRoot("argos-v2-cold-");
      const home = join(root, "home");
      const handles: ClientHandle[] = [];
      for (let index = 0; index < 20; index += 1) {
        const logical = index < 15 ? index : index - 15;
        const handle = spawnClientProcess(
          [
            "--home",
            home,
            "--scenario",
            "cold",
            "--ready-barrier",
            "--request-id",
            `req-${String(logical)}`,
            "--payload-json",
            JSON.stringify({ n: logical }),
          ],
          { readyBarrier: true },
        );
        handles.push(handle);
        cleanupPids.add(Number(handle.child.pid));
      }
      await Promise.all(handles.map((handle) => handle.waitMessage((message) => message.stage === "ready")));
      for (const handle of handles) handle.send({ kind: "argos.v2.client", action: "go" });
      const results = await Promise.all(
        handles.map((handle) => handle.waitMessage((message) => message.stage === "result", 60_000)),
      );
      await Promise.all(handles.map((handle) => handle.waitExit(30_000)));
      for (const [index, result] of results.entries()) {
        expect(result["ok"], `client ${String(index)} error`).toBe(true);
      }
      const ownerPids = new Set(results.map((result) => result["ownerPid"]));
      expect(ownerPids.size).toBe(1);
      const ownerPid = [...ownerPids][0];
      expect(typeof ownerPid).toBe("number");
      if (typeof ownerPid === "number") cleanupPids.add(ownerPid);

      const admits = results.map((result) => result["admit"] as Record<string, unknown>);
      const logicalRuns = new Map<number, string>();
      let createdCount = 0;
      for (let index = 0; index < 20; index += 1) {
        const logical = index < 15 ? index : index - 15;
        const admit = admits[index];
        expect(admit).toBeDefined();
        if (admit === undefined) continue;
        const runId = admit["runId"];
        expect(typeof runId).toBe("string");
        if (logicalRuns.has(logical)) {
          expect(runId).toBe(logicalRuns.get(logical));
        } else {
          logicalRuns.set(logical, runId as string);
        }
        if (admit["created"] === true) createdCount += 1;
      }
      expect(logicalRuns.size).toBe(15);
      expect(new Set(logicalRuns.values()).size).toBe(15);
      expect(createdCount).toBe(15);

      const events = ledgerEventNames(home);
      expect(events.filter((event) => event === "locked")).toHaveLength(1);
      expect(events.filter((event) => event === "db_opened")).toHaveLength(1);
      expect(events.filter((event) => event === "listening")).toHaveLength(1);
      const metadata = JSON.parse(readFileSync(owner.ownerPaths(home).metadataPath, "utf8")) as Record<string, unknown>;
      expect(metadata["pid"]).toBe(ownerPid);
      const paths = owner.ownerPaths(home);
      expect((statSync(paths.socketPath).mode & 0o777).toString(8)).toBe("600");
      expect((statSync(home).mode & 0o777).toString(8)).toBe("700");

      const status = await openCall(home, { op: "status" });
      expect(status.ok).toBe(true);
      if (status.ok) {
        expect(status.response["runs"]).toBe(15);
        expect(status.response["receipts"]).toBe(15);
      }

      const firstRun = logicalRuns.get(0);
      expect(firstRun).toBeDefined();
      const conflict = await openCall(home, {
        op: "admit",
        requestId: "req-0",
        payload: { n: 999 },
      });
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.code).toBe("request_conflict");
      const afterConflict = await openCall(home, { op: "status" });
      expect(afterConflict.ok).toBe(true);
      if (afterConflict.ok) {
        expect(afterConflict.response["runs"]).toBe(15);
        expect(afterConflict.response["receipts"]).toBe(15);
      }
    },
    90_000,
  );

  it(
    "joins a slow winner within the 10 s readiness bound and reports daemon_unavailable honestly",
    async () => {
      expect(owner.READINESS_TIMEOUT_MS).toBe(10_000);
      expect(clients.READINESS_TIMEOUT_MS).toBe(10_000);

      const home = makeHome();
      const winner = spawnBarrierOwner(home);
      await winner.waitForBarrier("after-lock");
      const client = spawnClientProcess(["--home", home, "--scenario", "ensure", "--candidate-stage"]);
      cleanupPids.add(Number(client.child.pid));
      await client.waitMessage((message) => message.stage === "candidate_spawned");
      expect(existsSync(owner.ownerPaths(home).dbPath)).toBe(false);
      expect(existsSync(owner.ownerPaths(home).socketPath)).toBe(false);
      expect(ledgerEventNames(home)).toEqual(["locked"]);
      winner.releaseBarrier("after-lock");
      await winner.waitForBarrier("ready");
      winner.releaseBarrier("ready");
      const result = await client.waitMessage((message) => message.stage === "result", 20_000);
      expect(result["ok"]).toBe(true);
      expect(result["ownerPid"]).toBe(winner.child.pid);
      expect(Number(result["elapsedMs"])).toBeLessThan(10_000);
      await client.waitExit();
      expect(ledgerEventNames(home).filter((event) => event === "locked")).toHaveLength(1);

      // Never-publish winner: the client must time out at the bounded 10 s and open no second storage.
      const stalledHome = makeHome();
      const stalled = spawnBarrierOwner(stalledHome);
      await stalled.waitForBarrier("after-lock");
      const stalledClient = spawnClientProcess(["--home", stalledHome, "--scenario", "ensure"]);
      cleanupPids.add(Number(stalledClient.child.pid));
      const startedAt = Date.now();
      const timeoutResult = await stalledClient.waitMessage((message) => message.stage === "result", 20_000);
      const elapsed = Date.now() - startedAt;
      expect(timeoutResult["ok"]).toBe(false);
      expect(timeoutResult["code"]).toBe("daemon_unavailable");
      expect(elapsed).toBeGreaterThanOrEqual(9_000);
      expect(elapsed).toBeLessThan(14_000);
      await stalledClient.waitExit();
      expect(existsSync(owner.ownerPaths(stalledHome).dbPath)).toBe(false);
      expect(ledgerEventNames(stalledHome)).toEqual(["locked"]);
      await stalled.killOwner();
    },
    45_000,
  );

  it(
    "starts detached with disconnected stdio and survives parent exit and client group SIGKILL",
    async () => {
      const home = makeHome();
      const client = spawnClientProcess([
        "--home",
        home,
        "--scenario",
        "exit-after-submit",
        "--request-id",
        "req-exit",
        "--payload-json",
        JSON.stringify({ value: 1 }),
      ]);
      const result = await client.waitMessage((message) => message.stage === "result", 15_000);
      expect(result["ok"]).toBe(true);
      const ownerPid = Number(result["ownerPid"]);
      cleanupPids.add(ownerPid);
      expect(pidAlive(ownerPid)).toBe(true);
      await client.waitExit();
      expect(pidAlive(ownerPid)).toBe(true);
      const metadata = JSON.parse(readFileSync(owner.ownerPaths(home).metadataPath, "utf8")) as Record<string, unknown>;
      expect(metadata["pid"]).toBe(ownerPid);
      const stdio = metadata["stdio"] as Record<string, unknown>;
      expect(stdio["stdin"]).toBe("character");
      expect(stdio["stdout"]).toBe("character");
      expect(stdio["stderr"]).toBe("character");
      const admit = result["admit"] as Record<string, unknown>;
      const runId = admit["runId"];
      expect(typeof runId).toBe("string");
      const fetched = await openCall(home, { op: "getRun", runId });
      expect(fetched.ok).toBe(true);
      if (fetched.ok) {
        const run = fetched.response["run"] as Record<string, unknown>;
        expect(run["runId"]).toBe(runId);
        expect(run["requestId"]).toBe("req-exit");
      }

      // Parent client is killed with its process group; the detached owner is in a different group.
      const holdHome = makeHome();
      const holdClient = spawnClientProcess(
        [
          "--home",
          holdHome,
          "--scenario",
          "hold",
          "--request-id",
          "req-hold",
          "--payload-json",
          JSON.stringify({ value: 2 }),
        ],
        { detached: true },
      );
      const holdResult = await holdClient.waitMessage((message) => message.stage === "result", 15_000);
      expect(holdResult["ok"]).toBe(true);
      const holdOwnerPid = Number(holdResult["ownerPid"]);
      cleanupPids.add(holdOwnerPid);
      const clientPid = holdClient.child.pid;
      expect(typeof clientPid).toBe("number");
      if (typeof clientPid !== "number") return;
      cleanupGroups.add(clientPid);
      const clientGroup = processGroupOf(clientPid);
      const ownerGroup = processGroupOf(holdOwnerPid);
      expect(clientGroup).toBeDefined();
      expect(ownerGroup).toBeDefined();
      expect(ownerGroup).not.toBe(clientGroup);
      try {
        process.kill(-clientPid, "SIGKILL");
      } catch {
        // The client may already have exited; the owner must survive either way.
      }
      await waitForPidDead(clientPid);
      expect(pidAlive(holdOwnerPid)).toBe(true);
      const holdAdmit = holdResult["admit"] as Record<string, unknown>;
      const holdRunId = holdAdmit["runId"];
      const holdFetched = await openCall(holdHome, { op: "getRun", runId: holdRunId });
      expect(holdFetched.ok).toBe(true);
      if (holdFetched.ok) expect((holdFetched.response["run"] as Record<string, unknown>)["runId"]).toBe(holdRunId);
    },
    45_000,
  );

  it(
    "recovers after owner SIGKILL with stale metadata, releases the lock with a live worker child, and reopens storage",
    async () => {
      const home = makeHome();
      const paths = owner.ownerPaths(home);
      const ownerProcess = spawnBarrierOwner(home, ["--spawn-child"]);
      await ownerProcess.waitForBarrier("after-lock");
      ownerProcess.releaseBarrier("after-lock");
      const workerChildDetail = await ownerProcess.waitForBarrier("worker-child");
      expect(workerChildDetail).toBeDefined();
      const childPid = Number(workerChildDetail);
      expect(Number.isInteger(childPid)).toBe(true);
      cleanupPids.add(childPid);
      ownerProcess.releaseBarrier("worker-child");
      await ownerProcess.waitForBarrier("ready");
      ownerProcess.releaseBarrier("ready");
      const ownerPid = Number(ownerProcess.child.pid);
      expect(ownerPid).toBeGreaterThan(0);

      const admitted = await openCall(home, {
        op: "admit",
        requestId: "req-survive",
        payload: { ok: true },
      });
      expect(admitted.ok).toBe(true);
      if (!admitted.ok) return;
      const runId = admitted.response["runId"];
      expect(typeof runId).toBe("string");

      process.kill(ownerPid, "SIGKILL");
      await waitForPidDead(ownerPid);
      expect(pidAlive(childPid)).toBe(true);
      expect(existsSync(paths.socketPath)).toBe(true);
      const staleMetadata = JSON.parse(readFileSync(paths.metadataPath, "utf8")) as Record<string, unknown>;
      expect(staleMetadata["pid"]).toBe(ownerPid);
      const lockFree = await owner.tryOsLock(paths.lockPath, owner.SELECTED_LOCK_MECHANISM, { nativeAddonPath });
      expect(lockFree.ok).toBe(true);
      if (lockFree.ok) expect(lockFree.acquired).toBe(true);

      const restarted = spawnBarrierOwner(home);
      await readyOwner(restarted);
      expect(restarted.child.pid).not.toBe(ownerPid);
      const restartedPid = Number(restarted.child.pid);
      const metadata = JSON.parse(readFileSync(paths.metadataPath, "utf8")) as Record<string, unknown>;
      expect(metadata["pid"]).toBe(restartedPid);
      expect(readFileSync(paths.ledgerPath, "utf8")).not.toContain("stale-token");
      const fetched = await openCall(home, { op: "getRun", runId });
      expect(fetched.ok).toBe(true);
      if (fetched.ok) expect((fetched.response["run"] as Record<string, unknown>)["runId"]).toBe(runId);
      expect(ledgerEventNames(home).filter((event) => event === "locked")).toHaveLength(2);
      expect(pidAlive(childPid)).toBe(true);

      // SIGKILL while paused after lock, before any database or endpoint replacement.
      const earlyHome = makeHome();
      const earlyOwner = spawnBarrierOwner(earlyHome);
      await earlyOwner.waitForBarrier("after-lock");
      const earlyPid = Number(earlyOwner.child.pid);
      process.kill(earlyPid, "SIGKILL");
      await waitForPidDead(earlyPid);
      expect(existsSync(owner.ownerPaths(earlyHome).dbPath)).toBe(false);
      expect(existsSync(owner.ownerPaths(earlyHome).socketPath)).toBe(false);
      const earlyLock = await owner.tryOsLock(owner.ownerPaths(earlyHome).lockPath, owner.SELECTED_LOCK_MECHANISM, { nativeAddonPath });
      expect(earlyLock.ok).toBe(true);
      if (earlyLock.ok) expect(earlyLock.acquired).toBe(true);
    },
    45_000,
  );

  it(
    "holds the lock in the owner itself: killing a spawned helper does not release it and a missing addon fails closed",
    async () => {
      const home = makeHome();
      const paths = owner.ownerPaths(home);
      const ownerProcess = spawnBarrierOwner(home, ["--spawn-child"]);
      await ownerProcess.waitForBarrier("after-lock");
      ownerProcess.releaseBarrier("after-lock");
      const workerChildDetail = await ownerProcess.waitForBarrier("worker-child");
      const childPid = Number(workerChildDetail);
      expect(Number.isInteger(childPid)).toBe(true);
      cleanupPids.add(childPid);
      ownerProcess.releaseBarrier("worker-child");
      await ownerProcess.waitForBarrier("ready");
      ownerProcess.releaseBarrier("ready");
      const ownerPid = Number(ownerProcess.child.pid);
      cleanupPids.add(ownerPid);

      const lockedEntries = ownerLedger(home).filter((entry) => entry["event"] === "locked");
      expect(lockedEntries).toHaveLength(1);
      expect(lockedEntries[0]?.["helperPid"]).toBeNull();
      expect(lockedEntries[0]?.["lockOwnerPid"]).toBe(ownerPid);

      const held = await owner.tryOsLock(paths.lockPath, owner.SELECTED_LOCK_MECHANISM, { nativeAddonPath });
      expect(held.ok).toBe(true);
      if (held.ok) expect(held.acquired).toBe(false);

      // Kill the owner's spawned helper/worker while the owner lives: ownership is unaffected.
      process.kill(childPid, "SIGKILL");
      await waitForPidDead(childPid);
      expect(pidAlive(ownerPid)).toBe(true);
      const stillHeld = await owner.tryOsLock(paths.lockPath, owner.SELECTED_LOCK_MECHANISM, { nativeAddonPath });
      expect(stillHeld.ok).toBe(true);
      if (stillHeld.ok) expect(stillHeld.acquired).toBe(false);

      // A competing cold candidate joins (exits 0 busy) without touching metadata or the ledger.
      const metadataBefore = readFileSync(paths.metadataPath, "utf8");
      const loser = spawnOwnerProcess({
        entryPath: ownerEntry,
        args: ["--home", home],
        env: minimalEnv(home),
        cwd: "/tmp",
      });
      spawnedOwners.add(loser);
      cleanupPids.add(Number(loser.child.pid));
      const loserExit = await loser.exited;
      expect(loserExit.code).toBe(0);
      expect(readFileSync(paths.metadataPath, "utf8")).toBe(metadataBefore);
      expect(ledgerEventNames(home).filter((event) => event === "locked")).toHaveLength(1);

      // Missing/unloadable native addon: fail closed before lock, DB or stale-endpoint replacement.
      const missingHome = makeHome();
      const missingPaths = owner.ownerPaths(missingHome);
      const stale = await createStaleEndpoint(missingHome);
      const staleMetadata = readFileSync(stale.metadataPath, "utf8");
      const noAddonEnv = { ...minimalEnv(missingHome) };
      delete noAddonEnv["ARGOS_V2_PROBE_NATIVE_ADDON"];
      const refused = spawnOwnerProcess({
        entryPath: ownerEntry,
        args: ["--home", missingHome],
        env: noAddonEnv,
        cwd: "/tmp",
      });
      spawnedOwners.add(refused);
      cleanupPids.add(Number(refused.child.pid));
      const refusedExit = await refused.exited;
      expect(refusedExit.code).toBe(2);
      expect(refused.stderr()).toContain("lock_unavailable");
      expect(existsSync(missingPaths.dbPath)).toBe(false);
      expect(existsSync(missingPaths.lockPath)).toBe(false);
      expect(existsSync(missingPaths.ledgerPath)).toBe(false);
      expect(existsSync(stale.socketPath)).toBe(true);
      expect(readFileSync(stale.metadataPath, "utf8")).toBe(staleMetadata);
      await ownerProcess.killOwner();
    },
    45_000,
  );

  it(
    "bounds readiness with one monotonic absolute deadline and rejects a response crossing it",
    async () => {
      const home = makeHome();
      const paths = owner.ownerPaths(home);
      const delayed = await startDelayedHelloServer(paths.socketPath, home, 450);
      try {
        const started = Date.now();
        const result = await clients.ensureDaemon(home, { readinessTimeoutMs: 400 });
        const elapsed = Date.now() - started;
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.code).toBe("daemon_unavailable");
        // The server answers a valid ok hello at 450 ms, after the 400 ms absolute deadline: the
        // client must time out around the deadline, not accept the crossed response or wait 500 ms+
        // for a per-phase timeout or spawn a candidate onto the occupied endpoint.
        expect(elapsed).toBeGreaterThanOrEqual(350);
        expect(elapsed).toBeLessThan(1_000);
        expect(result.waitedMs).toBeLessThan(1_000);
        expect(existsSync(paths.ledgerPath)).toBe(false);
        expect(existsSync(paths.dbPath)).toBe(false);
        expect(existsSync(paths.lockPath)).toBe(false);
      } finally {
        delayed.kill("SIGKILL");
        await new Promise<void>((resolveExit) => delayed.once("exit", () => resolveExit()));
      }
    },
    15_000,
  );

  it(
    "refuses symlinked home tokens in the owner and in client lookups",
    async () => {
      // Owner refuses a symlinked token before opening SQLite or replacing it.
      const ownerHome = makeHome();
      const ownerPaths = owner.ownerPaths(ownerHome);
      const tokenValue = "a".repeat(64);
      const tokenTarget = join(ownerHome, "token-target");
      writeFileSync(tokenTarget, `${tokenValue}\n`, { mode: 0o600 });
      symlinkSync(tokenTarget, ownerPaths.tokenPath);
      const refusedOwner = spawnOwnerProcess({
        entryPath: ownerEntry,
        args: ["--home", ownerHome],
        env: minimalEnv(ownerHome),
        cwd: "/tmp",
      });
      spawnedOwners.add(refusedOwner);
      cleanupPids.add(Number(refusedOwner.child.pid));
      const refusedExit = await refusedOwner.exited;
      expect(refusedExit.code).toBe(2);
      expect(refusedOwner.stderr()).toContain("token_invalid");
      expect(existsSync(ownerPaths.dbPath)).toBe(false);
      expect(lstatSync(ownerPaths.tokenPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(tokenTarget, "utf8")).toBe(`${tokenValue}\n`);

      // A dangling token symlink is also refused instead of replaced with a fresh token.
      const danglingHome = makeHome();
      const danglingPaths = owner.ownerPaths(danglingHome);
      symlinkSync(join(danglingHome, "missing-token-target"), danglingPaths.tokenPath);
      const refusedDangling = spawnOwnerProcess({
        entryPath: ownerEntry,
        args: ["--home", danglingHome],
        env: minimalEnv(danglingHome),
        cwd: "/tmp",
      });
      spawnedOwners.add(refusedDangling);
      cleanupPids.add(Number(refusedDangling.child.pid));
      const danglingExit = await refusedDangling.exited;
      expect(danglingExit.code).toBe(2);
      expect(refusedDangling.stderr()).toContain("token_invalid");
      expect(lstatSync(danglingPaths.tokenPath).isSymbolicLink()).toBe(true);
      expect(existsSync(danglingPaths.dbPath)).toBe(false);

      // A running owner stays healthy while both clients refuse a token path that becomes a symlink.
      const home = makeHome();
      const paths = owner.ownerPaths(home);
      const ownerProcess = spawnBarrierOwner(home);
      await readyOwner(ownerProcess);
      const token = readFileSync(paths.tokenPath, "utf8").trim();
      const tokenCopy = join(home, "token-copy");
      writeFileSync(tokenCopy, `${token}\n`, { mode: 0o600 });
      unlinkSync(paths.tokenPath);
      symlinkSync(tokenCopy, paths.tokenPath);
      const ledgerBefore = readFileSync(paths.ledgerPath, "utf8");
      const metadataBefore = readFileSync(paths.metadataPath, "utf8");
      const refusedCall = await openCall(home, { op: "status" });
      expect(refusedCall.ok).toBe(false);
      if (!refusedCall.ok) expect(refusedCall.code).toBe("token_invalid");
      const refusedEnsure = await clients.ensureDaemon(home, { readinessTimeoutMs: 1_000 });
      expect(refusedEnsure.ok).toBe(false);
      if (!refusedEnsure.ok) expect(refusedEnsure.code).toBe("token_invalid");
      expect(readFileSync(paths.ledgerPath, "utf8")).toBe(ledgerBefore);
      expect(readFileSync(paths.metadataPath, "utf8")).toBe(metadataBefore);
      expect(ledgerEventNames(home).filter((event) => event === "locked")).toHaveLength(1);
      unlinkSync(paths.tokenPath);
      writeFileSync(paths.tokenPath, `${token}\n`, { mode: 0o600 });
      const healthy = await openCall(home, { op: "status" });
      expect(healthy.ok).toBe(true);
      await ownerProcess.killOwner();
    },
    30_000,
  );

  it(
    "bounds overlong socket paths, enforces a private home-bound handshake, and never leaks the token",
    async () => {
      const maxBytes = owner.maxSocketPathBytes();
      expect(maxBytes).toBe(process.platform === "darwin" ? 103 : 107);
      const root = makeTempRoot("argos-v2-path-");
      const rootPrefix = root;

      // Overlong socket path: refused before lock, database or stale metadata replacement.
      const overlongHome = join(rootPrefix, "o".repeat(200));
      mkdirSync(overlongHome, { mode: 0o700 });
      const overlongPaths = owner.ownerPaths(realpathSync(overlongHome));
      expect(Buffer.byteLength(overlongPaths.socketPath, "utf8")).toBeGreaterThan(owner.maxSocketPathBytes());
      const staleMeta = `${JSON.stringify({ pid: 123_456, stale: true })}\n`;
      writeFileSync(overlongPaths.metadataPath, staleMeta, { mode: 0o600 });
      const refused = spawnOwnerProcess({ entryPath: ownerEntry, args: ["--home", overlongHome], env: minimalEnv(overlongHome), cwd: "/tmp" });
      spawnedOwners.add(refused);
      cleanupPids.add(Number(refused.child.pid));
      const refusedExit = await refused.exited;
      expect(refusedExit.code).toBe(2);
      expect(refused.stderr()).toContain("socket_path_too_long");
      expect(existsSync(overlongPaths.dbPath)).toBe(false);
      expect(existsSync(overlongPaths.ledgerPath)).toBe(false);
      expect(readFileSync(overlongPaths.metadataPath, "utf8")).toBe(staleMeta);
      const refusedClient = await clients.ensureDaemon(realpathSync(overlongHome), { readinessTimeoutMs: 500 });
      expect(refusedClient.ok).toBe(false);
      if (!refusedClient.ok) expect(refusedClient.code).toBe("socket_path_too_long");

      // Exact-limit boundary succeeds.
      const targetHomeLength = maxBytes - Buffer.byteLength("/owner.sock", "utf8");
      const baseLength = Buffer.byteLength(rootPrefix, "utf8");
      const padLength = targetHomeLength - baseLength - 1;
      expect(padLength).toBeGreaterThan(0);
      let exactHome = rootPrefix;
      let remaining = padLength;
      while (remaining > 0) {
        const segmentLength = Math.min(remaining, 60, 255);
        exactHome = join(exactHome, "b".repeat(segmentLength));
        remaining -= segmentLength + 1;
      }
      // Adjust if separator accounting left us off by a few bytes; create exact-depth path if needed.
      if (Buffer.byteLength(join(exactHome, "owner.sock"), "utf8") !== maxBytes) {
        exactHome = rootPrefix;
        const oneShotLength = targetHomeLength - baseLength - 1;
        if (oneShotLength > 0 && oneShotLength <= 255) {
          exactHome = join(rootPrefix, "c".repeat(oneShotLength));
        }
        const currentSocketLength = Buffer.byteLength(join(exactHome, "owner.sock"), "utf8");
        if (currentSocketLength !== maxBytes) {
          const delta = maxBytes - currentSocketLength;
          const parentName = exactHome.slice(0, exactHome.lastIndexOf("/"));
          const segmentName = exactHome.slice(exactHome.lastIndexOf("/") + 1);
          if (delta > 0 && segmentName.length + delta <= 255) {
            exactHome = join(parentName, `${segmentName}${"d".repeat(delta)}`);
          }
        }
      }
      mkdirSync(exactHome, { recursive: true, mode: 0o700 });
      exactHome = realpathSync(exactHome);
      expect(Buffer.byteLength(join(exactHome, "owner.sock"), "utf8")).toBe(maxBytes);
      const exactOwner = spawnBarrierOwner(exactHome);
      await readyOwner(exactOwner);
      const exactStatus = await openCall(exactHome, { op: "status" });
      expect(exactStatus.ok).toBe(true);
      await exactOwner.killOwner();

      // Private socket, home-bound handshake, token secrecy and no competing spawn on refusal.
      const home = makeHome();
      const paths = owner.ownerPaths(home);
      const ownerProcess = spawnBarrierOwner(home);
      await readyOwner(ownerProcess);
      expect((statSync(home).mode & 0o777).toString(8)).toBe("700");
      expect((lstatSync(paths.socketPath).mode & 0o777).toString(8)).toBe("600");
      expect(lstatSync(paths.socketPath).isSocket()).toBe(true);
      expect((statSync(paths.tokenPath).mode & 0o777).toString(8)).toBe("600");
      expect((statSync(paths.metadataPath).mode & 0o777).toString(8)).toBe("600");
      const token = readFileSync(paths.tokenPath, "utf8").trim();
      expect(token).toMatch(/^[0-9a-f]{64}$/u);
      const metadataBefore = readFileSync(paths.metadataPath, "utf8");
      const ledgerBefore = readFileSync(paths.ledgerPath, "utf8");
      expect(metadataBefore).not.toContain(token);
      expect(ledgerBefore).not.toContain(token);
      expect(ownerProcess.stderr()).not.toContain(token);

      const good = await openCall(home, { op: "status" });
      expect(good.ok).toBe(true);

      const wrongToken = await openCall(home, { op: "status" }, { tokenOverride: "0".repeat(64) });
      expect(wrongToken.ok).toBe(false);
      if (!wrongToken.ok) expect(wrongToken.code).toBe("unauthorized");

      const wrongHome = await openCall(home, { op: "status" }, { homeIdentityOverride: "/tmp/argos-v2-other-home" });
      expect(wrongHome.ok).toBe(false);
      if (!wrongHome.ok) expect(wrongHome.code).toBe("home_mismatch");

      const wrongProtocol = await openCall(home, { op: "status" }, { protocolOverride: owner.PROTOCOL_MAJOR + 1 });
      expect(wrongProtocol.ok).toBe(false);
      if (!wrongProtocol.ok) expect(wrongProtocol.code).toBe("protocol_incompatible");

      const ensuredWrongToken = await clients.ensureDaemon(home, { tokenOverride: "f".repeat(64), readinessTimeoutMs: 500 });
      expect(ensuredWrongToken.ok).toBe(false);
      if (!ensuredWrongToken.ok) expect(ensuredWrongToken.code).toBe("unauthorized");
      const ensuredWrongHome = await clients.ensureDaemon(home, {
        homeIdentityOverride: "/tmp/argos-v2-other-home",
        readinessTimeoutMs: 500,
      });
      expect(ensuredWrongHome.ok).toBe(false);
      if (!ensuredWrongHome.ok) expect(ensuredWrongHome.code).toBe("home_mismatch");
      const ensuredWrongProtocol = await clients.ensureDaemon(home, {
        protocolOverride: owner.PROTOCOL_MAJOR + 1,
        readinessTimeoutMs: 500,
      });
      expect(ensuredWrongProtocol.ok).toBe(false);
      if (!ensuredWrongProtocol.ok) expect(ensuredWrongProtocol.code).toBe("protocol_incompatible");

      // Refusals never permit a competing owner or endpoint replacement.
      expect(ledgerEventNames(home).filter((event) => event === "locked")).toHaveLength(1);
      expect(readFileSync(paths.metadataPath, "utf8")).toBe(metadataBefore);
      expect(readFileSync(paths.ledgerPath, "utf8")).toBe(ledgerBefore);
      const healthy = await openCall(home, { op: "status" });
      expect(healthy.ok).toBe(true);
      if (healthy.ok) expect(healthy.response["pid"]).toBe(ownerProcess.child.pid);
      expect(ownerProcess.stderr()).not.toContain(token);
    },
    45_000,
  );
});
