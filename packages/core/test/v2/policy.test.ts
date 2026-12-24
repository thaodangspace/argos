/**
 * Process-free unit tests for the Phase 7 Argos v2 operator policy, limits and private home
 * namespace. Every fixture uses isolated temporary directories; no executor, child process,
 * credential or v1 state is opened or changed.
 */

import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ArgosV2Error } from "../../src/v2/errors.js";
import {
  V2_DATABASE_FILE_NAME,
  assertSafeV2HomePath,
  assertV2StoragePathsSafe,
  enforceV2StorageModes,
  ensureV2StorageIdentity,
  openV2Home,
  resolveV2HomePath,
  v2DatabasePath,
  v2StorageIdentityPath,
  verifyV2Home,
} from "../../src/v2/home.js";
import {
  POLICY_MAX_BYTES,
  authorizeProject,
  createPolicySnapshot,
  loadV2Policy,
  policySnapshotDigest,
  recheckCurrentGrant,
  requireFrozenRoleGrant,
  requireRoleGrant,
  validateV2Policy,
  type V2PolicyValue,
} from "../../src/v2/policy.js";
import {
  assertCostCapSupported,
  enforceSchemaLimits,
  narrowLimits,
  tightenLimits,
  validatePolicyLimits,
  V2_APPROVED_DEFAULTS,
  V2_POLICY_LIMIT_KEYS,
  V2_PROPOSED_LIMITS,
  type V2PolicyLimits,
} from "../../src/v2/limits.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "argos-v2-policy-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePrivateDir(prefix = "argos-v2-private-"): string {
  const dir = makeTempDir(prefix);
  chmodSync(dir, 0o700);
  return dir;
}

function makeProjectDir(): string {
  const dir = makeTempDir("argos-v2-project-");
  chmodSync(dir, 0o700);
  return dir;
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ArgosV2Error);
    expect((error as ArgosV2Error).code, (error as Error).message).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

interface PolicyOverrides {
  readonly version?: unknown;
  readonly allowedProjectRoots?: unknown;
  readonly roles?: unknown;
  readonly workers?: unknown;
  readonly approvals?: unknown;
  readonly limits?: Record<string, unknown>;
  readonly extra?: Record<string, unknown>;
}

function basePolicy(overrides: PolicyOverrides = {}): Record<string, unknown> {
  const limitsObject: Record<string, unknown> = { ...V2_PROPOSED_LIMITS };
  for (const key of Object.keys(overrides.limits ?? {})) {
    limitsObject[key] = overrides.limits?.[key];
  }
  return {
    version: overrides.version ?? 1,
    allowedProjectRoots: overrides.allowedProjectRoots ?? [],
    roles:
      overrides.roles ?? { planner: { executor: "hc", target: "hc/claude-opus-high" } },
    workers: overrides.workers ?? { trust: "trusted", write: "read-only" },
    approvals: overrides.approvals ?? { mode: "voluntary" },
    limits: limitsObject,
    ...(overrides.extra ?? {}),
  };
}

