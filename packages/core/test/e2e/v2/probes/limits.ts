/**
 * Argos v2 Phase 4 E2E-only policy, budget and resource-limit probe.
 *
 * Imports only Node built-ins, the Phase 1 isolation probe and the production hc client source
 * (for a read-only identity/status/bounded-line check; never a fake or worker launch). Every limit
 * is a test/probe input. Under operator decision B, approved execution uses the sampled 256 MiB
 * total-RSS workload-tree monitor (not a hard cap: transient overshoot is possible and polling
 * latency is not guaranteed), killing the whole tree on observed excess and refusing before launch
 * when accounting is unavailable; incomplete/missing accounting while active aborts the tree. An
 * explicit hard-only requirement (`requireHardTreeRssCap`) still refuses before launch.
 */

import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

import { createHcClient, DEFAULT_MAX_LINE_BYTES, resolveHcSocketPath } from "../../../../src/hc/client.js";
import { REVIEW_WORKFLOW_SOURCE, TEST_SDK_TYPES } from "./fixtures.js";
import {
  COMPILE_TIMEOUT_MS,
  EVAL_PARENT_WATCHDOG_MS,
  HARD_TREE_RSS_CAP_REFUSAL_CODE,
  MAX_FRAME_BYTES,
  MAX_SOURCE_BYTES,
  RESOURCE_SAMPLE_INTERVAL_MS,
  preflightWorkloadRssMonitor,
  probeHardTreeRssCapability,
  runIsolatedProbe,
  type CompileValue,
  type EvalValue,
  type IsolatedProbeOptions,
  type ProbeResult,
} from "./isolation.js";

export { HARD_TREE_RSS_CAP_REFUSAL_CODE };

// ------------------------------------------------------------------ policy and proposed limits

export const POLICY_VERSION = 1;
export const POLICY_FILE_NAME = "policy.json";
export const POLICY_MAX_BYTES = 64 * 1024;

export const LIMIT_CEILINGS = {
  maxOperations: 100,
  maxFanout: 12,
  maxConcurrentWorkersPerRun: 3,
  maxAttemptsPerCall: 2,
  runDeadlineMs: 24 * 60 * 60 * 1000,
  maxWorkersPerHome: 6,
  maxSourceBytes: MAX_SOURCE_BYTES,
  maxJsonValueBytes: 64 * 1024,
  maxFrameBytes: MAX_FRAME_BYTES,
  maxResultBytes: 64 * 1024,
  maxReplayBytesPerRun: 16 * 1024 * 1024,
  schemaDepth: 16,
  schemaNodes: 256,
  schemaBytes: 16 * 1024,
  eventBytes: 8 * 1024,
  queuedEvents: 500,
  pendingGates: 16,
  helperMemoryBytes: 256 * 1024 * 1024,
  evalCpuMs: 2_000,
  evalWallMs: 5_000,
  compileMs: COMPILE_TIMEOUT_MS,
  attemptMs: 30 * 60 * 1000,
} as const;

export type LimitKey = keyof typeof LIMIT_CEILINGS;
export type V2PolicyLimits = { readonly [K in LimitKey]: number };

export const PROPOSED_LIMITS: V2PolicyLimits = LIMIT_CEILINGS;

export const APPROVED_DEFAULTS = {
  maxOperations: 100,
  maxFanout: 12,
  maxConcurrentWorkersPerRun: 3,
  maxAttemptsPerCall: 2,
  runDeadlineMs: 24 * 60 * 60 * 1000,
} as const;

export const TERMINAL_FAILURE_RESERVE_BYTES = 4_096;
export const TERMINAL_FAILURE_RESERVE_EVENTS = 1;

const LIMIT_KEYS = Object.keys(LIMIT_CEILINGS).sort() as LimitKey[];

export interface PolicyError {
  readonly code: string;
  readonly message: string;
}

export interface RoleGrant {
  readonly executor: "hc" | "paseo" | "rex";
  readonly target: string;
}

export interface V2Policy {
  readonly version: 1;
  readonly allowedProjectRoots: readonly string[];
  readonly roles: Readonly<Record<string, RoleGrant>>;
  readonly workers: { readonly trust: "trusted"; readonly write: "read-only" | "isolated-worktree" };
  readonly approvals: { readonly mode: "voluntary" };
  readonly limits: V2PolicyLimits;
}

export type PolicyResult =
  | { readonly ok: true; readonly policy: V2Policy; readonly path?: string }
  | { readonly ok: false; readonly error: PolicyError };

