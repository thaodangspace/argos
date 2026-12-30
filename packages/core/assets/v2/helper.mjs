/**
 * Argos v2 supervised helper asset (workflow source is trusted; node:vm is only for deterministic
 * replay, not a security boundary).
 *
 * The trusted supervisor copies this file into a fresh per-run tool/work directory and launches it
 * as a separate Node helper process with a fixed minimal environment and sampled workload-tree
 * resource monitor. The helper waits for the launcher's activation barrier before reading exactly
 * one bounded length-prefixed JSON request over a private pipe, then writes exactly one bounded
 * response frame to stdout.
 *
 * Modes:
 *  - compile: validate the workflow source policy (only the pinned SDK import, one default export,
 *    no ambient APIs/Promise races/floating operations, immutable captures) and run only the pinned
 *    native TypeScript compiler with explicit flags. No project tsconfig or modules are resolved.
 *  - schema:  execute the compiled artifact inside a hardened node:vm context with only the pinned
 *    SDK runtime, extract and validate the input schema descriptor, and return no side effects.
 *
 * It never logs source, prompts or results to stderr and expects the launcher's exact minimal
 * environment (LANG=C, LC_ALL=C, TZ=UTC). Any mismatch or unsupported mode fails closed.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { spawnSync } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

const PROTOCOL_MAJOR = 1;
const CONTRACT_VERSION = 1;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_SDK_BYTES = 128 * 1024;
const MAX_COMPILED_BYTES = 768 * 1024;
const MAX_SCHEMA_BYTES = 16 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_DIAGNOSTIC_LINES = 20;
const MAX_DIAGNOSTIC_LINE_LENGTH = 400;
const COMPILE_TIMEOUT_MS = 30_000;
const VM_TIMEOUT_MS = 1_000;
const MIN_ENV_KEYS = ["LANG", "LC_ALL", "TZ"];
const MIN_ENV_VALUES = { LANG: "C", LC_ALL: "C", TZ: "UTC" };
const CHANNEL_PATTERN = /^[0-9a-f]{32}$/u;

class HelperError extends Error {
  constructor(code, message, diagnostics) {
    super(message);
    this.name = "HelperError";
    this.code = code;
    if (diagnostics !== undefined) this.diagnostics = diagnostics;
  }
}

class FrameError extends HelperError {
  constructor(code, message) {
    super(code, message);
    this.name = "FrameError";
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sha256HexText(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function byteLength(text) {
  return Buffer.byteLength(text, "utf8");
}

function createBranchContextHandle() {
  const storage = new AsyncLocalStorage();
  const run = (branch, fn) => storage.run(branch, fn);
  const get = () => storage.getStore();
  try {
    Object.setPrototypeOf(run, null);
    Object.setPrototypeOf(get, null);
  } catch {
    // Hardening the function prototypes is best-effort; the handle exposes only branch storage.
  }
  return Object.freeze(Object.assign(Object.create(null), { run, get }));
}

function parseArgs(argv) {
  const args = { mode: "unknown", handshake: false, inputFd: 0 };
  for (const arg of argv) {
    if (arg.startsWith("--mode=")) args.mode = arg.slice("--mode=".length);
    else if (arg.startsWith("--work-dir=")) args.workDir = arg.slice("--work-dir=".length);
    else if (arg.startsWith("--compiler=")) args.compiler = arg.slice("--compiler=".length);
    else if (arg.startsWith("--input-fd=")) args.inputFd = Number(arg.slice("--input-fd=".length));
    else if (arg === "--handshake" || arg === "--handshake=1") args.handshake = true;
  }
  if (!Number.isInteger(args.inputFd) || args.inputFd < 0 || args.inputFd > 64) args.inputFd = 0;
  return args;
}

function readExact(fd, length) {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    let bytes = 0;
    try {
      bytes = fs.readSync(fd, buffer, offset, length - offset, null);
    } catch (error) {
      const code = error && error.code;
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

function readFrameSync(fd) {
  const header = readExact(fd, 4);
  if (header === null) throw new FrameError("invalid_frame", "request pipe closed before a frame header");
  const length = header.readUInt32BE(0);
  if (length === 0) throw new FrameError("invalid_frame", "empty frame payload");
  if (length > MAX_FRAME_BYTES) {
    throw new FrameError(
      "frame_too_large",
      `declared frame length ${String(length)} exceeds ${String(MAX_FRAME_BYTES)} bytes`,
    );
  }
  const payload = readExact(fd, length);
  if (payload === null) throw new FrameError("invalid_frame", "request pipe closed inside a frame payload");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(payload);
  } catch {
    throw new FrameError("invalid_frame", "frame payload is not valid UTF-8");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new FrameError("invalid_frame", "frame payload is not valid JSON");
  }
  return parsed;
}

function writeAll(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    let written = 0;
    try {
      written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    } catch (error) {
      const code = error && error.code;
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

function encodeResponseFrame(response) {
  let payload = Buffer.from(JSON.stringify(response), "utf8");
  if (payload.length > MAX_FRAME_BYTES) {
    const fallback = failureResponse(
      response.channelId === undefined ? null : response.channelId,
      response.mode === undefined ? "unknown" : response.mode,
      "frame_too_large",
      "helper response exceeded the frame cap",
    );
    payload = Buffer.from(JSON.stringify(fallback), "utf8");
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function writeResponse(response) {
  writeAll(1, encodeResponseFrame(response));
}

function successResponse(channelId, mode, result) {
  return { protocol: PROTOCOL_MAJOR, version: CONTRACT_VERSION, type: "helper_response", channelId, mode, ok: true, result };
}

function failureResponse(channelId, mode, code, message, diagnostics) {
  const error = { code, message: String(message).slice(0, 500).replaceAll("\0", "") };
  if (Array.isArray(diagnostics) && diagnostics.length > 0) {
    error.diagnostics = diagnostics
      .slice(0, MAX_DIAGNOSTIC_LINES)
      .map((line) => String(line).slice(0, MAX_DIAGNOSTIC_LINE_LENGTH).replaceAll("\0", ""));
  }
  return { protocol: PROTOCOL_MAJOR, version: CONTRACT_VERSION, type: "helper_response", channelId, mode, ok: false, error };
}

function assertMinimalEnvironment() {
  // macOS CoreFoundation can synthesize this variable during Node startup; remove it from the
  // actual environment before verifying that nothing else leaked from the host.
  delete process.env["__CF_USER_TEXT_ENCODING"];
  const keys = Object.keys(process.env).sort();
  if (keys.length !== MIN_ENV_KEYS.length || keys.some((key, index) => key !== MIN_ENV_KEYS[index])) {
    throw new HelperError("isolation_unavailable", "helper observed an unexpected environment key set");
  }
  for (const key of MIN_ENV_KEYS) {
    if (process.env[key] !== MIN_ENV_VALUES[key]) {
      throw new HelperError("isolation_unavailable", `helper observed an unexpected ${key} value`);
    }
  }
}

function handshake(args) {
  if (!args.handshake) return;
  if (args.workDir === undefined) throw new HelperError("isolation_unavailable", "--work-dir is required with --handshake");
  const readyPath = path.join(args.workDir, ".ready");
  const goPath = path.join(args.workDir, ".go");
  fs.writeFileSync(readyPath, "ready", { mode: 0o600 });
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(goPath)) {
    if (Date.now() > deadline) {
      throw new HelperError("isolation_unavailable", "the launcher did not release the helper activation barrier");
    }
    pause(10);
  }
}

// ------------------------------------------------------------------ canonical JSON / schema bytes

function canonicalJson(value) {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "string") return JSON.stringify(value);
  if (kind === "number") {
    if (!Number.isFinite(value)) throw new HelperError("invalid_schema", "schema contains a non-finite number");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (kind === "boolean") return value === true ? "true" : "false";
  if (kind !== "object") throw new HelperError("invalid_schema", "schema descriptor is not finite JSON");
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new HelperError("invalid_schema", "schema descriptor must be a plain object");
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

function canonicalDigest(value) {
  const text = canonicalJson(value);
  return { digest: sha256HexText(text), bytes: byteLength(text) };
}

// ------------------------------------------------------------------ source policy validator

function isIdentifierStart(ch) {
  return /[$_\p{ID_Start}]/u.test(ch);
}

function isIdentifierPart(ch) {
  return /[$_\u200C\u200D\p{ID_Continue}]/u.test(ch);
}

const OPERATORS = [
  ">>>=", "===", "!==", ">>>", "<<=", ">>=", "**=", "&&=", "||=", "??=", "...",
  "=>", "==", "!=", "<=", ">=", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=",
  "&&", "||", "??", "?.", "**", "<<", ">>",
];

const REGEX_PREFIX_KEYWORDS = new Set([
  "return", "case", "throw", "typeof", "instanceof", "in", "of", "new", "delete", "void",
  "yield", "await", "else", "do",
]);

const FORBIDDEN_AMBIENTS = new Set([
  "process", "require", "module", "exports", "Buffer", "crypto", "fetch", "WebSocket",
  "XMLHttpRequest", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "Date",
  "Intl", "performance", "globalThis", "global", "self", "structuredClone", "eval", "Function",
  "WebAssembly", "SharedArrayBuffer", "Atomics", "console", "navigator", "localStorage",
  "sessionStorage", "__dirname", "__filename",
]);

const MUTATING_METHODS = new Set([
  "push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin", "set",
  "add", "delete", "clear", "assign", "defineProperty", "setPrototypeOf",
]);

const ASSIGNMENT_OPERATORS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??="]);

function tokenizeSource(source) {
  const tokens = [];
  let i = 0;

  function previousToken() {
    return tokens.length > 0 ? tokens[tokens.length - 1] : undefined;
  }

  function push(kind, value, start) {
    tokens.push({ kind, value, start });
  }

  function readString(quote) {
    const start = i;
    i += 1;
    let value = "";
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        const next = source[i + 1];
        if (next === undefined) {
          i += 1;
          break;
        }
        value += `\\${next}`;
        i += 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        break;
      }
      if (ch === "\n" || ch === "\r") break;
      value += ch;
      i += 1;
    }
    push("str", value, start);
  }

  function readTemplate() {
    push("tmpl", "", i);
    i += 1;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        i += 1;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        push("punct", "{", i);
        i += 2;
        scanTokens(true);
        continue;
      }
      i += 1;
    }
  }

  function readRegex() {
    const start = i;
    i += 1;
    let inClass = false;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "\n" || ch === "\r") return false;
      if (inClass) {
        if (ch === "]") inClass = false;
        i += 1;
        continue;
      }
      if (ch === "[") {
        inClass = true;
        i += 1;
        continue;
      }
      if (ch === "/") {
        i += 1;
        while (i < source.length && /[A-Za-z]/u.test(source[i])) i += 1;
        push("regex", source.slice(start, i), start);
        return true;
      }
      i += 1;
    }
    i = start;
    return false;
  }

  function scanTokens(stopAtTemplateBrace) {
    let braceDepth = 0;
    while (i < source.length) {
      const ch = source[i];
      if (/\s/u.test(ch) || ch === "\uFEFF") {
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
      if (stopAtTemplateBrace && ch === "}") {
        if (braceDepth === 0) {
          push("punct", "}", i);
          i += 1;
          return;
        }
        braceDepth -= 1;
        push("punct", "}", i);
        i += 1;
        continue;
      }
      if (ch === "{") {
        braceDepth += 1;
        push("punct", "{", i);
        i += 1;
        continue;
      }
      if (ch === "}") {
        if (braceDepth > 0) braceDepth -= 1;
        push("punct", "}", i);
        i += 1;
        continue;
      }
      if (ch === "'" || ch === "\"") {
        readString(ch);
        continue;
      }
      if (ch === "`") {
        readTemplate();
        continue;
      }
      if (ch === "/") {
        const prev = previousToken();
        const regexAllowed =
          prev === undefined ||
          prev.kind === "punct" && (prev.value === "(" || prev.value === "[" || prev.value === "{" || prev.value === "," || prev.value === ";" || prev.value === "=" || prev.value === ":" || prev.value === "!" || prev.value === "?" || prev.value === "&&" || prev.value === "||" || prev.value === "??" || prev.value === "=>") ||
          prev.kind === "id" && REGEX_PREFIX_KEYWORDS.has(prev.value);
        if (regexAllowed) {
          const before = i;
          if (!readRegex()) {
            i = before;
            push("punct", "/", i);
            i += 1;
            continue;
          }
          continue;
        }
        push("punct", "/", i);
        i += 1;
        continue;
      }
      if (isIdentifierStart(ch)) {
        const start = i;
        let end = i + 1;
        while (end < source.length && isIdentifierPart(source[end])) end += 1;
        push("id", source.slice(start, end), start);
        i = end;
        continue;
      }
      if (/[0-9]/u.test(ch)) {
        const start = i;
        let end = i + 1;
        while (end < source.length && /[0-9A-Za-z._]/u.test(source[end])) end += 1;
        push("num", source.slice(start, end), start);
        i = end;
        continue;
      }
      const operator = OPERATORS.find((candidate) => source.startsWith(candidate, i));
      if (operator !== undefined) {
        push("punct", operator, i);
        i += operator.length;
        continue;
      }
      push("punct", ch, i);
      i += 1;
    }
  }

  scanTokens(false);
  return tokens;
}

function tokenIs(token, kind, value) {
  return token !== undefined && token.kind === kind && token.value === value;
}

function tokenValueIs(token, value) {
  return token !== undefined && (token.kind === "punct" || token.kind === "id") && token.value === value;
}

function matchingClose(tokens, openIndex, open, close) {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "punct") continue;
    if (token.value === open) depth += 1;
    else if (token.value === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function lineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

function positionAt(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid] <= offset) low = mid + 1;
    else high = mid - 1;
  }
  const line = Math.max(1, high + 1);
  const column = offset - starts[Math.max(0, high)] + 1;
  return { line, column };
}

function location(starts, token) {
  const pos = positionAt(starts, token.start);
  return `${String(pos.line)}:${String(pos.column)}`;
}

function tokenLine(starts, token) {
  return positionAt(starts, token.start).line;
}

function isStatementStartToken(token) {
  if (token === undefined) return false;
  if (token.kind === "punct") return token.value === "}" || token.value === ";";
  return token.kind === "id" && (
    token.value === "const" || token.value === "let" || token.value === "var" ||
    token.value === "function" || token.value === "return" || token.value === "if" ||
    token.value === "for" || token.value === "while" || token.value === "export" ||
    token.value === "import" || token.value === "class" || token.value === "throw" ||
    token.value === "try" || token.value === "switch"
  );
}

function findEntryEnd(tokens, start, end) {
  let depth = 0;
  for (let index = start; index < end; index += 1) {
    const token = tokens[index];
    if (token.kind !== "punct") continue;
    if (token.value === "(" || token.value === "[" || token.value === "{") depth += 1;
    else if (token.value === ")" || token.value === "]" || token.value === "}") {
      if (depth === 0) return index;
      depth -= 1;
    } else if (token.value === "," && depth === 0) {
      return index;
    }
  }
  return end;
}

function patternSegmentBindings(tokens, start, end, names) {
  if (start >= end) return;
  let cursor = start;
  if (tokenIs(tokens[cursor], "punct", "...")) {
    cursor += 1;
    if (cursor < end && tokens[cursor].kind === "id") names.push(tokens[cursor].value);
    return;
  }
  const first = tokens[cursor];
  if (first.kind === "punct" && (first.value === "{" || first.value === "[")) {
    const opener = first.value;
    const closer = opener === "{" ? "}" : "]";
    const close = matchingClose(tokens, cursor, opener, closer);
    if (close >= 0 && close < end) {
      for (const name of collectPatternBindings(tokens, cursor, close + 1)) names.push(name);
    }
    return;
  }
  if (first.kind !== "id") return;
  const next = tokens[cursor + 1];
  if (tokenIs(next, "punct", ":")) {
    const entryEnd = findEntryEnd(tokens, cursor + 2, end);
    patternSegmentBindings(tokens, cursor + 2, entryEnd, names);
    return;
  }
  names.push(first.value);
}

function collectPatternBindings(tokens, start, end) {
  const names = [];
  const opener = tokens[start];
  if (tokenIs(opener, "punct", "{")) {
    let cursor = start + 1;
    while (cursor < end - 1) {
      if (tokenIs(tokens[cursor], "punct", ",")) {
        cursor += 1;
        continue;
      }
      const entryEnd = findEntryEnd(tokens, cursor, end - 1);
      patternSegmentBindings(tokens, cursor, entryEnd, names);
      cursor = entryEnd;
    }
    return names;
  }
  if (tokenIs(opener, "punct", "[")) {
    let cursor = start + 1;
    while (cursor < end - 1) {
      if (tokenIs(tokens[cursor], "punct", ",")) {
        cursor += 1;
        continue;
      }
      const entryEnd = findEntryEnd(tokens, cursor, end - 1);
      patternSegmentBindings(tokens, cursor, entryEnd, names);
      cursor = entryEnd;
    }
    return names;
  }
  return names;
}

function splitTopLevelRanges(tokens, start, end, trackAngles) {
  const ranges = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let rangeStart = start;
  for (let index = start; index < end; index += 1) {
    const token = tokens[index];
    if (token.kind !== "punct") continue;
    const value = token.value;
    if (value === "(") paren += 1;
    else if (value === ")") {
      if (paren > 0) paren -= 1;
    } else if (value === "[") bracket += 1;
    else if (value === "]") {
      if (bracket > 0) bracket -= 1;
    } else if (value === "{") brace += 1;
    else if (value === "}") {
      if (brace > 0) brace -= 1;
    } else if (trackAngles && value === "<") angle += 1;
    else if (trackAngles && value === ">") {
      if (angle > 0) angle -= 1;
    } else if (value === "," && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      if (index > rangeStart) ranges.push([rangeStart, index]);
      rangeStart = index + 1;
    }
  }
  if (end > rangeStart) ranges.push([rangeStart, end]);
  return ranges;
}

function rangeHasTopLevel(tokens, range, kind, value) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  for (let index = range[0]; index < range[1]; index += 1) {
    const token = tokens[index];
    if (token.kind === "punct") {
      if (token.value === "(") paren += 1;
      else if (token.value === ")") {
        if (paren > 0) paren -= 1;
      } else if (token.value === "[") bracket += 1;
      else if (token.value === "]") {
        if (bracket > 0) bracket -= 1;
      } else if (token.value === "{") brace += 1;
      else if (token.value === "}") {
        if (brace > 0) brace -= 1;
      } else if (token.value === "<") angle += 1;
      else if (token.value === ">") {
        if (angle > 0) angle -= 1;
      }
    }
    if (paren === 0 && bracket === 0 && brace === 0 && angle === 0 && token.kind === kind && token.value === value) {
      return true;
    }
  }
  return false;
}

function readInitializerEnd(tokens, start, end, starts) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let cursor = start;
  let previousLine = start > 0 ? tokenLine(starts, tokens[start - 1]) : 0;
  while (cursor < end) {
    const token = tokens[cursor];
    const currentLine = tokenLine(starts, token);
    if (token.kind === "punct") {
      if (token.value === "(") paren += 1;
      else if (token.value === ")") {
        if (paren === 0 && bracket === 0 && brace === 0) return cursor;
        if (paren > 0) paren -= 1;
      } else if (token.value === "[") bracket += 1;
      else if (token.value === "]") {
        if (bracket === 0 && paren === 0 && brace === 0) return cursor;
        if (bracket > 0) bracket -= 1;
      } else if (token.value === "{") brace += 1;
      else if (token.value === "}") {
        if (brace === 0 && paren === 0 && bracket === 0) return cursor;
        if (brace > 0) brace -= 1;
      } else if (paren === 0 && bracket === 0 && brace === 0 && (token.value === "," || token.value === ";")) {
        return cursor;
      }
    }
    if (
      cursor > start &&
      paren === 0 && bracket === 0 && brace === 0 &&
      currentLine > previousLine && isStatementStartToken(token)
    ) {
      return cursor;
    }
    previousLine = currentLine;
    cursor += 1;
  }
  return cursor;
}

function collectDeclarations(tokens, starts) {
  const declarations = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "id") continue;
    if (token.value === "const" || token.value === "let" || token.value === "var") {
      const kind = token.value;
      let cursor = index + 1;
      while (cursor < tokens.length) {
        let names = [];
        let nameIndex = -1;
        let destructured = false;
        const current = tokens[cursor];
        if (tokenIs(current, "punct", "{")) {
          const close = matchingClose(tokens, cursor, "{", "}");
          if (close < 0) break;
          names = collectPatternBindings(tokens, cursor, close + 1);
          destructured = true;
          cursor = close + 1;
        } else if (tokenIs(current, "punct", "[")) {
          const close = matchingClose(tokens, cursor, "[", "]");
          if (close < 0) break;
          names = collectPatternBindings(tokens, cursor, close + 1);
          destructured = true;
          cursor = close + 1;
        } else if (current.kind === "id") {
          nameIndex = cursor;
          names = [current.value];
          cursor += 1;
        } else {
          break;
        }
        if (tokenIs(tokens[cursor], "punct", "?")) cursor += 1;
        if (tokenIs(tokens[cursor], "punct", ":")) {
          cursor += 1;
          let paren = 0;
          let bracket = 0;
          let brace = 0;
          let angle = 0;
          while (cursor < tokens.length) {
            const typeToken = tokens[cursor];
            if (typeToken.kind === "punct") {
              const value = typeToken.value;
              if (value === "(") paren += 1;
              else if (value === ")") {
                if (paren === 0) break;
                paren -= 1;
              } else if (value === "[") bracket += 1;
              else if (value === "]") {
                if (bracket === 0) break;
                bracket -= 1;
              } else if (value === "{") brace += 1;
              else if (value === "}") {
                if (brace === 0) break;
                brace -= 1;
              } else if (value === "<") angle += 1;
              else if (value === ">") {
                if (angle > 0) angle -= 1;
              } else if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
                if (value === "=" || value === "," || value === ";" || value === ")") break;
              }
            } else if (typeToken.kind === "id" && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
              if (typeToken.value === "of" || typeToken.value === "in") break;
            }
            cursor += 1;
          }
        }
        let initializer = null;
        let initializerStart = -1;
        if (tokenIs(tokens[cursor], "punct", "=")) {
          cursor += 1;
          initializerStart = cursor;
          const end = readInitializerEnd(tokens, cursor, tokens.length, starts);
          initializer = tokens.slice(cursor, end);
          cursor = end;
        }
        for (const name of names) {
          declarations.push({
            name,
            kind,
            index,
            nameIndex: nameIndex >= 0 && names.length === 1 ? nameIndex : -1,
            initializer,
            initializerStart,
            destructured,
          });
        }
        if (tokenIs(tokens[cursor], "punct", ",")) {
          cursor += 1;
          continue;
        }
        if (tokenIs(tokens[cursor], "punct", ";")) cursor += 1;
        break;
      }
    } else if (token.value === "function") {
      const nameToken = tokens[index + 1];
      if (nameToken !== undefined && nameToken.kind === "id") {
        declarations.push({
          name: nameToken.value,
          kind: "function",
          index,
          nameIndex: index + 1,
          initializer: null,
          initializerStart: -1,
          destructured: false,
        });
      }
    }
  }
  return declarations;
}

function isPrimitiveLiteral(initializer) {
  if (initializer === null || initializer.length === 0) return false;
  if (initializer.length === 1) {
    const only = initializer[0];
    if (only.kind === "str" || only.kind === "num" || only.kind === "tmpl") return true;
    if (only.kind === "id" && (only.value === "true" || only.value === "false" || only.value === "null")) return true;
    return false;
  }
  if (initializer.length === 2) {
    const first = initializer[0];
    const second = initializer[1];
    return first.kind === "punct" && (first.value === "-" || first.value === "+") && second.kind === "num";
  }
  return false;
}

function initializerIsFunctionLike(initializer) {
  if (initializer === null || initializer.length === 0) return false;
  const first = initializer[0];
  if (first.kind === "id" && (first.value === "async" || first.value === "function" || first.value === "class")) return true;
  for (let index = 0; index < initializer.length; index += 1) {
    const token = initializer[index];
    if (token.kind === "punct" && token.value === "=>") return true;
    if (token.kind === "id" && token.value === "function") return true;
  }
  return false;
}

function initializerIsDirectFunctionExpression(initializer) {
  if (initializer === null || initializer.length === 0) return false;
  const first = initializer[0];
  if (first.kind === "id" && first.value === "function") return true;
  if (first.kind === "id" && first.value === "async") {
    const second = initializer[1];
    if (second === undefined) return false;
    if (second.kind === "id" && second.value === "function") return true;
    if (second.kind === "punct" && second.value === "(") return true;
    if (second.kind === "id" && tokenIs(initializer[2], "punct", "=>")) return true;
    return false;
  }
  if (first.kind === "id" && tokenIs(initializer[1], "punct", "=>")) return true;
  if (first.kind === "punct" && first.value === "(") {
    const close = matchingClose(initializer, 0, "(", ")");
    if (close < 0) return false;
    let cursor = close + 1;
    if (tokenIs(initializer[cursor], "punct", ":")) {
      cursor += 1;
      let paren = 0;
      let bracket = 0;
      let brace = 0;
      let angle = 0;
      while (cursor < initializer.length) {
        const token = initializer[cursor];
        if (token.kind === "punct") {
          const value = token.value;
          if (value === "(") paren += 1;
          else if (value === ")") { if (paren > 0) paren -= 1; }
          else if (value === "[") bracket += 1;
          else if (value === "]") { if (bracket > 0) bracket -= 1; }
          else if (value === "{") { if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) break; brace += 1; }
          else if (value === "}") { if (brace > 0) brace -= 1; }
          else if (value === "<") angle += 1;
          else if (value === ">") { if (angle > 0) angle -= 1; }
          else if (value === "=>" && paren === 0 && bracket === 0 && brace === 0 && angle === 0) break;
        }
        cursor += 1;
      }
    }
    return tokenIs(initializer[cursor], "punct", "=>") || tokenIs(initializer[cursor], "punct", "{");
  }
  return false;
}

function initializerIsCollectionLiteral(initializer) {
  if (initializer === null || initializer.length === 0) return false;
  const first = initializer[0];
  return first.kind === "punct" && (first.value === "{" || first.value === "[");
}

function findDefaultWorkflowObject(tokens) {
  for (let index = 0; index < tokens.length; index += 1) {
    if (!tokenIs(tokens[index], "id", "export")) continue;
    if (tokens[index - 1] !== undefined && tokenIs(tokens[index - 1], "punct", ".")) continue;
    if (!tokenIs(tokens[index + 1], "id", "default")) continue;
    let cursor = index + 2;
    while (cursor < tokens.length) {
      const token = tokens[cursor];
      if (tokenIs(token, "id", "workflow")) {
        cursor += 1;
        continue;
      }
      break;
    }
    if (!tokenIs(tokens[cursor], "punct", "(")) return { object: null, balanced: true };
    const callClose = matchingClose(tokens, cursor, "(", ")");
    if (callClose < 0) return { object: null, balanced: false };
    const argument = tokens[cursor + 1];
    if (!tokenIs(argument, "punct", "{")) return { object: null, balanced: true };
    const objectOpen = cursor + 1;
    const objectClose = matchingClose(tokens, objectOpen, "{", "}");
    if (objectClose < 0 || objectClose > callClose) return { object: null, balanced: false };
    return { object: { open: objectOpen, close: objectClose }, balanced: true };
  }
  return { object: null, balanced: true };
}

function parseRunMethodAt(tokens, starts, index) {
  if (!tokenIs(tokens[index], "id", "run")) return null;
  if (!tokenIs(tokens[index + 1], "punct", "(")) return null;
  const prev = tokens[index - 1];
  const isAsync = tokenIs(prev, "id", "async");
  const plausible = isAsync || tokenIs(prev, "punct", "{") || tokenIs(prev, "punct", ",");
  if (!plausible) return null;
  const close = matchingClose(tokens, index + 1, "(", ")");
  if (close < 0) return null;
  let bodyOpen = close + 1;
  if (tokenIs(tokens[bodyOpen], "punct", ":")) {
    let cursor = bodyOpen + 1;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let angle = 0;
    while (cursor < tokens.length) {
      const typeToken = tokens[cursor];
      if (typeToken.kind === "punct") {
        const value = typeToken.value;
        if (value === "(") paren += 1;
        else if (value === ")") { if (paren > 0) paren -= 1; }
        else if (value === "[") bracket += 1;
        else if (value === "]") { if (bracket > 0) bracket -= 1; }
        else if (value === "{") {
          if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) break;
          brace += 1;
        } else if (value === "}") {
          if (brace > 0) brace -= 1;
          else break;
        } else if (value === "<") angle += 1;
        else if (value === ">") { if (angle > 0) angle -= 1; }
      }
      cursor += 1;
    }
    bodyOpen = cursor;
  }
  if (!tokenIs(tokens[bodyOpen], "punct", "{")) return null;
  const bodyClose = matchingClose(tokens, bodyOpen, "{", "}");
  if (bodyClose < 0) return null;
  const params = splitTopLevelRanges(tokens, index + 2, close, true);
  const runCaptures = new Set();
  let contextName = "ctx";
  if (params.length > 0) {
    const contextRange = params[0];
    const contextFirst = tokens[contextRange[0]];
    if (contextFirst === undefined || contextFirst.kind !== "id") {
      throw new HelperError(
        "unsupported_closure",
        `workflow run context parameter must be a simple binding (${location(starts, contextFirst ?? tokens[index])})`,
        [`unsupported_closure at ${location(starts, contextFirst ?? tokens[index])}`],
      );
    }
    if (rangeHasTopLevel(tokens, contextRange, "punct", "=")) {
      throw new HelperError(
        "unsupported_closure",
        `workflow run context parameter cannot have a default value (${location(starts, contextFirst)})`,
        [`unsupported_closure at ${location(starts, contextFirst)}`],
      );
    }
    contextName = contextFirst.value;
  }
  if (params.length > 2) {
    const extra = tokens[params[2][0]];
    throw new HelperError(
      "unsupported_closure",
      `workflow run accepts at most two parameters (${location(starts, extra)})`,
      [`unsupported_closure at ${location(starts, extra)}`],
    );
  }
  if (params.length === 2) {
    const inputRange = params[1];
    const inputFirst = tokens[inputRange[0]];
    if (inputFirst === undefined) return null;
    if (tokenIs(inputFirst, "punct", "{") || tokenIs(inputFirst, "punct", "[")) {
      const opener = inputFirst.value;
      const closer = opener === "{" ? "}" : "]";
      const closePattern = matchingClose(tokens, inputRange[0], opener, closer);
      if (closePattern < 0) return null;
      for (const name of collectPatternBindings(tokens, inputRange[0], closePattern + 1)) {
        runCaptures.add(name);
      }
    } else if (inputFirst.kind === "id") {
      runCaptures.add(inputFirst.value);
    } else {
      return null;
    }
    if (rangeHasTopLevel(tokens, inputRange, "punct", "=")) {
      throw new HelperError(
        "unsupported_closure",
        `workflow run input parameter cannot have a default value (${location(starts, inputFirst)})`,
        [`unsupported_closure at ${location(starts, inputFirst)}`],
      );
    }
  }
  return {
    contextName,
    runCaptures,
    bodyStart: bodyOpen + 1,
    bodyEnd: bodyClose,
    runTokenIndex: index,
    bodyOpen,
    signatureStart: index + 1,
    signatureEnd: close + 1,
    asyncTokenIndex: isAsync ? index - 1 : -1,
  };
}

function parseRunSignature(tokens, starts) {
  const found = findDefaultWorkflowObject(tokens);
  if (found.object === null) {
    if (!found.balanced) return null;
    throw new HelperError(
      "unsupported_closure",
      "workflow default export must be an inline workflow definition object",
      ["unsupported_closure at 1:1"],
    );
  }
  const { open, close } = found.object;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let index = open + 1; index < close; index += 1) {
    const token = tokens[index];
    if (token.kind === "punct") {
      if (token.value === "(") paren += 1;
      else if (token.value === ")") { if (paren > 0) paren -= 1; }
      else if (token.value === "[") bracket += 1;
      else if (token.value === "]") { if (bracket > 0) bracket -= 1; }
      else if (token.value === "{") brace += 1;
      else if (token.value === "}") { if (brace > 0) brace -= 1; }
    }
    if (paren !== 0 || bracket !== 0 || brace !== 0) continue;
    if (!tokenIs(token, "id", "run")) continue;
    if (tokenIs(tokens[index + 1], "punct", ":")) {
      const prev = tokens[index - 1];
      if (tokenIs(prev, "punct", "{") || tokenIs(prev, "punct", ",")) {
        throw new HelperError(
          "unsupported_closure",
          `workflow run property form is not supported (${location(starts, token)})`,
          [`unsupported_closure at ${location(starts, token)}`],
        );
      }
    }
    if (tokenIs(tokens[index + 1], "punct", "(")) {
      const method = parseRunMethodAt(tokens, starts, index);
      if (method !== null) return method;
    }
  }
  throw new HelperError(
    "workflow_error",
    `workflow run method is not supported (${location(starts, tokens[open])})`,
    [`workflow_error at ${location(starts, tokens[open])}`],
  );
}

function isAwaitedOrReturned(tokens, tokenIndex, expressionArrowIndices) {
  let index = tokenIndex - 1;
  while (index >= 0 && tokenIs(tokens[index], "punct", "(")) index -= 1;
  const before = tokens[index];
  if (before === undefined) return false;
  if (before.kind === "id" && (before.value === "await" || before.value === "return")) return true;
  if (before.kind === "punct" && before.value === "=>") return expressionArrowIndices.has(index);
  return false;
}

function findParallelCallbacks(tokens, starts, contextName) {
  const callbacks = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (!tokenIs(tokens[index], "id", contextName)) continue;
    const prev = tokens[index - 1];
    if (tokenIs(prev, "punct", ".") || tokenIs(prev, "punct", "?.")) continue;
    if (!tokenIs(tokens[index + 1], "punct", ".")) continue;
    if (!tokenIs(tokens[index + 2], "id", "parallel")) continue;
    if (!tokenIs(tokens[index + 3], "punct", "(")) continue;
    const close = matchingClose(tokens, index + 3, "(", ")");
    if (close < 0) continue;
    const args = splitTopLevelRanges(tokens, index + 4, close, false);
    if (args.length < 2) continue;
    const callbackRange = args[1];
    const callback = parseCallback(tokens, callbackRange[0], callbackRange[1], starts);
    if (callback === null) {
      const at = tokens[callbackRange[0]] ?? tokens[index];
      throw new HelperError(
        "unsupported_closure",
        `parallel callback is not a supported function expression (${location(starts, at)})`,
        [`unsupported_closure at ${location(starts, at)}`],
      );
    }
    callbacks.push(callback);
  }
  return callbacks;
}

function parseCallback(tokens, argStart, argEnd, starts) {
  void starts;
  let cursor = argStart;
  if (cursor >= argEnd) return null;
  let isAsync = false;
  let asyncTokenIndex = -1;
  if (tokenIs(tokens[cursor], "id", "async")) {
    isAsync = true;
    asyncTokenIndex = cursor;
    cursor += 1;
  }
  if (tokenIs(tokens[cursor], "id", "function")) {
    cursor += 1;
    if (tokenIs(tokens[cursor], "punct", "*")) return null;
    if (cursor < argEnd && tokens[cursor].kind === "id") cursor += 1;
  }
  const params = new Set();
  if (tokenIs(tokens[cursor], "punct", "(")) {
    const close = matchingClose(tokens, cursor, "(", ")");
    if (close < 0 || close >= argEnd) return null;
    const paramRanges = splitTopLevelRanges(tokens, cursor + 1, close, true);
    for (const range of paramRanges) {
      const first = tokens[range[0]];
      if (first === undefined) continue;
      if (first.kind !== "id") return null;
      if (rangeHasTopLevel(tokens, range, "punct", "=")) return null;
      if (rangeHasTopLevel(tokens, range, "punct", "...")) return null;
      params.add(first.value);
    }
    cursor = close + 1;
  } else if (tokenIs(tokens[cursor], "punct", "{" ) || tokenIs(tokens[cursor], "punct", "[")) {
    return null;
  } else if (cursor < argEnd && tokens[cursor].kind === "id") {
    params.add(tokens[cursor].value);
    cursor += 1;
    if (tokenIs(tokens[cursor], "punct", "=")) return null;
  } else {
    return null;
  }
  if (tokenIs(tokens[cursor], "punct", ":")) {
    let index = cursor + 1;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let angle = 0;
    while (index < argEnd) {
      const token = tokens[index];
      if (token.kind === "punct") {
        const value = token.value;
        if (value === "(") paren += 1;
        else if (value === ")") {
          if (paren > 0) paren -= 1;
        } else if (value === "[") bracket += 1;
        else if (value === "]") {
          if (bracket > 0) bracket -= 1;
        } else if (value === "{") {
          if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) break;
          brace += 1;
        } else if (value === "}") {
          if (brace > 0) brace -= 1;
        } else if (value === "<") angle += 1;
        else if (value === ">") {
          if (angle > 0) angle -= 1;
        } else if (value === "=>" && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
          break;
        }
      }
      index += 1;
    }
    cursor = index;
  }
  let arrowIndex = -1;
  let expressionBody = false;
  if (tokenIs(tokens[cursor], "punct", "=>")) {
    arrowIndex = cursor;
    cursor += 1;
  } else if (tokenIs(tokens[cursor], "punct", "{")) {
    // Function expression body without an arrow.
  } else {
    return null;
  }
  if (cursor >= argEnd) return null;
  if (tokenIs(tokens[cursor], "punct", "{")) {
    const close = matchingClose(tokens, cursor, "{", "}");
    if (close < 0 || close >= argEnd) return null;
    return {
      params,
      isAsync,
      asyncTokenIndex,
      bodyStart: cursor + 1,
      bodyEnd: close,
      arrowIndex,
      expressionBody,
    };
  }
  expressionBody = true;
  return {
    params,
    isAsync,
    asyncTokenIndex,
    bodyStart: cursor,
    bodyEnd: argEnd,
    arrowIndex,
    expressionBody,
  };
}

function mutatingUse(tokens, index) {
  const token = tokens[index];
  if (token === undefined || token.kind !== "id") return { root: false, nested: false };
  const prev = tokens[index - 1];
  const next = tokens[index + 1];
  if (tokenIs(prev, "punct", "++") || tokenIs(prev, "punct", "--")) return { root: true, nested: false };
  if (prev !== undefined && prev.kind === "id" && prev.value === "delete") return { root: true, nested: false };
  if (next !== undefined && next.kind === "punct" && ASSIGNMENT_OPERATORS.has(next.value)) {
    return { root: true, nested: false };
  }
  if (next !== undefined && next.kind === "punct" && (next.value === "++" || next.value === "--")) {
    return { root: true, nested: false };
  }
  if (next !== undefined && next.kind === "id" && (next.value === "of" || next.value === "in")) {
    return { root: true, nested: false };
  }
  let cursor = index;
  for (;;) {
    const currentNext = tokens[cursor + 1];
    if (currentNext === undefined) break;
    if (cursor !== index && currentNext.kind === "punct") {
      if (ASSIGNMENT_OPERATORS.has(currentNext.value)) return { root: false, nested: true };
      if (currentNext.value === "++" || currentNext.value === "--") return { root: false, nested: true };
    }
    if (currentNext.kind === "punct" && currentNext.value === "[") {
      const close = matchingClose(tokens, cursor + 1, "[", "]");
      if (close < 0) break;
      const selector = tokens.slice(cursor + 2, close);
      if (
        selector.length === 1 &&
        selector[0].kind === "str" &&
        MUTATING_METHODS.has(selector[0].value)
      ) {
        return { root: false, nested: true };
      }
      cursor = close;
      continue;
    }
    if (
      currentNext.kind === "punct" &&
      currentNext.value === "?." &&
      tokenIs(tokens[cursor + 2], "punct", "[")
    ) {
      const close = matchingClose(tokens, cursor + 2, "[", "]");
      if (close < 0) break;
      const selector = tokens.slice(cursor + 3, close);
      if (
        selector.length === 1 &&
        selector[0].kind === "str" &&
        MUTATING_METHODS.has(selector[0].value)
      ) {
        return { root: false, nested: true };
      }
      cursor = close;
      continue;
    }
    if (currentNext.kind === "punct" && (currentNext.value === "." || currentNext.value === "?.")) {
      const prop = tokens[cursor + 2];
      if (prop === undefined || prop.kind !== "id") break;
      const afterProp = tokens[cursor + 3];
      if (afterProp !== undefined && afterProp.kind === "punct" && afterProp.value === "(") {
        if (MUTATING_METHODS.has(prop.value)) return { root: false, nested: true };
        break;
      }
      if (
        afterProp !== undefined && afterProp.kind === "punct" &&
        afterProp.value === "?." && tokenIs(tokens[cursor + 4], "punct", "(")
      ) {
        if (MUTATING_METHODS.has(prop.value)) return { root: false, nested: true };
        break;
      }
      cursor += 2;
      continue;
    }
    break;
  }
  return { root: false, nested: false };
}

function tokenReferencesAny(tokensSlice, names) {
  for (const token of tokensSlice) {
    if (token.kind === "id" && names.has(token.value)) return true;
  }
  return false;
}

function initializerAliasesCaptured(tokensSlice, sourceNames) {
  for (let index = 0; index < tokensSlice.length; index += 1) {
    const token = tokensSlice[index];
    if (token.kind !== "id" || !sourceNames.has(token.value)) continue;
    const next = tokensSlice[index + 1];
    if (next !== undefined && next.kind === "punct" && (next.value === "." || next.value === "?.")) {
      const prop = tokensSlice[index + 2];
      const after = tokensSlice[index + 3];
      if (prop !== undefined && prop.kind === "id" && after !== undefined && after.kind === "punct" && after.value === "(") {
        continue;
      }
    }
    return true;
  }
  return false;
}

function validateCaptures(tokens, starts, declarations, runSig, callbacks, contextName) {
  if (callbacks.length === 0) return;
  const contextSet = new Set([contextName]);
  for (const callback of callbacks) {
    const bodyStart = callback.bodyStart;
    const bodyEnd = callback.bodyEnd;
    const localDeclarations = declarations.filter((entry) => entry.index >= bodyStart && entry.index < bodyEnd);
    const localNames = new Set(localDeclarations.map((entry) => entry.name));
    const localNameIndexes = new Set();
    for (const entry of localDeclarations) {
      if (entry.nameIndex >= 0) localNameIndexes.add(entry.nameIndex);
    }
    const tainted = new Set();
    const captureSources = new Set();
    const enclosingParams = new Set();
    for (const other of callbacks) {
      if (other === callback) continue;
      if (other.bodyStart <= bodyStart && other.bodyEnd >= bodyEnd) {
        for (const param of other.params) {
          enclosingParams.add(param);
          captureSources.add(param);
        }
      }
    }
    if (runSig !== null) {
      for (const name of runSig.runCaptures) {
        if (!contextSet.has(name)) captureSources.add(name);
      }
    }
    for (const param of callback.params) captureSources.add(param);

    for (let index = bodyStart; index < bodyEnd; index += 1) {
      const token = tokens[index];
      if (token.kind !== "id") continue;
      const before = tokens[index - 1];
      const after = tokens[index + 1];
      if (tokenIs(before, "punct", ".") || tokenIs(before, "punct", "?.")) continue;
      if (after !== undefined && tokenIs(after, "punct", ":") && (tokenIs(before, "punct", "{") || tokenIs(before, "punct", ","))) continue;
      if (callback.params.has(token.value)) {
        const mutation = mutatingUse(tokens, index);
        if (mutation.nested) {
          throw new HelperError(
            "shared_mutation",
            `parallel branch mutates its input parameter (${location(starts, token)})`,
            [`shared_mutation at ${location(starts, token)}`],
          );
        }
        continue;
      }
      if (contextSet.has(token.value)) continue;
      if (localNames.has(token.value)) continue;
      if (enclosingParams.has(token.value)) {
        const mutation = mutatingUse(tokens, index);
        if (mutation.root || mutation.nested) {
          throw new HelperError(
            "shared_mutation",
            `parallel branch mutates an outer branch parameter (${location(starts, token)})`,
            [`shared_mutation at ${location(starts, token)}`],
          );
        }
        continue;
      }
      if (runSig !== null && runSig.runCaptures.has(token.value)) {
        const mutation = mutatingUse(tokens, index);
        if (mutation.root || mutation.nested) {
          throw new HelperError(
            "shared_mutation",
            `parallel branch mutates a captured input value (${location(starts, token)})`,
            [`shared_mutation at ${location(starts, token)}`],
          );
        }
        continue;
      }
      const outerDeclarations = declarations.filter(
        (entry) => entry.name === token.value && (entry.index < bodyStart || entry.index >= bodyEnd),
      );
      if (outerDeclarations.length === 0) continue;
      let declaration = outerDeclarations[outerDeclarations.length - 1];
      for (let outerIndex = outerDeclarations.length - 1; outerIndex >= 0; outerIndex -= 1) {
        if (outerDeclarations[outerIndex].index < bodyStart) {
          declaration = outerDeclarations[outerIndex];
          break;
        }
      }
      const mutation = mutatingUse(tokens, index);
      if (mutation.root || mutation.nested || declaration.kind === "let" || declaration.kind === "var") {
        throw new HelperError(
          "shared_mutation",
          `parallel branch captures a mutable binding (${location(starts, token)})`,
          [`shared_mutation at ${location(starts, token)}`],
        );
      }
      if (declaration.kind === "function" || declaration.destructured) {
        throw new HelperError(
          "unsupported_closure",
          `parallel branch captures an unsupported closure (${location(starts, token)})`,
          [`unsupported_closure at ${location(starts, token)}`],
        );
      }
      if (declaration.initializer === null || initializerIsFunctionLike(declaration.initializer)) {
        throw new HelperError(
          "unsupported_closure",
          `parallel branch captures an unsupported closure (${location(starts, token)})`,
          [`unsupported_closure at ${location(starts, token)}`],
        );
      }
      if (initializerIsCollectionLiteral(declaration.initializer)) {
        throw new HelperError(
          "shared_mutation",
          `parallel branch captures a mutable binding (${location(starts, token)})`,
          [`shared_mutation at ${location(starts, token)}`],
        );
      }
      if (!isPrimitiveLiteral(declaration.initializer)) {
        throw new HelperError(
          "unsupported_closure",
          `parallel branch captures an unsupported closure (${location(starts, token)})`,
          [`unsupported_closure at ${location(starts, token)}`],
        );
      }
    }

    const aliasSources = new Set(captureSources);
    for (let pass = 0; pass < 4; pass += 1) {
      let changed = false;
      for (const entry of localDeclarations) {
        if (tainted.has(entry.name)) continue;
        if (entry.initializer === null) continue;
        if (entry.destructured || initializerAliasesCaptured(entry.initializer, aliasSources)) {
          if (tainted.has(entry.name)) continue;
          tainted.add(entry.name);
          aliasSources.add(entry.name);
          changed = true;
        }
      }
      for (let index = bodyStart; index < bodyEnd; index += 1) {
        const token = tokens[index];
        if (token.kind !== "id" || !localNames.has(token.value)) continue;
        const before = tokens[index - 1];
        if (tokenIs(before, "punct", ".") || tokenIs(before, "punct", "?.")) continue;
        if (localNameIndexes.has(index)) continue;
        const next = tokens[index + 1];
        if (!tokenIs(next, "punct", "=")) continue;
        const end = readInitializerEnd(tokens, index + 2, bodyEnd, starts);
        const rhs = tokens.slice(index + 2, end);
        if (initializerAliasesCaptured(rhs, aliasSources)) {
          if (!tainted.has(token.value)) {
            tainted.add(token.value);
            aliasSources.add(token.value);
            changed = true;
          }
        }
      }
      if (!changed) break;
    }

    for (let index = bodyStart; index < bodyEnd; index += 1) {
      const token = tokens[index];
      if (token.kind !== "id") continue;
      if (!tainted.has(token.value)) continue;
      if (localNameIndexes.has(index)) continue;
      const before = tokens[index - 1];
      if (tokenIs(before, "punct", ".") || tokenIs(before, "punct", "?.")) continue;
      const after = tokens[index + 1];
      if (after !== undefined && tokenIs(after, "punct", ":") && (tokenIs(before, "punct", "{") || tokenIs(before, "punct", ","))) continue;
      const mutation = mutatingUse(tokens, index);
      if (mutation.root || mutation.nested) {
        throw new HelperError(
          "shared_mutation",
          `parallel branch mutates an alias of a captured value (${location(starts, token)})`,
          [`shared_mutation at ${location(starts, token)}`],
        );
      }
    }

    for (let index = bodyStart; index < bodyEnd; index += 1) {
      const token = tokens[index];
      if (token.kind !== "id" || (token.value !== "Object" && token.value !== "Reflect")) continue;
      if (!tokenIs(tokens[index + 1], "punct", ".")) continue;
      const method = tokens[index + 2];
      const callOpen = tokens[index + 3];
      if (method === undefined || method.kind !== "id" || !tokenIs(callOpen, "punct", "(")) continue;
      const methodName = method.value;
      const mutating =
        (token.value === "Object" && (methodName === "assign" || methodName === "defineProperty" || methodName === "defineProperties" || methodName === "setPrototypeOf")) ||
        (token.value === "Reflect" && (methodName === "set" || methodName === "defineProperty" || methodName === "deleteProperty" || methodName === "setPrototypeOf"));
      if (!mutating) continue;
      const close = matchingClose(tokens, index + 3, "(", ")");
      if (close < 0) continue;
      for (let arg = index + 4; arg < close; arg += 1) {
        const argToken = tokens[arg];
        if (argToken.kind !== "id") continue;
        if (captureSources.has(argToken.value) || tainted.has(argToken.value)) {
          throw new HelperError(
            "shared_mutation",
            `parallel branch mutates a captured value (${location(starts, argToken)})`,
            [`shared_mutation at ${location(starts, argToken)}`],
          );
        }
      }
    }
  }
}

function scanFunctionDefinitions(tokens, starts, declarations, contextName, runSig) {
  const definitions = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (!tokenIs(tokens[index], "id", "function")) continue;
    const isAsync = tokenIs(tokens[index - 1], "id", "async");
    let cursor = index + 1;
    if (tokenIs(tokens[cursor], "punct", "*")) cursor += 1;
    let name = null;
    let nameIndex = -1;
    if (cursor < tokens.length && tokens[cursor].kind === "id") {
      name = tokens[cursor].value;
      nameIndex = cursor;
      cursor += 1;
    }
    if (!tokenIs(tokens[cursor], "punct", "(")) continue;
    const close = matchingClose(tokens, cursor, "(", ")");
    if (close < 0) continue;
    let bodyOpen = close + 1;
    if (tokenIs(tokens[bodyOpen], "punct", ":")) {
      let bodyCursor = bodyOpen + 1;
      while (bodyCursor < tokens.length && !tokenIs(tokens[bodyCursor], "punct", "{")) bodyCursor += 1;
      bodyOpen = bodyCursor;
    }
    if (!tokenIs(tokens[bodyOpen], "punct", "{")) continue;
    const bodyClose = matchingClose(tokens, bodyOpen, "{", "}");
    if (bodyClose < 0) continue;
    if (name === null) {
      if (isAsync) {
        throw new HelperError(
          "unsupported_closure",
          `anonymous async function is not supported (${location(starts, tokens[index - 1])})`,
          [`unsupported_closure at ${location(starts, tokens[index - 1])}`],
        );
      }
      continue;
    }
    const bodyRange = [bodyOpen + 1, bodyClose];
    definitions.push({
      name,
      nameIndex,
      asyncTokenIndex: isAsync ? index - 1 : -1,
      bodyRange,
      bodyTokens: tokens.slice(bodyOpen + 1, bodyClose),
      isAsync,
    });
  }
  for (const entry of declarations) {
    if (entry.kind !== "const" && entry.kind !== "let" && entry.kind !== "var") continue;
    if (entry.destructured || entry.nameIndex < 0) continue;
    if (!initializerIsDirectFunctionExpression(entry.initializer)) continue;
    if (definitions.some((definition) => definition.name === entry.name)) continue;
    const initializer = entry.initializer;
    const isAsync = initializer[0]?.kind === "id" && initializer[0].value === "async";
    const asyncTokenIndex = isAsync && entry.initializerStart >= 0 ? entry.initializerStart : -1;
    definitions.push({
      name: entry.name,
      nameIndex: entry.nameIndex,
      asyncTokenIndex,
      bodyRange: null,
      bodyTokens: initializer,
      isAsync,
    });
  }
  const bodyHasContextCall = (bodyTokens) => {
    for (let index = 0; index < bodyTokens.length; index += 1) {
      if (!tokenIs(bodyTokens[index], "id", contextName)) continue;
      if (!tokenIs(bodyTokens[index + 1], "punct", ".")) continue;
      const method = bodyTokens[index + 2];
      if (method === undefined || method.kind !== "id") continue;
      if (!["agent", "parallel", "gate", "sleep", "exec"].includes(method.value)) continue;
      if (!tokenIs(bodyTokens[index + 3], "punct", "(")) continue;
      return true;
    }
    return false;
  };
  for (const definition of definitions) {
    definition.promiseProducing = definition.isAsync || bodyHasContextCall(definition.bodyTokens);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const definition of definitions) {
      if (definition.promiseProducing) continue;
      for (const candidate of definitions) {
        if (!candidate.promiseProducing) continue;
        const bodyTokens = definition.bodyTokens;
        for (let index = 0; index < bodyTokens.length; index += 1) {
          const token = bodyTokens[index];
          if (token.kind !== "id" || token.value !== candidate.name) continue;
          const before = bodyTokens[index - 1];
          if (before !== undefined && before.kind === "punct" && (before.value === "." || before.value === "?.")) continue;
          const next = bodyTokens[index + 1];
          if (next === undefined || next.kind !== "punct" || next.value !== "(") continue;
          definition.promiseProducing = true;
          changed = true;
          break;
        }
        if (definition.promiseProducing) break;
      }
    }
  }
  return definitions;
}

function validateContextUsage(tokens, starts, runSig, callbacks, contextName, allowedMethods, restricted) {
  if (runSig === null) return;
  const expressionArrowIndices = new Set();
  for (const callback of callbacks) {
    if (callback.expressionBody && callback.arrowIndex >= 0) expressionArrowIndices.add(callback.arrowIndex);
  }
  const knownMethods = new Set(["agent", "parallel", "gate", "sleep", "exec", "session"]);
  const closureCode = restricted ? "policy_violation" : "unsupported_closure";
  const unsupported = (method, token) => {
    throw new HelperError(
      "policy_violation",
      `unsupported SDK operation: ${method} is not supported in this phase (${location(starts, token)})`,
      [`policy_violation at ${location(starts, token)}`],
    );
  };
  const rejectContextAlias = (token) => {
    throw new HelperError(
      closureCode,
      `workflow context cannot be aliased, destructured or passed as a value (${location(starts, token)})`,
      [`${closureCode} at ${location(starts, token)}`],
    );
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "id" || token.value !== contextName) continue;
    if (index >= runSig.runTokenIndex && index < runSig.signatureEnd) continue;
    const prev = tokens[index - 1];
    if (tokenIs(prev, "punct", ".") || tokenIs(prev, "punct", "?.")) continue;
    const next = tokens[index + 1];
    if (tokenIs(next, "punct", ":") && (tokenIs(prev, "punct", "{") || tokenIs(prev, "punct", ","))) continue;
    if (tokenIs(next, "punct", "?.")) {
      const optionalMethod = tokens[index + 2];
      if (optionalMethod !== undefined && optionalMethod.kind === "id" && knownMethods.has(optionalMethod.value) && !allowedMethods.has(optionalMethod.value)) {
        unsupported(optionalMethod.value, token);
      }
      rejectContextAlias(token);
    }
    if (tokenIs(next, "punct", "[")) {
      const bracketKey = tokens[index + 2];
      if (bracketKey !== undefined && bracketKey.kind === "str" && knownMethods.has(bracketKey.value) && !allowedMethods.has(bracketKey.value)) {
        unsupported(bracketKey.value, token);
      }
      rejectContextAlias(token);
    }
    if (!tokenIs(next, "punct", ".")) {
      rejectContextAlias(token);
    }
    const method = tokens[index + 2];
    if (method !== undefined && method.kind === "id" && knownMethods.has(method.value) && !allowedMethods.has(method.value)) {
      unsupported(method.value, token);
    }
    const callOpen = tokens[index + 3];
    if (method === undefined || method.kind !== "id" || !allowedMethods.has(method.value) || !tokenIs(callOpen, "punct", "(")) {
      throw new HelperError(
        closureCode,
        `workflow context must be used only through approved SDK methods (${location(starts, token)})`,
        [`${closureCode} at ${location(starts, token)}`],
      );
    }
    const close = matchingClose(tokens, index + 3, "(", ")");
    if (close < 0) {
      throw new HelperError(
        closureCode,
        `workflow SDK call must be a direct call (${location(starts, token)})`,
        [`${closureCode} at ${location(starts, token)}`],
      );
    }
    const afterCall = tokens[close + 1];
    if (afterCall !== undefined && afterCall.kind === "punct" && (afterCall.value === "." || afterCall.value === "?." || afterCall.value === "[")) {
      const prop = tokens[close + 2];
      const promiseMethod = prop !== undefined && prop.kind === "id" && (prop.value === "then" || prop.value === "catch" || prop.value === "finally");
      throw new HelperError(
        promiseMethod ? "direct_async_api" : "unsupported_closure",
        `workflow SDK call result cannot be chained (${location(starts, token)})`,
        [`${promiseMethod ? "direct_async_api" : "unsupported_closure"} at ${location(starts, token)}`],
      );
    }
    if (method.value !== "session" && !isAwaitedOrReturned(tokens, index, expressionArrowIndices)) {
      throw new HelperError(
        "floating_promise",
        `workflow operation result must be awaited or returned (${location(starts, token)})`,
        [`floating_promise at ${location(starts, token)}`],
      );
    }
  }
}

function validateSourcePolicy(source, supportedOperations) {
  const allOperations = ["agent", "parallel", "gate", "sleep", "exec", "session"];
  const restricted = supportedOperations !== undefined && supportedOperations !== null;
  const allowedOperations = new Set(restricted ? supportedOperations : allOperations);
  const tokens = tokenizeSource(source);
  const starts = lineStarts(source);
  const declarations = collectDeclarations(tokens, starts);
  let defaultExports = 0;
  const diagnostics = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const prev = tokens[index - 1];
    const next = tokens[index + 1];
    const loc = location(starts, token);

    if (token.kind === "punct" && token.value === "\\") {
      const code = restricted ? "policy_violation" : "unsupported_closure";
      throw new HelperError(
        code,
        `escaped identifiers are not supported (${loc})`,
        [`${code} at ${loc}`],
      );
    }

    if (token.kind === "id" && token.value === "import") {
      if (tokenIs(prev, "punct", ".")) continue;
      if (tokenIs(next, "punct", "(")) {
        throw new HelperError(
          "direct_async_api",
          `dynamic import is not allowed (${loc})`,
          [`direct_async_api at ${loc}`],
        );
      }
      if (tokenIs(next, "punct", ".")) {
        throw new HelperError(
          "direct_async_api",
          `import.meta is not allowed (${loc})`,
          [`direct_async_api at ${loc}`],
        );
      }
      if (next !== undefined && next.kind === "str") {
        if (next.value !== "@thaodangspace/argos-sdk") {
          throw new HelperError(
            "non_sdk_import",
            `non-SDK module import is not allowed (${loc})`,
            [`non_sdk_import at ${loc}`],
          );
        }
        continue;
      }
      let cursor = index + 1;
      let fromToken = undefined;
      while (cursor < tokens.length) {
        const current = tokens[cursor];
        if (tokenIs(current, "punct", ";")) break;
        if (current.kind === "id" && current.value === "from") {
          fromToken = current;
          break;
        }
        if (current.kind === "id" && current.value === "import" && cursor > index + 1) break;
        cursor += 1;
      }
      if (fromToken !== undefined) {
        const specifier = tokens[cursor + 1];
        if (specifier !== undefined && specifier.kind === "str" && specifier.value !== "@thaodangspace/argos-sdk") {
          throw new HelperError(
            "non_sdk_import",
            `non-SDK module import is not allowed (${location(starts, specifier)})`,
            [`non_sdk_import at ${location(starts, specifier)}`],
          );
        }
      }
      continue;
    }

    if (token.kind === "id" && token.value === "export") {
      if (tokenIs(prev, "punct", ".")) continue;
      if (tokenIs(next, "id", "default")) {
        defaultExports += 1;
        if (defaultExports > 1) {
          throw new HelperError("workflow_error", "workflow module must have exactly one default export");
        }
        continue;
      }
      let cursor = index + 1;
      while (cursor < tokens.length && !tokenIs(tokens[cursor], "punct", ";")) {
        const current = tokens[cursor];
        if (current.kind === "id" && current.value === "from") {
          const specifier = tokens[cursor + 1];
          if (specifier !== undefined && specifier.kind === "str" && specifier.value !== "@thaodangspace/argos-sdk") {
            throw new HelperError(
              "non_sdk_import",
              `non-SDK module import is not allowed (${location(starts, specifier)})`,
              [`non_sdk_import at ${location(starts, specifier)}`],
            );
          }
          break;
        }
        cursor += 1;
      }
      throw new HelperError(
        "workflow_error",
        `only one default workflow export is allowed (${loc})`,
      );
    }

    if (token.kind === "id" && token.value === "require") {
      const open = tokens[index + 1];
      const arg = tokens[index + 2];
      const close = tokens[index + 3];
      if (tokenIs(open, "punct", "(") && arg !== undefined && arg.kind === "str" && tokenIs(close, "punct", ")")) {
        if (arg.value !== "@thaodangspace/argos-sdk") {
          throw new HelperError(
            "non_sdk_import",
            `non-SDK module import is not allowed (${loc})`,
            [`non_sdk_import at ${loc}`],
          );
        }
      }
      throw new HelperError(
        "direct_async_api",
        `require is not available to a workflow (${loc})`,
        [`direct_async_api at ${loc}`],
      );
    }

    if (token.kind === "id" && token.value === "class") {
      throw new HelperError("workflow_error", `classes are not supported (${loc})`);
    }

    if (token.kind === "id" && FORBIDDEN_AMBIENTS.has(token.value)) {
      if (tokenIs(prev, "punct", ".") || tokenIs(prev, "punct", "?.")) continue;
      if (next !== undefined && tokenIs(next, "punct", ":") && (tokenIs(prev, "punct", "{") || tokenIs(prev, "punct", ","))) continue;
      throw new HelperError(
        "direct_async_api",
        `direct async or ambient APIs are not available to a workflow (${loc})`,
        [`direct_async_api at ${loc}`],
      );
    }

    if (token.kind === "id" && token.value === "Promise") {
      if (tokenIs(prev, "punct", ".") || tokenIs(prev, "punct", "?.")) continue;
      if (tokenIs(next, "punct", ".") && tokens[index + 2] !== undefined && tokens[index + 2].kind === "id") {
        const method = tokens[index + 2].value;
        if (method === "race" || method === "any") {
          throw new HelperError(
            "native_race",
            `Promise.${method} is not allowed; use ctx.parallel (${loc})`,
            [`native_race at ${loc}`],
          );
        }
      }
      throw new HelperError(
        "direct_async_api",
        `direct Promise APIs are not allowed (${loc})`,
        [`direct_async_api at ${loc}`],
      );
    }

    if (token.kind === "id" && token.value === "Math" && tokenIs(next, "punct", ".") && tokenIs(tokens[index + 2], "id", "random")) {
      throw new HelperError(
        "direct_async_api",
        `Math.random is not available to a workflow (${loc})`,
        [`direct_async_api at ${loc}`],
      );
    }
  }

  if (defaultExports !== 1) {
    throw new HelperError("workflow_error", "workflow module must have exactly one default export");
  }

  const runSig = parseRunSignature(tokens, starts);
  if (runSig === null) {
    for (let index = 0; index < tokens.length; index += 1) {
      if (!tokenIs(tokens[index], "id", "run")) continue;
      if (!tokenIs(tokens[index + 1], "punct", ":")) continue;
      const prev = tokens[index - 1];
      if (!tokenIs(prev, "punct", "{") && !tokenIs(prev, "punct", ",")) continue;
      throw new HelperError(
        "unsupported_closure",
        `workflow run property form is not supported (${location(starts, tokens[index])})`,
        [`unsupported_closure at ${location(starts, tokens[index])}`],
      );
    }
    return;
  }
  const callbacks = findParallelCallbacks(tokens, starts, runSig.contextName);
  const allDeclarations = collectDeclarations(tokens, starts);
  const definitions = scanFunctionDefinitions(tokens, starts, allDeclarations, runSig.contextName, runSig);
  const expressionArrowIndices = new Set();
  for (const callback of callbacks) {
    if (callback.expressionBody && callback.arrowIndex >= 0) expressionArrowIndices.add(callback.arrowIndex);
  }
  const handledAsync = new Set();
  if (runSig.asyncTokenIndex >= 0) handledAsync.add(runSig.asyncTokenIndex);
  for (const callback of callbacks) {
    if (callback.asyncTokenIndex >= 0) handledAsync.add(callback.asyncTokenIndex);
  }
  for (const definition of definitions) {
    if (definition.asyncTokenIndex >= 0) handledAsync.add(definition.asyncTokenIndex);
  }
  for (let index = 0; index < tokens.length; index += 1) {
    if (!tokenIs(tokens[index], "id", "async")) continue;
    if (handledAsync.has(index)) continue;
    const prev = tokens[index - 1];
    if (tokenIs(prev, "punct", ".") || tokenIs(prev, "punct", "?.")) continue;
    if (tokens[index + 1] !== undefined && tokenIs(tokens[index + 1], "punct", ":")) continue;
    let enclosingOpen = -1;
    let depth = 0;
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const token = tokens[cursor];
      if (tokenIs(token, "punct", ")")) depth += 1;
      else if (tokenIs(token, "punct", "(")) {
        if (depth === 0) {
          enclosingOpen = cursor;
          break;
        }
        depth -= 1;
      }
    }
    if (enclosingOpen >= 0) {
      const close = matchingClose(tokens, enclosingOpen, "(", ")");
      if (close > index && tokenIs(tokens[close + 1], "punct", "(")) {
        if (!isAwaitedOrReturned(tokens, enclosingOpen, expressionArrowIndices)) {
          throw new HelperError(
            "floating_promise",
            `async function result must be awaited or returned (${location(starts, tokens[index])})`,
            [`floating_promise at ${location(starts, tokens[index])}`],
          );
        }
      }
    }
    throw new HelperError(
      "unsupported_closure",
      `async construct is not supported outside the workflow run method or ctx.parallel callback (${location(starts, tokens[index])})`,
      [`unsupported_closure at ${location(starts, tokens[index])}`],
    );
  }
  const callableDefinitions = definitions.filter((definition) => definition.promiseProducing);
  for (const definition of callableDefinitions) {
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.kind !== "id" || token.value !== definition.name) continue;
      if (index === definition.nameIndex) continue;
      const prev = tokens[index - 1];
      if (tokenIs(prev, "punct", ".") || tokenIs(prev, "punct", "?.")) continue;
      if (tokenIs(prev, "id", "function")) continue;
      if (tokens[index + 1] !== undefined && tokenIs(tokens[index + 1], "punct", ":") && (tokenIs(prev, "punct", "{") || tokenIs(prev, "punct", ","))) continue;
      if (!tokenIs(tokens[index + 1], "punct", "(")) {
        throw new HelperError(
          "unsupported_closure",
          `function returning a workflow operation must be called directly (${location(starts, token)})`,
          [`unsupported_closure at ${location(starts, token)}`],
        );
      }
      const close = matchingClose(tokens, index + 1, "(", ")");
      if (close < 0) continue;
      const afterCall = tokens[close + 1];
      if (afterCall !== undefined && afterCall.kind === "punct" && (afterCall.value === "." || afterCall.value === "?." || afterCall.value === "[")) {
        const prop = tokens[close + 2];
        const promiseMethod = prop !== undefined && prop.kind === "id" && (prop.value === "then" || prop.value === "catch" || prop.value === "finally");
        throw new HelperError(
          promiseMethod ? "direct_async_api" : "unsupported_closure",
          `workflow operation result cannot be chained or aliased (${location(starts, token)})`,
          [`${promiseMethod ? "direct_async_api" : "unsupported_closure"} at ${location(starts, token)}`],
        );
      }
      if (!isAwaitedOrReturned(tokens, index, expressionArrowIndices)) {
        throw new HelperError(
          "floating_promise",
          `function returning a workflow operation must be awaited or returned (${location(starts, token)})`,
          [`floating_promise at ${location(starts, token)}`],
        );
      }
    }
  }

  validateContextUsage(tokens, starts, runSig, callbacks, runSig.contextName, allowedOperations, restricted);
  validateCaptures(tokens, starts, allDeclarations, runSig, callbacks, runSig.contextName);
  void diagnostics;
}

// ------------------------------------------------------------------ compile / schema modes

function boundedDiagnostics(text) {
  const diagnostics = [];
  const seen = new Set();
  for (const rawLine of String(text).split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const located = /^.*\((\d+),(\d+)\):\s*error\s+(TS\d+)\b/u.exec(line);
    const global = /^error\s+(TS\d+)\b/u.exec(line);
    let entry = null;
    if (located !== null) {
      entry = `error ${located[3]} at ${located[1]}:${located[2]}`;
    } else if (global !== null) {
      entry = `error ${global[1]}`;
    }
    if (entry === null || seen.has(entry)) continue;
    seen.add(entry);
    diagnostics.push(entry);
    if (diagnostics.length >= MAX_DIAGNOSTIC_LINES) break;
  }
  return diagnostics;
}

function isWellFormedUnicode(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function compileMode(request, args) {
  if (args.workDir === undefined) throw new HelperError("invalid_request", "--work-dir is required for compile");
  if (args.compiler === undefined) throw new HelperError("isolation_unavailable", "--compiler is required for compile");
  if (typeof request.source !== "string") throw new HelperError("invalid_request", "source must be a string");
  if (!isWellFormedUnicode(request.source)) {
    throw new HelperError("invalid_request", "source must be well-formed Unicode text");
  }
  if (typeof request.sdkTypes !== "string" || request.sdkTypes.length === 0) {
    throw new HelperError("invalid_request", "sdkTypes must be a non-empty string");
  }
  if (typeof request.sdkVersion !== "string" || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(request.sdkVersion)) {
    throw new HelperError("invalid_request", "sdkVersion must be an exact stable version");
  }
  if (byteLength(request.source) > MAX_SOURCE_BYTES) {
    throw new HelperError("source_too_large", `source exceeds ${String(MAX_SOURCE_BYTES)} bytes`);
  }
  if (byteLength(request.sdkTypes) > MAX_SDK_BYTES) {
    throw new HelperError("invalid_request", `sdkTypes exceeds ${String(MAX_SDK_BYTES)} bytes`);
  }
  let supportedOperations = null;
  if (request.supportedOperations !== undefined) {
    const known = new Set(["agent", "parallel", "gate", "sleep", "exec", "session"]);
    if (
      !Array.isArray(request.supportedOperations) ||
      request.supportedOperations.length === 0 ||
      request.supportedOperations.length > 6 ||
      request.supportedOperations.some((entry) => typeof entry !== "string" || !known.has(entry))
    ) {
      throw new HelperError("invalid_request", "supportedOperations must be a bounded list of SDK operations");
    }
    supportedOperations = request.supportedOperations;
  }
  validateSourcePolicy(request.source, supportedOperations);

  try {
    fs.accessSync(args.compiler, fs.constants.X_OK);
  } catch {
    throw new HelperError("isolation_unavailable", "the pinned compiler binary is not executable by the helper launcher");
  }
  const workDir = args.workDir;
  const sdkDir = path.join(workDir, "node_modules", "@thaodangspace", "argos-sdk");
  const outDir = path.join(workDir, "out");
  fs.mkdirSync(sdkDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(sdkDir, "package.json"),
    JSON.stringify({ name: "@thaodangspace/argos-sdk", version: request.sdkVersion, types: "index.d.ts" }),
    { mode: 0o600 },
  );
  fs.writeFileSync(path.join(sdkDir, "index.d.ts"), request.sdkTypes, { mode: 0o600 });
  const sourcePath = path.join(workDir, "workflow.ts");
  fs.writeFileSync(sourcePath, request.source, { mode: 0o600 });

  const compilerEnv = { ...MIN_ENV_VALUES };
  const compilerArgs = [
    "--strict",
    "--target", "ES2023",
    "--lib", "ES2023",
    "--module", "commonjs",
    "--moduleResolution", "bundler",
    "--skipLibCheck",
    "--noEmitOnError",
    "--pretty", "false",
    "--rootDir", workDir,
    "--outDir", outDir,
    sourcePath,
  ];
  const result = spawnSync(args.compiler, compilerArgs, {
    cwd: workDir,
    env: compilerEnv,
    encoding: "utf8",
    timeout: COMPILE_TIMEOUT_MS,
    maxBuffer: 512 * 1024,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined) {
    const code = result.error.code;
    if (code === "ETIMEDOUT") {
      throw new HelperError("compilation_timeout", `compilation exceeded ${String(COMPILE_TIMEOUT_MS)} ms`);
    }
    if (code === "ENOBUFS") {
      throw new HelperError("compilation_failed", "compiler diagnostics exceeded the bounded buffer");
    }
    if (code === "ENOENT" || code === "EACCES") {
      throw new HelperError("isolation_unavailable", "the pinned compiler could not be executed by the helper launcher");
    }
    throw new HelperError("compilation_failed", "the pinned compiler failed to start");
  }
  if (result.status !== 0) {
    const diagnostics = boundedDiagnostics(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    const reason = result.signal !== null ? `signal ${String(result.signal)}` : `exit ${String(result.status)}`;
    throw new HelperError("compilation_failed", `compilation failed with ${reason}`, diagnostics);
  }
  const emittedPath = path.join(outDir, "workflow.js");
  if (!fs.existsSync(emittedPath)) {
    throw new HelperError("compilation_failed", "the compiler emitted no workflow.js");
  }
  const compiled = fs.readFileSync(emittedPath, "utf8");
  if (byteLength(compiled) > MAX_COMPILED_BYTES) {
    throw new HelperError("artifact_too_large", `compiled artifact exceeds ${String(MAX_COMPILED_BYTES)} bytes`);
  }
  return {
    compiled,
    sourceDigest: sha256HexText(request.source),
    compiledDigest: sha256HexText(compiled),
    runtimeVersion: process.version,
  };
}

const HARDENING_SOURCE = `(function () {
  "use strict";
  const deny = (name, value) => {
    try { Object.defineProperty(globalThis, name, { value: value, writable: false, configurable: false }); } catch (_) {}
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
  deny("console", undefined);
  deny("eval", undefined);
  deny("Function", undefined);
  try {
    Object.defineProperty(Math, "random", {
      value: function () { throw new Error("denied:randomness"); },
      writable: false,
      configurable: false,
    });
  } catch (_) {}
})();`;

function isVmTimeout(error) {
  if (typeof error !== "object" || error === null) return false;
  if (error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return true;
  if (typeof error.message === "string" && /timed out/ui.test(error.message)) return true;
  if (error.name === "TimeoutError") return true;
  return error instanceof Error && /timed out/ui.test(error.message);
}

function classifyVmFailure(error) {
  if (typeof error === "object" && error !== null && typeof error.message === "string") {
    const message = error.message;
    if (message === "module_not_allowed") return { code: "non_sdk_import", message: "non-SDK module import is not allowed" };
    if (message === "missing_default_export") {
      return { code: "workflow_error", message: "workflow module must have exactly one default workflow export" };
    }
    if (message === "invalid_workflow_export") {
      return { code: "workflow_error", message: "workflow module default export is not a workflow definition" };
    }
    if (message === "unsupported_schema_feature") {
      return { code: "unsupported_schema_feature", message: "schema uses an unsupported feature" };
    }
    if (message === "unsupported_workflow_feature") {
      return { code: "unsupported_schema_feature", message: "workflow definition uses an unsupported feature" };
    }
    if (message === "invalid_schema" || message === "invalid_schema_max" || message === "invalid_schema_shape" || message === "invalid_schema_kind") {
      return { code: "invalid_schema", message: "input schema descriptor is invalid" };
    }
    if (message === "non_finite_number" || message === "non_json_value" || message === "cycle_detected" || message === "depth_exceeded") {
      return { code: "invalid_schema", message: "input schema descriptor is not finite JSON" };
    }
  }
  return { code: "workflow_error", message: "workflow module initialization failed during schema extraction" };
}

function schemaMode(request) {
  if (typeof request.compiled !== "string") throw new HelperError("invalid_request", "compiled must be a string");
  if (typeof request.sdkRuntime !== "string" || request.sdkRuntime.length === 0) {
    throw new HelperError("invalid_request", "sdkRuntime must be a non-empty string");
  }
  if (byteLength(request.compiled) > MAX_COMPILED_BYTES) {
    throw new HelperError("artifact_too_large", `compiled artifact exceeds ${String(MAX_COMPILED_BYTES)} bytes`);
  }
  if (byteLength(request.sdkRuntime) > MAX_SDK_BYTES) {
    throw new HelperError("invalid_request", `sdkRuntime exceeds ${String(MAX_SDK_BYTES)} bytes`);
  }

  const context = vm.createContext(Object.create(null), {
    name: "argos-v2-validator",
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: "afterEvaluate",
  });
  vm.runInContext(HARDENING_SOURCE, context, { timeout: 200, filename: "argos-v2-hardening.js" });

  const wrapper = [
    "(function () {",
    '  "use strict";',
    "  const __captureStringify = JSON.stringify;",
    "  const __internalErrors = new WeakSet();",
    "  const __fixedMessages = {",
    "    workflow_error: 'workflow module initialization failed during schema extraction',",
    "    non_sdk_import: 'non-SDK module import is not allowed',",
    "    unsupported_schema_feature: 'schema uses an unsupported feature',",
    "    invalid_schema: 'input schema descriptor is invalid'",
    "  };",
    "  function __error(code, message) {",
    "    const err = new Error(message); err.helperCode = code; __internalErrors.add(err); return err;",
    "  }",
    "  function __fail(error) {",
    "    let code = 'workflow_error'; let message = __fixedMessages.workflow_error;",
    "    if (__internalErrors.has(error)) {",
    "      const internalCode = typeof error.helperCode === 'string' && Object.prototype.hasOwnProperty.call(__fixedMessages, error.helperCode) ? error.helperCode : 'workflow_error';",
    "      code = internalCode; message = __fixedMessages[internalCode];",
    "    } else if (error && typeof error === 'object') {",
    "      const raw = typeof error.message === 'string' ? error.message : '';",
    "      if (raw === 'module_not_allowed' || raw.indexOf('module_not_allowed:') === 0) { code = 'non_sdk_import'; message = __fixedMessages.non_sdk_import; }",
    "      else if (raw === 'unsupported_schema_feature' || raw === 'unsupported_workflow_feature') { code = 'unsupported_schema_feature'; message = __fixedMessages.unsupported_schema_feature; }",
    "      else if (raw === 'invalid_schema' || raw === 'invalid_schema_max' || raw === 'invalid_schema_shape' || raw === 'invalid_schema_kind') { code = 'invalid_schema'; message = __fixedMessages.invalid_schema; }",
    "      else if (raw === 'non_finite_number' || raw === 'non_json_value' || raw === 'cycle_detected' || raw === 'depth_exceeded') { code = 'invalid_schema'; message = 'input schema descriptor is not finite JSON'; }",
    "      else if (raw === 'missing_default_export' || raw === 'invalid_workflow_export') { code = 'workflow_error'; message = __fixedMessages.workflow_error; }",
    "    }",
    "    return __captureStringify({ ok: false, error: { code: code, message: message } });",
    "  }",
    "  try {",
    `    const __runtime = (${request.sdkRuntime});`,
    "    const __sdk = __runtime.sdk;",
    "    const __module = { exports: {} };",
    "    const __require = function (id) {",
    '      if (id === "@thaodangspace/argos-sdk") return __sdk;',
    "      throw new Error('module_not_allowed');",
    "    };",
    "    (function (module, exports, require) {",
    request.compiled,
    "",
    "    })(__module, __module.exports, __require);",
    "    const __def = __module.exports && __module.exports.default;",
    "    if (!__def || typeof __def !== 'object' || Array.isArray(__def) || typeof __def.run !== 'function') {",
    "      const err = new Error('missing_default_export'); err.helperCode = 'workflow_error'; throw err;",
    "    }",
    "    const __keys = Object.keys(__def).sort();",
    "    if (__keys.length !== 2 || __keys[0] !== 'input' || __keys[1] !== 'run' || !Object.isFrozen(__def)) {",
    "      const err = new Error('invalid_workflow_export'); err.helperCode = 'workflow_error'; throw err;",
    "    }",
    "    const __schema = __runtime.schemaDescriptorOf(__def.input);",
    "    const __text = __captureStringify({ ok: true, schema: __schema });",
    "    if (typeof __text !== 'string') return __fail(__error('workflow_error', 'schema outcome was not JSON'));",
    "    return __text;",
    "  } catch (error) {",
    "    return __fail(error);",
    "  }",
    "})();",
  ].join("\n");

  let script;
  try {
    script = new vm.Script(wrapper, { filename: "argos-v2-workflow.js" });
  } catch {
    throw new HelperError("malformed_module", "compiled module did not parse");
  }
  let raw;
  try {
    raw = script.runInContext(context, { timeout: VM_TIMEOUT_MS, breakOnSigint: false });
  } catch (error) {
    if (isVmTimeout(error)) {
      throw new HelperError("evaluation_timeout", `schema extraction exceeded ${String(VM_TIMEOUT_MS)} ms`);
    }
    if (error instanceof SyntaxError) {
      throw new HelperError("malformed_module", "compiled module did not parse");
    }
    throw new HelperError("workflow_error", "workflow module initialization failed during schema extraction");
  }
  if (typeof raw !== "string") {
    throw new HelperError("workflow_error", "schema extraction produced no outcome");
  }
  if (byteLength(raw) > MAX_RESULT_BYTES) {
    throw new HelperError("result_too_large", `schema extraction outcome exceeds ${String(MAX_RESULT_BYTES)} bytes`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HelperError("workflow_error", "schema extraction outcome was not valid JSON");
  }
  if (!isRecord(parsed) || typeof parsed.ok !== "boolean") {
    throw new HelperError("workflow_error", "schema extraction outcome had an invalid shape");
  }
  if (parsed.ok === false) {
    const error = isRecord(parsed.error) ? parsed.error : {};
    const code = typeof error.code === "string" ? error.code : "workflow_error";
    const fixedMessages = {
      workflow_error: "workflow module initialization failed during schema extraction",
      non_sdk_import: "non-SDK module import is not allowed",
      unsupported_schema_feature: "schema uses an unsupported feature",
      invalid_schema: "input schema descriptor is invalid",
    };
    if (!Object.prototype.hasOwnProperty.call(fixedMessages, code)) {
      throw new HelperError("workflow_error", fixedMessages.workflow_error);
    }
    throw new HelperError(code, fixedMessages[code]);
  }
  const schema = parsed.schema;
  let canonical;
  try {
    canonical = canonicalDigest(schema);
  } catch (error) {
    if (error instanceof HelperError) throw error;
    throw new HelperError("invalid_schema", "input schema descriptor is not finite JSON");
  }
  if (canonical.bytes > MAX_SCHEMA_BYTES) {
    throw new HelperError("schema_limit", `schema descriptor is ${String(canonical.bytes)} bytes; cap is ${String(MAX_SCHEMA_BYTES)}`);
  }
  return {
    inputSchema: schema,
    inputSchemaDigest: canonical.digest,
    inputSchemaBytes: canonical.bytes,
    compiledDigest: sha256HexText(request.compiled),
    runtimeVersion: process.version,
  };
}

async function replayMode(request) {
  if (typeof request.invocationId !== "string" || request.invocationId.length === 0 || request.invocationId.length > 128 || request.invocationId.includes("\0")) {
    throw new HelperError("invalid_request", "invocationId must be a bounded NUL-free string");
  }
  if (typeof request.runId !== "string" || request.runId.length === 0 || request.runId.length > 128 || request.runId.includes("\0")) {
    throw new HelperError("invalid_request", "runId must be a bounded NUL-free string");
  }
  if (typeof request.compiled !== "string") throw new HelperError("invalid_request", "compiled must be a string");
  if (byteLength(request.compiled) > MAX_COMPILED_BYTES) {
    throw new HelperError("artifact_too_large", `compiled artifact exceeds ${String(MAX_COMPILED_BYTES)} bytes`);
  }
  if (typeof request.sdkRuntime !== "string" || request.sdkRuntime.length === 0) {
    throw new HelperError("invalid_request", "sdkRuntime must be a non-empty string");
  }
  if (byteLength(request.sdkRuntime) > MAX_SDK_BYTES) {
    throw new HelperError("invalid_request", `sdkRuntime exceeds ${String(MAX_SDK_BYTES)} bytes`);
  }
  if (!Array.isArray(request.history)) throw new HelperError("invalid_request", "history must be an array");
  if (request.history.length > 1_000) throw new HelperError("invalid_request", "history exceeds its entry cap");
  if (typeof request.wallMs !== "number" || !Number.isInteger(request.wallMs) || request.wallMs < 1 || request.wallMs > 5_000) {
    throw new HelperError("invalid_request", "wallMs must be an integer within the evaluation bound");
  }
  if (
    typeof request.maxFanout !== "number" ||
    !Number.isInteger(request.maxFanout) ||
    request.maxFanout < 1 ||
    request.maxFanout > 12
  ) {
    throw new HelperError("invalid_request", "maxFanout must be an integer within the fan-out bound");
  }
  if (
    typeof request.maxConcurrentWorkersPerRun !== "number" ||
    !Number.isInteger(request.maxConcurrentWorkersPerRun) ||
    request.maxConcurrentWorkersPerRun < 1 ||
    request.maxConcurrentWorkersPerRun > 3
  ) {
    throw new HelperError("invalid_request", "maxConcurrentWorkersPerRun must be an integer within the worker bound");
  }
  if (request.agentOptionsCwd !== undefined && typeof request.agentOptionsCwd !== "boolean") {
    throw new HelperError("invalid_request", "agentOptionsCwd must be a boolean");
  }
  if (request.agentOptionsTimeoutMs !== undefined && typeof request.agentOptionsTimeoutMs !== "boolean") {
    throw new HelperError("invalid_request", "agentOptionsTimeoutMs must be a boolean");
  }
  if (request.gateOptionsWithComment !== undefined && typeof request.gateOptionsWithComment !== "boolean") {
    throw new HelperError("invalid_request", "gateOptionsWithComment must be a boolean");
  }
  if (request.agentSessions !== undefined && typeof request.agentSessions !== "boolean") {
    throw new HelperError("invalid_request", "agentSessions must be a boolean");
  }
  const timeoutMs = request.wallMs;
  const context = vm.createContext(Object.create(null), {
    name: "argos-v2-replay",
    codeGeneration: { strings: false, wasm: false },
  });
  vm.runInContext(HARDENING_SOURCE, context, { timeout: 200, filename: "argos-v2-hardening.js" });

  const branchBinding = `__argosBranch_${request.channelId}`;
  const wrapper = [
    "(function () {",
    '  "use strict";',
    "  const __captureStringify = JSON.stringify;",
    `  const ${branchBinding} = globalThis.${branchBinding};`,
    `  delete globalThis.${branchBinding};`,
    `  const __branchContext = Object.freeze({ run: function (branch, fn) { return ${branchBinding}.run(branch, fn); }, get: function () { return ${branchBinding}.get(); } });`,
    "  try {",
    `    const __base = (${request.sdkRuntime});`,
    `    const __runtime = __base.createReplayRuntime({ runId: ${JSON.stringify(request.runId)}, invocationId: ${JSON.stringify(request.invocationId)}, history: ${JSON.stringify(request.history)}, limits: ${JSON.stringify({ maxFanout: request.maxFanout, maxConcurrentWorkersPerRun: request.maxConcurrentWorkersPerRun })}, agentOptionsCwd: ${request.agentOptionsCwd === false ? "false" : "true"}, agentOptionsTimeoutMs: ${request.agentOptionsTimeoutMs === false ? "false" : "true"}, gateOptionsWithComment: ${request.gateOptionsWithComment === false ? "false" : "true"}, agentSessions: ${request.agentSessions === false ? "false" : "true"}, branchContext: __branchContext });`,
    "    const __sdk = __runtime.sdk;",
    "    const __module = { exports: {} };",
    "    const __require = function (id) {",
    '      if (id === "@thaodangspace/argos-sdk") return __sdk;',
    "      throw new Error('module_not_allowed');",
    "    };",
    "    (function (module, exports, require) {",
    request.compiled,
    "",
    "    })(__module, __module.exports, __require);",
    "    const __def = __module.exports && __module.exports.default;",
    "    if (!__def || typeof __def !== 'object' || Array.isArray(__def) || typeof __def.run !== 'function') {",
    "      throw new Error('missing_workflow_export');",
    "    }",
    "    const __keys = Object.keys(__def).sort();",
    "    if (__keys.length !== 2 || __keys[0] !== 'input' || __keys[1] !== 'run' || !Object.isFrozen(__def)) {",
    "      throw new Error('invalid_workflow_export');",
    "    }",
    `    const __input = ${JSON.stringify(request.input)};`,
    "    const __ctx = __runtime.createContext();",
    "    __runtime.start(__def, __ctx, __input);",
    "  } catch (error) {",
    "    const code = error && typeof error.message === 'string' && error.message === 'module_not_allowed' ? 'non_sdk_import' : 'workflow_error';",
    "    globalThis.__argosReplayOutcome = __captureStringify({ ok: false, error: { code: code, message: 'workflow evaluation could not start' } });",
    "  }",
    "})();",
  ].join("\n");

  context[branchBinding] = createBranchContextHandle();
  let script;
  try {
    script = new vm.Script(wrapper, { filename: "argos-v2-workflow.js" });
  } catch {
    throw new HelperError("malformed_module", "compiled module did not parse");
  }
  try {
    script.runInContext(context, { timeout: Math.max(100, Math.min(timeoutMs, 2_000)), breakOnSigint: false });
  } catch (error) {
    if (isVmTimeout(error)) {
      throw new HelperError("evaluation_timeout", `evaluation exceeded ${String(timeoutMs)} ms`);
    }
    if (error instanceof SyntaxError) {
      throw new HelperError("malformed_module", "compiled module did not parse");
    }
    throw new HelperError("workflow_error", "workflow evaluation could not start");
  }
  const outcomeExpression = "typeof globalThis.__argosReplayOutcome === 'string' ? globalThis.__argosReplayOutcome : null";
  const deadline = Date.now() + timeoutMs;
  let raw = null;
  while (Date.now() <= deadline) {
    try {
      raw = vm.runInContext(outcomeExpression, context, { timeout: 100 });
    } catch (error) {
      if (isVmTimeout(error)) {
        throw new HelperError("evaluation_timeout", `evaluation exceeded ${String(timeoutMs)} ms`);
      }
      throw new HelperError("workflow_error", "workflow evaluation failed");
    }
    if (typeof raw === "string") break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (typeof raw !== "string") {
    throw new HelperError("evaluation_timeout", `evaluation exceeded ${String(timeoutMs)} ms`);
  }
  if (byteLength(raw) > MAX_FRAME_BYTES) {
    throw new HelperError("result_too_large", "replay outcome exceeds the response frame bound");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HelperError("workflow_error", "replay outcome was not valid JSON");
  }
  if (!isRecord(parsed) || typeof parsed.ok !== "boolean") {
    throw new HelperError("workflow_error", "replay outcome had an invalid shape");
  }
  if (parsed.ok === false) {
    const error = isRecord(parsed.error) ? parsed.error : {};
    const code = typeof error.code === "string" ? error.code : "workflow_error";
    if (code !== "workflow_error" && code !== "non_sdk_import" && code !== "malformed_module" && code !== "non_sdk_import") {
      throw new HelperError("workflow_error", "workflow evaluation could not start");
    }
    throw new HelperError(code, "workflow evaluation could not start");
  }
  if (!isRecord(parsed.outcome) || typeof parsed.outcome.kind !== "string") {
    throw new HelperError("workflow_error", "replay outcome had an invalid shape");
  }
  return {
    invocationId: request.invocationId,
    runId: request.runId,
    runtimeVersion: process.version,
    outcome: parsed.outcome,
  };
}

function validateRequestShape(request, args) {
  if (!isRecord(request)) throw new HelperError("invalid_frame", "helper request frame must be a JSON object");
  if (request.protocol !== PROTOCOL_MAJOR || request.version !== CONTRACT_VERSION) {
    throw new HelperError("version_incompatible", "helper request protocol/version is not supported");
  }
  if (request.type !== "helper_request") throw new HelperError("invalid_frame", "helper request envelope type is invalid");
  if (typeof request.channelId !== "string" || !CHANNEL_PATTERN.test(request.channelId)) {
    throw new HelperError("invalid_frame", "helper request channelId is invalid");
  }
  if (request.mode !== args.mode) throw new HelperError("invalid_frame", "helper request mode does not match the launch mode");
  if (args.mode !== "compile" && args.mode !== "schema" && args.mode !== "replay") {
    throw new HelperError("invalid_request", `unsupported helper mode: ${String(args.mode)}`);
  }
  const actualKeys = Object.keys(request).sort();
  if (args.mode === "compile") {
    const requiredKeys = ["channelId", "mode", "protocol", "sdkTypes", "sdkVersion", "source", "type", "version"];
    const optionalKeys = new Set(["supportedOperations"]);
    if (
      requiredKeys.some((key) => !Object.prototype.hasOwnProperty.call(request, key)) ||
      actualKeys.some((key) => !requiredKeys.includes(key) && !optionalKeys.has(key))
    ) {
      throw new HelperError("invalid_frame", "helper request envelope has unexpected fields");
    }
  } else if (args.mode === "schema") {
    const expectedKeys = ["channelId", "compiled", "mode", "protocol", "sdkRuntime", "type", "version"];
    if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, index) => key !== expectedKeys[index])) {
      throw new HelperError("invalid_frame", "helper request envelope has unexpected fields");
    }
  } else {
    const requiredKeys = ["channelId", "compiled", "history", "input", "invocationId", "maxConcurrentWorkersPerRun", "maxFanout", "mode", "protocol", "runId", "sdkRuntime", "type", "version", "wallMs"];
    const optionalKeys = new Set(["agentOptionsCwd", "agentOptionsTimeoutMs", "gateOptionsWithComment", "agentSessions"]);
    if (
      requiredKeys.some((key) => !Object.prototype.hasOwnProperty.call(request, key)) ||
      actualKeys.some((key) => !requiredKeys.includes(key) && !optionalKeys.has(key))
    ) {
      throw new HelperError("invalid_frame", "helper request envelope has unexpected fields");
    }
  }
  return request;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let channelId = null;
  try {
    assertMinimalEnvironment();
    handshake(args);
    const frame = readFrameSync(args.inputFd);
    if (args.inputFd > 2) {
      try {
        fs.closeSync(args.inputFd);
      } catch {
        // The single request frame is complete; closing the private pipe is best-effort.
      }
    }
    const request = validateRequestShape(frame, args);
    channelId = request.channelId;
    if (args.mode === "compile") {
      const result = compileMode(request, args);
      writeResponse(successResponse(channelId, args.mode, result));
      return;
    }
    if (args.mode === "schema") {
      const result = schemaMode(request);
      writeResponse(successResponse(channelId, args.mode, result));
      return;
    }
    const result = await replayMode(request);
    writeResponse(successResponse(channelId, args.mode, result));
  } catch (error) {
    if (error instanceof HelperError) {
      writeResponse(failureResponse(channelId, args.mode, error.code, error.message, error.diagnostics));
      return;
    }
    writeResponse(failureResponse(channelId, args.mode, "internal_error", "helper failed"));
  }
}

void main();
