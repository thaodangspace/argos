/**
 * Production OS confinement for the Argos v2 isolated helper (macOS and Linux only).
 *
 * macOS: a default-deny Seatbelt profile (`sandbox-exec`) granting only the real Node runtime and
 * its computed linked-library closure, the per-run work/tool directories, the pinned compiler in
 * compile mode, and narrow metadata/sysctl probes. Evaluation/schema extraction gets no
 * process-fork or child-exec grant.
 *
 * Linux: unprivileged user + mount + PID + network namespaces via `unshare`, a minimal chroot
 * rootfs containing only the real Node binary, its `ldd` libraries, the helper asset, `/dev`
 * nodes, optional pinned compiler bind and a noexec `/work` tmpfs. Evaluator modes install an OS
 * CPU rlimit and a seccomp filter denying process creation before exec'ing Node.
 *
 * Both platforms run the helper under the operator-approved sampled 256 MiB workload-tree RSS
 * monitor (decision B, not a hard cap): accounting is preflighted before launch, observed excess
 * kills the entire tree, and incomplete/unavailable accounting fails closed. There is no
 * unmonitored fallback and no shipped test switch.
 */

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
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { V2_LIMITS } from "../contracts.js";
import { ArgosV2Error } from "../errors.js";
import {
  spawnManagedChild,
  spawnSyncCommand,
  type ManagedChildResult,
  type NativeAddonApi,
  type NativeLockApi,
  type NativeMonitorApi,
  type ProcessTreeSnapshot,
} from "./helper.js";

const MAX_FRAME_BYTES = V2_LIMITS.maxFrameBytes;
const COMPILE_HEAP_LIMIT_MB = 128;
const EVAL_HEAP_LIMIT_MB = 64;
const RESOURCE_SAMPLE_INTERVAL_MS = 20;
const COMPILE_PARENT_TIMEOUT_MS = V2_LIMITS.compileMs + 15_000;
const EVAL_PARENT_WATCHDOG_MS = V2_LIMITS.evalWallMs;

const MIN_ENV = Object.freeze({ LANG: "C", LC_ALL: "C", TZ: "UTC" }) satisfies Readonly<Record<string, string>>;
const TOOL_ENV = (): Record<string, string> => ({
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  LANG: "C",
  LC_ALL: "C",
  TZ: "UTC",
});

const platformDir = dirname(fileURLToPath(import.meta.url));
const assetsDir = resolve(platformDir, "../../../assets/v2");
const helperAssetPath = join(assetsDir, "helper.mjs");
const nativeAssetPath = join(assetsDir, "native.c");

const REAL_NODE = ((): string => {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
})();

export type IsolatedHelperMode = "compile" | "schema" | "replay";

export interface CompilerConfinementAsset {
  readonly libDir: string;
  readonly binary: string;
  readonly version: string;
}

export interface IsolatedHelperLaunch {
  readonly mode: IsolatedHelperMode;
  readonly requestFrame: Uint8Array;
  readonly compiler?: CompilerConfinementAsset;
  /** Optional cancellation; aborts the confined helper process group. */
  readonly signal?: AbortSignal;
}

export interface IsolatedHelperExecution {
  readonly mode: IsolatedHelperMode;
  readonly stdout: Uint8Array;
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

function firstExecutable(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function requireRegularAsset(path: string, code: "isolation_unavailable" | "resource_monitor_unavailable", label: string): void {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) {
      throw new ArgosV2Error(code, `${label} asset is unavailable`);
    }
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error(code, `${label} asset is unavailable`);
  }
}

// ------------------------------------------------------------------ native monitor asset

function findNodeIncludeDir(): string | null {
  const candidates: string[] = [];
  const nodedir = (process.config.variables as Record<string, unknown>)["nodedir"];
  if (typeof nodedir === "string" && nodedir.length > 0) {
    candidates.push(join(nodedir, "include", "node"));
  }
  candidates.push(
    resolve(dirname(process.execPath), "..", "include", "node"),
    join(dirname(process.execPath), "include", "node"),
    "/usr/local/include/node",
    "/opt/homebrew/include/node",
    "/usr/include/node",
  );
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "node_api.h"))) return candidate;
  }
  return null;
}

