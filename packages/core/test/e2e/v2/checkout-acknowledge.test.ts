/**
 * Phase 6 checkout acknowledgement E2E evidence with real daemon/CLI processes.
 *
 * Uses disposable Git repositories, fresh private homes and deterministic in-process hc doubles
 * with an independent launch ledger. Exercises W09/W10: authenticated operator acknowledgement,
 * wrong checkout/generation refusal, unverified-stop refusal across daemon restart, duplicate and
 * stale acknowledgement against a successor, reopen visibility, privacy and CLI exit mapping.
 * No real hc core, user home, socket or network service is touched.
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
const resultModuleUrl = pathToFileURL(join(coreDist, "adapters/result.js")).href;
const fakeHcModuleUrl = pathToFileURL(
  join(repoRoot, "packages/core/test/v2/fakes/hc.ts"),
).href;

const tempRoots: string[] = [];
const children = new Set<ChildProcess>();
const cleanupPids = new Set<number>();
const PROMPT_SENTINEL = "PROMPT_SENTINEL_P6_E2E";
const RESULT_SENTINEL = "RESULT_SENTINEL_P6_E2E";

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
  for (const pid of psPidsContaining(root).filter((value) => pidAlive(value))) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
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
    if (Date.now() > deadline) {
      throw new Error(`processes still reference temp roots: ${leftovers.join(",")}`);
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

function makeTempRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  chmodSync(root, 0o700);
  tempRoots.push(root);
  return root;
}

function makeDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function git(args: readonly string[], cwd: string, envHome: string): void {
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
}

const writerSource = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const out = await ctx.agent({ role: 'worker', prompt: goal, write: 'shared-checkout', output: z.object({ areas: z.array(z.string()) }) });",
  "    return { out };",
  "  },",
  "});",
  "",
].join("\n");

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly project: string;
  readonly tmp: string;
  readonly fakeDir: string;
  readonly workflowFile: string;
  readonly ledgerPath: string;
  readonly bootstrapPath: string;
  readonly configPath: string;
}

function makeFixture(): Fixture {
  const base = makeTempRoot("argos-v2-p6-ack-");
  const home = makeDir(join(base, "v2home"));
  const project = makeDir(join(base, "repo"));
  const tmp = makeDir(join(base, "tmp"));
  const fakeDir = makeDir(join(base, "fake-hc"));
  const gitHome = makeDir(join(base, "git-home"));
  git(["init", "-q", "."], project, gitHome);
  writeFileSync(join(project, "original.txt"), "original\n", { mode: 0o600 });
  git(["add", "original.txt"], project, gitHome);
  git(
    ["-c", "user.name=Argos Test", "-c", "user.email=argos-test@example.invalid", "commit", "-q", "-m", "init"],
    project,
    gitHome,
  );
  const workflowFile = join(project, "workflow.ts");
  writeFileSync(workflowFile, writerSource, { mode: 0o600 });
  const policy = {
    version: 1,
    allowedProjectRoots: [project],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: "shared-checkout" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
  };
  const policyPath = join(home, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
  const ledgerPath = join(base, "launches.jsonl");
  const bootstrapPath = join(base, "owner-bootstrap.mjs");
  const configPath = join(base, "owner-config.json");
  writeFileSync(
    bootstrapPath,
    [
      `import { V2Host } from ${JSON.stringify(hostModuleUrl)};`,
      `import { startDaemonOwner } from ${JSON.stringify(ownerModuleUrl)};`,
      `import { parseBoundedStructuredResult } from ${JSON.stringify(resultModuleUrl)};`,
      `import { createFakeHcPort } from ${JSON.stringify(fakeHcModuleUrl)};`,
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "const send = (message) => { if (typeof process.send === 'function') process.send(message); };",
      "const started = await startDaemonOwner({",
      "  home: config.home,",
      "  openHost: async (options) => {",
      "    const port = createFakeHcPort({",
      "      statePath: config.fakeDir,",
      "      ledgerPath: config.ledgerPath,",
      "      templates: ['claude'],",
      "      ...(Array.isArray(config.outcomes) ? { outcomes: config.outcomes } : {}),",
      "      ...(typeof config.cleanupFailure === 'string' ? { cleanupFailure: config.cleanupFailure } : {}),",
      "      onCreated: async (record) => {",
      "        if (config.marker === true) {",
      "          writeFileSync(record.cwd + '/writer-marker.txt', 'survives\\n', { mode: 0o600 });",
      "        }",
      "      },",
      "    });",
      "    const adapter = {",
      "      executor: 'hc',",
      "      routingIdentity: port.routingIdentity,",
      "      capabilities: {",
      "        executor: 'hc',",
      "        identity: 'labels',",
      "        adoption: 'verified-unique',",
      "        status: 'poll',",
      "        result: 'structured-json',",
      "        cleanup: 'kill-then-remove',",
      "        metering: 'none',",
      "        accessModes: ['read-only', 'shared-checkout'],",
      "        enforcesReadOnly: false,",
      "        enforcesWorktreeIsolation: false,",
      "      },",
      "      async prepare(request) {",
      "        const hello = await port.hello();",
      "        if (hello.generation !== 1) {",
      "          return { status: 'failed', failure: { code: 'version_incompatible', message: 'incompatible core' }, confirmed: true, retryable: false };",
      "        }",
      "        if (typeof request.name !== 'string' || typeof request.schema !== 'object' || request.schema === null) {",
      "          return { status: 'failed', failure: { code: 'invalid_request', message: 'invalid worker request' }, confirmed: true, retryable: false };",
      "        }",
      "        if (!request.target.startsWith('hc/')) {",
      "          return { status: 'failed', failure: { code: 'invalid_request', message: 'target must be hc/<template>' }, confirmed: true, retryable: false };",
      "        }",
      "        return { status: 'ready' };",
      "      },",
      "      async adopt(request) {",
      "        const launchLabel = request.labels['argos/v2/launch'];",
      "        const listed = await port.listTerminals({ all: true, labels: { 'argos/v2/launch': launchLabel } });",
      "        const matches = listed.filter((terminal) => Object.entries(request.labels).every(([key, value]) => terminal.labels[key] === value));",
      "        if (matches.length === 0) return { status: 'absent' };",
      "        if (matches.length > 1) return { status: 'uncertain', reason: 'multiple terminals match frozen launch labels' };",
      "        const terminal = matches[0];",
      "        if (terminal.name !== request.name || terminal.cwd !== request.projectRoot) {",
      "          return { status: 'mismatch', reason: 'terminal identity does not match frozen launch' };",
      "        }",
      "        return { status: 'found', handle: { address: terminal.address, name: terminal.name, target: request.target, projectRoot: request.projectRoot } };",
      "      },",
      "      async launch(request) {",
      "        const template = request.target.slice('hc/'.length);",
      "        const prompt = request.args && typeof request.args === 'object' ? request.args.prompt : undefined;",
      "        const terminal = await port.runTerminal({ argv: [template, prompt], cwd: request.projectRoot, name: request.name, labels: { ...request.labels } });",
      "        if (terminal.name !== request.name || terminal.cwd !== request.projectRoot) {",
      "          return { status: 'uncertain', reason: 'terminal identity does not match frozen launch' };",
      "        }",
      "        return { status: 'launched', handle: { address: terminal.address, name: terminal.name, target: request.target, projectRoot: request.projectRoot } };",
      "      },",
      "      async status(request, handle) {",
      "        const terminal = await port.getTerminal(handle.address);",
      "        if (terminal.state !== 'finished') return { status: 'running' };",
      "        const ok = terminal.exit_code === 0 && terminal.signal === null && (terminal.status === null || terminal.status.state === 'done');",
      "        return { status: 'terminal', exitCode: terminal.exit_code, signal: terminal.signal, reason: terminal.reason, protocolState: terminal.status ? terminal.status.state : null, ok };",
      "      },",
      "      async result(request, handle) {",
      "        const read = await port.readTerminal(handle.address, { lines: 0 });",
      "        if (read.complete === false) {",
      "          return { status: 'failed', failure: { code: 'invalid_output', message: 'incomplete output window' }, confirmed: true, retryable: true };",
      "        }",
      "        try {",
      "          const value = parseBoundedStructuredResult(read.text, request.schema, request.limits);",
      "          return { status: 'settled', value };",
      "        } catch {",
      "          return { status: 'failed', failure: { code: 'invalid_output', message: 'invalid structured output' }, confirmed: true, retryable: true };",
      "        }",
      "      },",
      "      async cleanup(request, handle, context) {",
      "        let terminal;",
      "        try {",
      "          terminal = await port.getTerminal(handle.address);",
      "        } catch (error) {",
      "          if (error && error.kind === 'not_found') {",
      "            return context && context.stopVerified === true",
      "              ? { status: 'cleaned' }",
      "              : { status: 'unresolved', reason: 'terminal record is missing' };",
      "          }",
      "          return { status: 'unresolved', reason: 'terminal inspection failed' };",
      "        }",
      "        if (terminal.name !== request.name || terminal.cwd !== request.projectRoot) {",
      "          return { status: 'unresolved', reason: 'terminal identity mismatch' };",
      "        }",
      "        if (terminal.state === 'live') {",
      "          try { await port.killTerminal(handle.address); } catch (error) {",
      "            if (!(error && error.kind === 'not_found' && context && context.stopVerified === true)) {",
      "              return { status: 'unresolved', reason: 'kill reply did not confirm exit' };",
      "            }",
      "            return { status: 'cleaned' };",
      "          }",
      "          try {",
      "            terminal = await port.getTerminal(handle.address);",
      "          } catch {",
      "            return { status: 'unresolved', reason: 'exit could not be verified after kill' };",
      "          }",
      "          if (terminal.state !== 'finished') {",
      "            return { status: 'unresolved', reason: 'terminal is still live after kill' };",
      "          }",
      "        }",
      "        if (context) {",
      "          try { await context.recordStopVerified(); } catch {",
      "            return { status: 'unresolved', reason: 'verified stop could not be recorded' };",
      "          }",
      "        }",
      "        try {",
      "          await port.removeTerminal(handle.address);",
      "          return { status: 'cleaned' };",
      "        } catch (error) {",
      "          if (error && error.kind === 'not_found') return { status: 'cleaned' };",
      "          return { status: 'unresolved', reason: 'remove failed' };",
      "        }",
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
      "  send({ kind: 'v2.p6.failed', status: started.kind, error: started.kind === 'refused' ? started.error : undefined });",
      "  process.exit(1);",
      "}",
      "send({ kind: 'v2.p6.ready', pid: started.owner.pid });",
      "await started.owner.closed;",
      "process.exit(0);",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return { base, home, project, tmp, fakeDir, workflowFile, ledgerPath, bootstrapPath, configPath };
}

function minimalEnv(fixture: Fixture): NodeJS.ProcessEnv {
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
  };
}

interface OwnerHandle {
  readonly child: ChildProcess;
  readonly pid: number;
  waitReady(): Promise<void>;
}

function startOwner(
  fixture: Fixture,
  options: {
    readonly outcomes: readonly string[];
    readonly marker?: boolean;
    readonly cleanupFailure?: string;
  },
): OwnerHandle {
  writeFileSync(
    fixture.configPath,
    `${JSON.stringify({
      home: fixture.home,
      fakeDir: fixture.fakeDir,
      ledgerPath: fixture.ledgerPath,
      outcomes: options.outcomes,
      ...(options.marker === undefined ? {} : { marker: options.marker }),
      ...(options.cleanupFailure === undefined ? {} : { cleanupFailure: options.cleanupFailure }),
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
  let readyResolve: (() => void) | undefined;
  let readyReject: ((error: Error) => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const timer = setTimeout(() => {
    readyReject?.(new Error(`owner did not become ready: ${stderr.slice(0, 600)}`));
  }, 30_000);
  child.on("message", (raw: unknown) => {
    if (typeof raw !== "object" || raw === null) return;
    const message = raw as Record<string, unknown>;
    if (message["kind"] === "v2.p6.ready") {
      const pid = Number(message["pid"]);
      if (Number.isInteger(pid) && pid > 0) cleanupPids.add(pid);
      clearTimeout(timer);
      readyResolve?.();
    }
    if (message["kind"] === "v2.p6.failed") {
      clearTimeout(timer);
      readyReject?.(new Error(`owner failed: ${JSON.stringify(message)}`));
    }
  });
  child.on("exit", () => {
    children.delete(child);
    clearTimeout(timer);
  });
  return {
    child,
    pid: child.pid ?? 0,
    waitReady: async () => {
      await ready;
    },
  };
}

async function killOwner(owner: OwnerHandle): Promise<void> {
  try {
    owner.child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
  const deadline = Date.now() + 5_000;
  while (pidAlive(owner.pid) && Date.now() < deadline) await sleep(20);
  if (pidAlive(owner.pid)) throw new Error(`owner ${owner.pid} did not die`);
}

async function runCli(
  fixture: Fixture,
  args: readonly string[],
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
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
  return await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      children.delete(child);
      resolve({ code, stdout, stderr });
    });
  });
}

function ledgerRecords(fixture: Fixture): Array<Record<string, unknown>> {
  if (!existsSync(fixture.ledgerPath)) return [];
  const text = readFileSync(fixture.ledgerPath, "utf8").trim();
  if (text.length === 0) return [];
  return text.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

async function statusJson(
  fixture: Fixture,
  runId: string,
): Promise<Record<string, any>> {
  const result = await runCli(fixture, ["status", runId, "--json"]);
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return JSON.parse(result.stdout) as Record<string, any>;
}

async function waitForHeld(
  fixture: Fixture,
  runId: string,
  requireCleanupDone = true,
): Promise<{
  readonly detail: Record<string, any>;
  readonly held: Record<string, any>;
  readonly checkoutRef: string;
  readonly generation: number;
}> {
  let captured:
    | {
        readonly detail: Record<string, any>;
        readonly held: Record<string, any>;
        readonly checkoutRef: string;
        readonly generation: number;
      }
    | undefined;
  await waitUntil(async () => {
    const detail = await statusJson(fixture, runId);
    const held = (detail["run"]?.["checkout"]?.["requests"] ?? []).find(
      (request: Record<string, unknown>) => request["state"] === "held",
    ) as Record<string, unknown> | undefined;
    const attempts = (detail["run"]?.["attempts"] ?? []) as Array<Record<string, unknown>>;
    if (
      held !== undefined &&
      (!requireCleanupDone || attempts[0]?.["cleanup"] === "done") &&
      attempts[0]?.["inspectionHold"] === true
    ) {
      captured = {
        detail,
        held,
        checkoutRef: String(held["checkout"]),
        generation: Number(held["generation"]),
      };
      return true;
    }
    return false;
  }, "held checkout");
  return captured as NonNullable<typeof captured>;
}

async function scenarioHeldWriterAcknowledgement(): Promise<void> {
  const fixture = makeFixture();
  const first = startOwner(fixture, {
    outcomes: ["invalid-output", "running"],
    marker: true,
  });
  await first.waitReady();
  const submitted = await runCli(fixture, [
    "run",
    "workflow.ts",
    "--input-json",
    JSON.stringify({ goal: PROMPT_SENTINEL }),
    "--request-id",
    "p6-hold-writer",
    "--json",
  ]);
  expect(submitted.code, submitted.stderr).toBe(0);
  const runId = (JSON.parse(submitted.stdout) as { readonly runId: string }).runId;
  const waited = await runCli(fixture, ["wait", runId, "--timeout", "30s", "--json"]);
  expect(waited.code).toBe(1);
  expect(JSON.parse(waited.stdout)).toMatchObject({
    runId,
    status: "failed",
    terminal: true,
    failure: { code: "invalid_output" },
  });
  const initial = await waitForHeld(fixture, runId);
  const attemptId = String(initial.held["attemptId"]);
  expect(initial.detail["run"]["status"]).toBe("failed");
  expect(initial.held).toMatchObject({
    mode: "shared-checkout",
    state: "held",
    reason: "inspection_hold",
    generation: initial.generation,
    blockingRunId: runId,
    blockingAttemptId: attemptId,
    blockingGeneration: initial.generation,
  });
  expect(initial.checkoutRef).toMatch(/^[0-9a-f]{64}$/u);
  expect(initial.detail["run"]["checkout"]).toMatchObject({
    enforcesReadOnly: false,
    enforcesWorktreeIsolation: false,
  });
  expect(initial.detail["run"]["attempts"][0]).toMatchObject({
    launchId: attemptId,
    workerWriteMode: "shared-checkout",
    cleanup: "done",
    stopVerified: true,
    inspectionHold: true,
    checkoutHeld: true,
    generation: initial.generation,
    checkout: initial.checkoutRef,
  });
  expect(ledgerRecords(fixture)).toHaveLength(1);
  expect(readFileSync(join(fixture.project, "writer-marker.txt"), "utf8")).toBe("survives\n");

  // Public status/watch JSON and human output never expose paths, prompts or ledger secrets.
  const statusResult = await runCli(fixture, ["status", runId, "--json"]);
  expect(statusResult.code, statusResult.stderr).toBe(0);
  expect(statusResult.stdout).not.toContain(fixture.project);
  expect(statusResult.stdout).not.toContain(PROMPT_SENTINEL);
  expect(statusResult.stdout).not.toContain(RESULT_SENTINEL);
  const statusHuman = await runCli(fixture, ["status", runId]);
  expect(statusHuman.code, statusHuman.stderr).toBe(0);
  expect(statusHuman.stdout).toContain("checkout enforcement enforcesReadOnly=false enforcesWorktreeIsolation=false");
  expect(statusHuman.stdout).toContain(
    `checkout held mode=shared-checkout reason=inspection_hold attempt=${attemptId} ` +
      `generation=${String(initial.generation)} checkout=${initial.checkoutRef}`,
  );
  expect(statusHuman.stdout).not.toContain(fixture.project);
  expect(statusHuman.stdout).not.toContain(PROMPT_SENTINEL);

  const watchJson = await runCli(fixture, ["watch", runId, "--snapshot", "--jsonl"]);
  expect(watchJson.code, watchJson.stderr).toBe(0);
  const watchLines = watchJson.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
  expect(watchLines[0]?.["type"]).toBe("snapshot");
  expect(watchLines[0]?.["run"]?.["checkout"]).toMatchObject({
    enforcesReadOnly: false,
    enforcesWorktreeIsolation: false,
  });
  expect(JSON.stringify(watchLines[0]?.["run"]?.["checkout"])).toContain(initial.checkoutRef);
  expect(watchJson.stdout).not.toContain(fixture.project);
  expect(watchJson.stdout).not.toContain(PROMPT_SENTINEL);
  const watchHuman = await runCli(fixture, ["watch", runId, "--snapshot"]);
  expect(watchHuman.code, watchHuman.stderr).toBe(0);
  expect(watchHuman.stdout).toContain("waiting=0 held=1");
  expect(watchHuman.stdout).toContain("enforcesReadOnly=false enforcesWorktreeIsolation=false");
  expect(watchHuman.stdout).not.toContain(fixture.project);

  // Wrong checkout and generation are refused without mutation (validation exit 2).
  for (const [flag, value] of [
    ["--checkout", "0".repeat(64)],
    ["--generation", String(initial.generation + 1)],
  ] as const) {
    const args = [
      "checkout",
      "acknowledge",
      "--run",
      runId,
      "--attempt",
      attemptId,
      "--generation",
      String(initial.generation),
      "--checkout",
      initial.checkoutRef,
      "--json",
    ];
    const index = args.indexOf(flag);
    args[index + 1] = value;
    const refused = await runCli(fixture, args);
    expect(refused.code, `${flag} ${refused.stderr}`).toBe(2);
    expect(JSON.parse(refused.stdout)).toMatchObject({ code: "request_conflict", runId });
    const still = await statusJson(fixture, runId);
    expect(still["run"]?.["checkout"]?.["requests"]?.[0]).toMatchObject({
      state: "held",
      generation: initial.generation,
      checkout: initial.checkoutRef,
    });
  }

  // Reopen the daemon: the terminal hold remains discoverable after restart.
  await killOwner(first);
  const restarted = startOwner(fixture, {
    outcomes: ["invalid-output", "running"],
    marker: true,
  });
  await restarted.waitReady();
  const reopened = await statusJson(fixture, runId);
  expect(reopened["run"]?.["checkout"]?.["requests"]?.[0]).toMatchObject({
    state: "held",
    reason: "inspection_hold",
    mode: "shared-checkout",
    attemptId,
    generation: initial.generation,
    checkout: initial.checkoutRef,
  });
  expect(ledgerRecords(fixture)).toHaveLength(1);

  // A successor writer queues with no launch until acknowledgement releases the hold.
  const successorSubmit = await runCli(fixture, [
    "run",
    "workflow.ts",
    "--input-json",
    JSON.stringify({ goal: PROMPT_SENTINEL }),
    "--request-id",
    "p6-hold-successor",
    "--json",
  ]);
  expect(successorSubmit.code, successorSubmit.stderr).toBe(0);
  const successorId = (JSON.parse(successorSubmit.stdout) as { readonly runId: string }).runId;
  await waitUntil(async () => {
    const detail = await statusJson(fixture, successorId);
    return (detail["run"]?.["checkout"]?.["requests"] ?? []).some(
      (request: Record<string, unknown>) =>
        request["state"] === "waiting" &&
        request["blockingRunId"] === runId &&
        request["blockingAttemptId"] === attemptId,
    );
  }, "successor waiting status");
  await sleep(300);
  expect(ledgerRecords(fixture)).toHaveLength(1);

  const acknowledged = await runCli(fixture, [
    "checkout",
    "acknowledge",
    "--run",
    runId,
    "--attempt",
    attemptId,
    "--generation",
    String(initial.generation),
    "--checkout",
    initial.checkoutRef,
    "--json",
  ]);
  expect(acknowledged.code, acknowledged.stderr).toBe(0);
  const ackResult = JSON.parse(acknowledged.stdout) as Record<string, unknown>;
  expect(ackResult).toMatchObject({
    runId,
    attempt: attemptId,
    generation: initial.generation,
    checkout: initial.checkoutRef,
    mode: "shared-checkout",
  });
  const humanAck = await runCli(fixture, [
    "checkout",
    "acknowledge",
    "--run",
    runId,
    "--attempt",
    attemptId,
    "--generation",
    String(initial.generation),
    "--checkout",
    initial.checkoutRef,
    "--json",
  ]);
  expect(humanAck.code).toBe(2);
  expect(JSON.parse(humanAck.stdout)).toMatchObject({ code: "request_conflict", runId });

  const afterAck = await statusJson(fixture, runId);
  expect(afterAck["run"]?.["status"]).toBe("failed");
  expect(afterAck["run"]?.["failure"]).toMatchObject({ code: "invalid_output" });
  expect(afterAck["run"]?.["checkout"]?.["requests"]).toHaveLength(0);
  expect(afterAck["run"]?.["attempts"]?.[0]).toMatchObject({
    failureCode: "invalid_output",
    inspectionHold: false,
    checkoutHeld: false,
    acknowledgedAt: ackResult["acknowledgedAt"],
  });
  expect(readFileSync(join(fixture.project, "writer-marker.txt"), "utf8")).toBe("survives\n");
  await waitUntil(() => ledgerRecords(fixture).length === 2, "successor launch after acknowledgement");
  expect(ledgerRecords(fixture)[1]?.["address"]).toBeDefined();

  // Stale acknowledgement cannot release or affect the live successor owner.
  await waitUntil(async () => {
    const detail = await statusJson(fixture, successorId);
    const attempt = detail["run"]?.["attempts"]?.[0];
    return attempt?.["checkoutHeld"] === true;
  }, "successor active owner");
  const stale = await runCli(fixture, [
    "checkout",
    "acknowledge",
    "--run",
    runId,
    "--attempt",
    attemptId,
    "--generation",
    String(initial.generation),
    "--checkout",
    initial.checkoutRef,
    "--json",
  ]);
  expect(stale.code).toBe(2);
  expect(JSON.parse(stale.stdout)).toMatchObject({ code: "request_conflict", runId });
  const successorStill = await statusJson(fixture, successorId);
  expect(successorStill["run"]?.["attempts"]?.[0]?.["checkoutHeld"]).toBe(true);
  expect(ledgerRecords(fixture)).toHaveLength(2);

  await runCli(fixture, ["cancel", successorId, "--json"]);
  expect(ledgerRecords(fixture)).toHaveLength(2);
  try {
    restarted.child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

async function scenarioUnverifiedStopAcknowledgement(): Promise<void> {
  const fixture = makeFixture();
  const first = startOwner(fixture, {
    outcomes: ["running"],
    cleanupFailure: "kill",
  });
  await first.waitReady();
  const submitted = await runCli(fixture, [
    "run",
    "workflow.ts",
    "--input-json",
    JSON.stringify({ goal: PROMPT_SENTINEL }),
    "--request-id",
    "p6-unverified-stop",
    "--json",
  ]);
  expect(submitted.code, submitted.stderr).toBe(0);
  const runId = (JSON.parse(submitted.stdout) as { readonly runId: string }).runId;
  await waitUntil(() => ledgerRecords(fixture).length === 1, "writer launch");
  await sleep(150);
  const cancelled = await runCli(fixture, ["cancel", runId, "--json"]);
  expect(cancelled.code, cancelled.stderr).toBe(0);
  expect(JSON.parse(cancelled.stdout)).toMatchObject({ runId, status: "cancelled" });
  const held = await waitForHeld(fixture, runId, false);
  expect(held.detail["run"]?.["status"]).toBe("cancelled");
  expect(held.detail["run"]?.["attempts"]?.[0]).toMatchObject({
    cleanup: "unresolved",
    stopVerified: false,
    inspectionHold: true,
    checkoutHeld: true,
  });
  const attemptId = String(held.held["attemptId"]);
  const refused = await runCli(fixture, [
    "checkout",
    "acknowledge",
    "--run",
    runId,
    "--attempt",
    attemptId,
    "--generation",
    String(held.generation),
    "--checkout",
    held.checkoutRef,
    "--json",
  ]);
  expect(refused.code, `${refused.stderr} ${refused.stdout}`).toBe(2);
  expect(JSON.parse(refused.stdout)).toMatchObject({ code: "request_conflict", runId });
  const stillHeld = await statusJson(fixture, runId);
  expect(stillHeld["run"]?.["attempts"]?.[0]).toMatchObject({
    cleanup: "unresolved",
    stopVerified: false,
    inspectionHold: true,
    checkoutHeld: true,
  });

  // Restart with a healthy cleanup path: verified termination leaves the hold until acknowledged.
  await killOwner(first);
  const restarted = startOwner(fixture, { outcomes: ["running"] });
  await restarted.waitReady();
  await waitUntil(async () => {
    const detail = await statusJson(fixture, runId);
    return detail["run"]?.["attempts"]?.[0]?.["cleanup"] === "done";
  }, "verified cleanup after restart");
  const verified = await statusJson(fixture, runId);
  expect(verified["run"]?.["attempts"]?.[0]).toMatchObject({
    cleanup: "done",
    stopVerified: true,
    inspectionHold: true,
    checkoutHeld: true,
  });
  const acknowledged = await runCli(fixture, [
    "checkout",
    "acknowledge",
    "--run",
    runId,
    "--attempt",
    attemptId,
    "--generation",
    String(held.generation),
    "--checkout",
    held.checkoutRef,
    "--json",
  ]);
  expect(acknowledged.code, `${acknowledged.stderr} ${acknowledged.stdout}`).toBe(0);
  expect(JSON.parse(acknowledged.stdout)).toMatchObject({
    runId,
    attempt: attemptId,
    generation: held.generation,
    checkout: held.checkoutRef,
    mode: "shared-checkout",
  });
  const released = await statusJson(fixture, runId);
  expect(released["run"]?.["status"]).toBe("cancelled");
  expect(released["run"]?.["checkout"]?.["requests"]).toHaveLength(0);
  expect(released["run"]?.["attempts"]?.[0]).toMatchObject({
    cleanup: "done",
    stopVerified: true,
    inspectionHold: false,
    checkoutHeld: false,
  });
  expect(ledgerRecords(fixture)).toHaveLength(1);
  try {
    restarted.child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

describe("Phase 6 writable checkout acknowledgement barriers", () => {
  it(
    "W09/W10 acknowledges a held writer once, refuses wrong/duplicate/stale requests, wakes a successor and preserves privacy across reopen",
    async () => {
      expect(existsSync(cliEntry), "run npm run build before the E2E checkout-acknowledge suite").toBe(true);
      await scenarioHeldWriterAcknowledgement();
    },
    120_000,
  );

  it(
    "W10 refuses acknowledgement while termination is unverified, then releases the terminal hold after cleanup and restart",
    async () => {
      await scenarioUnverifiedStopAcknowledgement();
    },
    120_000,
  );
});