function policyFailure(code: string, message: string): { readonly ok: false; readonly error: PolicyError } {
  return { ok: false, error: { code, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strictKeys(record: Record<string, unknown>, expected: readonly string[]): string | null {
  const keys = Object.keys(record).sort();
  const wanted = [...expected].sort();
  if (keys.length !== wanted.length) {
    const extra = keys.filter((key) => !wanted.includes(key));
    const missing = wanted.filter((key) => !keys.includes(key));
    return `keys differ (missing: ${missing.join(",") || "none"}; unknown: ${extra.join(",") || "none"})`;
  }
  for (let index = 0; index < keys.length; index += 1) {
    if (keys[index] !== wanted[index]) return `unexpected key ${String(keys[index])}`;
  }
  return null;
}

export interface PolicyOverrides {
  readonly version?: unknown;
  readonly allowedProjectRoots?: readonly string[];
  readonly roles?: Readonly<Record<string, { readonly executor: unknown; readonly target: unknown }>>;
  readonly workers?: { readonly trust?: unknown; readonly write?: unknown };
  readonly approvals?: { readonly mode?: unknown };
  readonly limits?: Partial<Record<LimitKey, unknown>>;
}

export function defaultPolicy(overrides: PolicyOverrides = {}): Record<string, unknown> {
  const roles: Record<string, unknown> = {};
  if (overrides.roles === undefined) {
    roles["planner"] = { executor: "hc", target: "hc/claude-opus-high" };
  } else {
    for (const key of Object.keys(overrides.roles)) {
      const grant = overrides.roles[key];
      if (grant !== undefined) roles[key] = { executor: grant.executor, target: grant.target };
    }
  }
  const workers = {
    trust: overrides.workers?.trust ?? "trusted",
    write: overrides.workers?.write ?? "read-only",
  };
  const approvals = { mode: overrides.approvals?.mode ?? "voluntary" };
  const limits: Record<string, unknown> = { ...LIMIT_CEILINGS };
  if (overrides.limits !== undefined) {
    for (const key of Object.keys(overrides.limits)) {
      const value = overrides.limits[key as LimitKey];
      if (value !== undefined) limits[key] = value;
    }
  }
  return {
    version: overrides.version ?? POLICY_VERSION,
    allowedProjectRoots: overrides.allowedProjectRoots ?? [],
    roles,
    workers,
    approvals,
    limits,
  };
}

export function validatePolicy(raw: unknown): PolicyResult {
  if (!isRecord(raw)) return policyFailure("policy_invalid", "policy must be a JSON object");
  const keyError = strictKeys(raw, ["version", "allowedProjectRoots", "roles", "workers", "approvals", "limits"]);
  if (keyError !== null) return policyFailure("policy_invalid", `policy ${keyError}`);
  if (raw["version"] !== POLICY_VERSION) {
    return policyFailure("policy_invalid", `policy version must be ${String(POLICY_VERSION)}`);
  }
  const rawRoots = raw["allowedProjectRoots"];
  if (!Array.isArray(rawRoots) || rawRoots.length === 0 || rawRoots.length > 64) {
    return policyFailure("policy_invalid", "allowedProjectRoots must be a bounded non-empty array");
  }
  const roots: string[] = [];
  for (const entry of rawRoots) {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > 1_024 || entry.includes("\0")) {
      return policyFailure("policy_invalid", "allowedProjectRoots entries must be bounded absolute path strings");
    }
    if (!entry.startsWith("/")) {
      return policyFailure("policy_invalid", "allowedProjectRoots entries must be absolute real paths");
    }
    let real: string;
    try {
      real = realpathSync(entry);
      if (!statSync(real).isDirectory()) {
        return policyFailure("policy_invalid", "allowedProjectRoots entries must be existing directories");
      }
    } catch {
      return policyFailure("policy_invalid", "allowedProjectRoots entries must be existing real directories");
    }
    if (roots.includes(real)) return policyFailure("policy_invalid", "allowedProjectRoots must not contain duplicates");
    roots.push(real);
  }

  const rawRoles = raw["roles"];
  if (!isRecord(rawRoles)) return policyFailure("policy_invalid", "roles must be an object");
  const roleNames = Object.keys(rawRoles);
  if (roleNames.length === 0 || roleNames.length > 64) {
    return policyFailure("policy_invalid", "roles must declare between 1 and 64 grants");
  }
  // Null-prototype map: an undeclared role such as "constructor" must never resolve to an
  // inherited Object.prototype property.
  const roles: Record<string, RoleGrant> = Object.create(null) as Record<string, RoleGrant>;
  for (const role of roleNames.sort()) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(role)) {
      return policyFailure("policy_invalid", "role names must match ^[a-z][a-z0-9_-]{0,63}$");
    }
    const rawGrant = rawRoles[role];
    if (!isRecord(rawGrant)) return policyFailure("policy_invalid", "each role grant must be an object");
    const roleKeyError = strictKeys(rawGrant, ["executor", "target"]);
    if (roleKeyError !== null) return policyFailure("policy_invalid", `role grant ${roleKeyError}`);
    const executor = rawGrant["executor"];
    const target = rawGrant["target"];
    if (executor !== "hc" && executor !== "paseo" && executor !== "rex") {
      return policyFailure("policy_invalid", "role executor must be hc, paseo or rex");
    }
    if (
      typeof target !== "string" ||
      target.length === 0 ||
      target.length > 200 ||
      !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(target) ||
      !target.startsWith(`${executor}/`)
    ) {
      return policyFailure("policy_invalid", "role target must be a canonical executor-prefixed target");
    }
    roles[role] = { executor, target };
  }

  const rawWorkers = raw["workers"];
  if (!isRecord(rawWorkers)) return policyFailure("policy_invalid", "workers must be an object");
  const workerKeyError = strictKeys(rawWorkers, ["trust", "write"]);
  if (workerKeyError !== null) return policyFailure("policy_invalid", `workers ${workerKeyError}`);
  if (rawWorkers["trust"] !== "trusted") {
    if (rawWorkers["trust"] === "untrusted" || rawWorkers["trust"] === "isolated") {
      return policyFailure(
        "worker_isolation_unsupported",
        "this release has no enforced worker isolation; only trusted workers may run",
      );
    }
    return policyFailure("policy_invalid", "workers.trust must be trusted");
  }
  const write = rawWorkers["write"];
  if (write !== "read-only" && write !== "isolated-worktree") {
    if (write === "shared" || typeof write === "string") {
      return policyFailure("write_mode_unsupported", "the worker write mode must be read-only or isolated-worktree");
    }
    return policyFailure("policy_invalid", "workers.write must be read-only or isolated-worktree");
  }

  const rawApprovals = raw["approvals"];
  if (!isRecord(rawApprovals)) return policyFailure("policy_invalid", "approvals must be an object");
  const approvalKeyError = strictKeys(rawApprovals, ["mode"]);
  if (approvalKeyError !== null) return policyFailure("policy_invalid", `approvals ${approvalKeyError}`);
  if (rawApprovals["mode"] !== "voluntary") {
    if (rawApprovals["mode"] === "mandatory" || rawApprovals["mode"] === "required") {
      return policyFailure(
        "mandatory_approval_unsupported",
        "mandatory human approval cannot be proven with the shared local token; only voluntary gates are allowed",
      );
    }
    return policyFailure("policy_invalid", "approvals.mode must be voluntary");
  }

  const rawLimits = raw["limits"];
  if (!isRecord(rawLimits)) return policyFailure("policy_invalid", "limits must be an object");
  const limitKeyError = strictKeys(rawLimits, LIMIT_KEYS);
  if (limitKeyError !== null) return policyFailure("policy_invalid", `limits ${limitKeyError}`);
  const limits: Record<string, number> = {};
  for (const key of LIMIT_KEYS) {
    const value = rawLimits[key];
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
      return policyFailure("policy_invalid", `limits.${key} must be a finite positive integer`);
    }
    if (value > LIMIT_CEILINGS[key]) {
      return policyFailure(
        "limit_exceeds_ceiling",
        `limits.${key} is ${String(value)}; the approved ceiling is ${String(LIMIT_CEILINGS[key])}`,
      );
    }
    limits[key] = value;
  }

  const policy: V2Policy = {
    version: 1,
    allowedProjectRoots: roots,
    roles,
    workers: { trust: "trusted", write },
    approvals: { mode: "voluntary" },
    limits: limits as unknown as V2PolicyLimits,
  };
  return { ok: true, policy };
}

