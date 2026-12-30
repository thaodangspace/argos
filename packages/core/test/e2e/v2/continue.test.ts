/**
 * Issue #57 E2E: built CLI + authenticated auto-daemon + real isolated compiler/evaluator helper
 * + deterministic fake hc ledger. A changed final step reuses the settled prefix of an immutable
 * earlier run without launching its workers; a changed early step reruns that branch from the
 * change onward. All homes, sockets, children and temporary roots are private and cleaned.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const cliEntry = join(repoRoot, "packages/cli/dist/index.js");
const coreDist = join(repoRoot, "packages/core/dist/v2");
const hostModuleUrl = pathToFileURL(join(coreDist, "durable/host.js")).href;
const ownerModuleUrl = pathToFileURL(join(coreDist, "daemon/owner.js")).href;
const hcAdapterModuleUrl = pathToFileURL(join(coreDist, "adapters/hc.js")).href;
const fakeHcModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/test/v2/fakes/hc.ts"),
).href;

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
  readonly fakeDir: string;
  readonly ledgerPath: string;
  readonly bootstrapPath: string;
  readonly configPath: string;
}

const tempRoots: string[] = [];
const children = new Set<ChildProcess>();
const cleanupPids = new Set<number>();

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function psPidsContaining(needle: string): number[] {
  const result =
    process.platform === "darwin"
      ? spawnSync("ps", ["-ax", "-o", "pid=,args="], { encoding: "utf8" })
      : spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  const pids: number[] = [];
  for (const line of (result.stdout ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match?.[1] !== undefined && match[2]?.includes(needle)) pids.push(Number(match[1]));
  }
  return pids;
}

afterEach(async () => {
  for (const child of [...children]) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const pid of cleanupPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  const deadline = Date.now() + 5_000;
  for (;;) {
    const leftovers = tempRoots.flatMap((root) =>
      psPidsContaining(root).filter((pid) => pidAlive(pid)),
    );
    if (leftovers.length === 0) break;
    if (Date.now() > deadline) {
      throw new Error(`test processes still reference temp roots: ${leftovers.join(",")}`);
    }
    for (const pid of leftovers) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await sleep(25);
  }
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  children.clear();
  cleanupPids.clear();
});

const BASE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const output = z.object({ step: z.number(), ok: z.boolean() });",
  "    const first = await ctx.agent({ role: 'worker', prompt: `One ${goal}`, output });",
  "    const second = await ctx.agent({ role: 'worker', prompt: `Two ${first.step} ${goal}`, output });",
  "    const third = await ctx.agent({ role: 'worker', prompt: `Three ${second.step} ${goal}`, output });",
  "    return { first, second, third };",
  "  },",
  "});",
  "",
].join("\n");

function makeFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join("/tmp", "argos-c57-")));
  chmodSync(base, 0o700);
  tempRoots.push(base);
  const home = join(base, "v2home");
  const project = join(base, "project");
  const fakeDir = join(base, "fake-hc");
  for (const dir of [home, project, fakeDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const realProject = realpathSync(project);
  writeFileSync(join(project, "plan.ts"), BASE_SOURCE, { mode: 0o600 });
  const policy = {
    version: 1,
    allowedProjectRoots: [realProject],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  const bootstrapPath = join(base, "owner-bootstrap.mjs");
  const configPath = join(base, "owner-config.json");
  writeFileSync(
    bootstrapPath,
    [
      `import { V2Host } from ${JSON.stringify(hostModuleUrl)};`,
      `import { startDaemonOwner } from ${JSON.stringify(ownerModuleUrl)};`,
      `import { createHcWorkerAdapter } from ${JSON.stringify(hcAdapterModuleUrl)};`,
      `import { createFakeHcPort } from ${JSON.stringify(fakeHcModuleUrl)};`,
      `import { createHash } from "node:crypto";`,
      `import { readFileSync } from "node:fs";`,
      "const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "const send = (message) => { if (typeof process.send === 'function') process.send(message); };",
      "const mkframe = (body) => {",
      "  const bytes = Buffer.from(body, 'utf8');",
      "  const digest = createHash('sha256').update(bytes).digest('hex');",
      "  return 'ARGOS_V2_RESULT_BEGIN bytes=' + String(bytes.length) + ' sha256=' + digest + '\\n' + body + '\\nARGOS_V2_RESULT_END\\n';",
      "};",
      "function promptOf(request) {",
      "  const args = request.args;",
      "  return args && typeof args === 'object' && typeof args.prompt === 'string' ? args.prompt : '';",
      "}",
      "const started = await startDaemonOwner({",
      "  home: config.home,",
      "  openHost: async (options) => {",
      "    const fake = createFakeHcPort({",
      "      statePath: config.fakeDir,",
      "      ledgerPath: config.ledgerPath,",
      "      templates: ['claude'],",
      "      successText: mkframe(JSON.stringify({ step: 0, ok: true })),",
      "    });",
      "    const templates = [{ name: 'claude', description: 'fixture', command: 'claude', error: null }];",
      "    const base = createHcWorkerAdapter({ port: fake, templates });",
      "    const adapter = {",
      "      ...base,",
      "      async result(request, handle) {",
      "        const prompt = promptOf(request);",
      "        if (prompt.startsWith('Three changed ')) return { status: 'settled', value: { step: 3, ok: true } };",
      "        if (prompt.startsWith('Three ')) return { status: 'settled', value: { step: 3, ok: true } };",
      "        if (prompt.startsWith('Two ')) return { status: 'settled', value: { step: 2, ok: true } };",
      "        if (prompt.startsWith('One ')) return { status: 'settled', value: { step: 1, ok: true } };",
      "        return await base.result(request, handle);",
      "      },",
      "    };",
      "    return await V2Host.open({",
      "      home: options.home,",
      "      clock: options.clock,",
      "      authenticate: () => undefined,",
      "      adapters: { hc: adapter },",
      "      workerPollMs: 10,",
      "    });",
      "  },",
      "});",
      "if (started.kind !== 'owner') {",
      "  send({ kind: 'v2.continue.failed', status: started.kind, error: started.kind === 'refused' ? started.error : undefined });",
      "  process.exit(1);",
      "}",
      "process.on('message', (raw) => {",
      "  if (typeof raw === 'object' && raw !== null && raw.kind === 'v2.continue.stop') void started.owner.stop();",
      "});",
      "send({ kind: 'v2.continue.ready', pid: started.owner.pid });",
      "await started.owner.closed;",
      "process.exit(0);",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return {
    base,
    home,
    project,
    fakeDir,
    ledgerPath: join(base, "hc-launches.jsonl"),
    bootstrapPath,
    configPath,
  };
}

function minimalEnv(fixture: Fixture): NodeJS.ProcessEnv {
  return {
    HOME: fixture.base,
    TMPDIR: tmpdir(),
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    NODE_NO_WARNINGS: "1",
    ARGOS_V2_HOME: fixture.home,
    HC_SOCKET: join(fixture.base, "hc-private", "absent.sock"),
    XDG_CONFIG_HOME: join(fixture.base, "hc-private", "config"),
    XDG_STATE_HOME: join(fixture.base, "hc-private", "state"),
    XDG_RUNTIME_DIR: join(fixture.base, "hc-private", "run"),
    XDG_DATA_HOME: join(fixture.base, "hc-private", "data"),
    XDG_CACHE_HOME: join(fixture.base, "hc-private", "cache"),
  };
}

async function startOwner(fixture: Fixture): Promise<ChildProcess> {
  writeFileSync(
    fixture.configPath,
    `${JSON.stringify({
      home: fixture.home,
      fakeDir: fixture.fakeDir,
      ledgerPath: fixture.ledgerPath,
    })}\n`,
    { mode: 0o600 },
  );
  const child = spawn(process.execPath, [fixture.bootstrapPath, fixture.configPath], {
    env: minimalEnv(fixture),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  children.add(child);
  if (typeof child.pid === "number") cleanupPids.add(child.pid);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`owner not ready: ${stderr.slice(0, 800)}`)), 30_000);
    child.on("message", (raw: unknown) => {
      if (typeof raw !== "object" || raw === null) return;
      const message = raw as Record<string, unknown>;
      if (message["kind"] === "v2.continue.ready") {
        clearTimeout(timer);
        resolveReady();
      } else if (message["kind"] === "v2.continue.failed") {
        clearTimeout(timer);
        rejectReady(new Error(`owner refused: ${JSON.stringify(message)}`));
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      rejectReady(new Error(`owner exited early: ${stderr.slice(0, 800)}`));
    });
  });
  return child;
}

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(fixture: Fixture, args: readonly string[]): Promise<CliResult> {
  if (!existsSync(cliEntry)) throw new Error(`built v2 CLI entry is missing: ${cliEntry}`);
  return new Promise<CliResult>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: minimalEnv(fixture),
      cwd: fixture.project,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    if (typeof child.pid === "number") cleanupPids.add(child.pid);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      rejectRun(new Error(`CLI timed out: ${args.join(" ")}`));
    }, 60_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      children.delete(child);
      resolveRun({ code, stdout, stderr });
    });
  });
}

async function cliJson<T>(fixture: Fixture, args: readonly string[]): Promise<T> {
  const result = await runCli(fixture, args);
  expect(result.code, `${args.join(" ")}: ${result.stderr} ${result.stdout.slice(0, 600)}`).toBe(0);
  return JSON.parse(result.stdout) as T;
}

async function waitCompleted(fixture: Fixture, runId: string): Promise<void> {
  const waited = await cliJson<{ readonly status: string; readonly terminal: boolean }>(fixture, [
    "wait",
    runId,
    "--timeout",
    "30s",
    "--json",
  ]);
  expect(waited.status).toBe("completed");
  expect(waited.terminal).toBe(true);
}

interface StatusRun {
  readonly runId: string;
  readonly status: string;
  readonly continueFromRunId?: string;
  readonly operations?: Array<{
    readonly kind: string;
    readonly branchPath: string;
    readonly ordinal: number;
    readonly copiedFromRunId?: string;
  }>;
}

function ledgerCount(fixture: Fixture): number {
  if (!existsSync(fixture.ledgerPath)) return 0;
  return readFileSync(fixture.ledgerPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0).length;
}

describe("v2 issue #57 continue-from E2E", () => {
  it(
    "reuses a settled prefix with no worker launch, reruns from the first changed prompt, and reports copied results",
    async () => {
      const fixture = makeFixture();
      await startOwner(fixture);

      const oldRun = await cliJson<{ readonly runId: string }>(fixture, [
        "run",
        "plan.ts",
        "--input-json",
        JSON.stringify({ goal: "login" }),
        "--request-id",
        "continue-old",
        "--json",
      ]);
      await waitCompleted(fixture, oldRun.runId);
      expect(ledgerCount(fixture)).toBe(3);
      const oldStatus = await cliJson<{ readonly run: StatusRun }>(fixture, [
        "status",
        oldRun.runId,
        "--json",
      ]);
      expect(oldStatus.run.status).toBe("completed");
      expect(oldStatus.run.operations?.map((operation) => operation.copiedFromRunId)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);

      // Change only the final prompt: steps 0 and 1 are copied, step 2 runs once.
      writeFileSync(
        join(fixture.project, "plan.ts"),
        BASE_SOURCE.replace("`Three ${second.step} ${goal}`", "`Three changed ${second.step} ${goal}`"),
        { mode: 0o600 },
      );
      const tailRun = await cliJson<{ readonly runId: string }>(fixture, [
        "run",
        "plan.ts",
        "--input-json",
        JSON.stringify({ goal: "login" }),
        "--continue-from",
        oldRun.runId,
        "--request-id",
        "continue-tail",
        "--json",
      ]);
      await waitCompleted(fixture, tailRun.runId);
      expect(ledgerCount(fixture)).toBe(4);
      const tailStatus = await cliJson<{ readonly run: StatusRun }>(fixture, [
        "status",
        tailRun.runId,
        "--json",
      ]);
      expect(tailStatus.run.continueFromRunId).toBe(oldRun.runId);
      expect(tailStatus.run.operations?.map((operation) => operation.copiedFromRunId)).toEqual([
        oldRun.runId,
        oldRun.runId,
        undefined,
      ]);

      // The old run is unchanged and still has no copied results.
      const oldAgain = await cliJson<{ readonly run: StatusRun }>(fixture, [
        "status",
        oldRun.runId,
        "--json",
      ]);
      expect(oldAgain.run.continueFromRunId).toBeUndefined();
      expect(oldAgain.run.operations?.map((operation) => operation.copiedFromRunId)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);

      // Change an early prompt: all three operations run again despite the later two matching text.
      writeFileSync(
        join(fixture.project, "plan.ts"),
        BASE_SOURCE.replace("`One ${goal}`", "`One changed ${goal}`"),
        { mode: 0o600 },
      );
      const headRun = await cliJson<{ readonly runId: string }>(fixture, [
        "run",
        "plan.ts",
        "--input-json",
        JSON.stringify({ goal: "login" }),
        "--continue-from",
        oldRun.runId,
        "--request-id",
        "continue-head",
        "--json",
      ]);
      await waitCompleted(fixture, headRun.runId);
      expect(ledgerCount(fixture)).toBe(7);
      const headStatus = await cliJson<{ readonly run: StatusRun }>(fixture, [
        "status",
        headRun.runId,
        "--json",
      ]);
      expect(headStatus.run.continueFromRunId).toBe(oldRun.runId);
      expect(headStatus.run.operations?.map((operation) => operation.copiedFromRunId)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);

      // Human status prints the continued run and copied provenance.
      const humanStatus = await runCli(fixture, ["status", tailRun.runId]);
      expect(humanStatus.code).toBe(0);
      expect(humanStatus.stdout).toContain(`continuedFrom=${oldRun.runId}`);
      expect(humanStatus.stdout).toContain(`copiedFrom=${oldRun.runId}`);
    },
    120_000,
  );

  it(
    "keeps independent copied prefixes in ctx.parallel branches",
    async () => {
      const fixture = makeFixture();
      await startOwner(fixture);
      const parallelSource = [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "export default workflow({",
        "  input: z.object({ goal: z.string() }),",
        "  async run(ctx, { goal }) {",
        "    const results = await ctx.parallel(['a', 'b'], async item => {",
        "      const label = item === 'a' ? 'A0' : 'B0';",
        "      const first = await ctx.agent({ role: 'worker', prompt: `${label} ${item} ${goal}`, output: z.object({ step: z.number(), ok: z.boolean() }) });",
        "      const second = await ctx.agent({ role: 'worker', prompt: `A1 ${item} ${first.step}`, output: z.object({ step: z.number(), ok: z.boolean() }) });",
        "      return { first, second };",
        "    });",
        "    return { results };",
        "  },",
        "});",
        "",
      ].join("\n");
      const file = join(fixture.project, "parallel.ts");
      writeFileSync(file, parallelSource, { mode: 0o600 });
      const oldRun = await cliJson<{ readonly runId: string }>(fixture, [
        "run",
        "parallel.ts",
        "--input-json",
        JSON.stringify({ goal: "login" }),
        "--request-id",
        "parallel-old",
        "--json",
      ]);
      await waitCompleted(fixture, oldRun.runId);
      expect(ledgerCount(fixture)).toBe(4);

      writeFileSync(
        file,
        parallelSource.replace("const label = item === 'a' ? 'A0' : 'B0';", "const label = item === 'a' ? 'A0 changed' : 'B0';"),
        { mode: 0o600 },
      );
      const nextRun = await cliJson<{ readonly runId: string }>(fixture, [
        "run",
        "parallel.ts",
        "--input-json",
        JSON.stringify({ goal: "login" }),
        "--continue-from",
        oldRun.runId,
        "--request-id",
        "parallel-next",
        "--json",
      ]);
      await waitCompleted(fixture, nextRun.runId);
      expect(ledgerCount(fixture)).toBe(6);
      const status = await cliJson<{ readonly run: StatusRun }>(fixture, [
        "status",
        nextRun.runId,
        "--json",
      ]);
      const operations = status.run.operations ?? [];
      const copiedAt = (branchPath: string, ordinal: number) =>
        operations.find((operation) => operation.branchPath === branchPath && operation.ordinal === ordinal)
          ?.copiedFromRunId;
      expect(copiedAt("", 0)).toBe(oldRun.runId);
      expect(copiedAt("0.0", 0)).toBeUndefined();
      expect(copiedAt("0.0", 1)).toBeUndefined();
      expect(copiedAt("0.1", 0)).toBe(oldRun.runId);
      expect(copiedAt("0.1", 1)).toBe(oldRun.runId);
    },
    120_000,
  );
});
