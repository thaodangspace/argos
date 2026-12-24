/**
 * Shared helpers for the Phase 19 installed-distribution release suites. They drive only the
 * installed candidate `argos` executable (never the development checkout CLI) against disposable
 * temp roots and fake v1 sentinel state. No test here touches a real user home, real v1 state,
 * a real hc core or a network service.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface InstalledCandidate {
  readonly root: string;
  readonly fixture: string;
  readonly bin: string;
  readonly entry: string;
  readonly sdk: string;
  readonly core: string;
  readonly cli: string;
  readonly version: string;
  readonly tarballs: readonly string[];
  readonly integrity: {
    readonly sdk: string | null;
    readonly core: string | null;
    readonly cli: string | null;
  };
}

export function loadInstalledCandidate(): InstalledCandidate {
  const metadataPath = process.env["ARGOS_V2_RELEASE_FIXTURE"];
  if (metadataPath === undefined || metadataPath.length === 0) {
    throw new Error(
      "installed release fixture is missing; run `npm run test:v2:release` (global setup packs and installs the candidate tarballs)",
    );
  }
  return JSON.parse(readFileSync(metadataPath, "utf8")) as InstalledCandidate;
}

export const WORKER_FREE_WORKFLOW = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(_ctx, { goal }) {",
  "    return { goal };",
  "  },",
  "});",
  "",
].join("\n");

export const V2_LIMITS_FOR_POLICY = {
  maxOperations: 100,
  maxFanout: 12,
  maxConcurrentWorkersPerRun: 3,
  maxAttemptsPerCall: 2,
  runDeadlineMs: 86_400_000,
  maxWorkersPerHome: 6,
  maxSourceBytes: 262_144,
  maxJsonValueBytes: 65_536,
  maxFrameBytes: 1_048_576,
  maxResultBytes: 65_536,
  maxReplayBytesPerRun: 16_777_216,
  schemaDepth: 16,
  schemaNodes: 256,
  schemaBytes: 16_384,
  eventBytes: 8_192,
  queuedEvents: 500,
  pendingGates: 16,
  helperMemoryBytes: 268_435_456,
  evalCpuMs: 2_000,
  evalWallMs: 5_000,
  compileMs: 30_000,
  attemptMs: 1_800_000,
} as const;

export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

export function prepareV2Home(home: string, projectRoot: string): void {
  privateDir(home);
  const policy = {
    version: 1,
    allowedProjectRoots: [projectRoot],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: V2_LIMITS_FOR_POLICY,
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
}

export interface ReleaseEnvOptions {
  readonly base: string;
  readonly home?: string;
  readonly tmp?: string;
  readonly extra?: Readonly<Record<string, string>>;
}

export function releaseEnv(options: ReleaseEnvOptions): NodeJS.ProcessEnv {
  const home = options.home ?? join(options.base, "home");
  const tmp = options.tmp ?? join(options.base, "tmp");
  privateDir(home);
  privateDir(tmp);
  const hc = join(options.base, "hc-private");
  for (const sub of ["config", "state", "run", "data", "cache"]) privateDir(join(hc, sub));
  const nodeDir = dirname(process.execPath);
  const basePath = process.env["PATH"] ?? "/usr/bin:/bin";
  const env: NodeJS.ProcessEnv = {
    PATH: `${nodeDir}${nodeDir === "" ? "" : ":"}${basePath}`,
    HOME: home,
    TMPDIR: tmp,
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    NODE_NO_WARNINGS: "1",
    // Explicit private routing: automatic suites can never probe a real/default hc endpoint.
    HC_SOCKET: join(hc, "absent.sock"),
    XDG_CONFIG_HOME: join(hc, "config"),
    XDG_STATE_HOME: join(hc, "state"),
    XDG_RUNTIME_DIR: join(hc, "run"),
    XDG_DATA_HOME: join(hc, "data"),
    XDG_CACHE_HOME: join(hc, "cache"),
  };
  for (const [key, value] of Object.entries(options.extra ?? {})) env[key] = value;
  return env;
}

export interface CliResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunCliOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly stdinText?: string;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function psTable(): string {
  const result =
    process.platform === "darwin"
      ? spawnSync("ps", ["-ax", "-o", "pid=,args="], { encoding: "utf8" })
      : spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  return result.stdout ?? "";
}

export function psPidsContaining(needle: string): number[] {
  const pids: number[] = [];
  for (const line of psTable().split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    if (match[2].includes(needle)) pids.push(Number(match[1]));
  }
  return pids;
}

export class ReleaseHarness {
  readonly roots: string[] = [];
  readonly children = new Set<ChildProcess>();
  readonly pids = new Set<number>();

  makeRoot(prefix = "argos-v2-p19-"): string {
    const root = realpathSync(mkdtempSync(join("/tmp", prefix)));
    chmodSync(root, 0o700);
    this.roots.push(root);
    return root;
  }

  trackPid(pid: number): void {
    if (pid > 0) this.pids.add(pid);
  }

  runCli(candidate: InstalledCandidate, args: readonly string[], options: RunCliOptions): Promise<CliResult> {
    if (!existsSync(candidate.bin)) {
      return Promise.reject(new Error(`installed argos bin is missing: ${candidate.bin}`));
    }
    return new Promise<CliResult>((resolve, reject) => {
      const child = spawn(candidate.bin, [...args], {
        cwd: options.cwd,
        env: { ...options.env },
        stdio: [options.stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      this.children.add(child);
      if (typeof child.pid === "number") this.pids.add(child.pid);
      if (options.stdinText !== undefined && child.stdin !== null) child.stdin.end(options.stdinText);
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const timeoutMs = options.timeoutMs ?? 120_000;
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        reject(new Error(`installed CLI timed out after ${String(timeoutMs)} ms: ${args.join(" ")}`));
      }, timeoutMs);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        this.children.delete(child);
        resolve({ code, signal, stdout, stderr });
      });
    });
  }

  async waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (predicate()) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(20);
    }
  }

  async waitPidDead(pid: number, timeoutMs = 10_000): Promise<void> {
    await this.waitFor(() => !pidAlive(pid), timeoutMs, `pid ${String(pid)} to exit`);
  }

  async cleanup(): Promise<void> {
    for (const root of [...this.roots]) {
      for (const child of [...this.children]) {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      for (const pid of this.pids) {
        if (pidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const leftovers = psPidsContaining(root).filter((pid) => pidAlive(pid) && pid !== process.pid);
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
    for (const root of [...this.roots]) {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const leftovers = psPidsContaining(root).filter((pid) => pidAlive(pid) && pid !== process.pid);
        if (leftovers.length === 0) break;
        if (Date.now() > deadline) {
          throw new Error(`release test processes still reference temp roots: ${leftovers.join(",")}`);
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
    }
    for (const root of this.roots.splice(0)) rmSync(root, { recursive: true, force: true });
    this.children.clear();
    this.pids.clear();
  }
}

export interface SnapshotEntry {
  readonly path: string;
  readonly kind: "dir" | "file" | "symlink" | "socket" | "other";
  readonly mode: string;
  readonly sha256?: string;
  readonly target?: string;
  readonly size?: number;
}

export function snapshotTree(
  root: string,
  options: { readonly exclude?: (relativePath: string) => boolean } = {},
): SnapshotEntry[] {
  if (!existsSync(root) && !isSymlink(root)) return [];
  const entries: SnapshotEntry[] = [];
  const visit = (absolute: string, rel: string): void => {
    if (options.exclude !== undefined && options.exclude(rel)) return;
    const info = lstatSync(absolute);
    const mode = (info.mode & 0o7777).toString(8).padStart(4, "0");
    if (info.isSymbolicLink()) {
      entries.push({ path: rel, kind: "symlink", mode, target: readlinkSync(absolute) });
      return;
    }
    if (info.isDirectory()) {
      entries.push({ path: rel, kind: "dir", mode });
      for (const name of readdirSync(absolute).sort()) {
        visit(join(absolute, name), rel === "." ? name : `${rel}/${name}`);
      }
      return;
    }
    if (info.isFile()) {
      const bytes = readFileSync(absolute);
      entries.push({
        path: rel,
        kind: "file",
        mode,
        size: info.size,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      return;
    }
    entries.push({ path: rel, kind: info.isSocket() ? "socket" : "other", mode });
  };
  visit(root, ".");
  return entries;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

export const V1_SENTINEL_TOKEN = "f".repeat(64);
export const V1_SENTINEL_PID = 424242;

export interface V1Sentinel {
  readonly home: string;
  readonly database: string;
}

/**
 * Create one disposable fake v1 state home: token, diagnostic pid/lock file, an SQLite database
 * with a pending run and schedule document, WAL/SHM side files, a worktree marker and readable
 * sentinel copies. Nothing here is a real v1 installation or reads a real v1 home.
 */
