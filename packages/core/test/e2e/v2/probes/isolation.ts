/**
 * Argos v2 Phase 1 E2E-only isolation runner (macOS + Linux).
 *
 * Security model of this probe (not production code):
 *  - macOS: `/usr/bin/sandbox-exec` (Seatbelt) profile with `(deny default)`, an allow-list for the
 *    Node binary, the pinned compiler assets, the per-run work directory and `/dev/null`, explicit
 *    read denies for user/temp/var/etc trees, no network allow, no child-process grant for
 *    evaluation/capability, and a child-process grant only for the isolated compile mode.
 *  - Linux: user + mount + PID + network namespaces, a minimal tmpfs root containing only the Node
 *    binary (hidden after startup by a ready/go handshake), the Node shared libraries, `/dev`
 *    device bindings, a read-only copy of the helper, an optional read-only pinned compiler bind,
 *    and a noexec, size-bounded `/work` tmpfs. Host paths do not exist inside the chroot and
 *    host network/processes are unreachable.
 *  - Both: private stdin/stdout/stderr pipes, a bounded length-prefixed JSON frame, a minimal
 *    environment (`LANG=C`, `LC_ALL=C`, `TZ=UTC`), a fresh working directory, an OS process group
 *    killed on timeout, and a helper that refuses to execute when the selected primitive is absent.
 *
 * `runBaselineProbe` deliberately runs the same helper without OS confinement; the E2E test uses it
 * only once to show what the OS mechanisms prevent. Nothing here opens v1 state or uses real
 * credentials.
 */

import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_FRAME_BYTES = 1024 * 1024;
export const MAX_SOURCE_BYTES = 256 * 1024;
export const MAX_RESULT_BYTES = 64 * 1024;
export const EVAL_TIMEOUT_MS = 1_000;
export const EVAL_HEAP_LIMIT_MB = 64;
export const COMPILE_HEAP_LIMIT_MB = 128;
export const COMPILE_TIMEOUT_MS = 30_000;

/** The only variables the helper receives; the launcher strips everything else with `env -i`. */
export const PROBE_MINIMUM_ENV = Object.freeze({ LANG: "C", LC_ALL: "C", TZ: "UTC" }) satisfies Readonly<Record<string, string>>;

export const SUPPORTED_ISOLATION_PLATFORMS = ["darwin", "linux"] as const;

export type ProbeMode = "compile" | "eval" | "capability" | "hang";
export type CapabilityMode = "compile" | "eval" | "capability";

export interface ProbeError {
  readonly code: string;
  readonly message: string;
  readonly diagnostics?: readonly string[];
}

export interface HelperMetrics {
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly maxRssBytes: number;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
}

export interface CompilerStats {
  readonly files?: number;
  readonly lines?: number;
  readonly memoryUsedK?: number;
  readonly totalTimeS?: number;
}

export interface CompileValue {
  readonly compiled: string;
  readonly stats?: CompilerStats;
  /** The variable names the helper configures for the pinned compiler child (never values). */
  readonly compilerEnvConfiguredKeys?: readonly string[];
}

export interface RuntimeCalls {
  readonly agentCalls?: number;
  readonly gateCalls?: number;
  readonly parallelCalls?: number;
  readonly maxWorkers?: number;
}

export interface EvalValue {
  readonly value: unknown;
  readonly calls: RuntimeCalls | null;
}

export interface CapabilityAttempt {
  readonly ok: boolean;
  readonly value?: string;
  readonly error?: string;
}

export interface CapabilitySubprocessAttempt extends CapabilityAttempt {
  readonly command: string;
  readonly targetExists: boolean;
  readonly targetExecutable: boolean;
}

export interface CapabilityValue {
  readonly platform: string;
  readonly node: string;
  readonly uid: number | null;
  /** Helper's observed process.env keys after OS startup, sorted (never supplied/launcher keys as such). */
  readonly observedEnvKeys: readonly string[];
  readonly observedEnvValues: Readonly<Record<string, string | null>>;
  readonly observedEnvTokenPresent: boolean;
  readonly readHostFile: CapabilityAttempt;
  readonly readOutsideFile: CapabilityAttempt;
  readonly writeHostFile: CapabilityAttempt;
  readonly inheritedFdAttempts: readonly CapabilityAttempt[];
  readonly procEnviron: CapabilityAttempt;
  readonly tcp: CapabilityAttempt;
  readonly unix: CapabilityAttempt;
  readonly subprocesses: readonly CapabilitySubprocessAttempt[];
}