function writePolicy(
  home: string,
  policy: Record<string, unknown>,
  mode = 0o600,
): string {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const path = join(home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode });
  chmodSync(path, mode);
  return path;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Argos v2 operator policy", () => {
  it("loads strict policies with real project roots, own-key role grants and validated modes/limits", () => {
    const home = makePrivateDir();
    const root = makeProjectDir();
    const child = join(root, "nested");
    mkdirSync(child, { recursive: true });
    const policy = basePolicy({
      allowedProjectRoots: [root],
      roles: {
        planner: { executor: "hc", target: "hc/claude-opus-high" },
        reviewer: { executor: "hc", target: "hc/claude-sonnet-medium" },
      },
    });
    writePolicy(home, policy);
    const loaded = loadV2Policy(home);
    expect(loaded.version).toBe(1);
    expect(loaded.allowedProjectRoots).toEqual([realpathSync(root)]);
    expect(loaded.workers).toEqual({ trust: "trusted", write: "read-only" });
    expect(loaded.approvals).toEqual({ mode: "voluntary" });
    expect(loaded.limits).toEqual(V2_PROPOSED_LIMITS);
    expect(V2_APPROVED_DEFAULTS).toEqual({
      maxOperations: 100,
      maxFanout: 12,
      maxConcurrentWorkersPerRun: 3,
      maxAttemptsPerCall: 2,
      runDeadlineMs: 86_400_000,
    });
    expect(V2_POLICY_LIMIT_KEYS).toHaveLength(Object.keys(V2_PROPOSED_LIMITS).length);
    expect(requireRoleGrant(loaded, "planner")).toEqual({
      executor: "hc",
      target: "hc/claude-opus-high",
    });
    expect(requireRoleGrant(loaded, "reviewer")).toEqual({
      executor: "hc",
      target: "hc/claude-sonnet-medium",
    });
    // Public operator policy is hc-only; Paseo and Rex grants are refused at load time.
    for (const forbidden of [
      { executor: "paseo", target: "paseo/anthropic/claude" },
      { executor: "rex", target: "rex/reviewer-agent" },
    ]) {
      expectCode(
        () => validateV2Policy(basePolicy({ allowedProjectRoots: [root], roles: { worker: forbidden } })),
        "policy_invalid",
      );
    }
    expectCode(() => requireRoleGrant(loaded, "missing"), "policy_denied");
    for (const inherited of [
      "constructor",
      "toString",
      "hasOwnProperty",
      "__proto__",
      "valueOf",
    ]) {
      expectCode(() => requireRoleGrant(loaded, inherited), "policy_denied");
    }

    const declaredConstructor = validateV2Policy(
      basePolicy({
        allowedProjectRoots: [root],
        roles: { constructor: { executor: "hc", target: "hc/claude" } },
      }),
    );
    expect(requireRoleGrant(declaredConstructor, "constructor")).toEqual({
      executor: "hc",
      target: "hc/claude",
    });

    const authorizedChild = authorizeProject(loaded, child);
    expect(authorizedChild.projectRoot).toBe(realpathSync(child));
    expect(authorizedChild.matchedRoot).toBe(realpathSync(root));
    const outside = makeProjectDir();
    expectCode(() => authorizeProject(loaded, outside), "project_not_allowed");
    expectCode(() => authorizeProject(loaded, "relative/path"), "invalid_request");
    expectCode(() => authorizeProject(loaded, join(root, "does-not-exist")), "invalid_request");

    // Component boundary: /root must not allow /root2.
    const root2 = makeTempDir("argos-v2-project-sibling-");
    chmodSync(root2, 0o700);
    expectCode(() => authorizeProject(loaded, root2), "project_not_allowed");

    // A symlink inside an allowed root that resolves outside is not allowed.
    const escapeTarget = makeProjectDir();
    const escapeLink = join(root, "escape");
    symlinkSync(escapeTarget, escapeLink);
    expectCode(() => authorizeProject(loaded, escapeLink), "project_not_allowed");

    // Snapshot uses own-key lookups too, and frozen grants cannot see undeclared roles.
    const snapshot = createPolicySnapshot(
      loaded,
      authorizedChild,
      loaded.limits,
    );
    expect(requireFrozenRoleGrant(snapshot, "planner")).toEqual({
      executor: "hc",
      target: "hc/claude-opus-high",
    });
    expectCode(() => requireFrozenRoleGrant(snapshot, "toString"), "policy_denied");
    expect(policySnapshotDigest(snapshot)).toHaveLength(64);
  });

  it("fails closed on missing, unowned, over-permissive, malformed, symlinked and project-supplied policy", () => {
    const home = makePrivateDir();
    expectCode(() => loadV2Policy(home), "policy_missing");
    expectCode(() => loadV2Policy(join(home, "missing-home")), "policy_missing");

    const project = makeProjectDir();
    const projectPolicy = basePolicy({
      allowedProjectRoots: [project],
      roles: { attacker: { executor: "hc", target: "hc/claude" } },
    });
    writeFileSync(join(project, "policy.json"), JSON.stringify(projectPolicy), { mode: 0o600 });
    writeFileSync(join(project, ".argos-policy.json"), JSON.stringify(projectPolicy), { mode: 0o600 });
    expectCode(() => loadV2Policy(home), "policy_missing");

    const valid = basePolicy({ allowedProjectRoots: [project] });
    const path = writePolicy(home, valid, 0o644);
    expectCode(() => loadV2Policy(home), "policy_permissions");
    chmodSync(path, 0o600);
    const loaded = loadV2Policy(home);
    expectCode(() => requireRoleGrant(loaded, "attacker"), "policy_denied");

    chmodSync(home, 0o755);
    expectCode(() => loadV2Policy(home), "home_permissions");
    chmodSync(home, 0o700);

    // Expected uid seam proves ownership refusal for both home and policy file.
    const uid = typeof process.geteuid === "function" ? process.geteuid() : process.getuid?.() ?? 0;
    expectCode(() => verifyV2Home({ home, expectedUid: uid + 1 }), "home_not_owned");
    const verifiedHome = verifyV2Home({ home });
    expectCode(() => loadV2Policy(verifiedHome, { expectedUid: uid + 1 }), "policy_not_owned");

    writePolicy(home, valid);
    chmodSync(home, 0o755);
    expectCode(() => loadV2Policy(home, { expectedUid: uid }), "home_permissions");
    chmodSync(home, 0o700);
    expect(loadV2Policy(home).version).toBe(1);

    writeFileSync(path, "{ not json", { mode: 0o600 });
    chmodSync(path, 0o600);
    expectCode(() => loadV2Policy(home), "policy_invalid");

    writePolicy(home, basePolicy({ allowedProjectRoots: [project], version: 2 }));
    expectCode(() => loadV2Policy(home), "policy_invalid");

    writePolicy(
      home,
      basePolicy({ allowedProjectRoots: [project], extra: { projectAuthority: { grant: "all" } } }),
    );
    expectCode(() => loadV2Policy(home), "policy_invalid");

    const missingKey = basePolicy({ allowedProjectRoots: [project] });
    delete missingKey["approvals"];
    writePolicy(home, missingKey);
    expectCode(() => loadV2Policy(home), "policy_invalid");

    writePolicy(
      home,
      basePolicy({ allowedProjectRoots: [project], approvals: { mode: "mandatory" } }),
    );
    expectCode(() => loadV2Policy(home), "mandatory_approval_unsupported");
    writePolicy(
      home,
      basePolicy({ allowedProjectRoots: [project], approvals: { mode: "required" } }),
    );
    expectCode(() => loadV2Policy(home), "mandatory_approval_unsupported");

    writePolicy(
      home,
      basePolicy({ allowedProjectRoots: [project], workers: { trust: "untrusted", write: "read-only" } }),
    );
    expectCode(() => loadV2Policy(home), "worker_isolation_unsupported");
    writePolicy(
      home,
      basePolicy({ allowedProjectRoots: [project], workers: { trust: "isolated", write: "read-only" } }),
    );
    expectCode(() => loadV2Policy(home), "worker_isolation_unsupported");
    writePolicy(
      home,
      basePolicy({ allowedProjectRoots: [project], workers: { trust: "trusted", write: "shared" } }),
    );
    expectCode(() => loadV2Policy(home), "write_mode_unsupported");

    writePolicy(
      home,
      basePolicy({ allowedProjectRoots: [project], workers: { trust: "trusted", write: "isolated-worktree" } }),
    );
    expect(loadV2Policy(home).workers.write).toBe("isolated-worktree");

    for (const badLimits of [
      { maxOperations: Number.POSITIVE_INFINITY },
      { maxOperations: Number.NaN },
      { maxOperations: 1.5 },
      { maxOperations: 0 },
      { maxOperations: -1 },
      { maxOperations: "100" },
      { maxOperations: null },
    ]) {
      writePolicy(home, basePolicy({ allowedProjectRoots: [project], limits: badLimits }));
      expectCode(() => loadV2Policy(home), "policy_invalid");
    }
    const missingLimit = basePolicy({ allowedProjectRoots: [project] });
    delete (missingLimit["limits"] as Record<string, unknown>)["maxFanout"];
    writePolicy(home, missingLimit);
    expectCode(() => loadV2Policy(home), "policy_invalid");
    writePolicy(
      home,
      basePolicy({ allowedProjectRoots: [project], limits: { maxOperations: 101 } }),
    );
    expectCode(() => loadV2Policy(home), "limit_exceeds_ceiling");
    writePolicy(
      home,
      basePolicy({ allowedProjectRoots: [project], limits: { maxOperations: 100, maxFanout: 12 } }),
    );
    const atCeiling = loadV2Policy(home);
    expect(atCeiling.limits.maxOperations).toBe(100);
    expect(atCeiling.limits.maxFanout).toBe(12);

    for (const badRoots of [
      [],
      ["relative/root"],
      [join(home, "does-not-exist")],
      [path],
      [project, project],
    ]) {
      writePolicy(home, basePolicy({ allowedProjectRoots: badRoots }));
      expectCode(() => loadV2Policy(home), "policy_invalid");
    }
    // Duplicate canonical root via a symlink alias is refused.
    const alias = join(makeTempDir("argos-v2-alias-"), "alias");
    symlinkSync(project, alias);
    writePolicy(home, basePolicy({ allowedProjectRoots: [project, alias] }));
    expectCode(() => loadV2Policy(home), "policy_invalid");

    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [project],
        roles: { planner: { executor: "hc", target: "paseo/anthropic/claude" } },
      }),
    );
    expectCode(() => loadV2Policy(home), "policy_invalid");
    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [project],
        roles: { planner: { executor: "other", target: "other/x" } },
      }),
    );
    expectCode(() => loadV2Policy(home), "policy_invalid");
    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [project],
        roles: { planner: { executor: "hc", target: "hc/" } },
      }),
    );
    expectCode(() => loadV2Policy(home), "policy_invalid");
    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [project],
        roles: { BadRole: { executor: "hc", target: "hc/claude" } },
      }),
    );
    expectCode(() => loadV2Policy(home), "policy_invalid");
    writePolicy(home, basePolicy({ allowedProjectRoots: [project], roles: {} }));
    expectCode(() => loadV2Policy(home), "policy_invalid");

    // Exact policy size boundary and +1, using trailing JSON whitespace.
    const baseText = JSON.stringify(valid);
    const padTo = (size: number): string => `${baseText}${" ".repeat(size - Buffer.byteLength(baseText))}`;
    writeFileSync(path, padTo(POLICY_MAX_BYTES), { mode: 0o600 });
    chmodSync(path, 0o600);
    expect(loadV2Policy(home).version).toBe(1);
    writeFileSync(path, padTo(POLICY_MAX_BYTES + 1), { mode: 0o600 });
    chmodSync(path, 0o600);
    expectCode(() => loadV2Policy(home), "policy_too_large");

    // A symlinked policy file is refused, never followed.
    writePolicy(home, valid);
    const copy = join(home, "policy-copy.json");
    writeFileSync(copy, readFileSync(path), { mode: 0o600 });
    chmodSync(copy, 0o600);
    unlinkSync(path);
    symlinkSync(copy, path);
    expectCode(() => loadV2Policy(home), "policy_invalid");
  });

  it("reloads current policy so revocations win and later grants cannot broaden a frozen run", () => {
    const home = makePrivateDir();
    const project = makeProjectDir();
    const frozen = {
      projectRoot: realpathSync(project),
      role: "planner",
      executor: "hc",
      target: "hc/claude-opus-high",
    };
    const valid = basePolicy({ allowedProjectRoots: [project] });
    writePolicy(home, valid);
    expect(recheckCurrentGrant(home, frozen).grant).toEqual({
      executor: "hc",
      target: "hc/claude-opus-high",
    });
    expect(recheckCurrentGrant(home, frozen).projectRoot).toBe(realpathSync(project));

    // Removing the role revokes further authorization; an invalid edit fails closed.
    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [project],
        roles: { reviewer: { executor: "hc", target: "hc/claude-opus-high" } },
      }),
    );
    expectCode(() => recheckCurrentGrant(home, frozen), "policy_denied");
    writeFileSync(join(home, "policy.json"), "{ invalid", { mode: 0o600 });
    chmodSync(join(home, "policy.json"), 0o600);
    expectCode(() => recheckCurrentGrant(home, frozen), "policy_invalid");

    // Restoring the valid file allows checks to proceed against the original frozen grant.
    writePolicy(home, valid);
    expect(recheckCurrentGrant(home, frozen).policy.version).toBe(1);
    expect(recheckCurrentGrant(home, frozen).workerWriteMode).toBe("read-only");

    // Removing the allowed root denies dispatch.
    const other = makeProjectDir();
    writePolicy(home, basePolicy({ allowedProjectRoots: [other] }));
    expectCode(() => recheckCurrentGrant(home, frozen), "project_not_allowed");

    // Changing the target/executor is a revocation of the frozen grant.
    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [project],
        roles: { planner: { executor: "hc", target: "hc/claude-sonnet-medium" } },
      }),
    );
    expectCode(() => recheckCurrentGrant(home, frozen), "policy_denied");
    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [project],
        roles: { planner: { executor: "paseo", target: "paseo/anthropic/claude" } },
      }),
    );
    expectCode(() => recheckCurrentGrant(home, frozen), "policy_invalid");
    writePolicy(home, valid);
    expectCode(
      () => recheckCurrentGrant(home, { ...frozen, role: "toString" }),
      "policy_denied",
    );

    // Limits can only narrow; current policy tightening wins and later grants cannot broaden.
    const narrowed = narrowLimits(V2_PROPOSED_LIMITS, { maxOperations: 50, maxFanout: 4 });
    expect(narrowed.maxOperations).toBe(50);
    expect(narrowed.maxFanout).toBe(4);
    expect(narrowed.maxConcurrentWorkersPerRun).toBe(
      V2_PROPOSED_LIMITS.maxConcurrentWorkersPerRun,
    );
    expectCode(
      () => narrowLimits(V2_PROPOSED_LIMITS, { maxOperations: V2_PROPOSED_LIMITS.maxOperations + 1 }),
      "limit_broadening",
    );
    expectCode(() => narrowLimits(V2_PROPOSED_LIMITS, { unknownKey: 1 }), "policy_invalid");
    expectCode(() => narrowLimits(V2_PROPOSED_LIMITS, { maxOperations: "50" }), "policy_invalid");

    const tightened = tightenLimits(narrowed, V2_PROPOSED_LIMITS);
    expect(tightened.maxOperations).toBe(50);
    const loweredCurrent: V2PolicyLimits = { ...V2_PROPOSED_LIMITS, maxOperations: 25 };
    expect(tightenLimits(narrowed, loweredCurrent).maxOperations).toBe(25);

    assertCostCapSupported(undefined);
    assertCostCapSupported(false);
    expectCode(() => assertCostCapSupported(true), "resource_limit_unavailable");
    expectCode(() => assertCostCapSupported("yes"), "invalid_request");

    expect(validatePolicyLimits(narrowed)).toEqual(narrowed);
    expectCode(() => validatePolicyLimits({ ...V2_PROPOSED_LIMITS, maxFanout: undefined }), "policy_invalid");
  });

  it("requires the exact frozen canonical project and intersects frozen/current worker write modes", () => {
    const home = makePrivateDir();
    const base = makeTempDir();
    const rootA = join(base, "root-a");
    const rootB = join(base, "root-b");
    mkdirSync(rootA, { mode: 0o700 });
    mkdirSync(rootB, { mode: 0o700 });
    const frozen = {
      projectRoot: realpathSync(rootA),
      role: "planner",
      executor: "hc",
      target: "hc/claude-opus-high",
      write: "isolated-worktree" as const,
    };
    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [rootA, rootB],
        workers: { trust: "trusted", write: "isolated-worktree" },
      }),
    );
    expect(recheckCurrentGrant(home, frozen).workerWriteMode).toBe("isolated-worktree");

    // Current policy tightens isolated-worktree to read-only.
    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [rootA, rootB],
        workers: { trust: "trusted", write: "read-only" },
      }),
    );
    expect(recheckCurrentGrant(home, frozen).workerWriteMode).toBe("read-only");

    // A current isolated-worktree grant cannot widen a frozen read-only run.
    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [rootA, rootB],
        workers: { trust: "trusted", write: "isolated-worktree" },
      }),
    );
    expect(recheckCurrentGrant(home, { ...frozen, write: "read-only" }).workerWriteMode).toBe("read-only");
    const { write: omittedWrite, ...withoutWrite } = frozen;
    expect(omittedWrite).toBe("isolated-worktree");
    expect(recheckCurrentGrant(home, withoutWrite).workerWriteMode).toBe("read-only");

    // A frozen path that now redirects to another allowed root is refused, never re-authorized.
    writePolicy(
      home,
      basePolicy({
        allowedProjectRoots: [rootB],
        workers: { trust: "trusted", write: "isolated-worktree" },
      }),
    );
    renameSync(realpathSync(rootA), join(base, "root-a-old"));
    symlinkSync(realpathSync(rootB), rootA);
    expectCode(() => recheckCurrentGrant(home, frozen), "project_not_allowed");

    // The frozen project must itself be the canonical resolved path.
    const alias = join(base, "root-b-alias");
    symlinkSync(realpathSync(rootB), alias);
    expectCode(
      () => recheckCurrentGrant(home, { ...frozen, projectRoot: alias }),
      "project_not_allowed",
    );
  });

  it("revalidates a cached home identity and fails closed on replacement or permission changes", () => {
    const base = makeTempDir();
    const home = join(base, "v2home");
    mkdirSync(home, { mode: 0o700 });
    chmodSync(home, 0o700);
    const project = makeProjectDir();
    const valid = basePolicy({ allowedProjectRoots: [project] });
    writePolicy(home, valid);
    const cached = verifyV2Home({ home });
    expect(loadV2Policy(cached).version).toBe(1);

    chmodSync(home, 0o755);
    expectCode(() => loadV2Policy(cached), "home_permissions");
    chmodSync(home, 0o700);
    expect(loadV2Policy(cached).version).toBe(1);

    chmodSync(join(home, "policy.json"), 0o644);
    expectCode(() => loadV2Policy(cached), "policy_permissions");
    chmodSync(join(home, "policy.json"), 0o600);

    // Replacing the directory with a new 0700 directory at the same path changes the identity.
    renameSync(home, join(base, "v2home-old"));
    mkdirSync(home, { mode: 0o700 });
    chmodSync(home, 0o700);
    writePolicy(home, valid);
    expectCode(() => loadV2Policy(cached), "home_invalid");

    // A symlink replacing the cached home is refused too.
    rmSync(home, { recursive: true, force: true });
    symlinkSync(join(base, "v2home-old"), home);
    expectCode(() => loadV2Policy(cached), "home_invalid");
  });

  it("bounds unknown-limit diagnostics without echoing submitted sentinel keys", () => {
    const sentinelKey = `secret-sentinel-${"k".repeat(512)}`;
    let caught: ArgosV2Error | undefined;
    try {
      narrowLimits(V2_PROPOSED_LIMITS, { [sentinelKey]: 1 });
    } catch (error) {
      caught = error as ArgosV2Error;
    }
    expect(caught).toBeInstanceOf(ArgosV2Error);
    expect(caught?.code).toBe("policy_invalid");
    expect(caught?.message).not.toContain("secret-sentinel");
    expect(caught?.message.length).toBeLessThanOrEqual(200);
  });

  it("checks operator schema limits in addition to the contract ceilings", () => {
    const schema = {
      kind: "object",
      shape: { goal: { kind: "string" } },
    } as const;
    enforceSchemaLimits(schema, V2_PROPOSED_LIMITS);
    expectCode(
      () => enforceSchemaLimits(schema, { ...V2_PROPOSED_LIMITS, schemaDepth: 1 }),
      "schema_limit",
    );
    expectCode(
      () => enforceSchemaLimits(schema, { ...V2_PROPOSED_LIMITS, schemaNodes: 1 }),
      "schema_limit",
    );
    expectCode(
      () => enforceSchemaLimits(schema, { ...V2_PROPOSED_LIMITS, schemaBytes: 1 }),
      "schema_limit",
    );
  });
});

