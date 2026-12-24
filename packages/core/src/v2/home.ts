/**
 * Private Argos v2 home namespace and identity.
 *
 * The v2 state root is `ARGOS_V2_HOME` when set, else `~/.argos/v2/`. It is deliberately distinct
 * from the v1 `$ARGOS_HOME` (`~/.argos/`): this module validates and creates only the v2 directory
 * (`0700`, owned by the effective uid) and never opens, changes or repairs the v1 home or any v1
 * state file. A v1 directory supplied as the override is refused before storage is touched.
 *
 * The home identity binds requested receipts and request digests to one concrete directory
 * incarnation (canonical real path, device, inode, owner uid) without persisting any secret.
 */

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

import { ArgosV2Error } from "./errors.js";
import { sha256HexText } from "./json.js";

/** Mode required for the private v2 home directory. */
export const V2_HOME_MODE = 0o700;
/** Mode required for files inside the private v2 home (SQLite and its side files). */
export const V2_FILE_MODE = 0o600;
/** File name of the single v2 SQLite store inside the private home. */
export const V2_DATABASE_FILE_NAME = "argos.sqlite";
/** File name of the positive v2 storage identity marker inside the private home. */
export const V2_STORAGE_IDENTITY_FILE_NAME = "argos-v2-identity.json";
/** Version of the v2 storage identity marker document. */
export const V2_STORAGE_IDENTITY_VERSION = 1;
const V2_STORAGE_IDENTITY_MAX_BYTES = 512;

const V1_STATE_MARKERS = ["token", "serve.pid"] as const;

export interface V2HomeIdentity {
  readonly path: string;
  readonly realPath: string;
  readonly identity: string;
  readonly uid: number;
  readonly dev: number;
  readonly ino: number;
}

export interface V2HomeOptions {
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
}

export interface OpenV2HomeOptions extends V2HomeOptions {
  readonly create?: boolean;
}

function effectiveUid(expectedUid: number | undefined): number | undefined {
  if (expectedUid !== undefined) return expectedUid;
  if (typeof process.geteuid === "function") return process.geteuid();
  if (typeof process.getuid === "function") return process.getuid();
  return undefined;
}

function homeDirectory(env: NodeJS.ProcessEnv): string {
  const candidate = env["HOME"];
  if (
    candidate !== undefined &&
    candidate.trim() !== "" &&
    candidate.startsWith("/") &&
    !candidate.includes("\0")
  ) {
    return candidate;
  }
  return homedir();
}

function homeError(code: "home_invalid" | "home_not_owned" | "home_permissions", message: string): never {
  throw new ArgosV2Error(code, message);
}

/** Validate the lexical shape of a v2 home path before any filesystem access. */
export function assertSafeV2HomePath(path: string): void {
  if (typeof path !== "string" || path.length === 0 || !path.startsWith("/") || path.includes("\0")) {
    homeError("home_invalid", "the v2 home must be an absolute NUL-free path");
  }
  if (path === "/" || resolve(path) !== path) {
    homeError("home_invalid", "the v2 home path must be normalized (no relative, dot or duplicate components)");
  }
  const components = path.slice(1).split("/");
  if (components.some((component) => component === "" || component === "." || component === "..")) {
    homeError("home_invalid", "the v2 home path contains an unsafe component");
  }
}

function assertNotV1Home(path: string, env: NodeJS.ProcessEnv): void {
  const homeDir = homeDirectory(env);
  const configuredV1 = env["ARGOS_HOME"];
  const v1Homes: string[] = [];
  if (configuredV1 !== undefined && configuredV1.trim() !== "" && !configuredV1.includes("\0")) {
    v1Homes.push(resolve(configuredV1));
  }
  const defaultV1 = resolve(join(homeDir, ".argos"));
  if (!v1Homes.includes(defaultV1)) v1Homes.push(defaultV1);
  const canonicalPath = canonicalizePotentialPath(path);
  for (const v1Lexical of v1Homes) {
    const v1 = canonicalizePotentialPath(v1Lexical);
    if (canonicalPath === v1) {
      homeError("home_invalid", "ARGOS_V2_HOME must not be the v1 ARGOS_HOME directory");
    }
    if (canonicalPath.startsWith(`${v1}${sep}`)) {
      // The conventional private child is allowed; any other v1 descendant may overlap v1 state.
      if (canonicalPath !== join(v1, "v2")) {
        homeError("home_invalid", "ARGOS_V2_HOME must not use a non-dedicated directory inside the v1 home");
      }
    }
    if (v1.startsWith(`${canonicalPath}${sep}`)) {
      homeError("home_invalid", "ARGOS_V2_HOME must not be an ancestor of the v1 home");
    }
  }
}