export interface FrameSizes {
  readonly requestPayloadBytes: number;
  readonly requestFrameBytes: number;
  readonly responsePayloadBytes: number;
  readonly responseFrameBytes: number;
}

export interface ProbeProcessInfo {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stderr: string;
}

export interface ProbeResult<T = unknown> {
  readonly ok: boolean;
  readonly mode: string;
  readonly value?: T;
  readonly error?: ProbeError;
  readonly metrics?: HelperMetrics;
  readonly frame: FrameSizes;
  readonly wallMs: number;
  readonly process: ProbeProcessInfo;
  /** Per-run marker carried in the helper argv so the E2E test can prove no process leaked. */
  readonly marker?: string;
}

export interface IsolatedProbeOptions {
  /** Test-only override for the OS isolation primitive path (used to exercise fail-closed). */
  readonly primitiveOverride?: string;
  /** Test-only platform override (used to exercise the unsupported-host refusal). */
  readonly platformOverride?: NodeJS.Platform;
  /** Parent wall watchdog; defaults are 45 s compile, 15 s other modes. */
  readonly timeoutMs?: number;
  /** V8 old-space ceiling in MiB. */
  readonly heapLimitMb?: number;
  /**
   * Test-only: extra variables passed to the confinement launcher process itself (not to the
   * helper). The launcher must strip them before any helper/compiler workload starts.
   */
  readonly launcherEnv?: Readonly<Record<string, string>>;
}

export interface BaselineProbeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface CompileProbeRequest {
  readonly source: string;
  readonly sdkTypes: string;
  readonly extraFiles?: readonly { readonly path: string; readonly contents: string }[];
}

export interface EvalProbeRequest {
  readonly compiled: string;
  readonly sdkRuntime: string;
  readonly input: unknown;
  readonly scripted: Record<string, unknown>;
  readonly limits?: { readonly timeoutMs?: number };
}

export interface CapabilityProbeRequest {
  readonly sentinelPath: string;
  readonly outsideSentinelPath: string;
  readonly writePath: string;
  readonly unixSocketPath: string;
  readonly tcpHost: string;
  readonly tcpPort: number;
  readonly tokenEnvName: string;
  readonly inheritedFd: number;
  readonly subprocesses: readonly { readonly command: string; readonly args: readonly string[] }[];
}

const probesDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(probesDir, "../../../../../..");
const helperSourcePath = join(probesDir, "helper.ts");
const REAL_NODE = ((): string => {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
})();

interface CompilerLocation {
  readonly libDir: string;
  readonly binary: string;
}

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

