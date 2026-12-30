/**
 * Strict operator policy for Argos v2 (`<v2-home>/policy.json`).
 *
 * The policy is the only authority for allowed project roots, roles/executors/targets, worker
 * trust/write mode, approval mode and finite limits. No project file, workflow source, input or
 * request option can add authority. Every load validates the private home and policy file and
 * re-reads the file; there is no cached policy and an invalid edit fails closed. Current policy
 * always overrides frozen grants: a frozen run can never widen current authority.
 */

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

import { ArgosV2Error } from "./errors.js";
import {
  EXEC_ARGS_LIMIT,
  EXEC_ARG_LENGTH_LIMIT,
  EXEC_ARGS_TOTAL_LIMIT,
  EXEC_COMMAND_NAME_PATTERN,
  EXEC_TIMEOUT_MAX_MS,
  EXEC_TIMEOUT_MIN_MS,
  isAgentWriteMode,
  isBoundedCwdPath,
  type AgentWriteMode,
} from "./contracts.js";
import {
  resolveV2HomePath,
  verifyV2Home,
  type V2HomeIdentity,
} from "./home.js";
import {
  V2_POLICY_LIMIT_KEYS,
  validatePolicyLimits,
  type V2PolicyLimits,
} from "./limits.js";
import { canonicalJsonDigest, encodeUtf8 } from "./json.js";

export const POLICY_VERSION = 1;
export const POLICY_FILE_NAME = "policy.json";
export const POLICY_MAX_BYTES = 64 * 1024;

export type PolicyExecutorId = "hc" | "paseo" | "rex" | "command";

/**
 * Public operator policy (2026-12-24 scope change) permits hc only. Internal deterministic test
 * doubles may pass an explicit wider `allowedExecutors` seam; no operator configuration, CLI or
 * daemon can select another executor.
 */
export const V2_PUBLIC_POLICY_EXECUTORS: readonly PolicyExecutorId[] = Object.freeze(["hc"]);

const POLICY_TARGET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const HC_TEMPLATE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export interface PolicyValidationOptions {
  /** Internal test seam; public operator policy defaults to hc only. */
  readonly allowedExecutors?: readonly PolicyExecutorId[];
}

export type WorkerWriteMode = AgentWriteMode;

export type RoleGrantValue = {
  readonly executor: PolicyExecutorId;
  readonly target: string;
};

/** One operator-approved command definition; argv is spawned directly without a shell. */
export type PolicyCommandValue = {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly write: WorkerWriteMode;
  readonly allowArgs: boolean;
};

export type V2PolicyValue = {
  readonly version: 1;
  readonly allowedProjectRoots: readonly string[];
  readonly roles: Readonly<Record<string, RoleGrantValue>>;
  readonly commands: Readonly<Record<string, PolicyCommandValue>>;
  /** Explicit operator opt-in for templates that implement the session resume protocol. */
  readonly sessionTemplates: readonly string[];
  readonly workers: {
    readonly trust: "trusted";
    readonly write: WorkerWriteMode;
  };
  readonly approvals: { readonly mode: "voluntary" };
  readonly limits: V2PolicyLimits;
};

export type V2PolicyExecutorId = PolicyExecutorId;

/** Normalized, JSON-safe frozen policy provenance stored with every admitted run. */
export type PolicyCommandSnapshotValue = {
  argv: string[];
  timeoutMs: number;
  write: string;
  allowArgs: boolean;
};

export type PolicySnapshotValue = {
  version: number;
  allowedProjectRoots: string[];
  roles: Record<string, { executor: string; target: string }>;
  /** Absent only on legacy pre-command snapshots; new snapshots always carry the map. */
  commands?: Record<string, PolicyCommandSnapshotValue>;
  /** Absent only on legacy pre-session snapshots; new snapshots always carry the list. */
  sessionTemplates?: string[];
  workers: { trust: string; write: string };
  approvals: { mode: string };
  limits: Record<string, number>;
};

export type FrozenGrant = {
  readonly projectRoot: string;
  readonly role: string;
  readonly executor: string;
  readonly target: string;
  /** Frozen worker write mode; omitted defaults to the most restrictive `read-only`. */
  readonly write?: WorkerWriteMode;
};

export interface ProjectAuthorization {
  readonly projectRoot: string;
  readonly matchedRoot: string;
}

