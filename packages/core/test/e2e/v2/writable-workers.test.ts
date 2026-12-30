/**
 * Phase 1 writable-workers process tests: offline validation without a home, legacy fixture hash
 * and replay compatibility, fail-closed unsupported intents, changed-intent replay divergence
 * before dispatch, and completed/unfinished restart with zero relaunch.
 *
 * Runs only through the E2E project after `npm run build`:
 *   npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/writable-workers.test.ts
 *
 * Every home, project and temp root is fresh and synthetic; no real user home, hc state, socket or
 * network service is touched. The production isolated helper and bundled SDK runtime asset are
 * used for validation/replay.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  V2_PROPOSED_LIMITS,
} from "../../../src/v2/limits.js";
import { V2Host } from "../../../src/v2/durable/host.js";
import {
  evaluatorHistory,
  historyDocumentBytes,
  validateHistoryDocument,
} from "../../../src/v2/durable/history.js";
import {
  createIsolatedWorkflowEvaluator,
  type V2EvaluateRequest,
  type V2WorkflowEvaluator,
} from "../../../src/v2/durable/root.js";
import { validateWorkflowSource } from "../../../src/v2/evaluator/supervisor.js";
import { createArtifactEnvelope } from "../../../src/v2/evaluator/artifact.js";
import {
  validateArtifactEnvelope,
  type ArtifactEnvelope,
} from "../../../src/v2/contracts.js";
import { canonicalJson, canonicalJsonDigest } from "../../../src/v2/json.js";
import { createTestWorkerPort } from "../../v2/fakes/worker.js";
import { createFakeHcPort } from "../../v2/fakes/hc.js";
import { createHcWorkerAdapter } from "../../../src/v2/adapters/hc.js";
import { encodeFramedStructuredResult } from "../../../src/v2/adapters/result.js";
import { legacyWritableWorkersFixture } from "../../v2/fixtures/writable-workers-legacy.js";

const fixture = legacyWritableWorkersFixture;
const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const cliEntry = join(repoRoot, "packages/cli/dist/index.js");
const reviewPath = join(repoRoot, "packages/sdk/examples/review.ts");
const NOW = 1_700_000_000_000;

const tempDirs: string[] = [];

function makeTempRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  chmodSync(root, 0o700);
  tempDirs.push(root);
  return root;
}

function snapshotTree(root: string): string[] {
  if (!existsSync(root)) return [];
  const entries: string[] = [];
  const walk = (dir: string, relative: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = relative === "" ? name : `${relative}/${name}`;
      const info = statSync(full);
      entries.push(`${rel}:${info.isDirectory() ? "dir" : "file"}:${info.size}`);
      if (info.isDirectory()) walk(full, rel);
    }
  };
  walk(root, "");
  return entries;
}

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
}

function makeFixture(write: "read-only" | "shared-checkout" = "read-only"): Fixture {
  const base = makeTempRoot("argos-v2-writable-workers-");
  const home = join(base, "v2home");
  const project = join(base, "project");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(project, { recursive: true, mode: 0o700 });
  chmodSync(project, 0o700);
  const policy = {
    version: 1,
    allowedProjectRoots: [project],
    roles: {
      planner: { executor: "hc", target: "hc/planner" },
      reviewer: { executor: "hc", target: "hc/reviewer" },
    },
    workers: { trust: "trusted", write },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  return { base, home, project };
}

async function flushUntil(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
}

async function waitTerminal(host: V2Host, runId: string) {
  let state: Awaited<ReturnType<V2Host["getRunState"]>>;
  await flushUntil(async () => {
    state = await host.getRunState(runId);
    return (
      state !== undefined &&
      (state.status === "completed" ||
        state.status === "failed" ||
        state.status === "suspended" ||
        state.status === "cancelled")
    );
  }, "terminal state");
  return state as NonNullable<typeof state>;
}

function cloneFixtureArtifact(artifact: unknown): ArtifactEnvelope {
  return JSON.parse(JSON.stringify(artifact)) as ArtifactEnvelope;
}

/**
 * Derive a same-host artifact from an immutable captured fixture by substituting only the
 * runtime version label and recomputing the dependent digest through the production envelope.
 */
function deriveArtifactForRuntime(
  capturedArtifact: unknown,
  runtime: string,
): { readonly artifact: ArtifactEnvelope; readonly digest: string } {
  const original = validateArtifactEnvelope(JSON.parse(JSON.stringify(capturedArtifact)) as never);
  const artifact = createArtifactEnvelope({
    source: original.source.content,
    compiled: original.compiled.content,
    inputSchema: original.inputSchema,
    versions: { ...original.versions, runtime },
  });
  return { artifact, digest: canonicalJsonDigest(artifact) };
}

/**
 * Derive the matching same-host history metadata by substituting only the runtime label and the
 * artifact digest reference; operation entries and their immutable hashes stay untouched.
 */
function deriveHistoryForRuntime(
  capturedHistory: unknown,
  runtime: string,
  artifactDigest: string,
): {
  readonly history: ReturnType<typeof validateHistoryDocument>;
  readonly canonical: string;
  readonly digest: string;
  readonly bytes: number;
} {
  const clone = JSON.parse(JSON.stringify(capturedHistory)) as Record<string, unknown>;
  const versions = clone["versions"];
  if (typeof versions !== "object" || versions === null || Array.isArray(versions)) {
    throw new Error("captured history versions are missing");
  }
  clone["versions"] = { ...(versions as Record<string, unknown>), runtime };
  clone["artifactDigest"] = artifactDigest;
  const runId = clone["runId"];
  if (typeof runId !== "string") throw new Error("captured history runId is missing");
  const history = validateHistoryDocument(clone, runId);
  return {
    history,
    canonical: canonicalJson(history),
    digest: canonicalJsonDigest(history),
    bytes: historyDocumentBytes(history),
  };
}