/**
 * Resolve the existing prefix of an absolute path (following platform symlinks such as
 * macOS `/var`) and re-append missing components, without creating anything. A dangling or
 * inaccessible component fails closed instead of being treated as missing.
 */
function canonicalizePotentialPath(path: string): string {
  let probe = resolve(path);
  const missing: string[] = [];
  for (;;) {
    let exists = true;
    try {
      lstatSync(probe);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        homeError("home_invalid", "the v2 home path is not accessible");
      }
      exists = false;
    }
    if (exists) {
      let real: string;
      try {
        real = realpathSync(probe);
      } catch {
        homeError("home_invalid", "the v2 home path contains an unresolvable component");
      }
      if (missing.length > 0 && !statSync(real).isDirectory()) {
        homeError("home_invalid", "a parent component of the v2 home is not a directory");
      }
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    }
    const parent = dirname(probe);
    if (parent === probe) return resolve(path);
    missing.push(basename(probe));
    probe = parent;
  }
}

/** Resolve the configured v2 home path without touching the filesystem. */
export function resolveV2HomePath(
  options: { readonly home?: string; readonly env?: NodeJS.ProcessEnv } = {},
): string {
  const env = options.env ?? process.env;
  const override =
    options.home ??
    (() => {
      const value = env["ARGOS_V2_HOME"];
      return value !== undefined && value.trim() !== "" ? value : undefined;
    })();
  const path =
    override ?? join(homeDirectory(env), ".argos", "v2");
  assertSafeV2HomePath(path);
  assertNotV1Home(path, env);
  return path;
}

function assertNoV1Markers(path: string): void {
  for (const marker of V1_STATE_MARKERS) {
    try {
      lstatSync(join(path, marker));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      homeError("home_invalid", "the v2 home contains an unreadable v1 state marker");
    }
    homeError("home_invalid", "the v2 home contains a v1 state marker (token or serve.pid)");
  }
}

function openHome(options: OpenV2HomeOptions): V2HomeIdentity {
  const env = options.env ?? process.env;
  const path = resolveV2HomePath({
    ...(options.home === undefined ? {} : { home: options.home }),
    env,
  });
  const create = options.create ?? true;
  const expectedUid = effectiveUid(options.expectedUid);
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      homeError("home_invalid", "the v2 home is not accessible");
    }
    if (!create) {
      homeError("home_invalid", "the v2 home is missing");
    }
    const parent = dirname(path);
    mkdirSync(parent, { recursive: true, mode: V2_HOME_MODE });
    mkdirSync(path, { mode: V2_HOME_MODE });
    // Only the v2 home itself is chmodded; the parent v1 directory is never changed.
    chmodSync(path, V2_HOME_MODE);
    info = lstatSync(path);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    homeError("home_invalid", "the v2 home must be a real directory, never a symlink");
  }
  if (expectedUid !== undefined && info.uid !== expectedUid) {
    homeError("home_not_owned", "the v2 home is not owned by the current operator");
  }
  if ((info.mode & 0o077) !== 0 || (info.mode & 0o700) !== 0o700) {
    homeError("home_permissions", "the v2 home must be private mode 0700");
  }
  assertNoV1Markers(path);
  let realPath: string;
  try {
    realPath = realpathSync(path);
  } catch {
    homeError("home_invalid", "the v2 home could not be resolved");
  }
  assertNotV1Home(realPath, env);
  const identity = sha256HexText(
    `argos-v2-home\0${realPath}\0${String(info.uid)}\0${String(info.dev)}\0${String(info.ino)}`,
  );
  return Object.freeze({
    path,
    realPath,
    identity,
    uid: info.uid,
    dev: info.dev,
    ino: info.ino,
  });
}

/** Validate an existing private v2 home without creating it. Never touches the parent v1 home. */
export function verifyV2Home(options: V2HomeOptions = {}): V2HomeIdentity {
  return openHome({ ...options, create: false });
}

/**
 * Open (and, unless `create: false`, create) the private v2 namespace. A missing directory is
 * created at `0700`; an existing directory is verified, never repaired, so an unsafe mode or a
 * v1 home supplied as the override fails closed before storage is opened.
 */
export function openV2Home(options: OpenV2HomeOptions = {}): V2HomeIdentity {
  return openHome(options);
}

/** Absolute path of the v2 SQLite store inside a verified v2 home. */
export function v2DatabasePath(home: string | V2HomeIdentity): string {
  return join(typeof home === "string" ? home : home.path, V2_DATABASE_FILE_NAME);
}

