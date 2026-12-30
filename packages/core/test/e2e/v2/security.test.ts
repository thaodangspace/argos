/**
 * Phase 17 E2E security evidence: sentinel privacy through the real supervised compiler/replay
 * helper and the authenticated v2 CLI/daemon, hostile source/evaluation refusals with a healthy
 * control, helper cancellation, bounded frames and private filesystem permissions. Every home,
 * socket, child and temp root is fresh and private under /tmp and cleaned in afterEach; no real
 * hc core, model, network or v1 state is used.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startDaemonOwner } from "../../../src/v2/daemon/owner.js";
import { daemonPaths } from "../../../src/v2/platform/socket.js";

import { ArgosV2Error } from "../../../src/v2/errors.js";
import { validateWorkflowSource } from "../../../src/v2/evaluator/supervisor.js";
import { createIsolatedWorkflowEvaluator } from "../../../src/v2/durable/root.js";
import { encodeJsonFrame } from "../../../src/v2/json.js";
import { decodeHelperResponseFrame } from "../../../src/v2/evaluator/bridge.js";
import { daemonCallOnce } from "../../../src/v2/rpc/client.js";
import {
  cleanupNativeMonitorCache,
  loadV2NativeAddon,
} from "../../../src/v2/platform/native.js";
import { runIsolatedHelper } from "../../../src/v2/platform/supervised.js";
import { V2_LIMITS } from "../../../src/v2/contracts.js";
import { V2_PROPOSED_LIMITS } from "../../../src/v2/limits.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const cliEntry = join(repoRoot, "packages/cli/dist/index.js");
const cliSpawnModuleUrl = pathToFileURL(join(repoRoot, "packages/cli/dist/v2/spawn.js")).href;
const coreDist = join(repoRoot, "packages/core/dist/v2");
const hostModuleUrl = pathToFileURL(join(coreDist, "durable/host.js")).href;
const ownerModuleUrl = pathToFileURL(join(coreDist, "daemon/owner.js")).href;
const hcAdapterModuleUrl = pathToFileURL(join(coreDist, "adapters/hc.js")).href;
const resultModuleUrl = pathToFileURL(join(coreDist, "adapters/result.js")).href;
const fakeHcModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/test/v2/fakes/hc.ts"),
).href;

const SOURCE_SENTINEL = "SOURCE_SENTINEL_phase17_c4a1";
const INPUT_SENTINEL = "INPUT_SENTINEL_phase17_c4a1";
const PROMPT_SENTINEL = "PROMPT_SENTINEL_phase17_c4a1";
const RESULT_SENTINEL = "RESULT_SENTINEL_phase17_c4a1";
const TRANSPORT_SENTINEL = "TRANSPORT_SENTINEL_phase17_c4a1";
const OVERSIZED_RESULT_MARKER = "OVERSIZED_RESULT_phase17_c4a1";
const OVERSIZED_SUMMARY = "oversized-summary-".repeat(5000);

const tempRoots: string[] = [];
const children = new Set<ChildProcess>();
const cleanupPids = new Set<number>();

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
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
    if (match?.[1] === undefined || match[2] === undefined) continue;
    if (match[2].includes(needle)) pids.push(Number(match[1]));
  }
  return pids;
}

function cleanupRoot(root: string): void {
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
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const leftovers = psPidsContaining(root).filter((pid) => pidAlive(pid));
    if (leftovers.length === 0) break;
    for (const pid of leftovers) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

afterEach(async () => {
  for (const root of [...tempRoots]) cleanupRoot(root);
  const deadline = Date.now() + 5_000;
  for (;;) {
    const leftovers = tempRoots.flatMap((root) =>
      psPidsContaining(root).filter((pid) => pidAlive(pid)),
    );
    if (leftovers.length === 0) break;
    if (Date.now() > deadline) throw new Error(`processes still reference temp roots: ${leftovers.join(",")}`);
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
  cleanupNativeMonitorCache();
});

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
  readonly tmp: string;
  readonly fakeDir: string;
  readonly ledgerPath: string;
  readonly bootstrapPath: string;
  readonly configPath: string;
}

const WORKFLOW_WITH_SENTINELS = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  `// ${SOURCE_SENTINEL}`,
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  `    const out = await ctx.agent({ role: 'worker', prompt: \`${PROMPT_SENTINEL} \${goal}\`, output: z.object({ summary: z.string() }) });`,
  "    return { answer: out.summary };",
  "  },",
  "});",
  "",
].join("\n");

function makeFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join("/tmp", "argos-v2-p17-sec-")));
  chmodSync(base, 0o700);
  tempRoots.push(base);
  const home = join(base, "v2home");
  const project = join(base, "project");
  const tmp = join(base, "tmp");
  const fakeDir = join(base, "fake-hc");
  for (const dir of [home, project, tmp, fakeDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const realProject = realpathSync(project);
  writeFileSync(join(project, "privacy.ts"), WORKFLOW_WITH_SENTINELS, { mode: 0o600 });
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
  const ledgerPath = join(base, "hc-launches.jsonl");
  const bootstrapPath = join(base, "owner-bootstrap.mjs");
  const configPath = join(base, "owner-config.json");
  writeFileSync(
    bootstrapPath,
    [
      `import { V2Host } from ${JSON.stringify(hostModuleUrl)};`,
      `import { startDaemonOwner } from ${JSON.stringify(ownerModuleUrl)};`,
      `import { createHcWorkerAdapter } from ${JSON.stringify(hcAdapterModuleUrl)};`,
      `import { encodeFramedStructuredResult } from ${JSON.stringify(resultModuleUrl)};`,
      `import { createFakeHcPort } from ${JSON.stringify(fakeHcModuleUrl)};`,
      "import { readFileSync } from 'node:fs';",
      "const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "const send = (message) => { if (typeof process.send === 'function') process.send(message); };",
      "const started = await startDaemonOwner({",
      "  home: config.home,",
      "  openHost: async (options) => {",
      "    const fake = createFakeHcPort({",
      "      statePath: config.fakeDir,",
      "      ledgerPath: config.ledgerPath,",
      "      templates: ['claude'],",
      "      successText: encodeFramedStructuredResult(JSON.stringify({ summary: config.resultSentinel })),",
      "    });",
      "    const port = {",
      "      routingIdentity: fake.routingIdentity,",
      "      hello: () => fake.hello(),",
      "      serverStatus: () => fake.serverStatus(),",
      "      templatesList: () => fake.templatesList(),",
      "      runTerminal: (input) => fake.runTerminal(input),",
      "      getTerminal: (terminal) => fake.getTerminal(terminal),",
      "      listTerminals: (options) => fake.listTerminals(options),",
      "      sendText: (input) => fake.sendText(input),",
      "      readTerminal: async (terminal, options) => {",
      "        const found = fake.terminals().find((entry) => entry.address === terminal);",
      "        const prompt = found && Array.isArray(found.argv) ? found.argv[1] : undefined;",
      "        if (typeof config.oversizedMarker === 'string' && typeof prompt === 'string' && prompt.includes(config.oversizedMarker)) {",
      "          const body = JSON.stringify({ summary: config.oversizedSummary });",
      "          return { text: encodeFramedStructuredResult(body), complete: true, how: 'screen', why: null };",
      "        }",
      "        return await fake.readTerminal(terminal, options);",
      "      },",
      "      killTerminal: (terminal) => fake.killTerminal(terminal),",
      "      removeTerminal: (terminal) => fake.removeTerminal(terminal),",
      "    };",
      "    const adapter = createHcWorkerAdapter({",
      "      port,",
      "      templates: [{ name: 'claude', description: 'fixture', command: 'claude', error: null }],",
      "    });",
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
      "  send({ kind: 'v2.p17.failed', status: started.kind, error: started.kind === 'refused' ? started.error : undefined });",
      "  process.exit(1);",
      "}",
      "process.on('message', (raw) => {",
      "  if (typeof raw === 'object' && raw !== null && raw.kind === 'v2.p17.stop') void started.owner.stop();",
      "});",
      "send({ kind: 'v2.p17.ready', pid: started.owner.pid });",
      "await started.owner.closed;",
      "process.exit(0);",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return { base, home, project: realProject, tmp, fakeDir, ledgerPath, bootstrapPath, configPath };
}

function minimalEnv(fixture: Fixture, includeSecrets = false): NodeJS.ProcessEnv {
  return {
    HOME: fixture.base,
    TMPDIR: fixture.tmp,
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
    ...(includeSecrets
      ? {
          ARGOS_PASEO_PASSWORD: TRANSPORT_SENTINEL,
          ARGOS_V2_SENTINEL_TOKEN: TRANSPORT_SENTINEL,
          SECRET_TOKEN: TRANSPORT_SENTINEL,
        }
      : {}),
  };
}

interface OwnerHandle {
  readonly child: ChildProcess;
  readonly pid: number;
  waitReady(): Promise<void>;
  stop(): Promise<void>;
}

function startOwner(fixture: Fixture): OwnerHandle {
  writeFileSync(
    fixture.configPath,
    `${JSON.stringify({
      home: fixture.home,
      fakeDir: fixture.fakeDir,
      ledgerPath: fixture.ledgerPath,
      resultSentinel: RESULT_SENTINEL,
      oversizedMarker: OVERSIZED_RESULT_MARKER,
      oversizedSummary: OVERSIZED_SUMMARY,
    })}\n`,
    { mode: 0o600 },
  );
  const child = spawn(process.execPath, [fixture.bootstrapPath, fixture.configPath], {
    env: minimalEnv(fixture, true),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  children.add(child);
  if (typeof child.pid === "number") cleanupPids.add(child.pid);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((error: Error) => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const timer = setTimeout(() => rejectReady?.(new Error(`owner readiness timeout: ${stderr}`)), 45_000);
  timer.unref?.();
  child.on("message", (raw: unknown) => {
    if (typeof raw !== "object" || raw === null) return;
    const record = raw as Record<string, unknown>;
    if (record["kind"] === "v2.p17.ready") {
      clearTimeout(timer);
      resolveReady?.();
    }
    if (record["kind"] === "v2.p17.failed") {
      clearTimeout(timer);
      rejectReady?.(new Error(`owner failed: ${JSON.stringify(record)}`));
    }
  });
  child.on("exit", () => {
    children.delete(child);
  });
  return {
    child,
    pid: child.pid ?? 0,
    waitReady: () => ready,
    stop: async () => {
      try {
        child.send({ kind: "v2.p17.stop" });
      } catch {
        // Already gone.
      }
      const deadline = Date.now() + 5_000;
      while (pidAlive(child.pid ?? 0) && Date.now() < deadline) await sleep(20);
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    },
  };
}

function runCli(
  fixture: Fixture,
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv } = {},
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: options.env ?? minimalEnv(fixture, true),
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
    child.once("error", reject);
    child.once("exit", (code) => {
      children.delete(child);
      resolve({ code, stdout, stderr });
    });
  });
}

function assertNoSentinels(text: string, label: string, allowResult = false): void {
  for (const secret of [
    SOURCE_SENTINEL,
    INPUT_SENTINEL,
    PROMPT_SENTINEL,
    TRANSPORT_SENTINEL,
    ...(allowResult ? [] : [RESULT_SENTINEL]),
  ]) {
    expect(text, `${label} leaked ${secret}`).not.toContain(secret);
  }
}

describe("Argos v2 Phase 17 E2E sentinel privacy and hostile refusals", () => {
  it(
    "keeps sentinels private in CLI output, events, errors, temporary helper files and private SQLite only",
    async () => {
      const fixture = makeFixture();
      const owner = startOwner(fixture);
      let ownerPid = 0;
      try {
        await owner.waitReady();
        ownerPid = owner.pid;
        cleanupPids.add(ownerPid);

        // Bounded rejection first: malformed source containing the source sentinel never echoes it.
        const badSource = `// ${SOURCE_SENTINEL}\nimport { workflow, z } from '@thaodangspace/argos-sdk';\nexport default workflow({ input: z.object({ goal: z.string() }), async run(ctx, { goal }) { const x: number = '${INPUT_SENTINEL}'; return { x, goal }; } });\n`;
        const badFile = join(fixture.project, "bad.ts");
        writeFileSync(badFile, badSource, { mode: 0o600 });
        const badValidate = await runCli(fixture, ["validate", badFile, "--json"]);
        expect(badValidate.code).toBe(2);
        const badError = `${badValidate.stdout}\n${badValidate.stderr}`;
        expect(badError).toContain("compilation_failed");
        assertNoSentinels(badError, "bad validate output");
        expect(badError).not.toContain(INPUT_SENTINEL);

        // Oversized/deep input rejected locally before any daemon work; no sentinel echoed.
        const deepInput = JSON.stringify({ goal: "x", nested: Array.from({ length: 80 }, () => [0]) });
        const badInput = await runCli(fixture, [
          "run",
          "privacy.ts",
          "--input-json",
          deepInput,
          "--request-id",
          "p17-bad-input",
          "--json",
        ]);
        expect(badInput.code).toBe(2);
        assertNoSentinels(`${badInput.stdout}\n${badInput.stderr}`, "bad input output");

        // Healthy control run with sentinel source/input/prompt/result through real helper and CLI.
        const submitted = await runCli(fixture, [
          "run",
          "privacy.ts",
          "--input-json",
          JSON.stringify({ goal: INPUT_SENTINEL }),
          "--request-id",
          "p17-privacy-1",
          "--json",
        ]);
        expect(submitted.code, submitted.stderr).toBe(0);
        assertNoSentinels(submitted.stdout + submitted.stderr, "run output");
        const runId = (JSON.parse(submitted.stdout) as { readonly runId: string }).runId;

        const waited = await runCli(fixture, ["wait", runId, "--timeout", "60s", "--json"]);
        expect(waited.code, waited.stderr).toBe(0);
        assertNoSentinels(waited.stderr, "wait stderr");
        const waitJson = JSON.parse(waited.stdout) as {
          readonly status: string;
          readonly result: { readonly answer: string };
        };
        expect(waitJson.status).toBe("completed");
        expect(waitJson.result.answer).toBe(RESULT_SENTINEL);
        assertNoSentinels(waited.stdout, "wait output", true);

        const status = await runCli(fixture, ["status", runId, "--json"]);
        expect(status.code, status.stderr).toBe(0);
        assertNoSentinels(status.stdout + status.stderr, "status output");
        const statusJson = JSON.parse(status.stdout) as {
          readonly run: { readonly attempts: Array<{ readonly phase: string; readonly target: string }> };
        };
        expect(statusJson.run.attempts).toHaveLength(1);
        expect(statusJson.run.attempts[0]).toMatchObject({ phase: "settled", target: "hc/claude" });

        const watched = await runCli(fixture, ["watch", runId, "--jsonl"]);
        expect(watched.code, watched.stderr).toBe(0);
        expect(watched.stdout).toContain("run_completed");
        assertNoSentinels(watched.stdout + watched.stderr, "watch output", true);

        const listed = await runCli(fixture, ["ls", "--json"]);
        expect(listed.code, listed.stderr).toBe(0);
        expect(listed.stdout).toContain(runId);
        assertNoSentinels(listed.stdout + listed.stderr, "ls output", true);

        // Private home/file modes and credential absence from public/metadata/ledger surfaces.
        expect(statSync(fixture.home).mode & 0o777).toBe(0o700);
        const token = readFileSync(join(fixture.home, "daemon.token"), "utf8").trim();
        for (const name of ["policy.json", "argos-v2-identity.json", "daemon.token", "daemon.json"]) {
          const path = join(fixture.home, name);
          const stat = lstatSync(path);
          expect(stat.mode & 0o777, name).toBe(0o600);
          if (name !== "daemon.token") {
            const text = readFileSync(path, "utf8");
            assertNoSentinels(text, name, true);
            expect(text, name).not.toContain(token);
          }
        }
        for (const name of readdirSync(fixture.home).filter((entry) => entry.startsWith("argos.sqlite"))) {
          const path = join(fixture.home, name);
          expect(statSync(path).mode & 0o777, name).toBe(0o600);
        }
        const daemonText = readFileSync(join(fixture.home, "daemon.json"), "utf8");
        expect(daemonText).not.toContain(token);
        expect(daemonText).not.toContain(TRANSPORT_SENTINEL);
        const ledgerText = existsSync(fixture.ledgerPath) ? readFileSync(fixture.ledgerPath, "utf8") : "";
        expect(ledgerText.length).toBeGreaterThan(0);
        assertNoSentinels(ledgerText, "fake hc ledger");

        // Complete replay data is allowed only in the private SQLite files (and never credentials).
        const dbText = readdirSync(fixture.home)
          .filter((entry) => entry.startsWith("argos.sqlite"))
          .map((entry) => readFileSync(join(fixture.home, entry)).toString("latin1"))
          .join("");
        expect(dbText).toContain(SOURCE_SENTINEL);
        expect(dbText).toContain(INPUT_SENTINEL);
        expect(dbText).toContain(PROMPT_SENTINEL);
        expect(dbText).toContain(RESULT_SENTINEL);
        expect(dbText).not.toContain(TRANSPORT_SENTINEL);
        expect(dbText).not.toContain(token);

        // Transient helper directories under the controlled TMPDIR are gone after compile/eval.
        const leftovers = readdirSync(fixture.tmp).filter((entry) => entry.startsWith("argos-v2-"));
        expect(leftovers).toEqual([]);
        for (const entry of readdirSync(fixture.tmp)) {
          const path = join(fixture.tmp, entry);
          if (lstatSync(path).isFile()) {
            assertNoSentinels(readFileSync(path, "utf8"), `tmp file ${entry}`, true);
          }
        }

        // Detached CLI spawn allowlist strips every non-routing secret from env and argv.
        const spawnModule = (await import(cliSpawnModuleUrl)) as {
          daemonSpawnSpec(options: {
            readonly homePath: string;
            readonly env: NodeJS.ProcessEnv;
            readonly entryPath?: string;
          }): { readonly args: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly shell: boolean };
        };
        const spec = spawnModule.daemonSpawnSpec({
          homePath: fixture.home,
          env: minimalEnv(fixture, true),
          entryPath: cliEntry,
        });
        expect(spec.shell).toBe(false);
        expect(spec.args).not.toContain(token);
        expect(JSON.stringify(spec)).not.toContain(TRANSPORT_SENTINEL);
        expect(spec.args).not.toContain(TRANSPORT_SENTINEL);
        expect(spec.env["HC_SOCKET"]).toBe(join(fixture.base, "hc-private", "absent.sock"));
      } finally {
        await owner.stop();
        if (ownerPid > 0) cleanupPids.add(ownerPid);
      }
    },
    120_000,
  );

  it(
    "refuses forbidden imports, ambient APIs, runaway evaluation, malformed IPC and excessive nesting, then runs a healthy control",
    async () => {
      const previousTmp = process.env["TMPDIR"];
      const temp = mkdtempSync(join(tmpdir(), "argos-v2-e2e-p17-hostile-"));
      chmodSync(temp, 0o700);
      tempRoots.push(temp);
      process.env["TMPDIR"] = temp;
      try {
        const validBody = (body: string): string =>
          [
            "import { workflow, z } from '@thaodangspace/argos-sdk';",
            "export default workflow({",
            "  input: z.object({ goal: z.string() }),",
            `  async run(ctx, { goal }) { ${body} },`,
            "});",
            "",
          ].join("\n");
        const failures: Array<[string, readonly string[]]> = [
          [
            `import * as fs from 'node:fs';\n${validBody("return { x: typeof fs };")}`,
            ["non_sdk_import"],
          ],
          [validBody("return { token: process.env.ARGOS_PASEO_PASSWORD };"), ["direct_async_api"]],
          [validBody("return { now: Date.now() };"), ["direct_async_api"]],
          [validBody("return { value: Math.random() };"), ["direct_async_api"]],
          [
            `import { workflow, z } from '@thaodangspace/argos-sdk';\nlet n = 0; while (true) { n += 1; }\nexport default workflow({ input: z.object({}), async run() { return { n }; } });\n`,
            ["evaluation_timeout", "evaluation_cpu_limit"],
          ],
        ];
        for (const [source, accepted] of failures) {
          try {
            await validateWorkflowSource(source);
            throw new Error("expected hostile source refusal");
          } catch (error) {
            expect(error).toBeInstanceOf(ArgosV2Error);
            const v2 = error as ArgosV2Error;
            expect(accepted, `${v2.code}: ${v2.message}`).toContain(v2.code);
            expect(JSON.stringify(v2)).not.toContain(TRANSPORT_SENTINEL);
          }
        }
        // Malformed helper IPC: zero header, oversized header and invalid UTF-8 payload are bounded.
        const zero = new Uint8Array(4);
        const zeroReply = decodeHelperResponseFrame(
          (await runIsolatedHelper({ mode: "schema", requestFrame: zero })).stdout,
          { channelId: "0".repeat(32), mode: "schema" },
        );
        expect(zeroReply.ok).toBe(false);
        if (!zeroReply.ok) expect(zeroReply.error.code).toBe("invalid_frame");
        const oversized = new Uint8Array(4);
        new DataView(oversized.buffer).setUint32(0, V2_LIMITS.maxFrameBytes + 1, false);
        const oversizedReply = decodeHelperResponseFrame(
          (await runIsolatedHelper({ mode: "schema", requestFrame: oversized })).stdout,
          { channelId: "0".repeat(32), mode: "schema" },
        );
        expect(oversizedReply.ok).toBe(false);
        if (!oversizedReply.ok) expect(oversizedReply.error.code).toBe("frame_too_large");
        const invalidPayload = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]);
        const invalidFrame = new Uint8Array(4 + invalidPayload.length);
        new DataView(invalidFrame.buffer).setUint32(0, invalidPayload.length, false);
        invalidFrame.set(invalidPayload, 4);
        const malformed = decodeHelperResponseFrame(
          (await runIsolatedHelper({ mode: "schema", requestFrame: invalidFrame })).stdout,
          { channelId: "0".repeat(32), mode: "schema" },
        );
        expect(malformed.ok).toBe(false);

        // Cancellation aborts a live supervised replay helper looping before its first effect.
        const loopingSource = validBody("while (true) { void goal; }");
        const artifact = await validateWorkflowSource(loopingSource);
        const evaluator = createIsolatedWorkflowEvaluator();
        const controller = new AbortController();
        const started = Date.now();
        const evaluation = evaluator({
          invocationId: "inv:cancel-helper",
          runId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          compiled: artifact.compiled.content,
          input: { goal: "cancel" },
          history: [],
          wallMs: 5_000,
          signal: controller.signal,
        });
        let helperRoot: string | undefined;
        let helperPids: number[] = [];
        const liveDeadline = Date.now() + 5_000;
        for (;;) {
          const roots = readdirSync(temp).filter((entry) => entry.startsWith("argos-v2-helper-"));
          for (const entry of roots) {
            const candidate = join(temp, entry);
            const pids = psPidsContaining(candidate).filter((pid) => pidAlive(pid));
            if (pids.length > 0) {
              helperRoot = candidate;
              helperPids = pids;
              break;
            }
          }
          if (helperRoot !== undefined || Date.now() > liveDeadline) break;
          await sleep(10);
        }
        expect(helperRoot, "expected a live helper process before cancellation").toBeDefined();
        controller.abort();
        const cancelled = await evaluation;
        expect(cancelled.ok).toBe(false);
        if (!cancelled.ok) {
          expect(cancelled.failure.code).toBe("operation_failed");
          expect(cancelled.failure.message).toContain("cancelled");
        }
        expect(Date.now() - started).toBeLessThan(1_800);
        const exitDeadline = Date.now() + 2_000;
        for (const pid of helperPids) {
          while (pidAlive(pid) && Date.now() < exitDeadline) await sleep(10);
          expect(pidAlive(pid), `live helper pid ${String(pid)} did not exit`).toBe(false);
        }
        const liveHelperRoot = helperRoot as string;
        expect(psPidsContaining(liveHelperRoot).filter((pid) => pidAlive(pid))).toEqual([]);
        expect(existsSync(liveHelperRoot)).toBe(false);
        const afterCancel = readdirSync(temp).filter((entry) => entry.startsWith("argos-v2-"));
        expect(afterCancel).toEqual([]);

        // Healthy control immediately afterwards.
        const control = await validateWorkflowSource(
          validBody(
            "const first = await ctx.agent({ role: 'worker', prompt: 'control', output: z.object({ ok: z.boolean() }) }); return { first };",
          ),
        );
        expect(control.inputSchemaDigest).toHaveLength(64);

        // Hostile workloads submitted to one real owner: over-limit nested input and oversized
        // worker result are refused without unintended effects while an unrelated control run
        // completes on the same owner; live helper cancellation through the daemon also works.
        const fixture = makeFixture();
        const owner = startOwner(fixture);
        let ownerPid = 0;
        try {
          await owner.waitReady();
          ownerPid = owner.pid;
          cleanupPids.add(ownerPid);
          let nestedPayload: unknown = Array.from({ length: 24 }, (_, index) => ({
            index,
            payload: "n".repeat(3000),
          }));
          for (let level = 0; level < 20; level += 1) {
            nestedPayload = { [`layer${String(level)}`]: [nestedPayload] };
          }
          const nestedInput = { goal: "x", nested: nestedPayload };
          expect(Buffer.byteLength(JSON.stringify(nestedInput), "utf8")).toBeGreaterThan(
            V2_LIMITS.maxJsonValueBytes,
          );
          const ledgerBefore = existsSync(fixture.ledgerPath)
            ? readFileSync(fixture.ledgerPath, "utf8").trim().split("\n").filter((line) => line.length > 0).length
            : 0;
          const listed = await runCli(fixture, ["ls", "--json"]);
          expect(listed.code, listed.stderr).toBe(0);
          const runsBefore = (JSON.parse(listed.stdout) as { readonly runs: unknown[] }).runs.length;
          const overInput = await daemonCallOnce(
            { home: fixture.home, env: minimalEnv(fixture, true), timeoutMs: 5_000 },
            "run.submit",
            {
              requestId: "p17-over-limit-input",
              source: WORKFLOW_WITH_SENTINELS,
              cwd: fixture.project,
              input: nestedInput,
            },
            { id: "rpc-p17-over-limit-input" },
          );
          expect(overInput.kind).toBe("rpc_error");
          if (overInput.kind === "rpc_error") {
            expect(overInput.error.code).toBe("json_too_large");
            assertNoSentinels(overInput.error.message, "over-limit input error");
          }
          const listedAfter = await runCli(fixture, ["ls", "--json"]);
          expect(listedAfter.code, listedAfter.stderr).toBe(0);
          expect((JSON.parse(listedAfter.stdout) as { readonly runs: unknown[] }).runs.length).toBe(runsBefore);
          const ledgerAfterInput = existsSync(fixture.ledgerPath)
            ? readFileSync(fixture.ledgerPath, "utf8").trim().split("\n").filter((line) => line.length > 0).length
            : 0;
          expect(ledgerAfterInput).toBe(ledgerBefore);

          const hostileWorkerSource = [
            "import { workflow, z } from '@thaodangspace/argos-sdk';",
            "export default workflow({",
            "  input: z.object({ marker: z.string() }),",
            "  async run(ctx, { marker }) {",
            "    const out = await ctx.agent({ role: 'worker', prompt: `phase17 ${marker}`, output: z.object({ summary: z.string() }) });",
            "    return { answer: out.summary };",
            "  },",
            "});",
            "",
          ].join("\n");
          writeFileSync(join(fixture.project, "hostile-worker.ts"), hostileWorkerSource, { mode: 0o600 });
          const [oversizedSubmitted, controlSubmitted] = await Promise.all([
            runCli(fixture, [
              "run",
              "hostile-worker.ts",
              "--input-json",
              JSON.stringify({ marker: OVERSIZED_RESULT_MARKER }),
              "--request-id",
              "p17-oversized-result",
              "--json",
            ]),
            runCli(fixture, [
              "run",
              "hostile-worker.ts",
              "--input-json",
              JSON.stringify({ marker: "CONTROL" }),
              "--request-id",
              "p17-concurrent-control",
              "--json",
            ]),
          ]);
          expect(oversizedSubmitted.code, oversizedSubmitted.stderr).toBe(0);
          expect(controlSubmitted.code, controlSubmitted.stderr).toBe(0);
          const oversizedRunId = (JSON.parse(oversizedSubmitted.stdout) as { readonly runId: string }).runId;
          const controlRunId = (JSON.parse(controlSubmitted.stdout) as { readonly runId: string }).runId;
          const [oversizedWait, controlWait] = await Promise.all([
            runCli(fixture, ["wait", oversizedRunId, "--timeout", "60s", "--json"]),
            runCli(fixture, ["wait", controlRunId, "--timeout", "60s", "--json"]),
          ]);
          expect(oversizedWait.code, oversizedWait.stderr).toBe(1);
          const oversizedResult = JSON.parse(oversizedWait.stdout) as {
            readonly status: string;
            readonly failure?: { readonly code: string };
          };
          expect(oversizedResult.status).toBe("failed");
          expect(oversizedResult.failure?.code).toBe("invalid_output");
          expect(controlWait.code, controlWait.stderr).toBe(0);
          const controlResult = JSON.parse(controlWait.stdout) as {
            readonly status: string;
            readonly result?: { readonly answer: string };
          };
          expect(controlResult.status).toBe("completed");
          expect(controlResult.result?.answer).toBe(RESULT_SENTINEL);
          const ledgerRecords = existsSync(fixture.ledgerPath)
            ? readFileSync(fixture.ledgerPath, "utf8")
                .trim()
                .split("\n")
                .filter((line) => line.length > 0)
                .map((line) => JSON.parse(line) as { readonly labels: Record<string, string> })
            : [];
          const oversizedLaunches = ledgerRecords.filter(
            (record) => record.labels["argos/v2/run"] === oversizedRunId,
          );
          expect(oversizedLaunches).toHaveLength(2);
          expect(
            ledgerRecords.filter((record) => record.labels["argos/v2/run"] === controlRunId),
          ).toHaveLength(1);
          expect(
            ledgerRecords.filter(
              (record) =>
                record.labels["argos/v2/run"] !== oversizedRunId &&
                record.labels["argos/v2/run"] !== controlRunId,
            ),
          ).toEqual([]);
          const oversizedStatus = await runCli(fixture, ["status", oversizedRunId, "--json"]);
          expect(oversizedStatus.code, oversizedStatus.stderr).toBe(0);
          const oversizedDetail = JSON.parse(oversizedStatus.stdout) as {
            readonly run: {
              readonly status: string;
              readonly unresolvedWorkers: unknown[];
              readonly attempts: Array<{ readonly cleanup: string }>;
            };
          };
          expect(oversizedDetail.run.status).toBe("failed");
          expect(oversizedDetail.run.unresolvedWorkers).toEqual([]);
          expect(oversizedDetail.run.attempts.every((attempt) => attempt.cleanup === "done")).toBe(true);

          // Daemon cancellation aborts a live looping replay helper through the real CLI.
          writeFileSync(
            join(fixture.project, "loop.ts"),
            validBody("while (true) { void goal; }"),
            { mode: 0o600 },
          );
          const loopSubmitted = await runCli(fixture, [
            "run",
            "loop.ts",
            "--input-json",
            JSON.stringify({ goal: "cancel-through-daemon" }),
            "--request-id",
            "p17-daemon-cancel",
            "--json",
          ]);
          expect(loopSubmitted.code, loopSubmitted.stderr).toBe(0);
          const loopRunId = (JSON.parse(loopSubmitted.stdout) as { readonly runId: string }).runId;
          let daemonHelperRoot: string | undefined;
          let daemonHelperPids: number[] = [];
          const daemonLiveDeadline = Date.now() + 10_000;
          for (;;) {
            const roots = readdirSync(fixture.tmp).filter((entry) =>
              entry.startsWith("argos-v2-helper-"),
            );
            for (const entry of roots) {
              const candidate = join(fixture.tmp, entry);
              const pids = psPidsContaining(candidate).filter((pid) => pidAlive(pid));
              if (pids.length > 0) {
                daemonHelperRoot = candidate;
                daemonHelperPids = pids;
                break;
              }
            }
            if (daemonHelperRoot !== undefined || Date.now() > daemonLiveDeadline) break;
            await sleep(10);
          }
          expect(daemonHelperRoot, "expected a live daemon helper before cancel").toBeDefined();
          const cancelCommand = await runCli(fixture, ["cancel", loopRunId, "--json"]);
          expect(cancelCommand.code, cancelCommand.stderr).toBe(0);
          const cancelJson = JSON.parse(cancelCommand.stdout) as {
            readonly runId: string;
            readonly status: string;
          };
          expect(cancelJson).toEqual({ runId: loopRunId, status: "cancelled" });
          const daemonExitDeadline = Date.now() + 3_000;
          for (const pid of daemonHelperPids) {
            while (pidAlive(pid) && Date.now() < daemonExitDeadline) await sleep(10);
            expect(pidAlive(pid), `daemon helper pid ${String(pid)} did not exit`).toBe(false);
          }
          const liveDaemonHelperRoot = daemonHelperRoot as string;
          expect(psPidsContaining(liveDaemonHelperRoot).filter((pid) => pidAlive(pid))).toEqual([]);
          expect(existsSync(liveDaemonHelperRoot)).toBe(false);
          expect(readdirSync(fixture.tmp).filter((entry) => entry.startsWith("argos-v2-"))).toEqual([]);
          const loopStatus = await runCli(fixture, ["status", loopRunId, "--json"]);
          expect(loopStatus.code, loopStatus.stderr).toBe(0);
          const loopDetail = JSON.parse(loopStatus.stdout) as {
            readonly run: { readonly status: string; readonly result?: unknown; readonly failure?: unknown };
          };
          expect(loopDetail.run.status).toBe("cancelled");
          expect(loopDetail.run.result ?? null).toBeNull();
          expect(loopDetail.run.failure ?? null).toBeNull();
          const afterLoopLedger = existsSync(fixture.ledgerPath)
            ? readFileSync(fixture.ledgerPath, "utf8")
            : "";
          expect(afterLoopLedger).not.toContain(loopRunId);
        } finally {
          await owner.stop();
          if (ownerPid > 0) cleanupPids.add(ownerPid);
        }
      } finally {
        if (previousTmp === undefined) delete process.env["TMPDIR"];
        else process.env["TMPDIR"] = previousTmp;
      }
    },
    120_000,
  );
});

const mockState = vi.hoisted(() => ({
  failuresRemaining: 0,
  failedPaths: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    rmSync(path: Parameters<typeof actual.rmSync>[0], options?: Parameters<typeof actual.rmSync>[1]) {
      const text = String(path);
      if (mockState.failuresRemaining > 0 && text.includes("argos-v2-native-")) {
        mockState.failuresRemaining -= 1;
        mockState.failedPaths.push(text);
        const error = new Error("injected transient native monitor removal failure") as NodeJS.ErrnoException;
        error.code = "EBUSY";
        throw error;
      }
      return actual.rmSync(path, options);
    },
  };
});

describe("native monitor temporary directory cleanup", () => {
  it("retains cachedMonitorDir on failed removal and retries until cleanup succeeds", () => {
    mockState.failedPaths.length = 0;
    mockState.failuresRemaining = 2;
    try {
      const addon = loadV2NativeAddon();
      expect(typeof addon.sampleProcessTree).toBe("function");
      // The first removal (right after loading) failed transiently; the path remains cached.
      expect(mockState.failedPaths).toHaveLength(1);
      const directory = mockState.failedPaths[0] as string;
      expect(existsSync(directory)).toBe(true);
      expect(lstatSync(directory).isDirectory()).toBe(true);

      // A second transient failure during cleanup keeps the path for the exit retry.
      cleanupNativeMonitorCache();
      expect(mockState.failedPaths).toHaveLength(2);
      expect(existsSync(directory)).toBe(true);

      // The next cleanup succeeds and clears the cached directory.
      cleanupNativeMonitorCache();
      expect(existsSync(directory)).toBe(false);
    } finally {
      mockState.failuresRemaining = 0;
      cleanupNativeMonitorCache();
    }
  });
});

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
}

describe("Argos v2 Phase 17 owner preservation", () => {
  const NOW = 1_700_000_000_000;

  it("preserves fabricated staging name matches on owner startup", async () => {
    const fixture = makeFixture();

    const paths = daemonPaths(fixture.home);
    const stagedToken = join(fixture.home, "daemon.token.argos-tmp-999-abcdef12");
    const stagedMetadata = join(fixture.home, "daemon.json.argos-tmp-999-abcdef12");
    const unrelated = join(fixture.home, "unrelated.txt");
    const symlinkMatch = join(fixture.home, "daemon.token.argos-tmp-1-deadbeef");
    const socketMatch = join(fixture.home, "d.1234abcd");
    writeFileSync(stagedToken, "staged\n", { mode: 0o600 });
    writeFileSync(stagedMetadata, "{}\n", { mode: 0o600 });
    writeFileSync(unrelated, "keep\n", { mode: 0o600 });
    symlinkSync(unrelated, symlinkMatch);
    const socketServer = createServer();
    let releases = 0;
    try {
      await listen(socketServer, socketMatch);
      const started = await startDaemonOwner({
        home: fixture.home,
        env: {
          HOME: fixture.base,
          ARGOS_V2_HOME: fixture.home,
          HC_SOCKET: join(fixture.base, "absent.sock"),
        },
        clock: { now: () => NOW },
        adapters: {},
        acquireLock: async () => ({
          kind: "acquired",
          lock: {
            path: paths.lockPath,
            pid: process.pid,
            mechanism: "fcntl",
            release: async () => {
              releases += 1;
            },
          },
        }),
      });
      expect(started.kind).toBe("owner");
      if (started.kind === "owner") await started.owner.stop();
      expect(existsSync(socketMatch)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => socketServer.close(() => resolve()));
    }
    expect(releases).toBe(1);
    expect(readFileSync(stagedToken, "utf8")).toBe("staged\n");
    expect(readFileSync(stagedMetadata, "utf8")).toBe("{}\n");
    expect(readFileSync(unrelated, "utf8")).toBe("keep\n");
    expect(lstatSync(symlinkMatch).isSymbolicLink()).toBe(true);
    expect(existsSync(stagedToken)).toBe(true);
    expect(existsSync(stagedMetadata)).toBe(true);
  });

  it("refuses a foreign database before removing matching files, metadata or sockets", async () => {
    const fixture = makeFixture();
    const dbPath = join(fixture.home, "argos.sqlite");
    writeFileSync(dbPath, "foreign-database-sentinel\n", { mode: 0o600 });
    const stagedToken = join(fixture.home, "daemon.token.argos-tmp-999-abcdef12");
    const stagedMetadata = join(fixture.home, "daemon.json.argos-tmp-999-abcdef12");
    const metadata = join(fixture.home, "daemon.json");
    const socketMatch = join(fixture.home, "d.deadbeef");
    const daemonSocket = join(fixture.home, "daemon.sock");
    writeFileSync(stagedToken, "staged\n", { mode: 0o600 });
    writeFileSync(stagedMetadata, "{}\n", { mode: 0o600 });
    writeFileSync(metadata, '{"version":1,"foreign":true}\n', { mode: 0o600 });
    const socketServer = createServer();
    const daemonServer = createServer();
    let releases = 0;
    let openCalls = 0;
    try {
      await listen(socketServer, socketMatch);
      await listen(daemonServer, daemonSocket);
      const result = await startDaemonOwner({
        home: fixture.home,
        env: {
          HOME: fixture.base,
          ARGOS_V2_HOME: fixture.home,
          HC_SOCKET: join(fixture.base, "absent.sock"),
        },
        clock: { now: () => NOW },
        acquireLock: async () => ({
          kind: "acquired",
          lock: {
            path: daemonPaths(fixture.home).lockPath,
            pid: process.pid,
            mechanism: "fcntl",
            release: async () => {
              releases += 1;
            },
          },
        }),
        openHost: async () => {
          openCalls += 1;
          throw new Error("host must not open for a foreign database");
        },
      });
      expect(result.kind).toBe("refused");
      if (result.kind === "refused") expect(result.error.code).toBe("home_invalid");
      expect(lstatSync(socketMatch).isSocket()).toBe(true);
      expect(lstatSync(daemonSocket).isSocket()).toBe(true);
    } finally {
      await new Promise<void>((resolve) => socketServer.close(() => resolve()));
      await new Promise<void>((resolve) => daemonServer.close(() => resolve()));
    }
    expect(releases).toBe(1);
    expect(openCalls).toBe(0);
    expect(existsSync(join(fixture.home, "argos-v2-identity.json"))).toBe(false);
    expect(readFileSync(dbPath, "utf8")).toBe("foreign-database-sentinel\n");
    expect(readFileSync(stagedToken, "utf8")).toBe("staged\n");
    expect(readFileSync(stagedMetadata, "utf8")).toBe("{}\n");
    expect(readFileSync(metadata, "utf8")).toBe('{"version":1,"foreign":true}\n');
  });
});