interface ChildRun {
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly stdoutOverflow: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly spawnError: Error | null;
  readonly wallMs: number;
  readonly pid?: number;
  readonly marker: string;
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

function resolveLinuxTools(primitiveOverride: string | undefined): LinuxTools | string {
  const unshare = firstExecutable(primitiveOverride !== undefined ? [primitiveOverride] : ["/usr/bin/unshare", "/bin/unshare"]);
  if (unshare === null) return "the Linux isolation primitive (unshare) is unavailable";
  const sh = firstExecutable(["/bin/sh", "/usr/bin/sh"]);
  if (sh === null) return "the Linux isolation launcher shell (/bin/sh) is unavailable";
  const env = firstExecutable(["/usr/bin/env", "/bin/env"]);
  if (env === null) return "/usr/bin/env is unavailable";
  const chroot = firstExecutable(["/usr/sbin/chroot", "/sbin/chroot", "/usr/bin/chroot"]);
  if (chroot === null) return "chroot is unavailable";
  const mount = firstExecutable(["/usr/bin/mount", "/bin/mount"]);
  if (mount === null) return "mount is unavailable";
  const umount = firstExecutable(["/usr/bin/umount", "/bin/umount"]);
  if (umount === null) return "umount is unavailable";
  const mkdir = firstExecutable(["/usr/bin/mkdir", "/bin/mkdir"]);
  if (mkdir === null) return "mkdir is unavailable";
  const touch = firstExecutable(["/usr/bin/touch", "/bin/touch"]);
  if (touch === null) return "touch is unavailable";
  const cp = firstExecutable(["/usr/bin/cp", "/bin/cp"]);
  if (cp === null) return "cp is unavailable";
  const sleep = firstExecutable(["/usr/bin/sleep", "/bin/sleep"]);
  if (sleep === null) return "sleep is unavailable";
  const ldd = firstExecutable(["/usr/bin/ldd", "/bin/ldd"]);
  if (ldd === null) return "ldd is unavailable (needed to enumerate Node shared libraries)";
  const python = firstExecutable(["/usr/bin/python3", "/usr/local/bin/python3"]);
  if (python === null) return "python3 is unavailable (needed for the evaluator subprocess seccomp wrapper)";
  const benignExecutable = firstExecutable(["/usr/bin/true"]);
  if (benignExecutable === null) return "the benign probe executable /usr/bin/true is unavailable";
  return { unshare, sh, env, chroot, mount, umount, mkdir, touch, cp, sleep, ldd, python, benignExecutable };
}

function resolveDarwinPrimitive(primitiveOverride: string | undefined): string | null {
  return firstExecutable(primitiveOverride !== undefined ? [primitiveOverride] : ["/usr/bin/sandbox-exec"]);
}

function resolveCompiler(platform: "darwin" | "linux"): CompilerLocation | null {
  const pkgDir = join(repoRoot, "node_modules", "@typescript", `typescript-${platform}-${process.arch}`, "lib");
  const binary = join(pkgDir, "tsc");
  if (!isExecutableFile(binary)) return null;
  const libDts = join(pkgDir, "lib.d.ts");
  if (!existsSync(libDts)) return null;
  return { libDir: pkgDir, binary };
}

function linuxLibraryPaths(ldd: string): string[] | null {
  const result = spawnSync(ldd, [REAL_NODE], { encoding: "utf8" });
  if (result.status !== 0) return null;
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
  return existing.length > 0 ? existing : null;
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
    "import struct",
    "import sys",
    "",
    "root, heap, mode, marker, handshake = sys.argv[1:6]",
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
    "    print(\"argos-v2-probe: unsupported seccomp architecture \" + machine, file=sys.stderr)",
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
    "node_args = [\"/usr/local/bin/node\", \"--max-old-space-size=\" + heap, \"/probe/helper.ts\", \"--mode=\" + mode, \"--work-dir=/work\", \"--input-fd=3\"]",
    "if handshake == \"1\":",
    "    node_args.append(\"--handshake\")",
    "node_args.append(\"--probe-marker=\" + marker)",
    "minimal_env = {\"LANG\": \"C\", \"LC_ALL\": \"C\", \"TZ\": \"UTC\"}",
    "os.chroot(root)",
    "os.chdir(\"/\")",
    "if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:",
    "    print(\"argos-v2-probe: no_new_privs failed\", file=sys.stderr)",
    "    os._exit(1)",
    "if libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.byref(filter_program), 0, 0) != 0:",
    "    print(\"argos-v2-probe: seccomp filter install failed\", file=sys.stderr)",
    "    os._exit(1)",
    "os.execve(\"/usr/local/bin/node\", node_args, minimal_env)",
    "",
  ].join("\n");
}

