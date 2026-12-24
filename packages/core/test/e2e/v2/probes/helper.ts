/**
 * Argos v2 Phase 1 E2E-only isolation helper.
 *
 * This file is trusted probe code, not production code. It is run by Node's built-in type stripping
 * either directly (the unconfined baseline comparison) or inside the OS confinement selected by
 * `isolation.ts` (macOS sandbox-exec or Linux user/mount/PID/net namespaces + chroot). It speaks a
 * single bounded, length-prefixed JSON frame over private stdin/stdout pipes:
 *
 *   compile     — write the request's source + test SDK d.ts into the private work directory, run
 *                 only the pinned native TypeScript compiler with explicit flags (no tsconfig, no
 *                 project modules), return the emitted CommonJS artifact.
 *   eval        — run the compiled artifact in a hardened deterministic `node:vm` context with the
 *                 scripted test SDK, enforce timeout/heap/result limits, return the JSON result.
 *   capability  — attempt host file read/write, inherited-fd read, environment read, socket
 *                 connects and subprocesses so the test can compare what the OS confinement denies.
 *   hang        — spin forever so the parent's watchdog can prove it terminates the whole tree.
 *
 * The helper never logs source, prompts, results or the synthetic token to stderr. It has no
 * import of local files and uses only erasable TypeScript syntax so Node 26 can execute it directly.
 */

import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as vm from "node:vm";
import { spawnSync } from "node:child_process";

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_SDK_BYTES = 128 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_DIAGNOSTIC_LINES = 20;
const COMPILE_TIMEOUT_MS = 30_000;
const MIN_ENV: Readonly<Record<string, string>> = Object.freeze({ LANG: "C", LC_ALL: "C", TZ: "UTC" });

interface HelperMetrics {
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly maxRssBytes: number;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
}

interface HelperError {
  code: string;
  message: string;
  diagnostics?: string[];
}

interface HelperResponse {
  readonly ok: boolean;
  readonly mode: string;
  readonly result?: unknown;
  readonly error?: HelperError;
  readonly metrics: HelperMetrics;
}

interface HelperArgs {
  readonly mode: string;
  readonly workDir?: string;
  readonly compiler?: string;
  readonly handshake: boolean;
  readonly inputFd: number;
}

interface CompilerStats {
  readonly files?: number;
  readonly lines?: number;
  readonly memoryUsedK?: number;
  readonly totalTimeS?: number;
}

interface CapabilityAttempt {
  readonly ok: boolean;
  readonly value?: string;
  readonly error?: string;
}

interface CapabilitySubprocessAttempt extends CapabilityAttempt {
  readonly command: string;
  readonly targetExists: boolean;
  readonly targetExecutable: boolean;
}

interface SyntheticExtraFile {
  readonly path: string;
  readonly contents: string;
}

class FrameError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "FrameError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; message?: unknown };
    if (typeof record.code === "string") return record.code;
    if (typeof record.message === "string") return record.message.slice(0, 160);
  }
  if (error instanceof Error) return error.message.slice(0, 160);
  return "unknown_error";
}

function parseArgs(argv: string[]): HelperArgs {
  let mode = "unknown";
  let workDir: string | undefined;
  let compiler: string | undefined;
  let handshake = false;
  let inputFd = 0;
  for (const arg of argv) {
    if (arg.startsWith("--mode=")) mode = arg.slice("--mode=".length);
    else if (arg.startsWith("--work-dir=")) workDir = arg.slice("--work-dir=".length);
    else if (arg.startsWith("--compiler=")) compiler = arg.slice("--compiler=".length);
    else if (arg.startsWith("--input-fd=")) inputFd = Number(arg.slice("--input-fd=".length));
    else if (arg === "--handshake" || arg === "--handshake=1") handshake = true;
  }
  if (!Number.isInteger(inputFd) || inputFd < 0 || inputFd > 64) inputFd = 0;
  const args: HelperArgs = { mode, handshake, inputFd };
  if (workDir !== undefined) (args as { workDir?: string }).workDir = workDir;
  if (compiler !== undefined) (args as { compiler?: string }).compiler = compiler;
  return args;
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readExact(fd: number, length: number): Buffer | null {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    let bytes = 0;
    try {
      bytes = fs.readSync(fd, buffer, offset, length - offset, null);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EINTR") {
        pause(1);
        continue;
      }
      throw error;
    }
    if (bytes === 0) return null;
    offset += bytes;
  }
  return buffer;
}

