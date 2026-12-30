/**
 * Process-free Phase 14 CLI suite: streaming `watch` frames and exit/stderr contracts, JSON/JSONL
 * separation, `wait --until gate-or-terminal` and suspension/timeout behavior, and readable
 * failed `status` output. Real sockets, cursors, slow peers and the §2 journey live in the E2E
 * journey suite.
 */

import { describe, expect, it } from "vitest";

import { runStatusCommand } from "../../src/v2/inspect.js";
import { runV2Cli } from "../../src/v2/index.js";
import { runWaitCommand } from "../../src/v2/wait.js";
import { runWatchCommand } from "../../src/v2/watch.js";
import type { V2CliIo } from "../../src/v2/validate.js";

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

interface StreamCall {
  readonly method: string;
  readonly params: unknown;
  readonly options: unknown;
}

function fakeStream(
  produce: (
    method: string,
    params: unknown,
    onResult: (frame: unknown) => boolean | void | Promise<boolean | void>,
  ) => Promise<void> | void,
): { readonly calls: StreamCall[]; readonly streamDaemon: (...args: any[]) => Promise<void> } {
  const calls: StreamCall[] = [];
  return {
    calls,
    streamDaemon: async (method, params, onResult, options) => {
      calls.push({ method, params, options });
      await produce(method, params, onResult);
    },
  };
}

function fakeDaemon(handler: (method: string, params: unknown) => unknown): {
  readonly calls: Array<{ readonly method: string; readonly params: unknown; readonly options?: unknown }>;
  readonly callDaemon: (...args: any[]) => Promise<any>;
} {
  const calls: Array<{ readonly method: string; readonly params: unknown; readonly options?: unknown }> = [];
  return {
    calls,
    callDaemon: async (method: string, params: unknown, options?: unknown) => {
      calls.push({ method, params, ...(options === undefined ? {} : { options }) });
      return await handler(method, params);
    },
  };
}

function eventFrame(cursor: number, payload: Record<string, unknown>, runId = "run-1") {
  return {
    protocol: 1,
    version: 1,
    type: "event",
    runId,
    cursor,
    at: 1_700_000_000_000 + cursor,
    event: payload,
  };
}

const RUN_DETAIL = {
  runId: "run-1",
  status: "completed" as const,
  createdAt: 10,
  updatedAt: 20,
  cursor: 3,
  deadlineAt: 500,
  suspensionReason: null,
  operations: [],
  attempts: [],
  unresolvedWorkers: [],
  gates: [],
};

function endFrame(
  cursor: number,
  status: "completed" | "failed" | "cancelled" | "waiting" = "completed",
  runId = "run-1",
) {
  const terminal = status === "completed" || status === "failed" || status === "cancelled";
  return { protocol: 1, version: 1, type: "watch_end", runId, status, cursor, terminal };
}

function snapshotFrame(runId = "run-1", status = "completed", cursor = 3) {
  return {
    protocol: 1,
    version: 1,
    type: "snapshot",
    run: { ...RUN_DETAIL, runId, status, cursor },
  };
}