function linuxSetupScript(input: {
  readonly root: string;
  readonly tools: LinuxTools;
  readonly libraries: readonly string[];
  readonly helperSource: string;
  readonly workMode: ProbeMode;
  readonly compiler: CompilerLocation | null;
  readonly handshake: boolean;
  readonly marker: string;
  readonly heapLimitMb: number;
  readonly restrictProcesses: boolean;
}): string {
  const { root, tools, libraries, helperSource, workMode, compiler, handshake, marker, heapLimitMb, restrictProcesses } = input;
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
  lines.push(`${shellQuote(tools.cp)} ${shellQuote(helperSource)} ${at("/probe/helper.ts")}`);
  lines.push(`echo '{"type":"module"}' > ${at("/probe/package.json")}`);
  if (compiler !== null) {
    lines.push(`${shellQuote(tools.mkdir)} -p ${at("/probe/tslib")}`);
    lines.push(`${shellQuote(tools.mount)} --bind ${shellQuote(compiler.libDir)} ${at("/probe/tslib")}`);
    lines.push(`${shellQuote(tools.mount)} -o remount,ro,bind ${at("/probe/tslib")}`);
  }
  // /proc is served from the new PID namespace only (no host processes), needed by the native
  // TypeScript compiler's /proc/self/exe lookup and Node's own runtime; it exposes nothing host.
  lines.push(`${shellQuote(tools.mount)} -t proc proc ${at("/proc")}`);
  lines.push(`${shellQuote(tools.mount)} -t tmpfs -o size=16m,mode=0700,noexec tmpfs ${at("/work")}`);
  const nodeArgs: string[] = [`--max-old-space-size=${String(heapLimitMb)}`, "/probe/helper.ts", `--mode=${workMode}`];
  nodeArgs.push("--work-dir=/work", "--input-fd=3");
  if (handshake) nodeArgs.push("--handshake");
  if (compiler !== null) nodeArgs.push("--compiler=/probe/tslib/tsc");
  nodeArgs.push(`--probe-marker=${marker}`);
  const nodeArgsShell = nodeArgs.map((arg) => shellQuote(arg)).join(" ");
  lines.push(`cd ${shellQuote(root)}`);
  if (restrictProcesses) {
    lines.push(`cat > ${at("/probe/seccomp_exec.py")} <<'ARGOS_SECCOMP_WRAPPER'`);
    lines.push(...linuxSeccompWrapperSource().split("\n"));
    lines.push("ARGOS_SECCOMP_WRAPPER");
    lines.push(
      `${shellQuote(tools.env)} -i LANG=C LC_ALL=C TZ=UTC ${shellQuote(tools.python)} ${at("/probe/seccomp_exec.py")} ${shellQuote(root)} ${shellQuote(String(heapLimitMb))} ${shellQuote(workMode)} ${shellQuote(marker)} ${handshake ? "1" : "0"} <&3 &`,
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
  lines.push('  if [ "$tries" -gt 2000 ]; then echo "argos-v2-probe: handshake timeout" >&2; kill -KILL "$child" 2>/dev/null || true; break; fi');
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
  const linked = spawnSync("/usr/bin/otool", ["-L", file], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  if (linked.status !== 0) return null;
  const libs = (linked.stdout ?? "")
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.split(" (")[0] ?? "")
    .filter((line) => line.length > 0);
  const load = spawnSync("/usr/bin/otool", ["-l", file], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  const rpaths: string[] = [];
  if (load.status === 0) {
    const lines = (load.stdout ?? "").split("\n");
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

function darwinBaseGrants(compiler: CompilerLocation | null): DarwinBaseGrants | string {
  const cacheKey = compiler === null ? "eval" : `compile:${compiler.libDir}`;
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
  readonly compiler: CompilerLocation | null;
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
  if (allowFork) lines.push("(allow process-fork)");
  lines.push("(allow signal (target self))");
  // Node/libuv probes the system temp directory even when TMPDIR is unset; metadata only
  // (no content read), and /private/tmp file contents remain denied (tested by the sentinel).
  lines.push('(allow file-read-metadata (subpath "/private/tmp"))');
  // Node's type-stripping/SWC path probes hardware CPU facts and uname fields through
  // sysctlbyname; only the hardware and kernel namespaces are granted, not security/vm/etc.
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

function encodeRequestFrame(payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function runChild(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly request: Buffer | null;
  readonly rawHeaderBytes?: number;
  readonly requestFd?: 0 | 3;
  readonly timeoutMs: number;
  readonly marker: string;
}): Promise<ChildRun> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (result: ChildRun): void => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(input.command, [...input.args], {
        env: input.env,
        cwd: input.cwd,
        stdio: input.requestFd === 3 ? ["ignore", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
        detached: true,
      });
    } catch (error) {
      finish({
        stdout: Buffer.alloc(0),
        stderr: "",
        stdoutOverflow: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: error instanceof Error ? error : new Error(String(error)),
        wallMs: Date.now() - started,
        marker: input.marker,
      });
      return;
    }
    const pid = child.pid;
    const killGroup = (): void => {
      if (typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // The group may already be gone.
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // The child may already be gone.
      }
    };
    let stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutOverflow = false;
    let stderr = "";
    const stderrLimit = 64 * 1024;
    let timedOut = false;
    let spawnError: Error | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, input.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutOverflow) return;
      if (stdoutBytes + chunk.length > MAX_FRAME_BYTES + 4 + 1) {
        stdoutOverflow = true;
        killGroup();
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length >= stderrLimit) return;
      const text = chunk.toString("utf8");
      stderr += text.slice(0, stderrLimit - stderr.length);
    });
    child.once("error", (error) => {
      spawnError = error;
      clearTimeout(timer);
      killGroup();
      finish({
        stdout: Buffer.alloc(0),
        stderr,
        stdoutOverflow: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError,
        wallMs: Date.now() - started,
        ...(typeof pid === "number" ? { pid } : {}),
        marker: input.marker,
      });
    });
    child.stdin?.on("error", () => {
      // The helper may reject an oversized frame and close before the parent finishes writing.
    });
    const requestStream = input.requestFd === 3
      ? (child.stdio[3] as { end?: (chunk?: Buffer) => void; on?: (event: string, listener: () => void) => void } | null | undefined)
      : child.stdin;
    requestStream?.on?.("error", () => {
      // The helper may reject an oversized frame and close before the parent finishes writing.
    });
    if (typeof pid === "number") {
      try {
        if (input.rawHeaderBytes !== undefined) {
          const header = Buffer.allocUnsafe(4);
          header.writeUInt32BE(input.rawHeaderBytes, 0);
          requestStream?.end?.(header);
        } else if (input.request !== null) {
          requestStream?.end?.(encodeRequestFrame(input.request));
        } else {
          requestStream?.end?.();
        }
      } catch {
        // Reported through the exit path.
      }
    }
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Group already gone; cleanup is best-effort after close.
        }
      }
      const stdout = stdoutOverflow ? Buffer.alloc(0) : Buffer.concat(stdoutChunks);
      stdoutChunks = [];
      const result: ChildRun = {
        stdout,
        stderr,
        stdoutOverflow,
        exitCode: code,
        signal,
        timedOut,
        spawnError,
        wallMs: Date.now() - started,
        ...(typeof pid === "number" ? { pid } : {}),
        marker: input.marker,
      };
      finish(result);
    });
  });
}