function policyError(code: "policy_invalid" | "policy_missing" | "policy_not_owned" | "policy_permissions" | "policy_too_large", message: string): never {
  throw new ArgosV2Error(code, message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function assertPolicyKeysAllowOptionalCommands(record: Record<string, unknown>): void {
  const required = ["version", "allowedProjectRoots", "roles", "workers", "approvals", "limits"];
  const optional = ["commands", "sessionTemplates"];
  const keys = Object.keys(record);
  for (const key of keys) {
    if (!optional.includes(key) && !required.includes(key)) {
      policyError("policy_invalid", "the operator policy contains an unknown key");
    }
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      policyError("policy_invalid", "the operator policy is missing a required key");
    }
  }
}

function assertExactGrantKeys(record: Record<string, unknown>): void {
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== "executor" || keys[1] !== "target") {
    policyError("policy_invalid", "each role grant must contain exactly executor and target");
  }
}

function canonicalizeRoot(entry: unknown): string {
  if (typeof entry !== "string" || entry.length === 0 || entry.length > 1_024 || entry.includes("\0")) {
    policyError("policy_invalid", "allowedProjectRoots entries must be bounded absolute path strings");
  }
  if (!entry.startsWith("/")) {
    policyError("policy_invalid", "allowedProjectRoots entries must be absolute paths");
  }
  let real: string;
  try {
    real = realpathSync.native(entry);
    if (!statSync(real).isDirectory()) {
      policyError("policy_invalid", "allowedProjectRoots entries must be existing directories");
    }
  } catch {
    policyError("policy_invalid", "allowedProjectRoots entries must be existing real directories");
  }
  return real;
}

function allowedExecutorsOf(options: PolicyValidationOptions = {}): readonly PolicyExecutorId[] {
  const allowed = options.allowedExecutors ?? V2_PUBLIC_POLICY_EXECUTORS;
  if (!Array.isArray(allowed) || allowed.length === 0) {
    policyError("policy_invalid", "allowed executor configuration must be non-empty");
  }
  const seen = new Set<string>();
  for (const executor of allowed) {
    if (executor !== "hc" && executor !== "paseo" && executor !== "rex" && executor !== "command") {
      policyError("policy_invalid", "allowed executor configuration is invalid");
    }
    if (seen.has(executor)) {
      policyError("policy_invalid", "allowed executor configuration contains a duplicate");
    }
    seen.add(executor);
  }
  return allowed;
}

function validateRoleTarget(executor: PolicyExecutorId, target: unknown): string {
  if (
    typeof target !== "string" ||
    target.length === 0 ||
    target.length > 200 ||
    !POLICY_TARGET_PATTERN.test(target) ||
    !target.startsWith(`${executor}/`) ||
    target.length <= `${executor}/`.length
  ) {
    policyError("policy_invalid", "role target must be a canonical executor-prefixed target");
  }
  const suffix = target.slice(`${executor}/`.length);
  if (executor === "hc") {
    if (!HC_TEMPLATE_PATTERN.test(suffix)) {
      policyError("policy_invalid", "hc role target must be a canonical hc/<template>");
    }
  } else {
    const segments = suffix.split("/");
    if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
      policyError("policy_invalid", "role target contains an unsafe path segment");
    }
  }
  return target;
}