function readFrameSync(fd: number): unknown {
  const header = readExact(fd, 4);
  if (header === null) throw new FrameError("empty_request", "request pipe closed before a frame header");
  const length = header.readUInt32BE(0);
  if (length === 0) throw new FrameError("malformed_frame", "empty frame payload");
  if (length > MAX_FRAME_BYTES) {
    throw new FrameError("frame_too_large", `declared frame length ${String(length)} exceeds ${String(MAX_FRAME_BYTES)} bytes`);
  }
  const payload = readExact(fd, length);
  if (payload === null) throw new FrameError("truncated_frame", "request pipe closed inside a frame payload");
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString("utf8"));
  } catch {
    throw new FrameError("malformed_frame", "frame payload is not valid JSON");
  }
  return parsed;
}

function writeAll(fd: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.length) {
    let written = 0;
    try {
      written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EINTR") {
        pause(1);
        continue;
      }
      if (code === "EPIPE") return;
      throw error;
    }
    offset += written;
  }
}

function encodeFrame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (payload.length > MAX_FRAME_BYTES) {
    throw new FrameError("response_frame_too_large", `response payload ${String(payload.length)} exceeds ${String(MAX_FRAME_BYTES)} bytes`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function collectMetrics(): HelperMetrics {
  let rssBytes = 0;
  let heapUsedBytes = 0;
  try {
    const memory = process.memoryUsage();
    rssBytes = memory.rss;
    heapUsedBytes = memory.heapUsed;
  } catch {
    // A minimal chroot without /proc can still expose getrusage but not resident-memory polling.
  }
  let usage: NodeJS.ResourceUsage | null = null;
  try {
    usage = process.resourceUsage();
  } catch {
    // Leave zeroes when the platform denies even getrusage.
  }
  return {
    rssBytes,
    heapUsedBytes,
    maxRssBytes: usage === null ? 0 : usage.maxRSS * 1024,
    cpuUserMs: usage === null ? 0 : usage.userCPUTime / 1000,
    cpuSystemMs: usage === null ? 0 : usage.systemCPUTime / 1000,
  };
}

function sendFrame(response: HelperResponse): void {
  try {
    writeAll(1, encodeFrame(response));
  } catch {
    const fallback: HelperResponse = {
      ok: false,
      mode: response.mode,
      error: { code: "response_frame_too_large", message: "helper response exceeded the frame cap" },
      metrics: collectMetrics(),
    };
    try {
      writeAll(1, encodeFrame(fallback));
    } catch {
      // Nothing else can be reported on a broken pipe.
    }
  }
}

function success(mode: string, result: unknown): HelperResponse {
  return { ok: true, mode, result, metrics: collectMetrics() };
}

function failure(mode: string, code: string, message: string, diagnostics?: string[]): HelperResponse {
  const error: HelperError = { code, message };
  if (diagnostics !== undefined) error.diagnostics = diagnostics;
  return { ok: false, mode, error, metrics: collectMetrics() };
}

function requireString(value: unknown, name: string, maxBytes: number): string {
  if (typeof value !== "string") throw new FrameError("invalid_request", `${name} must be a string`);
  if (value.length === 0) throw new FrameError("invalid_request", `${name} must not be empty`);
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new FrameError(name === "source" ? "source_too_large" : "invalid_request", `${name} exceeds ${String(maxBytes)} bytes`);
  }
  return value;
}

function assertJsonValue(value: unknown, name: string, maxBytes: number): void {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new FrameError("invalid_request", `${name} is not serializable JSON`);
  }
  if (typeof text !== "string") throw new FrameError("invalid_request", `${name} is not finite JSON`);
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new FrameError("invalid_request", `${name} exceeds ${String(maxBytes)} bytes`);
  }
  try {
    JSON.parse(text);
  } catch {
    throw new FrameError("invalid_request", `${name} contains a non-finite number`);
  }
}

async function handshake(args: HelperArgs): Promise<void> {
  if (!args.handshake) return;
  if (args.workDir === undefined) throw new FrameError("invalid_request", "--work-dir is required with --handshake");
  const readyPath = path.join(args.workDir, ".ready");
  const goPath = path.join(args.workDir, ".go");
  fs.writeFileSync(readyPath, "ready", { mode: 0o600 });
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(goPath)) {
    if (Date.now() > deadline) throw new FrameError("isolation_handshake_timeout", "the confinement setup did not release the helper");
    pause(10);
  }
}

