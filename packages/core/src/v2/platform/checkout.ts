/**
 * Canonical checkout identity for Argos v2 shared-checkout coordination (macOS/Linux).
 *
 * A worker is authorized against the real project directory exactly as before and keeps that
 * canonical directory as its cwd. The checkout reservation key is derived separately: for a Git
 * worktree it is the canonical worktree top level (never the common Git directory), so aliases,
 * symlinks and nested cwds inside one worktree share one key while distinct linked worktrees get
 * distinct keys. Only a directory proven not to carry any Git metadata retains the legacy
 * project-root key for readers. The resolver fails closed on missing tooling, dubious ownership,
 * malformed metadata, permission errors and ambiguous lookups, and never echoes paths in errors.
 *
 * `rootId` is the exact (device, inode) pair of the verified worktree/project root captured as
 * bigint decimal text (`dev:ino`, never a lossy JavaScript number). Path keys alone cannot detect
 * bind-mounted aliases of one directory or an active worktree renamed while a worker retains its
 * cwd, so coordination matches both the path key and the stable root filesystem identity: two
 * scopes conflict when their keys are equal or their exact rootIds are equal.
 *
 * Git is invoked only through the trusted host process boundary in `platform/helper.ts`, using a
 * fixed absolute executable, fixed argv, sanitized environment (no inherited Git overrides), no
 * shell, bounded time and bounded output.
 */

import {
  accessSync,
  constants,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";

import {
  spawnSanitizedHostCommand,
  type SanitizedHostCommandOptions,
  type SyncCommandResult,
} from "./helper.js";

export const CHECKOUT_IDENTITY_VERSION = 1 as const;
export const CHECKOUT_GIT_TIMEOUT_MS = 5_000;
export const CHECKOUT_GIT_MAX_BUFFER = 64 * 1024;
const MAX_IDENTITY_PATH_LENGTH = 1_024;

/** Trusted system Git executable locations; never resolved through the inherited PATH. */
export const CHECKOUT_GIT_CANDIDATES: readonly string[] = Object.freeze([
  "/usr/bin/git",
  "/bin/git",
]);

/** Fixed probe argv; the project directory is passed only as cwd. */
export const CHECKOUT_GIT_ARGS: readonly string[] = Object.freeze([
  "--no-optional-locks",
  "rev-parse",
  "--show-toplevel",
  "--is-inside-work-tree",
  "--is-bare-repository",
  "--absolute-git-dir",
]);

export type CheckoutIdentityKind = "git-worktree" | "non-git";

/**
 * Private identity snapshot bound to a run/attempt for dispatch revalidation. `key` is the
 * canonical worktree top for Git (or the canonical project root for proven non-Git readers);
 * the remaining file identities detect path replacement while a request waits/restarts.
 */
export type CheckoutIdentitySnapshot = {
  readonly version: typeof CHECKOUT_IDENTITY_VERSION;
  readonly kind: CheckoutIdentityKind;
  readonly key: string;
  readonly projectId: string;
  readonly rootId: string;
  readonly gitDir?: string;
  readonly gitDirId?: string;
};

export type CheckoutResolutionFailureCode =
  | "missing_tooling"
  | "dubious_ownership"
  | "malformed_metadata"
  | "permission_denied"
  | "ambiguous_lookup";

export type CheckoutResolution =
  | { readonly ok: true; readonly identity: CheckoutIdentitySnapshot }
  | {
      readonly ok: false;
      readonly code: CheckoutResolutionFailureCode;
      readonly message: string;
    };

export type CheckoutResolver = (projectRoot: string) => CheckoutResolution;

export interface ResolveCheckoutOptions {
  /** Internal in-process test seam for the trusted host command runner. */
  readonly commandRunner?: (options: SanitizedHostCommandOptions) => SyncCommandResult;
  /** Internal in-process test seam for fixed executable candidates. */
  readonly gitCandidates?: readonly string[];
}

const FAILURE_MESSAGES: Readonly<Record<CheckoutResolutionFailureCode, string>> = Object.freeze({
  missing_tooling: "the trusted Git executable is unavailable",
  dubious_ownership: "the Git checkout ownership could not be verified",
  malformed_metadata: "the Git checkout metadata is malformed",
  permission_denied: "the checkout metadata is not accessible",
  ambiguous_lookup: "the checkout identity could not be determined unambiguously",
});

function failure(code: CheckoutResolutionFailureCode): { readonly ok: false; readonly code: CheckoutResolutionFailureCode; readonly message: string } {
  return { ok: false, code, message: FAILURE_MESSAGES[code] };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function isBoundedAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_IDENTITY_PATH_LENGTH &&
    value.startsWith("/") &&
    !value.includes("\0")
  );
}

