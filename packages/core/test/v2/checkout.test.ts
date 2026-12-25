/**
 * Phase 3 writable-workers unit/fixture tests (process-free).
 *
 * Covers the bounded checkout resolver classifications (aliases, nested cwd, distinct linked
 * worktrees, proven non-Git, lookup failures), fixed trusted Git argv/environment invariants,
 * versioned private records, host dispatch revalidation and non-Git writer denial, legacy live
 * owner mapping/barrier/fail-closed rebuild. No real Git process, socket, network, real home or
 * external executor is used; Git metadata outcomes are injected via the explicit in-process seam.
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import { PINNED_COMPILER_VERSION, PINNED_SDK_VERSION } from "../../src/v2/evaluator/compiler.js";
import { createArtifactEnvelope } from "../../src/v2/evaluator/artifact.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { V2Host, type V2HostOptions } from "../../src/v2/durable/host.js";
import type { V2EvaluateRequest, V2EvaluateResult, V2WorkflowEvaluator } from "../../src/v2/durable/root.js";
import type { ReplayConsumedEntry, ReplayOutcome } from "../../src/v2/evaluator/bridge.js";
import {
  CapacityDoc,
  HistoryDocumentFamily,
  RunDocumentFamily,
} from "../../src/v2/durable/documents.js";
import {
  CHECKOUT_GIT_ARGS,
  CHECKOUT_IDENTITY_VERSION,
  checkoutIdentityError,
  resolveCheckoutIdentity,
  type CheckoutIdentitySnapshot,
  type CheckoutResolution,
  type CheckoutResolver,
} from "../../src/v2/platform/checkout.js";
import { SANITIZED_HOST_ENV, type SanitizedHostCommandOptions, type SyncCommandResult } from "../../src/v2/platform/helper.js";
import { mapLegacyCheckoutOwner, sameCheckoutIdentity } from "../../src/v2/durable/checkout.js";
import type {
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
  WorkerHandle,
} from "../../src/v2/adapters/port.js";
import type { WorkerWriteMode } from "../../src/v2/policy.js";

const NOW = 1_700_000_000_000;
const SOURCE = "export default {};\n";
const INPUT_SCHEMA = { kind: "object" as const, shape: {} };
const OUTPUT_SCHEMA = { kind: "string" as const };
const VERSIONS = {
  sdk: PINNED_SDK_VERSION,
  compiler: PINNED_COMPILER_VERSION,
  runtime: process.version,
};

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

afterEach(async () => {
  for (const host of [...openHosts]) {
    openHosts.delete(host);
    try {
      await host.close();
    } catch {
      // A failed assertion may leave the host open; the temp tree is removed below.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempBase(prefix = "argos-v2-ck-"): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(base);
  chmodSync(base, 0o700);
  return base;
}

function makeDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function expectCode(fn: () => unknown, code: string): ArgosV2Error {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof ArgosV2Error)) {
    throw new Error(`expected ArgosV2Error ${code}, got ${String(thrown)}`);
  }
  expect(thrown.code, thrown.message).toBe(code);
  return thrown;
}

async function expectReject(promise: Promise<unknown>, code: string): Promise<ArgosV2Error> {
  let thrown: unknown;
  try {
    await promise;
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof ArgosV2Error)) {
    throw new Error(`expected ArgosV2Error ${code}, got ${String(thrown)}`);
  }
  expect(thrown.code, thrown.message).toBe(code);
  return thrown;
}

function defaultRootIdFor(key: string): string {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `2:${String(hash >>> 0)}`;
}

function gitIdentity(
  projectRoot: string,
  key: string,
  ids: {
    readonly projectId?: string;
    readonly rootId?: string;
    readonly gitDir?: string;
    readonly gitDirId?: string;
  } = {},
): CheckoutIdentitySnapshot {
  return {
    version: CHECKOUT_IDENTITY_VERSION,
    kind: "git-worktree",
    key,
    projectId: ids.projectId ?? `1:${projectRoot.length}`,
    rootId: ids.rootId ?? defaultRootIdFor(key),
    gitDir: ids.gitDir ?? `${key}/.git`,
    gitDirId: ids.gitDirId ?? "3:3",
  };
}

function nonGitIdentity(projectRoot: string): CheckoutIdentitySnapshot {
  return {
    version: CHECKOUT_IDENTITY_VERSION,
    kind: "non-git",
    key: projectRoot,
    projectId: "4:4",
    rootId: "4:4",
  };
}

function okResolver(identityFor: (projectRoot: string) => CheckoutIdentitySnapshot): CheckoutResolver {
  return (projectRoot) => ({ ok: true, identity: identityFor(projectRoot) });
}

function fakeGitRunner(
  respond: (options: SanitizedHostCommandOptions) => SyncCommandResult,
): { readonly runner: (options: SanitizedHostCommandOptions) => SyncCommandResult; readonly calls: SanitizedHostCommandOptions[] } {
  const calls: SanitizedHostCommandOptions[] = [];
  return {
    calls,
    runner: (options) => {
      calls.push(options);
      return respond(options);
    },
  };
}

function gitStdout(top: string, gitDir: string, inside = "true", bare = "false"): string {
  return `${top}\n${inside}\n${bare}\n${gitDir}\n`;
}

function gitOk(stdout: string): SyncCommandResult {
  return { status: 0, signal: null, stdout, stderr: "" };
}

function gitFail(status = 128, stderr = ""): SyncCommandResult {
  return { status, signal: null, stdout: "", stderr };
}

function makeGitLikeFixture() {
  const base = makeTempBase();
  const repo = makeDir(join(base, "repo"));
  makeDir(join(repo, ".git"));
  const sub = makeDir(join(repo, "sub"));
  const alias = join(base, "alias");
  symlinkSync(repo, alias, "dir");
  const linkedA = makeDir(join(base, "linked-a"));
  writeFileSync(join(linkedA, ".git"), `gitdir: ${join(base, "gitdir-a")}\n`, { mode: 0o600 });
  const linkedAGitDir = makeDir(join(base, "gitdir-a"));
  const linkedB = makeDir(join(base, "linked-b"));
  writeFileSync(join(linkedB, ".git"), `gitdir: ${join(base, "gitdir-b")}\n`, { mode: 0o600 });
  const linkedBGitDir = makeDir(join(base, "gitdir-b"));
  const outputs = new Map<string, string>([
    [repo, gitStdout(repo, join(repo, ".git"))],
    [sub, gitStdout(repo, join(repo, ".git"))],
    [linkedA, gitStdout(linkedA, linkedAGitDir)],
    [linkedB, gitStdout(linkedB, linkedBGitDir)],
  ]);
  return { base, repo, sub, alias, linkedA, linkedB, linkedAGitDir, linkedBGitDir, outputs };
}

describe("checkout resolver and trusted process boundary", () => {
  it("keeps fixed trusted argv and a sanitized environment without inherited Git overrides", () => {
    expect(CHECKOUT_IDENTITY_VERSION).toBe(1);
    expect(CHECKOUT_GIT_ARGS).toEqual([
      "--no-optional-locks",
      "rev-parse",
      "--show-toplevel",
      "--is-inside-work-tree",
      "--is-bare-repository",
      "--absolute-git-dir",
    ]);
    for (const forbidden of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_OBJECT_DIRECTORY",
      "GIT_INDEX_FILE",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_COUNT",
    ]) {
      expect(SANITIZED_HOST_ENV[forbidden], forbidden).toBeUndefined();
    }
    expect(SANITIZED_HOST_ENV["PATH"]).toBe("/usr/bin:/bin");
    expect(SANITIZED_HOST_ENV["GIT_CONFIG_NOSYSTEM"]).toBe("1");
    expect(SANITIZED_HOST_ENV["GIT_ATTR_NOSYSTEM"]).toBe("1");
    expect(SANITIZED_HOST_ENV["GIT_OPTIONAL_LOCKS"]).toBe("0");
    expect(SANITIZED_HOST_ENV["GIT_TERMINAL_PROMPT"]).toBe("0");
  });

  it("resolves proven non-Git without calling Git and preserves the canonical project key", () => {
    const base = makeTempBase();
    const plain = makeDir(join(base, "plain"));
    const plainSub = makeDir(join(plain, "nested"));
    const alias = join(base, "plain-alias");
    symlinkSync(plain, alias, "dir");
    const { runner, calls } = fakeGitRunner(() => gitFail());
    const options = { commandRunner: runner };
    const direct = resolveCheckoutIdentity(plain, options);
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(direct.identity).toMatchObject({
      version: 1,
      kind: "non-git",
      key: plain,
    });
    expect(direct.identity.gitDir).toBeUndefined();
    expect(direct.identity.projectId).toBe(direct.identity.rootId);
    const nested = resolveCheckoutIdentity(plainSub, options);
    expect(nested.ok).toBe(true);
    if (!nested.ok) return;
    expect(nested.identity.kind).toBe("non-git");
    expect(nested.identity.key).toBe(plainSub);
    const viaAlias = resolveCheckoutIdentity(alias, options);
    expect(viaAlias).toEqual(direct);
    expect(calls).toEqual([]);
  });

  it("canonicalizes aliases/nested cwds onto one worktree key and keeps distinct linked worktrees separate", () => {
    const fixture = makeGitLikeFixture();
    const { runner, calls } = fakeGitRunner((options) => {
      const output = fixture.outputs.get(options.cwd ?? "");
      return output === undefined ? gitFail(128, "fatal: not a git repository") : gitOk(output);
    });
    const resolve = (path: string) =>
      resolveCheckoutIdentity(path, { commandRunner: runner, gitCandidates: ["/usr/bin/git"] });

    const repo = resolve(fixture.repo);
    const sub = resolve(fixture.sub);
    const alias = resolve(fixture.alias);
    const linkedA = resolve(fixture.linkedA);
    const linkedB = resolve(fixture.linkedB);
    const nonGitPlain = makeDir(join(fixture.base, "plain"));
    const plain = resolve(nonGitPlain);

    for (const result of [repo, sub, alias, linkedA, linkedB, plain]) expect(result.ok).toBe(true);
    if (!repo.ok || !sub.ok || !alias.ok || !linkedA.ok || !linkedB.ok || !plain.ok) return;
    expect(repo.identity).toMatchObject({
      version: 1,
      kind: "git-worktree",
      key: fixture.repo,
      gitDir: join(fixture.repo, ".git"),
    });
    expect(sub.identity.key).toBe(fixture.repo);
    expect(sub.identity.gitDir).toBe(join(fixture.repo, ".git"));
    expect(alias.identity).toEqual(repo.identity);
    expect(plain.identity.kind).toBe("non-git");
    expect(plain.identity.key).toBe(nonGitPlain);

    expect(linkedA.identity.kind).toBe("git-worktree");
    expect(linkedB.identity.kind).toBe("git-worktree");
    expect(linkedA.identity.key).toBe(fixture.linkedA);
    expect(linkedB.identity.key).toBe(fixture.linkedB);
    expect(linkedA.identity.key).not.toBe(repo.identity.key);
    expect(linkedB.identity.key).not.toBe(linkedA.identity.key);
    expect(linkedA.identity.gitDir).toBe(fixture.linkedAGitDir);
    expect(linkedB.identity.gitDir).toBe(fixture.linkedBGitDir);
    expect(linkedA.identity.gitDir).not.toBe(repo.identity.gitDir);

    expect(calls.length).toBe(5);
    for (const call of calls) {
      expect(call.command).toBe("/usr/bin/git");
      expect(call.args).toEqual([...CHECKOUT_GIT_ARGS]);
      expect(call.timeoutMs).toBeGreaterThan(0);
      expect(call.maxBuffer).toBeGreaterThan(0);
    }
  });

  it("distinguishes missing tooling, dubious ownership, malformed metadata, permission and ambiguous failures", () => {
    const base = makeTempBase();
    const repo = makeDir(join(base, "repo"));
    makeDir(join(repo, ".git"));
    const withRunner = (result: SyncCommandResult | (() => never)) =>
      resolveCheckoutIdentity(repo, {
        commandRunner: typeof result === "function" ? result : () => result,
        gitCandidates: ["/usr/bin/git"],
      });

    const missing = resolveCheckoutIdentity(repo, { gitCandidates: [] });
    expect(missing).toMatchObject({ ok: false, code: "missing_tooling" });
    const missingPath = resolveCheckoutIdentity(repo, { gitCandidates: ["/definitely/missing/git"] });
    expect(missingPath).toMatchObject({ ok: false, code: "missing_tooling" });

    const dubious = withRunner(gitFail(128, "fatal: detected dubious ownership in repository at '/secret/private/repo'"));
    expect(dubious).toMatchObject({ ok: false, code: "dubious_ownership" });
    if (!dubious.ok) expect(dubious.message).not.toContain("/secret/private/repo");

    const malformed = withRunner(gitFail(128, "fatal: invalid gitfile format: /secret/private/.git"));
    expect(malformed).toMatchObject({ ok: false, code: "malformed_metadata" });
    if (!malformed.ok) expect(malformed.message).not.toContain("/secret/private");

    const permission = withRunner(gitFail(128, "fatal: cannot open '/secret/private/.git/HEAD': Permission denied"));
    expect(permission).toMatchObject({ ok: false, code: "permission_denied" });
    if (!permission.ok) expect(permission.message).not.toContain("/secret/private");

    const timeout = withRunner({ status: null, signal: null, stdout: "", stderr: "", errorCode: "ETIMEDOUT" });
    expect(timeout).toMatchObject({ ok: false, code: "ambiguous_lookup" });
    const unknown = withRunner(gitFail(128, "fatal: something unusual"));
    expect(unknown).toMatchObject({ ok: false, code: "ambiguous_lookup" });
    const malformedOutput = withRunner(gitOk("only-one-line\n"));
    expect(malformedOutput).toMatchObject({ ok: false, code: "ambiguous_lookup" });
    const threw = withRunner(() => {
      throw new Error("runner exploded /secret/path");
    });
    expect(threw).toMatchObject({ ok: false, code: "ambiguous_lookup" });
    if (!threw.ok) expect(threw.message).not.toContain("/secret/path");

    const symlinkRepo = makeDir(join(base, "symlink-dotgit"));
    symlinkSync(makeDir(join(base, "target")), join(symlinkRepo, ".git"), "dir");
    const { runner, calls } = fakeGitRunner(() => gitOk(gitStdout(repo, join(repo, ".git"))));
    const symlinkResult = resolveCheckoutIdentity(symlinkRepo, { commandRunner: runner });
    expect(symlinkResult).toMatchObject({ ok: false, code: "malformed_metadata" });
    expect(calls).toEqual([]);

    const oversized = makeDir(join(base, "oversized-dotgit"));
    writeFileSync(join(oversized, ".git"), "x".repeat(5_000), { mode: 0o600 });
    expect(resolveCheckoutIdentity(oversized, { commandRunner: runner })).toMatchObject({
      ok: false,
      code: "malformed_metadata",
    });
    expect(calls).toEqual([]);

    const bare = makeDir(join(base, "bare-like"));
    writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 });
    makeDir(join(bare, "objects"));
    makeDir(join(bare, "refs"));
    expect(resolveCheckoutIdentity(bare, { commandRunner: runner })).toMatchObject({
      ok: false,
      code: "ambiguous_lookup",
    });
    expect(calls).toEqual([]);
  });

  it("validates versioned private identity snapshots strictly", () => {
    const base = makeTempBase();
    const repo = makeDir(join(base, "repo"));
    const valid = gitIdentity(repo, repo);
    expect(checkoutIdentityError(valid)).toBeNull();
    expect(checkoutIdentityError(nonGitIdentity(repo))).toBeNull();
    expect(checkoutIdentityError({ ...valid, version: 2 })).not.toBeNull();
    expect(checkoutIdentityError({ ...valid, kind: "other" })).not.toBeNull();
    expect(checkoutIdentityError({ ...valid, key: "relative" })).not.toBeNull();
    expect(checkoutIdentityError({ ...valid, key: "/" })).not.toBeNull();
    expect(checkoutIdentityError({ ...valid, gitDir: undefined })).not.toBeNull();
    expect(checkoutIdentityError({ ...valid, extra: true })).not.toBeNull();
    expect(
      checkoutIdentityError({ ...nonGitIdentity(repo), gitDir: `${repo}/.git`, gitDirId: "1:1" }),
    ).not.toBeNull();
  });

  it("keeps every legacy owner on its old path key without inferring identity from the current path", () => {
    const base = makeTempBase();
    const repo = makeDir(join(base, "repo"));
    const sub = makeDir(join(repo, "sub"));
    const alias = join(base, "alias-sub");
    symlinkSync(sub, alias, "dir");
    const expected = {
      kind: "unmappable",
      fallbackKey: sub,
      reason: "legacy checkout identity cannot be proved from the current project path",
    };
    const samePath = mapLegacyCheckoutOwner(
      { projectRoot: sub, workerWriteMode: "read-only" },
      okResolver(() => gitIdentity(sub, repo)),
    );
    expect(samePath).toEqual(expected);
    expect("rootId" in samePath).toBe(false);
    expect(
      mapLegacyCheckoutOwner(
        { projectRoot: sub, workerWriteMode: "read-only" },
        () => ({ ok: false, code: "permission_denied", message: "no" }),
      ),
    ).toEqual(expected);
    expect(
      mapLegacyCheckoutOwner(
        { projectRoot: sub, workerWriteMode: "read-only" },
        okResolver(() => gitIdentity(sub, join(base, "elsewhere"))),
      ),
    ).toEqual(expected);
    expect(
      mapLegacyCheckoutOwner(
        { projectRoot: sub, workerWriteMode: "read-only" },
        okResolver((path) => nonGitIdentity(path)),
      ),
    ).toEqual(expected);
    expect(
      mapLegacyCheckoutOwner(
        { projectRoot: sub, workerWriteMode: "shared-checkout" },
        okResolver((path) => nonGitIdentity(path)),
      ),
    ).toEqual(expected);
    expect(
      mapLegacyCheckoutOwner(
        { projectRoot: alias, workerWriteMode: "read-only" },
        okResolver(() => gitIdentity(sub, repo)),
      ),
    ).toEqual({
      kind: "unmappable",
      fallbackKey: alias,
      reason: "legacy checkout identity cannot be proved from the current project path",
    });

    expect(RunDocumentFamily.definition.version).toBe(2);
    expect(HistoryDocumentFamily.definition.version).toBe(2);
    expect(CapacityDoc.definition.version).toBe(3);
    const capacitySeed = CapacityDoc.definition.initial() as unknown as Record<string, unknown>;
    expect(capacitySeed["version"]).toBe(3);
    expect(capacitySeed["writerBarrier"]).toBeNull();
  });
});

// ------------------------------------------------------------------ host fixtures

function artifactProvider(inputSchema: unknown = INPUT_SCHEMA) {
  return async () =>
    createArtifactEnvelope({
      source: SOURCE,
      compiled: '"use strict";exports.default={};',
      inputSchema: inputSchema as typeof INPUT_SCHEMA,
      versions: VERSIONS,
    });
}

function singleAgentEvaluator(args: Record<string, unknown>): V2WorkflowEvaluator {
  return async (request: V2EvaluateRequest): Promise<V2EvaluateResult> => {
    const emit = (outcome: ReplayOutcome): V2EvaluateResult => ({
      ok: true,
      invocationId: request.invocationId,
      runId: request.runId,
      runtimeVersion: VERSIONS.runtime,
      outcome,
    });
    const entry = request.history.find(
      (candidate) => candidate.kind === "agent" && candidate.branchPath === "" && candidate.ordinal === 0,
    );
    if (entry === undefined) {
      return emit({
        kind: "blocked",
        consumed: [],
        pendingKeys: [],
        commands: [
          {
            kind: "agent",
            branchPath: "",
            ordinal: 0,
            args: args as never,
            schema: OUTPUT_SCHEMA as never,
          },
        ],
      });
    }
    const trace: ReplayConsumedEntry = {
      key: entry.key,
      branchPath: entry.branchPath,
      ordinal: entry.ordinal,
      kind: entry.kind,
      args: JSON.parse(entry.argCanonical) as ReplayConsumedEntry["args"],
      schema:
        entry.schemaCanonical === null
          ? null
          : (JSON.parse(entry.schemaCanonical) as ReplayConsumedEntry["schema"]),
    };
    if (entry.status === "pending") {
      return emit({ kind: "blocked", consumed: [trace], pendingKeys: [entry.key], commands: [] });
    }
    if (entry.status === "failed") {
      return emit({
        kind: "operation_failure",
        failure: entry.failure ?? { code: "operation_failed", message: "failed" },
        consumed: [trace],
      });
    }
    return emit({ kind: "complete", consumed: [trace], result: entry.result });
  };
}

interface ControlledAdapter {
  readonly adapter: WorkerAttemptAdapter;
  readonly launches: WorkerAttemptIdentity[];
  readonly running: Set<string>;
  readonly handles: Map<string, string>;
  finish(launchId: string): void;
}

function controlledAdapter(options: {
  readonly hold?: boolean;
  readonly prepare?: (request: WorkerAttemptIdentity) => Promise<void>;
} = {}): ControlledAdapter {
  const launches: WorkerAttemptIdentity[] = [];
  const running = new Set<string>();
  const handles = new Map<string, string>();
  let sequence = 0;
  const adapter: WorkerAttemptAdapter = {
    executor: "hc",
    routingIdentity: "a".repeat(64),
    capabilities: {
      executor: "hc",
      identity: "labels",
      adoption: "verified-unique",
      status: "poll",
      result: "structured-json",
      cleanup: "kill-then-remove",
      metering: "none",
      accessModes: ["read-only", "shared-checkout"],
      enforcesReadOnly: false,
      enforcesWorktreeIsolation: false,
    },
    ...(options.prepare === undefined
      ? {}
      : {
          prepare: async (request: WorkerAttemptIdentity) => {
            await options.prepare!(request);
            return { status: "ready" as const };
          },
        }),
    async adopt() {
      return { status: "absent" };
    },
    async launch(request) {
      launches.push(request);
      sequence += 1;
      const address = `checkout-term-${String(sequence)}`;
      handles.set(request.launchId, address);
      if (options.hold === true) running.add(address);
      const handle: WorkerHandle = {
        address,
        name: request.name,
        target: request.target,
        projectRoot: request.projectRoot,
      };
      return { status: "launched", handle };
    },
    async status(_request, handle) {
      if (running.has(handle.address)) return { status: "running" };
      return {
        status: "terminal",
        exitCode: 0,
        signal: null,
        reason: null,
        protocolState: null,
        ok: true,
      };
    },
    async result() {
      return { status: "settled", value: "ok" };
    },
    async cleanup(_request, handle) {
      running.delete(handle.address);
      return { status: "cleaned" };
    },
  };
  return {
    adapter,
    launches,
    running,
    handles,
    finish(launchId: string) {
      const address = handles.get(launchId);
      if (address !== undefined) running.delete(address);
    },
  };
}

interface HostFixture {
  readonly base: string;
  readonly home: string;
  readonly projectA: string;
  readonly projectB: string;
}

function makeHostFixture(write: WorkerWriteMode = "read-only"): HostFixture {
  const base = makeTempBase();
  const home = makeDir(join(base, "home"));
  const projectA = makeDir(join(base, "project-a"));
  const projectB = makeDir(join(base, "project-b"));
  const policy = {
    version: 1,
    allowedProjectRoots: [base],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  return { base, home, projectA, projectB };
}

async function openTestHost(
  fixture: HostFixture,
  options: {
    readonly evaluator: V2WorkflowEvaluator;
    readonly adapter: WorkerAttemptAdapter;
    readonly resolver?: CheckoutResolver;
    readonly storage?: V2HostOptions["storage"];
    readonly inputSchema?: unknown;
  },
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fixture.home,
    clock: { now: () => NOW },
    authenticate: () => undefined,
    artifactProvider: artifactProvider(options.inputSchema),
    adapters: { hc: options.adapter },
    workflowEvaluator: options.evaluator,
    workerPollMs: 1,
    ...(options.resolver === undefined ? {} : { checkoutResolver: options.resolver }),
    ...(options.storage === undefined ? {} : { storage: options.storage }),
  });
  openHosts.add(host);
  return host;
}

async function closeTestHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

async function waitTerminal(
  host: V2Host,
  runId: string,
): Promise<NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>>> {
  let found: NonNullable<Awaited<ReturnType<V2Host["getRunState"]>>> | undefined;
  await waitUntil(async () => {
    const state = await host.getRunState(runId);
    if (
      state !== undefined &&
      (state.status === "completed" ||
        state.status === "failed" ||
        state.status === "suspended" ||
        state.status === "cancelled")
    ) {
      found = state;
      return true;
    }
    return false;
  }, "terminal run state");
  return found as NonNullable<typeof found>;
}

function admitRequest(fixture: HostFixture, requestId: string, cwd: string) {
  return { requestId, source: SOURCE, cwd, input: {} };
}

function hostResolver(fixture: HostFixture): CheckoutResolver {
  return (projectRoot) => {
    if (projectRoot === fixture.projectA || projectRoot === fixture.projectB) {
      return { ok: true, identity: gitIdentity(projectRoot, projectRoot) };
    }
    return { ok: false, code: "ambiguous_lookup", message: "unexpected project root" };
  };
}

describe("host checkout identity, aliases and dispatch revalidation", () => {
  it("keeps the authorized real project as cwd while keying aliases and nested cwds by worktree", async () => {
    const fixture = makeHostFixture("read-only");
    const repo = makeDir(join(fixture.base, "repo"));
    const sub = makeDir(join(repo, "sub"));
    const alias = join(fixture.base, "alias");
    symlinkSync(repo, alias, "dir");
    const linked = makeDir(join(fixture.base, "linked"));
    const resolver = okResolver((projectRoot) => {
      if (projectRoot === repo || projectRoot === sub) return gitIdentity(projectRoot, repo);
      if (projectRoot === linked) return gitIdentity(linked, linked, { projectId: "9:9", rootId: "8:8" });
      return gitIdentity(projectRoot, projectRoot);
    });
    const controlled = controlledAdapter({ hold: false });
    const host = await openTestHost(fixture, {
      evaluator: singleAgentEvaluator({ role: "worker", prompt: "Inspect" }),
      adapter: controlled.adapter,
      resolver,
    });
    try {
      const repoRun = await host.admit(admitRequest(fixture, "req-ck-repo", repo));
      const subRun = await host.admit(admitRequest(fixture, "req-ck-sub", sub));
      const aliasRun = await host.admit(admitRequest(fixture, "req-ck-alias", alias));
      const linkedRun = await host.admit(admitRequest(fixture, "req-ck-linked", linked));
      for (const run of [repoRun, subRun, aliasRun, linkedRun]) {
        expect((await waitTerminal(host, run.runId)).status).toBe("completed");
      }
      const repoDoc = await host.getRun(repoRun.runId);
      const subDoc = await host.getRun(subRun.runId);
      const aliasDoc = await host.getRun(aliasRun.runId);
      const linkedDoc = await host.getRun(linkedRun.runId);
      expect(repoDoc?.projectRoot).toBe(repo);
      expect(subDoc?.projectRoot).toBe(sub);
      expect(aliasDoc?.projectRoot).toBe(repo);
      expect(linkedDoc?.projectRoot).toBe(linked);
      expect(repoDoc?.checkout).toMatchObject({ version: 1, kind: "git-worktree", key: repo });
      expect(subDoc?.checkout?.key).toBe(repo);
      expect(aliasDoc?.checkout).toEqual(repoDoc?.checkout);
      expect(linkedDoc?.checkout?.key).toBe(linked);
      expect(linkedDoc?.checkout?.key).not.toBe(repo);

      for (const run of [repoRun, subRun, aliasRun, linkedRun]) {
        const history = await host.getHistory(run.runId);
        expect(history?.workerAttempts[0]?.checkout).toMatchObject({
          version: 1,
          kind: "git-worktree",
        });
      }
      const subAttempt = (await host.getHistory(subRun.runId))?.workerAttempts[0];
      expect(subAttempt?.projectRoot).toBe(sub);
      expect(subAttempt?.checkout?.key).toBe(repo);
      const launchedSub = controlled.launches.find((launch) => launch.projectRoot === sub);
      expect(launchedSub?.projectRoot).toBe(sub);
      expect(controlled.launches).toHaveLength(4);
    } finally {
      await closeTestHost(host);
    }
  });

  it("rejects uncertain lookup failures at admission without paths or fallback reader keys", async () => {
    const fixture = makeHostFixture("read-only");
    const codes = [
      "missing_tooling",
      "dubious_ownership",
      "malformed_metadata",
      "permission_denied",
      "ambiguous_lookup",
    ] as const;
    for (const code of codes) {
      const controlled = controlledAdapter();
      const host = await openTestHost(fixture, {
        evaluator: singleAgentEvaluator({ role: "worker", prompt: "Inspect" }),
        adapter: controlled.adapter,
        resolver: () => ({ ok: false, code, message: `private /${fixture.projectA}` }),
      });
      try {
        const error = await expectReject(
          host.admit(admitRequest(fixture, `req-ck-fail-${code}`, fixture.projectA)),
          "project_not_allowed",
        );
        expect(error.message).toContain(code);
        expect(error.message).not.toContain(fixture.projectA);
        expect(error.message).not.toContain("/private");
        expect(await host.listRunIds()).toEqual([]);
        expect(controlled.launches).toEqual([]);
      } finally {
        await closeTestHost(host);
      }
    }
  });

  it("rejects an identity that changes during admission before any run is created", async () => {
    const fixture = makeHostFixture("read-only");
    let calls = 0;
    const resolver: CheckoutResolver = (projectRoot) => {
      calls += 1;
      return {
        ok: true,
        identity: gitIdentity(projectRoot, fixture.projectA, {
          rootId: calls === 1 ? "1:1" : "2:2",
        }),
      };
    };
    const controlled = controlledAdapter();
    const host = await openTestHost(fixture, {
      evaluator: singleAgentEvaluator({ role: "worker", prompt: "Inspect" }),
      adapter: controlled.adapter,
      resolver,
    });
    try {
      const error = await expectReject(
        host.admit(admitRequest(fixture, "req-ck-admission-change", fixture.projectA)),
        "project_not_allowed",
      );
      expect(error.message).toContain("checkout identity changed during admission");
      expect(error.message).not.toContain(fixture.projectA);
      expect(await host.listRunIds()).toEqual([]);
      expect(calls).toBe(2);
    } finally {
      await closeTestHost(host);
    }
  });

  it("suspends a changed checkout identity immediately before launch with zero launches", async () => {
    const fixture = makeHostFixture("shared-checkout");
    const repo = makeDir(join(fixture.base, "repo"));
    const identityA = gitIdentity(repo, repo, { rootId: "10:10", gitDir: join(repo, ".git") });
    const identityB = gitIdentity(repo, repo, { rootId: "20:20", gitDir: join(repo, ".git") });
    let current = identityA;
    let releasePrepare: (() => void) | undefined;
    let prepareEntered = false;
    const gate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    const controlled = controlledAdapter({
      hold: true,
      prepare: async () => {
        prepareEntered = true;
        await gate;
      },
    });
    const host = await openTestHost(fixture, {
      evaluator: singleAgentEvaluator({ role: "worker", prompt: "Write later", write: "shared-checkout" }),
      adapter: controlled.adapter,
      resolver: () => ({ ok: true, identity: current }),
    });
    try {
      const admitted = await host.admit(admitRequest(fixture, "req-ck-queued-change", repo));
      await waitUntil(() => prepareEntered, "prepare barrier");
      current = identityB;
      releasePrepare?.();
      const state = await waitTerminal(host, admitted.runId);
      expect(state.status).toBe("suspended");
      expect(state.suspensionReason).toContain("checkout identity changed before launch");
      expect(state.suspensionReason).toContain("project_not_allowed");
      expect(state.suspensionReason).not.toContain(repo);
      expect(controlled.launches).toEqual([]);
      const history = await host.getHistory(admitted.runId);
      expect(history?.workerAttempts).toHaveLength(1);
      expect(history?.workerAttempts[0]?.crossed).toBe(false);
      expect(history?.workerAttempts[0]?.checkout).toEqual(identityA);
      expect(sameCheckoutIdentity(identityA, identityB)).toBe(false);
    } finally {
      await closeTestHost(host);
    }
  });

  it("denies writers in proven non-Git checkouts while readers retain the project key", async () => {
    const fixture = makeHostFixture("shared-checkout");
    const readerControlled = controlledAdapter({ hold: false });
    const readerHost = await openTestHost(fixture, {
      evaluator: singleAgentEvaluator({ role: "worker", prompt: "Read only" }),
      adapter: readerControlled.adapter,
    });
    try {
      const admitted = await readerHost.admit(admitRequest(fixture, "req-ck-nongit-reader", fixture.projectA));
      expect((await waitTerminal(readerHost, admitted.runId)).status).toBe("completed");
      expect(readerControlled.launches).toHaveLength(1);
      const readerAttempt = (await readerHost.getHistory(admitted.runId))?.workerAttempts[0];
      expect(readerAttempt?.checkout).toMatchObject({
        version: 1,
        kind: "non-git",
        key: fixture.projectA,
      });
      expect(readerAttempt?.checkout?.gitDir).toBeUndefined();
      expect(readerAttempt?.checkout?.key).toBe(fixture.projectA);
    } finally {
      await closeTestHost(readerHost);
    }

    const writerControlled = controlledAdapter({ hold: false });
    const writerHost = await openTestHost(fixture, {
      evaluator: singleAgentEvaluator({ role: "worker", prompt: "Write", write: "shared-checkout" }),
      adapter: writerControlled.adapter,
    });
    try {
      const admitted = await writerHost.admit(admitRequest(fixture, "req-ck-nongit-writer", fixture.projectA));
      const state = await waitTerminal(writerHost, admitted.runId);
      expect(state.status).toBe("suspended");
      expect(state.suspensionReason).toContain("write_mode_unsupported");
      expect(state.suspensionReason).toContain("Git worktree");
      expect(state.suspensionReason).not.toContain(fixture.projectA);
      expect(writerControlled.launches).toEqual([]);
      expect((await writerHost.getHistory(admitted.runId))?.entries).toEqual([]);
    } finally {
      await closeTestHost(writerHost);
    }
  });

  it("never overlaps writers addressed through root, subdirectory or symlink aliases", async () => {
    const fixture = makeHostFixture("shared-checkout");
    const repo = makeDir(join(fixture.base, "repo"));
    const sub = makeDir(join(repo, "sub"));
    const alias = join(fixture.base, "alias");
    symlinkSync(repo, alias, "dir");
    const resolver = okResolver((projectRoot) =>
      projectRoot === repo || projectRoot === sub
        ? gitIdentity(projectRoot, repo)
        : gitIdentity(projectRoot, projectRoot),
    );
    const controlled = controlledAdapter({ hold: true });
    const host = await openTestHost(fixture, {
      evaluator: singleAgentEvaluator({ role: "worker", prompt: "Shared write", write: "shared-checkout" }),
      adapter: controlled.adapter,
      resolver,
    });
    try {
      const first = await host.admit(admitRequest(fixture, "req-ck-alias-root", repo));
      await waitUntil(() => controlled.launches.length === 1, "first shared writer launch");
      const second = await host.admit(admitRequest(fixture, "req-ck-alias-sub", sub));
      const third = await host.admit(admitRequest(fixture, "req-ck-alias-link", alias));
      await waitUntil(
        async () => {
          const secondHistory = await host.getHistory(second.runId);
          const thirdHistory = await host.getHistory(third.runId);
          return (
            secondHistory?.entries.length === 1 &&
            thirdHistory?.entries.length === 1 &&
            secondHistory.workerAttempts.length === 0 &&
            thirdHistory.workerAttempts.length === 0
          );
        },
        "queued alias requests without attempts",
      );
      await sleep(20);
      expect(controlled.launches).toHaveLength(1);
      const firstLaunchId = controlled.launches[0]?.launchId as string;
      controlled.finish(firstLaunchId);
      await waitUntil(() => controlled.launches.length === 2, "second writer launch after release");
      expect(controlled.launches).toHaveLength(2);
      const secondLaunchId = controlled.launches[1]?.launchId as string;
      controlled.finish(secondLaunchId);
      await waitUntil(() => controlled.launches.length === 3, "third writer launch after release");
      const thirdLaunchId = controlled.launches[2]?.launchId as string;
      controlled.finish(thirdLaunchId);
      for (const run of [first, second, third]) {
        expect((await waitTerminal(host, run.runId)).status).toBe("completed");
      }
      expect(new Set(controlled.launches.map((launch) => launch.projectRoot))).toEqual(
        new Set([repo, sub]),
      );
      for (const run of [first, second, third]) {
        expect((await host.getHistory(run.runId))?.workerAttempts[0]?.checkout?.key).toBe(repo);
      }
    } finally {
      await closeTestHost(host);
    }
  });

  it("allows distinct linked worktrees to run shared writers concurrently", async () => {
    const fixture = makeHostFixture("shared-checkout");
    const linkedA = makeDir(join(fixture.base, "linked-a"));
    const linkedB = makeDir(join(fixture.base, "linked-b"));
    const resolver = okResolver((projectRoot) => gitIdentity(projectRoot, projectRoot));
    const controlled = controlledAdapter({ hold: true });
    const host = await openTestHost(fixture, {
      evaluator: singleAgentEvaluator({ role: "worker", prompt: "Linked write", write: "shared-checkout" }),
      adapter: controlled.adapter,
      resolver,
    });
    try {
      const runA = await host.admit(admitRequest(fixture, "req-ck-linked-a", linkedA));
      const runB = await host.admit(admitRequest(fixture, "req-ck-linked-b", linkedB));
      await waitUntil(() => controlled.launches.length === 2, "concurrent linked worktree launches");
      expect(controlled.launches).toHaveLength(2);
      expect(new Set(controlled.launches.map((launch) => launch.projectRoot))).toEqual(
        new Set([linkedA, linkedB]),
      );
      expect((await host.getRun(runA.runId))?.checkout?.key).toBe(linkedA);
      expect((await host.getRun(runB.runId))?.checkout?.key).toBe(linkedB);
      for (const launch of [...controlled.launches]) controlled.finish(launch.launchId);
      for (const run of [runA, runB]) {
        expect((await waitTerminal(host, run.runId)).status).toBe("completed");
      }
    } finally {
      await closeTestHost(host);
    }
  });
});

// ------------------------------------------------------------------ legacy upgrade fixtures

interface StoredDocView {
  readonly kind: string;
  readonly key?: string;
  readonly value: Record<string, unknown>;
}

async function tamperedStorage(
  fixture: HostFixture,
  tamper: (doc: StoredDocView) => Record<string, unknown> | undefined,
): Promise<V2HostOptions["storage"]> {
  const base = await openNodeSqliteStorage(join(fixture.home, "argos.sqlite"));
  return new Proxy(base, {
    get(target, property) {
      if (property === "document") {
        return async (id: unknown, at: unknown, context: unknown) => {
          const stored = await (target.document as (...args: unknown[]) => Promise<any>)(
            id,
            at,
            context,
          );
          if (stored === undefined) return undefined;
          const record = stored.record as { readonly kind: string; readonly key?: string };
          const value = JSON.parse(JSON.stringify(stored.value)) as Record<string, unknown>;
          const changed = tamper({
            kind: record.kind,
            ...(record.key === undefined ? {} : { key: record.key }),
            value,
          });
          return changed === undefined ? stored : { ...stored, value: changed };
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as unknown as V2HostOptions["storage"];
}

function stripLegacyCheckout(doc: StoredDocView): Record<string, unknown> | undefined {
  if (doc.kind === "argos.v2.run") {
    delete doc.value["checkout"];
    return doc.value;
  }
  if (doc.kind === "argos.v2.history") {
    const attempts = doc.value["workerAttempts"];
    if (Array.isArray(attempts)) {
      for (const attempt of attempts) {
        if (typeof attempt === "object" && attempt !== null && !Array.isArray(attempt)) {
          const record = attempt as Record<string, unknown>;
          delete record["checkout"];
          // Pre-R3 hc read-only owners were persisted with exclusiveCheckout: true.
          record["exclusiveCheckout"] = true;
        }
      }
    }
    return doc.value;
  }
  return undefined;
}

function markLegacyDrained(doc: StoredDocView): Record<string, unknown> | undefined {
  const changed = stripLegacyCheckout(doc);
  if (doc.kind === "argos.v2.history") {
    const attempts = doc.value["workerAttempts"];
    if (Array.isArray(attempts)) {
      for (const attempt of attempts) {
        if (typeof attempt !== "object" || attempt === null || Array.isArray(attempt)) continue;
        const record = attempt as Record<string, unknown>;
        record["checkoutHeld"] = false;
        record["cleanup"] = "done";
        record["cleanupReason"] = null;
      }
    }
    return doc.value;
  }
  return changed;
}

async function createLegacyLiveRun(
  fixture: HostFixture,
  options: {
    readonly runId: string;
    readonly cwd: string;
    readonly resolver: CheckoutResolver;
    readonly adapter: ControlledAdapter;
  },
): Promise<string> {
  const host = await openTestHost(fixture, {
    evaluator: singleAgentEvaluator({ role: "worker", prompt: `Legacy ${options.runId}` }),
    adapter: options.adapter.adapter,
    resolver: options.resolver,
  });
  const admitted = await host.admit({
    requestId: options.runId,
    source: SOURCE,
    cwd: options.cwd,
    input: {},
  });
  await waitUntil(
    () => options.adapter.launches.length >= 1,
    `legacy launch ${options.runId}`,
  );
  await waitUntil(
    async () => {
      const history = await host.getHistory(admitted.runId);
      return history?.workerAttempts.some((attempt) => attempt.checkoutHeld === true) === true;
    },
    `legacy checkout hold ${options.runId}`,
  );
  await closeTestHost(host);
  return admitted.runId;
}

const LEGACY_INPUT_SCHEMA = {
  kind: "object" as const,
  shape: { write: { kind: "string" as const } },
};

function legacyModeEvaluator(): V2WorkflowEvaluator {
  return async (request) => {
    const raw = request.input as { readonly write?: unknown } | undefined;
    const write = typeof raw?.write === "string" ? raw.write : undefined;
    return await singleAgentEvaluator({
      role: "worker",
      prompt: "Legacy mode",
      ...(write === "shared-checkout" ? { write: "shared-checkout" } : { write: "read-only" }),
    })(request);
  };
}

function legacyAdmit(
  fixture: HostFixture,
  requestId: string,
  cwd: string,
  write: WorkerWriteMode,
) {
  return { ...admitRequest(fixture, requestId, cwd), input: { write } };
}

describe("legacy reopen upgrade safety", () => {
  it("bars writers and holds successors for an unchanged legacy path until verified cleanup drains it", async () => {
    const fixture = makeHostFixture("shared-checkout");
    const legacyAdapter = controlledAdapter({ hold: true });
    const legacyRunId = await createLegacyLiveRun(fixture, {
      runId: "req-ck-legacy-unchanged",
      cwd: fixture.projectA,
      resolver: okResolver((projectRoot) => gitIdentity(projectRoot, projectRoot)),
      adapter: legacyAdapter,
    });
    expect(legacyAdapter.launches).toHaveLength(1);

    const reopened = await openTestHost(fixture, {
      evaluator: legacyModeEvaluator(),
      adapter: legacyAdapter.adapter,
      // The current path still resolves to a valid Git identity, but that cannot prove the
      // historical checkout of the legacy attempt.
      resolver: okResolver((projectRoot) => gitIdentity(projectRoot, projectRoot)),
      storage: await tamperedStorage(fixture, stripLegacyCheckout),
      inputSchema: LEGACY_INPUT_SCHEMA,
    });
    try {
      const writer = await reopened.admit(legacyAdmit(fixture, "req-ck-legacy-unchanged-writer", fixture.projectB, "shared-checkout"));
      const state = await waitTerminal(reopened, writer.runId);
      expect(state.status).toBe("suspended");
      expect(state.suspensionReason).toContain("write_mode_unsupported");
      expect(state.suspensionReason).toContain("barred");
      expect(state.suspensionReason).not.toContain(fixture.projectA);
      expect(state.suspensionReason).not.toContain(fixture.projectB);
      expect((await reopened.getHistory(writer.runId))?.entries).toEqual([]);
      expect(legacyAdapter.launches).toHaveLength(1);

      const queuedReader = await reopened.admit(legacyAdmit(fixture, "req-ck-legacy-unchanged-reader", fixture.projectB, "read-only"));
      await waitUntil(
        async () => {
          const history = await reopened.getHistory(queuedReader.runId);
          return history?.entries.length === 1 && history.workerAttempts.length === 0;
        },
        "reader queued behind conservative legacy lease",
      );
      expect(legacyAdapter.launches).toHaveLength(1);

      // Verified cleanup of the legacy owner clears its conservative lease and barrier on the
      // same host and wakes the queued successor without a restart.
      await reopened.cancel(legacyRunId);
      await waitUntil(
        () => legacyAdapter.launches.length === 2,
        "queued reader launched after legacy drain",
      );
      expect(legacyAdapter.launches[1]?.runId).toBe(queuedReader.runId);
      legacyAdapter.finish(legacyAdapter.launches[1]?.launchId as string);
      expect((await waitTerminal(reopened, queuedReader.runId)).status).toBe("completed");

      const successor = await reopened.admit(legacyAdmit(fixture, "req-ck-legacy-unchanged-successor", fixture.projectB, "shared-checkout"));
      await waitUntil(
        () => legacyAdapter.launches.length === 3,
        "writer launched after same-host legacy drain",
      );
      expect(legacyAdapter.launches[2]?.runId).toBe(successor.runId);
      expect(legacyAdapter.launches[2]?.workerWriteMode).toBe("shared-checkout");
      legacyAdapter.finish(legacyAdapter.launches[2]?.launchId as string);
      expect((await waitTerminal(reopened, successor.runId)).status).toBe("completed");
    } finally {
      await closeTestHost(reopened);
    }
  });

  it("never infers a legacy owner from a renamed-and-replaced checkout path", async () => {
    const fixture = makeHostFixture("shared-checkout");
    const repo = makeDir(join(fixture.base, "repo"));
    const moved = join(fixture.base, "moved");
    const legacyAdapter = controlledAdapter({ hold: true });
    const legacyRunId = await createLegacyLiveRun(fixture, {
      runId: "req-ck-legacy-replaced",
      cwd: repo,
      resolver: okResolver((projectRoot) => gitIdentity(projectRoot, projectRoot, { rootId: "11:11" })),
      adapter: legacyAdapter,
    });
    expect(legacyAdapter.launches).toHaveLength(1);

    renameSync(repo, moved);
    makeDir(repo);
    const reopenResolver: CheckoutResolver = (projectRoot) => {
      if (projectRoot === repo) {
        return {
          ok: true,
          identity: gitIdentity(projectRoot, projectRoot, {
            rootId: "22:22",
            gitDir: join(projectRoot, ".git"),
          }),
        };
      }
      if (projectRoot === moved) {
        return {
          ok: true,
          identity: gitIdentity(projectRoot, projectRoot, {
            rootId: "11:11",
            gitDir: join(projectRoot, ".git"),
          }),
        };
      }
      return { ok: true, identity: gitIdentity(projectRoot, projectRoot) };
    };
    const reopened = await openTestHost(fixture, {
      evaluator: legacyModeEvaluator(),
      adapter: legacyAdapter.adapter,
      resolver: reopenResolver,
      storage: await tamperedStorage(fixture, stripLegacyCheckout),
      inputSchema: LEGACY_INPUT_SCHEMA,
    });
    try {
      // The replacement Git checkout at the old path must not be mistaken for the legacy
      // worker's historical checkout; activation stays barred until the legacy owner drains.
      const writer = await reopened.admit(legacyAdmit(fixture, "req-ck-legacy-replaced-writer", repo, "shared-checkout"));
      const state = await waitTerminal(reopened, writer.runId);
      expect(state.status).toBe("suspended");
      expect(state.suspensionReason).toContain("write_mode_unsupported");
      expect(state.suspensionReason).toContain("barred");
      expect(state.suspensionReason).not.toContain(repo);
      expect(state.suspensionReason).not.toContain(moved);
      expect(legacyAdapter.launches).toHaveLength(1);

      await reopened.cancel(legacyRunId);
      const successor = await reopened.admit(legacyAdmit(fixture, "req-ck-legacy-replaced-successor", repo, "shared-checkout"));
      await waitUntil(
        () => legacyAdapter.launches.length === 2,
        "replacement checkout writer launched after legacy drain",
      );
      expect(legacyAdapter.launches[1]?.runId).toBe(successor.runId);
      expect(legacyAdapter.launches[1]?.workerWriteMode).toBe("shared-checkout");
      const launched = legacyAdapter.launches[1] as WorkerAttemptIdentity & {
        readonly checkout?: CheckoutIdentitySnapshot;
      };
      expect(launched.checkout?.key).toBe(repo);
      expect(launched.checkout?.rootId).toBe("22:22");
      legacyAdapter.finish(legacyAdapter.launches[1]?.launchId as string);
      expect((await waitTerminal(reopened, successor.runId)).status).toBe("completed");
    } finally {
      await closeTestHost(reopened);
    }
  });

  it("starts safely with multiple legacy owners and clears the barrier only after all verified stops", async () => {
    const fixture = makeHostFixture("shared-checkout");
    const legacyAdapter = controlledAdapter({ hold: true });
    const runA = await createLegacyLiveRun(fixture, {
      runId: "req-ck-legacy-multiple-a",
      cwd: fixture.projectA,
      resolver: okResolver((projectRoot) => gitIdentity(projectRoot, projectRoot)),
      adapter: legacyAdapter,
    });
    const runB = await createLegacyLiveRun(fixture, {
      runId: "req-ck-legacy-multiple-b",
      cwd: fixture.projectB,
      resolver: okResolver((projectRoot) => gitIdentity(projectRoot, projectRoot)),
      adapter: legacyAdapter,
    });
    expect(legacyAdapter.launches).toHaveLength(2);

    const reopened = await openTestHost(fixture, {
      evaluator: legacyModeEvaluator(),
      adapter: legacyAdapter.adapter,
      resolver: okResolver((projectRoot) => gitIdentity(projectRoot, projectRoot)),
      storage: await tamperedStorage(fixture, stripLegacyCheckout),
      inputSchema: LEGACY_INPUT_SCHEMA,
    });
    try {
      const firstWriter = await reopened.admit(legacyAdmit(fixture, "req-ck-legacy-multiple-writer-a", fixture.base, "shared-checkout"));
      const firstState = await waitTerminal(reopened, firstWriter.runId);
      expect(firstState.status).toBe("suspended");
      expect(firstState.suspensionReason).toContain("barred");
      expect(legacyAdapter.launches).toHaveLength(2);

      await reopened.cancel(runA);
      const secondWriter = await reopened.admit(legacyAdmit(fixture, "req-ck-legacy-multiple-writer-b", fixture.base, "shared-checkout"));
      const secondState = await waitTerminal(reopened, secondWriter.runId);
      expect(secondState.status).toBe("suspended");
      expect(secondState.suspensionReason).toContain("barred");
      expect(legacyAdapter.launches).toHaveLength(2);

      const queuedReader = await reopened.admit(legacyAdmit(fixture, "req-ck-legacy-multiple-reader", fixture.base, "read-only"));
      await waitUntil(
        async () => {
          const history = await reopened.getHistory(queuedReader.runId);
          return history?.entries.length === 1 && history.workerAttempts.length === 0;
        },
        "multi-owner reader queued behind remaining legacy lease",
      );

      await reopened.cancel(runB);
      await waitUntil(
        () => legacyAdapter.launches.length === 3,
        "reader launched after all legacy owners drained",
      );
      expect(legacyAdapter.launches[2]?.runId).toBe(queuedReader.runId);
      legacyAdapter.finish(legacyAdapter.launches[2]?.launchId as string);
      expect((await waitTerminal(reopened, queuedReader.runId)).status).toBe("completed");

      const successor = await reopened.admit(legacyAdmit(fixture, "req-ck-legacy-multiple-successor", fixture.base, "shared-checkout"));
      await waitUntil(
        () => legacyAdapter.launches.length === 4,
        "writer launched after all legacy owners drained",
      );
      expect(legacyAdapter.launches[3]?.runId).toBe(successor.runId);
      expect(legacyAdapter.launches[3]?.workerWriteMode).toBe("shared-checkout");
      legacyAdapter.finish(legacyAdapter.launches[3]?.launchId as string);
      expect((await waitTerminal(reopened, successor.runId)).status).toBe("completed");
    } finally {
      await closeTestHost(reopened);
    }
  });

  it("fails closed on contradictory verified exclusive owners across aliases", async () => {
    const fixture = makeHostFixture("read-only");
    const sharedAdapter = controlledAdapter({ hold: true });
    await createLegacyLiveRun(fixture, {
      runId: "req-ck-verified-conflict-a",
      cwd: fixture.projectA,
      resolver: okResolver((projectRoot) => gitIdentity(projectRoot, projectRoot)),
      adapter: sharedAdapter,
    });
    await createLegacyLiveRun(fixture, {
      runId: "req-ck-verified-conflict-b",
      cwd: fixture.projectB,
      resolver: okResolver((projectRoot) => gitIdentity(projectRoot, projectRoot)),
      adapter: sharedAdapter,
    });
    expect(sharedAdapter.launches).toHaveLength(2);

    const error = await expectReject(
      openTestHost(fixture, {
        evaluator: singleAgentEvaluator({ role: "worker", prompt: "Conflict" }),
        adapter: controlledAdapter().adapter,
        resolver: okResolver((projectRoot) => gitIdentity(projectRoot, fixture.base)),
        storage: await tamperedStorage(fixture, (doc) => {
          if (doc.kind !== "argos.v2.history") return undefined;
          const attempts = doc.value["workerAttempts"];
          if (!Array.isArray(attempts)) return undefined;
          for (const attempt of attempts) {
            if (typeof attempt !== "object" || attempt === null || Array.isArray(attempt)) continue;
            const record = attempt as Record<string, unknown>;
            const projectRoot = record["projectRoot"];
            if (typeof projectRoot !== "string") continue;
            delete record["checkout"];
            record["exclusiveCheckout"] = true;
            record["checkout"] = {
              version: CHECKOUT_IDENTITY_VERSION,
              kind: "git-worktree",
              key: projectRoot,
              projectId: "1:1",
              rootId: "42:42",
              gitDir: join(projectRoot, ".git"),
              gitDirId: "3:3",
            };
          }
          return doc.value;
        }),
      }),
      "invalid_run_state",
    );
    expect(error.message).not.toContain(fixture.projectA);
    expect(error.message).not.toContain(fixture.projectB);
  });
});