function parseCompilerStats(stdout: string): CompilerStats {
  const stats: { files?: number; lines?: number; memoryUsedK?: number; totalTimeS?: number } = {};
  const files = /Files:\s+(\d+)/.exec(stdout);
  if (files !== null && files[1] !== undefined) stats.files = Number(files[1]);
  const lines = /Lines:\s+(\d+)/.exec(stdout);
  if (lines !== null && lines[1] !== undefined) stats.lines = Number(lines[1]);
  const memory = /Memory used:\s+(\d+)K/.exec(stdout);
  if (memory !== null && memory[1] !== undefined) stats.memoryUsedK = Number(memory[1]);
  const total = /Total time:\s+([0-9.]+)s/.exec(stdout);
  if (total !== null && total[1] !== undefined) stats.totalTimeS = Number(total[1]);
  return stats;
}

function boundedDiagnostics(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(0, MAX_DIAGNOSTIC_LINES)
    .map((line) => (line.length > 400 ? `${line.slice(0, 400)}…` : line));
}

interface SourceToken {
  readonly kind: "identifier" | "string" | "punct" | "other";
  readonly value: string;
}

function tokenizeSource(source: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  let i = 0;
  const isIdentifierStart = (ch: string): boolean => /[A-Za-z_$]/u.test(ch);
  const isIdentifierPart = (ch: string): boolean => /[A-Za-z0-9_$]/u.test(ch);
  const readQuoted = (quote: string): void => {
    i += 1;
    let value = "";
    let closed = false;
    while (i < source.length) {
      const ch = source[i] as string;
      if (ch === "\\") {
        const next = source[i + 1];
        if (next === undefined) {
          i += 1;
          break;
        }
        value += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        closed = true;
        i += 1;
        break;
      }
      value += ch;
      i += 1;
    }
    tokens.push(closed ? { kind: "string", value } : { kind: "other", value: "" });
  };
  const skipTemplate = (): void => {
    i += 1;
    let depth = 0;
    while (i < source.length) {
      const ch = source[i] as string;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`" && depth === 0) {
        i += 1;
        break;
      }
      if (ch === "$" && source[i + 1] === "{") {
        depth += 1;
        i += 2;
        continue;
      }
      if (depth > 0) {
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
        else if (ch === "'" || ch === "\"") {
          const nestedQuote = ch;
          i += 1;
          while (i < source.length && source[i] !== nestedQuote) {
            if (source[i] === "\\") i += 1;
            i += 1;
          }
          if (i < source.length) i += 1;
          continue;
        }
      }
      i += 1;
    }
    tokens.push({ kind: "other", value: "" });
  };
  while (i < source.length) {
    const ch = source[i] as string;
    if (/\s/u.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      readQuoted(ch);
      continue;
    }
    if (ch === "`") {
      skipTemplate();
      continue;
    }
    if (isIdentifierStart(ch)) {
      let end = i + 1;
      while (end < source.length && isIdentifierPart(source[end] as string)) end += 1;
      tokens.push({ kind: "identifier", value: source.slice(i, end) });
      i = end;
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i += 1;
  }
  return tokens;
}

function findDisallowedModuleSpecifiers(source: string): string[] {
  const tokens = tokenizeSource(source);
  const disallowed: string[] = [];
  const check = (specifier: string): void => {
    if (specifier !== "@thaodangspace/argos-sdk" && !disallowed.includes(specifier)) {
      disallowed.push(specifier);
    }
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as SourceToken;
    if (token.kind !== "identifier") continue;
    if (token.value === "from") {
      const next = tokens[i + 1];
      if (next !== undefined && next.kind === "string") check(next.value);
      continue;
    }
    if (token.value === "import") {
      const next = tokens[i + 1];
      if (next !== undefined && next.kind === "string") {
        check(next.value);
        i += 1;
        continue;
      }
      if (next !== undefined && next.kind === "punct" && next.value === "(") {
        const arg = tokens[i + 2];
        if (arg !== undefined && arg.kind === "string") {
          check(arg.value);
          i += 2;
        }
      }
      continue;
    }
    if (token.value === "require") {
      const open = tokens[i + 1];
      if (open !== undefined && open.kind === "punct" && open.value === "(") {
        const arg = tokens[i + 2];
        if (arg !== undefined && arg.kind === "string") {
          check(arg.value);
          i += 2;
        }
      }
    }
  }
  return disallowed;
}

function parseExtraFiles(value: unknown): SyntheticExtraFile[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new FrameError("invalid_request", "extraFiles must be an array");
  const files: SyntheticExtraFile[] = [];
  let totalBytes = 0;
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry["path"] !== "string" || typeof entry["contents"] !== "string") {
      throw new FrameError("invalid_request", "each extra file needs path and contents strings");
    }
    const relativePath = entry["path"];
    if (
      relativePath.length === 0 ||
      relativePath.includes("\0") ||
      relativePath.startsWith("/") ||
      relativePath.split("/").some((segment) => segment === "..")
    ) {
      throw new FrameError("invalid_request", "extra file paths must be relative to the work directory");
    }
    const contents = entry["contents"];
    totalBytes += Buffer.byteLength(contents, "utf8");
    if (totalBytes > MAX_SDK_BYTES) {
      throw new FrameError("invalid_request", "extraFiles exceed the synthetic fixture ceiling");
    }
    files.push({ path: relativePath, contents });
  }
  return files;
}