function expectedUidOf(options: { readonly expectedUid?: number }): number | undefined {
  if (options.expectedUid !== undefined) return options.expectedUid;
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

export function loadPolicyFromFile(path: string, options: { readonly expectedUid?: number } = {}): PolicyResult {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return policyFailure("policy_missing", "the operator policy file is missing");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return policyFailure("policy_invalid", "the operator policy must be a regular file, never a symlink");
  }
  const expectedUid = expectedUidOf(options);
  if (expectedUid !== undefined && stat.uid !== expectedUid) {
    return policyFailure("policy_not_owned", "the operator policy file is not owned by the current operator");
  }
  if ((stat.mode & 0o077) !== 0) {
    return policyFailure("policy_permissions", "the operator policy file must not be accessible to group or others");
  }
  if (stat.size > POLICY_MAX_BYTES) {
    return policyFailure("policy_too_large", `the operator policy exceeds ${String(POLICY_MAX_BYTES)} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return policyFailure("policy_invalid", "the operator policy is not valid JSON");
  }
  const validated = validatePolicy(parsed);
  if (!validated.ok) return validated;
  return { ok: true, policy: validated.policy, path };
}

export function loadPolicy(home: string, options: { readonly expectedUid?: number } = {}): PolicyResult {
  if (!home.startsWith("/") || home.includes("\0")) {
    return policyFailure("policy_invalid", "the v2 home must be an absolute NUL-free path");
  }
  let homeStat;
  try {
    homeStat = lstatSync(home);
  } catch {
    return policyFailure("policy_missing", "the v2 home has no operator policy");
  }
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
    return policyFailure("policy_invalid", "the v2 home must be a real directory, never a symlink");
  }
  const expectedUid = expectedUidOf(options);
  if (expectedUid !== undefined && homeStat.uid !== expectedUid) {
    return policyFailure("home_not_owned", "the v2 home is not owned by the current operator");
  }
  if ((homeStat.mode & 0o077) !== 0) {
    return policyFailure("home_permissions", "the v2 home must not be accessible to group or others");
  }
  return loadPolicyFromFile(join(home, POLICY_FILE_NAME), options);
}

export function authorizeProject(
  policy: V2Policy,
  cwd: string,
): { readonly ok: true; readonly projectRoot: string; readonly matchedRoot: string } | { readonly ok: false; readonly error: PolicyError } {
  if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0")) {
    return policyFailure("invalid_request", "cwd must be an absolute NUL-free path");
  }
  let real: string;
  try {
    real = realpathSync(cwd);
    if (!statSync(real).isDirectory()) return policyFailure("invalid_request", "cwd must be an existing directory");
  } catch {
    return policyFailure("invalid_request", "cwd must be an existing directory");
  }
  for (const root of policy.allowedProjectRoots) {
    const prefix = root.endsWith("/") ? root : `${root}/`;
    if (real === root || real.startsWith(prefix)) {
      return { ok: true, projectRoot: real, matchedRoot: root };
    }
  }
  return policyFailure("project_not_allowed", "the project root is not in the operator policy");
}

export function resolveRoleGrant(
  policy: V2Policy,
  role: string,
): { readonly ok: true; readonly grant: RoleGrant } | { readonly ok: false; readonly error: PolicyError } {
  if (typeof role !== "string" || !Object.prototype.hasOwnProperty.call(policy.roles, role)) {
    return policyFailure("policy_denied", `no operator grant exists for role ${typeof role === "string" ? role : "<invalid>"}`);
  }
  const grant = policy.roles[role];
  if (grant === undefined) return policyFailure("policy_denied", `no operator grant exists for role ${role}`);
  return { ok: true, grant };
}

export interface FrozenGrant {
  readonly projectRoot?: string;
  readonly role: string;
  readonly executor: string;
  readonly target: string;
}

export function checkCurrentGrant(
  home: string,
  frozen: FrozenGrant,
): { readonly ok: true; readonly policy: V2Policy; readonly grant: RoleGrant; readonly projectRoot?: string } | { readonly ok: false; readonly error: PolicyError } {
  const loaded = loadPolicy(home);
  if (!loaded.ok) return loaded;
  const policy = loaded.policy;
  let projectRoot: string | undefined;
  if (frozen.projectRoot !== undefined) {
    const authorized = authorizeProject(policy, frozen.projectRoot);
    if (!authorized.ok) return authorized;
    projectRoot = authorized.projectRoot;
  }
  const resolved = resolveRoleGrant(policy, frozen.role);
  if (!resolved.ok) return resolved;
  if (resolved.grant.executor !== frozen.executor || resolved.grant.target !== frozen.target) {
    return policyFailure("policy_denied", "the frozen role grant no longer matches the current operator policy");
  }
  return { ok: true, policy, grant: resolved.grant, ...(projectRoot === undefined ? {} : { projectRoot }) };
}

export function narrowLimits(
  base: V2PolicyLimits,
  requested: Partial<Record<LimitKey, unknown>>,
): { readonly ok: true; readonly limits: V2PolicyLimits } | { readonly ok: false; readonly error: PolicyError } {
  const merged: Record<string, number> = { ...base };
  for (const key of Object.keys(requested)) {
    if (!LIMIT_KEYS.includes(key as LimitKey)) return policyFailure("policy_invalid", `unknown limit ${key}`);
    const value = requested[key as LimitKey];
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
      return policyFailure("policy_invalid", `limit ${key} must be a finite positive integer`);
    }
    const ceiling = base[key as LimitKey];
    if (value > ceiling) {
      return policyFailure("limit_broadening", `program option ${key}=${String(value)} exceeds the policy limit ${String(ceiling)}`);
    }
    merged[key] = value;
  }
  return { ok: true, limits: merged as unknown as V2PolicyLimits };
}

// ------------------------------------------------------------------ approved-policy preflight / launch admission

export interface ApprovedExecutionTestHooks {
  /**
   * E2E/probe-only fault-injection hook: alternate native addon path for monitor preflight/launch.
   * Production policy never reads this; ordinary caller options cannot override the approved
   * threshold, sampling interval, CPU/wall controls or addon.
   */
  readonly monitorAddonPath?: string;
  /**
   * E2E/probe-only zero-launch witness: executable that writes a marker if an execution were ever
   * launched. Used only by tests to prove a refused/unavailable preflight performs zero launches.
   */
  readonly launchSentinelPath?: string;
}

export interface ApprovedRssMonitor {
  readonly mode: "native-sampled-process-tree";
  readonly limitBytes: number;
  readonly sampleIntervalMs: number;
}

export interface ApprovedExecutionRequest {
  readonly home: string;
  readonly cwd: string;
  readonly role: string;
  readonly requestedLimits?: Partial<Record<LimitKey, unknown>>;
  /** Explicit hard-only requirement (legacy choice A): retained and refused before launch. */
  readonly requireHardTreeRssCap?: boolean;
  /** E2E/probe-only fault-injection hooks; never production policy authority. */
  readonly testOnly?: ApprovedExecutionTestHooks;
}

export interface ApprovedExecutionAdmission {
  readonly policy: V2Policy;
  readonly projectRoot: string;
  readonly grant: RoleGrant;
  readonly limits: V2PolicyLimits;
  readonly monitor: ApprovedRssMonitor;
}

export type ApprovedAdmissionResult =
  | { readonly ok: true; readonly admission: ApprovedExecutionAdmission }
  | { readonly ok: false; readonly error: PolicyError };

/**
 * Approved-policy preflight: validates the operator policy, project root, role grant and narrowed
 * limits first. An explicit hard-only requirement (decision A) is then refused before launch when
 * no proven kernel mechanism exists. Under decision B, approved execution then requires available
 * workload-tree RSS accounting (native sampler builds/loads and samples a live process tree)
 * before any compiler/evaluator launch; unavailable accounting refuses `resource_monitor_unavailable`
 * with zero launches. There is no unmonitored fallback.
 */
export function admitApprovedExecution(request: ApprovedExecutionRequest): ApprovedAdmissionResult {
  const loaded = loadPolicy(request.home);
  if (!loaded.ok) return loaded;
  const project = authorizeProject(loaded.policy, request.cwd);
  if (!project.ok) return project;
  const grant = resolveRoleGrant(loaded.policy, request.role);
  if (!grant.ok) return grant;
  const narrowed = narrowLimits(loaded.policy.limits, request.requestedLimits ?? {});
  if (!narrowed.ok) return narrowed;
  if (request.requireHardTreeRssCap === true) {
    const capability = probeHardTreeRssCapability();
    if (!capability.supported) return policyFailure(HARD_TREE_RSS_CAP_REFUSAL_CODE, capability.reason);
  }
  const preflight = preflightWorkloadRssMonitor(
    request.testOnly?.monitorAddonPath === undefined
      ? {}
      : { nativeAddonPath: request.testOnly.monitorAddonPath },
  );
  if (!preflight.ok) {
    const error = preflight.error ?? {
      code: "resource_monitor_unavailable",
      message: "the workload tree monitor preflight failed",
    };
    return policyFailure(error.code, error.message);
  }
  return {
    ok: true,
    admission: {
      policy: loaded.policy,
      projectRoot: project.projectRoot,
      grant: grant.grant,
      limits: narrowed.limits,
      monitor: {
        mode: "native-sampled-process-tree",
        limitBytes: narrowed.limits.helperMemoryBytes,
        sampleIntervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
      },
    },
  };
}

export interface ApprovedLaunchResult<T = unknown> {
  readonly admission: ApprovedAdmissionResult;
  readonly launched: boolean;
  readonly probe?: ProbeResult<T>;
}

/**
 * Approved-policy launch front. A refused admission returns before any launch primitive, monitor,
 * compiler or evaluator is touched. An admitted launch always runs under the policy-forced sampled
 * workload-tree monitor; ordinary caller `IsolatedProbeOptions` cannot weaken the threshold,
 * sampling interval, CPU/wall controls, heap or monitor selection (they are ignored), and there is
 * no unmonitored fallback. Only the E2E-only `syntheticCompiler` fixture and explicit `testOnly`
 * fault-injection hooks are passed through.
 */
export async function runApprovedLimitsProbe<T = unknown>(
  mode: "compile" | "eval",
  request: unknown,
  input: ApprovedExecutionRequest,
  options: IsolatedProbeOptions = {},
): Promise<ApprovedLaunchResult<T>> {
  const effectiveInput =
    options.requireHardTreeRssCap === true && input.requireHardTreeRssCap !== true
      ? { ...input, requireHardTreeRssCap: true }
      : input;
  const admission = admitApprovedExecution(effectiveInput);
  if (!admission.ok) return { admission, launched: false };
  const approved = admission.admission;
  const launchOptions: IsolatedProbeOptions = {
    memoryLimitBytes: approved.monitor.limitBytes,
    sampleIntervalMs: approved.monitor.sampleIntervalMs,
    ...(mode === "eval"
      ? {
          evalCpuLimitMs: approved.limits.evalCpuMs,
          timeoutMs: Math.min(approved.limits.evalWallMs, EVAL_PARENT_WATCHDOG_MS),
        }
      : {}),
    ...(input.testOnly?.monitorAddonPath === undefined
      ? {}
      : { nativeAddonPath: input.testOnly.monitorAddonPath }),
    ...(input.testOnly?.launchSentinelPath === undefined
      ? {}
      : { primitiveOverride: input.testOnly.launchSentinelPath }),
    ...(options.syntheticCompiler === undefined ? {} : { syntheticCompiler: options.syntheticCompiler }),
  };
  const probe = await runIsolatedProbe<T>(mode, request, launchOptions);
  return { admission, probe, launched: probe.process.pid !== undefined };
}

export async function compileApprovedLimitsWorkflow(
  source: string,
  input: ApprovedExecutionRequest,
  options: IsolatedProbeOptions = {},
): Promise<ApprovedLaunchResult<CompileValue>> {
  return runApprovedLimitsProbe<CompileValue>("compile", { source, sdkTypes: TEST_SDK_TYPES }, input, options);
}

export async function evaluateApprovedLimitsWorkflow(
  compiled: string,
  request: {
    readonly input: unknown;
    readonly scripted: Record<string, unknown>;
    readonly limits?: { readonly timeoutMs?: number };
  },
  input: ApprovedExecutionRequest,
  options: IsolatedProbeOptions = {},
): Promise<ApprovedLaunchResult<EvalValue>> {
  return runApprovedLimitsProbe<EvalValue>(
    "eval",
    {
      compiled,
      sdkRuntime: LIMITS_SDK_RUNTIME_SOURCE,
      input: request.input,
      scripted: request.scripted,
      ...(request.limits === undefined ? {} : { limits: request.limits }),
    },
    input,
    options,
  );
}

// ------------------------------------------------------------------ fake clock and budget model

export interface FakeClock {
  now(): number;
  advance(ms: number): void;
  set(ms: number): void;
}

export function createFakeClock(startMs = 1_700_000_000_000): FakeClock {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms) => {
      if (!Number.isFinite(ms)) throw new Error("clock advance must be finite");
      current += ms;
    },
    set: (ms) => {
      if (!Number.isFinite(ms)) throw new Error("clock set must be finite");
      current = ms;
    },
  };
}

export interface BudgetError {
  readonly code: string;
  readonly message: string;
}

export type LimitResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: BudgetError };

function budgetOk<T>(value: T): LimitResult<T> {
  return { ok: true, value };
}

function budgetFail<T>(code: string, message: string): LimitResult<T> {
  return { ok: false, error: { code, message } };
}

export interface HomeBudget {
  readonly limits: V2PolicyLimits;
  activeWorkers: number;
}

export function createHomeBudget(limits: V2PolicyLimits): HomeBudget {
  return { limits, activeWorkers: 0 };
}

export interface RunBudget {
  readonly runId: string;
  readonly limits: V2PolicyLimits;
  readonly deadlineAt: number;
  now(): number;
  checkDeadline(): LimitResult<{ readonly now: number; readonly deadlineAt: number }>;
  reserveOperation(key: string, kind: "agent" | "gate" | "parallel"): LimitResult<{ readonly operationNumber: number | null; readonly replayed: boolean }>;
  checkFanout(count: number): LimitResult<{ readonly count: number }>;
  acquireWorker(): LimitResult<{ release(): void }>;
  reserveAttempt(callKey: string): LimitResult<{ readonly attempt: number; readonly key: string }>;
  observeAttempt(callKey: string): LimitResult<{ readonly attempt: number | null; readonly replayed: boolean }>;
  checkAttemptTimeout(startedAt: number): LimitResult<{ readonly elapsedMs: number }>;
  checkCompileTimeout(startedAt: number): LimitResult<{ readonly elapsedMs: number }>;
  checkEvalBudget(input: { readonly cpuMs: number; readonly wallMs: number }): LimitResult<{ readonly cpuMs: number; readonly wallMs: number }>;
  reserveReplayBytes(bytes: number): LimitResult<{ readonly storedBytes: number; readonly capacityBytes: number }>;
  writeTerminalFailure(bytes: number): LimitResult<{ readonly failureBytes: number; readonly totalBytes: number }>;
  appendEvent(bytes: number): LimitResult<{ readonly events: number; readonly bytes: number }>;
  appendTerminalFailureEvent(): LimitResult<{ readonly events: number }>;
  openGate(): LimitResult<{ readonly pending: number }>;
  closeGate(): void;
}

export interface RunBudgetOptions {
  readonly runId: string;
  readonly limits: V2PolicyLimits;
  readonly clock: FakeClock;
  readonly homeBudget?: HomeBudget;
}

export function createRunBudget(options: RunBudgetOptions): RunBudget {
  const { runId, limits, clock, homeBudget } = options;
  const deadlineAt = clock.now() + limits.runDeadlineMs;
  const seenOperations = new Set<string>();
  let operations = 0;
  let runWorkers = 0;
  const attempts = new Map<string, number>();
  const replayCapacity = Math.max(0, limits.maxReplayBytesPerRun - TERMINAL_FAILURE_RESERVE_BYTES);
  let storedReplayBytes = 0;
  let terminalFailureWritten = false;
  let events = 0;
  let terminalEventWritten = false;
  let pendingGates = 0;

  return {
    runId,
    limits,
    deadlineAt,
    now: () => clock.now(),
    checkDeadline() {
      const now = clock.now();
      if (now > deadlineAt) return budgetFail("run_deadline_exceeded", `run deadline passed by ${String(now - deadlineAt)} ms`);
      return budgetOk({ now, deadlineAt });
    },
    reserveOperation(key, kind) {
      void kind;
      if (typeof key !== "string" || key.length === 0) return budgetFail("invalid_request", "operation key must be a non-empty string");
      if (seenOperations.has(key)) return budgetOk({ operationNumber: null, replayed: true });
      if (operations + 1 > limits.maxOperations) {
        return budgetFail("operation_limit", `operation count would exceed ${String(limits.maxOperations)}`);
      }
      seenOperations.add(key);
      operations += 1;
      return budgetOk({ operationNumber: operations, replayed: false });
    },
    checkFanout(count) {
      if (!Number.isInteger(count) || count < 0) return budgetFail("invalid_request", "fanout count must be a non-negative integer");
      if (count > limits.maxFanout) return budgetFail("fanout_limit", `fanout ${String(count)} exceeds ${String(limits.maxFanout)}`);
      return budgetOk({ count });
    },
    acquireWorker() {
      if (homeBudget !== undefined && homeBudget.activeWorkers + 1 > homeBudget.limits.maxWorkersPerHome) {
        return budgetFail("home_worker_limit", `home workers would exceed ${String(homeBudget.limits.maxWorkersPerHome)}`);
      }
      if (runWorkers + 1 > limits.maxConcurrentWorkersPerRun) {
        return budgetFail("worker_limit", `per-run workers would exceed ${String(limits.maxConcurrentWorkersPerRun)}`);
      }
      runWorkers += 1;
      if (homeBudget !== undefined) homeBudget.activeWorkers += 1;
      let released = false;
      return budgetOk({
        release() {
          if (released) return;
          released = true;
          if (runWorkers > 0) runWorkers -= 1;
          if (homeBudget !== undefined && homeBudget.activeWorkers > 0) homeBudget.activeWorkers -= 1;
        },
      });
    },
    reserveAttempt(callKey) {
      const current = attempts.get(callKey) ?? 0;
      if (current + 1 > limits.maxAttemptsPerCall) {
        return budgetFail("attempt_limit", `attempt count for ${callKey} would exceed ${String(limits.maxAttemptsPerCall)}`);
      }
      attempts.set(callKey, current + 1);
      return budgetOk({ attempt: current + 1, key: callKey });
    },
    observeAttempt(callKey) {
      const current = attempts.get(callKey);
      return budgetOk({ attempt: current ?? null, replayed: true });
    },
    checkAttemptTimeout(startedAt) {
      const elapsed = clock.now() - startedAt;
      if (elapsed > limits.attemptMs) return budgetFail("attempt_timeout", `attempt exceeded ${String(limits.attemptMs)} ms`);
      return budgetOk({ elapsedMs: elapsed });
    },
    checkCompileTimeout(startedAt) {
      const elapsed = clock.now() - startedAt;
      if (elapsed > limits.compileMs) return budgetFail("compilation_timeout", `compilation exceeded ${String(limits.compileMs)} ms`);
      return budgetOk({ elapsedMs: elapsed });
    },
    checkEvalBudget(input) {
      if (!Number.isFinite(input.cpuMs) || !Number.isFinite(input.wallMs)) {
        return budgetFail("invalid_request", "eval budget readings must be finite");
      }
      if (input.cpuMs > limits.evalCpuMs) return budgetFail("evaluation_cpu_limit", `evaluation CPU exceeded ${String(limits.evalCpuMs)} ms`);
      if (input.wallMs > limits.evalWallMs) return budgetFail("evaluation_wall_limit", `evaluation wall time exceeded ${String(limits.evalWallMs)} ms`);
      return budgetOk({ cpuMs: input.cpuMs, wallMs: input.wallMs });
    },
    reserveReplayBytes(bytes) {
      if (!Number.isInteger(bytes) || bytes < 0) return budgetFail("invalid_request", "replay bytes must be a non-negative integer");
      if (storedReplayBytes + bytes > replayCapacity) {
        return budgetFail("replay_limit", `replay data would exceed the ${String(limits.maxReplayBytesPerRun)} byte ceiling less its terminal failure reserve`);
      }
      storedReplayBytes += bytes;
      return budgetOk({ storedBytes: storedReplayBytes, capacityBytes: replayCapacity });
    },
    writeTerminalFailure(bytes) {
      if (!Number.isInteger(bytes) || bytes < 0) return budgetFail("invalid_request", "terminal failure bytes must be non-negative");
      if (terminalFailureWritten) return budgetFail("replay_limit", "the terminal failure reserve was already written");
      if (bytes > TERMINAL_FAILURE_RESERVE_BYTES) return budgetFail("replay_limit", "terminal failure exceeds its reserved bytes");
      if (storedReplayBytes + bytes > limits.maxReplayBytesPerRun) {
        return budgetFail("replay_limit", "terminal failure would exceed the total replay byte ceiling");
      }
      terminalFailureWritten = true;
      storedReplayBytes += bytes;
      return budgetOk({ failureBytes: bytes, totalBytes: storedReplayBytes });
    },
    appendEvent(bytes) {
      if (!Number.isInteger(bytes) || bytes < 0) return budgetFail("invalid_request", "event bytes must be a non-negative integer");
      if (bytes > limits.eventBytes) return budgetFail("event_too_large", `event is ${String(bytes)} bytes; cap is ${String(limits.eventBytes)}`);
      if (events + TERMINAL_FAILURE_RESERVE_EVENTS >= limits.queuedEvents) {
        return budgetFail("event_queue_limit", "event queue is at capacity including its terminal failure reserve");
      }
      events += 1;
      return budgetOk({ events, bytes });
    },
    appendTerminalFailureEvent() {
      if (terminalEventWritten) return budgetFail("event_queue_limit", "the terminal failure event was already written");
      if (events >= limits.queuedEvents) return budgetFail("event_queue_limit", "event queue is full");
      terminalEventWritten = true;
      events += 1;
      return budgetOk({ events });
    },
    openGate() {
      if (pendingGates + 1 > limits.pendingGates) {
        return budgetFail("gate_limit", `pending gates would exceed ${String(limits.pendingGates)}`);
      }
      pendingGates += 1;
      return budgetOk({ pending: pendingGates });
    },
    closeGate() {
      if (pendingGates > 0) pendingGates -= 1;
    },
  };
}

// ------------------------------------------------------------------ schema/byte helpers and actual measurements

function canonicalize(value: unknown): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "string") return JSON.stringify(value);
  if (kind === "number") {
    if (!Number.isFinite(value as number)) throw new Error("non_finite_number");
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
        if (entry === undefined || typeof entry === "function") throw new Error("non_json_value");
        return `${JSON.stringify(key)}:${canonicalize(entry)}`;
      })
      .join(",")}}`;
  }
  throw new Error("non_json_value");
}

export function canonicalBytes(value: unknown): number {
  return Buffer.byteLength(canonicalize(value), "utf8");
}

export function makePaddedSource(targetBytes: number): string {
  const base = [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({ input: z.object({}), async run() { return { ok: true }; } });",
  ].join("\n");
  const baseBytes = Buffer.byteLength(base, "utf8");
  if (!Number.isInteger(targetBytes) || targetBytes < baseBytes) {
    throw new Error(`target source ${String(targetBytes)} bytes is below the ${String(baseBytes)} byte skeleton`);
  }
  const pad = targetBytes - baseBytes;
  if (pad === 0) return base;
  // Trailing whitespace is valid TypeScript and is not preserved in the emitted artifact, so the
  // compiled-artifact ceiling does not reject the exact 256 KiB boundary.
  return `${base}${" ".repeat(pad)}`;
}

export function makeJsonValueWithBytes(targetBytes: number): { readonly pad: string } {
  if (!Number.isInteger(targetBytes) || targetBytes < 8) throw new Error("target JSON bytes too small");
  const overhead = Buffer.byteLength(JSON.stringify({ pad: "" }), "utf8");
  const value = { pad: "x".repeat(targetBytes - overhead) };
  if (Buffer.byteLength(JSON.stringify(value), "utf8") !== targetBytes) throw new Error("JSON byte sizing failed");
  return value;
}

const RESULT_OUTCOME_OVERHEAD = Buffer.byteLength(
  JSON.stringify({
    ok: true,
    result: { blob: "" },
    calls: { agentCalls: 0, gateCalls: 0, parallelCalls: 0, maxWorkers: 0 },
  }),
  "utf8",
);

export function exactResultBlobLength(totalBytes: number): number {
  const length = totalBytes - RESULT_OUTCOME_OVERHEAD;
  if (!Number.isInteger(length) || length < 0) throw new Error("target result bytes too small");
  return length;
}

export function padCompileRequestToFrameBytes(
  request: Record<string, unknown>,
  targetBytes: number,
): Record<string, unknown> {
  const overhead = Buffer.byteLength(JSON.stringify({ ...request, _pad: "" }), "utf8");
  const pad = targetBytes - overhead;
  if (pad < 0) throw new Error("request base exceeds target frame bytes");
  const padded = { ...request, _pad: "x".repeat(pad) };
  if (Buffer.byteLength(JSON.stringify(padded), "utf8") !== targetBytes) throw new Error("frame byte sizing failed");
  return padded;
}

export function makeReplayDocumentWithBytes(targetBytes: number): { readonly terminalFailure: null; readonly history: string } {
  const base = { terminalFailure: null, history: "" };
  const overhead = canonicalBytes(base);
  const history = "x".repeat(targetBytes - overhead);
  const document = { terminalFailure: null, history };
  if (canonicalBytes(document) !== targetBytes) throw new Error("replay document byte sizing failed");
  return document;
}

export function makeTerminalFailureWithBytes(targetBytes: number): { readonly code: string; readonly message: string } {
  const base = { code: "step_failed", message: "" };
  const overhead = canonicalBytes(base);
  const message = "x".repeat(targetBytes - overhead);
  const failure = { code: "step_failed", message };
  if (canonicalBytes(failure) !== targetBytes) throw new Error("terminal failure byte sizing failed");
  return failure;
}

function schemaStats(schema: unknown): { readonly depth: number; readonly nodes: number } {
  if (!isRecord(schema)) throw new Error("schema must be an object");
  const kind = schema["kind"];
  if (kind === "string" || kind === "number" || kind === "boolean") {
    if (Object.keys(schema).length !== 1) throw new Error("schema has extra fields");
    return { depth: 1, nodes: 1 };
  }
  if (kind === "array") {
    if (!("item" in schema) || "max" in schema) {
      // The `max` field is allowed only when it is null or a non-negative integer; keep strict.
      if (!("item" in schema)) throw new Error("array schema lacks item");
    }
    const child = schemaStats(schema["item"]);
    const rawMax = schema["max"];
    if (rawMax !== undefined && rawMax !== null && (typeof rawMax !== "number" || !Number.isInteger(rawMax) || rawMax < 0)) {
      throw new Error("invalid array max");
    }
    for (const key of Object.keys(schema)) {
      if (key !== "kind" && key !== "item" && key !== "max") throw new Error("array schema has extra fields");
    }
    return { depth: child.depth + 1, nodes: child.nodes + 1 };
  }
  if (kind === "object") {
    const shape = schema["shape"];
    if (!isRecord(shape)) throw new Error("object schema shape must be an object");
    let depth = 0;
    let nodes = 1;
    for (const key of Object.keys(shape)) {
      const child = schemaStats(shape[key]);
      depth = Math.max(depth, child.depth);
      nodes += child.nodes;
    }
    for (const key of Object.keys(schema)) {
      if (key !== "kind" && key !== "shape") throw new Error("object schema has extra fields");
    }
    return { depth: depth + 1, nodes };
  }
  throw new Error("unknown schema kind");
}

export function makeSchemaOfDepth(depth: number, _width = 1): Record<string, unknown> {
  if (!Number.isInteger(depth) || depth < 1) throw new Error("schema depth must be positive");
  let schema: Record<string, unknown> = { kind: "boolean" };
  for (let level = 1; level < depth; level += 1) {
    schema = { kind: "array", item: schema, max: null };
  }
  return schema;
}

export function makeWideSchema(nodes: number): Record<string, unknown> {
  if (!Number.isInteger(nodes) || nodes < 1) throw new Error("schema nodes must be positive");
  const shape: Record<string, unknown> = {};
  for (let index = 0; index < nodes - 1; index += 1) shape[`k${String(index)}`] = { kind: "boolean" };
  return { kind: "object", shape };
}

export function checkSchemaBudget(
  schema: unknown,
  limits: V2PolicyLimits,
): LimitResult<{ readonly depth: number; readonly nodes: number; readonly bytes: number }> {
  let stats;
  let bytes;
  try {
    stats = schemaStats(schema);
    bytes = canonicalBytes(schema);
  } catch (error) {
    return budgetFail("schema_limit", error instanceof Error ? error.message : "invalid schema descriptor");
  }
  if (stats.depth > limits.schemaDepth) {
    return budgetFail("schema_limit", `schema depth ${String(stats.depth)} exceeds ${String(limits.schemaDepth)}`);
  }
  if (stats.nodes > limits.schemaNodes) {
    return budgetFail("schema_limit", `schema nodes ${String(stats.nodes)} exceed ${String(limits.schemaNodes)}`);
  }
  if (bytes > limits.schemaBytes) {
    return budgetFail("schema_limit", `schema bytes ${String(bytes)} exceed ${String(limits.schemaBytes)}`);
  }
  return budgetOk({ depth: stats.depth, nodes: stats.nodes, bytes });
}

// ------------------------------------------------------------------ runtime used inside the isolated helper

export const LIMITS_SDK_RUNTIME_SOURCE = `(function createLimitsSdk(scripted) {
  "use strict";
  var config = scripted && typeof scripted === "object" ? scripted : {};
  var replies = Array.isArray(config.agentReplies) ? config.agentReplies : [];
  var limits = config.limits && typeof config.limits === "object" ? config.limits : {};
  var maxOperations = typeof limits.maxOperations === "number" ? limits.maxOperations : 100;
  var maxFanout = typeof limits.maxFanout === "number" ? limits.maxFanout : 12;
  var maxWorkers = typeof limits.maxConcurrentWorkersPerRun === "number" ? limits.maxConcurrentWorkersPerRun : 3;
  var replay = config.replay === true;
  var stats = {
    agentCalls: 0,
    gateCalls: 0,
    parallelCalls: 0,
    maxWorkers: 0,
    activeWorkers: 0,
    operations: 0,
    replayedOperations: 0
  };
  var active = 0;
  var waiters = [];
  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }
  function fail(code) {
    throw new Error(String(code));
  }
  function recordOperation() {
    if (replay) return;
    stats.operations += 1;
    if (stats.operations > maxOperations) fail("operation_limit");
  }
  function updateWorkers() {
    if (active > stats.maxWorkers) stats.maxWorkers = active;
    stats.activeWorkers = active;
  }
  function acquireSlot() {
    if (active < maxWorkers) {
      active += 1;
      updateWorkers();
      return Promise.resolve();
    }
    return new Promise(function (resolve) {
      waiters.push(resolve);
    });
  }
  function releaseSlot() {
    active -= 1;
    if (active < 0) active = 0;
    while (active < maxWorkers && waiters.length > 0) {
      active += 1;
      var next = waiters.shift();
      next();
    }
    updateWorkers();
  }
  function workflow(definition) {
    if (!definition || typeof definition !== "object" || typeof definition.run !== "function") {
      throw new Error("invalid_workflow_definition");
    }
    return definition;
  }
  var z = {
    string: function () { return { kind: "string" }; },
    number: function () { return { kind: "number" }; },
    boolean: function () { return { kind: "boolean" }; },
    array: function (item) {
      var schema = { kind: "array", item: item, maxItems: null };
      schema.max = function (n) {
        if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new Error("invalid_max");
        schema.maxItems = n;
        return schema;
      };
      return schema;
    },
    object: function (shape) { return { kind: "object", shape: shape }; }
  };
  function createContext() {
    return {
      agent: function (options) {
        stats.agentCalls += 1;
        var index = stats.agentCalls - 1;
        if (!options || typeof options.role !== "string" || typeof options.prompt !== "string" || !options.output) {
          return Promise.reject(new Error("invalid_agent_request"));
        }
        if (replay) {
          stats.replayedOperations += 1;
          if (index >= replies.length) return Promise.reject(new Error("missing_scripted_reply"));
          return Promise.resolve(clone(replies[index]));
        }
        recordOperation();
        if (index >= replies.length) return Promise.reject(new Error("missing_scripted_reply"));
        var reply = clone(replies[index]);
        return acquireSlot().then(function () {
          return Promise.resolve().then(function () {
            releaseSlot();
            return reply;
          });
        });
      },
      parallel: function (items, run, options) {
        stats.parallelCalls += 1;
        if (!Array.isArray(items) || typeof run !== "function") {
          return Promise.reject(new Error("invalid_parallel_request"));
        }
        if (items.length > maxFanout) fail("fanout_limit");
        if (items.length === 0) {
          recordOperation();
          return Promise.resolve([]);
        }
        var requested = options && typeof options.concurrency === "number" ? options.concurrency : items.length;
        if (!Number.isFinite(requested) || Math.floor(requested) !== requested || requested < 1) {
          return Promise.reject(new Error("invalid_concurrency"));
        }
        if (requested > maxWorkers) fail("worker_limit");
        var effective = Math.min(requested, items.length);
        recordOperation();
        var results = new Array(items.length);
        var next = 0;
        function worker() {
          var index = next;
          next += 1;
          if (index >= items.length) return Promise.resolve();
          return Promise.resolve(run(items[index], index)).then(function (value) {
            results[index] = value;
            return worker();
          });
        }
        var workers = [];
        for (var i = 0; i < effective; i += 1) workers.push(worker());
        return Promise.all(workers).then(function () { return results; });
      },
      gate: function (options) {
        stats.gateCalls += 1;
        if (!options || typeof options.question !== "string" || !Array.isArray(options.choices)) {
          return Promise.reject(new Error("invalid_gate_request"));
        }
        if (replay) {
          stats.replayedOperations += 1;
          return Promise.resolve(config.gateReply);
        }
        recordOperation();
        var reply = config.gateReply;
        if (typeof reply !== "string" || options.choices.indexOf(reply) === -1) {
          return Promise.reject(new Error("invalid_scripted_gate_reply"));
        }
        return acquireSlot().then(function () {
          return Promise.resolve().then(function () {
            releaseSlot();
            return reply;
          });
        });
      }
    };
  }
  return {
    sdk: { workflow: workflow, z: z },
    createContext: createContext,
    stats: function () {
      return {
        agentCalls: stats.agentCalls,
        gateCalls: stats.gateCalls,
        parallelCalls: stats.parallelCalls,
        maxWorkers: stats.maxWorkers,
        activeWorkers: stats.activeWorkers,
        operations: stats.operations,
        replayedOperations: stats.replayedOperations
      };
    }
  };
})`;

export const LIMITS_WORKFLOW_SOURCES = {
  loop: [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({ count: z.number() }),",
    "  async run(ctx, input) {",
    "    for (let i = 0; i < input.count; i += 1) {",
    "      await ctx.agent({ role: 'worker', prompt: 'p' + String(i), output: z.object({ v: z.string() }) });",
    "    }",
    "    return { done: true };",
    "  },",
    "});",
    "",
  ].join("\n"),
  parallel: [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({ count: z.number(), concurrency: z.number() }),",
    "  async run(ctx, input) {",
    "    const items = Array.from({ length: input.count }, (_, i) => i);",
    "    const results = await ctx.parallel(items, async (item) => {",
    "      return ctx.agent({ role: 'worker', prompt: String(item), output: z.object({ ok: z.boolean() }) });",
    "    }, { concurrency: input.concurrency });",
    "    return results;",
    "  },",
    "});",
    "",
  ].join("\n"),
  nested: [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({ outer: z.number(), inner: z.number(), concurrency: z.number() }),",
    "  async run(ctx, input) {",
    "    const outerItems = Array.from({ length: input.outer }, (_, i) => i);",
    "    return ctx.parallel(outerItems, async (item) => {",
    "      const innerItems = Array.from({ length: input.inner }, (_, j) => j);",
    "      return ctx.parallel(innerItems, async (j) => {",
    "        return ctx.agent({ role: 'worker', prompt: String(item) + ':' + String(j), output: z.object({ ok: z.boolean() }) });",
    "      }, { concurrency: input.concurrency });",
    "    }, { concurrency: input.outer });",
    "  },",
    "});",
    "",
  ].join("\n"),
  allocate: [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({ chunks: z.number() }),",
    "  async run(ctx, input) {",
    "    const chunks: number[][] = [];",
    "    for (let i = 0; i < input.chunks; i += 1) {",
    "      chunks.push(new Array<number>(100000).fill(i));",
    "    }",
    "    return { chunks: chunks.length };",
    "  },",
    "});",
    "",
  ].join("\n"),
  jsonValue: [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({ pad: z.string() }),",
    "  async run(ctx, input) {",
    "    return { length: input.pad.length };",
    "  },",
    "});",
    "",
  ].join("\n"),
  resultBlob: [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({ n: z.number() }),",
    "  async run(ctx, input) {",
    "    return { blob: 'x'.repeat(input.n) };",
    "  },",
    "});",
    "",
  ].join("\n"),
  infiniteLoop: [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({}),",
    "  async run(ctx) {",
    "    let n = 0;",
    "    while (true) { n += 1; }",
    "    return { n };",
    "  },",
    "});",
    "",
  ].join("\n"),
  asyncStall: [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({}),",
    "  async run(ctx) {",
    "    await new Promise(function () {});",
    "    return { ok: true };",
    "  },",
    "});",
    "",
  ].join("\n"),
  externalMemory: [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({ count: z.number() }),",
    "  async run(ctx, input) {",
    "    const held: ArrayBuffer[] = [];",
    "    for (let index = 0; index < input.count; index += 1) {",
    "      const buffer = new ArrayBuffer(1024 * 1024);",
    "      new Uint8Array(buffer).fill(index & 255);",
    "      held.push(buffer);",
    "    }",
    "    if (held.length > 0) {",
    "      let spin = 0;",
    "      for (let index = 0; index < 50000000; index += 1) spin = (spin + index) & 255;",
    "      if (spin < 0) return { count: -1 };",
    "    }",
    "    return { count: held.length };",
    "  },",
    "});",
    "",
  ].join("\n"),
} as const;

export function reviewWorkflowSource(): string {
  return REVIEW_WORKFLOW_SOURCE;
}

export interface CompileLimitsResult {
  readonly ok: boolean;
  readonly compiled: string;
  readonly probe: ProbeResult<CompileValue>;
}

export async function compileLimitsWorkflow(
  source: string,
  options: IsolatedProbeOptions = {},
): Promise<CompileLimitsResult> {
  const probe = await runIsolatedProbe<CompileValue>("compile", { source, sdkTypes: TEST_SDK_TYPES }, options);
  return {
    ok: probe.ok && probe.value !== undefined,
    compiled: probe.ok && probe.value !== undefined ? probe.value.compiled : "",
    probe,
  };
}

export interface EvaluateLimitsResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly calls: Readonly<Record<string, unknown>>;
  readonly error?: { readonly code: string; readonly message: string };
  readonly probe: ProbeResult<EvalValue>;
}

