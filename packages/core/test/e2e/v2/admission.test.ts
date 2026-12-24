/**
 * Phase 7 E2E verification: authorization and atomic admission with the real isolated compiler.
 *
 * Runs only through the separate E2E project after a build:
 *   npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/admission.test.ts
 *
 * Every scenario uses an isolated temporary project/home; no executor is launched (the root task
 * is held at its pre-handler barrier), no repository state is written and no v1 state is touched.
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { ArgosV2Error } from "../../../src/v2/errors.js";
import { cleanupNativeMonitorCache } from "../../../src/v2/platform/isolation.js";
import { createArtifactEnvelope } from "../../../src/v2/evaluator/artifact.js";
import { encodeUtf8, sha256HexBytes } from "../../../src/v2/json.js";
import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";
import { V2Host, type V2Clock } from "../../../src/v2/durable/host.js";
import {
  PINNED_COMPILER_VERSION,
  PINNED_SDK_VERSION,
} from "../../../src/v2/evaluator/compiler.js";
import { artifactDigestOf } from "../../../src/v2/durable/artifacts.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const reviewSource = readFileSync(join(repoRoot, "packages/sdk/examples/review.ts"), "utf8");
const NOW = 1_700_000_000_000;
const DEFAULT_ROLES = {
  planner: { executor: "hc", target: "hc/claude-opus-high" },
  reviewer: { executor: "hc", target: "hc/reviewer" },
};

const tempDirs: string[] = [];
const openHosts = new Set<V2Host>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  chmodSync(dir, 0o700);
  return dir;
}

interface Fixture {
  readonly base: string;
  readonly homeDir: string;
  readonly projectsRoot: string;
  readonly projectA: string;
  readonly projectB: string;
  readonly outside: string;
}

function makeFixture(): Fixture {
  const base = makeTempDir("argos-v2-e2e-admission-");
  const homeDir = join(base, "v2home");
  mkdirSync(homeDir, { mode: 0o700 });
  chmodSync(homeDir, 0o700);
  const projectsRoot = join(base, "projects");
  const projectA = join(projectsRoot, "project-a");
  const projectB = join(projectsRoot, "project-b");
  mkdirSync(projectA, { recursive: true, mode: 0o700 });
  mkdirSync(projectB, { recursive: true, mode: 0o700 });
  chmodSync(projectsRoot, 0o700);
  const outside = makeTempDir("argos-v2-e2e-outside-");
  const fx: Fixture = { base, homeDir, projectsRoot, projectA, projectB, outside };
  writeAttemptPolicy(fx);
  return fx;
}

function writeAttemptPolicy(
  fx: Fixture,
  overrides: {
    readonly roots?: readonly string[];
    readonly roles?: Record<string, { readonly executor: string; readonly target: string }>;
    readonly approvals?: { readonly mode: string };
    readonly limits?: Record<string, unknown>;
  } = {},
): void {
  const limitsObject: Record<string, unknown> = { ...V2_PROPOSED_LIMITS };
  for (const key of Object.keys(overrides.limits ?? {})) {
    limitsObject[key] = overrides.limits?.[key];
  }
  const policy = {
    version: 1,
    allowedProjectRoots: [...(overrides.roots ?? [fx.projectsRoot])],
    roles: overrides.roles ?? DEFAULT_ROLES,
    workers: { trust: "trusted", write: "read-only" },
    approvals: overrides.approvals ?? { mode: "voluntary" },
    limits: limitsObject,
  };
  const path = join(fx.homeDir, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

async function openHost(
  fx: Fixture,
  options: { readonly clock?: V2Clock } = {},
): Promise<V2Host> {
  const host = await V2Host.open({
    home: fx.homeDir,
    clock: options.clock ?? { now: () => NOW },
    authenticate: () => undefined,
  });
  openHosts.add(host);
  return host;
}

async function closeHost(host: V2Host): Promise<void> {
  if (!openHosts.delete(host)) return;
  await host.close();
}

async function expectReject(promise: Promise<unknown>, code: string): Promise<ArgosV2Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ArgosV2Error);
    const v2 = error as ArgosV2Error;
    expect(v2.code, v2.message).toBe(code);
    return v2;
  }
  throw new Error(`expected an ArgosV2Error with code ${code}`);
}

afterEach(async () => {
  for (const host of [...openHosts]) {
    openHosts.delete(host);
    try {
      await host.close();
    } catch {
      // A failed Session may already be closed.
    }
  }
  cleanupNativeMonitorCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Argos v2 E2E admission with the real isolated compiler", () => {
  it(
    "freezes a real compiled artifact atomically, preserves exact BOM source and replays one run across reopen",
    async () => {
      const fx = makeFixture();
      const host = await openHost(fx);
      const input = { goal: "Review the login flow" };
      const request = {
        requestId: "review-42",
        source: reviewSource,
        cwd: fx.projectA,
        input,
      };
      const admitted = await host.admit(request);
      expect(admitted.status).toBe("queued");
      expect(Object.keys(admitted).sort()).toEqual(["runId", "status"]);

      const counts = await host.inspectCounts();
      expect(counts.tasks).toMatchObject({ total: 1, live: 1, root: 1 });
      expect(counts.documents).toEqual({
        runs: 1,
        artifacts: 1,
        receipts: 1,
        events: 1,
        indexes: 1,
      });
      expect(counts.indexRunIds).toEqual([admitted.runId]);

      const run = await host.getRun(admitted.runId);
      expect(run).toBeDefined();
      if (run === undefined) return;
      expect(run.projectRoot).toBe(realpathSync(fx.projectA));
      expect(run.projectMatchedRoot).toBe(realpathSync(fx.projectsRoot));
      expect(run.input).toEqual(input);
      expect(run.submittedOptions).toEqual({ limits: {}, requireCostCap: false });
      expect(run.policy.roles).toEqual(DEFAULT_ROLES);
      expect(run.policy.limits).toEqual(V2_PROPOSED_LIMITS);
      expect(run.versions).toEqual({
        sdk: PINNED_SDK_VERSION,
        compiler: PINNED_COMPILER_VERSION,
        runtime: process.version,
      });

      const artifact = await host.getArtifact(run.artifactDigest);
      expect(artifact).toBeDefined();
      if (artifact === undefined) return;
      expect(artifact.source.content).toBe(reviewSource);
      expect(artifact.source.bytes).toBe(encodeUtf8(reviewSource).byteLength);
      expect(artifact.source.sha256).toBe(sha256HexBytes(encodeUtf8(reviewSource)));
      expect(artifact.compiled.content).toContain('require("@thaodangspace/argos-sdk")');
      expect(artifact.compiled.sha256).toBe(sha256HexBytes(encodeUtf8(artifact.compiled.content)));
      expect(artifact.inputSchema).toEqual({
        kind: "object",
        shape: { goal: { kind: "string" } },
      });
      expect(artifact.versions).toEqual(run.versions);
      expect(artifactDigestOf(artifact)).toBe(run.artifactDigest);

      const events = await host.getEvents(admitted.runId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        runId: admitted.runId,
        cursor: 1,
        at: NOW,
        event: { kind: "run_admitted" },
      });
      expect(JSON.stringify(events)).not.toContain("Review the login flow");
      const receipt = await host.getReceipt("review-42");
      expect(receipt?.runId).toBe(admitted.runId);
      expect(receipt?.requestDigest).toBe(run.requestDigest);
      expect(JSON.stringify(receipt)).not.toContain(reviewSource);

      const task = await host.getTaskRecord(run.rootTaskId);
      expect(task?.kind).toBe("argos.v2.root");
      expect(task?.state.status).toBe("pending");
      if (task !== undefined && "checkpoint" in task.state) {
        expect(task.state.checkpoint).toEqual({ phase: "hold", admittedAt: NOW });
      }

      // Sequential duplicate avoids any new compile or durable write.
      expect(await host.admit(request)).toEqual(admitted);
      expect(await host.inspectCounts()).toEqual(counts);

      // Exact BOM source bytes are preserved in the artifact and digest.
      const bomSource = `\uFEFF${reviewSource}`;
      const bom = await host.admit({
        requestId: "review-bom",
        source: bomSource,
        cwd: fx.projectA,
        input,
      });
      const bomRun = await host.getRun(bom.runId);
      expect(bomRun?.artifactDigest).not.toBe(run.artifactDigest);
      const bomArtifact = await host.getArtifact(bomRun?.artifactDigest ?? "");
      expect(bomArtifact?.source.content).toBe(bomSource);
      expect(bomArtifact?.source.bytes).toBe(encodeUtf8(bomSource).byteLength);
      expect(bomArtifact?.source.sha256).toBe(sha256HexBytes(encodeUtf8(bomSource)));
      expect(bomArtifact?.source.sha256).not.toBe(artifact.source.sha256);
      const afterBom = await host.inspectCounts();
      expect(afterBom.tasks.total).toBe(2);
      expect(afterBom.documents).toEqual({
        runs: 2,
        artifacts: 2,
        receipts: 2,
        events: 2,
        indexes: 1,
      });

      // Reopen the same home: the frozen artifact and receipt survive and replay without recompiling.
      await closeHost(host);
      const reopened = await openHost(fx, { clock: { now: () => NOW + 500_000 } });
      expect(await reopened.admit(request)).toEqual(admitted);
      expect(await reopened.inspectCounts()).toEqual(afterBom);
      expect((await reopened.getRun(admitted.runId))?.requestDigest).toBe(run.requestDigest);
      expect((await reopened.getEvents(admitted.runId)).length).toBe(1);
      expect(statSync(fx.homeDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(fx.homeDir, "argos.sqlite")).mode & 0o777).toBe(0o600);
    },
    120_000,
  );

  it(
    "serializes concurrent duplicate requests and rejects conflicts, invalid input, authorization and byte refusals",
    async () => {
      const fx = makeFixture();
      const host = await openHost(fx);
      const goal = { goal: "Review the login flow" };
      const baseRequest = {
        requestId: "review-base",
        source: reviewSource,
        cwd: fx.projectA,
        input: goal,
      };
      const base = await host.admit(baseRequest);
      expect(base.status).toBe("queued");

      // Concurrent duplicate: both may compile, but exactly one run/task/receipt/event is created.
      const duplicateRequest = {
        requestId: "review-dup",
        source: reviewSource,
        cwd: fx.projectA,
        input: goal,
      };
      const [dupLeft, dupRight] = await Promise.all([
        host.admit(duplicateRequest),
        host.admit(duplicateRequest),
      ]);
      expect(dupLeft.runId).toBe(dupRight.runId);
      const afterDup = await host.inspectCounts();
      expect(afterDup.tasks).toMatchObject({ total: 2, live: 2, root: 2 });
      expect(afterDup.documents).toEqual({
        runs: 2,
        artifacts: 1,
        receipts: 2,
        events: 2,
        indexes: 1,
      });

      // Changed source, input, project and BOM source all conflict against the same receipt.
      for (const changed of [
        { ...baseRequest, source: `${reviewSource}\n// edited\n` },
        { ...baseRequest, input: { goal: "different goal" } },
        { ...baseRequest, cwd: fx.projectB },
        { ...baseRequest, source: `\uFEFF${reviewSource}` },
      ]) {
        await expectReject(host.admit(changed), "request_conflict");
      }
      expect(await host.inspectCounts()).toEqual(afterDup);

      // Invalid input is refused after the schema is extracted from the real artifact.
      await expectReject(
        host.admit({
          requestId: "review-bad-input",
          source: reviewSource,
          cwd: fx.projectA,
          input: {},
        }),
        "invalid_request",
      );
      expect(await host.inspectCounts()).toEqual(afterDup);

      // A symlink inside the allowed root pointing outside is not allowed.
      const escapeLink = join(fx.projectA, "escape");
      symlinkSync(fx.outside, escapeLink);
      await expectReject(
        host.admit({
          requestId: "review-escape",
          source: reviewSource,
          cwd: escapeLink,
          input: goal,
        }),
        "project_not_allowed",
      );
      expect(await host.inspectCounts()).toEqual(afterDup);

      // Mandatory approval policy is refused before any compile.
      writeAttemptPolicy(fx, { approvals: { mode: "mandatory" } });
      await expectReject(
        host.admit({ requestId: "review-mandatory", source: reviewSource, cwd: fx.projectA, input: goal }),
        "mandatory_approval_unsupported",
      );
      writeAttemptPolicy(fx);
      expect(await host.inspectCounts()).toEqual(afterDup);

      // Current policy revocations override frozen grants; later grants never broaden a frozen run.
      expect((await host.recheckDispatch(base.runId, "reviewer")).grant).toEqual(
        DEFAULT_ROLES.reviewer,
      );
      writeAttemptPolicy(fx, { roles: { planner: DEFAULT_ROLES.planner } });
      await expectReject(host.recheckDispatch(base.runId, "reviewer"), "policy_denied");
      writeAttemptPolicy(fx, {
        roles: {
          planner: DEFAULT_ROLES.planner,
          reviewer: { executor: "hc", target: "hc/reviewer-other" },
        },
      });
      await expectReject(host.recheckDispatch(base.runId, "reviewer"), "policy_denied");
      writeAttemptPolicy(fx, {
        roles: {
          ...DEFAULT_ROLES,
          "missing-role": { executor: "hc", target: "hc/claude" },
        },
      });
      await expectReject(host.recheckDispatch(base.runId, "missing-role"), "policy_denied");
      writeAttemptPolicy(fx);
      expect((await host.recheckDispatch(base.runId, "planner")).grant.executor).toBe("hc");

      // A required cost cap is refused without compiling or writing anything.
      await expectReject(
        host.admit({
          requestId: "review-cost-cap",
          source: reviewSource,
          cwd: fx.projectA,
          input: goal,
          options: { requireCostCap: true },
        }),
        "resource_limit_unavailable",
      );
      expect(await host.inspectCounts()).toEqual(afterDup);

      // Source and input byte exhaustion are refused against the current operator policy.
      writeAttemptPolicy(fx, { limits: { maxSourceBytes: 32 } });
      await expectReject(
        host.admit({ requestId: "review-source-big", source: reviewSource, cwd: fx.projectA, input: goal }),
        "source_too_large",
      );
      writeAttemptPolicy(fx, { limits: { maxJsonValueBytes: 8 } });
      await expectReject(
        host.admit({ requestId: "review-input-big", source: reviewSource, cwd: fx.projectA, input: goal }),
        "json_too_large",
      );
      writeAttemptPolicy(fx);
      expect(await host.inspectCounts()).toEqual(afterDup);
    },
    120_000,
  );

  it(
    "rolls back the complete admission transaction when storage rejects the task write with the real compiler",
    async () => {
      const fx = makeFixture();
      const host = await openHost(fx);
      const dbPath = join(fx.homeDir, "argos.sqlite");
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TRIGGER argos_v2_e2e_fail_task BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'argos v2 e2e rollback'); END;",
        );
      } finally {
        db.close();
      }

      await expect(
        host.admit({
          requestId: "review-rollback",
          source: reviewSource,
          cwd: fx.projectA,
          input: { goal: "Review the login flow" },
        }),
      ).rejects.toMatchObject({ code: "internal_error" });
      openHosts.delete(host);
      try {
        await host.close();
      } catch {
        // The failed Session may already be closed.
      }
      const cleanupDb = new DatabaseSync(dbPath);
      try {
        cleanupDb.exec("DROP TRIGGER IF EXISTS argos_v2_e2e_fail_task;");
      } finally {
        cleanupDb.close();
      }

      const reopened = await openHost(fx);
      const counts = await reopened.inspectCounts();
      expect(counts.tasks.total).toBe(0);
      expect(counts.documents).toEqual({
        runs: 0,
        artifacts: 0,
        receipts: 0,
        events: 0,
        indexes: 0,
      });
      expect(counts.indexRunIds).toEqual([]);
      expect(await reopened.getReceipt("review-rollback")).toBeUndefined();
      expect(await reopened.listRunIds()).toEqual([]);
      // The artifact for this source was never published; a controlled helper artifact schema is
      // checked through the same key derivation, and no document exists for that key.
      const expected = createArtifactEnvelope({
        source: reviewSource,
        compiled: "probe-compiled",
        inputSchema: { kind: "object", shape: { goal: { kind: "string" } } },
        versions: {
          sdk: PINNED_SDK_VERSION,
          compiler: PINNED_COMPILER_VERSION,
          runtime: process.version,
        },
      });
      expect(await reopened.getArtifact(artifactDigestOf(expected))).toBeUndefined();
    },
    120_000,
  );
});