/** Validate exact bigint decimal `dev:ino` filesystem identity strings without numeric coercion. */
export function isCheckoutFileIdentity(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,32}:\d{1,32}$/u.test(value);
}

/**
 * Validate a versioned checkout identity snapshot. Returns a bounded reason without any path so
 * callers can fail closed without echoing private paths into public errors.
 */
export function checkoutIdentityError(
  value: unknown,
  label = "checkout identity",
): string | null {
  if (!isPlainRecord(value)) return `${label} must be an object`;
  const keys = Object.keys(value);
  const allowed = new Set([
    "version",
    "kind",
    "key",
    "projectId",
    "rootId",
    "gitDir",
    "gitDirId",
  ]);
  for (const key of keys) {
    if (!allowed.has(key)) return `${label} contains an unknown property`;
  }
  if (value["version"] !== CHECKOUT_IDENTITY_VERSION) {
    return `${label} version must be ${String(CHECKOUT_IDENTITY_VERSION)}`;
  }
  const kind = value["kind"];
  if (kind !== "git-worktree" && kind !== "non-git") {
    return `${label} kind is invalid`;
  }
  if (!isBoundedAbsolutePath(value["key"])) return `${label} key is invalid`;
  if (!isCheckoutFileIdentity(value["projectId"])) return `${label} projectId is invalid`;
  if (!isCheckoutFileIdentity(value["rootId"])) return `${label} rootId is invalid`;
  const gitDir = value["gitDir"];
  const gitDirId = value["gitDirId"];
  if (kind === "git-worktree") {
    if (!isBoundedAbsolutePath(gitDir)) return `${label} gitDir is invalid`;
    if (!isCheckoutFileIdentity(gitDirId)) return `${label} gitDirId is invalid`;
    if (value["key"] === "/") return `${label} key is invalid`;
  } else {
    if (gitDir !== undefined || gitDirId !== undefined) {
      return `${label} must not carry Git metadata for a non-Git checkout`;
    }
  }
  return null;
}

export function isCheckoutIdentitySnapshot(value: unknown): value is CheckoutIdentitySnapshot {
  return checkoutIdentityError(value) === null;
}