function workerPort(calls: { role: string; operationKey: string }[] = []) {
  return createTestWorkerPort({
    executor: "hc",
    respond: async (request) => {
      calls.push({ role: request.role, operationKey: request.operationKey });
      if (request.role === "planner") return { status: "settled", value: { area: "auth" } };
      if (request.role === "reviewer") return { status: "settled", value: { ok: true } };
      return { status: "failed", failure: { code: "operation_failed", message: "unknown role" } };
    },
  });
}

function operationProjection(history: ReturnType<typeof validateHistoryDocument>) {
  return history.entries.map((entry) => ({
    branchPath: entry.branchPath,
    ordinal: entry.ordinal,
    kind: entry.kind,
    args: entry.args,
    argDigest: entry.argDigest,
    schemaDigest: entry.schemaDigest,
    result: entry.result,
    status: entry.status,
  }));
}

const oldCompletedHistory = validateHistoryDocument(
  fixture.completed.history,
  fixture.completed.history.runId,
);
const oldUnfinishedHistory = validateHistoryDocument(
  fixture.unfinished.history,
  fixture.unfinished.history.runId,
);

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("writable-workers Phase 1 compatibility and fail-closed gates", () => {
  it(
    "W01/W04 offline CLI validate accepts old review and new writable syntax without a home and refuses invalid modes",
    () => {
      expect(existsSync(cliEntry), "run npm run build before the E2E writable-workers suite").toBe(true);
      const root = makeTempRoot("argos-v2-writable-workers-cli-");
      const home = join(root, "home");
      const v2Home = join(root, "v2home");
      const tmpRoot = join(root, "tmp");
      for (const dir of [home, v2Home, tmpRoot]) {
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
      }
      const env: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: home,
        ARGOS_HOME: home,
        ARGOS_V2_HOME: v2Home,
        TMPDIR: tmpRoot,
        LANG: "C",
        LC_ALL: "C",
        TZ: "UTC",
      };
      const validate = (sourceFile: string) =>
        spawnSync(process.execPath, [cliEntry, "validate", sourceFile, "--json"], {
          cwd: repoRoot,
          env,
          encoding: "utf8",
          timeout: 60_000,
        });

      const oldReview = validate(reviewPath);
      expect(oldReview.status, oldReview.stderr).toBe(0);
      expect(oldReview.stderr).toBe("");
      const oldReport = JSON.parse(oldReview.stdout) as Record<string, unknown>;
      expect(oldReport["valid"]).toBe(true);
      expect(oldReport["source"]).toEqual({
        bytes: fixture.review.sourceBytes,
        sha256: fixture.review.sourceSha256,
      });
      expect(oldReport["compiled"]).toEqual({
        bytes: fixture.review.compiledBytes,
        sha256: fixture.review.compiledSha256,
      });
      expect(oldReport["inputSchemaDigest"]).toBe(fixture.review.inputSchemaDigest);
      expect(oldReport["versions"]).toEqual({
        sdk: fixture.review.versions.sdk,
        compiler: fixture.review.versions.compiler,
        runtime: process.version,
      });
      expect(oldReview.stdout).not.toContain("run(ctx");
      expect(snapshotTree(home)).toEqual([]);
      expect(snapshotTree(v2Home)).toEqual([]);
      expect(snapshotTree(tmpRoot)).toEqual([]);

      const writableSource = (write: string): string =>
        [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "export default workflow({",
          "  input: z.object({ goal: z.string() }),",
          "  async run(ctx, { goal }) {",
          "    const plan = await ctx.agent({ role: 'planner', prompt: goal, write: '" + write + "', output: z.object({ area: z.string() }) });",
          "    const rows = await ctx.parallel(['auth'], async area => {",
          "      return ctx.agent({ role: 'reviewer', prompt: `Review ${area}`, write: '" + write + "', output: z.object({ ok: z.boolean() }) });",
          "    }, { concurrency: 1 });",
          "    return { plan, rows };",
          "  },",
          "});",
          "",
        ].join("\n");

      for (const write of ["read-only", "shared-checkout", "isolated-worktree"]) {
        const file = join(root, `writable-${write}.ts`);
        writeFileSync(file, writableSource(write), { mode: 0o600 });
        const result = validate(file);
        expect(result.status, `${write}: ${result.stderr}`).toBe(0);
        expect(result.stderr).toBe("");
        const report = JSON.parse(result.stdout) as Record<string, unknown>;
        expect(report["valid"], write).toBe(true);
        expect(report["inputSchemaDigest"], write).toBe(fixture.review.inputSchemaDigest);
        expect(result.stdout).not.toContain("Plan");
      }

      const invalidSource = (write: string): string =>
        [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "export default workflow({",
          "  input: z.object({ goal: z.string() }),",
          "  async run(ctx, { goal }) {",
          "    const plan = await ctx.agent({ role: 'planner', prompt: goal, write: " + write + ", output: z.object({ area: z.string() }) });",
          "    return { plan };",
          "  },",
          "});",
          "",
        ].join("\n");
      for (const [label, literal] of [
        ["unknown", "'shared'"],
        ["malformed-number", "1"],
        ["malformed-null", "null"],
      ] as const) {
        const file = join(root, `invalid-${label}.ts`);
        writeFileSync(file, invalidSource(literal), { mode: 0o600 });
        const result = validate(file);
        expect(result.status, `${label}: ${result.stderr}`).toBe(2);
        const report = JSON.parse(result.stdout) as Record<string, unknown>;
        expect(report["valid"], label).toBe(false);
        expect(report["code"], label).toBe("compilation_failed");
        expect(JSON.stringify(report), label).not.toContain("Plan");
        expect(result.stdout, label).not.toContain("write:");
      }
      expect(snapshotTree(home)).toEqual([]);
      expect(snapshotTree(v2Home)).toEqual([]);
      expect(snapshotTree(tmpRoot)).toEqual([]);
    },
    120_000,
  );

  it(
    "replays captured legacy completed and unfinished fixtures with identical hashes and zero relaunch",
    async () => {
      const legacyArtifact = createArtifactEnvelope({
        source: fixture.completed.artifact.source.content,
        compiled: fixture.completed.artifact.compiled.content,
        inputSchema: fixture.completed.artifact.inputSchema,
        versions: fixture.completed.artifact.versions,
      });
      expect(canonicalJsonDigest(legacyArtifact)).toBe(fixture.completed.artifactDigest);
      expect(validateHistoryDocument(fixture.completed.history, fixture.completed.history.runId)).toMatchObject({
        runId: fixture.completed.history.runId,
        status: "completed",
      });
      expect(canonicalJson(oldCompletedHistory)).toBe(fixture.completed.historyCanonical);
      expect(canonicalJsonDigest(oldCompletedHistory)).toBe(fixture.completed.historyDigest);
      expect(historyDocumentBytes(oldCompletedHistory)).toBe(fixture.completed.historyBytes);
      expect(canonicalJson(oldUnfinishedHistory)).toBe(fixture.unfinished.historyCanonical);
      expect(canonicalJsonDigest(oldUnfinishedHistory)).toBe(fixture.unfinished.historyDigest);
      expect(historyDocumentBytes(oldUnfinishedHistory)).toBe(fixture.unfinished.historyBytes);
      expect(operationProjection(oldCompletedHistory)).toEqual(
        fixture.completed.history.entries.map((entry) => ({
          branchPath: entry.branchPath,
          ordinal: entry.ordinal,
          kind: entry.kind,
          args: entry.args,
          argDigest: entry.argDigest,
          schemaDigest: entry.schemaDigest,
          result: entry.result,
          status: entry.status,
        })),
      );

      const sameHostCompletedArtifact = deriveArtifactForRuntime(
        fixture.completed.artifact,
        process.version,
      );
      const sameHostCompletedHistory = deriveHistoryForRuntime(
        fixture.completed.history,
        process.version,
        sameHostCompletedArtifact.digest,
      );
      expect(sameHostCompletedArtifact.artifact.versions).toEqual({
        ...fixture.completed.artifact.versions,
        runtime: process.version,
      });
      expect(sameHostCompletedArtifact.artifact.source.content).toBe(
        fixture.completed.artifact.source.content,
      );
      expect(sameHostCompletedArtifact.artifact.compiled.content).toBe(
        fixture.completed.artifact.compiled.content,
      );
      expect(sameHostCompletedHistory.history.versions).toEqual({
        ...fixture.completed.history.versions,
        runtime: process.version,
      });
      expect(sameHostCompletedHistory.history.artifactDigest).toBe(sameHostCompletedArtifact.digest);
      expect(sameHostCompletedHistory.history.entries).toEqual(oldCompletedHistory.entries);
      expect(sameHostCompletedHistory.canonical).toBe(canonicalJson(sameHostCompletedHistory.history));
      expect(sameHostCompletedHistory.digest).toBe(
        canonicalJsonDigest(sameHostCompletedHistory.history),
      );
      expect(sameHostCompletedHistory.bytes).toBe(
        historyDocumentBytes(sameHostCompletedHistory.history),
      );
      if (process.version === fixture.capturedRuntime) {
        expect(sameHostCompletedArtifact.digest).toBe(fixture.completed.artifactDigest);
        expect(sameHostCompletedHistory.canonical).toBe(fixture.completed.historyCanonical);
      } else {
        expect(sameHostCompletedArtifact.digest).not.toBe(fixture.completed.artifactDigest);
        expect(sameHostCompletedHistory.canonical).not.toBe(fixture.completed.historyCanonical);
      }
      expect(operationProjection(sameHostCompletedHistory.history)).toEqual(
        operationProjection(oldCompletedHistory),
      );

      const sameHostUnfinishedArtifact = deriveArtifactForRuntime(
        fixture.unfinished.artifact,
        process.version,
      );
      const sameHostUnfinishedHistory = deriveHistoryForRuntime(
        fixture.unfinished.history,
        process.version,
        sameHostUnfinishedArtifact.digest,
      );
      expect(sameHostUnfinishedHistory.history.artifactDigest).toBe(sameHostUnfinishedArtifact.digest);
      expect(sameHostUnfinishedHistory.history.versions.runtime).toBe(process.version);
      expect(sameHostUnfinishedHistory.canonical).toBe(canonicalJson(sameHostUnfinishedHistory.history));
      expect(sameHostUnfinishedHistory.digest).toBe(
        canonicalJsonDigest(sameHostUnfinishedHistory.history),
      );
      expect(sameHostUnfinishedHistory.bytes).toBe(
        historyDocumentBytes(sameHostUnfinishedHistory.history),
      );
      expect(operationProjection(sameHostUnfinishedHistory.history)).toEqual(
        operationProjection(oldUnfinishedHistory),
      );

      const evaluator = createIsolatedWorkflowEvaluator();
      const completedRunId = "run-ww-replay-completed";
      const completedEntries = evaluatorHistory(sameHostCompletedHistory.history.entries).map((entry) => ({
        ...entry,
        key: `${completedRunId}:${entry.branchPath}:${String(entry.ordinal)}`,
      }));
      const completed = await evaluator({
        invocationId: "inv-ww-replay-completed",
        runId: completedRunId,
        compiled: sameHostCompletedArtifact.artifact.compiled.content,
        input: fixture.completed.input as never,
        history: completedEntries,
        wallMs: 5_000,
        maxFanout: 12,
        maxConcurrentWorkersPerRun: 3,
      });
      expect(completed.ok).toBe(true);
      if (!completed.ok) throw new Error(completed.failure.message);
      expect(completed.runtimeVersion).toBe(process.version);
      expect(completed.outcome.kind).toBe("complete");
      if (completed.outcome.kind !== "complete") throw new Error("legacy completed replay did not complete");
      expect(completed.outcome.result).toEqual(fixture.completed.result);
      expect(completed.outcome.consumed.map((entry) => [entry.branchPath, entry.ordinal, entry.args])).toEqual(
        oldCompletedHistory.entries.map((entry) => [entry.branchPath, entry.ordinal, entry.args]),
      );
      expect(canonicalJson(oldCompletedHistory)).toBe(fixture.completed.historyCanonical);

      const unfinishedRunId = "run-ww-replay-unfinished";
      const unfinishedEntries = evaluatorHistory(sameHostUnfinishedHistory.history.entries).map((entry) => ({
        ...entry,
        key: `${unfinishedRunId}:${entry.branchPath}:${String(entry.ordinal)}`,
      }));
      const unfinished = await evaluator({
        invocationId: "inv-ww-replay-unfinished",
        runId: unfinishedRunId,
        compiled: sameHostUnfinishedArtifact.artifact.compiled.content,
        input: fixture.unfinished.input as never,
        history: unfinishedEntries,
        wallMs: 5_000,
        maxFanout: 12,
        maxConcurrentWorkersPerRun: 3,
      });
      expect(unfinished.ok).toBe(true);
      if (!unfinished.ok) throw new Error(unfinished.failure.message);
      expect(unfinished.outcome.kind).toBe("blocked");
      if (unfinished.outcome.kind !== "blocked") throw new Error("legacy unfinished replay did not block");
      expect(unfinished.outcome.commands).toEqual([]);
      expect(unfinished.outcome.pendingKeys).toEqual([unfinishedEntries[1]?.key]);
      expect(unfinished.outcome.consumed.map((entry) => [entry.branchPath, entry.ordinal, entry.args])).toEqual(
        oldUnfinishedHistory.entries.map((entry) => [entry.branchPath, entry.ordinal, entry.args]),
      );
      expect(canonicalJson(oldUnfinishedHistory)).toBe(fixture.unfinished.historyCanonical);
    },
    120_000,
  );

  it(
    "reopens a legacy completed run with identical hashes and zero launches, and restarts an unfinished reader once",
    async () => {
      const fixtureRun = makeFixture();
      const completedArtifact = deriveArtifactForRuntime(
        fixture.completed.artifact,
        process.version,
      );
      const completedCalls: { role: string; operationKey: string }[] = [];
      const completedHost = await V2Host.open({
        home: fixtureRun.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: workerPort(completedCalls) },
        artifactProvider: async (source: string) => {
          expect(source).toBe(fixture.completed.source);
          return cloneFixtureArtifact(completedArtifact.artifact);
        },
        workerPollMs: 1,
      });
      const admitted = await completedHost.admit({
        requestId: "req-ww-legacy-completed",
        source: fixture.completed.source,
        cwd: fixtureRun.project,
        input: fixture.completed.input,
      });
      const completedState = await waitTerminal(completedHost, admitted.runId);
      expect(completedState.status).toBe("completed");
      expect(completedState.result?.value).toEqual(fixture.completed.result);
      const history = await completedHost.getHistory(admitted.runId);
      expect(history).toBeDefined();
      if (history === undefined) return;
      expect(operationProjection(history)).toEqual(operationProjection(oldCompletedHistory));
      expect(history.artifactDigest).toBe(completedArtifact.digest);
      expect(history.versions).toEqual({
        ...fixture.completed.artifact.versions,
        runtime: process.version,
      });
      const run = await completedHost.getRun(admitted.runId);
      const artifact = await completedHost.getArtifact(run?.artifactDigest ?? "");
      expect(canonicalJsonDigest(artifact)).toBe(completedArtifact.digest);
      expect(completedCalls.map((call) => call.role)).toEqual(["planner", "reviewer"]);
      const beforeReopenCanonical = canonicalJson(history);
      const beforeReopenDigest = canonicalJsonDigest(history);
      await completedHost.close();

      const reopenCalls: { role: string; operationKey: string }[] = [];
      const reopened = await V2Host.open({
        home: fixtureRun.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: workerPort(reopenCalls) },
        artifactProvider: async () => {
          throw new Error("completed reopen must not compile or admit a new artifact");
        },
        workerPollMs: 1,
      });
      try {
        const reopenedState = await reopened.getRunState(admitted.runId);
        expect(reopenedState?.status).toBe("completed");
        expect(reopenedState?.result).toEqual(completedState.result);
        const reopenedHistory = await reopened.getHistory(admitted.runId);
        expect(canonicalJson(reopenedHistory)).toBe(beforeReopenCanonical);
        expect(canonicalJsonDigest(reopenedHistory)).toBe(beforeReopenDigest);
        expect(reopenCalls).toEqual([]);
      } finally {
        await reopened.close();
      }

      const gateRoot = makeFixture();
      const unfinishedArtifact = deriveArtifactForRuntime(
        fixture.unfinished.artifact,
        process.version,
      );
      const gateHost = await V2Host.open({
        home: gateRoot.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: workerPort() },
        artifactProvider: async (source: string) => {
          expect(source).toBe(fixture.unfinished.source);
          return cloneFixtureArtifact(unfinishedArtifact.artifact);
        },
        workerPollMs: 1,
      });
      const gateAdmitted = await gateHost.admit({
        requestId: "req-ww-legacy-unfinished",
        source: fixture.unfinished.source,
        cwd: gateRoot.project,
        input: fixture.unfinished.input,
      });
      await flushUntil(async () => {
        const current = await gateHost.getHistory(gateAdmitted.runId);
        return (
          current !== undefined &&
          current.entries.length === 2 &&
          current.entries[0]?.status === "settled" &&
          current.entries[1]?.kind === "gate" &&
          current.entries[1]?.status === "pending"
        );
      }, "unfinished gate frontier");
      const unfinishedBefore = await gateHost.getHistory(gateAdmitted.runId);
      expect(unfinishedBefore).toBeDefined();
      if (unfinishedBefore === undefined) return;
      expect(operationProjection(unfinishedBefore)).toEqual(operationProjection(oldUnfinishedHistory));
      expect(unfinishedBefore.artifactDigest).toBe(unfinishedArtifact.digest);
      expect(unfinishedBefore.versions.runtime).toBe(process.version);
      expect((await gateHost.getRunState(gateAdmitted.runId))?.status).toBe("waiting");
      await gateHost.close();

      const restartCalls: { role: string; operationKey: string }[] = [];
      const restarted = await V2Host.open({
        home: gateRoot.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: workerPort(restartCalls) },
        artifactProvider: async () => {
          throw new Error("restart must replay the frozen artifact without recompiling");
        },
        workerPollMs: 1,
      });
      try {
        await flushUntil(async () => {
          const current = await restarted.getHistory(gateAdmitted.runId);
          return current !== undefined && canonicalJson(current) === canonicalJson(unfinishedBefore);
        }, "restarted unfinished history");
        expect(restartCalls).toEqual([]);
        const gates = await restarted.listRunGates(gateAdmitted.runId);
        expect(gates).toHaveLength(1);
        await restarted.decideGate(gateAdmitted.runId, gates[0]?.gateId ?? "", "accept");
        const terminal = await waitTerminal(restarted, gateAdmitted.runId);
        expect(terminal.status).toBe("completed");
        expect(terminal.result?.value).toEqual({
          plan: { area: "auth" },
          decision: "accept",
        });
        expect(restartCalls).toEqual([]);
      } finally {
        await restarted.close();
      }
    },
    120_000,
  );

  it(
    "rejects a mismatched frozen runtime with version_incompatible per the host contract",
    async () => {
      const mismatchedRuntime =
        fixture.capturedRuntime === process.version
          ? "v0.0.0-incompatible"
          : fixture.capturedRuntime;
      expect(mismatchedRuntime).not.toBe(process.version);
      const mismatched = deriveArtifactForRuntime(
        fixture.completed.artifact,
        mismatchedRuntime,
      );
      expect(mismatched.artifact.versions).toEqual({
        ...fixture.completed.artifact.versions,
        runtime: mismatchedRuntime,
      });
      expect(mismatched.artifact.versions.runtime).not.toBe(process.version);
      expect(mismatched.digest).toBe(canonicalJsonDigest(mismatched.artifact));
      if (mismatchedRuntime === fixture.capturedRuntime) {
        expect(mismatched.digest).toBe(fixture.completed.artifactDigest);
      } else {
        expect(mismatched.digest).not.toBe(fixture.completed.artifactDigest);
      }
      const root = makeFixture();
      const calls: { role: string; operationKey: string }[] = [];
      const host = await V2Host.open({
        home: root.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: workerPort(calls) },
        artifactProvider: async () => cloneFixtureArtifact(mismatched.artifact),
        workerPollMs: 1,
      });
      try {
        const admitted = await host.admit({
          requestId: "req-ww-runtime-mismatch",
          source: fixture.completed.source,
          cwd: root.project,
          input: fixture.completed.input,
        });
        const state = await waitTerminal(host, admitted.runId);
        expect(state.status).toBe("suspended");
        expect(state.suspensionReason).toContain("version_incompatible");
        const history = await host.getHistory(admitted.runId);
        expect(history).toBeDefined();
        if (history === undefined) return;
        expect(history.suspension?.code).toBe("version_incompatible");
        expect(history.versions.runtime).toBe(mismatchedRuntime);
        expect(history.artifactDigest).toBe(mismatched.digest);
        expect(history.entries).toEqual([]);
        expect(calls).toEqual([]);
      } finally {
        await host.close();
      }
      expect(canonicalJsonDigest(validateArtifactEnvelope(fixture.completed.artifact))).toBe(
        fixture.completed.artifactDigest,
      );
      expect(canonicalJson(oldCompletedHistory)).toBe(fixture.completed.historyCanonical);
    },
    120_000,
  );

  it(
    "W04 fails closed before launch on unsupported writable intents without fallback",
    async () => {
      const sourceFor = (writeLiteral: string): string =>
        [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "export default workflow({",
          "  input: z.object({ goal: z.string() }),",
          "  async run(ctx, { goal }) {",
          "    const plan = await ctx.agent({ role: 'planner', prompt: goal, write: " + writeLiteral + ", output: z.object({ area: z.string() }) });",
          "    return { plan };",
          "  },",
          "});",
          "",
        ].join("\n");
      const cases: Array<{
        readonly label: string;
        readonly writeLiteral: string;
        readonly expectedCode: string;
      }> = [
        { label: "shared-checkout", writeLiteral: "'shared-checkout'", expectedCode: "policy_denied" },
        { label: "isolated-worktree", writeLiteral: "'isolated-worktree'", expectedCode: "policy_denied" },
        { label: "unknown-untyped", writeLiteral: "'shared' as any", expectedCode: "policy_violation" },
      ];
      for (const testCase of cases) {
        const source = sourceFor(testCase.writeLiteral);
        const artifact = await validateWorkflowSource(source);
        const root = makeFixture();
        const calls: { role: string; operationKey: string }[] = [];
        const host = await V2Host.open({
          home: root.home,
          clock: { now: () => NOW },
          authenticate: () => undefined,
          adapters: { hc: workerPort(calls) },
          artifactProvider: async () => cloneFixtureArtifact(artifact),
          workerPollMs: 1,
        });
        try {
          const admitted = await host.admit({
            requestId: `req-ww-denied-${testCase.label}`,
            source,
            cwd: root.project,
            input: { goal: "write request" },
          });
          const state = await waitTerminal(host, admitted.runId);
          expect(state.status, testCase.label).toBe("failed");
          expect(state.failure?.code, testCase.label).toBe(testCase.expectedCode);
          expect(calls, testCase.label).toEqual([]);
          const history = await host.getHistory(admitted.runId);
          expect(history?.entries, testCase.label).toEqual([]);
        } finally {
          await host.close();
        }
      }
    },
    120_000,
  );

  it(
    "W03 enables shared-checkout policy while omitted-call workflows remain readers and hc launches only an admitted writer owner",
    async () => {
      const root = makeFixture("shared-checkout");
      const artifact = deriveArtifactForRuntime(fixture.completed.artifact, process.version);
      const modes: string[] = [];
      const port = createTestWorkerPort({
        executor: "hc",
        respond: async (request) => {
          modes.push(request.workerWriteMode);
          if (request.role === "planner") return { status: "settled", value: { area: "auth" } };
          if (request.role === "reviewer") return { status: "settled", value: { ok: true } };
          return { status: "failed", failure: { code: "operation_failed", message: "unknown role" } };
        },
      });
      const host = await V2Host.open({
        home: root.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: port },
        artifactProvider: async () => cloneFixtureArtifact(artifact.artifact),
        workerPollMs: 1,
      });
      try {
        const admitted = await host.admit({
          requestId: "req-ww-w03-reader",
          source: fixture.completed.source,
          cwd: root.project,
          input: fixture.completed.input,
        });
        const state = await waitTerminal(host, admitted.runId);
        expect(state.status).toBe("completed");
        expect(state.result?.value).toEqual(fixture.completed.result);
        expect(modes).toEqual(["read-only", "read-only"]);
        const history = await host.getHistory(admitted.runId);
        expect(
          history?.entries
            .filter((entry) => entry.kind === "agent")
            .map((entry) => entry.workerWriteMode),
        ).toEqual(["read-only", "read-only"]);
      } finally {
        await host.close();
      }

      const source = [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({",
        "  input: z.object({ goal: z.string() }),",
        "  async run(ctx, { goal }) {",
        "    const plan = await ctx.agent({ role: 'planner', prompt: goal, write: 'shared-checkout', output: z.object({ area: z.string() }) });",
        "    return { plan };",
        "  },",
        "});",
        "",
      ].join("\n");
      const compiled = await validateWorkflowSource(source);
      const gitResolver = (projectRoot: string) => ({
        ok: true as const,
        identity: {
          version: 1 as const,
          kind: "git-worktree" as const,
          key: projectRoot,
          projectId: "1:1",
          rootId: "1:1",
          gitDir: `${projectRoot}/.git`,
          gitDirId: "1:1",
        },
      });
      const ownerRoot = makeFixture("shared-checkout");
      const launches: string[] = [];
      const fake = createFakeHcPort({
        templates: ["planner"],
        successText: encodeFramedStructuredResult(JSON.stringify({ area: "auth" })),
      });
      const base = createHcWorkerAdapter({
        port: fake,
        templates: [{ name: "planner", description: "planner", command: "planner", error: null }],
      });
      const ownerHost = await V2Host.open({
        home: ownerRoot.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: {
          hc: {
            ...base,
            launch: async (request) => {
              launches.push(request.launchId);
              return await base.launch(request);
            },
          },
        },
        artifactProvider: async () => cloneFixtureArtifact(compiled),
        workerPollMs: 1,
        checkoutResolver: gitResolver,
      });
      try {
        const admitted = await ownerHost.admit({
          requestId: "req-ww-w03-hc-owner",
          source,
          cwd: ownerRoot.project,
          input: { goal: "write request" },
        });
        const state = await waitTerminal(ownerHost, admitted.runId);
        expect(state.status).toBe("completed");
        expect(launches).toEqual([`${admitted.runId}::0#1`]);
        expect(fake.launches).toHaveLength(1);
        expect(fake.launches[0]?.labels["argos/v2/mode"]).toBe("shared-checkout");
        expect(fake.launches[0]?.cwd).toBe(ownerRoot.project);
        const history = await ownerHost.getHistory(admitted.runId);
        expect(history?.entries[0]?.workerWriteMode).toBe("shared-checkout");
        expect(history?.workerAttempts[0]).toMatchObject({
          workerWriteMode: "shared-checkout",
          exclusiveCheckout: true,
          cleanup: "done",
          checkoutHeld: false,
        });
        expect(history?.workerAttempts[0]?.generation).toBeGreaterThan(0);
      } finally {
        await ownerHost.close();
      }

      const deniedRoot = makeFixture("read-only");
      const deniedLaunches: string[] = [];
      const deniedFake = createFakeHcPort({ templates: ["planner"] });
      const deniedBase = createHcWorkerAdapter({
        port: deniedFake,
        templates: [{ name: "planner", description: "planner", command: "planner", error: null }],
      });
      const deniedHost = await V2Host.open({
        home: deniedRoot.home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: {
          hc: {
            ...deniedBase,
            launch: async (request) => {
              deniedLaunches.push(request.launchId);
              return await deniedBase.launch(request);
            },
          },
        },
        artifactProvider: async () => cloneFixtureArtifact(compiled),
        workerPollMs: 1,
        checkoutResolver: gitResolver,
      });
      try {
        const admitted = await deniedHost.admit({
          requestId: "req-ww-w03-hc-denied",
          source,
          cwd: deniedRoot.project,
          input: { goal: "write request" },
        });
        const state = await waitTerminal(deniedHost, admitted.runId);
        expect(state.status).toBe("failed");
        expect(state.failure?.code).toBe("policy_denied");
        expect(deniedLaunches).toEqual([]);
        expect(deniedFake.launches).toEqual([]);
        expect((await deniedHost.getHistory(admitted.runId))?.entries).toEqual([]);
      } finally {
        await deniedHost.close();
      }
    },
    120_000,
  );

  it(
    "resolves per-call cwd through the real isolated runtime and Git worktrees, overlapping distinct worktrees and serializing one worktree's aliases/subdirs",
    async () => {
      const base = makeTempRoot("argos-v2-cwd-e2e-");
      const home = join(base, "v2home");
      mkdirSync(home, { mode: 0o700 });
      chmodSync(home, 0o700);
      const gitHome = join(base, "git-home");
      mkdirSync(gitHome, { mode: 0o700 });
      chmodSync(gitHome, 0o700);
      const git = (args: readonly string[], cwd: string): void => {
        const result = spawnSync("/usr/bin/git", args, {
          cwd,
          env: {
            PATH: "/usr/bin:/bin",
            HOME: gitHome,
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
      };
      const repo = join(base, "repo");
      mkdirSync(repo, { mode: 0o700 });
      git(["init", "-q", "."], repo);
      writeFileSync(join(repo, "original.txt"), "original\n", { mode: 0o600 });
      git(["add", "original.txt"], repo);
      git(
        ["-c", "user.name=Argos Test", "-c", "user.email=argos-test@example.invalid", "commit", "-q", "-m", "init"],
        repo,
      );
      const linked = join(base, "linked");
      git(["worktree", "add", "-q", "-b", "linked-branch", linked], repo);
      const sub = join(repo, "sub");
      mkdirSync(sub, { mode: 0o700 });
      const alias = join(base, "alias");
      symlinkSync(repo, alias, "dir");
      const outside = join(base, "outside");
      mkdirSync(outside, { mode: 0o700 });
      const policy = {
        version: 1,
        allowedProjectRoots: [repo, linked],
        roles: { worker: { executor: "hc", target: "hc/worker" } },
        workers: { trust: "trusted", write: "shared-checkout" },
        approvals: { mode: "voluntary" },
        limits: { ...V2_PROPOSED_LIMITS },
      };
      const policyPath = join(home, "policy.json");
      writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
      chmodSync(policyPath, 0o600);
      const source = [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({",
        "  input: z.object({ targets: z.array(z.string()).max(4) }),",
        "  async run(ctx, { targets }) {",
        "    const rows = await ctx.parallel(targets, async (cwd) => {",
        "      return ctx.agent({ role: 'worker', prompt: 'Write', write: 'shared-checkout', cwd, output: z.object({ ok: z.boolean() }) });",
        "    }, { concurrency: 3 });",
        "    return { rows };",
        "  },",
        "});",
        "",
      ].join("\n");
      const artifact = await validateWorkflowSource(source);
      const successText = encodeFramedStructuredResult(JSON.stringify({ ok: true }));
      const fake = createFakeHcPort({
        templates: ["worker"],
        outcomes: ["running"],
        successText,
      });
      const adapter = createHcWorkerAdapter({
        port: fake,
        templates: [{ name: "worker", description: "worker", command: "worker", error: null }],
      });
      const host = await V2Host.open({
        home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: adapter },
        artifactProvider: async () => cloneFixtureArtifact(artifact),
        workerPollMs: 1,
      });
      try {
        const releaseAll = (): void => {
          for (const terminal of fake.terminals()) {
            if (terminal.state === "live") {
              fake.releaseTerminal(terminal.address, { text: successText });
            }
          }
        };
        const distinct = await host.admit({
          requestId: "req-cwd-e2e-distinct",
          source,
          cwd: repo,
          input: { targets: [repo, linked] },
        });
        await flushUntil(() => fake.launches.length === 2, "two distinct worktree launches");
        expect(new Set(fake.launches.map((launch) => launch.cwd))).toEqual(
          new Set([repo, realpathSync(linked)]),
        );
        releaseAll();
        const distinctState = await waitTerminal(host, distinct.runId);
        expect(distinctState.status).toBe("completed");
        const distinctHistory = await host.getHistory(distinct.runId);
        expect(
          new Set(
            distinctHistory?.workerAttempts.map((attempt) => attempt.checkout?.key),
          ),
        ).toEqual(new Set([repo, realpathSync(linked)]));
        expect(fake.launches).toHaveLength(2);

        const serialized = await host.admit({
          requestId: "req-cwd-e2e-serialized",
          source,
          cwd: repo,
          input: { targets: [repo, sub, alias] },
        });
        await flushUntil(() => fake.launches.length === 3, "first alias worktree launch");
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(fake.launches).toHaveLength(3);
        expect(fake.launches[2]?.cwd).toBe(repo);
        releaseAll();
        await flushUntil(() => fake.launches.length === 4, "second alias worktree launch");
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(fake.launches).toHaveLength(4);
        expect(fake.launches[3]?.cwd).toBe(sub);
        releaseAll();
        await flushUntil(() => fake.launches.length === 5, "third alias worktree launch");
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(fake.launches).toHaveLength(5);
        expect(fake.launches[4]?.cwd).toBe(realpathSync(alias));
        releaseAll();
        const serializedState = await waitTerminal(host, serialized.runId);
        expect(serializedState.status).toBe("completed");
        const serializedHistory = await host.getHistory(serialized.runId);
        expect(
          serializedHistory?.workerAttempts.every(
            (attempt) => attempt.checkout?.key === repo,
          ),
        ).toBe(true);

        const denied = await host.admit({
          requestId: "req-cwd-e2e-denied",
          source,
          cwd: repo,
          input: { targets: [outside] },
        });
        const deniedState = await waitTerminal(host, denied.runId);
        expect(deniedState.status).toBe("failed");
        expect(deniedState.failure?.code).toBe("policy_denied");
        expect(fake.launches).toHaveLength(5);
      } finally {
        await host.close();
      }
    },
    120_000,
  );

  it(
    "keeps legacy agent options cwd and timeoutMs ignored through the real isolated runtime for pre-#52 artifacts",
    async () => {
      const base = makeTempRoot("argos-v2-cwd-legacy-e2e-");
      const home = join(base, "v2home");
      const projectA = join(base, "project-a");
      const projectB = join(base, "project-b");
      for (const dir of [home, projectA, projectB]) {
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
      }
      const policy = {
        version: 1,
        allowedProjectRoots: [projectA, projectB],
        roles: { worker: { executor: "hc", target: "hc/worker" } },
        workers: { trust: "trusted", write: "read-only" },
        approvals: { mode: "voluntary" },
        limits: { ...V2_PROPOSED_LIMITS },
      };
      const policyPath = join(home, "policy.json");
      writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
      chmodSync(policyPath, 0o600);
      const source = [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({",
        "  input: z.object({ target: z.string() }),",
        "  async run(ctx, { target }) {",
        "    const options = { role: 'worker', prompt: 'First', output: z.object({ ok: z.boolean() }), cwd: target, timeoutMs: 2700000 };",
        "    const first = await ctx.agent(options);",
        "    const second = await ctx.agent({ ...options, prompt: 'Second' });",
        "    return { first, second };",
        "  },",
        "});",
        "",
      ].join("\n");
      const current = await validateWorkflowSource(source);
      expect(current.features).toEqual({
        agentOptionsCwd: 1,
        agentOptionsTimeoutMs: 1,
        gateOptionsWithComment: 1,
        agentSessions: 1,
      });
      const legacyArtifact = createArtifactEnvelope({
        source: current.source.content,
        compiled: current.compiled.content,
        inputSchema: current.inputSchema,
        versions: current.versions,
      });
      expect(legacyArtifact.features).toBeUndefined();
      const fake = createFakeHcPort({
        templates: ["worker"],
        successText: encodeFramedStructuredResult(JSON.stringify({ ok: true })),
      });
      const adapter = createHcWorkerAdapter({
        port: fake,
        templates: [{ name: "worker", description: "worker", command: "worker", error: null }],
      });
      const host = await V2Host.open({
        home,
        clock: { now: () => NOW },
        authenticate: () => undefined,
        adapters: { hc: adapter },
        artifactProvider: async () => cloneFixtureArtifact(legacyArtifact),
        workerPollMs: 1,
      });
      try {
        const admitted = await host.admit({
          requestId: "req-cwd-legacy-e2e",
          source,
          cwd: projectA,
          input: { target: projectB },
        });
        const state = await waitTerminal(host, admitted.runId);
        expect(state.status).toBe("completed");
        expect(state.result?.value).toEqual({ first: { ok: true }, second: { ok: true } });
        expect(fake.launches).toHaveLength(2);
        expect(fake.launches.map((launch) => launch.cwd)).toEqual([projectA, projectA]);
        const history = await host.getHistory(admitted.runId);
        expect(history?.entries.map((entry) => entry.args)).toEqual([
          { role: "worker", prompt: "First" },
          { role: "worker", prompt: "Second" },
        ]);
        expect(history?.entries.every((entry) => entry.projectRoot === undefined)).toBe(true);
      } finally {
        await host.close();
      }
    },
    120_000,
  );

  it(
    "diverges before dispatch when root or branch write intent changes against old history",
    async () => {
      const changedRootSource = fixture.completed.source.replace(
        "role: 'planner', prompt: `Plan ${goal}`",
        "role: 'planner', prompt: `Plan ${goal}`, write: 'shared-checkout'",
      );
      const changedBranchSource = fixture.completed.source.replace(
        "role: 'reviewer', prompt: `Review ${area}`",
        "role: 'reviewer', prompt: `Review ${area}`, write: 'shared-checkout'",
      );
      expect(changedRootSource).not.toBe(fixture.completed.source);
      expect(changedBranchSource).not.toBe(fixture.completed.source);

      for (const [label, source] of [
        ["root", changedRootSource],
        ["branch", changedBranchSource],
      ] as const) {
        const artifact = await validateWorkflowSource(source);
        const root = makeFixture();
        const calls: { role: string; operationKey: string }[] = [];
        const productionEvaluator = createIsolatedWorkflowEvaluator();
        const seededHistory = evaluatorHistory(oldCompletedHistory.entries);
        const evaluator: V2WorkflowEvaluator = async (request: V2EvaluateRequest) => {
          const history = seededHistory.map((entry) => ({
            ...entry,
            key: `${request.runId}:${entry.branchPath}:${String(entry.ordinal)}`,
          }));
          return await productionEvaluator({
            ...request,
            input: fixture.completed.input as never,
            history,
          });
        };
        const host = await V2Host.open({
          home: root.home,
          clock: { now: () => NOW },
          authenticate: () => undefined,
          adapters: { hc: workerPort(calls) },
          artifactProvider: async () => cloneFixtureArtifact(artifact),
          workflowEvaluator: evaluator,
          workerPollMs: 1,
        });
        try {
          const admitted = await host.admit({
            requestId: `req-ww-divergence-${label}`,
            source,
            cwd: root.project,
            input: fixture.completed.input,
          });
          const state = await waitTerminal(host, admitted.runId);
          expect(state.status, label).toBe("failed");
          expect(state.failure?.code, label).toBe("nondeterministic_workflow");
          expect(calls, label).toEqual([]);
          const history = await host.getHistory(admitted.runId);
          expect(history?.entries, label).toEqual([]);
        } finally {
          await host.close();
        }
      }
    },
    120_000,
  );
});
