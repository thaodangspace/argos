/**
 * Phase 3 checkout identity E2E evidence using REAL Git in disposable temporary trees.
 *
 * Proves the trusted Git resolver on this platform for root, nested cwd, symlink alias, distinct
 * linked worktrees, non-Git, malformed metadata and changed identity, and proves admission stores
 * the canonical worktree key while retaining the authorized real project as cwd. Every repository,
 * home and temp root is synthetic and removed after each test; no real user home, hc state, socket
 * or network service is touched.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";
import { createArtifactEnvelope } from "../../../src/v2/evaluator/artifact.js";
import { PINNED_COMPILER_VERSION, PINNED_SDK_VERSION } from "../../../src/v2/evaluator/compiler.js";
import { V2Host } from "../../../src/v2/durable/host.js";
import { resolveCheckoutIdentity } from "../../../src/v2/platform/checkout.js";
import { sameCheckoutIdentity } from "../../../src/v2/durable/checkout.js";
import type {
  V2EvaluateRequest,
  V2EvaluateResult,
  V2WorkflowEvaluator,
} from "../../../src/v2/durable/root.js";
import type { ReplayConsumedEntry, ReplayOutcome } from "../../../src/v2/evaluator/bridge.js";
import type {
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
  WorkerHandle,
} from "../../../src/v2/adapters/port.js";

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

function makeBase(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "argos-v2-checkout-e2e-")));
  tempDirs.push(base);
  chmodSync(base, 0o700);
  return base;
}

function makeDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function git(args: readonly string[], cwd: string, envHome: string): string {
  const result = spawnSync("/usr/bin/git", args, {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: envHome,
      LANG: "C",
      LC_ALL: "C",
      TZ: "UTC",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
  }
  return result.stdout;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

function initRepo(path: string, home: string): string {
  makeDir(path);
  git(["init", "-q", "."], path, home);
  writeFileSync(join(path, "original.txt"), "original\n", { mode: 0o600 });
  git(["add", "original.txt"], path, home);
  git(
    ["-c", "user.name=Argos Test", "-c", "user.email=argos-test@example.invalid", "commit", "-q", "-m", "init"],
    path,
    home,
  );
  return path;
}

describe("checkout identity with real Git (disposable trees)", () => {
  it(
    "resolves worktree top across aliases/nested cwd, keeps linked worktrees distinct and proves non-Git",
    () => {
      const base = makeBase();
      const home = makeDir(join(base, "git-home"));
      const repo = initRepo(join(base, "repo"), home);
      const sub = makeDir(join(repo, "nested"));
      const alias = join(base, "alias");
      symlinkSync(repo, alias, "dir");
      const linked = join(base, "linked");
      git(["worktree", "add", "-q", "-b", "linked-branch", linked], repo, home);
      const plain = makeDir(join(base, "plain"));

      const repoIdentity = resolveCheckoutIdentity(repo);
      const subIdentity = resolveCheckoutIdentity(sub);
      const aliasIdentity = resolveCheckoutIdentity(alias);
      const linkedIdentity = resolveCheckoutIdentity(linked);
      const plainIdentity = resolveCheckoutIdentity(plain);

      for (const result of [repoIdentity, subIdentity, aliasIdentity, linkedIdentity, plainIdentity]) {
        expect(result.ok, JSON.stringify(result)).toBe(true);
      }
      if (
        !repoIdentity.ok ||
        !subIdentity.ok ||
        !aliasIdentity.ok ||
        !linkedIdentity.ok ||
        !plainIdentity.ok
      ) {
        return;
      }
      expect(repoIdentity.identity).toMatchObject({
        version: 1,
        kind: "git-worktree",
        key: repo,
        gitDir: join(repo, ".git"),
      });
      expect(subIdentity.identity.key).toBe(repo);
      expect(subIdentity.identity.gitDir).toBe(repoIdentity.identity.gitDir);
      expect(subIdentity.identity.rootId).toBe(repoIdentity.identity.rootId);
      expect(aliasIdentity.identity).toEqual(repoIdentity.identity);

      expect(linkedIdentity.identity.kind).toBe("git-worktree");
      expect(linkedIdentity.identity.key).toBe(realpathSync(linked));
      expect(linkedIdentity.identity.key).not.toBe(repoIdentity.identity.key);
      expect(linkedIdentity.identity.gitDir).not.toBe(repoIdentity.identity.gitDir);
      expect(linkedIdentity.identity.gitDir).toContain("worktrees");
      expect(sameCheckoutIdentity(linkedIdentity.identity, repoIdentity.identity)).toBe(false);

      expect(plainIdentity.identity).toMatchObject({
        version: 1,
        kind: "non-git",
        key: plain,
      });
      expect(plainIdentity.identity.gitDir).toBeUndefined();
    },
    60_000,
  );

  it(
    "fails closed on malformed metadata and detects changed checkout identity",
    () => {
      const base = makeBase();
      const home = makeDir(join(base, "git-home"));
      const repo = initRepo(join(base, "repo"), home);
      const linked = join(base, "linked");
      git(["worktree", "add", "-q", "-b", "linked-branch", linked], repo, home);

      const malformed = makeDir(join(base, "malformed"));
      writeFileSync(join(malformed, ".git"), "this is not a gitdir pointer\n", { mode: 0o600 });
      const malformedResult = resolveCheckoutIdentity(malformed);
      expect(malformedResult.ok).toBe(false);
      if (!malformedResult.ok) {
        expect(malformedResult.code).toBe("malformed_metadata");
        expect(malformedResult.message).not.toContain(malformed);
      }

      const first = resolveCheckoutIdentity(linked);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const retarget = join(base, "retarget");
      symlinkSync(linked, retarget, "dir");
      expect(resolveCheckoutIdentity(retarget)).toEqual(first);

      rmSync(retarget);
      symlinkSync(repo, retarget, "dir");
      const second = resolveCheckoutIdentity(retarget);
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.identity.key).toBe(realpathSync(repo));
      expect(sameCheckoutIdentity(first.identity, second.identity)).toBe(false);

      const movedRepo = initRepo(join(base, "removed-metadata"), home);
      const gitIdentity = resolveCheckoutIdentity(movedRepo);
      expect(gitIdentity.ok).toBe(true);
      rmSync(join(movedRepo, ".git"), { recursive: true, force: true });
      const nonGit = resolveCheckoutIdentity(movedRepo);
      expect(nonGit.ok).toBe(true);
      if (gitIdentity.ok && nonGit.ok) {
        expect(gitIdentity.identity.kind).toBe("git-worktree");
        expect(nonGit.identity.kind).toBe("non-git");
        expect(sameCheckoutIdentity(gitIdentity.identity, nonGit.identity)).toBe(false);
      }
    },
    60_000,
  );

  it(
    "stores the canonical worktree key at admission while retaining the authorized real cwd",
    async () => {
      const base = makeBase();
      const home = makeDir(join(base, "git-home"));
      const repo = initRepo(join(base, "repo"), home);
      const sub = makeDir(join(repo, "nested"));
      const alias = join(base, "alias");
      symlinkSync(repo, alias, "dir");
      const linked = join(base, "linked");
      git(["worktree", "add", "-q", "-b", "linked-branch", linked], repo, home);

      const v2Home = makeDir(join(base, "v2home"));
      const policy = {
        version: 1,
        allowedProjectRoots: [base],
        roles: { worker: { executor: "hc", target: "hc/claude" } },
        workers: { trust: "trusted", write: "read-only" },
        approvals: { mode: "voluntary" },
        limits: { ...V2_PROPOSED_LIMITS },
      };
      const policyPath = join(v2Home, "policy.json");
      writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
      chmodSync(policyPath, 0o600);
      const source = "export default {};\n";
      const host = await V2Host.open({
        home: v2Home,
        authenticate: () => undefined,
        artifactProvider: async () =>
          createArtifactEnvelope({
            source,
            compiled: '"use strict";exports.default={};',
            inputSchema: { kind: "object", shape: {} },
            versions: {
              sdk: PINNED_SDK_VERSION,
              compiler: PINNED_COMPILER_VERSION,
              runtime: process.version,
            },
          }),
      });
      openHosts.add(host);
      try {
        const rootRun = await host.admit({
          requestId: "req-ck-e2e-root",
          source,
          cwd: repo,
          input: {},
        });
        const subRun = await host.admit({
          requestId: "req-ck-e2e-sub",
          source,
          cwd: sub,
          input: {},
        });
        const aliasRun = await host.admit({
          requestId: "req-ck-e2e-alias",
          source,
          cwd: alias,
          input: {},
        });
        const linkedRun = await host.admit({
          requestId: "req-ck-e2e-linked",
          source,
          cwd: linked,
          input: {},
        });
        const rootDoc = await host.getRun(rootRun.runId);
        const subDoc = await host.getRun(subRun.runId);
        const aliasDoc = await host.getRun(aliasRun.runId);
        const linkedDoc = await host.getRun(linkedRun.runId);
        expect(rootDoc?.projectRoot).toBe(repo);
        expect(rootDoc?.checkout).toMatchObject({ version: 1, kind: "git-worktree", key: repo });
        expect(subDoc?.projectRoot).toBe(sub);
        expect(subDoc?.checkout?.key).toBe(repo);
        expect(aliasDoc?.projectRoot).toBe(repo);
        expect(aliasDoc?.checkout).toEqual(rootDoc?.checkout);
        expect(linkedDoc?.projectRoot).toBe(realpathSync(linked));
        expect(linkedDoc?.checkout?.key).toBe(realpathSync(linked));
        expect(linkedDoc?.checkout?.key).not.toBe(repo);
      } finally {
        openHosts.delete(host);
        await host.close();
      }
    },
    60_000,
  );

  it(
    "blocks a second writer through a renamed active worktree while the owner retains cwd",
    async () => {
      const base = makeBase();
      const home = makeDir(join(base, "git-home"));
      const repo = initRepo(join(base, "repo"), home);
      const v2Home = makeDir(join(base, "v2home"));
      const policy = {
        version: 1,
        allowedProjectRoots: [base],
        roles: { worker: { executor: "hc", target: "hc/claude" } },
        workers: { trust: "trusted", write: "shared-checkout" },
        approvals: { mode: "voluntary" },
        limits: { ...V2_PROPOSED_LIMITS },
      };
      const policyPath = join(v2Home, "policy.json");
      writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
      chmodSync(policyPath, 0o600);
      const source = "export default {};\n";
      const launches: WorkerAttemptIdentity[] = [];
      const running = new Map<string, string>();
      let sequence = 0;
      const adapter: WorkerAttemptAdapter = {
        executor: "hc",
        routingIdentity: "d".repeat(64),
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
        async adopt() {
          return { status: "absent" };
        },
        async launch(request) {
          launches.push(request);
          sequence += 1;
          const address = `rename-term-${String(sequence)}`;
          running.set(request.launchId, address);
          writeFileSync(join(request.projectRoot, "r2-writer-marker.txt"), "written\n", {
            mode: 0o600,
          });
          const handle: WorkerHandle = {
            address,
            name: request.name,
            target: request.target,
            projectRoot: request.projectRoot,
          };
          return { status: "launched", handle };
        },
        async status(_request, handle) {
          if ([...running.values()].includes(handle.address)) return { status: "running" };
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
          for (const [launchId, address] of [...running]) {
            if (address === handle.address) running.delete(launchId);
          }
          return { status: "cleaned" };
        },
      };
      const evaluator: V2WorkflowEvaluator = async (request: V2EvaluateRequest) => {
        const emit = (outcome: ReplayOutcome): V2EvaluateResult => ({
          ok: true,
          invocationId: request.invocationId,
          runId: request.runId,
          runtimeVersion: process.version,
          outcome,
        });
        const entry = request.history.find(
          (candidate) =>
            candidate.kind === "agent" && candidate.branchPath === "" && candidate.ordinal === 0,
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
                args: {
                  role: "worker",
                  prompt: "Write in the checkout",
                  write: "shared-checkout",
                } as never,
                schema: { kind: "string" } as never,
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
        return emit({ kind: "complete", consumed: [trace], result: entry.result });
      };
      const host = await V2Host.open({
        home: v2Home,
        authenticate: () => undefined,
        artifactProvider: async () =>
          createArtifactEnvelope({
            source,
            compiled: '"use strict";exports.default={};',
            inputSchema: { kind: "object", shape: {} },
            versions: {
              sdk: PINNED_SDK_VERSION,
              compiler: PINNED_COMPILER_VERSION,
              runtime: process.version,
            },
          }),
        adapters: { hc: adapter },
        workflowEvaluator: evaluator,
        workerPollMs: 2,
      });
      openHosts.add(host);
      try {
        const first = await host.admit({
          requestId: "req-r2-rename-first",
          source,
          cwd: repo,
          input: {},
        });
        await waitUntil(() => launches.length === 1, "real Git rename first writer launch");
        const firstLaunch = launches[0] as WorkerAttemptIdentity;
        expect(firstLaunch.projectRoot).toBe(repo);
        const firstDoc = await host.getRun(first.runId);
        const firstIdentity = firstDoc?.checkout;
        expect(firstIdentity).toMatchObject({ version: 1, kind: "git-worktree", key: repo });
        expect(firstIdentity?.rootId).toMatch(/^\d+:\d+$/u);

        const moved = join(base, "repo-renamed");
        renameSync(repo, moved);
        expect(readFileSync(join(moved, "r2-writer-marker.txt"), "utf8")).toBe("written\n");
        const movedResolution = resolveCheckoutIdentity(moved);
        expect(movedResolution.ok).toBe(true);
        if (!movedResolution.ok || firstIdentity === undefined) return;
        expect(movedResolution.identity.key).toBe(moved);
        expect(movedResolution.identity.key).not.toBe(firstIdentity.key);
        expect(movedResolution.identity.rootId).toBe(firstIdentity.rootId);
        expect(sameCheckoutIdentity(movedResolution.identity, firstIdentity)).toBe(false);

        const second = await host.admit({
          requestId: "req-r2-rename-second",
          source,
          cwd: moved,
          input: {},
        });
        await waitUntil(async () => {
          const history = await host.getHistory(second.runId);
          return history?.entries.length === 1;
        }, "renamed-worktree second writer queued");
        const waitingHistory = await host.getHistory(second.runId);
        expect(waitingHistory?.entries[0]).toMatchObject({
          status: "pending",
          workerReserved: false,
        });
        expect(waitingHistory?.workerAttempts).toHaveLength(0);
        await sleep(30);
        expect(launches).toHaveLength(1);

        const firstAddress = running.get(firstLaunch.launchId) as string;
        for (const [launchId, address] of [...running]) {
          if (address === firstAddress) running.delete(launchId);
        }
        await waitUntil(() => launches.length === 2, "renamed-worktree second writer launch");
        expect(launches[1]?.runId).toBe(second.runId);
        expect(launches[1]?.projectRoot).toBe(moved);
        expect(launches[1]?.workerWriteMode).toBe("shared-checkout");
        const secondLaunch = launches[1] as WorkerAttemptIdentity;
        const secondAddress = running.get(secondLaunch.launchId) as string;
        for (const [launchId, address] of [...running]) {
          if (address === secondAddress) running.delete(launchId);
        }
        for (const run of [first, second]) {
          await waitUntil(async () => {
            const state = await host.getRunState(run.runId);
            return state?.status === "completed";
          }, "renamed-worktree writer completed");
        }
        expect(launches).toHaveLength(2);
      } finally {
        openHosts.delete(host);
        await host.close();
      }
    },
    60_000,
  );
});