function validateRoles(
  raw: unknown,
  allowedExecutors: readonly PolicyExecutorId[],
): Readonly<Record<string, RoleGrantValue>> {
  if (!isPlainRecord(raw)) policyError("policy_invalid", "roles must be an object");
  const names = Object.keys(raw);
  if (names.length === 0 || names.length > 64) {
    policyError("policy_invalid", "roles must declare between 1 and 64 grants");
  }
  // Null-prototype map: inherited names are absent unless explicitly declared as own keys.
  const roles: Record<string, RoleGrantValue> = Object.create(null) as Record<string, RoleGrantValue>;
  for (const role of names.sort()) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(role)) {
      policyError("policy_invalid", "role names must match ^[a-z][a-z0-9_-]{0,63}$");
    }
    const rawGrant = raw[role];
    if (!isPlainRecord(rawGrant)) policyError("policy_invalid", "each role grant must be an object");
    assertExactGrantKeys(rawGrant);
    const executor = rawGrant["executor"];
    const target = rawGrant["target"];
    if (
      typeof executor !== "string" ||
      !(allowedExecutors as readonly string[]).includes(executor)
    ) {
      policyError("policy_invalid", "role executor is not permitted by the current operator configuration");
    }
    const canonicalExecutor = executor as PolicyExecutorId;
    const checkedTarget = validateRoleTarget(canonicalExecutor, target);
    Object.defineProperty(roles, role, {
      value: Object.freeze({ executor: canonicalExecutor, target: checkedTarget }),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(roles);
}

function validateSessionTemplates(raw: unknown): readonly string[] {
  if (raw === undefined) return Object.freeze([]);
  if (!Array.isArray(raw) || raw.length > 64) {
    policyError("policy_invalid", "sessionTemplates must be an array of at most 64 canonical hc/<template> targets");
  }
  const targets = new Set<string>();
  for (const entry of raw) {
    if (
      typeof entry !== "string" ||
      entry.length === 0 ||
      entry.length > 200 ||
      !entry.startsWith("hc/") ||
      !HC_TEMPLATE_PATTERN.test(entry.slice("hc/".length))
    ) {
      policyError("policy_invalid", "sessionTemplates entries must be canonical hc/<template> targets");
    }
    if (targets.has(entry)) {
      policyError("policy_invalid", "sessionTemplates must not contain duplicates");
    }
    targets.add(entry);
  }
  return Object.freeze([...targets].sort());
}

function validateCommands(raw: unknown): Readonly<Record<string, PolicyCommandValue>> {
  if (raw === undefined) return Object.freeze(Object.create(null) as Record<string, PolicyCommandValue>);
  if (!isPlainRecord(raw)) policyError("policy_invalid", "commands must be an object");
  const names = Object.keys(raw);
  if (names.length > 64) policyError("policy_invalid", "commands must declare at most 64 entries");
  const commands: Record<string, PolicyCommandValue> = Object.create(null) as Record<string, PolicyCommandValue>;
  for (const name of names.sort()) {
    if (!EXEC_COMMAND_NAME_PATTERN.test(name)) {
      policyError("policy_invalid", "command names must match ^[a-z][a-z0-9_-]{0,63}$");
    }
    const rawCommand = raw[name];
    if (!isPlainRecord(rawCommand)) policyError("policy_invalid", "each command definition must be an object");
    for (const key of Object.keys(rawCommand)) {
      if (key !== "argv" && key !== "timeoutMs" && key !== "write" && key !== "allowArgs") {
        policyError("policy_invalid", "command definitions contain an unknown key");
      }
    }
    const argvRaw = rawCommand["argv"];
    if (!Array.isArray(argvRaw) || argvRaw.length < 1 || argvRaw.length > EXEC_ARGS_LIMIT + 1) {
      policyError("policy_invalid", "command argv must be a bounded non-empty string array");
    }
    const argv: string[] = [];
    let totalBytes = 0;
    for (let index = 0; index < argvRaw.length; index += 1) {
      const entry = argvRaw[index];
      if (
        typeof entry !== "string" ||
        entry.length > EXEC_ARG_LENGTH_LIMIT ||
        entry.includes("\0") ||
        (index === 0 && entry.length === 0)
      ) {
        policyError("policy_invalid", "command argv entries must be bounded NUL-free strings");
      }
      totalBytes += encodeUtf8(entry).byteLength;
      if (totalBytes > EXEC_ARGS_TOTAL_LIMIT) {
        policyError("policy_invalid", "command argv exceeds its byte cap");
      }
      argv.push(entry);
    }
    const timeoutRaw = rawCommand["timeoutMs"];
    if (
      typeof timeoutRaw !== "number" ||
      !Number.isFinite(timeoutRaw) ||
      !Number.isInteger(timeoutRaw) ||
      timeoutRaw < EXEC_TIMEOUT_MIN_MS ||
      timeoutRaw > EXEC_TIMEOUT_MAX_MS
    ) {
      policyError("policy_invalid", "command timeoutMs must be a bounded positive integer");
    }
    let write: WorkerWriteMode = "read-only";
    if (Object.prototype.hasOwnProperty.call(rawCommand, "write")) {
      const rawWrite = rawCommand["write"];
      if (!isAgentWriteMode(rawWrite)) {
        if (typeof rawWrite === "string") {
          throw new ArgosV2Error(
            "write_mode_unsupported",
            "the command write mode must be read-only, shared-checkout or isolated-worktree",
          );
        }
        policyError("policy_invalid", "command write must be a normalized write mode");
      }
      write = rawWrite;
    }
    const allowArgsRaw = rawCommand["allowArgs"];
    if (allowArgsRaw !== undefined && typeof allowArgsRaw !== "boolean") {
      policyError("policy_invalid", "command allowArgs must be a boolean");
    }
    Object.defineProperty(commands, name, {
      value: Object.freeze({ argv: Object.freeze(argv) as readonly string[], timeoutMs: timeoutRaw, write, allowArgs: allowArgsRaw === true }),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(commands);
}

/** Parse and validate an operator policy value; roots are canonicalized with realpath. */
export function validateV2Policy(raw: unknown, options: PolicyValidationOptions = {}): V2PolicyValue {
  if (!isPlainRecord(raw)) policyError("policy_invalid", "policy must be a JSON object");
  assertPolicyKeysAllowOptionalCommands(raw);
  if (raw["version"] !== POLICY_VERSION) {
    policyError("policy_invalid", `policy version must be ${String(POLICY_VERSION)}`);
  }

  const rawRoots = raw["allowedProjectRoots"];
  if (!Array.isArray(rawRoots) || rawRoots.length === 0 || rawRoots.length > 64) {
    policyError("policy_invalid", "allowedProjectRoots must be a bounded non-empty array");
  }
  const roots: string[] = [];
  for (const entry of rawRoots) {
    const real = canonicalizeRoot(entry);
    if (roots.includes(real)) {
      policyError("policy_invalid", "allowedProjectRoots must not contain duplicate canonical roots");
    }
    roots.push(real);
  }

  const roles = validateRoles(raw["roles"], allowedExecutorsOf(options));

  const rawWorkers = raw["workers"];
  if (!isPlainRecord(rawWorkers)) policyError("policy_invalid", "workers must be an object");
  {
    const keys = Object.keys(rawWorkers).sort();
    if (keys.length !== 2 || keys[0] !== "trust" || keys[1] !== "write") {
      policyError("policy_invalid", "workers must contain exactly trust and write");
    }
  }
  if (rawWorkers["trust"] !== "trusted") {
    if (rawWorkers["trust"] === "untrusted" || rawWorkers["trust"] === "isolated") {
      throw new ArgosV2Error(
        "worker_isolation_unsupported",
        "this release has no enforced worker isolation; only trusted workers may run",
      );
    }
    policyError("policy_invalid", "workers.trust must be trusted");
  }
  const write = rawWorkers["write"];
  if (!isAgentWriteMode(write)) {
    if (typeof write === "string") {
      throw new ArgosV2Error(
        "write_mode_unsupported",
        "the worker write mode must be read-only, shared-checkout or isolated-worktree",
      );
    }
    policyError("policy_invalid", "workers.write must be read-only, shared-checkout or isolated-worktree");
  }

  const rawApprovals = raw["approvals"];
  if (!isPlainRecord(rawApprovals)) policyError("policy_invalid", "approvals must be an object");
  {
    const keys = Object.keys(rawApprovals);
    if (keys.length !== 1 || keys[0] !== "mode") {
      policyError("policy_invalid", "approvals must contain exactly mode");
    }
  }
  if (rawApprovals["mode"] !== "voluntary") {
    if (rawApprovals["mode"] === "mandatory" || rawApprovals["mode"] === "required") {
      throw new ArgosV2Error(
        "mandatory_approval_unsupported",
        "mandatory human approval cannot be proven with the shared local token; only voluntary gates are allowed",
      );
    }
    policyError("policy_invalid", "approvals.mode must be voluntary");
  }

  const limits = validatePolicyLimits(raw["limits"]);
  const commands = validateCommands(raw["commands"]);
  const sessionTemplates = validateSessionTemplates(raw["sessionTemplates"]);
  const policy: V2PolicyValue = {
    version: POLICY_VERSION,
    allowedProjectRoots: Object.freeze(roots),
    roles,
    commands,
    sessionTemplates,
    workers: Object.freeze({ trust: "trusted", write }),
    approvals: Object.freeze({ mode: "voluntary" }),
    limits,
  };
  return Object.freeze(policy);
}

/**
 * Load and validate the current operator policy. The home and policy file are checked on every
 * call (no cache); a missing policy never falls back to a project-local file or an old snapshot.
 */
export interface LoadPolicyOptions extends PolicyValidationOptions {
  readonly expectedUid?: number;
}

export function loadV2Policy(
  home: V2HomeIdentity | string,
  options: LoadPolicyOptions = {},
): V2PolicyValue {
  let homeIdentity: V2HomeIdentity;
  if (typeof home === "string") {
    const resolved = resolveV2HomePath({ home });
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        policyError("policy_missing", "no v2 home policy exists");
      }
      policyError("policy_invalid", "the v2 home is not accessible");
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      policyError("policy_invalid", "the v2 home must be a real directory, never a symlink");
    }
    homeIdentity = verifyV2Home({
      home: resolved,
      ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }),
    });
  } else {
    const fresh = verifyV2Home({ home: home.path, expectedUid: home.uid });
    if (
      fresh.identity !== home.identity ||
      fresh.path !== home.path ||
      fresh.realPath !== home.realPath ||
      fresh.uid !== home.uid ||
      fresh.dev !== home.dev ||
      fresh.ino !== home.ino
    ) {
      throw new ArgosV2Error(
        "home_invalid",
        "the cached v2 home identity no longer matches the verified home",
      );
    }
    homeIdentity = fresh;
  }

  const path = join(homeIdentity.path, POLICY_FILE_NAME);
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    policyError("policy_missing", "the operator policy file is missing");
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    policyError("policy_invalid", "the operator policy must be a regular file, never a symlink");
  }
  const expectedUid =
    options.expectedUid ??
    (typeof process.geteuid === "function"
      ? process.geteuid()
      : typeof process.getuid === "function"
        ? process.getuid()
        : undefined);
  if (expectedUid !== undefined && info.uid !== expectedUid) {
    policyError("policy_not_owned", "the operator policy file is not owned by the current operator");
  }
  if ((info.mode & 0o077) !== 0) {
    policyError("policy_permissions", "the operator policy file must not be accessible to group or others");
  }
  if (info.size > POLICY_MAX_BYTES) {
    policyError("policy_too_large", `the operator policy exceeds ${String(POLICY_MAX_BYTES)} bytes`);
  }
  let text: string;
  try {
    const bytes = readFileSync(path);
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    policyError("policy_invalid", "the operator policy is not valid UTF-8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    policyError("policy_invalid", "the operator policy is not valid JSON");
  }
  return validateV2Policy(
    parsed,
    options.allowedExecutors === undefined ? {} : { allowedExecutors: options.allowedExecutors },
  );
}