export function copyCheckoutIdentity(
  identity: CheckoutIdentitySnapshot,
): CheckoutIdentitySnapshot {
  return {
    version: CHECKOUT_IDENTITY_VERSION,
    kind: identity.kind,
    key: identity.key,
    projectId: identity.projectId,
    rootId: identity.rootId,
    ...(identity.gitDir === undefined ? {} : { gitDir: identity.gitDir }),
    ...(identity.gitDirId === undefined ? {} : { gitDirId: identity.gitDirId }),
  };
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null) {
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

function fsFailure(error: unknown): { readonly ok: false; readonly code: CheckoutResolutionFailureCode; readonly message: string } {
  const code = errorCodeOf(error);
  return failure(code === "EACCES" || code === "EPERM" ? "permission_denied" : "ambiguous_lookup");
}

function fileIdentity(path: string): string | null {
  try {
    const info = statSync(path, { bigint: true });
    if (!info.isDirectory()) return null;
    return `${info.dev.toString()}:${info.ino.toString()}`;
  } catch {
    return null;
  }
}

function statDirectory(path: string): { readonly ok: true; readonly identity: string } | { readonly ok: false; readonly code: CheckoutResolutionFailureCode; readonly message: string } {
  try {
    const info = statSync(path, { bigint: true });
    if (!info.isDirectory()) return failure("ambiguous_lookup");
    return { ok: true, identity: `${info.dev.toString()}:${info.ino.toString()}` };
  } catch (error) {
    return fsFailure(error);
  }
}

function isExecutableRegularFile(candidate: string): boolean {
  try {
    const info = lstatSync(candidate);
    if (!info.isFile() || info.isSymbolicLink()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function selectedGitExecutable(
  options: ResolveCheckoutOptions,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly code: CheckoutResolutionFailureCode; readonly message: string } {
  const candidates = options.gitCandidates ?? CHECKOUT_GIT_CANDIDATES;
  if (!Array.isArray(candidates) || candidates.length === 0) return failure("missing_tooling");
  if (options.commandRunner !== undefined) {
    const first = candidates[0];
    if (typeof first !== "string" || !isBoundedAbsolutePath(first)) return failure("missing_tooling");
    return { ok: true, path: first };
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && isBoundedAbsolutePath(candidate) && isExecutableRegularFile(candidate)) {
      return { ok: true, path: candidate };
    }
  }
  return failure("missing_tooling");
}

type MetadataScan =
  | { readonly kind: "none" }
  | { readonly kind: "found" }
  | { readonly kind: "fail"; readonly resolution: CheckoutResolution };

function looksLikeBareGitDir(directory: string): boolean | CheckoutResolution {
  const check = (name: string, wantsDirectory: boolean): boolean | CheckoutResolution => {
    try {
      const info = lstatSync(join(directory, name));
      if (info.isSymbolicLink()) return false;
      return wantsDirectory ? info.isDirectory() : info.isFile();
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      if (code === "EACCES" || code === "EPERM") return failure("permission_denied");
      return failure("ambiguous_lookup");
    }
  };
  const head = check("HEAD", false);
  if (typeof head !== "boolean") return head;
  if (!head) return false;
  const objects = check("objects", true);
  if (typeof objects !== "boolean") return objects;
  if (!objects) return false;
  const refs = check("refs", true);
  if (typeof refs !== "boolean") return refs;
  return refs;
}

function scanGitMetadata(realProject: string): MetadataScan {
  let current = realProject;
  for (;;) {
    const dotGit = join(current, ".git");
    let found: { readonly kind: "none" } | { readonly kind: "found" } | { readonly kind: "fail"; readonly resolution: CheckoutResolution } = {
      kind: "none",
    };
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(dotGit);
    } catch (error) {
      const code = errorCodeOf(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        const resolution = code === "EACCES" || code === "EPERM" ? failure("permission_denied") : failure("ambiguous_lookup");
        return { kind: "fail", resolution };
      }
    }
    if (info !== undefined) {
      if (info.isSymbolicLink()) {
        return { kind: "fail", resolution: failure("malformed_metadata") };
      }
      if (info.isDirectory()) {
        found = { kind: "found" };
      } else if (info.isFile()) {
        if (info.size <= 0 || info.size > 4_096) {
          return { kind: "fail", resolution: failure("malformed_metadata") };
        }
        found = { kind: "found" };
      } else {
        return { kind: "fail", resolution: failure("malformed_metadata") };
      }
    }
    if (found.kind === "found") return found;
    const bare = looksLikeBareGitDir(current);
    if (typeof bare !== "boolean") return { kind: "fail", resolution: bare };
    if (bare) {
      return { kind: "fail", resolution: failure("ambiguous_lookup") };
    }
    const parent = dirname(current);
    if (parent === current) return { kind: "none" };
    current = parent;
  }
}

function classifyGitFailure(stderr: string): CheckoutResolutionFailureCode {
  const text = stderr.toLowerCase();
  if (/dubious ownership|unsafe repository|safe\.directory/u.test(text)) {
    return "dubious_ownership";
  }
  if (
    /permission denied|operation not permitted|eacces|eperm|not accessible|failed to read|unable to read|id did not resolve/u.test(
      text,
    )
  ) {
    return "permission_denied";
  }
  if (
    /invalid gitfile|not a git repository|bad config|corrupt|malformed|bad object|not a valid|gitfile|failed to resolve|could not open|could not read|unable to access/u.test(
      text,
    )
  ) {
    return "malformed_metadata";
  }
  return "ambiguous_lookup";
}

function classifySpawnError(errorCode: string | undefined): CheckoutResolutionFailureCode {
  if (errorCode === "ENOENT" || errorCode === "ENOTDIR") return "missing_tooling";
  if (errorCode === "EACCES" || errorCode === "EPERM") return "permission_denied";
  return "ambiguous_lookup";
}

function resolveGitCheckout(
  realProject: string,
  projectId: string,
  options: ResolveCheckoutOptions,
): CheckoutResolution {
  const executable = selectedGitExecutable(options);
  if (!executable.ok) return executable;
  const runner = options.commandRunner ?? spawnSanitizedHostCommand;
  let result: SyncCommandResult;
  try {
    result = runner({
      command: executable.path,
      args: [...CHECKOUT_GIT_ARGS],
      cwd: realProject,
      timeoutMs: CHECKOUT_GIT_TIMEOUT_MS,
      maxBuffer: CHECKOUT_GIT_MAX_BUFFER,
    });
  } catch {
    return failure("ambiguous_lookup");
  }
  if (result.errorCode !== undefined) return failure(classifySpawnError(result.errorCode));
  if (result.status === null) return failure(classifyGitFailure(result.stderr));
  if (result.status !== 0) return failure(classifyGitFailure(result.stderr));
  if (result.stdout.includes("\0")) return failure("ambiguous_lookup");
  const normalized = result.stdout.replace(/\r?\n$/u, "");
  const lines = normalized.split(/\r?\n/u);
  if (lines.length !== 4) return failure("ambiguous_lookup");
  const [topRaw, inside, bare, gitDirRaw] = lines as [string, string, string, string];
  if (inside !== "true" || bare !== "false") return failure("ambiguous_lookup");
  if (!isBoundedAbsolutePath(topRaw) || !isBoundedAbsolutePath(gitDirRaw)) {
    return failure("ambiguous_lookup");
  }
  let realTop: string;
  let realGitDir: string;
  try {
    realTop = realpathSync(topRaw);
    realGitDir = realpathSync(gitDirRaw);
  } catch (error) {
    return fsFailure(error);
  }
  if (!isBoundedAbsolutePath(realTop) || !isBoundedAbsolutePath(realGitDir) || realTop === "/") {
    return failure("ambiguous_lookup");
  }
  const topStat = statDirectory(realTop);
  if (!topStat.ok) return topStat;
  const gitDirStat = statDirectory(realGitDir);
  if (!gitDirStat.ok) return gitDirStat;
  if (realProject !== realTop && !realProject.startsWith(`${realTop}/`)) {
    return failure("ambiguous_lookup");
  }
  return {
    ok: true,
    identity: {
      version: CHECKOUT_IDENTITY_VERSION,
      kind: "git-worktree",
      key: realTop,
      projectId,
      rootId: topStat.identity,
      gitDir: realGitDir,
      gitDirId: gitDirStat.identity,
    },
  };
}

/**
 * Resolve one canonical checkout identity for an authorized project directory. Aliases and
 * symlinks are canonicalized first; proven non-Git directories keep the legacy project-root key;
 * every Git metadata or tooling uncertainty fails closed without echoing paths.
 */
export function resolveCheckoutIdentity(
  projectRoot: string,
  options: ResolveCheckoutOptions = {},
): CheckoutResolution {
  if (!isBoundedAbsolutePath(projectRoot)) return failure("ambiguous_lookup");
  let realProject: string;
  try {
    realProject = realpathSync(projectRoot);
  } catch (error) {
    return fsFailure(error);
  }
  if (!isBoundedAbsolutePath(realProject)) return failure("ambiguous_lookup");
  const projectStat = statDirectory(realProject);
  if (!projectStat.ok) return projectStat;
  const scan = scanGitMetadata(realProject);
  if (scan.kind === "fail") return scan.resolution;
  if (scan.kind === "none") {
    return {
      ok: true,
      identity: {
        version: CHECKOUT_IDENTITY_VERSION,
        kind: "non-git",
        key: realProject,
        projectId: projectStat.identity,
        rootId: projectStat.identity,
      },
    };
  }
  return resolveGitCheckout(realProject, projectStat.identity, options);
}

export function createCheckoutResolver(options: ResolveCheckoutOptions = {}): CheckoutResolver {
  return (projectRoot: string) => resolveCheckoutIdentity(projectRoot, options);
}

/** Validate and canonicalize a checkout identity value against one authorized project root. */
export function checkoutMatchesProjectRoot(
  identity: CheckoutIdentitySnapshot,
  projectRoot: string,
): boolean {
  if (identity.kind === "non-git") return identity.key === projectRoot;
  if (identity.key === "/") return false;
  return projectRoot === identity.key || projectRoot.startsWith(`${identity.key}/`);
}