describe("v2 Phase 14 CLI watch streaming", () => {
  it("streams strict event envelopes, snapshots and clean end markers in JSONL and human form", async () => {
    const frames = [
      eventFrame(1, { kind: "run_admitted" }),
      eventFrame(2, { kind: "run_completed" }),
      endFrame(2),
    ];
    const afterFrames = [
      eventFrame(4, { kind: "operation_intent", operationKey: "run-1:0", branchPath: "", ordinal: 0, operationKind: "agent" }),
      eventFrame(5, { kind: "run_completed" }),
      endFrame(5),
    ];
    const jsonl = fakeStream(async (_method, _params, onResult) => {
      for (const frame of afterFrames) {
        const keep = await onResult(frame);
        if (keep === false) break;
      }
    });
    const jsonlIo = captureIo();
    expect(
      await runWatchCommand(["--jsonl", "run-1", "--after", "3"], jsonlIo.io, {
        streamDaemon: jsonl.streamDaemon as never,
      }),
    ).toBe(0);
    expect(jsonlIo.stderr).toBe("");
    const lines = jsonlIo.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual(afterFrames);
    expect(jsonl.calls).toHaveLength(1);
    expect(jsonl.calls[0]?.method).toBe("events.watch");
    expect(jsonl.calls[0]?.params).toEqual({ runId: "run-1", after: 3 });

    const snapshotFrames = [snapshotFrame(), endFrame(3)];
    const snapshot = fakeStream(async (_method, _params, onResult) => {
      for (const frame of snapshotFrames) if ((await onResult(frame)) === false) break;
    });
    const snapIo = captureIo();
    expect(
      await runWatchCommand(["run-1", "--snapshot", "--jsonl"], snapIo.io, {
        streamDaemon: snapshot.streamDaemon as never,
      }),
    ).toBe(0);
    expect(snapshot.calls[0]?.params).toEqual({ runId: "run-1", snapshot: true });
    const snapLines = snapIo.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(snapLines[0]).toEqual(snapshotFrames[0]);

    const human = fakeStream(async (_method, _params, onResult) => {
      for (const frame of frames) if ((await onResult(frame)) === false) break;
    });
    const humanIo = captureIo();
    expect(
      await runWatchCommand(["run-1"], humanIo.io, { streamDaemon: human.streamDaemon as never }),
    ).toBe(0);
    expect(humanIo.stdout).toContain("event cursor=1 run_admitted");
    expect(humanIo.stdout).toContain("watch_end run=run-1 completed");

    const helpIo = captureIo();
    expect(await runV2Cli(["watch", "--help"], helpIo.io)).toBe(0);
    expect(helpIo.stdout).toContain("argos watch <runId>");
  });

  it("rejects injected watch streams with wrong identity, snapshot or cursor order before printing the bad frame", async () => {
    const cases: Array<{
      readonly name: string;
      readonly args: readonly string[];
      readonly frames: readonly unknown[];
      readonly printed: number;
    }> = [
      {
        name: "wrong event runId",
        args: ["run-1", "--jsonl"],
        frames: [eventFrame(1, { kind: "run_admitted" }, "run-2"), endFrame(1)],
        printed: 0,
      },
      {
        name: "wrong end runId",
        args: ["run-1", "--jsonl"],
        frames: [eventFrame(1, { kind: "run_admitted" }), endFrame(1, "completed", "run-2")],
        printed: 1,
      },
      {
        name: "snapshot runId mismatch",
        args: ["run-1", "--snapshot", "--jsonl"],
        frames: [snapshotFrame("run-2"), endFrame(3)],
        printed: 0,
      },
      {
        name: "unsolicited snapshot",
        args: ["run-1", "--jsonl"],
        frames: [snapshotFrame(), endFrame(3)],
        printed: 0,
      },
      {
        name: "missing requested snapshot",
        args: ["run-1", "--snapshot", "--jsonl"],
        frames: [endFrame(3)],
        printed: 0,
      },
      {
        name: "duplicate snapshot",
        args: ["run-1", "--snapshot", "--jsonl"],
        frames: [snapshotFrame(), snapshotFrame(), endFrame(3)],
        printed: 1,
      },
      {
        name: "event before requested snapshot",
        args: ["run-1", "--snapshot", "--jsonl"],
        frames: [eventFrame(1, { kind: "run_admitted" }), snapshotFrame(), endFrame(3)],
        printed: 0,
      },
      {
        name: "event after terminal snapshot",
        args: ["run-1", "--snapshot", "--jsonl"],
        frames: [snapshotFrame(), eventFrame(4, { kind: "run_completed" }), endFrame(4)],
        printed: 1,
      },
      {
        name: "event at --after duplicate",
        args: ["run-1", "--after", "3", "--jsonl"],
        frames: [eventFrame(3, { kind: "run_admitted" }), endFrame(3)],
        printed: 0,
      },
      {
        name: "event before --after regression",
        args: ["run-1", "--after", "3", "--jsonl"],
        frames: [eventFrame(2, { kind: "run_admitted" }), endFrame(3)],
        printed: 0,
      },
      {
        name: "event cursor gap after --after",
        args: ["run-1", "--after", "3", "--jsonl"],
        frames: [eventFrame(5, { kind: "run_admitted" }), endFrame(5)],
        printed: 0,
      },
      {
        name: "duplicate event cursor",
        args: ["run-1", "--jsonl"],
        frames: [
          eventFrame(1, { kind: "run_admitted" }),
          eventFrame(1, { kind: "run_admitted" }),
          endFrame(1),
        ],
        printed: 1,
      },
      {
        name: "regressed event cursor",
        args: ["run-1", "--jsonl"],
        frames: [
          eventFrame(1, { kind: "run_admitted" }),
          eventFrame(2, { kind: "run_started" }),
          eventFrame(1, { kind: "run_started" }),
          endFrame(2),
        ],
        printed: 2,
      },
      {
        name: "nonterminal watch_end",
        args: ["run-1", "--jsonl"],
        frames: [endFrame(0, "waiting")],
        printed: 0,
      },
      {
        name: "watch_end cursor does not match high-water mark",
        args: ["run-1", "--jsonl"],
        frames: [eventFrame(1, { kind: "run_admitted" }), endFrame(2)],
        printed: 1,
      },
    ];
    for (const testCase of cases) {
      const stream = fakeStream(async (_method, _params, onResult) => {
        for (const frame of testCase.frames) {
          const keep = await onResult(frame);
          if (keep === false) break;
        }
      });
      const io = captureIo();
      const code = await runWatchCommand(testCase.args, io.io, {
        streamDaemon: stream.streamDaemon as never,
      });
      expect(code, testCase.name).toBe(1);
      const lines = io.stdout === "" ? [] : io.stdout.trimEnd().split("\n");
      expect(lines, testCase.name).toHaveLength(testCase.printed);
      expect((JSON.parse(io.stderr.trim()) as Record<string, unknown>)["code"], testCase.name).toBe(
        "invalid_event",
      );
    }
  });

  it("awaits stdout drain before reading the next frame and fails closed on a false write", async () => {
    let releaseResolve: (() => void) | undefined;
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const written: string[] = [];
    const frames = [
      eventFrame(1, { kind: "run_admitted" }),
      eventFrame(2, { kind: "run_completed" }),
      endFrame(2),
    ];
    const stream = fakeStream(async (_method, _params, onResult) => {
      for (const frame of frames) {
        const keep = await onResult(frame);
        if (keep === false) break;
      }
    });
    const pauseIo: V2CliIo = {
      stdout: async (text) => {
        written.push(text);
        if (written.length === 1) await release;
        return true;
      },
      stderr: () => undefined,
    };
    const running = runWatchCommand(["run-1", "--jsonl"], pauseIo, {
      streamDaemon: stream.streamDaemon as never,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(written).toHaveLength(1);
    releaseResolve?.();
    expect(await running).toBe(0);
    expect(written).toHaveLength(3);

    let err = "";
    const falseIo: V2CliIo = {
      stdout: () => false,
      stderr: (text) => {
        err += text;
      },
    };
    const blocked = fakeStream(async (_method, _params, onResult) => {
      await onResult(eventFrame(1, { kind: "run_admitted" }));
      await onResult(endFrame(1));
    });
    expect(
      await runWatchCommand(["run-1", "--jsonl"], falseIo, {
        streamDaemon: blocked.streamDaemon as never,
      }),
    ).toBe(3);
    expect((JSON.parse(err.trim()) as Record<string, unknown>)["code"]).toBe("daemon_unavailable");
  });

  it("rejects invalid watch arguments locally with zero stream calls and exit 2", async () => {
    const never = fakeStream(() => {
      throw new Error("must not call daemon");
    });
    const options = { streamDaemon: never.streamDaemon as never };
    for (const args of [
      ["--jsonl"],
      ["run-1", "extra", "--jsonl"],
      ["run-1", "--jsonl", "--bogus"],
      ["run-1", "--jsonl", "--after", "-1"],
      ["run-1", "--jsonl", "--after", "1.5"],
      ["run-1", "--jsonl", "--after", "nope"],
      ["run-1", "--jsonl", "--after", "999999999999999999999"],
      ["x".repeat(129), "--jsonl"],
      ["run-1", "--json"],
    ]) {
      const io = captureIo();
      expect(await runWatchCommand(args, io.io, options), args.join(" ")).toBe(2);
      expect(io.stdout).toBe("");
      if (args.includes("--jsonl")) {
        expect((JSON.parse(io.stderr.trim()) as Record<string, unknown>)["code"]).toBe("invalid_request");
      } else {
        expect(io.stderr).toContain("invalid_request");
      }
    }
    expect(never.calls).toHaveLength(0);
  });

  it("maps stream failures to stderr JSON with stable codes and exits 1, 3 and 0 cleanly", async () => {
    const { ArgosV2Error } = await import("@thaodangspace/argos-core/v2/errors");
    for (const [error, code] of [
      [new ArgosV2Error("cursor_expired", "cursor expired", { runId: "run-1" }), 1],
      [new ArgosV2Error("unauthorized", "bad token"), 3],
      [new ArgosV2Error("daemon_unavailable", "interrupted"), 3],
      [new ArgosV2Error("invalid_event", "bad frame"), 1],
    ] as const) {
      const failing = fakeStream(() => {
        throw error;
      });
      const io = captureIo();
      expect(
        await runWatchCommand(["run-1", "--jsonl"], io.io, {
          streamDaemon: failing.streamDaemon as never,
        }),
      ).toBe(code);
      expect(io.stdout).toBe("");
      const record = JSON.parse(io.stderr.trim()) as Record<string, unknown>;
      expect(record["code"]).toBe(error.code);
      expect(record["message"]).toBe(error.message);
      if (error.runId !== undefined) expect(record["runId"]).toBe("run-1");
    }

    const badFrame = fakeStream(async (_method, _params, onResult) => {
      await onResult({ type: "event", runId: "run-1", cursor: 1 });
    });
    const badIo = captureIo();
    expect(
      await runWatchCommand(["run-1", "--jsonl"], badIo.io, {
        streamDaemon: badFrame.streamDaemon as never,
      }),
    ).toBe(1);
    expect((JSON.parse(badIo.stderr.trim()) as Record<string, unknown>)["code"]).toBe("invalid_event");

    const noEnd = fakeStream(async (_method, _params, onResult) => {
      await onResult(eventFrame(1, { kind: "run_admitted" }));
    });
    const noEndIo = captureIo();
    expect(
      await runWatchCommand(["run-1", "--jsonl"], noEndIo.io, {
        streamDaemon: noEnd.streamDaemon as never,
      }),
    ).toBe(3);
    expect((JSON.parse(noEndIo.stderr.trim()) as Record<string, unknown>)["code"]).toBe("daemon_unavailable");

    const humanFailure = fakeStream(() => {
      throw new ArgosV2Error("cursor_expired", "cursor expired");
    });
    const humanIo = captureIo();
    expect(
      await runWatchCommand(["run-1"], humanIo.io, {
        streamDaemon: humanFailure.streamDaemon as never,
      }),
    ).toBe(1);
    expect(humanIo.stderr).toContain("cursor_expired");
  });
});

describe("v2 Phase 14 CLI wait until and failed status", () => {
  const waitBase = { runId: "run-w", cursor: 4, createdAt: 1, updatedAt: 5 };

  it("treats --timeout as one absolute client deadline and rejects readiness or terminal responses after it with exit 4", async () => {
    const { ArgosV2Error } = await import("@thaodangspace/argos-core/v2/errors");
    const completed = {
      ...waitBase,
      status: "completed",
      terminal: true,
      result: { ok: true },
    };
    const lateCalls: Array<{ readonly options?: unknown }> = [];
    const lateDaemon = async (_method: string, _params: unknown, options?: unknown) => {
      lateCalls.push({ options });
      await new Promise<void>((resolve) => setTimeout(resolve, 35));
      return completed;
    };
    const lateIo = captureIo();
    expect(
      await runWaitCommand(["run-w", "--timeout", "10ms", "--json"], lateIo.io, {
        callDaemon: lateDaemon as never,
      }),
    ).toBe(4);
    const lateRecord = JSON.parse(lateIo.stdout) as Record<string, unknown>;
    expect(lateRecord["code"]).toBe("timed_out");
    expect(lateRecord["runId"]).toBe("run-w");
    expect(lateIo.stdout).not.toContain("completed");
    expect(lateCalls).toHaveLength(1);
    const lateOptions = lateCalls[0]?.options as Record<string, unknown>;
    expect(typeof lateOptions["deadlineMs"]).toBe("number");
    expect(lateOptions).not.toHaveProperty("readinessTimeoutMs");
    expect(lateOptions).not.toHaveProperty("timeoutMs");

    const delayedCalls: number[] = [];
    const delayedDaemon = async () => {
      delayedCalls.push(1);
      await new Promise<void>((resolve) => setTimeout(resolve, 35));
      throw new ArgosV2Error("daemon_unavailable", "no argos v2 daemon became ready within 10 ms");
    };
    const delayedIo = captureIo();
    expect(
      await runWaitCommand(["run-w", "--timeout", "10ms", "--json"], delayedIo.io, {
        callDaemon: delayedDaemon as never,
      }),
    ).toBe(4);
    expect((JSON.parse(delayedIo.stdout) as Record<string, unknown>)["code"]).toBe("timed_out");
    expect(delayedCalls).toHaveLength(1);

    const zeroCalls: number[] = [];
    const zeroIo = captureIo();
    expect(
      await runWaitCommand(["run-w", "--timeout", "0", "--json"], zeroIo.io, {
        callDaemon: (async () => {
          zeroCalls.push(1);
          return completed;
        }) as never,
      }),
    ).toBe(4);
    expect(zeroCalls).toHaveLength(0);
    expect((JSON.parse(zeroIo.stdout) as Record<string, unknown>)["code"]).toBe("timed_out");
  });

  it("sends --until gate-or-terminal, returns gate/suspension early with exit 0, and preserves timeout exit 4", async () => {
    const GATE = {
      runId: "run-w",
      gateId: "gate-0123456789abcdef0123456789abcdef",
      operationKey: "run-w::2",
      branchPath: "",
      ordinal: 2,
      question: "Accept the reported risks?",
      choices: ["accept", "reject"],
      status: "pending" as const,
      createdAt: 1_700_000_000_000,
    };
    const gateResult = {
      ...waitBase,
      status: "waiting",
      terminal: false,
      gates: [GATE],
    };
    const daemon = fakeDaemon(() => gateResult);
    const jsonIo = captureIo();
    expect(
      await runWaitCommand(
        ["run-w", "--until", "gate-or-terminal", "--timeout", "1m", "--json"],
        jsonIo.io,
        { callDaemon: daemon.callDaemon as never },
      ),
    ).toBe(0);
    expect(JSON.parse(jsonIo.stdout)).toEqual(gateResult);
    expect(daemon.calls).toHaveLength(1);
    expect(daemon.calls[0]?.method).toBe("run.wait");
    expect(daemon.calls[0]?.params).toEqual({
      runId: "run-w",
      timeoutMs: 10_000,
      until: "gate-or-terminal",
    });

    const humanIo = captureIo();
    expect(
      await runWaitCommand(
        ["run-w", "--until", "gate-or-terminal", "--timeout", "10s"],
        humanIo.io,
        { callDaemon: fakeDaemon(() => gateResult).callDaemon as never },
      ),
    ).toBe(0);
    expect(humanIo.stdout).toContain("gate gate-0123456789abcdef0123456789abcdef pending");
    expect(humanIo.stdout).toContain("Accept the reported risks?");

    const suspended = {
      ...waitBase,
      status: "suspended",
      terminal: false,
      suspensionReason: "policy_denied: frozen grant changed",
    };
    const suspendedDaemon = fakeDaemon(() => suspended);
    const suspendIo = captureIo();
    expect(
      await runWaitCommand(["run-w", "--timeout", "1m", "--json"], suspendIo.io, {
        callDaemon: suspendedDaemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(JSON.parse(suspendIo.stdout)).toEqual(suspended);
    expect(suspendedDaemon.calls[0]?.params).toEqual({ runId: "run-w", timeoutMs: 10_000 });
    const suspendHuman = captureIo();
    expect(
      await runWaitCommand(["run-w", "--timeout", "1m"], suspendHuman.io, {
        callDaemon: fakeDaemon(() => suspended).callDaemon as never,
      }),
    ).toBe(0);
    expect(suspendHuman.stdout).toContain("suspended: policy_denied");

    const failed = {
      ...waitBase,
      status: "failed",
      terminal: true,
      failure: { code: "parallel_failed", message: "reviewer failed" },
    };
    expect(
      await runWaitCommand(["run-w", "--timeout", "1m", "--json"], captureIo().io, {
        callDaemon: fakeDaemon(() => failed).callDaemon as never,
      }),
    ).toBe(1);

    const timedOut = fakeDaemon(() => ({ ...waitBase, status: "running", terminal: false }));
    const timeoutIo = captureIo();
    expect(
      await runWaitCommand(["run-w", "--until", "gate-or-terminal", "--timeout", "0", "--json"], timeoutIo.io, {
        callDaemon: timedOut.callDaemon as never,
      }),
    ).toBe(4);
    expect((JSON.parse(timeoutIo.stdout) as Record<string, unknown>)["code"]).toBe("timed_out");

    const invalid = fakeDaemon(() => gateResult);
    const invalidIo = captureIo();
    expect(
      await runWaitCommand(
        ["run-w", "--until", "nonsense", "--timeout", "1m", "--json"],
        invalidIo.io,
        { callDaemon: invalid.callDaemon as never },
      ),
    ).toBe(2);
    expect((JSON.parse(invalidIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");
    expect(invalid.calls).toHaveLength(0);
  });

  it("shows remaining deadline time and a stopped gate-only clock in status output", async () => {
    const pausedRun = {
      run: {
        runId: "run-paused",
        status: "waiting",
        createdAt: 100,
        updatedAt: 200,
        cursor: 3,
        deadlineAt: 1100,
        deadlineRemainingMs: 900,
        deadlinePaused: true,
        deadlinePausedAt: 200,
        suspensionReason: null,
        operations: [],
        attempts: [],
        unresolvedWorkers: [],
        gates: [],
      },
    };
    const daemon = fakeDaemon(() => pausedRun);
    const jsonIo = captureIo();
    expect(
      await runStatusCommand(["run-paused", "--json"], jsonIo.io, {
        callDaemon: daemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(JSON.parse(jsonIo.stdout)).toEqual(pausedRun);
    const humanIo = captureIo();
    expect(
      await runStatusCommand(["run-paused"], humanIo.io, {
        callDaemon: fakeDaemon(() => pausedRun).callDaemon as never,
      }),
    ).toBe(0);
    expect(humanIo.stdout).toContain("run run-paused waiting");
    expect(humanIo.stdout).toContain("deadline at=1100 remainingMs=900 clock=stopped pausedAt=200");
  });

  it("shows a stopped deadline clock with frozen remaining time for terminal status", async () => {
    const terminalRun = {
      run: {
        runId: "run-completed",
        status: "completed",
        createdAt: 100,
        updatedAt: 200,
        cursor: 4,
        deadlineAt: 1100,
        deadlineRemainingMs: 900,
        deadlinePaused: false,
        suspensionReason: null,
        operations: [],
        attempts: [],
        unresolvedWorkers: [],
        gates: [],
      },
    };
    const humanIo = captureIo();
    expect(
      await runStatusCommand(["run-completed"], humanIo.io, {
        callDaemon: fakeDaemon(() => terminalRun).callDaemon as never,
      }),
    ).toBe(0);
    expect(humanIo.stdout).toContain("run run-completed completed");
    expect(humanIo.stdout).toContain("deadline at=1100 remainingMs=900 clock=stopped");
    expect(humanIo.stdout).not.toContain("clock=running");
  });

  it("keeps a failed status readable with exit 0 in JSON and human output without replay data", async () => {
    const failedRun = {
      run: {
        runId: "run-f",
        status: "failed",
        createdAt: 10,
        updatedAt: 20,
        cursor: 7,
        deadlineAt: 500,
        suspensionReason: null,
        failure: { code: "parallel_failed", message: "invalid_output: bad review" },
        operations: [
          {
            operationKey: "run-f::0",
            branchPath: "",
            ordinal: 0,
            kind: "agent",
            status: "failed",
            attempt: 1,
            attempts: 1,
            executor: "hc",
            target: "hc/claude",
            launchIds: ["run-f::0#1"],
            failureCode: "invalid_output",
            timing: { startedAt: 11, updatedAt: 19 },
          },
        ],
        attempts: [],
        unresolvedWorkers: [],
        gates: [],
      },
    };
    const daemon = fakeDaemon(() => failedRun);
    const jsonIo = captureIo();
    expect(
      await runStatusCommand(["run-f", "--json"], jsonIo.io, {
        callDaemon: daemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(JSON.parse(jsonIo.stdout)).toEqual(failedRun);
    expect(jsonIo.stdout).not.toContain("prompt");
    const humanIo = captureIo();
    expect(
      await runStatusCommand(["run-f"], humanIo.io, {
        callDaemon: fakeDaemon(() => failedRun).callDaemon as never,
      }),
    ).toBe(0);
    expect(humanIo.stdout).toContain("run run-f failed");
    expect(humanIo.stdout).toContain("failure: parallel_failed: invalid_output");
  });
});