/** Resolve and authorize a caller cwd against the policy's canonical real project roots. */
export function authorizeProject(policy: V2PolicyValue, cwd: string): ProjectAuthorization {
  if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0")) {
    throw new ArgosV2Error("invalid_request", "cwd must be an absolute NUL-free path");
  }
  let real: string;
  try {
    real = realpathSync.native(cwd);
    if (!statSync(real).isDirectory()) {
      throw new ArgosV2Error("invalid_request", "cwd must be an existing directory");
    }
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("invalid_request", "cwd must be an existing directory");
  }
  for (const root of policy.allowedProjectRoots) {
    const prefix = root === "/" ? "/" : `${root}/`;
    if (real === root || real.startsWith(prefix)) {
      return Object.freeze({ projectRoot: real, matchedRoot: root });
    }
  }
  throw new ArgosV2Error("project_not_allowed", "the project root is not allowed by the operator policy");
}

export type CallProjectResolution =
  | { readonly ok: true; readonly projectRoot: string; readonly matchedRoot: string }
  | {
      readonly ok: false;
      readonly code: "policy_denied" | "invalid_command";
      readonly deniedBy: "call" | "frozen" | "current";
      readonly message: string;
    };

function matchAllowedRoot(real: string, roots: readonly unknown[]): string | null {
  for (const root of roots) {
    if (!isBoundedCwdPath(root)) continue;
    const prefix = root === "/" ? "/" : `${root}/`;
    if (real === root || real.startsWith(prefix)) return root;
  }
  return null;
}

