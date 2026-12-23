/**
 * Argos v2 daemon authentication: a private per-home random token file (`0600`) and the
 * connection handshake verifier. The token is never passed on argv, written to metadata, sent
 * over the socket, or included in diagnostics.
 *
 * The handshake is mutual challenge/response with fresh client and server nonces and separate
 * HMAC-SHA256 direction labels bound to the protocol, contract version, home path/identity and
 * both nonces. The client verifies the server's proof before sending any proof of its own, and
 * both sides compare proofs timing-safely; no reusable credential leaves the local filesystem.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";

import { ArgosV2Error } from "../errors.js";
import type { V2HomeIdentity } from "../home.js";
import { V2_FILE_MODE } from "../home.js";
import type { DaemonPaths } from "../platform/socket.js";
import {
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  type DaemonHelloChallengeResult,
  type DaemonHelloParams,
  type DaemonHelloProofParams,
} from "../rpc/protocol.js";

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/u;
const TOKEN_MAX_BYTES = 256;
const NONCE_PATTERN = /^[0-9a-f]{32}$/u;
const PROOF_PATTERN = /^[0-9a-f]{64}$/u;
const CLIENT_PROOF_LABEL = "argos-v2-daemon-client-proof-v1";
const SERVER_PROOF_LABEL = "argos-v2-daemon-server-proof-v1";

type FsConstants = { readonly O_NOFOLLOW?: number; readonly O_CLOEXEC?: number };
const NO_FOLLOW = (constants as FsConstants).O_NOFOLLOW ?? 0;
const CLOEXEC = (constants as FsConstants).O_CLOEXEC ?? 0;

function effectiveUid(expectedUid: number | undefined): number | undefined {
  if (expectedUid !== undefined) return expectedUid;
  if (typeof process.geteuid === "function") return process.geteuid();
  if (typeof process.getuid === "function") return process.getuid();
  return undefined;
}

interface OpenedToken {
  readonly fd: number;
  readonly info: Stats;
  readonly uid: number | undefined;
}

function errnoOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * Open the token path without following a symlink and validate its descriptor metadata before
 * reading or allocating anything. Returns `undefined` only for a confirmed missing path.
 */
function openExistingToken(
  paths: DaemonPaths,
  expectedUid?: number,
  requirePrivate = false,
): OpenedToken | undefined {
  const uid = effectiveUid(expectedUid);
  let fd: number;
  try {
    fd = openSync(paths.tokenPath, constants.O_RDONLY | NO_FOLLOW | CLOEXEC);
  } catch (error) {
    const code = errnoOf(error);
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") {
      throw new ArgosV2Error("token_invalid", "the home token must be a regular file, not a symlink");
    }
    throw new ArgosV2Error("token_invalid", "the home token could not be opened");
  }
  let keep = false;
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      throw new ArgosV2Error("token_invalid", "the home token must be a regular file, not a symlink");
    }
    if (info.nlink !== 1) {
      throw new ArgosV2Error("token_invalid", "the home token must not be hard-linked");
    }
    if (uid !== undefined && info.uid !== uid) {
      throw new ArgosV2Error("token_invalid", "the home token is not owned by the current operator");
    }
    if (info.size > TOKEN_MAX_BYTES) {
      throw new ArgosV2Error("token_invalid", "the home token is malformed");
    }
    if (requirePrivate && (info.mode & 0o777) !== V2_FILE_MODE) {
      throw new ArgosV2Error("token_invalid", "the home token must be private mode 0600");
    }
    keep = true;
    return { fd, info, uid };
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("token_invalid", "the home token could not be inspected");
  } finally {
    if (!keep) {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
  }
}

