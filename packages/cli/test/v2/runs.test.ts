/**
 * Process-free Phase 11 CLI suite: argument/input/duration validation before any daemon work,
 * one bounded source read, stable submit payloads and request ids, public summary output, control
 * calls, terminal-only wait slicing/timeout semantics and exit codes.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { V2_LIMITS } from "@thaodangspace/argos-core/v2/contracts";

import { runV2Cli } from "../../src/v2/index.js";
import { runCancelCommand, runResumeCommand } from "../../src/v2/control.js";
import { runLsCommand, runStatusCommand } from "../../src/v2/inspect.js";
import { parseDurationMs } from "../../src/v2/output.js";
import { runRunCommand } from "../../src/v2/run.js";
import { runWaitCommand } from "../../src/v2/wait.js";
import type { V2CliIo } from "../../src/v2/validate.js";

const tempDirs: string[] = [];

function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "argos-v2-phase11-cli-"));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function captureIo(): { io: V2CliIo; stdout: string; stderr: string } {
  const state = { stdout: "", stderr: "" };
  return {
    io: {
      stdout: (text) => {
        state.stdout += text;
      },
      stderr: (text) => {
        state.stderr += text;
      },
    },
    get stdout() {
      return state.stdout;
    },
    get stderr() {
      return state.stderr;
    },
  };
}

interface CallRecord {
  readonly method: string;
  readonly params: unknown;
  readonly options: Record<string, unknown> | undefined;
}

function fakeDaemon(
  handler: (method: string, params: unknown, options: Record<string, unknown> | undefined) => unknown | Promise<unknown>,
): { readonly calls: CallRecord[]; readonly callDaemon: (...args: any[]) => Promise<any> } {
  const calls: CallRecord[] = [];
  return {
    calls,
    callDaemon: async (method: string, params: unknown, options?: Record<string, unknown>) => {
      calls.push({ method, params, options });
      return await handler(method, params, options);
    },
  };
}

const SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "export default workflow({ input: z.object({ goal: z.string() }), async run(ctx, { goal }) {",
  "  const r = await ctx.agent({ role: 'worker', prompt: goal, output: z.object({ ok: z.boolean() }) });",
  "  return { r };",
  "} });",
  "",
].join("\n");

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("v2 Phase 11 CLI run validation and submission", () => {
  it("rejects malformed input, invalid request ids and missing sources locally with zero daemon calls", async () => {
    const dir = makeTemp();
    const project = join(dir, "project");
    mkdirSync(project, { mode: 0o700 });
    const file = join(project, "workflow.ts");
    writeFileSync(file, SOURCE, { mode: 0o600 });
    const daemon = fakeDaemon(() => {
      throw new Error("must not call daemon");
    });
    const options = { cwd: project, callDaemon: daemon.callDaemon as never };

    const malformedIo = captureIo();
    expect(
      await runRunCommand(["workflow.ts", "--input-json", "{bad", "--json"], malformedIo.io, options),
    ).toBe(2);
    expect((JSON.parse(malformedIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_json");

    const oversizeIo = captureIo();
    const huge = JSON.stringify({ x: "a".repeat(V2_LIMITS.maxJsonValueBytes) });
    expect(
      await runRunCommand(["workflow.ts", "--input-json", huge, "--json"], oversizeIo.io, options),
    ).toBe(2);
    expect((JSON.parse(oversizeIo.stdout) as Record<string, unknown>)["code"]).toBe("json_too_large");

    const badIdIo = captureIo();
    expect(
      await runRunCommand(
        ["workflow.ts", "--request-id", "x".repeat(129), "--json"],
        badIdIo.io,
        options,
      ),
    ).toBe(2);
    expect((JSON.parse(badIdIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");

    const missingIo = captureIo();
    expect(await runRunCommand(["missing.ts", "--json"], missingIo.io, options)).toBe(2);
    expect((JSON.parse(missingIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");

    const missingArgIo = captureIo();
    expect(await runRunCommand(["--json"], missingArgIo.io, options)).toBe(2);
    const unknownIo = captureIo();
    expect(await runRunCommand(["--bogus", "--json"], unknownIo.io, options)).toBe(2);

    const badContinueIo = captureIo();
    expect(
      await runRunCommand(
        ["workflow.ts", "--continue-from", "x".repeat(129), "--json"],
        badContinueIo.io,
        options,
      ),
    ).toBe(2);
    expect((JSON.parse(badContinueIo.stdout) as Record<string, unknown>)["code"]).toBe(
      "invalid_request",
    );

    expect(daemon.calls).toHaveLength(0);
    expect(existsSync(join(dir, "v2home"))).toBe(false);
  });

  it("reads a file or stdin once, resolves cwd, preserves source bytes and sends one stable payload", async () => {
    const dir = makeTemp();
    const project = join(dir, "project");
    mkdirSync(project, { mode: 0o700 });
    const realProject = realpathSync(project);
    const bomSource = `\uFEFF${SOURCE}`;
    writeFileSync(join(project, "workflow.ts"), bomSource, { mode: 0o600 });

    const fileDaemon = fakeDaemon(() => ({ runId: "run-file", status: "queued" }));
    const fileIo = captureIo();
    expect(
      await runRunCommand(
        [
          "workflow.ts",
          "--input-json",
          '{"goal":"review"}',
          "--request-id",
          "req-file",
          "--json",
        ],
        fileIo.io,
        { cwd: project, callDaemon: fileDaemon.callDaemon as never },
      ),
    ).toBe(0);
    expect(JSON.parse(fileIo.stdout)).toEqual({ runId: "run-file", status: "queued" });
    expect(fileDaemon.calls).toHaveLength(1);
    expect(fileDaemon.calls[0]?.method).toBe("run.submit");
    expect(fileDaemon.calls[0]?.params).toEqual({
      requestId: "req-file",
      source: bomSource,
      cwd: realProject,
      input: { goal: "review" },
    });

    let reads = 0;
    const stdin: AsyncIterable<Uint8Array> = {
      async *[Symbol.asyncIterator]() {
        reads += 1;
        yield Buffer.from(SOURCE, "utf8");
      },
    };
    const stdinDaemon = fakeDaemon(() => ({ runId: "run-stdin", status: "queued" }));
    const stdinIo = captureIo();
    expect(
      await runRunCommand(["-", "--request-id", "req-stdin", "--json"], stdinIo.io, {
        cwd: project,
        stdin,
        callDaemon: stdinDaemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(reads).toBe(1);
    const params = stdinDaemon.calls[0]?.params as Record<string, unknown>;
    expect(params["requestId"]).toBe("req-stdin");
    expect(params["source"]).toBe(SOURCE);
    expect(params["cwd"]).toBe(realProject);
    expect("input" in params).toBe(false);

    const autonDaemon = fakeDaemon(() => ({ runId: "run-auto", status: "queued" }));
    const autoIo = captureIo();
    expect(
      await runRunCommand(["workflow.ts", "--json"], autoIo.io, {
        cwd: project,
        callDaemon: autonDaemon.callDaemon as never,
      }),
    ).toBe(0);
    const autoParams = autonDaemon.calls[0]?.params as Record<string, unknown>;
    expect(autoParams["requestId"]).toMatch(/^run-[0-9a-f]{24}$/u);
    expect(autoParams["input"]).toBeUndefined();

    const continueDaemon = fakeDaemon(() => ({ runId: "run-next", status: "queued" }));
    const continueIo = captureIo();
    expect(
      await runRunCommand(
        ["workflow.ts", "--continue-from", "run-prev", "--request-id", "req-next", "--json"],
        continueIo.io,
        { cwd: project, callDaemon: continueDaemon.callDaemon as never },
      ),
    ).toBe(0);
    expect(continueDaemon.calls[0]?.params).toMatchObject({
      requestId: "req-next",
      cwd: realProject,
      continueFrom: "run-prev",
    });
    const helpIo = captureIo();
    expect(await runRunCommand(["--help"], helpIo.io, { cwd: project })).toBe(0);
    expect(helpIo.stdout).toContain("--continue-from <runId>");
  });
});

describe("v2 Phase 11 CLI inspection, control and wait", () => {
  it("passes bounded public summaries through ls/status without replay fields", async () => {
    const statusResult = {
      run: {
        runId: "run-1",
        status: "completed",
        createdAt: 10,
        updatedAt: 20,
        cursor: 4,
        deadlineAt: 500,
        suspensionReason: null,
        operations: [
          {
            operationKey: "run-1::0",
            branchPath: "",
            ordinal: 0,
            kind: "agent",
            status: "settled",
            attempt: 1,
            attempts: 1,
            executor: "hc",
            target: "hc/worker",
            launchIds: ["run-1::0#1"],
            failureCode: null,
            timing: { startedAt: 11, updatedAt: 19 },
          },
        ],
        attempts: [
          {
            launchId: "run-1::0#1",
            operationKey: "run-1::0",
            attempt: 1,
            executor: "hc",
            target: "hc/worker",
            role: "worker",
            phase: "settled",
            crossed: true,
            cleanup: "done",
            cleanupReason: null,
            failureCode: null,
            timing: { startedAt: 11, updatedAt: 19 },
          },
        ],
        budgets: {
          reservations: { operations: 1, workers: 1, attempts: 1, activeWorkers: 0 },
          limits: { maxOperations: 100, maxConcurrentWorkersPerRun: 3 },
        },
        unresolvedWorkers: [],
      },
    };
    const daemon = fakeDaemon((method) => {
      if (method === "run.list") {
        return {
          runs: [
            {
              runId: "run-1",
              status: "completed",
              createdAt: 10,
              updatedAt: 20,
              cursor: 4,
              suspensionReason: null,
            },
          ],
        };
      }
      return statusResult;
    });
    const lsIo = captureIo();
    expect(await runLsCommand(["--json"], lsIo.io, { callDaemon: daemon.callDaemon as never })).toBe(0);
    const lsJson = JSON.parse(lsIo.stdout) as { runs: Array<Record<string, unknown>> };
    expect(lsJson.runs).toHaveLength(1);
    expect(lsJson.runs[0]?.["runId"]).toBe("run-1");
    expect(lsIo.stdout).not.toContain("result");
    expect(lsIo.stdout).not.toContain("prompt");

    const statusIo = captureIo();
    expect(
      await runStatusCommand(["run-1", "--json"], statusIo.io, {
        callDaemon: daemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(JSON.parse(statusIo.stdout)).toEqual(statusResult);
    expect(statusIo.stdout).not.toContain("args");
    expect(statusIo.stdout).not.toContain("schema");
    expect(statusIo.stdout).not.toContain("result");
    expect(daemon.calls.map((call) => call.method)).toEqual(["run.list", "run.status"]);

    const badIo = captureIo();
    const badDaemon = fakeDaemon(() => ({ run: { runId: "run-1" } }));
    expect(
      await runStatusCommand(["run-1", "--json"], badIo.io, {
        callDaemon: badDaemon.callDaemon as never,
      }),
    ).toBe(1);
    expect((JSON.parse(badIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_rpc");
  });

  it("sends cancel/resume requests and validates the returned run status", async () => {
    const daemon = fakeDaemon((method, params) => {
      const runId = (params as { runId: string }).runId;
      return { runId, status: method === "run.cancel" ? "cancelled" : "running" };
    });
    const cancelIo = captureIo();
    expect(
      await runCancelCommand(["run-9", "--json"], cancelIo.io, {
        callDaemon: daemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(JSON.parse(cancelIo.stdout)).toEqual({ runId: "run-9", status: "cancelled" });
    const resumeIo = captureIo();
    expect(
      await runResumeCommand(["run-9", "--json"], resumeIo.io, {
        callDaemon: daemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(JSON.parse(resumeIo.stdout)).toEqual({ runId: "run-9", status: "running" });
    expect(daemon.calls.map((call) => call.method)).toEqual(["run.cancel", "run.resume"]);

    const badIo = captureIo();
    expect(await runCancelCommand(["--json"], badIo.io, { callDaemon: daemon.callDaemon as never })).toBe(2);
  });

  it("waits in bounded slices for terminal value, exits 1 for failed, and returns timed_out without cancelling", async () => {
    const waitBase = {
      runId: "run-w",
      cursor: 3,
      createdAt: 1,
      updatedAt: 5,
    };
    const completed = {
      ...waitBase,
      status: "completed",
      terminal: true,
      result: { ok: true },
    };
    const daemon = fakeDaemon(() => completed);
    const okIo = captureIo();
    expect(
      await runWaitCommand(["run-w", "--timeout", "1m", "--json"], okIo.io, {
        callDaemon: daemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(JSON.parse(okIo.stdout)).toEqual(completed);
    expect(daemon.calls[0]?.method).toBe("run.wait");
    const params = daemon.calls[0]?.params as Record<string, unknown>;
    expect(params).toEqual({ runId: "run-w", timeoutMs: 10_000 });

    const failedDaemon = fakeDaemon(() => ({
      ...waitBase,
      status: "failed",
      terminal: true,
      failure: { code: "operation_failed", message: "worker failed" },
    }));
    const failedIo = captureIo();
    expect(
      await runWaitCommand(["run-w", "--timeout", "10s", "--json"], failedIo.io, {
        callDaemon: failedDaemon.callDaemon as never,
      }),
    ).toBe(1);
    expect((JSON.parse(failedIo.stdout) as Record<string, unknown>)["status"]).toBe("failed");
    expect(failedDaemon.calls.map((call) => call.method)).toEqual(["run.wait"]);

    let attempts = 0;
    const pendingDaemon = fakeDaemon(() => {
      attempts += 1;
      if (attempts === 1) {
        return {
          ...waitBase,
          status: "running",
          terminal: false,
        };
      }
      return {
        ...waitBase,
        status: "completed",
        terminal: true,
        result: { second: true },
      };
    });
    const pendingIo = captureIo();
    expect(
      await runWaitCommand(["run-w", "--timeout", "20s", "--json"], pendingIo.io, {
        callDaemon: pendingDaemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(pendingDaemon.calls).toHaveLength(2);
    expect((JSON.parse(pendingIo.stdout) as Record<string, unknown>)["result"]).toEqual({ second: true });

    const neverDaemon = fakeDaemon(() => ({
      ...waitBase,
      status: "running",
      terminal: false,
    }));
    const timeoutIo = captureIo();
    expect(
      await runWaitCommand(["run-w", "--timeout", "0", "--json"], timeoutIo.io, {
        callDaemon: neverDaemon.callDaemon as never,
      }),
    ).toBe(4);
    const timeoutJson = JSON.parse(timeoutIo.stdout) as Record<string, unknown>;
    expect(timeoutJson["code"]).toBe("timed_out");
    expect(timeoutJson["runId"]).toBe("run-w");
    expect(neverDaemon.calls).toHaveLength(0);

    const invalidIo = captureIo();
    expect(await runWaitCommand(["run-w", "--timeout", "5x", "--json"], invalidIo.io, {
      callDaemon: daemon.callDaemon as never,
    })).toBe(2);
    const missingTimeoutIo = captureIo();
    expect(await runWaitCommand(["run-w", "--json"], missingTimeoutIo.io, {
      callDaemon: daemon.callDaemon as never,
    })).toBe(2);
    const badIdIo = captureIo();
    expect(await runWaitCommand(["", "--timeout", "1s", "--json"], badIdIo.io, {
      callDaemon: daemon.callDaemon as never,
    })).toBe(2);
  });

  it("parses durations and wires the v2 CLI commands without starting a daemon for usage errors", async () => {
    expect(parseDurationMs("500ms", "--timeout")).toBe(500);
    expect(parseDurationMs("30s", "--timeout")).toBe(30_000);
    expect(parseDurationMs("5m", "--timeout")).toBe(300_000);
    expect(parseDurationMs("1h", "--timeout")).toBe(3_600_000);
    expect(() => parseDurationMs("-1s", "--timeout")).toThrowError(
      expect.objectContaining({ code: "invalid_request" }),
    );

    const dir = makeTemp();
    const home = join(dir, "v2home");
    const env = {
      HOME: dir,
      ARGOS_V2_HOME: home,
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HC_SOCKET: join(dir, "private-hc", "absent.sock"),
    };
    const helpIo = captureIo();
    expect(await runV2Cli(["--help"], helpIo.io, { env })).toBe(0);
    expect(helpIo.stdout).toContain("argos run");
    expect(helpIo.stdout).toContain("argos wait");
    expect(helpIo.stdout).toContain("argos cancel");

    const badWaitIo = captureIo();
    expect(await runV2Cli(["wait", "run-1", "--timeout", "nope", "--json"], badWaitIo.io, { env })).toBe(2);
    expect((JSON.parse(badWaitIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");

    const badRunIo = captureIo();
    expect(await runV2Cli(["run", "--help"], badRunIo.io, { env })).toBe(0);
    expect(badRunIo.stdout).toContain("argos run <file|->");

    expect(existsSync(home)).toBe(false);
  });
});