/**
 * Resolve one explicit per-call `cwd` to its real directory and authorize it against both the
 * frozen run's allowed roots and the current operator policy. A symlink that resolves outside
 * either root set is refused with `policy_denied` without echoing the path.
 */
export function resolveCallProject(
  cwd: unknown,
  frozenAllowedRoots: unknown,
  currentPolicy: V2PolicyValue,
): CallProjectResolution {
  if (!isBoundedCwdPath(cwd)) {
    return {
      ok: false,
      code: "invalid_command",
      deniedBy: "call",
      message: "cwd must be a bounded absolute NUL-free path",
    };
  }
  let real: string;
  try {
    real = realpathSync.native(cwd);
    if (!statSync(real).isDirectory()) {
      return {
        ok: false,
        code: "policy_denied",
        deniedBy: "call",
        message: "the requested cwd is not an allowed directory",
      };
    }
  } catch {
    return {
      ok: false,
      code: "policy_denied",
      deniedBy: "call",
      message: "the requested cwd is not an allowed directory",
    };
  }
  const frozenRoots = Array.isArray(frozenAllowedRoots) ? frozenAllowedRoots : [];
  const frozenMatch = matchAllowedRoot(real, frozenRoots);
  if (frozenMatch === null) {
    return {
      ok: false,
      code: "policy_denied",
      deniedBy: "frozen",
      message: "the requested cwd is outside the frozen allowed project roots",
    };
  }
  if (matchAllowedRoot(real, currentPolicy.allowedProjectRoots) === null) {
    return {
      ok: false,
      code: "policy_denied",
      deniedBy: "current",
      message: "the requested cwd is outside the current allowed project roots",
    };
  }
  return { ok: true, projectRoot: real, matchedRoot: frozenMatch };
}