/** Read at most the validated descriptor size before allocating (bound is `TOKEN_MAX_BYTES`). */
function readTokenText(opened: OpenedToken): string {
  const limit = opened.info.size;
  const buffer = Buffer.allocUnsafe(limit + 1);
  let offset = 0;
  for (;;) {
    let read: number;
    try {
      read = readSync(opened.fd, buffer, offset, buffer.length - offset, offset);
    } catch {
      throw new ArgosV2Error("token_invalid", "the home token could not be read");
    }
    if (read <= 0) break;
    offset += read;
    if (offset > limit) {
      throw new ArgosV2Error("token_invalid", "the home token is malformed");
    }
    if (offset === buffer.length) break;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset)).trim();
  } catch {
    throw new ArgosV2Error("token_invalid", "the home token is malformed");
  }
  if (text.length === 0) throw new ArgosV2Error("token_invalid", "the home token is empty");
  return text;
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Already closed.
  }
}

/**
 * Owner-side token preparation. A valid existing token is preserved and only a valid one may
 * have its private mode repaired; a symlinked, hard-linked, foreign, empty or malformed file fails
 * closed without any mutation.
 */
export function ensureDaemonToken(paths: DaemonPaths, expectedUid?: number): string {
  const opened = openExistingToken(paths, expectedUid, false);
  if (opened !== undefined) {
    try {
      const text = readTokenText(opened);
      if (!TOKEN_PATTERN.test(text)) {
        throw new ArgosV2Error("token_invalid", "the home token is malformed");
      }
      if ((opened.info.mode & 0o777) !== V2_FILE_MODE) {
        fchmodSync(opened.fd, V2_FILE_MODE);
        const after = fstatSync(opened.fd);
        if ((after.mode & 0o777) !== V2_FILE_MODE) {
          throw new ArgosV2Error("token_invalid", "the home token must be private mode 0600");
        }
      }
      return text;
    } catch (error) {
      if (error instanceof ArgosV2Error) throw error;
      throw new ArgosV2Error("token_invalid", "the home token could not be prepared");
    } finally {
      closeQuietly(opened.fd);
    }
  }
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const temporary = `${paths.tokenPath}.argos-tmp-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  let fd: number | undefined;
  try {
    fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW | CLOEXEC,
      V2_FILE_MODE,
    );
    const stagedInfo = fstatSync(fd);
    if (!stagedInfo.isFile() || stagedInfo.nlink !== 1) {
      throw new ArgosV2Error("token_invalid", "the home token could not be created");
    }
    if ((stagedInfo.mode & 0o777) !== V2_FILE_MODE) fchmodSync(fd, V2_FILE_MODE);
    const verified = fstatSync(fd);
    if ((verified.mode & 0o777) !== V2_FILE_MODE) {
      throw new ArgosV2Error("token_invalid", "the home token must be private mode 0600");
    }
    writeFileSync(fd, `${token}\n`, { encoding: "utf8" });
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, paths.tokenPath);
    const placed = lstatSync(paths.tokenPath);
    if (
      placed.isSymbolicLink() ||
      !placed.isFile() ||
      placed.dev !== verified.dev ||
      placed.ino !== verified.ino ||
      (placed.mode & 0o777) !== V2_FILE_MODE
    ) {
      throw new ArgosV2Error("token_invalid", "the home token could not be verified after creation");
    }
    return token;
  } catch (error) {
    if (fd !== undefined) closeQuietly(fd);
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Nothing staged.
    }
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("token_invalid", "the home token could not be created", { cause: error });
  }
}

/** Client-side token read: no-follow, bounded before allocation, private and never invents a token. */
export function readDaemonToken(paths: DaemonPaths, expectedUid?: number): string {
  const opened = openExistingToken(paths, expectedUid, true);
  if (opened === undefined) {
    throw new ArgosV2Error("token_missing", "the home token is not available yet");
  }
  try {
    const text = readTokenText(opened);
    if (!TOKEN_PATTERN.test(text)) {
      throw new ArgosV2Error("token_invalid", "the home token is malformed");
    }
    return text;
  } finally {
    closeQuietly(opened.fd);
  }
}

export function createDaemonNonce(): string {
  return randomBytes(16).toString("hex");
}

export function isDaemonNonce(value: string): boolean {
  return NONCE_PATTERN.test(value);
}

export interface DaemonProofContext {
  readonly home: string;
  readonly homeIdentity: string;
  readonly clientNonce: string;
  readonly serverNonce: string;
}

function daemonAuthKey(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function daemonProofTranscript(direction: "client" | "server", context: DaemonProofContext): string {
  const label = direction === "client" ? CLIENT_PROOF_LABEL : SERVER_PROOF_LABEL;
  return [
    label,
    String(V2_PROTOCOL_MAJOR),
    String(V2_CONTRACT_VERSION),
    context.home,
    context.homeIdentity,
    context.clientNonce,
    context.serverNonce,
  ].join("\0");
}

/** Compute one direction-specific HMAC proof over the full handshake binding. */
export function computeDaemonProof(
  direction: "client" | "server",
  token: string,
  context: DaemonProofContext,
): string {
  return createHmac("sha256", daemonAuthKey(token))
    .update(daemonProofTranscript(direction, context), "utf8")
    .digest("hex");
}

/** Timing-safe comparison of two fixed-size hex proofs; malformed proofs never compare equal. */
export function verifyDaemonProof(provided: string, expected: string): boolean {
  if (!PROOF_PATTERN.test(provided) || !PROOF_PATTERN.test(expected)) return false;
  const providedBytes = Buffer.from(provided, "hex");
  const expectedBytes = Buffer.from(expected, "hex");
  return providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes);
}

export interface DaemonPendingHello {
  readonly clientNonce: string;
  readonly serverNonce: string;
}

/** Owner-side handshake verifier over the private home identity, protocol and token proofs. */
export class DaemonAuth {
  readonly #home: V2HomeIdentity;
  readonly #token: string;

  constructor(home: V2HomeIdentity, token: string) {
    this.#home = home;
    this.#token = token;
  }

  get home(): V2HomeIdentity {
    return this.#home;
  }

  createChallenge(params: DaemonHelloParams): {
    readonly challenge: DaemonHelloChallengeResult;
    readonly pending: DaemonPendingHello;
  } {
    if (params.home !== this.#home.realPath || params.homeIdentity !== this.#home.identity) {
      throw new ArgosV2Error("home_mismatch", "the handshake home does not match this daemon");
    }
    if (!isDaemonNonce(params.clientNonce)) {
      throw new ArgosV2Error("invalid_params", "the handshake client nonce is malformed");
    }
    const serverNonce = createDaemonNonce();
    const context: DaemonProofContext = {
      home: this.#home.realPath,
      homeIdentity: this.#home.identity,
      clientNonce: params.clientNonce,
      serverNonce,
    };
    const serverProof = computeDaemonProof("server", this.#token, context);
    return {
      challenge: {
        home: this.#home.realPath,
        homeIdentity: this.#home.identity,
        serverNonce,
        serverProof,
      },
      pending: { clientNonce: params.clientNonce, serverNonce },
    };
  }

  /** Throws `home_mismatch` or `unauthorized`; callers must not proceed to any method after. */
  verifyClientProof(params: DaemonHelloProofParams, pending: DaemonPendingHello): void {
    if (params.home !== this.#home.realPath || params.homeIdentity !== this.#home.identity) {
      throw new ArgosV2Error("home_mismatch", "the handshake home does not match this daemon");
    }
    if (params.clientNonce !== pending.clientNonce || params.serverNonce !== pending.serverNonce) {
      throw new ArgosV2Error("unauthorized", "the daemon handshake proof was refused");
    }
    const expected = computeDaemonProof("client", this.#token, {
      home: this.#home.realPath,
      homeIdentity: this.#home.identity,
      clientNonce: pending.clientNonce,
      serverNonce: pending.serverNonce,
    });
    if (!verifyDaemonProof(params.clientProof, expected)) {
      throw new ArgosV2Error("unauthorized", "the daemon handshake proof was refused");
    }
  }
}

export function createDaemonAuth(home: V2HomeIdentity, token: string): DaemonAuth {
  return new DaemonAuth(home, token);
}