export function createV1Sentinel(home: string): V1Sentinel {
  privateDir(home);
  writeFileSync(join(home, "token"), `${V1_SENTINEL_TOKEN}\n`, { mode: 0o600 });
  chmodSync(join(home, "token"), 0o600);
  writeFileSync(join(home, "serve.pid"), `${String(V1_SENTINEL_PID)}\n`, { mode: 0o600 });
  chmodSync(join(home, "serve.pid"), 0o600);
  const database = join(home, "argos.sqlite");
  const db = new DatabaseSync(database);
  try {
    db.exec(
      "CREATE TABLE documents (kind TEXT NOT NULL, key TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY (kind, key));" +
        "CREATE TABLE tasks (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, record TEXT NOT NULL);",
    );
    const insertDoc = db.prepare("INSERT INTO documents (kind, key, content) VALUES (?, ?, ?)");
    insertDoc.run(
      "argos.run",
      "sentinel-pending-run",
      JSON.stringify({
        taskId: "1",
        record: {
          runId: "sentinel-pending-run",
          status: "running",
          updatedAt: 1_700_000_000_000,
          cwd: "/disposable/v1-project",
        },
      }),
    );
    insertDoc.run(
      "argos.schedule",
      "sentinel-schedule",
      JSON.stringify({
        id: "sentinel-schedule",
        playbook: "sentinel",
        cron: "* * * * *",
        tz: "UTC",
        nextFireAt: 1_700_000_000_000,
        enabled: true,
      }),
    );
    insertDoc.run(
      "argos.schedules",
      "singleton",
      JSON.stringify({ ids: ["sentinel-schedule"] }),
    );
    db.prepare("INSERT INTO tasks (id, kind, record) VALUES (?, ?, ?)").run(
      1,
      '"argos.run"',
      JSON.stringify({ status: "waiting", input: { runId: "sentinel-pending-run" } }),
    );
  } finally {
    db.close();
  }
  chmodSync(database, 0o600);
  for (const suffix of ["-wal", "-shm"]) {
    const path = `${database}${suffix}`;
    writeFileSync(path, `v1-sentinel${suffix}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  const worktree = join(home, "worktrees", "sentinel-pending-run");
  privateDir(worktree);
  writeFileSync(join(worktree, "marker.txt"), "v1 worktree sentinel\n", { mode: 0o600 });
  chmodSync(join(worktree, "marker.txt"), 0o600);
  writeFileSync(join(home, "pending-run.json"), JSON.stringify({ runId: "sentinel-pending-run", pending: true }) + "\n", {
    mode: 0o600,
  });
  chmodSync(join(home, "pending-run.json"), 0o600);
  writeFileSync(
    join(home, "schedule.json"),
    JSON.stringify({ id: "sentinel-schedule", cron: "* * * * *", nextFireAt: 1_700_000_000_000 }) + "\n",
    { mode: 0o600 },
  );
  chmodSync(join(home, "schedule.json"), 0o600);
  return { home, database };
}

/**
 * Return the TCP listening endpoints owned by a pid, if the OS exposes process descriptors.
 * Used to prove the v2 daemon never opens a TCP/v1 listener; a Unix socket is not listed here.
 */
export function tcpListenersForPid(pid: number): string[] {
  if (!pidAlive(pid)) return [];
  if (process.platform === "darwin") {
    const result = spawnSync(
      "lsof",
      ["-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-n", "-P"],
      { encoding: "utf8" },
    );
    if (result.error !== undefined) return [];
    return (result.stdout ?? "")
      .split("\n")
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
  if (process.platform === "linux") {
    const inodes = new Set<string>();
    const fdDir = `/proc/${String(pid)}/fd`;
    if (!existsSync(fdDir)) return [];
    for (const entry of readdirSync(fdDir)) {
      try {
        const link = readlinkSync(join(fdDir, entry));
        const match = /^socket:\[(\d+)\]$/u.exec(link);
        if (match?.[1] !== undefined) inodes.add(match[1]);
      } catch {
        // An fd can close between listing and reading; ignore it.
      }
    }
    const listeners: string[] = [];
    for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      if (!existsSync(table)) continue;
      const lines = readFileSync(table, "utf8").split("\n").slice(1);
      for (const line of lines) {
        const columns = line.trim().split(/\s+/u);
        if (columns.length < 10) continue;
        const local = columns[1];
        const state = columns[3];
        const inode = columns[9];
        if (local !== undefined && state !== undefined && inode !== undefined && state === "0A" && inodes.has(inode)) {
          listeners.push(`${table} ${local}`);
        }
      }
    }
    return listeners;
  }
  return [];
}

export function dirEntries(path: string): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path).sort();
}

export function fileMode(path: string): string {
  return (statSync(path).mode & 0o7777).toString(8).padStart(4, "0");
}

export function relPath(base: string, absolute: string): string {
  return relative(base, absolute).split(sep).join("/");
}