function parseHelperMetrics(value: unknown): HelperMetrics | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const fields = ["rssBytes", "heapUsedBytes", "maxRssBytes", "cpuUserMs", "cpuSystemMs"] as const;
  const parsed: Record<string, number> = {};
  for (const field of fields) {
    const entry = record[field];
    if (typeof entry !== "number" || !Number.isFinite(entry)) return null;
    parsed[field] = entry;
  }
  return {
    rssBytes: parsed["rssBytes"] ?? 0,
    heapUsedBytes: parsed["heapUsedBytes"] ?? 0,
    maxRssBytes: parsed["maxRssBytes"] ?? 0,
    cpuUserMs: parsed["cpuUserMs"] ?? 0,
    cpuSystemMs: parsed["cpuSystemMs"] ?? 0,
  };
}

function parseError(value: unknown): ProbeError | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record["code"] !== "string" || typeof record["message"] !== "string") return null;
  const diagnosticsRaw = record["diagnostics"];
  const diagnostics = Array.isArray(diagnosticsRaw)
    ? diagnosticsRaw.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  return {
    code: record["code"],
    message: record["message"],
    ...(diagnostics !== undefined ? { diagnostics } : {}),
  };
}

interface DecodedResponse {
  readonly ok: boolean;
  readonly mode: string;
  readonly value?: unknown;
  readonly error?: ProbeError;
  readonly metrics?: HelperMetrics;
}