/**
 * Authorize a frozen project path without following a redirect: the path's current canonical
 * real path must equal the frozen canonical path exactly, and it must still be allowed now.
 */
export function authorizeFrozenProject(
  policy: V2PolicyValue,
  projectRoot: string,
): ProjectAuthorization {
  if (
    typeof projectRoot !== "string" ||
    projectRoot.length === 0 ||
    !projectRoot.startsWith("/") ||
    projectRoot.includes("\0")
  ) {
    throw new ArgosV2Error("project_not_allowed", "the frozen project path is not canonical");
  }
  let real: string;
  try {
    real = realpathSync.native(projectRoot);
    if (!statSync(real).isDirectory()) {
      throw new ArgosV2Error("project_not_allowed", "the frozen project path is not a directory");
    }
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("project_not_allowed", "the frozen project path is no longer available");
  }
  if (real !== projectRoot) {
    throw new ArgosV2Error(
      "project_not_allowed",
      "the frozen project path was redirected and is refused",
    );
  }
  for (const root of policy.allowedProjectRoots) {
    const prefix = root === "/" ? "/" : `${root}/`;
    if (real === root || real.startsWith(prefix)) {
      return Object.freeze({ projectRoot: real, matchedRoot: root });
    }
  }
  throw new ArgosV2Error("project_not_allowed", "the frozen project root is not allowed by the current policy");
}

export type CallWorkerWriteModeResolution =
  | { readonly ok: true; readonly workerWriteMode: WorkerWriteMode }
  | {
      readonly ok: false;
      readonly code: "policy_denied" | "policy_invalid" | "invalid_command";
      readonly message: string;
      readonly deniedBy: "call" | "frozen" | "current";
    };

function denyCallWriteMode(
  code: "policy_denied" | "policy_invalid" | "invalid_command",
  deniedBy: "call" | "frozen" | "current",
  message: string,
): CallWorkerWriteModeResolution {
  return { ok: false, code, deniedBy, message };
}

/**
 * Resolve one normalized per-call write intent against the frozen and current operator grants.
 * A call can only use authority granted by both the frozen run and the current policy. Readers
 * never upgrade, shared writers require both grants shared, and an isolation requirement is never
 * converted to ordinary access. Adapter capabilities are checked by the shared access resolver.
 */
export function resolveCallWorkerWriteMode(
  call: unknown,
  frozenGrant: unknown,
  currentGrant: unknown,
): CallWorkerWriteModeResolution {
  if (!isAgentWriteMode(call)) {
    return denyCallWriteMode(
      "invalid_command",
      "call",
      "the normalized worker call write intent is invalid",
    );
  }
  if (!isAgentWriteMode(frozenGrant)) {
    return denyCallWriteMode(
      "policy_denied",
      "frozen",
      "the frozen worker write grant is missing or invalid",
    );
  }
  if (!isAgentWriteMode(currentGrant)) {
    return denyCallWriteMode(
      "policy_invalid",
      "current",
      "the current worker write grant is invalid",
    );
  }
  if (call === "read-only") {
    if (frozenGrant === "read-only" || currentGrant === "read-only") {
      return { ok: true, workerWriteMode: "read-only" };
    }
    if (frozenGrant === "isolated-worktree" || currentGrant === "isolated-worktree") {
      return { ok: true, workerWriteMode: "isolated-worktree" };
    }
    return { ok: true, workerWriteMode: "read-only" };
  }
  if (call === "shared-checkout") {
    if (frozenGrant === "shared-checkout" && currentGrant === "shared-checkout") {
      return { ok: true, workerWriteMode: "shared-checkout" };
    }
    if (frozenGrant !== "shared-checkout") {
      return denyCallWriteMode(
        "policy_denied",
        "frozen",
        "the frozen worker write grant does not permit shared-checkout",
      );
    }
    return denyCallWriteMode(
      "policy_denied",
      "current",
      "the current worker write grant does not permit shared-checkout",
    );
  }
  if (frozenGrant === "isolated-worktree" && currentGrant === "isolated-worktree") {
    return { ok: true, workerWriteMode: "isolated-worktree" };
  }
  if (frozenGrant !== "isolated-worktree") {
    return denyCallWriteMode(
      "policy_denied",
      "frozen",
      "the frozen worker write grant does not permit isolated-worktree",
    );
  }
  return denyCallWriteMode(
    "policy_denied",
    "current",
    "the current worker write grant does not permit isolated-worktree",
  );
}