const KNOWN_LIMIT_CODES = new Set([
  "operation_limit",
  "fanout_limit",
  "worker_limit",
  "invalid_agent_request",
  "missing_scripted_reply",
]);

export async function evaluateLimitsWorkflow(
  compiled: string,
  request: {
    readonly input: unknown;
    readonly scripted: Record<string, unknown>;
    readonly limits?: { readonly timeoutMs?: number };
  },
  options: IsolatedProbeOptions = {},
): Promise<EvaluateLimitsResult> {
  const probe = await runIsolatedProbe<EvalValue>(
    "eval",
    {
      compiled,
      sdkRuntime: LIMITS_SDK_RUNTIME_SOURCE,
      input: request.input,
      scripted: request.scripted,
      ...(request.limits === undefined ? {} : { limits: request.limits }),
    },
    options,
  );
  if (probe.ok && probe.value !== undefined) {
    const calls = (probe.value.calls ?? {}) as Record<string, unknown>;
    return { ok: true, result: probe.value.value, calls, probe };
  }
  const rawCode = probe.error?.code ?? "evaluation_failed";
  const rawMessage = probe.error?.message ?? "evaluation failed";
  const code = KNOWN_LIMIT_CODES.has(rawMessage) ? rawMessage : rawCode;
  return { ok: false, calls: {}, error: { code, message: rawMessage }, probe };
}

