/**
 * Argos v2 Phase 4 E2E-only owner probe: OS-released exclusive home lock, private Unix socket,
 * home-bound handshake, SQLite ownership and detached startup support.
 *
 * This file is self-contained (no relative imports) so Node 26 can execute it directly as a child
 * process. It is a feasibility probe, not production code. Ownership uses an OS-released fcntl
 * record lock held directly by the owner process through the E2E-only native addon compiled from
 * `native.c` (no helper process, no Python dependency): the kernel releases it when the owner
 * exits and FD_CLOEXEC/Mark prevents any spawned child from inheriting it. No v1 state, real
 * credential or project is touched.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server, type Socket } from "node:net";
import { constants as osConstants } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export const PROTOCOL_MAJOR = 1;
export const OWNER_PROBE_VERSION = 1;
export const MAX_FRAME_BYTES = 1024 * 1024;
export const READINESS_TIMEOUT_MS = 10_000;
export const IDLE_EXIT_MS = 5 * 60 * 1000;
export const OWNER_SOCKET_FILE = "owner.sock";
export const OWNER_TOKEN_FILE = "token";
export const OWNER_METADATA_FILE = "owner.json";
export const OWNER_LOCK_FILE = "owner.lock";
export const OWNER_LEDGER_FILE = "owner-ledger.jsonl";
export const OWNER_DB_FILE = "v2.sqlite";
export const SELECTED_LOCK_MECHANISM = "fcntl" as const;

export type LockMechanism = "fcntl" | "flock";

export interface OwnerPaths {
  readonly home: string;
  readonly socketPath: string;
  readonly tokenPath: string;
  readonly metadataPath: string;
  readonly lockPath: string;
  readonly ledgerPath: string;
  readonly dbPath: string;
}

export interface ProbeErrorInfo {
  readonly code: string;
  readonly message: string;
}

export class OwnerProbeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "OwnerProbeError";
    this.code = code;
  }
}

export function ownerPaths(home: string): OwnerPaths {
  const base = resolve(home);
  return {
    home: base,
    socketPath: join(base, OWNER_SOCKET_FILE),
    tokenPath: join(base, OWNER_TOKEN_FILE),
    metadataPath: join(base, OWNER_METADATA_FILE),
    lockPath: join(base, OWNER_LOCK_FILE),
    ledgerPath: join(base, OWNER_LEDGER_FILE),
    dbPath: join(base, OWNER_DB_FILE),
  };
}

export function maxSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === "darwin" ? 103 : 107;
}

export type PathCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string };

export function validateSocketPath(socketPath: string, platform: NodeJS.Platform = process.platform): PathCheck {
  const length = Buffer.byteLength(socketPath, "utf8");
  const limit = maxSocketPathBytes(platform);
  if (length > limit) {
    return {
      ok: false,
      code: "socket_path_too_long",
      message: `socket path is ${String(length)} bytes; the platform limit is ${String(limit)} bytes`,
    };
  }
  return { ok: true };
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function helperEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
  };
}

interface NativeLockAddon {
  lockFcntl(fd: number): number;
  unlockFcntl(fd: number): number;
  lockFlock(fd: number): number;
  unlockFlock(fd: number): number;
}

function nativeAddonPathFrom(options: { readonly nativeAddonPath?: string } = {}): string | undefined {
  const raw = options.nativeAddonPath ?? process.env["ARGOS_V2_PROBE_NATIVE_ADDON"];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function loadNativeLockAddon(path: string): NativeLockAddon {
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new OwnerProbeError("lock_unavailable", `the native lock addon is unavailable: ${path}`);
  }
  try {
    const require = createRequire(import.meta.url);
    const loaded = require(path) as Partial<NativeLockAddon>;
    for (const key of ["lockFcntl", "unlockFcntl", "lockFlock", "unlockFlock"] as const) {
      if (typeof loaded[key] !== "function") {
        throw new Error(`native lock addon is missing ${key}`);
      }
    }
    return loaded as NativeLockAddon;
  } catch (error) {
    throw new OwnerProbeError(
      "lock_unavailable",
      `the native lock addon failed to load: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`,
    );
  }
}

function lockErrnoCode(errno: number): string {
  if (errno === (osConstants.errno.EAGAIN ?? 11) || errno === (osConstants.errno.EWOULDBLOCK ?? 11)) return "EAGAIN";
  if (errno === (osConstants.errno.EACCES ?? 13)) return "EACCES";
  return `ERRNO:${String(errno)}`;
}

function isBusyErrno(errno: number): boolean {
  return (
    errno === (osConstants.errno.EAGAIN ?? 11) ||
    errno === (osConstants.errno.EWOULDBLOCK ?? 11) ||
    errno === (osConstants.errno.EACCES ?? 13)
  );
}

const LOCK_HOLDER_NODE_SCRIPT = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const addon = require(process.env["ARGOS_V2_PROBE_NATIVE_ADDON"]);
const path = process.argv[1];
const mode = process.argv[2];
const withChild = process.argv[3] === "child";
const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
const errno = mode === "fcntl" ? addon.lockFcntl(fd) : addon.lockFlock(fd);
if (errno !== 0) {
  console.log(JSON.stringify({ acquired: false, code: String(errno) }));
  process.exit(0);
}
let childPid;
if (withChild) {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: ["ignore", "ignore", "ignore", fd],
  });
  child.unref();
  childPid = child.pid;
}
console.log(JSON.stringify({ acquired: true, pid: process.pid, ...(childPid === undefined ? {} : { childPid }) }));
setInterval(() => {}, 1000);
`;

const LOCK_ATTEMPT_NODE_SCRIPT = `
const fs = require("node:fs");
const addon = require(process.env["ARGOS_V2_PROBE_NATIVE_ADDON"]);
const path = process.argv[1];
const mode = process.argv[2];
let fd;
try {
  fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
} catch (error) {
  console.log(JSON.stringify({ acquired: false, code: String(error && error.code) }));
  process.exit(0);
}
const errno = mode === "fcntl" ? addon.lockFcntl(fd) : addon.lockFlock(fd);
console.log(JSON.stringify({ acquired: errno === 0, ...(errno === 0 ? { pid: process.pid } : { code: String(errno) }) }));
try { fs.closeSync(fd); } catch {}
`;

interface LockHelperInfo {
  readonly acquired: boolean;
  readonly pid?: number;
  readonly childPid?: number;
  readonly code?: string;
}

function parseLockLine(line: string): LockHelperInfo | null {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (typeof parsed["acquired"] !== "boolean") return null;
    return {
      acquired: parsed["acquired"],
      ...(typeof parsed["pid"] === "number" ? { pid: parsed["pid"] } : {}),
      ...(typeof parsed["childPid"] === "number" ? { childPid: parsed["childPid"] } : {}),
      ...(typeof parsed["code"] === "string" ? { code: parsed["code"] } : {}),
    };
  } catch {
    return null;
  }
}

function readLine(child: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolveLine, reject) => {
    let buffer = "";
    let settled = false;
    const finish = (error: Error | null, line?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      if (error !== null) reject(error);
      else resolveLine(line ?? "");
    };
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString("utf8");
      const index = buffer.indexOf("\n");
      if (index >= 0) finish(null, buffer.slice(0, index));
    };
    const timer = setTimeout(() => finish(new Error("lock helper did not answer in time")), timeoutMs);
    child.stdout?.on("data", onData);
    child.once("error", (error) => finish(error));
    child.once("exit", (code, signal) => {
      const index = buffer.indexOf("\n");
      if (index >= 0) finish(null, buffer.slice(0, index));
      else finish(new Error(`lock helper exited before answering (${String(code)}/${String(signal)})`));
    });
  });
}

export interface LockAcquisition {
  readonly acquired: boolean;
  readonly mechanism: LockMechanism;
  readonly pid?: number;
  readonly busy?: boolean;
  readonly code?: string;
  readonly message?: string;
  release(): Promise<void>;
}

export async function acquireExclusiveLock(
  lockPath: string,
  mechanism: LockMechanism = SELECTED_LOCK_MECHANISM,
  options: { readonly nativeAddonPath?: string; readonly timeoutMs?: number } = {},
): Promise<LockAcquisition> {
  const noopRelease = async (): Promise<void> => {};
  const addonPath = nativeAddonPathFrom(options);
  if (addonPath === undefined) {
    return {
      acquired: false,
      mechanism,
      code: "lock_unavailable",
      message: "the native lock addon path is required (ARGOS_V2_PROBE_NATIVE_ADDON)",
      release: noopRelease,
    };
  }
  let addon: NativeLockAddon;
  try {
    addon = loadNativeLockAddon(addonPath);
  } catch (error) {
    return {
      acquired: false,
      mechanism,
      code: error instanceof OwnerProbeError ? error.code : "lock_unavailable",
      message: error instanceof Error ? error.message : "native lock addon failed",
      release: noopRelease,
    };
  }
  let fd: number;
  try {
    fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT, 0o600);
    fchmodSync(fd, 0o600);
  } catch (error) {
    return {
      acquired: false,
      mechanism,
      code: "lock_unavailable",
      message: `could not open the home lock file: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`,
      release: noopRelease,
    };
  }
  const errno = mechanism === "fcntl" ? addon.lockFcntl(fd) : addon.lockFlock(fd);
  if (errno !== 0) {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    if (isBusyErrno(errno)) {
      return {
        acquired: false,
        mechanism,
        busy: true,
        code: "owner_locked",
        message: `the home lock is held (${lockErrnoCode(errno)})`,
        release: noopRelease,
      };
    }
    return {
      acquired: false,
      mechanism,
      code: "lock_unavailable",
      message: `native ${mechanism} lock failed (${lockErrnoCode(errno)})`,
      release: noopRelease,
    };
  }
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    try {
      if (mechanism === "fcntl") addon.unlockFcntl(fd);
      else addon.unlockFlock(fd);
    } catch {
      // Closing the descriptor releases it regardless.
    }
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
  };
  return {
    acquired: true,
    mechanism,
    pid: process.pid,
    release,
  };
}

export interface TryLockResult {
  readonly ok: boolean;
  readonly acquired?: boolean;
  readonly code?: string;
  readonly message?: string;
}

export async function tryOsLock(
  lockPath: string,
  mechanism: LockMechanism = SELECTED_LOCK_MECHANISM,
  options: { readonly nativeAddonPath?: string } = {},
): Promise<TryLockResult> {
  const addonPath = nativeAddonPathFrom(options);
  if (addonPath === undefined) {
    return { ok: false, code: "lock_unavailable", message: "the native lock addon path is required" };
  }
  const result = spawnSync(process.execPath, ["-e", LOCK_ATTEMPT_NODE_SCRIPT, lockPath, mechanism], {
    env: { ...helperEnv(), ARGOS_V2_PROBE_NATIVE_ADDON: addonPath },
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined) {
    return { ok: false, code: "lock_unavailable", message: result.error.message };
  }
  const line = (result.stdout ?? "").trim().split("\n")[0] ?? "";
  const info = parseLockLine(line);
  if (info === null) {
    return {
      ok: false,
      code: "lock_unavailable",
      message: `lock contender failed: ${(result.stderr ?? "").trim().slice(0, 200)}`,
    };
  }
  return { ok: true, acquired: info.acquired };
}

interface PersistentLockHolder {
  readonly pid: number;
  readonly childPid?: number;
  readonly child: ChildProcess;
  kill(): Promise<void>;
}

async function spawnPersistentLockHolder(
  lockPath: string,
  mechanism: LockMechanism,
  addonPath: string,
  withChild: boolean,
): Promise<PersistentLockHolder> {
  const args = ["-e", LOCK_HOLDER_NODE_SCRIPT, lockPath, mechanism, ...(withChild ? ["child"] : [])];
  const child = spawn(process.execPath, args, {
    env: { ...helperEnv(), ARGOS_V2_PROBE_NATIVE_ADDON: addonPath },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 1024) stderr += chunk.toString("utf8").slice(0, 1024 - stderr.length);
  });
  let line: string;
  try {
    line = await readLine(child, 5_000);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "lock holder failed"}; stderr: ${stderr}`);
  }
  const info = parseLockLine(line);
  if (info === null || !info.acquired || info.pid === undefined) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    throw new Error(`could not hold ${mechanism} lock${stderr === "" ? "" : `: ${stderr.trim()}`}`);
  }
  let killed = false;
  return {
    pid: info.pid,
    ...(info.childPid !== undefined ? { childPid: info.childPid } : {}),
    child,
    async kill() {
      if (killed) return;
      killed = true;
      try {
        process.kill(info.pid as number, "SIGKILL");
      } catch {
        // Already gone.
      }
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null || child.signalCode !== null) resolveExit();
        else child.once("exit", () => resolveExit());
      });
    },
  };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

async function waitPidDead(pid: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!pidAlive(pid)) return;
    if (Date.now() > deadline) throw new Error(`child process ${String(pid)} survived`);
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
  }
}

export interface LockMechanismResult {
  readonly acquired: boolean;
  readonly refusedWhileHeld: boolean;
  readonly releasedAfterHolderKill: boolean;
  readonly inheritedByForkedChild: boolean;
  readonly freeWhileChildAlive: boolean;
  readonly releasedAfterChildKill: boolean;
  readonly staleLockFileBlocks: boolean;
}

export interface LockComparison {
  readonly fcntl: LockMechanismResult;
  readonly flock: LockMechanismResult;
  readonly wxLockfile: { readonly staleAfterOwnerDeath: boolean };
  readonly unixSocket: {
    readonly stalePathAfterOwnerDeath: boolean;
    readonly connectRefusedAfterOwnerDeath: boolean;
    readonly rebindRefusedUntilUnlink: boolean;
  };
}

async function compareFcntlFamily(workDir: string, addonPath: string, mechanism: LockMechanism): Promise<LockMechanismResult> {
  const lockPath = join(workDir, `compare-${mechanism}.lock`);
  const holder = await spawnPersistentLockHolder(lockPath, mechanism, addonPath, true);
  try {
    const lockHeld = await tryOsLock(lockPath, mechanism, { nativeAddonPath: addonPath });
    if (!lockHeld.ok) throw new Error(lockHeld.message ?? "tryOsLock failed");
    const refusedWhileHeld = lockHeld.acquired === false;
    const childPid = holder.childPid;
    if (childPid === undefined) throw new Error("lock helper did not spawn an inherited-fd child");
    await holder.kill();
    const whileChild = await tryOsLock(lockPath, mechanism, { nativeAddonPath: addonPath });
    const freeWhileChildAlive = whileChild.ok && whileChild.acquired === true;
    const releasedAfterHolderKill = freeWhileChildAlive;
    const inheritedByForkedChild = !freeWhileChildAlive;
    killPid(childPid);
    await waitPidDead(childPid);
    const afterChild = await tryOsLock(lockPath, mechanism, { nativeAddonPath: addonPath });
    const releasedAfterChildKill = afterChild.ok && afterChild.acquired === true;
    return {
      acquired: true,
      refusedWhileHeld,
      releasedAfterHolderKill,
      inheritedByForkedChild,
      freeWhileChildAlive,
      releasedAfterChildKill,
      staleLockFileBlocks: !freeWhileChildAlive,
    };
  } finally {
    await holder.kill();
    if (holder.childPid !== undefined) killPid(holder.childPid);
  }
}

async function compareWxLockfile(workDir: string): Promise<{ readonly staleAfterOwnerDeath: boolean }> {
  const workerPath = join(workDir, "wx-holder.cjs");
  const lockPath = join(workDir, "wx.lock");
  writeFileSync(
    workerPath,
    "const fs=require('node:fs');fs.openSync(process.argv[2],'wx',0o600);console.log('locked');setInterval(()=>{},1000);\n",
    { mode: 0o600 },
  );
  const child = spawn(process.execPath, [workerPath, lockPath], { stdio: ["ignore", "pipe", "ignore"] });
  await readLine(child, 5_000);
  child.kill("SIGKILL");
  await new Promise<void>((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) resolveExit();
    else child.once("exit", () => resolveExit());
  });
  let stale = false;
  try {
    // Use a normal open with O_EXCL semantics through writeFileSync's wx flag.
    writeFileSync(lockPath, "again", { flag: "wx", mode: 0o600 });
  } catch (error) {
    stale = (error as NodeJS.ErrnoException).code === "EEXIST";
  }
  try {
    unlinkSync(lockPath);
  } catch {
    // Already gone.
  }
  return { staleAfterOwnerDeath: stale };
}

async function compareUnixSocket(workDir: string): Promise<LockComparison["unixSocket"]> {
  const socketPath = join(workDir, "compare.sock");
  const workerPath = join(workDir, "socket-holder.cjs");
  writeFileSync(
    workerPath,
    [
      "const net=require('node:net');",
      "const server=net.createServer();",
      "server.listen(process.argv[2],()=>{console.log('listening');});",
      "setInterval(()=>{},1000);",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const child = spawn(process.execPath, [workerPath, socketPath], { stdio: ["ignore", "pipe", "ignore"] });
  await readLine(child, 5_000);
  child.kill("SIGKILL");
  await new Promise<void>((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) resolveExit();
    else child.once("exit", () => resolveExit());
  });
  const stalePathAfterOwnerDeath = existsSync(socketPath);
  const connectRefused = await new Promise<boolean>((resolveConnect) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      resolveConnect(value);
    };
    import("node:net").then((netModule) => {
      const socket = netModule.connect(socketPath);
      socket.once("connect", () => {
        socket.destroy();
        finish(false);
      });
      socket.once("error", () => finish(true));
      socket.setTimeout(1_000, () => {
        socket.destroy();
        finish(true);
      });
    });
  });
  const rebind = await new Promise<{ readonly ok: boolean; readonly code?: string }>((resolveBind) => {
    let settled = false;
    const server = createServer();
    const finish = (ok: boolean, code?: string): void => {
      if (settled) return;
      settled = true;
      if (ok) server.close(() => resolveBind({ ok }));
      else resolveBind({ ok, ...(code !== undefined ? { code } : {}) });
    };
    server.once("error", (error) => finish(false, (error as NodeJS.ErrnoException).code));
    server.listen(socketPath, () => finish(true));
    setTimeout(() => finish(false, "ETIMEDOUT"), 1_000);
  });
  try {
    unlinkSync(socketPath);
  } catch {
    // Already gone.
  }
  return {
    stalePathAfterOwnerDeath,
    connectRefusedAfterOwnerDeath: connectRefused,
    rebindRefusedUntilUnlink: !rebind.ok && rebind.code === "EADDRINUSE",
  };
}

export async function runLockMechanismComparison(
  workDir: string,
  options: { readonly nativeAddonPath?: string } = {},
): Promise<LockComparison> {
  const addonPath = nativeAddonPathFrom(options);
  if (addonPath === undefined) throw new Error("the native lock addon path is required");
  const fcntl = await compareFcntlFamily(workDir, addonPath, "fcntl");
  const flock = await compareFcntlFamily(workDir, addonPath, "flock");
  const wxLockfile = await compareWxLockfile(workDir);
  const unixSocket = await compareUnixSocket(workDir);
  return { fcntl, flock, wxLockfile, unixSocket };
}

// ------------------------------------------------------------------ owner barrier client and startup

export interface OwnerBarrierClient {
  arrive(name: string, detail?: string): Promise<void>;
}

const BARRIER_MESSAGE_KIND = "argos.v2.barrier";
const RELEASE_MESSAGE_KIND = "argos.v2.barrier.release";

export function createOwnerBarrierClient(): OwnerBarrierClient {
  const pending = new Map<string, () => void>();
  process.on("message", (message: unknown) => {
    if (message === null || typeof message !== "object") return;
    const record = message as Record<string, unknown>;
    if (record["kind"] !== RELEASE_MESSAGE_KIND || typeof record["name"] !== "string") return;
    const resolveRelease = pending.get(record["name"]);
    if (resolveRelease !== undefined) {
      pending.delete(record["name"]);
      resolveRelease();
    }
  });
  return {
    arrive: async (name, detail) => {
      if (typeof process.send !== "function") {
        throw new OwnerProbeError("barrier_unavailable", "owner barrier requires an IPC channel");
      }
      await new Promise<void>((resolveArrive) => {
        pending.set(name, resolveArrive);
        process.send?.({
          kind: BARRIER_MESSAGE_KIND,
          name,
          ...(detail === undefined ? {} : { detail }),
        });
      });
    },
  };
}

function descriptorKind(fd: number): string {
  try {
    const stat = fstatSync(fd);
    if (stat.isCharacterDevice()) return "character";
    if (stat.isFIFO()) return "fifo";
    if (stat.isSocket()) return "socket";
    if (stat.isFile()) return "file";
    return "other";
  } catch {
    return "unknown";
  }
}

function ensureHome(home: string): { readonly realHome: string; readonly paths: OwnerPaths } {
  if (!isAbsolute(home) || home.includes("\0")) {
    throw new OwnerProbeError("home_invalid", "the v2 home must be an absolute NUL-free path");
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = lstatSync(home);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new OwnerProbeError("home_invalid", "the v2 home must be a real directory, not a symlink");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && stat.uid !== uid) {
    throw new OwnerProbeError("home_not_owned", "the v2 home is not owned by the current user");
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new OwnerProbeError("home_permissions", "the v2 home must not be accessible to group or others");
  }
  const realHome = realpathSync(home);
  return { realHome, paths: ownerPaths(realHome) };
}

function ledger(paths: OwnerPaths, event: string, extra: Record<string, unknown> = {}): void {
  if (!existsSync(paths.ledgerPath)) {
    writeFileSync(paths.ledgerPath, "", { mode: 0o600 });
    chmodSync(paths.ledgerPath, 0o600);
  }
  appendFileSync(paths.ledgerPath, `${JSON.stringify({ event, pid: process.pid, at: Date.now(), ...extra })}\n`);
}

function ensureToken(paths: OwnerPaths): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  let existingStat: Stats | undefined;
  try {
    existingStat = lstatSync(paths.tokenPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new OwnerProbeError("token_invalid", `the home token could not be inspected (${code ?? "error"})`);
    }
  }
  if (existingStat !== undefined) {
    const stat = existingStat;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new OwnerProbeError("token_invalid", "the home token must be a regular file, not a symlink");
    }
    if (uid !== undefined && stat.uid !== uid) {
      throw new OwnerProbeError("token_not_owned", "the home token is not owned by the current user");
    }
    if ((stat.mode & 0o777) !== 0o600) chmodSync(paths.tokenPath, 0o600);
    const existing = readFileSync(paths.tokenPath, "utf8").trim();
    if (/^[0-9a-f]{64}$/u.test(existing)) return existing;
  }
  const token = randomBytes(32).toString("hex");
  const temporary = `${paths.tokenPath}.argos-tmp-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  writeFileSync(temporary, `${token}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, paths.tokenPath);
  chmodSync(paths.tokenPath, 0o600);
  return token;
}

function removeStaleEndpoint(paths: OwnerPaths): string[] {
  const removed: string[] = [];
  if (existsSync(paths.socketPath)) {
    const stat = lstatSync(paths.socketPath);
    if (stat.isSymbolicLink() || !stat.isSocket()) {
      throw new OwnerProbeError("invalid_endpoint", "the endpoint path exists but is not a Unix socket");
    }
    unlinkSync(paths.socketPath);
    removed.push("socket");
  }
  if (existsSync(paths.metadataPath)) {
    const stat = lstatSync(paths.metadataPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new OwnerProbeError("invalid_endpoint", "the endpoint metadata exists but is not a regular file");
    }
    unlinkSync(paths.metadataPath);
    removed.push("metadata");
  }
  return removed;
}

function canonicalize(value: unknown): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "string") return JSON.stringify(value);
  if (kind === "number") {
    if (!Number.isFinite(value as number)) throw new OwnerProbeError("invalid_request", "payload contains a non-finite number");
    return JSON.stringify(value);
  }
  if (kind === "boolean") return value === true ? "true" : "false";
  if (kind === "object") {
    if (Array.isArray(value)) return `[${value.map((entry) => canonicalize(entry)).join(",")}]`;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .map((key) => {
        const entry = record[key];
        if (entry === undefined || typeof entry === "function") {
          throw new OwnerProbeError("invalid_request", "payload is not finite JSON");
        }
        return `${JSON.stringify(key)}:${canonicalize(entry)}`;
      })
      .join(",")}}`;
  }
  throw new OwnerProbeError("invalid_request", "payload is not finite JSON");
}

function encodeFrame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (payload.length > MAX_FRAME_BYTES) {
    const fallback = Buffer.from(JSON.stringify({ ok: false, error: { code: "frame_too_large", message: "response exceeds the frame cap" } }), "utf8");
    const headerFallback = Buffer.allocUnsafe(4);
    headerFallback.writeUInt32BE(fallback.length, 0);
    return Buffer.concat([headerFallback, fallback]);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function errorFrame(code: string, message: string): Record<string, unknown> {
  return { ok: false, error: { code, message: message.slice(0, 300) } };
}

export type StartOwnerResult =
  | { readonly kind: "busy" }
  | { readonly kind: "refused"; readonly error: ProbeErrorInfo }
  | { readonly kind: "owner"; readonly owner: OwnerRuntime };

export interface OwnerRuntime {
  readonly pid: number;
  readonly home: string;
  readonly paths: OwnerPaths;
  readonly instanceId: string;
  close(): Promise<void>;
  readonly closed: Promise<void>;
}

export interface StartOwnerOptions {
  readonly home: string;
  readonly barriers?: OwnerBarrierClient;
  readonly spawnWorkerChild?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly lockMechanism?: LockMechanism;
  readonly nativeAddonPath?: string;
}

function socketFrameHandler(options: {
  readonly paths: OwnerPaths;
  readonly tokenHash: Buffer;
  readonly instanceId: string;
  readonly db: DatabaseSync;
  readonly pid: number;
}): (socket: Socket) => void {
  const { paths, tokenHash, instanceId, db, pid } = options;
  return (socket: Socket): void => {
    let buffer = Buffer.alloc(0);
    let authenticated = false;
    let closed = false;
    const send = (value: unknown, destroyAfter = false): void => {
      if (closed) return;
      const frame = encodeFrame(value);
      socket.write(frame, () => {
        if (destroyAfter) socket.destroy();
      });
    };
    const failClose = (code: string, message: string): void => {
      send(errorFrame(code, message), true);
      buffer = Buffer.alloc(0);
    };
    socket.on("error", () => {
      // Peer resets are isolated; the owner and metadata stay untouched.
    });
    socket.on("close", () => {
      closed = true;
      buffer = Buffer.alloc(0);
    });
    socket.on("data", (chunk: Buffer) => {
      if (closed) return;
      if (buffer.length + chunk.length > MAX_FRAME_BYTES + 4) {
        failClose("frame_too_large", "request frame exceeds the 1 MiB cap");
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 4) return;
        const length = buffer.readUInt32BE(0);
        if (length === 0) {
          failClose("invalid_request", "empty frame payload");
          return;
        }
        if (length > MAX_FRAME_BYTES) {
          failClose("frame_too_large", `declared frame length ${String(length)} exceeds the ${String(MAX_FRAME_BYTES)} byte cap`);
          return;
        }
        if (buffer.length < 4 + length) return;
        const payload = buffer.subarray(4, 4 + length);
        buffer = buffer.subarray(4 + length);
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload.toString("utf8"));
        } catch {
          failClose("invalid_request", "frame payload is not valid JSON");
          return;
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          failClose("invalid_request", "frame payload must be a JSON object");
          return;
        }
        const record = parsed as Record<string, unknown>;
        if (!authenticated) {
          if (record["type"] !== "hello") {
            failClose("unauthorized", "the first frame must be a home-bound hello");
            return;
          }
          const protocol = record["protocol"];
          if (protocol !== PROTOCOL_MAJOR) {
            failClose("protocol_incompatible", `expected protocol major ${String(PROTOCOL_MAJOR)}`);
            return;
          }
          if (record["home"] !== paths.home) {
            failClose("home_mismatch", "the handshake home does not match this owner");
            return;
          }
          const token = record["token"];
          if (typeof token !== "string") {
            failClose("unauthorized", "missing bearer token");
            return;
          }
          const providedHash = createHash("sha256").update(token, "utf8").digest();
          if (providedHash.length !== tokenHash.length || !timingSafeEqual(providedHash, tokenHash)) {
            failClose("unauthorized", "the per-home token was refused");
            return;
          }
          authenticated = true;
          send({
            ok: true,
            type: "hello",
            protocol: PROTOCOL_MAJOR,
            home: paths.home,
            pid,
            instanceId,
            ready: true,
            dbOpened: true,
          });
          continue;
        }
        const op = record["op"];
        if (op === "status") {
          const runsRow = db.prepare("SELECT COUNT(*) AS count FROM runs").get() as { count: number } | undefined;
          const receiptsRow = db.prepare("SELECT COUNT(*) AS count FROM receipts").get() as { count: number } | undefined;
          send({
            ok: true,
            protocol: PROTOCOL_MAJOR,
            home: paths.home,
            pid,
            instanceId,
            ready: true,
            dbOpened: true,
            runs: runsRow?.count ?? 0,
            receipts: receiptsRow?.count ?? 0,
            methods: ["status", "admit", "getRun"],
          });
          continue;
        }
        if (op === "admit") {
          const requestId = record["requestId"];
          const payload = record["payload"];
          if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 128 || requestId.includes("\0")) {
            send(errorFrame("invalid_request", "requestId must be a bounded string"));
            continue;
          }
          let payloadCanonical: string;
          try {
            payloadCanonical = canonicalize(payload);
          } catch (error) {
            send(errorFrame("invalid_request", error instanceof Error ? error.message : "invalid payload"));
            continue;
          }
          if (Buffer.byteLength(payloadCanonical, "utf8") > 64 * 1024) {
            send(errorFrame("invalid_request", "payload exceeds the 64 KiB JSON value cap"));
            continue;
          }
          const digest = createHash("sha256").update(payloadCanonical, "utf8").digest("hex");
          db.exec("BEGIN IMMEDIATE");
          try {
            const existing = db
              .prepare("SELECT runId, payloadDigest FROM receipts WHERE requestId = ?")
              .get(requestId) as { runId: string; payloadDigest: string } | undefined;
            if (existing !== undefined) {
              if (existing.payloadDigest !== digest) {
                db.exec("ROLLBACK");
                send(errorFrame("request_conflict", "the request id was already used with a different payload"));
                continue;
              }
              db.exec("COMMIT");
              send({ ok: true, runId: existing.runId, created: false });
              continue;
            }
            const runId = `run-${randomBytes(12).toString("hex")}`;
            const now = Date.now();
            db.prepare("INSERT INTO runs (runId, requestId, status, createdAt) VALUES (?, ?, ?, ?)").run(
              runId,
              requestId,
              "admitted",
              now,
            );
            db.prepare("INSERT INTO receipts (requestId, runId, payloadDigest, createdAt) VALUES (?, ?, ?, ?)").run(
              requestId,
              runId,
              digest,
              now,
            );
            db.exec("COMMIT");
            send({ ok: true, runId, created: true });
          } catch (error) {
            try {
              db.exec("ROLLBACK");
            } catch {
              // Already rolled back.
            }
            send(errorFrame("invalid_request", error instanceof Error ? error.message.slice(0, 200) : "admission failed"));
          }
          continue;
        }
        if (op === "getRun") {
          const runId = record["runId"];
          if (typeof runId !== "string" || runId.length === 0 || runId.includes("\0")) {
            send(errorFrame("invalid_request", "runId must be a string"));
            continue;
          }
          const row = db
            .prepare("SELECT runId, requestId, status, createdAt FROM runs WHERE runId = ?")
            .get(runId) as { runId: string; requestId: string; status: string; createdAt: number } | undefined;
          if (row === undefined) {
            send(errorFrame("run_unknown", "no admitted run has that id"));
            continue;
          }
          send({ ok: true, run: { runId: row.runId, requestId: row.requestId, status: row.status, createdAt: row.createdAt } });
          continue;
        }
        failClose("method_not_allowed", `unsupported owner operation ${String(op)}`);
        return;
      }
    });
  };
}

export async function startOwner(options: StartOwnerOptions): Promise<StartOwnerResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    return { kind: "refused", error: { code: "unsupported_platform", message: `unsupported platform ${platform}` } };
  }
  if (!isAbsolute(options.home) || options.home.includes("\0")) {
    return { kind: "refused", error: { code: "home_invalid", message: "the v2 home must be an absolute NUL-free path" } };
  }
  const prePaths = ownerPaths(options.home);
  const preCheck = validateSocketPath(prePaths.socketPath, platform);
  if (!preCheck.ok) return { kind: "refused", error: { code: preCheck.code, message: preCheck.message } };

  let realHome: string;
  let paths: OwnerPaths;
  try {
    const ensured = ensureHome(options.home);
    realHome = ensured.realHome;
    paths = ensured.paths;
  } catch (error) {
    if (error instanceof OwnerProbeError) return { kind: "refused", error: { code: error.code, message: error.message } };
    return { kind: "refused", error: { code: "home_invalid", message: error instanceof Error ? error.message : "invalid home" } };
  }
  const socketCheck = validateSocketPath(paths.socketPath, platform);
  if (!socketCheck.ok) return { kind: "refused", error: { code: socketCheck.code, message: socketCheck.message } };

  const lock = await acquireExclusiveLock(paths.lockPath, options.lockMechanism ?? SELECTED_LOCK_MECHANISM, {
    ...(options.nativeAddonPath === undefined ? {} : { nativeAddonPath: options.nativeAddonPath }),
  });
  if (!lock.acquired) {
    if (lock.busy === true) return { kind: "busy" };
    return { kind: "refused", error: { code: lock.code ?? "lock_unavailable", message: lock.message ?? "lock failed" } };
  }

  let db: DatabaseSync | undefined;
  let server: Server | undefined;
  let workerChild: ChildProcess | undefined;
  let closedResolve: (() => void) | undefined;
  const closed = new Promise<void>((resolveClosed) => {
    closedResolve = resolveClosed;
  });
  const connections = new Set<Socket>();
  let closing = false;

  const cleanupOnFailure = async (): Promise<void> => {
    for (const socket of connections) socket.destroy();
    if (server !== undefined) await new Promise<void>((resolveClose) => server?.close(() => resolveClose()));
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    if (workerChild !== undefined && workerChild.pid !== undefined) killPid(workerChild.pid);
    if (existsSync(paths.socketPath)) {
      try {
        if (lstatSync(paths.socketPath).isSocket()) unlinkSync(paths.socketPath);
      } catch {
        // Best effort.
      }
    }
    await lock.release();
  };

  try {
    ledger(paths, "locked", { mechanism: lock.mechanism, lockOwnerPid: lock.pid ?? null, helperPid: null });
    await options.barriers?.arrive("after-lock");

    const removed = removeStaleEndpoint(paths);
    ledger(paths, "stale_removed", { removed });
    const token = ensureToken(paths);
    const tokenHash = createHash("sha256").update(token, "utf8").digest();
    ledger(paths, "token_ready");

    db = new DatabaseSync(paths.dbPath);
    chmodSync(paths.dbPath, 0o600);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("CREATE TABLE IF NOT EXISTS runs (runId TEXT PRIMARY KEY, requestId TEXT NOT NULL, status TEXT NOT NULL, createdAt INTEGER NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS receipts (requestId TEXT PRIMARY KEY, runId TEXT NOT NULL, payloadDigest TEXT NOT NULL, createdAt INTEGER NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    ledger(paths, "db_opened");

    let childPid: number | undefined;
    if (options.spawnWorkerChild === true) {
      workerChild = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
        env: helperEnv(),
        stdio: "ignore",
        detached: true,
      });
      workerChild.unref();
      childPid = workerChild.pid;
      ledger(paths, "worker_child", { childPid: childPid ?? null });
      await options.barriers?.arrive("worker-child", childPid === undefined ? "" : String(childPid));
    }

    const instanceId = randomBytes(8).toString("hex");
    db.prepare("INSERT INTO meta (key, value) VALUES ('instanceId', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(instanceId);
    db.prepare("INSERT INTO meta (key, value) VALUES ('ownerPid', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(process.pid));

    server = createServer(socketFrameHandler({ paths, tokenHash, instanceId, db, pid: process.pid }));
    server.on("connection", (socket) => {
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server?.once("error", rejectListen);
      server?.listen(paths.socketPath, () => resolveListen());
    });
    chmodSync(paths.socketPath, 0o600);
    ledger(paths, "listening");

    const metadata = {
      version: OWNER_PROBE_VERSION,
      protocol: PROTOCOL_MAJOR,
      home: realHome,
      socket: paths.socketPath,
      pid: process.pid,
      instanceId,
      startedAt: Date.now(),
      db: paths.dbPath,
      lock: paths.lockPath,
      ledger: paths.ledgerPath,
      ...(childPid === undefined ? {} : { workerChildPid: childPid }),
      stdio: {
        stdin: descriptorKind(0),
        stdout: descriptorKind(1),
        stderr: descriptorKind(2),
      },
    };
    const metadataTemporary = `${paths.metadataPath}.argos-tmp-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
    writeFileSync(metadataTemporary, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
    chmodSync(metadataTemporary, 0o600);
    renameSync(metadataTemporary, paths.metadataPath);
    ledger(paths, "ready", { instanceId });
    await options.barriers?.arrive("ready", JSON.stringify({ pid: process.pid, instanceId }));

    const owner: OwnerRuntime = {
      pid: process.pid,
      home: realHome,
      paths,
      instanceId,
      closed,
      close: async () => {
        if (closing) return;
        closing = true;
        for (const socket of connections) socket.destroy();
        connections.clear();
        if (server !== undefined) {
          await new Promise<void>((resolveClose) => {
            server?.close(() => resolveClose());
          });
        }
        try {
          if (existsSync(paths.metadataPath)) {
            const stat = lstatSync(paths.metadataPath);
            if (stat.isFile()) {
              const current = JSON.parse(readFileSync(paths.metadataPath, "utf8")) as { pid?: unknown };
              if (current.pid === process.pid) unlinkSync(paths.metadataPath);
            }
          }
        } catch {
          // Best effort metadata removal.
        }
        try {
          if (existsSync(paths.socketPath) && lstatSync(paths.socketPath).isSocket()) unlinkSync(paths.socketPath);
        } catch {
          // Best effort socket removal.
        }
        if (db !== undefined) {
          try {
            db.close();
          } catch {
            // Already closed.
          }
        }
        if (workerChild !== undefined && workerChild.pid !== undefined) killPid(workerChild.pid);
        await lock.release();
        closedResolve?.();
      },
    };
    return { kind: "owner", owner };
  } catch (error) {
    const probeError =
      error instanceof OwnerProbeError
        ? error
        : new OwnerProbeError("owner_start_failed", error instanceof Error ? error.message : "owner start failed");
    await cleanupOnFailure();
    return { kind: "refused", error: { code: probeError.code, message: probeError.message } };
  }
}

function parseOwnerArgs(argv: readonly string[]): {
  readonly home?: string;
  readonly barriers: boolean;
  readonly spawnChild: boolean;
} {
  let home: string | undefined;
  let barriers = false;
  let spawnChild = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--home") {
      home = argv[index + 1];
      index += 1;
    } else if (arg === "--barriers") {
      barriers = true;
    } else if (arg === "--spawn-child") {
      spawnChild = true;
    }
  }
  return { ...(home === undefined ? {} : { home }), barriers, spawnChild };
}

export async function runOwnerMain(argv: readonly string[]): Promise<void> {
  const args = parseOwnerArgs(argv);
  if (args.home === undefined) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: { code: "invalid_request", message: "owner requires --home" } })}\n`);
    process.exitCode = 2;
    return;
  }
  const barriers = args.barriers ? createOwnerBarrierClient() : undefined;
  const result = await startOwner({
    home: args.home,
    ...(barriers === undefined ? {} : { barriers }),
    spawnWorkerChild: args.spawnChild,
  });
  if (result.kind === "busy") {
    if (process.connected === true && typeof process.disconnect === "function") process.disconnect();
    process.exitCode = 0;
    return;
  }
  if (result.kind === "refused") {
    process.stderr.write(`${JSON.stringify({ ok: false, error: result.error })}\n`);
    if (process.connected === true && typeof process.disconnect === "function") process.disconnect();
    process.exitCode = 2;
    return;
  }
  const owner = result.owner;
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void owner.close().then(() => {
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await owner.closed;
  process.exit(0);
}

const isMain = ((): boolean => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return pathToFileURL(resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isMain) {
  void runOwnerMain(process.argv.slice(2)).then(
    () => {
      // Busy exits leave code 0 and no active owner handles.
    },
    (error: unknown) => {
      process.stderr.write(
        `${JSON.stringify({ ok: false, error: { code: "owner_failed", message: error instanceof Error ? error.message : "owner failed" } })}\n`,
      );
      process.exit(2);
    },
  );
}