/** Legacy helper: resolve the default omitted/read-only call against two grants. */
export function intersectWorkerWriteMode(frozen: unknown, current: unknown): WorkerWriteMode {
  const resolved = resolveCallWorkerWriteMode("read-only", frozen, current);
  if (!resolved.ok) {
    throw new ArgosV2Error(resolved.code, resolved.message);
  }
  return resolved.workerWriteMode;
}

function ownRole(policy: V2PolicyValue, role: unknown): RoleGrantValue {
  if (typeof role !== "string" || role.length === 0 || !Object.prototype.hasOwnProperty.call(policy.roles, role)) {
    throw new ArgosV2Error("policy_denied", "no operator grant exists for the requested role");
  }
  const grant = policy.roles[role];
  if (grant === undefined) {
    throw new ArgosV2Error("policy_denied", "no operator grant exists for the requested role");
  }
  return grant;
}

/** Own-key role resolution; inherited Object.prototype names are never grants unless declared. */
export function requireRoleGrant(
  policy: V2PolicyValue,
  role: unknown,
  options: PolicyValidationOptions = {},
): RoleGrantValue {
  const grant = ownRole(policy, role);
  const allowed = allowedExecutorsOf(options);
  if (!(allowed as readonly string[]).includes(grant.executor)) {
    throw new ArgosV2Error("policy_denied", "the role grant uses an executor not permitted by policy");
  }
  return grant;
}

/** Frozen equivalent of own-key role resolution against the stored policy snapshot. */
export function requireFrozenRoleGrant(
  snapshot: PolicySnapshotValue,
  role: unknown,
  options: PolicyValidationOptions = {},
): RoleGrantValue {
  if (typeof role !== "string" || role.length === 0 || !Object.prototype.hasOwnProperty.call(snapshot.roles, role)) {
    throw new ArgosV2Error("policy_denied", "the frozen run has no operator grant for the requested role");
  }
  const grant = snapshot.roles[role];
  if (grant === undefined || typeof grant.executor !== "string" || typeof grant.target !== "string") {
    throw new ArgosV2Error("policy_denied", "the frozen run has no operator grant for the requested role");
  }
  if (grant.executor !== "hc" && grant.executor !== "paseo" && grant.executor !== "rex") {
    throw new ArgosV2Error("policy_denied", "the frozen role grant has an unsupported executor");
  }
  const allowed = allowedExecutorsOf(options);
  if (!(allowed as readonly string[]).includes(grant.executor)) {
    throw new ArgosV2Error("policy_denied", "the frozen role grant uses an executor not permitted by policy");
  }
  validateRoleTarget(grant.executor, grant.target);
  return Object.freeze({ executor: grant.executor, target: grant.target }) as RoleGrantValue;
}

function ownCommand(policy: V2PolicyValue, command: unknown): PolicyCommandValue {
  if (
    typeof command !== "string" ||
    command.length === 0 ||
    !Object.prototype.hasOwnProperty.call(policy.commands, command)
  ) {
    throw new ArgosV2Error("policy_denied", "no operator command grant exists for the requested command");
  }
  const value = policy.commands[command];
  if (value === undefined) {
    throw new ArgosV2Error("policy_denied", "no operator command grant exists for the requested command");
  }
  return value;
}

/** Own-key current-policy command resolution; no project or workflow default can fill it in. */
export function requireCurrentCommandGrant(
  policy: V2PolicyValue,
  command: unknown,
): PolicyCommandValue {
  return ownCommand(policy, command);
}

/** Frozen command resolution against the admitted policy snapshot (own-key, validated). */
export function requireFrozenCommandGrant(
  snapshot: PolicySnapshotValue,
  command: unknown,
): PolicyCommandValue {
  if (
    typeof command !== "string" ||
    command.length === 0 ||
    !isPlainRecord(snapshot.commands) ||
    !Object.prototype.hasOwnProperty.call(snapshot.commands, command)
  ) {
    throw new ArgosV2Error("policy_denied", "the frozen run has no operator grant for the requested command");
  }
  const raw = (snapshot.commands as Record<string, unknown>)[command];
  try {
    const validated = validateCommands({ [command]: raw })[command];
    if (validated === undefined) throw new Error("missing");
    return validated;
  } catch {
    throw new ArgosV2Error("invalid_run_state", "the frozen command definition is invalid");
  }
}

/** Whether the frozen snapshot opted this exact target into session-capable templates. */
export function hasFrozenSessionTemplate(snapshot: PolicySnapshotValue, target: unknown): boolean {
  return (
    typeof target === "string" &&
    Array.isArray(snapshot.sessionTemplates) &&
    snapshot.sessionTemplates.includes(target)
  );
}