function decodeHelperFrame(stdout: Buffer): DecodedResponse | ProbeError {
  if (stdout.length < 4) {
    return { code: "helper_exited", message: `helper produced no complete response frame (${String(stdout.length)} bytes)` };
  }
  const length = stdout.readUInt32BE(0);
  if (length > MAX_FRAME_BYTES) return { code: "frame_too_large", message: `helper response declared ${String(length)} bytes` };
  if (stdout.length !== length + 4) {
    return { code: "malformed_response", message: `helper response frame length mismatch (header ${String(length)}, bytes ${String(stdout.length - 4)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.subarray(4).toString("utf8"));
  } catch {
    return { code: "malformed_response", message: "helper response was not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { code: "malformed_response", message: "helper response was not an object" };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record["ok"] !== "boolean" || typeof record["mode"] !== "string") {
    return { code: "malformed_response", message: "helper response lacked ok/mode" };
  }
  const metrics = parseHelperMetrics(record["metrics"]);
  if (record["ok"]) {
    return {
      ok: true,
      mode: record["mode"],
      value: record["result"],
      ...(metrics !== null ? { metrics } : {}),
    };
  }
  const error = parseError(record["error"]);
  if (error === null) return { code: "malformed_response", message: "helper refusal lacked a valid error" };
  return {
    ok: false,
    mode: record["mode"],
    error,
    ...(metrics !== null ? { metrics } : {}),
  };
}

function resultFromRun(mode: string, run: ChildRun, requestPayloadBytes: number, requestFrameBytes: number): ProbeResult {
  const processInfo: ProbeProcessInfo = {
    ...(run.pid !== undefined ? { pid: run.pid } : {}),
    exitCode: run.exitCode,
    signal: run.signal,
    timedOut: run.timedOut,
    stderr: run.stderr,
  };
  const emptyFrame: FrameSizes = {
    requestPayloadBytes,
    requestFrameBytes,
    responsePayloadBytes: 0,
    responseFrameBytes: 0,
  };
  const refused = (error: ProbeError): ProbeResult => ({
    ok: false,
    mode,
    error,
    frame: emptyFrame,
    wallMs: run.wallMs,
    process: processInfo,
    marker: run.marker,
  });
  if (run.spawnError !== null) {
    return refused({ code: "isolation_unavailable", message: run.spawnError.message });
  }
  if (run.timedOut) {
    return refused({ code: "probe_timeout", message: `helper exceeded the parent wall watchdog` });
  }
  if (run.stdoutOverflow) {
    return refused({ code: "frame_too_large", message: "helper response exceeded the parent frame bound" });
  }
  if (run.stdout.length < 4) {
    return refused({
      code: "helper_exited",
      message: `helper exited (code ${String(run.exitCode)}, signal ${String(run.signal)}) without a response frame`,
    });
  }
  const decoded = decodeHelperFrame(run.stdout);
  if (!("ok" in decoded)) {
    const frame: FrameSizes = {
      requestPayloadBytes,
      requestFrameBytes,
      responsePayloadBytes: Math.max(0, run.stdout.length - 4),
      responseFrameBytes: run.stdout.length,
    };
    return {
      ok: false,
      mode,
      error: decoded,
      frame,
      wallMs: run.wallMs,
      process: processInfo,
      marker: run.marker,
    };
  }
  const responsePayloadBytes = Math.max(0, run.stdout.length - 4);
  const frame: FrameSizes = {
    requestPayloadBytes,
    requestFrameBytes,
    responsePayloadBytes,
    responseFrameBytes: run.stdout.length,
  };
  const base = {
    ok: decoded.ok,
    mode: decoded.mode,
    frame,
    wallMs: run.wallMs,
    process: processInfo,
    marker: run.marker,
    ...(decoded.metrics !== undefined ? { metrics: decoded.metrics } : {}),
  };
  if (decoded.ok) {
    return { ...base, ...(decoded.value !== undefined ? { value: decoded.value } : {}) };
  }
  return { ...base, error: decoded.error ?? { code: "helper_error", message: "unknown helper failure" } };
}

function refusal(mode: string, code: string, message: string): ProbeResult {
  return {
    ok: false,
    mode,
    error: { code, message },
    frame: { requestPayloadBytes: 0, requestFrameBytes: 0, responsePayloadBytes: 0, responseFrameBytes: 0 },
    wallMs: 0,
    process: { exitCode: null, signal: null, timedOut: false, stderr: "" },
  };
}

function modeTimeout(mode: ProbeMode): number {
  return mode === "compile" ? 45_000 : 15_000;
}

async function runMacIsolated(
  mode: ProbeMode,
  request: Buffer | null,
  options: IsolatedProbeOptions,
  rawHeaderBytes: number | undefined,
): Promise<ProbeResult> {
  const primitive = resolveDarwinPrimitive(options.primitiveOverride);
  if (primitive === null) return refusal(mode, "isolation_unavailable", "the macOS sandbox-exec containment primitive is unavailable");
  const envBinary = firstExecutable(["/usr/bin/env", "/bin/env"]);
  if (envBinary === null) return refusal(mode, "isolation_unavailable", "the macOS environment sanitizer (/usr/bin/env) is unavailable");
  if (!isExecutableFile(REAL_NODE)) return refusal(mode, "isolation_unavailable", "the Node executable is unavailable");
  if (!existsSync(helperSourcePath)) return refusal(mode, "isolation_unavailable", "the probe helper source is unavailable");
  const compiler = mode === "compile" ? resolveCompiler("darwin") : null;
  if (mode === "compile" && compiler === null) {
    return refusal(mode, "isolation_unavailable", "the pinned TypeScript darwin compiler asset is unavailable");
  }
  const grants = darwinBaseGrants(compiler);
  if (typeof grants === "string") return refusal(mode, "isolation_unavailable", grants);
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-probe-mac-")));
  const workDir = join(tempRoot, "work");
  const toolDir = join(tempRoot, "tool");
  mkdirSync(workDir, { mode: 0o700 });
  mkdirSync(toolDir, { mode: 0o700 });
  try {
    copyFileSync(helperSourcePath, join(toolDir, "helper.ts"));
    writeFileSync(join(toolDir, "package.json"), '{"type":"module"}\n', { mode: 0o600 });
    const profilePath = join(tempRoot, "profile.sb");
    writeFileSync(profilePath, darwinProfile({ workDir, toolDir, compiler, allowFork: mode === "compile", envBinary, grants }), { mode: 0o600 });
    const heap = options.heapLimitMb ?? (mode === "compile" ? COMPILE_HEAP_LIMIT_MB : EVAL_HEAP_LIMIT_MB);
    const nodeArgs = [`--max-old-space-size=${String(heap)}`, join(toolDir, "helper.ts"), `--mode=${mode}`, `--work-dir=${workDir}`];
    if (compiler !== null) nodeArgs.push(`--compiler=${compiler.binary}`);
    const marker = `argos-v2-probe-${randomUUID()}`;
    nodeArgs.push(`--probe-marker=${marker}`);
    // sandbox-exec itself can inject CoreFoundation/locale variables before the workload; run the
    // helper through `env -i` inside the profile so only the pinned variables reach Node.
    const minimumEnvArgs = Object.entries(PROBE_MINIMUM_ENV).map(([key, value]) => `${key}=${value}`);
    const run = await runChild({
      command: primitive,
      args: ["-f", profilePath, envBinary, "-i", ...minimumEnvArgs, REAL_NODE, ...nodeArgs],
      env: { ...PROBE_MINIMUM_ENV, ...(options.launcherEnv ?? {}) },
      cwd: workDir,
      request,
      ...(rawHeaderBytes !== undefined ? { rawHeaderBytes } : {}),
      timeoutMs: options.timeoutMs ?? modeTimeout(mode),
      marker,
    });
    const payloadBytes = request === null ? 0 : request.length;
    const frameBytes = request === null ? (rawHeaderBytes !== undefined ? 4 : 0) : request.length + 4;
    return resultFromRun(mode, run, payloadBytes, frameBytes);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function runLinuxIsolated(
  mode: ProbeMode,
  request: Buffer | null,
  options: IsolatedProbeOptions,
  rawHeaderBytes: number | undefined,
): Promise<ProbeResult> {
  const tools = resolveLinuxTools(options.primitiveOverride);
  if (typeof tools === "string") return refusal(mode, "isolation_unavailable", tools);
  if (!isExecutableFile(REAL_NODE)) return refusal(mode, "isolation_unavailable", "the Node executable is unavailable");
  if (!existsSync(helperSourcePath)) return refusal(mode, "isolation_unavailable", "the probe helper source is unavailable");
  const compiler = mode === "compile" ? resolveCompiler("linux") : null;
  if (mode === "compile" && compiler === null) {
    return refusal(mode, "isolation_unavailable", "the pinned TypeScript linux compiler asset is unavailable");
  }
  const libraries = linuxLibraryPaths(tools.ldd);
  if (libraries === null) return refusal(mode, "isolation_unavailable", "could not enumerate the Node shared libraries with ldd");
  const tempRoot = mkdtempSync(join(tmpdir(), "argos-v2-probe-linux-"));
  try {
    const heap = options.heapLimitMb ?? (mode === "compile" ? COMPILE_HEAP_LIMIT_MB : EVAL_HEAP_LIMIT_MB);
    const marker = `argos-v2-probe-${randomUUID()}`;
    const script = linuxSetupScript({
      root: tempRoot,
      tools,
      libraries,
      helperSource: helperSourcePath,
      workMode: mode,
      compiler,
      handshake: true,
      marker,
      heapLimitMb: heap,
      restrictProcesses: mode !== "compile",
    });
    const run = await runChild({
      command: tools.unshare,
      args: ["--user", "--map-root-user", "--mount", "--net", "--pid", "--fork", "--kill-child=SIGKILL", tools.sh, "-e", "-c", script],
      env: { ...PROBE_MINIMUM_ENV, ...(options.launcherEnv ?? {}) },
      request,
      ...(rawHeaderBytes !== undefined ? { rawHeaderBytes } : {}),
      requestFd: 3,
      timeoutMs: options.timeoutMs ?? modeTimeout(mode),
      marker,
    });
    const payloadBytes = request === null ? 0 : request.length;
    const frameBytes = request === null ? (rawHeaderBytes !== undefined ? 4 : 0) : request.length + 4;
    return resultFromRun(mode, run, payloadBytes, frameBytes);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/**
 * Run one mode in an OS-confined helper. Refuses with `isolation_unavailable` when the selected
 * primitive or a pinned asset is missing, and `unsupported_platform` on non-darwin/non-linux hosts.
 */
export async function runIsolatedProbe<T = unknown>(
  mode: CapabilityMode | "hang",
  request: unknown,
  options: IsolatedProbeOptions = {},
): Promise<ProbeResult<T>> {
  const platform = options.platformOverride ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    return refusal(mode, "unsupported_platform", `OS confinement is not implemented for ${platform}`) as ProbeResult<T>;
  }
  if (platform !== process.platform) {
    return refusal(mode, "unsupported_platform", `cannot run a ${platform} confinement on ${process.platform}`) as ProbeResult<T>;
  }
  if (options.primitiveOverride !== undefined && !isExecutableFile(options.primitiveOverride)) {
    return refusal(mode, "isolation_unavailable", `the isolation primitive ${options.primitiveOverride} is unavailable`) as ProbeResult<T>;
  }
  let payload: Buffer | null = null;
  if (request !== null) {
    const serialized = JSON.stringify(request);
    if (typeof serialized !== "string") return refusal(mode, "invalid_request", "request is not finite JSON") as ProbeResult<T>;
    payload = Buffer.from(serialized, "utf8");
  }
  if (payload !== null && payload.length > MAX_FRAME_BYTES) {
    return refusal(mode, "frame_too_large", "request exceeds the frame cap") as ProbeResult<T>;
  }
  const result = platform === "darwin"
    ? await runMacIsolated(mode, payload, options, undefined)
    : await runLinuxIsolated(mode, payload, options, undefined);
  return result as ProbeResult<T>;
}

/**
 * Exercise the helper's bounded input frame path: declare a frame larger than the cap without
 * buffering a matching payload. The confined helper must reject it with `frame_too_large`.
 */
export async function runOversizedFrameProbe(options: IsolatedProbeOptions = {}): Promise<ProbeResult> {
  const platform = options.platformOverride ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") return refusal("eval", "unsupported_platform", `unsupported platform ${platform}`);
  if (platform !== process.platform) return refusal("eval", "unsupported_platform", `cannot run a ${platform} confinement on ${process.platform}`);
  if (options.primitiveOverride !== undefined && !isExecutableFile(options.primitiveOverride)) {
    return refusal("eval", "isolation_unavailable", `the isolation primitive ${options.primitiveOverride} is unavailable`);
  }
  return platform === "darwin"
    ? runMacIsolated("eval", null, options, MAX_FRAME_BYTES + 1)
    : runLinuxIsolated("eval", null, options, MAX_FRAME_BYTES + 1);
}

/**
 * Deliberately unconfined baseline, used only to demonstrate the delta the OS containment provides.
 * Never use this for evaluating hostile source; it has the test process's host authority.
 */
export async function runBaselineProbe(
  mode: CapabilityMode,
  request: unknown,
  options: BaselineProbeOptions = {},
): Promise<ProbeResult> {
  if (!existsSync(helperSourcePath)) return refusal(mode, "isolation_unavailable", "the probe helper source is unavailable");
  const tempWork = mode === "compile" ? mkdtempSync(join(tmpdir(), "argos-v2-probe-baseline-")) : null;
  try {
    const marker = `argos-v2-probe-${randomUUID()}`;
    const args = [helperSourcePath, `--mode=${mode}`, `--probe-marker=${marker}`];
    if (tempWork !== null) args.push(`--work-dir=${tempWork}`);
    const payload = Buffer.from(JSON.stringify(request), "utf8");
    if (payload.length > MAX_FRAME_BYTES) return refusal(mode, "frame_too_large", "request exceeds the frame cap");
    const run = await runChild({
      command: process.execPath,
      args,
      env: options.env ?? { ...PROBE_MINIMUM_ENV },
      request: payload,
      timeoutMs: options.timeoutMs ?? modeTimeout(mode),
      marker,
    });
    return resultFromRun(mode, run, payload.length, payload.length + 4);
  } finally {
    if (tempWork !== null) rmSync(tempWork, { recursive: true, force: true });
  }
}

/** Read the installed pinned compiler version for the feasibility record (no project resolution). */
export function installedCompilerVersion(): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "node_modules", "typescript", "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}