// ------------------------------------------------------------------ CPU rlimit and hc read-only verification

function findPython(): string | null {
  for (const candidate of ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function runProcess(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        LANG: "C",
        LC_ALL: "C",
        TZ: "UTC",
      },
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) rejectRun(error);
      else resolveRun({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null, new Error("process timed out"));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4_096) stderr += chunk.toString("utf8").slice(0, 4_096 - stderr.length);
    });
    child.once("error", (error) => finish(null, error));
    child.once("exit", (code) => finish(code));
  });
}

export interface CpuLimitMeasurement {
  readonly rlimitCpuSeconds: 2;
  readonly underLimit: {
    readonly ok: boolean;
    readonly elapsedMs: number;
    readonly cpuUserMs: number;
    readonly cpuSystemMs: number;
  };
  readonly overLimit: {
    readonly terminated: boolean;
    readonly reason: string;
    readonly elapsedMs: number;
    readonly cpuUserMs: number;
    readonly cpuSystemMs: number;
  };
}

const CPU_WRAPPER = `
import json, os, resource, subprocess, sys, time
limit = int(sys.argv[1])
node = sys.argv[2]
mode = sys.argv[3]
if mode == "under":
    code = "const end=Date.now()+150; while(Date.now()<end){}; process.exit(0);"
else:
    code = "for(;;){}"
resource.setrlimit(resource.RLIMIT_CPU, (limit, limit))
started = time.monotonic()
child = subprocess.Popen([node, "-e", code], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
pid, status, usage = os.wait4(child.pid, 0)
elapsed_ms = (time.monotonic() - started) * 1000.0
if os.WIFEXITED(status):
    exit_code = os.WEXITSTATUS(status)
    signal = 0
elif os.WIFSIGNALED(status):
    exit_code = None
    signal = os.WTERMSIG(status)
else:
    exit_code = None
    signal = 0
print(json.dumps({
  "exitCode": exit_code,
  "signal": signal,
  "elapsedMs": elapsed_ms,
  "cpuUserMs": usage.ru_utime * 1000.0,
  "cpuSystemMs": usage.ru_stime * 1000.0,
}))
`;