/** Refuse a session send unless the frozen snapshot opted this target into sessions. */
export function requireFrozenSessionTemplate(snapshot: PolicySnapshotValue, target: unknown): void {
  if (!hasFrozenSessionTemplate(snapshot, target)) {
    throw new ArgosV2Error(
      "session_unsupported",
      "the role target is not a session-capable template frozen at admission",
    );
  }
}

/** Refuse a session send unless the current operator policy still opts this target into sessions. */
export function requireCurrentSessionTemplate(policy: V2PolicyValue, target: unknown): void {
  if (typeof target !== "string" || !policy.sessionTemplates.includes(target)) {
    throw new ArgosV2Error(
      "session_unsupported",
      "the role target is not a session-capable template in the current operator policy",
    );
  }
}

/** Whether two command definitions are identical frozen/current grants. */
export function samePolicyCommand(left: PolicyCommandValue, right: PolicyCommandValue): boolean {
  return (
    left.timeoutMs === right.timeoutMs &&
    left.write === right.write &&
    left.allowArgs === right.allowArgs &&
    left.argv.length === right.argv.length &&
    left.argv.every((entry, index) => entry === right.argv[index])
  );
}

/**
 * Recheck current restrictions against one frozen grant. The policy is reloaded every time; the
 * frozen project root must still be allowed, the role must still exist with the same executor
 * and target, and a later grant cannot replace or widen the frozen mapping.
 */
export function recheckCurrentGrant(
  home: V2HomeIdentity | string,
  frozen: FrozenGrant,
  options: LoadPolicyOptions = {},
): {
  readonly policy: V2PolicyValue;
  readonly projectRoot: string;
  readonly grant: RoleGrantValue;
  readonly workerWriteMode: WorkerWriteMode;
} {
  const allowed = allowedExecutorsOf(options);
  if (!(allowed as readonly string[]).includes(frozen.executor)) {
    throw new ArgosV2Error("policy_denied", "the frozen role grant uses an executor not permitted by policy");
  }
  const policy = loadV2Policy(home, options);
  const project = authorizeFrozenProject(policy, frozen.projectRoot);
  const grant = ownRole(policy, frozen.role);
  if (grant.executor !== frozen.executor || grant.target !== frozen.target) {
    throw new ArgosV2Error("policy_denied", "the frozen role grant no longer matches the current operator policy");
  }
  validateRoleTarget(frozen.executor as PolicyExecutorId, frozen.target);
  const resolved = resolveCallWorkerWriteMode(
    "read-only",
    frozen.write ?? "read-only",
    policy.workers.write,
  );
  if (!resolved.ok) {
    throw new ArgosV2Error(resolved.code, resolved.message);
  }
  return {
    policy,
    projectRoot: project.projectRoot,
    grant,
    workerWriteMode: resolved.workerWriteMode,
  };
}

/** Build the detached normalized policy snapshot frozen into an admitted run. */
export function createPolicySnapshot(
  policy: V2PolicyValue,
  project: ProjectAuthorization,
  effectiveLimits: V2PolicyLimits,
): PolicySnapshotValue {
  const roles: Record<string, { executor: string; target: string }> = {};
  for (const role of Object.keys(policy.roles).sort()) {
    const grant = policy.roles[role];
    if (grant === undefined) continue;
    Object.defineProperty(roles, role, {
      value: { executor: grant.executor, target: grant.target },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const commands: Record<string, PolicyCommandSnapshotValue> = {};
  for (const name of Object.keys(policy.commands).sort()) {
    const command = policy.commands[name];
    if (command === undefined) continue;
    Object.defineProperty(commands, name, {
      value: {
        argv: [...command.argv],
        timeoutMs: command.timeoutMs,
        write: command.write,
        allowArgs: command.allowArgs,
      },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const limits: Record<string, number> = {};
  for (const key of V2_POLICY_LIMIT_KEYS) limits[key] = effectiveLimits[key];
  return {
    version: policy.version,
    allowedProjectRoots: [...policy.allowedProjectRoots].sort(),
    roles,
    commands,
    sessionTemplates: [...policy.sessionTemplates].sort(),
    workers: { trust: policy.workers.trust, write: policy.workers.write },
    approvals: { mode: policy.approvals.mode },
    limits,
  };
}

/** Digest of a frozen policy snapshot, for diagnostics/tests (never stored as request identity). */
export function policySnapshotDigest(snapshot: PolicySnapshotValue): string {
  return canonicalJsonDigest(snapshot);
}