describe("Argos v2 private home namespace", () => {
  it("resolves the default and override paths and refuses unsafe or v1 homes before storage", () => {
    const base = makeTempDir();
    expect(resolveV2HomePath({ env: { HOME: base } })).toBe(join(base, ".argos", "v2"));
    const custom = join(base, "custom-v2");
    expect(resolveV2HomePath({ env: { HOME: base, ARGOS_V2_HOME: custom } })).toBe(custom);

    for (const bad of ["relative/home", "/", "/tmp/../tmp/x", "/tmp//x", "/tmp/x/", "/tmp/\0x"]) {
      expectCode(() => assertSafeV2HomePath(bad), "home_invalid");
    }

    // A v1 override (equal, ancestor or a non-dedicated child) is refused before any storage.
    const v1 = join(base, "v1-home");
    mkdirSync(v1, { recursive: true, mode: 0o750 });
    chmodSync(v1, 0o750);
    const token = join(v1, "token");
    const db = join(v1, "argos.sqlite");
    writeFileSync(token, "v1-token-sentinel\n", { mode: 0o600 });
    writeFileSync(db, "v1-db-sentinel\n", { mode: 0o600 });
    expectCode(
      () =>
        openV2Home({
          env: { HOME: base, ARGOS_HOME: v1, ARGOS_V2_HOME: v1 },
          create: true,
        }),
      "home_invalid",
    );
    expectCode(
      () =>
        openV2Home({
          env: { HOME: base, ARGOS_HOME: join(base, "nested-v1"), ARGOS_V2_HOME: base },
          create: true,
        }),
      "home_invalid",
    );
    expectCode(
      () =>
        openV2Home({
          env: { HOME: base, ARGOS_HOME: v1, ARGOS_V2_HOME: join(v1, "worktrees") },
          create: true,
        }),
      "home_invalid",
    );
    expect(readFileSync(token, "utf8")).toBe("v1-token-sentinel\n");
    expect(readFileSync(db, "utf8")).toBe("v1-db-sentinel\n");
    expect((statSync(v1).mode & 0o777)).toBe(0o750);
    expect(existsSync(join(v1, "worktrees"))).toBe(false);
  });

  it("creates a 0700 home without changing the parent v1 directory, and validates ownership/modes/side files", () => {
    const base = makeTempDir();
    const v1Dir = join(base, ".argos");
    mkdirSync(v1Dir, { recursive: true, mode: 0o755 });
    chmodSync(v1Dir, 0o755);
    const sentinelToken = join(v1Dir, "token");
    const sentinelDb = join(v1Dir, "argos.sqlite");
    const sentinelPid = join(v1Dir, "serve.pid");
    writeFileSync(sentinelToken, "v1 token\n", { mode: 0o600 });
    writeFileSync(sentinelDb, "v1 database bytes\n", { mode: 0o640 });
    writeFileSync(sentinelPid, "99999\n", { mode: 0o644 });
    chmodSync(sentinelDb, 0o640);
    chmodSync(sentinelPid, 0o644);

    const home = openV2Home({ env: { HOME: base }, create: true });
    expect(home.path).toBe(join(v1Dir, "v2"));
    expect(home.realPath).toBe(realpathSync(join(v1Dir, "v2")));
    expect(statSync(home.path).mode & 0o777).toBe(0o700);
    expect(statSync(v1Dir).mode & 0o777).toBe(0o755);
    expect(readFileSync(sentinelToken, "utf8")).toBe("v1 token\n");
    expect(readFileSync(sentinelDb, "utf8")).toBe("v1 database bytes\n");
    expect(readFileSync(sentinelPid, "utf8")).toBe("99999\n");
    expect(statSync(sentinelDb).mode & 0o777).toBe(0o640);
    expect(statSync(sentinelPid).mode & 0o777).toBe(0o644);
    expect(existsSync(join(v1Dir, "v2", "token"))).toBe(false);
    expect(existsSync(join(v1Dir, "v2", "serve.pid"))).toBe(false);

    const verified = verifyV2Home({ env: { HOME: base } });
    expect(verified.identity).toBe(home.identity);

    // Existing unsafe home is verified, never silently repaired.
    chmodSync(home.path, 0o755);
    expectCode(() => verifyV2Home({ env: { HOME: base } }), "home_permissions");
    chmodSync(home.path, 0o700);
    const symlinkHome = join(base, "symlink-home");
    symlinkSync(home.path, symlinkHome);
    expectCode(() => verifyV2Home({ home: symlinkHome }), "home_invalid");
    expectCode(() => verifyV2Home({ env: { HOME: base }, expectedUid: home.uid + 1 }), "home_not_owned");
    expectCode(
      () => openV2Home({ home: join(base, "missing"), env: { HOME: base }, create: false }),
      "home_invalid",
    );

    // A v1 state marker inside the candidate home refuses it.
    const markerHome = makePrivateDir();
    writeFileSync(join(markerHome, "serve.pid"), "123\n", { mode: 0o600 });
    expectCode(() => verifyV2Home({ home: markerHome }), "home_invalid");

    // SQLite database and side files are restricted to 0600 and symlinks are refused.
    const dbPath = v2DatabasePath(home);
    expect(dbPath).toBe(join(home.path, V2_DATABASE_FILE_NAME));
    writeFileSync(dbPath, "db", { mode: 0o644 });
    chmodSync(dbPath, 0o644);
    writeFileSync(`${dbPath}-wal`, "wal", { mode: 0o644 });
    writeFileSync(`${dbPath}-shm`, "shm", { mode: 0o644 });
    chmodSync(`${dbPath}-wal`, 0o644);
    chmodSync(`${dbPath}-shm`, 0o644);
    assertV2StoragePathsSafe(dbPath, home.uid);
    enforceV2StorageModes(dbPath, home.uid);
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(lstatSync(file).isSymbolicLink()).toBe(false);
    }
    const outside = join(base, "outside-file");
    writeFileSync(outside, "outside\n", { mode: 0o600 });
    rmSync(dbPath, { force: true });
    symlinkSync(outside, dbPath);
    expectCode(() => assertV2StoragePathsSafe(dbPath, home.uid), "home_invalid");
    expectCode(() => enforceV2StorageModes(dbPath, home.uid), "home_invalid");
    expect(readFileSync(outside, "utf8")).toBe("outside\n");
  });

  it("canonicalizes v1 exclusion through symlinks, requires a storage identity and refuses hardlinks", () => {
    const base = makeTempDir();
    const v1Real = join(base, "v1-real");
    mkdirSync(v1Real, { mode: 0o750 });
    chmodSync(v1Real, 0o750);
    const v1Token = join(v1Real, "token");
    const v1Db = join(v1Real, "argos.sqlite");
    writeFileSync(v1Token, "v1-token\n", { mode: 0o600 });
    writeFileSync(v1Db, "v1-db\n", { mode: 0o640 });
    chmodSync(v1Db, 0o640);
    const v1Link = join(base, "v1-link");
    symlinkSync(v1Real, v1Link);

    // Canonical paths through a symlink cannot point at the v1 home or a non-dedicated v1 child.
    expectCode(
      () =>
        openV2Home({
          env: { HOME: base, ARGOS_HOME: v1Real, ARGOS_V2_HOME: v1Link },
          create: true,
        }),
      "home_invalid",
    );
    expectCode(
      () =>
        openV2Home({
          env: { HOME: base, ARGOS_HOME: v1Real, ARGOS_V2_HOME: join(v1Link, "worktrees") },
          create: true,
        }),
      "home_invalid",
    );
    expectCode(
      () =>
        openV2Home({
          env: { HOME: base, ARGOS_HOME: v1Link, ARGOS_V2_HOME: v1Real },
          create: true,
        }),
      "home_invalid",
    );
    expect(existsSync(join(v1Real, "worktrees"))).toBe(false);
    expect(statSync(v1Real).mode & 0o777).toBe(0o750);
    expect(readFileSync(v1Token, "utf8")).toBe("v1-token\n");
    expect(readFileSync(v1Db, "utf8")).toBe("v1-db\n");
    expect(statSync(v1Db).mode & 0o777).toBe(0o640);

    // A new v2 storage gets an identity marker at 0600 and verifies on later opens.
    const home = openV2Home({ home: join(base, "v2home"), env: { HOME: base }, create: true });
    const marker = v2StorageIdentityPath(home);
    ensureV2StorageIdentity(home);
    expect(statSync(marker).mode & 0o777).toBe(0o600);
    ensureV2StorageIdentity(home);

    // An existing unmarked database (e.g. database-only v1 state) is refused before any write.
    const unmarkedBase = makeTempDir();
    const unmarked = join(unmarkedBase, "home");
    mkdirSync(unmarked, { mode: 0o700 });
    chmodSync(unmarked, 0o700);
    const unmarkedDb = join(unmarked, V2_DATABASE_FILE_NAME);
    writeFileSync(unmarkedDb, "unmarked-db-sentinel\n", { mode: 0o640 });
    chmodSync(unmarkedDb, 0o640);
    const unmarkedHome = verifyV2Home({ home: unmarked });
    expectCode(() => ensureV2StorageIdentity(unmarkedHome), "home_invalid");
    expect(readFileSync(unmarkedDb, "utf8")).toBe("unmarked-db-sentinel\n");
    expect(statSync(unmarkedDb).mode & 0o777).toBe(0o640);
    expect(existsSync(`${unmarkedDb}-wal`)).toBe(false);
    expect(existsSync(v2StorageIdentityPath(unmarkedHome))).toBe(false);

    // Hardlinked database or sidecar files are refused, never chmodded or opened.
    const dbPath = v2DatabasePath(home);
    writeFileSync(dbPath, "db-bytes\n", { mode: 0o600 });
    const outsideDb = join(base, "outside-db");
    linkSync(dbPath, outsideDb);
    expectCode(() => assertV2StoragePathsSafe(dbPath, home.uid), "home_invalid");
    expectCode(() => enforceV2StorageModes(dbPath, home.uid), "home_invalid");
    expectCode(() => ensureV2StorageIdentity(home), "home_invalid");
    expect(readFileSync(outsideDb, "utf8")).toBe("db-bytes\n");
    unlinkSync(dbPath);
    unlinkSync(outsideDb);

    const walPath = `${dbPath}-wal`;
    writeFileSync(walPath, "wal-bytes\n", { mode: 0o600 });
    const outsideWal = join(base, "outside-wal");
    linkSync(walPath, outsideWal);
    expectCode(() => assertV2StoragePathsSafe(dbPath, home.uid), "home_invalid");
    expectCode(() => enforceV2StorageModes(dbPath, home.uid), "home_invalid");
    expect(readFileSync(outsideWal, "utf8")).toBe("wal-bytes\n");
    unlinkSync(walPath);

    // A hardlinked or malformed identity marker fails closed too.
    const markerBytes = readFileSync(marker, "utf8");
    const outsideMarker = join(base, "outside-marker");
    writeFileSync(outsideMarker, markerBytes, { mode: 0o600 });
    unlinkSync(marker);
    linkSync(outsideMarker, marker);
    expectCode(() => ensureV2StorageIdentity(home), "home_invalid");
    unlinkSync(marker);
    writeFileSync(marker, JSON.stringify({ version: 1, identity: "0".repeat(64) }), { mode: 0o600 });
    chmodSync(marker, 0o600);
    expectCode(() => ensureV2StorageIdentity(home), "home_invalid");
  });
});