export async function measureCpuLimit(): Promise<CpuLimitMeasurement> {
  const python = findPython();
  if (python === null) throw new Error("python3 is unavailable for the OS CPU rlimit probe");
  const parse = (raw: string): {
    readonly exitCode: number | null;
    readonly signal: number;
    readonly elapsedMs: number;
    readonly cpuUserMs: number;
    readonly cpuSystemMs: number;
  } => {
    const line = raw.trim().split("\n")[0] ?? "";
    const parsed = JSON.parse(line) as Record<string, unknown>;
    return {
      exitCode: typeof parsed["exitCode"] === "number" ? parsed["exitCode"] : null,
      signal: typeof parsed["signal"] === "number" ? parsed["signal"] : 0,
      elapsedMs: typeof parsed["elapsedMs"] === "number" ? parsed["elapsedMs"] : 0,
      cpuUserMs: typeof parsed["cpuUserMs"] === "number" ? parsed["cpuUserMs"] : 0,
      cpuSystemMs: typeof parsed["cpuSystemMs"] === "number" ? parsed["cpuSystemMs"] : 0,
    };
  };
  const underRun = await runProcess(python, ["-c", CPU_WRAPPER, "2", process.execPath, "under"], 10_000);
  if (underRun.code !== 0) throw new Error(`CPU wrapper failed: ${underRun.stderr}`);
  const under = parse(underRun.stdout);
  const overRun = await runProcess(python, ["-c", CPU_WRAPPER, "2", process.execPath, "over"], 15_000);
  if (overRun.code !== 0) throw new Error(`CPU wrapper failed: ${overRun.stderr}`);
  const over = parse(overRun.stdout);
  return {
    rlimitCpuSeconds: 2,
    underLimit: {
      ok: under.exitCode === 0 && under.signal === 0,
      elapsedMs: under.elapsedMs,
      cpuUserMs: under.cpuUserMs,
      cpuSystemMs: under.cpuSystemMs,
    },
    overLimit: {
      terminated: over.signal !== 0 || over.exitCode !== 0,
      reason: over.signal !== 0 ? `SIG:${String(over.signal)}` : `exit:${String(over.exitCode)}`,
      elapsedMs: over.elapsedMs,
      cpuUserMs: over.cpuUserMs,
      cpuSystemMs: over.cpuSystemMs,
    },
  };
}