function findNativeCompilerDriver(): string | null {
  for (const candidate of ["/usr/bin/cc", "/usr/bin/clang", "/usr/bin/gcc"]) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const pathEnv = process.env["PATH"] ?? "";
  for (const directory of pathEnv.split(":")) {
    if (directory.length === 0) continue;
    for (const name of ["cc", "clang", "gcc"]) {
      const candidate = join(directory, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function buildNativeMonitorAddon(outputDirectory: string): string {
  requireRegularAsset(nativeAssetPath, "resource_monitor_unavailable", "native resource monitor source");
  const includeDir = findNodeIncludeDir();
  if (includeDir === null) {
    throw new ArgosV2Error("resource_monitor_unavailable", "Node-API headers are unavailable for the native resource monitor");
  }
  const driver = findNativeCompilerDriver();
  if (driver === null) {
    throw new ArgosV2Error("resource_monitor_unavailable", "a C compiler is unavailable for the native resource monitor");
  }
  mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
  const output = join(outputDirectory, "argos_v2_monitor.node");
  const args = [
    ...(process.platform === "darwin" ? ["-dynamiclib", "-undefined", "dynamic_lookup"] : ["-shared"]),
    "-O2",
    "-fPIC",
    "-I",
    includeDir,
    "-o",
    output,
    nativeAssetPath,
  ];
  const compiled = spawnSyncCommand({
    command: driver,
    args,
    env: TOOL_ENV(),
    timeoutMs: 20_000,
    maxBuffer: 1024 * 1024,
  });
  if (compiled.errorCode !== undefined || compiled.status !== 0 || !existsSync(output)) {
    try {
      rmSync(output, { force: true });
    } catch {
      // Nothing was emitted.
    }
    throw new ArgosV2Error("resource_monitor_unavailable", "could not build the native resource monitor");
  }
  try {
    const info = lstatSync(output);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor output is not a regular file");
    }
  } catch (error) {
    rmSync(output, { force: true });
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor output is unavailable");
  }
  chmodSync(output, 0o600);
  return output;
}

function loadNativeMonitorAddon(path: string): NativeAddonApi {
  try {
    if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) {
      throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor file is unavailable");
    }
    const require = createRequire(import.meta.url);
    const loaded = require(path) as Partial<NativeAddonApi>;
    if (typeof loaded.sampleProcessTree !== "function") {
      throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor is missing sampleProcessTree");
    }
    return loaded as NativeAddonApi;
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor could not be loaded");
  }
}

let cachedMonitorAddon: NativeAddonApi | undefined;
let cachedMonitorDir: string | undefined;
let monitorExitRegistered = false;

export function cleanupNativeMonitorCache(): void {
  if (cachedMonitorDir !== undefined) {
    try {
      rmSync(cachedMonitorDir, { recursive: true, force: true });
      cachedMonitorDir = undefined;
    } catch {
      // Retain the directory path so the registered exit cleanup can retry.
    }
  }
  cachedMonitorAddon = undefined;
}

function nativeMonitorAddon(): NativeAddonApi {
  if (cachedMonitorAddon !== undefined) return cachedMonitorAddon;
  const directory = mkdtempSync(join(tmpdir(), "argos-v2-native-"));
  chmodSync(directory, 0o700);
  cachedMonitorDir = directory;
  if (!monitorExitRegistered) {
    monitorExitRegistered = true;
    process.once("exit", () => cleanupNativeMonitorCache());
  }
  try {
    const built = buildNativeMonitorAddon(directory);
    const loaded = loadNativeMonitorAddon(built);
    try {
      // The addon is mapped into this process once loaded; unlink the private temp artifact so a
      // terminated process cannot leave a native file behind. A transient failure retains the
      // cached path so the registered exit cleanup retries it.
      rmSync(directory, { recursive: true, force: true });
      cachedMonitorDir = undefined;
    } catch {
      // Keep cachedMonitorDir for the exit retry.
    }
    cachedMonitorAddon = loaded;
    return loaded;
  } catch (error) {
    cleanupNativeMonitorCache();
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor preparation failed");
  }
}

function prepareMonitoredAddon(): NativeMonitorApi {
  const addon = nativeMonitorAddon();
  let snapshot: ReturnType<NativeMonitorApi["sampleProcessTree"]>;
  try {
    snapshot = addon.sampleProcessTree(process.pid);
  } catch {
    throw new ArgosV2Error("resource_monitor_unavailable", "workload-tree RSS accounting preflight failed");
  }
  if (!snapshot.ok) {
    throw new ArgosV2Error("resource_monitor_unavailable", "workload-tree RSS accounting is unavailable before launch");
  }
  if (
    !Number.isFinite(snapshot.rssBytes) ||
    !Number.isFinite(snapshot.cpuMs) ||
    !Number.isInteger(snapshot.processCount) ||
    snapshot.rssBytes < 0 ||
    snapshot.cpuMs < 0 ||
    snapshot.processCount <= 0
  ) {
    throw new ArgosV2Error("resource_monitor_unavailable", "workload-tree RSS accounting preflight returned a malformed snapshot");
  }
  return addon;
}

// ------------------------------------------------------------------ macOS Seatbelt profile

interface DarwinBaseGrants {
  readonly readSubpaths: readonly string[];
  readonly readLiterals: readonly string[];
  readonly metadataPaths: readonly string[];
}

interface DarwinLibraryDependencies {
  readonly libs: readonly string[];
  readonly rpaths: readonly string[];
}

function darwinLibraryDependencies(file: string): DarwinLibraryDependencies | null {
  const linked = spawnSyncCommand({
    command: "/usr/bin/otool",
    args: ["-L", file],
    env: TOOL_ENV(),
    timeoutMs: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (linked.errorCode !== undefined || linked.status !== 0) return null;
  const libs = linked.stdout
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.split(" (")[0] ?? "")
    .filter((line) => line.length > 0);
  const load = spawnSyncCommand({
    command: "/usr/bin/otool",
    args: ["-l", file],
    env: TOOL_ENV(),
    timeoutMs: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const rpaths: string[] = [];
  if (load.status === 0) {
    const lines = load.stdout.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if ((lines[i] ?? "").trim() !== "cmd LC_RPATH") continue;
      for (let j = i + 1; j < Math.min(lines.length, i + 5); j += 1) {
        const match = /^\s*path (.+) \(offset \d+\)\s*$/u.exec(lines[j] ?? "");
        if (match?.[1] !== undefined) {
          rpaths.push(match[1]);
          break;
        }
      }
    }
  }
  return { libs, rpaths };
}

const darwinBaseGrantsCache = new Map<string, DarwinBaseGrants | string>();

function darwinBaseGrants(compiler: CompilerConfinementAsset | null): DarwinBaseGrants | string {
  const cacheKey = compiler === null ? "schema" : `compile:${compiler.libDir}`;
  const cached = darwinBaseGrantsCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const fail = (message: string): string => {
    darwinBaseGrantsCache.set(cacheKey, message);
    return message;
  };
  if (!isExecutableFile("/usr/bin/otool")) return fail("the macOS otool asset inspection utility is unavailable");
  const envBinary = firstExecutable(["/usr/bin/env", "/bin/env"]);
  if (envBinary === null) return fail("the macOS environment sanitizer (/usr/bin/env) is unavailable");
  if (!isExecutableFile(REAL_NODE)) return fail("the Node executable is unavailable");
  const readSubpaths = new Set<string>();
  const readLiterals = new Set<string>(["/", envBinary, REAL_NODE, "/usr/bin/true", "/dev/null"]);
  const metadataPaths = new Set<string>();
  const addMetadata = (target: string): void => {
    let current = target.length > 1 ? target.replace(/\/+$/u, "") : target;
    if (current.length === 0) current = "/";
    for (;;) {
      metadataPaths.add(current);
      if (current === "/") break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };
  for (const literal of readLiterals) addMetadata(literal);
  addMetadata("/usr/bin/true");
  const nodeDir = dirname(dirname(REAL_NODE));
  if (existsSync(nodeDir)) {
    readSubpaths.add(nodeDir);
    addMetadata(nodeDir);
  }
  const formulas = new Set<string>();
  const nodeFormula = /\/Cellar\/([^/]+)\//u.exec(REAL_NODE);
  if (nodeFormula?.[1] !== undefined) formulas.add(nodeFormula[1]);
  const queue: string[] = [REAL_NODE];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    if (file !== REAL_NODE && (file.startsWith("/usr/lib/") || file.startsWith("/System/"))) continue;
    const dependencies = darwinLibraryDependencies(file);
    if (dependencies === null) {
      if (file === REAL_NODE) return fail("the macOS otool utility failed to inspect the Node executable dependencies");
      continue;
    }
    for (const library of dependencies.libs) {
      let candidates: string[];
      if (library.startsWith("@rpath/")) {
        candidates = dependencies.rpaths.map((rpath) => join(rpath, library.slice("@rpath/".length)));
      } else if (library.startsWith("@loader_path/")) {
        candidates = [join(dirname(file), library.slice("@loader_path/".length))];
      } else if (library.startsWith("@executable_path/")) {
        candidates = [join(dirname(REAL_NODE), library.slice("@executable_path/".length))];
      } else {
        candidates = [library];
      }
      let resolved: { readonly requested: string; readonly real: string } | null = null;
      for (const candidate of candidates) {
        try {
          const real = realpathSync(candidate);
          if (existsSync(real) && statSync(real).isFile()) {
            resolved = { requested: candidate, real };
            break;
          }
        } catch {
          // Try the next rpath candidate.
        }
      }
      if (resolved === null) continue;
      addMetadata(resolved.requested);
      addMetadata(resolved.real);
      const realDir = dirname(resolved.real);
      if (!realDir.startsWith("/usr/lib") && !realDir.startsWith("/System/")) {
        readSubpaths.add(realDir);
        if (!seen.has(resolved.real)) queue.push(resolved.real);
      }
      const formula = /\/Cellar\/([^/]+)\/[^/]+\//u.exec(resolved.real);
      if (formula?.[1] !== undefined) formulas.add(formula[1]);
    }
  }
  const cellarIndex = REAL_NODE.indexOf("/Cellar/");
  if (cellarIndex > 0) {
    const prefix = REAL_NODE.slice(0, cellarIndex);
    for (const formula of formulas) {
      if (!formula.startsWith("openssl")) continue;
      const candidate = join(prefix, "etc", formula, "openssl.cnf");
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        readLiterals.add(candidate);
        addMetadata(candidate);
      }
    }
  }
  // Official Node builds on macOS (including the supported 22.19 floor) load the system
  // OpenSSL configuration at its compiled-in /System/Library/OpenSSL path during startup.
  // Grant that one read-only file explicitly; this does not widen reads to /System broadly.
  const systemOpenSSLConfig = "/System/Library/OpenSSL/openssl.cnf";
  if (existsSync(systemOpenSSLConfig) && statSync(systemOpenSSLConfig).isFile()) {
    readLiterals.add(systemOpenSSLConfig);
  }
  if (compiler !== null) {
    readSubpaths.add(compiler.libDir);
    readLiterals.add(compiler.binary);
    addMetadata(compiler.libDir);
    addMetadata(compiler.binary);
  }
  for (const path of [...readSubpaths, ...readLiterals]) addMetadata(path);
  const result: DarwinBaseGrants = {
    readSubpaths: [...readSubpaths].sort(),
    readLiterals: [...readLiterals].sort(),
    metadataPaths: [...metadataPaths].sort(),
  };
  darwinBaseGrantsCache.set(cacheKey, result);
  return result;
}

function darwinProfile(input: {
  readonly workDir: string;
  readonly toolDir: string;
  readonly compiler: CompilerConfinementAsset | null;
  readonly allowFork: boolean;
  readonly envBinary: string;
  readonly grants: DarwinBaseGrants;
}): string {
  const { workDir, toolDir, compiler, allowFork, envBinary, grants } = input;
  const readSubpaths = new Set<string>(grants.readSubpaths);
  const readLiterals = new Set<string>(grants.readLiterals);
  const metadataPaths = new Set<string>(grants.metadataPaths);
  const addMetadataTreeAncestors = (target: string): void => {
    let current = target.length > 1 ? target.replace(/\/+$/u, "") : target;
    if (current.length === 0) current = "/";
    for (;;) {
      metadataPaths.add(current);
      if (current === "/") break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };
  readSubpaths.add(workDir);
  readSubpaths.add(toolDir);
  readLiterals.add(envBinary);
  readLiterals.add(REAL_NODE);
  if (compiler !== null) {
    readSubpaths.add(compiler.libDir);
    readLiterals.add(compiler.binary);
  }
  for (const path of [...readSubpaths, ...readLiterals]) addMetadataTreeAncestors(path);
  const execFilters = [`(literal ${JSON.stringify(envBinary)})`, `(literal ${JSON.stringify(REAL_NODE)})`];
  if (compiler !== null) execFilters.push(`(literal ${JSON.stringify(compiler.binary)})`);
  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    `(allow process-exec ${execFilters.join(" ")})`,
  ];
  if (allowFork) {
    lines.push("(allow process-fork)");
    lines.push("(allow signal (target children))");
  }
  lines.push("(allow signal (target self))");
  lines.push('(allow file-read-metadata (subpath "/private/tmp"))');
  lines.push('(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "kern."))');
  lines.push(
    `(allow file-read-metadata ${[...metadataPaths]
      .sort()
      .map((entry) => `(literal ${JSON.stringify(entry)})`)
      .join(" ")})`,
  );
  const readParts: string[] = [];
  for (const entry of [...readLiterals].sort()) readParts.push(`(literal ${JSON.stringify(entry)})`);
  for (const entry of [...readSubpaths].sort()) readParts.push(`(subpath ${JSON.stringify(entry)})`);
  lines.push(`(allow file-read* ${readParts.join(" ")})`);
  lines.push(`(allow file-write* (literal "/dev/null") (subpath ${JSON.stringify(workDir)}))`);
  return `${lines.join("\n")}\n`;
}

// ------------------------------------------------------------------ Linux confinement

interface LinuxTools {
  readonly unshare: string;
  readonly sh: string;
  readonly env: string;
  readonly chroot: string;
  readonly mount: string;
  readonly umount: string;
  readonly mkdir: string;
  readonly touch: string;
  readonly cp: string;
  readonly sleep: string;
  readonly ldd: string;
  readonly python: string;
  readonly benignExecutable: string;
}

function resolveLinuxTools(): LinuxTools {
  const unshare = firstExecutable(["/usr/bin/unshare", "/bin/unshare"]);
  if (unshare === null) throw new ArgosV2Error("isolation_unavailable", "the Linux isolation primitive (unshare) is unavailable");
  const sh = firstExecutable(["/bin/sh", "/usr/bin/sh"]);
  if (sh === null) throw new ArgosV2Error("isolation_unavailable", "the Linux isolation launcher shell (/bin/sh) is unavailable");
  const env = firstExecutable(["/usr/bin/env", "/bin/env"]);
  if (env === null) throw new ArgosV2Error("isolation_unavailable", "/usr/bin/env is unavailable");
  const chroot = firstExecutable(["/usr/sbin/chroot", "/sbin/chroot", "/usr/bin/chroot"]);
  if (chroot === null) throw new ArgosV2Error("isolation_unavailable", "chroot is unavailable");
  const mount = firstExecutable(["/usr/bin/mount", "/bin/mount"]);
  if (mount === null) throw new ArgosV2Error("isolation_unavailable", "mount is unavailable");
  const umount = firstExecutable(["/usr/bin/umount", "/bin/umount"]);
  if (umount === null) throw new ArgosV2Error("isolation_unavailable", "umount is unavailable");
  const mkdir = firstExecutable(["/usr/bin/mkdir", "/bin/mkdir"]);
  if (mkdir === null) throw new ArgosV2Error("isolation_unavailable", "mkdir is unavailable");
  const touch = firstExecutable(["/usr/bin/touch", "/bin/touch"]);
  if (touch === null) throw new ArgosV2Error("isolation_unavailable", "touch is unavailable");
  const cp = firstExecutable(["/usr/bin/cp", "/bin/cp"]);
  if (cp === null) throw new ArgosV2Error("isolation_unavailable", "cp is unavailable");
  const sleep = firstExecutable(["/usr/bin/sleep", "/bin/sleep"]);
  if (sleep === null) throw new ArgosV2Error("isolation_unavailable", "sleep is unavailable");
  const ldd = firstExecutable(["/usr/bin/ldd", "/bin/ldd"]);
  if (ldd === null) throw new ArgosV2Error("isolation_unavailable", "ldd is unavailable (needed to enumerate Node shared libraries)");
  const python = firstExecutable(["/usr/bin/python3", "/usr/local/bin/python3"]);
  if (python === null) throw new ArgosV2Error("isolation_unavailable", "python3 is unavailable for the Linux seccomp launcher");
  const benignExecutable = firstExecutable(["/usr/bin/true"]);
  if (benignExecutable === null) throw new ArgosV2Error("isolation_unavailable", "/usr/bin/true is unavailable");
  return { unshare, sh, env, chroot, mount, umount, mkdir, touch, cp, sleep, ldd, python, benignExecutable };
}

function linuxLibraryPaths(ldd: string): string[] {
  const result = spawnSyncCommand({
    command: ldd,
    args: [REAL_NODE],
    env: TOOL_ENV(),
    timeoutMs: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.errorCode !== undefined || result.status !== 0) {
    throw new ArgosV2Error("isolation_unavailable", "could not enumerate the Node shared libraries with ldd");
  }
  const paths = new Set<string>();
  for (const rawLine of result.stdout.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    const arrow = /=>\s+(\/[^\s]+)/u.exec(line);
    if (arrow !== null && arrow[1] !== undefined) {
      paths.add(arrow[1]);
      continue;
    }
    const standalone = /^(\/[^\s]+)\s+\(0x/u.exec(line);
    if (standalone !== null && standalone[1] !== undefined) paths.add(standalone[1]);
  }
  const existing = [...paths].filter((entry) => existsSync(entry));
  if (existing.length === 0) throw new ArgosV2Error("isolation_unavailable", "ldd reported no Node shared libraries");
  return existing;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function linuxSeccompWrapperSource(): string {
  return [
    "import ctypes",
    "import errno",
    "import os",
    "import platform",
    "import resource",
    "import struct",
    "import sys",
    "",
    "root, heap, mode, handshake, cpu_seconds = sys.argv[1:6]",
    "machine = platform.machine()",
    "if machine == \"aarch64\":",
    "    clone_nr = 220",
    "    clone3_nr = 435",
    "    process_creation_nrs = []",
    "elif machine == \"x86_64\":",
    "    clone_nr = 56",
    "    clone3_nr = 435",
    "    process_creation_nrs = [57, 58]",
    "else:",
    "    print(\"argos-v2: unsupported seccomp architecture \" + machine, file=sys.stderr)",
    "    sys.exit(1)",
    "",
    "BPF_LD_W_ABS = 0x20",
    "BPF_JMP_JEQ_K = 0x15",
    "BPF_JMP_JSET_K = 0x45",
    "BPF_RET_K = 0x06",
    "SECCOMP_RET_ALLOW = 0x7FFF0000",
    "SECCOMP_RET_ERRNO = 0x00050000",
    "CLONE_THREAD = 0x10000",
    "",
    "def instruction(code, jt, jf, k):",
    "    return struct.pack(\"HBBI\", code, jt, jf, k)",
    "",
    "ins = []",
    "ins.append(instruction(BPF_LD_W_ABS, 0, 0, 0))",
    "ins.append(instruction(BPF_JMP_JEQ_K, 0, 1, clone3_nr))",
    "ins.append(instruction(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | errno.ENOSYS))",
    "creation_pairs = len(process_creation_nrs)",
    "after_clone_block = 7 + 2 * creation_pairs",
    "clone_jf = after_clone_block - 4",
    "thread_jt = after_clone_block - 6",
    "ins.append(instruction(BPF_JMP_JEQ_K, 0, clone_jf, clone_nr))",
    "ins.append(instruction(BPF_LD_W_ABS, 0, 0, 16))",
    "ins.append(instruction(BPF_JMP_JSET_K, thread_jt, 0, CLONE_THREAD))",
    "ins.append(instruction(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | errno.EPERM))",
    "for nr in process_creation_nrs:",
    "    ins.append(instruction(BPF_JMP_JEQ_K, 0, 1, nr))",
    "    ins.append(instruction(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | errno.EPERM))",
    "ins.append(instruction(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW))",
    "program = b\"\".join(ins)",
    "program_buffer = ctypes.create_string_buffer(program)",
    "class SockFprog(ctypes.Structure):",
    "    _fields_ = [(\"len\", ctypes.c_ushort), (\"filter\", ctypes.c_void_p)]",
    "filter_program = SockFprog(len(ins), ctypes.addressof(program_buffer))",
    "libc = ctypes.CDLL(None, use_errno=True)",
    "PR_SET_NO_NEW_PRIVS = 38",
    "PR_SET_SECCOMP = 22",
    "SECCOMP_MODE_FILTER = 2",
    "node_args = [\"/usr/local/bin/node\", \"--max-old-space-size=\" + heap, \"/probe/helper.mjs\", \"--mode=\" + mode, \"--work-dir=/work\", \"--input-fd=3\"]",
    "if handshake == \"1\":",
    "    node_args.append(\"--handshake\")",
    "minimal_env = {\"LANG\": \"C\", \"LC_ALL\": \"C\", \"TZ\": \"UTC\"}",
    "cpu_limit = int(cpu_seconds)",
    "if cpu_limit > 0:",
    "    try:",
    "        resource.setrlimit(resource.RLIMIT_CPU, (cpu_limit, cpu_limit + 1))",
    "    except Exception as error:",
    "        print(\"argos-v2: RLIMIT_CPU unavailable: \" + str(error), file=sys.stderr)",
    "        sys.exit(125)",
    "os.chroot(root)",
    "os.chdir(\"/\")",
    "if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:",
    "    print(\"argos-v2: no_new_privs failed\", file=sys.stderr)",
    "    os._exit(1)",
    "if libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.byref(filter_program), 0, 0) != 0:",
    "    print(\"argos-v2: seccomp filter install failed\", file=sys.stderr)",
    "    os._exit(1)",
    "os.execve(\"/usr/local/bin/node\", node_args, minimal_env)",
    "",
  ].join("\n");
}

function linuxSetupScript(input: {
  readonly root: string;
  readonly tools: LinuxTools;
  readonly libraries: readonly string[];
  readonly helperAsset: string;
  readonly workMode: IsolatedHelperMode;
  readonly compiler: CompilerConfinementAsset | null;
  readonly handshake: boolean;
  readonly heapLimitMb: number;
  readonly restrictProcesses: boolean;
  readonly cpuLimitSeconds: number;
}): string {
  const { root, tools, libraries, helperAsset, workMode, compiler, handshake, heapLimitMb, restrictProcesses, cpuLimitSeconds } = input;
  const at = (suffix: string): string => shellQuote(`${root}${suffix}`);
  const lines: string[] = [];
  lines.push("set -e");
  lines.push(`${shellQuote(tools.mount)} -t tmpfs -o size=128m,mode=0700 tmpfs ${at("")}`);
  lines.push(`${shellQuote(tools.mkdir)} -p ${at("/usr/local/bin")} ${at("/usr/bin")} ${at("/dev")} ${at("/probe")} ${at("/work")} ${at("/proc")}`);
  lines.push(`${shellQuote(tools.touch)} ${at("/usr/local/bin/node")}`);
  lines.push(`${shellQuote(tools.mount)} --bind ${shellQuote(REAL_NODE)} ${at("/usr/local/bin/node")}`);
  lines.push(`${shellQuote(tools.mount)} -o remount,ro,bind ${at("/usr/local/bin/node")}`);
  for (const library of libraries) {
    const directory = dirname(library);
    lines.push(`${shellQuote(tools.mkdir)} -p ${at(directory)}`);
    lines.push(`${shellQuote(tools.touch)} ${at(library)}`);
    lines.push(`${shellQuote(tools.mount)} --bind ${shellQuote(library)} ${at(library)}`);
    lines.push(`${shellQuote(tools.mount)} -o remount,ro,bind ${at(library)}`);
  }
  for (const device of ["/dev/null", "/dev/urandom", "/dev/zero"]) {
    lines.push(`${shellQuote(tools.touch)} ${at(device)}`);
    lines.push(`${shellQuote(tools.mount)} --bind ${shellQuote(device)} ${at(device)}`);
  }
  lines.push(`${shellQuote(tools.touch)} ${at("/usr/bin/true")}`);
  lines.push(`${shellQuote(tools.mount)} --bind ${shellQuote(tools.benignExecutable)} ${at("/usr/bin/true")}`);
  lines.push(`${shellQuote(tools.mount)} -o remount,ro,bind ${at("/usr/bin/true")}`);
  lines.push(`${shellQuote(tools.cp)} ${shellQuote(helperAsset)} ${at("/probe/helper.mjs")}`);
  lines.push(`echo '{"type":"module"}' > ${at("/probe/package.json")}`);
  if (compiler !== null) {
    lines.push(`${shellQuote(tools.mkdir)} -p ${at("/probe/tslib")}`);
    lines.push(`${shellQuote(tools.mount)} --bind ${shellQuote(compiler.libDir)} ${at("/probe/tslib")}`);
    lines.push(`${shellQuote(tools.mount)} -o remount,ro,bind ${at("/probe/tslib")}`);
  }
  lines.push(`${shellQuote(tools.mount)} -t proc proc ${at("/proc")}`);
  lines.push(`${shellQuote(tools.mount)} -t tmpfs -o size=16m,mode=0700,noexec tmpfs ${at("/work")}`);
  const nodeArgs: string[] = [`--max-old-space-size=${String(heapLimitMb)}`, "/probe/helper.mjs", `--mode=${workMode}`];
  nodeArgs.push("--work-dir=/work", "--input-fd=3");
  if (handshake) nodeArgs.push("--handshake");
  if (compiler !== null) nodeArgs.push("--compiler=/probe/tslib/tsc");
  const nodeArgsShell = nodeArgs.map((arg) => shellQuote(arg)).join(" ");
  lines.push(`cd ${shellQuote(root)}`);
  if (restrictProcesses) {
    lines.push(`cat > ${at("/probe/seccomp_exec.py")} <<'ARGOS_SECCOMP_WRAPPER'`);
    lines.push(...linuxSeccompWrapperSource().split("\n"));
    lines.push("ARGOS_SECCOMP_WRAPPER");
    lines.push(
      `${shellQuote(tools.env)} -i LANG=C LC_ALL=C TZ=UTC ${shellQuote(tools.python)} ${at("/probe/seccomp_exec.py")} ${shellQuote(root)} ${shellQuote(String(heapLimitMb))} ${shellQuote(workMode)} ${shellQuote(handshake ? "1" : "0")} ${shellQuote(String(cpuLimitSeconds))} <&3 &`,
    );
  } else {
    lines.push(`${shellQuote(tools.env)} -i LANG=C LC_ALL=C TZ=UTC ${shellQuote(tools.chroot)} ${shellQuote(root)} /usr/local/bin/node ${nodeArgsShell} <&3 &`);
  }
  lines.push("child=$!");
  lines.push("trap 'kill -KILL \"$child\" 2>/dev/null || true' EXIT");
  lines.push("tries=0");
  lines.push(`while [ ! -e ${at("/work/.ready")} ]; do`);
  lines.push('  if ! kill -0 "$child" 2>/dev/null; then break; fi');
  lines.push("  tries=$((tries+1))");
  lines.push('  if [ "$tries" -gt 2000 ]; then echo "argos-v2: handshake timeout" >&2; kill -KILL "$child" 2>/dev/null || true; break; fi');
  lines.push(`  ${shellQuote(tools.sleep)} 0.01`);
  lines.push("done");
  lines.push(`if [ -e ${at("/work/.ready")} ]; then`);
  lines.push(`  if ! ${shellQuote(tools.umount)} -l ${at("/usr/local/bin/node")}; then kill -KILL "$child" 2>/dev/null || true; exit 1; fi`);
  lines.push(`  if ! ${shellQuote(tools.mount)} -o remount,ro tmpfs ${at("")}; then kill -KILL "$child" 2>/dev/null || true; exit 1; fi`);
  lines.push(`  ${shellQuote(tools.touch)} ${at("/work/.go")} || { kill -KILL "$child" 2>/dev/null || true; exit 1; }`);
  lines.push("fi");
  lines.push("set +e");
  lines.push('wait "$child"');
  lines.push("rc=$?");
  lines.push('exit "$rc"');
  return lines.join("\n");
}

// ------------------------------------------------------------------ launch orchestration

/**
 * Interpret one managed-child result. A frame is accepted only when the child exited cleanly with
 * status 0 and no terminating signal; a valid-looking frame followed by a non-zero exit or signal
 * is never accepted.
 */
export function interpretManagedChildResult(
  mode: IsolatedHelperMode,
  result: ManagedChildResult,
): IsolatedHelperExecution {
  if (result.aborted === true) {
    throw new ArgosV2Error("operation_failed", "the isolated helper was cancelled");
  }
  if (result.spawnError !== null) {
    throw new ArgosV2Error("isolation_unavailable", "the isolated helper could not be started");
  }
  if (result.monitor.failure !== undefined) {
    throw new ArgosV2Error("resource_monitor_unavailable", "the workload-tree monitor failed closed");
  }
  if (result.monitor.memoryLimitTriggered) {
    throw new ArgosV2Error(
      "memory_limit_exceeded",
      `the workload tree exceeded its ${String(result.monitor.memoryLimitBytes)} byte sampled total-RSS threshold`,
    );
  }
  const cpuLimitMs = result.monitor.cpuLimitMs;
  const cpuTriggered =
    cpuLimitMs !== null &&
    !result.timedOut &&
    (result.signal === "SIGXCPU" ||
      result.exitCode === 128 + 24 ||
      (result.signal === "SIGKILL" && result.monitor.peakTreeCpuMs >= cpuLimitMs * 0.75));
  if (cpuTriggered) {
    throw new ArgosV2Error(
      "evaluation_cpu_limit",
      `the evaluation exceeded its ${String(cpuLimitMs)} ms OS CPU limit`,
    );
  }
  if (result.timedOut) {
    throw new ArgosV2Error(
      mode === "compile" ? "compilation_timeout" : "evaluation_wall_limit",
      mode === "compile"
        ? "compilation exceeded its wall limit"
        : mode === "schema"
          ? "schema extraction exceeded its wall limit"
          : "workflow evaluation exceeded its wall limit",
    );
  }
  if (result.exitCode === 125 && result.stdout.length < 4) {
    throw new ArgosV2Error("resource_limit_unavailable", "the launcher could not install the OS CPU limit (fail closed)");
  }
  if (result.stdoutOverflow) {
    throw new ArgosV2Error("frame_too_large", "helper response exceeded the parent frame bound");
  }
  if (result.signal !== null || result.exitCode !== 0) {
    throw new ArgosV2Error(
      "helper_exited",
      `helper did not exit cleanly (code ${String(result.exitCode)}, signal ${String(result.signal)})`,
    );
  }
  if (result.stdout.length < 4) {
    throw new ArgosV2Error(
      "helper_exited",
      `helper exited (code ${String(result.exitCode)}, signal ${String(result.signal)}) without a response frame`,
    );
  }
  return { mode, stdout: result.stdout };
}

async function runMacIsolated(input: IsolatedHelperLaunch, addon: NativeMonitorApi): Promise<IsolatedHelperExecution> {
  const sandboxExec = firstExecutable(["/usr/bin/sandbox-exec"]);
  if (sandboxExec === null) throw new ArgosV2Error("isolation_unavailable", "the macOS sandbox-exec containment primitive is unavailable");
  const envBinary = firstExecutable(["/usr/bin/env", "/bin/env"]);
  if (envBinary === null) throw new ArgosV2Error("isolation_unavailable", "the macOS environment sanitizer (/usr/bin/env) is unavailable");
  if (!isExecutableFile(REAL_NODE)) throw new ArgosV2Error("isolation_unavailable", "the Node executable is unavailable");
  const shell = input.mode !== "compile" ? firstExecutable(["/bin/sh", "/usr/bin/sh"]) : null;
  if (input.mode !== "compile" && shell === null) {
    throw new ArgosV2Error("isolation_unavailable", "the macOS shell is unavailable for the CPU limit launcher");
  }
  const compiler = input.mode === "compile" ? (input.compiler ?? null) : null;
  if (input.mode === "compile") {
    if (compiler === null || !isExecutableFile(compiler.binary) || !existsSync(compiler.libDir)) {
      throw new ArgosV2Error("isolation_unavailable", "the pinned TypeScript compiler asset is unavailable for macOS");
    }
  }
  const grants = darwinBaseGrants(compiler);
  if (typeof grants === "string") throw new ArgosV2Error("isolation_unavailable", grants);

  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-mac-")));
  try {
    chmodSync(tempRoot, 0o700);
    const workDir = join(tempRoot, "work");
    const toolDir = join(tempRoot, "tool");
    mkdirSync(workDir, { mode: 0o700 });
    mkdirSync(toolDir, { mode: 0o700 });
    copyFileSync(helperAssetPath, join(toolDir, "helper.mjs"));
    chmodSync(join(toolDir, "helper.mjs"), 0o600);
    writeFileSync(join(toolDir, "package.json"), '{"type":"module"}\n', { mode: 0o600 });
    const profilePath = join(tempRoot, "profile.sb");
    writeFileSync(
      profilePath,
      darwinProfile({ workDir, toolDir, compiler, allowFork: input.mode === "compile", envBinary, grants }),
      { mode: 0o600 },
    );
    const heap = input.mode === "compile" ? COMPILE_HEAP_LIMIT_MB : EVAL_HEAP_LIMIT_MB;
    const nodeArgs = [
      `--max-old-space-size=${String(heap)}`,
      join(toolDir, "helper.mjs"),
      `--mode=${input.mode}`,
      `--work-dir=${workDir}`,
      "--input-fd=0",
    ];
    if (compiler !== null) nodeArgs.push(`--compiler=${compiler.binary}`);
    const minimumEnvArgs = Object.entries(MIN_ENV).map(([key, value]) => `${key}=${value}`);
    const sandboxArgs = ["-f", profilePath, envBinary, "-i", ...minimumEnvArgs, REAL_NODE, ...nodeArgs];
    const cpuSeconds = Math.ceil(V2_LIMITS.evalCpuMs / 1000);
    const wrapCpuLimit = input.mode !== "compile" && shell !== null;
    const result = await spawnManagedChild({
      command: wrapCpuLimit ? shell : sandboxExec,
      args: wrapCpuLimit
        ? ["-c", `ulimit -t ${String(cpuSeconds)} || exit 125; exec "$@"`, "sh", sandboxExec, ...sandboxArgs]
        : sandboxArgs,
      env: { ...MIN_ENV },
      cwd: workDir,
      requestFrame: input.requestFrame,
      requestFd: 0,
      timeoutMs: input.mode === "compile" ? COMPILE_PARENT_TIMEOUT_MS : EVAL_PARENT_WATCHDOG_MS,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      monitor: {
        addon,
        memoryLimitBytes: V2_LIMITS.helperMemoryBytes,
        sampleIntervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
        cpuLimitMs: input.mode !== "compile" ? V2_LIMITS.evalCpuMs : null,
      },
    });
    return interpretManagedChildResult(input.mode, result);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function runLinuxIsolated(input: IsolatedHelperLaunch, addon: NativeMonitorApi): Promise<IsolatedHelperExecution> {
  const tools = resolveLinuxTools();
  if (!isExecutableFile(REAL_NODE)) throw new ArgosV2Error("isolation_unavailable", "the Node executable is unavailable");
  const compiler = input.mode === "compile" ? (input.compiler ?? null) : null;
  if (input.mode === "compile") {
    if (compiler === null || !isExecutableFile(compiler.binary) || !existsSync(compiler.libDir)) {
      throw new ArgosV2Error("isolation_unavailable", "the pinned TypeScript compiler asset is unavailable for Linux");
    }
  }
  const libraries = linuxLibraryPaths(tools.ldd);
  const tempRoot = mkdtempSync(join(tmpdir(), "argos-v2-linux-"));
  try {
    chmodSync(tempRoot, 0o700);
    const heap = input.mode === "compile" ? COMPILE_HEAP_LIMIT_MB : EVAL_HEAP_LIMIT_MB;
    const script = linuxSetupScript({
      root: tempRoot,
      tools,
      libraries,
      helperAsset: helperAssetPath,
      workMode: input.mode,
      compiler,
      handshake: true,
      heapLimitMb: heap,
      restrictProcesses: input.mode !== "compile",
      cpuLimitSeconds: input.mode === "schema" ? Math.ceil(V2_LIMITS.evalCpuMs / 1000) : 0,
    });
    const result = await spawnManagedChild({
      command: tools.unshare,
      args: ["--user", "--map-root-user", "--mount", "--net", "--pid", "--fork", "--kill-child=SIGKILL", tools.sh, "-e", "-c", script],
      env: { ...MIN_ENV },
      requestFrame: input.requestFrame,
      requestFd: 3,
      timeoutMs: input.mode === "compile" ? COMPILE_PARENT_TIMEOUT_MS : EVAL_PARENT_WATCHDOG_MS,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      monitor: {
        addon,
        memoryLimitBytes: V2_LIMITS.helperMemoryBytes,
        sampleIntervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
        cpuLimitMs: input.mode !== "compile" ? V2_LIMITS.evalCpuMs : null,
      },
    });
    return interpretManagedChildResult(input.mode, result);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/**
 * Acquire the isolation boundary and run one bounded helper request. The request frame is never
 * inspected in the host process: source policy, compilation and schema extraction all happen
 * inside the OS-confined helper. Fails closed on unsupported platform, missing helper asset,
 * missing isolation primitive or unavailable workload-tree accounting before any launch.
 */
export async function runIsolatedHelper(input: IsolatedHelperLaunch): Promise<IsolatedHelperExecution> {
  if (input.mode !== "compile" && input.mode !== "schema" && input.mode !== "replay") {
    throw new ArgosV2Error("invalid_request", "unsupported isolated helper mode");
  }
  if (!(input.requestFrame instanceof Uint8Array)) {
    throw new ArgosV2Error("invalid_request", "helper request frame must be bytes");
  }
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    throw new ArgosV2Error("unsupported_platform", `OS confinement is not implemented for ${platform}`);
  }
  requireRegularAsset(helperAssetPath, "isolation_unavailable", "isolated helper");
  if (input.mode === "compile") {
    if (input.compiler === undefined) {
      throw new ArgosV2Error("isolation_unavailable", "the pinned compiler asset is required for compile");
    }
    if (!isExecutableFile(input.compiler.binary) || !existsSync(input.compiler.libDir)) {
      throw new ArgosV2Error("isolation_unavailable", "the pinned compiler asset is unavailable");
    }
  }
  const addon = prepareMonitoredAddon();
  return platform === "darwin"
    ? await runMacIsolated(input, addon)
    : await runLinuxIsolated(input, addon);
}

/**
 * Expose the already-packaged native addon builder/loader (one build path) to the v2 home lock.
 * The addon is cached in-process and unlinked after loading; a missing lock export fails closed.
 */
export function loadV2NativeAddon(): NativeAddonApi {
  const addon = nativeMonitorAddon();
  for (const key of ["lockFcntl", "unlockFcntl", "lockFlock", "unlockFlock"] as const) {
    if (typeof (addon as Partial<NativeLockApi>)[key] !== "function") {
      throw new ArgosV2Error("lock_unavailable", "native addon is missing the home lock primitives");
    }
  }
  return addon;
}

/** Maximum IPC frame size accepted on the private helper channel. */
export const HELPER_MAX_FRAME_BYTES = MAX_FRAME_BYTES;

/** Helper-side profile asset paths (also used by negative tests that inspect the packaged assets). */
export const HELPER_ASSET_PATH = helperAssetPath;
export const NATIVE_MONITOR_ASSET_PATH = nativeAssetPath;