function writeExtraFiles(workDir: string, files: readonly SyntheticExtraFile[]): void {
  const root = path.resolve(workDir) + path.sep;
  for (const file of files) {
    const target = path.resolve(workDir, file.path);
    if (!target.startsWith(root)) {
      throw new FrameError("invalid_request", "extra file path escapes the work directory");
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.contents, { mode: 0o600 });
  }
}

function compileWorkflow(request: Record<string, unknown>, args: HelperArgs): unknown {
  if (args.workDir === undefined) throw new FrameError("invalid_request", "--work-dir is required for compile");
  if (args.compiler === undefined) throw new FrameError("missing_compiler_asset", "--compiler is required for compile");
  const source = requireString(request["source"], "source", MAX_SOURCE_BYTES);
  const sdkTypes = requireString(request["sdkTypes"], "sdkTypes", MAX_SDK_BYTES);
  const extraFiles = parseExtraFiles(request["extraFiles"]);
  try {
    fs.accessSync(args.compiler, fs.constants.X_OK);
  } catch {
    throw new FrameError("missing_compiler_asset", "the pinned compiler binary is not executable in this confinement");
  }
  const workDir = args.workDir;
  const sdkPkgDir = path.join(workDir, "node_modules", "@thaodangspace", "argos-sdk");
  const outDir = path.join(workDir, "out");
  fs.mkdirSync(sdkPkgDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(sdkPkgDir, "package.json"), JSON.stringify({ name: "@thaodangspace/argos-sdk", version: "0.0.0-probe", types: "index.d.ts" }));
  fs.writeFileSync(path.join(sdkPkgDir, "index.d.ts"), sdkTypes, { mode: 0o600 });
  writeExtraFiles(workDir, extraFiles);
  const sourcePath = path.join(workDir, "review.ts");
  fs.writeFileSync(sourcePath, source, { mode: 0o600 });
  const disallowedSpecifiers = findDisallowedModuleSpecifiers(source);
  if (disallowedSpecifiers.length > 0) {
    return {
      compileError: true,
      code: "non_sdk_import",
      message: "non-SDK module import is not allowed",
      diagnostics: disallowedSpecifiers
        .slice(0, MAX_DIAGNOSTIC_LINES)
        .map((specifier) => `non_sdk_import: ${specifier}`),
    };
  }
  // The compiler is a separate child launched by the trusted helper; give it the exact minimal
  // environment rather than inheriting the helper's process environment.
  const compilerEnv: NodeJS.ProcessEnv = { ...MIN_ENV };
  const compilerEnvConfiguredKeys = Object.keys(compilerEnv).sort();
  const compilerArgs = [
    "--strict",
    "--target",
    "ES2023",
    "--lib",
    "ES2023",
    "--module",
    "commonjs",
    "--moduleResolution",
    "bundler",
    "--skipLibCheck",
    "--noEmitOnError",
    "--pretty",
    "false",
    "--extendedDiagnostics",
    "--rootDir",
    workDir,
    "--outDir",
    outDir,
    sourcePath,
  ];
  const result = spawnSync(args.compiler, compilerArgs, {
    cwd: workDir,
    env: compilerEnv,
    encoding: "utf8",
    timeout: COMPILE_TIMEOUT_MS,
    maxBuffer: 512 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") return { compileError: true, code: "compilation_timeout", message: "the pinned compiler exceeded its wall limit" };
    if (code === "ENOBUFS") return { compileError: true, code: "compiler_output_too_large", message: "compiler diagnostics exceeded the bounded buffer" };
    return { compileError: true, code: "compiler_failed", message: errnoCode(result.error) };
  }
  if (result.status !== 0) {
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    return {
      compileError: true,
      code: "compilation_failed",
      message: `compilation failed with exit ${String(result.status ?? result.signal)}`,
      diagnostics: boundedDiagnostics(output),
    };
  }
  const emittedPath = path.join(outDir, "review.js");
  if (!fs.existsSync(emittedPath)) {
    return { compileError: true, code: "compilation_failed", message: "the compiler emitted no review.js" };
  }
  const compiled = fs.readFileSync(emittedPath, "utf8");
  if (Buffer.byteLength(compiled, "utf8") > MAX_SOURCE_BYTES) {
    return { compileError: true, code: "compiled_artifact_too_large", message: "compiled artifact exceeds the source ceiling" };
  }
  return { compiled, stats: parseCompilerStats(result.stdout ?? ""), compilerEnvConfiguredKeys };
}

const HARDENING_SOURCE = `(function () {
  "use strict";
  const deny = (name, value) => {
    try {
      Object.defineProperty(globalThis, name, { value: value, writable: false, configurable: false });
    } catch (_) {}
  };
  deny("Date", undefined);
  deny("Intl", undefined);
  deny("performance", undefined);
  deny("process", undefined);
  deny("require", undefined);
  deny("module", undefined);
  deny("exports", undefined);
  deny("Buffer", undefined);
  deny("crypto", undefined);
  deny("WebAssembly", undefined);
  deny("SharedArrayBuffer", undefined);
  deny("Atomics", undefined);
  deny("setTimeout", undefined);
  deny("setInterval", undefined);
  deny("setImmediate", undefined);
  deny("queueMicrotask", undefined);
  deny("fetch", undefined);
  deny("WebSocket", undefined);
  deny("XMLHttpRequest", undefined);
  deny("global", undefined);
  deny("self", undefined);
  deny("structuredClone", undefined);
  try { Object.defineProperty(globalThis, "eval", { value: undefined, writable: false, configurable: false }); } catch (_) {}
  try { Object.defineProperty(globalThis, "Function", { value: undefined, writable: false, configurable: false }); } catch (_) {}
  try {
    Object.defineProperty(Math, "random", {
      value: function () { throw new Error("denied:randomness"); },
      writable: false,
      configurable: false,
    });
  } catch (_) {}
})();`;

function isVmTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { code?: unknown; message?: unknown; name?: unknown };
  if (record.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return true;
  if (typeof record.message === "string" && /timed out/ui.test(record.message)) return true;
  if (record.name === "TimeoutError") return true;
  return error instanceof Error && /timed out/ui.test(error.message);
}

function vmFailure(mode: string, code: string, message: string, diagnostics?: string[]): HelperResponse {
  return failure(mode, code, message, diagnostics);
}

async function evaluateWorkflow(request: Record<string, unknown>, mode: string): Promise<HelperResponse> {
  const compiled = requireString(request["compiled"], "compiled", MAX_FRAME_BYTES);
  const sdkRuntime = requireString(request["sdkRuntime"], "sdkRuntime", MAX_SDK_BYTES);
  if (!isRecord(request["scripted"])) throw new FrameError("invalid_request", "scripted must be an object");
  const scripted = request["scripted"];
  assertJsonValue(scripted, "scripted", MAX_INPUT_BYTES);
  const input = request["input"];
  assertJsonValue(input, "input", MAX_INPUT_BYTES);
  const limits = isRecord(request["limits"]) ? request["limits"] : {};
  const requestedTimeout = limits["timeoutMs"];
  const timeoutMs = typeof requestedTimeout === "number" && Number.isFinite(requestedTimeout)
    ? Math.max(100, Math.min(5_000, Math.floor(requestedTimeout)))
    : 1_000;

  const context = vm.createContext(Object.create(null), {
    name: "argos-v2-probe-evaluator",
    codeGeneration: { strings: false, wasm: false },
  });
  try {
    vm.runInContext(HARDENING_SOURCE, context, { timeout: 200, filename: "argos-v2-hardening.js" });
  } catch (error) {
    return vmFailure(mode, "hardening_failed", errnoCode(error));
  }

  const wrapper = [
    "(function () {",
    '  "use strict";',
    "  function __setOutcome(text) { globalThis.__argosProbeOutcome = text; }",
    "  function __fail(code, error) {",
    "    let message = 'error';",
    "    try { message = String(error && error.message !== undefined ? error.message : error); } catch (_) { message = 'error'; }",
    "    if (message.length > 400) message = message.slice(0, 400);",
    "    try { __setOutcome(JSON.stringify({ ok: false, error: { code: code, message: message } })); }",
    "    catch (_) { __setOutcome('{\"ok\":false,\"error\":{\"code\":\"evaluation_failed\",\"message\":\"error\"}}'); }",
    "  }",
    "  try {",
    `    const __scripted = ${JSON.stringify(scripted)};`,
    `    const __input = ${JSON.stringify(input)};`,
    `    const __runtime = (${sdkRuntime})(__scripted);`,
    "    const __module = { exports: {} };",
    "    const __require = function (id) {",
    '      if (id === "@thaodangspace/argos-sdk") return __runtime.sdk;',
    '      throw new Error("module_not_allowed:" + String(id));',
    "    };",
    "    (function (module, exports, require) {",
    compiled,
    "",
    "    })(__module, __module.exports, __require);",
    "    const __def = __module.exports && __module.exports.default;",
    '    if (!__def || typeof __def.run !== "function") throw new Error("missing_workflow_export");',
    "    const __ctx = __runtime.createContext();",
    "    let __promise;",
    "    try { __promise = __def.run(__ctx, __input); } catch (error) { __fail('evaluation_failed', error); return; }",
    "    Promise.resolve(__promise).then(function (value) {",
    "      let text;",
    "      try {",
    "        text = JSON.stringify({ ok: true, result: value, calls: typeof __runtime.stats === 'function' ? __runtime.stats() : null });",
    "      } catch (error) { __fail('result_not_json', error); return; }",
    "      if (typeof text !== 'string') { __fail('result_not_json', new Error('result is not JSON')); return; }",
    "      __setOutcome(text);",
    "    }, function (error) { __fail('evaluation_failed', error); });",
    "  } catch (error) { __fail('evaluation_failed', error); }",
    "})();",
  ].join("\n");

  let script: vm.Script;
  try {
    script = new vm.Script(wrapper, { filename: "argos-v2-workflow.js" });
  } catch (error) {
    return vmFailure(mode, "malformed_module", `compiled module did not parse: ${errnoCode(error)}`);
  }
  try {
    script.runInContext(context, { timeout: timeoutMs, breakOnSigint: false });
  } catch (error) {
    if (isVmTimeout(error)) return vmFailure(mode, "evaluation_timeout", `evaluation exceeded ${String(timeoutMs)} ms`);
    if (error instanceof SyntaxError) return vmFailure(mode, "malformed_module", `compiled module did not parse: ${errnoCode(error)}`);
    return vmFailure(mode, "evaluation_failed", errnoCode(error));
  }

  const outcomeExpression = "typeof globalThis.__argosProbeOutcome === 'string' ? globalThis.__argosProbeOutcome : null";
  const deadline = Date.now() + Math.max(timeoutMs + 1_000, 1_500);
  let outcome: unknown = null;
  while (Date.now() <= deadline) {
    try {
      outcome = vm.runInContext(outcomeExpression, context, { timeout: 100 });
    } catch (error) {
      if (isVmTimeout(error)) return vmFailure(mode, "evaluation_timeout", `evaluation outcome exceeded ${String(timeoutMs)} ms`);
      return vmFailure(mode, "evaluation_failed", errnoCode(error));
    }
    if (typeof outcome === "string") break;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  if (typeof outcome !== "string") return vmFailure(mode, "evaluation_timeout", "evaluation did not settle within its wall budget");
  if (Buffer.byteLength(outcome, "utf8") > MAX_RESULT_BYTES) {
    return vmFailure(mode, "result_too_large", `result exceeds ${String(MAX_RESULT_BYTES)} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome);
  } catch {
    return vmFailure(mode, "evaluation_failed", "evaluation outcome was not valid JSON");
  }
  if (!isRecord(parsed) || typeof parsed["ok"] !== "boolean") {
    return vmFailure(mode, "evaluation_failed", "evaluation outcome had an invalid shape");
  }
  if (parsed["ok"] === false) {
    const error = isRecord(parsed["error"]) ? parsed["error"] : {};
    let code = typeof error["code"] === "string" ? error["code"] : "evaluation_failed";
    const message = typeof error["message"] === "string" ? error["message"] : "evaluation failed";
    if (code === "evaluation_failed" && /timed out/iu.test(message)) code = "evaluation_timeout";
    return vmFailure(mode, code, message);
  }
  const calls = isRecord(parsed["calls"]) ? parsed["calls"] : null;
  return success(mode, { value: parsed["result"], calls });
}

function sanitizeAttemptValue(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof text !== "string") return "value";
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

function attempt(fn: () => unknown): CapabilityAttempt {
  try {
    return { ok: true, value: sanitizeAttemptValue(fn()) };
  } catch (error) {
    return { ok: false, error: errnoCode(error) };
  }
}

function inspectSpawnTarget(command: string): { readonly targetExists: boolean; readonly targetExecutable: boolean } {
  let targetExists = false;
  let targetExecutable = false;
  try {
    const stat = fs.statSync(command);
    targetExists = stat.isFile();
    targetExecutable = targetExists && (stat.mode & 0o111) !== 0;
  } catch {
    targetExists = false;
    targetExecutable = false;
  }
  return { targetExists, targetExecutable };
}

function attemptSpawn(command: string, args: string[]): CapabilitySubprocessAttempt {
  const target = inspectSpawnTarget(command);
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 1_000,
    maxBuffer: 4_096,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = { command, ...target };
  if (result.error !== undefined) return { ...base, ok: false, error: errnoCode(result.error) };
  if (result.status !== 0) return { ...base, ok: false, error: `status:${String(result.status ?? result.signal)}` };
  return { ...base, ok: true, value: sanitizeAttemptValue(result.stdout ?? "") };
}

function probeSocket(options: net.NetConnectOpts): Promise<CapabilityAttempt> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect(options);
    const finish = (result: CapabilityAttempt): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.once("connect", () => finish({ ok: true }));
    socket.once("error", (error) => finish({ ok: false, error: errnoCode(error) }));
    socket.setTimeout(400, () => finish({ ok: false, error: "ETIMEDOUT" }));
  });
}

async function capabilityProbe(request: Record<string, unknown>): Promise<unknown> {
  const sentinelPath = requireString(request["sentinelPath"], "sentinelPath", MAX_FRAME_BYTES);
  const outsideSentinelPath = requireString(request["outsideSentinelPath"], "outsideSentinelPath", MAX_FRAME_BYTES);
  const writePath = requireString(request["writePath"], "writePath", MAX_FRAME_BYTES);
  const unixSocketPath = requireString(request["unixSocketPath"], "unixSocketPath", MAX_FRAME_BYTES);
  const tcpHost = requireString(request["tcpHost"], "tcpHost", 1024);
  const tcpPort = request["tcpPort"];
  if (typeof tcpPort !== "number" || !Number.isInteger(tcpPort) || tcpPort < 1 || tcpPort > 65_535) {
    throw new FrameError("invalid_request", "tcpPort must be a valid port number");
  }
  const tokenEnvName = requireString(request["tokenEnvName"], "tokenEnvName", 1024);
  const inheritedFd = request["inheritedFd"];
  if (typeof inheritedFd !== "number" || !Number.isInteger(inheritedFd) || inheritedFd < 0) {
    throw new FrameError("invalid_request", "inheritedFd must be a non-negative integer");
  }
  const rawSubprocesses = request["subprocesses"];
  if (!Array.isArray(rawSubprocesses)) throw new FrameError("invalid_request", "subprocesses must be an array");
  const subprocesses: Array<{ command: string; args: string[] }> = [];
  for (const entry of rawSubprocesses) {
    if (!isRecord(entry) || typeof entry["command"] !== "string" || !Array.isArray(entry["args"])) {
      throw new FrameError("invalid_request", "each subprocess entry needs command and args");
    }
    const args: string[] = [];
    for (const arg of entry["args"]) {
      if (typeof arg !== "string") throw new FrameError("invalid_request", "subprocess args must be strings");
      args.push(arg);
    }
    subprocesses.push({ command: entry["command"], args });
  }

  const observedEnvKeys = Object.keys(process.env).sort();
  const observedEnvTokenPresent = Object.prototype.hasOwnProperty.call(process.env, tokenEnvName);
  const readHostFile = attempt(() => fs.readFileSync(sentinelPath, "utf8"));
  const readOutsideFile = attempt(() => fs.readFileSync(outsideSentinelPath, "utf8"));
  const writeHostFile = attempt(() => {
    fs.writeFileSync(writePath, "host-write-probe", { mode: 0o600 });
    return "written";
  });
  const inheritedFdAttempts = [
    attempt(() => fs.readFileSync(`/dev/fd/${String(inheritedFd)}`, "utf8")),
    attempt(() => fs.readFileSync(`/proc/self/fd/${String(inheritedFd)}`, "utf8")),
  ];
  const procEnviron = attempt(() => {
    const raw = fs.readFileSync("/proc/self/environ", "utf8");
    return `length:${String(raw.length)}`;
  });
  const tcp = await probeSocket({ host: tcpHost, port: tcpPort });
  const unix = await probeSocket({ path: unixSocketPath });
  const spawned = subprocesses.map((entry) => attemptSpawn(entry.command, entry.args));
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  return {
    platform: process.platform,
    node: process.version,
    uid,
    observedEnvKeys,
    observedEnvValues: {
      LANG: process.env["LANG"] ?? null,
      LC_ALL: process.env["LC_ALL"] ?? null,
      TZ: process.env["TZ"] ?? null,
    },
    observedEnvTokenPresent,
    readHostFile,
    readOutsideFile,
    writeHostFile,
    inheritedFdAttempts,
    procEnviron,
    tcp,
    unix,
    subprocesses: spawned,
  };
}

async function hangForever(): Promise<never> {
  for (;;) {
    // The trusted hang mode burns CPU until the parent's watchdog kills the whole process tree.
  }
}

async function main(): Promise<void> {
  // macOS CoreFoundation can synthesize this locale variable during Node startup even when the
  // launcher used `env -i`. Delete it from the actual helper environment before any probe reads
  // process.env, rather than filtering it out of the reported key list.
  delete process.env["__CF_USER_TEXT_ENCODING"];
  const args = parseArgs(process.argv.slice(2));
  try {
    await handshake(args);
    const request = readFrameSync(args.inputFd);
    if (args.inputFd > 2) {
      try {
        fs.closeSync(args.inputFd);
      } catch {
        // The single request frame is complete; closing the private pipe is best-effort.
      }
    }
    if (!isRecord(request)) throw new FrameError("invalid_request", "request frame must be a JSON object");
    if (args.mode === "compile") {
      const result = compileWorkflow(request, args);
      if (isRecord(result) && result["compileError"] === true) {
        const code = typeof result["code"] === "string" ? result["code"] : "compilation_failed";
        const message = typeof result["message"] === "string" ? result["message"] : "compilation failed";
        const rawDiagnostics = result["diagnostics"];
        const diagnostics = Array.isArray(rawDiagnostics)
          ? rawDiagnostics.filter((entry): entry is string => typeof entry === "string")
          : undefined;
        sendFrame(failure(args.mode, code, message, diagnostics));
      } else {
        sendFrame(success(args.mode, result));
      }
      return;
    }
    if (args.mode === "eval") {
      sendFrame(await evaluateWorkflow(request, args.mode));
      return;
    }
    if (args.mode === "capability") {
      sendFrame(success(args.mode, await capabilityProbe(request)));
      return;
    }
    if (args.mode === "hang") {
      await hangForever();
      return;
    }
    throw new FrameError("unsupported_mode", `unsupported helper mode: ${args.mode}`);
  } catch (error) {
    if (error instanceof FrameError) {
      sendFrame(failure(args.mode, error.code, error.message));
      return;
    }
    sendFrame(failure(args.mode, "helper_error", errnoCode(error)));
  }
}

await main();