/** Env flag that makes the hc evidence test require the positive verified branch. */
export const HC_REQUIRE_VERIFIED_ENV = "ARGOS_V2_REQUIRE_HC";

export interface HcMetadataHelloEvidence {
  /** Scope marker: this proves bounded parsing of a metadata hello line only. */
  readonly scope: "metadata-hello-only";
  readonly capBytes: number;
  readonly boundedLineRejected: boolean;
  readonly call: "hello";
}

export interface HcWorkerOutputEvidence {
  /** Scope marker: no terminal was created/read and no worker was launched. */
  readonly scope: "worker-output";
  readonly exercised: false;
  readonly bounded: null;
}

export type HcVerification =
  | {
      readonly kind: "verified";
      readonly generation: number;
      readonly version: string;
      readonly coreId: string;
      readonly serverPid: number;
      readonly templateCount: number;
      readonly methodCount: number;
      readonly metadataHello: HcMetadataHelloEvidence;
      /** Client-configured single-line cap; not server-observed worker output capability. */
      readonly clientDefaultMaxLineBytes: number;
      readonly workerOutput: HcWorkerOutputEvidence;
      readonly launchedWorkers: 0;
    }
  | {
      readonly kind: "missing_prerequisite";
      readonly code: string;
      readonly message: string;
      readonly missingPrerequisiteReported: true;
      readonly launchedWorkers: 0;
    };