function privateFileStat(path: string, expectedUid: number | undefined): Stats | undefined {
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    homeError("home_invalid", "a v2 storage file is not accessible");
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    homeError("home_invalid", "a v2 storage file must be a regular file, never a symlink");
  }
  if (info.nlink !== 1) {
    homeError("home_invalid", "a v2 storage file must not be hard-linked");
  }
  if (expectedUid !== undefined && info.uid !== expectedUid) {
    homeError("home_not_owned", "a v2 storage file is not owned by the current operator");
  }
  return info;
}

/**
 * Refuse unsafe storage paths (symlink or foreign-owned database or side files) before SQLite
 * opens anything. Does not require the files to exist yet.
 */
export function assertV2StoragePathsSafe(dbPath: string, expectedUid?: number): void {
  const uid = effectiveUid(expectedUid);
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    privateFileStat(path, uid);
  }
}

/** Absolute path of the v2 storage identity marker inside a verified v2 home. */
export function v2StorageIdentityPath(home: string | V2HomeIdentity): string {
  return join(typeof home === "string" ? home : home.path, V2_STORAGE_IDENTITY_FILE_NAME);
}

function verifyStorageIdentityMarker(
  home: V2HomeIdentity,
  markerPath: string,
  info: Stats,
): void {
  if ((info.mode & 0o777) !== V2_FILE_MODE) {
    homeError("home_permissions", "the v2 storage identity must be private mode 0600");
  }
  if (info.size > V2_STORAGE_IDENTITY_MAX_BYTES) {
    homeError("home_invalid", "the v2 storage identity is too large");
  }
  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(markerPath));
    parsed = JSON.parse(text) as unknown;
  } catch {
    homeError("home_invalid", "the v2 storage identity is unreadable");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    homeError("home_invalid", "the v2 storage identity is malformed");
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (
    keys.length !== 2 ||
    keys[0] !== "identity" ||
    keys[1] !== "version" ||
    record["version"] !== V2_STORAGE_IDENTITY_VERSION ||
    record["identity"] !== home.identity
  ) {
    homeError("home_invalid", "the v2 storage identity does not match this home");
  }
}

/**
 * Require a positive v2 storage identity before opening an existing database: an existing
 * database or side file without a valid marker bound to this exact home incarnation is refused
 * untouched (for example database-only v1 state with no token or serve.pid). A brand-new home
 * gets its `0600` marker before SQLite creates any storage file.
 */
export function ensureV2StorageIdentity(home: V2HomeIdentity, expectedUid?: number): void {
  const uid = effectiveUid(expectedUid);
  const markerPath = v2StorageIdentityPath(home);
  const dbPath = v2DatabasePath(home);
  let storageExists = false;
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (privateFileStat(path, uid) !== undefined) storageExists = true;
  }
  const existingMarker = privateFileStat(markerPath, uid);
  if (existingMarker !== undefined) {
    verifyStorageIdentityMarker(home, markerPath, existingMarker);
    return;
  }
  if (storageExists) {
    homeError(
      "home_invalid",
      "an existing v2 database is missing its positive v2 storage identity marker",
    );
  }
  const body = JSON.stringify({ version: V2_STORAGE_IDENTITY_VERSION, identity: home.identity });
  try {
    writeFileSync(markerPath, body, { mode: V2_FILE_MODE, flag: "wx" });
    chmodSync(markerPath, V2_FILE_MODE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      homeError("home_invalid", "the v2 storage identity could not be written");
    }
    const raced = privateFileStat(markerPath, uid);
    if (raced === undefined) {
      homeError("home_invalid", "the v2 storage identity could not be verified");
    }
    verifyStorageIdentityMarker(home, markerPath, raced);
    return;
  }
  const created = privateFileStat(markerPath, uid);
  if (created === undefined) {
    homeError("home_invalid", "the v2 storage identity disappeared after creation");
  }
  verifyStorageIdentityMarker(home, markerPath, created);
}

/**
 * Restrict the SQLite database and its WAL/SHM side files to `0600` and verify ownership and
 * regular-file shape. Missing side files are fine (they may not exist until the first write).
 */
export function enforceV2StorageModes(dbPath: string, expectedUid?: number): void {
  const uid = effectiveUid(expectedUid);
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    const info = privateFileStat(path, uid);
    if (info === undefined) continue;
    if ((info.mode & 0o077) !== 0) {
      chmodSync(path, V2_FILE_MODE);
    }
    const after = privateFileStat(path, uid);
    if (after !== undefined && (after.mode & 0o777) !== V2_FILE_MODE) {
      homeError("home_permissions", "a v2 storage file must be private mode 0600");
    }
    if (after !== undefined && (after.mode & 0o777) === V2_FILE_MODE) continue;
    homeError("home_invalid", "a v2 storage file disappeared while enforcing permissions");
  }
}