/**
 * The optional evidence mode reports an honestly missing hc prerequisite; the explicitly required
 * positive mode (`ARGOS_V2_REQUIRE_HC=1`) fails unless the verified branch is present.
 */
export function hcEvidenceRequirementSatisfied(evidence: HcVerification, requirePositive: boolean): boolean {
  return evidence.kind === "verified" || !requirePositive;
}

function rawHcMetadataHelloBounded(socketPath: string, capBytes: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolveCheck) => {
    let settled = false;
    let received = 0;
    const socket = createConnection({ path: socketPath });
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveCheck(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("error", () => finish(false));
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: {} })}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      received += chunk.length;
      const newline = chunk.indexOf(0x0a);
      if (newline >= 0) {
        finish(received > capBytes);
        return;
      }
      if (received > capBytes) finish(true);
    });
    socket.once("close", () => finish(false));
  });
}

export async function verifyHcReadOnly(): Promise<HcVerification> {
  let socketPath: string;
  try {
    socketPath = resolveHcSocketPath();
  } catch (error) {
    return {
      kind: "missing_prerequisite",
      code: "hc_unavailable",
      message: `hc endpoint could not be resolved: ${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`,
      missingPrerequisiteReported: true,
      launchedWorkers: 0,
    };
  }
  if (!existsSync(socketPath)) {
    return {
      kind: "missing_prerequisite",
      code: "hc_unavailable",
      message: "hc endpoint socket is not present on this host (prerequisite missing)",
      missingPrerequisiteReported: true,
      launchedWorkers: 0,
    };
  }
  const client = createHcClient({ timeoutMs: 2_000 });
  try {
    const hello = await client.hello();
    const status = await client.serverStatus();
    const templates = await client.templatesList();
    const boundedLineRejected = await rawHcMetadataHelloBounded(socketPath, 64, 2_000);
    return {
      kind: "verified",
      generation: hello.generation,
      version: status.version.length > 0 ? status.version : hello.version,
      coreId: hello.core.id,
      serverPid: status.pid,
      templateCount: templates.length,
      methodCount: hello.methods.length,
      metadataHello: {
        scope: "metadata-hello-only",
        capBytes: 64,
        boundedLineRejected,
        call: "hello",
      },
      clientDefaultMaxLineBytes: DEFAULT_MAX_LINE_BYTES,
      workerOutput: { scope: "worker-output", exercised: false, bounded: null },
      launchedWorkers: 0,
    };
  } catch (error) {
    const named = error as { readonly name?: unknown; readonly code?: unknown; readonly kind?: unknown };
    const detail =
      typeof named.kind === "string"
        ? named.kind
        : typeof named.code === "string"
          ? named.code
          : typeof named.name === "string"
            ? named.name
            : "hc_error";
    return {
      kind: "missing_prerequisite",
      code: "hc_unavailable",
      message: `hc could not be verified read-only (${detail})`,
      missingPrerequisiteReported: true,
      launchedWorkers: 0,
    };
  } finally {
    await client.close();
  }
}
