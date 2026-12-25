/**
 * Phase 6 CLI suite: `argos checkout acknowledge` strict arguments, authenticated RPC call,
 * stable JSON/human output and exit mapping; status/watch projection of checkout mode, waiting or
 * held reason, blocking run/attempt, generation, opaque checkout reference and enforcement flags.
 */

import { describe, expect, it } from "vitest";

import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";

import { runCheckoutCommand } from "../../src/v2/checkout.js";
import { runV2Cli } from "../../src/v2/index.js";
import { runStatusCommand } from "../../src/v2/inspect.js";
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

interface CallRecord {
  readonly method: string;
  readonly params: unknown;
  readonly options: unknown;
}

function fakeDaemon(
  handler: (method: string, params: unknown) => unknown | Promise<unknown>,
): { readonly calls: CallRecord[]; readonly callDaemon: (...args: any[]) => Promise<any> } {
  const calls: CallRecord[] = [];
  return {
    calls,
    callDaemon: async (method, params, options) => {
      calls.push({ method, params, options });
      return await handler(method, params);
    },
  };
}

const CHECKOUT_REF = "a".repeat(64);
const ATTEMPT_ID = "run-1::0#1";
const ACK_RESULT = {
  runId: "run-1",
  attempt: ATTEMPT_ID,
  generation: 2,
  checkout: CHECKOUT_REF,
  acknowledgedAt: 1_700_000_001_000,
  mode: "shared-checkout" as const,
};

const CHECKOUT_DETAIL = {
  runId: "run-1",
  status: "failed" as const,
  createdAt: 10,
  updatedAt: 20,
  cursor: 5,
  deadlineAt: 500,
  suspensionReason: null,
  failure: { code: "invalid_output" as const, message: "invalid structured output" },
  operations: [
    {
      operationKey: "run-1::0",
      branchPath: "",
      ordinal: 0,
      kind: "agent" as const,
      status: "failed" as const,
      attempt: 1,
      attempts: 1,
      executor: "hc",
      target: "hc/claude",
      launchIds: [ATTEMPT_ID],
      failureCode: "invalid_output" as const,
      timing: { startedAt: 11, updatedAt: 19 },
      workerWriteMode: "shared-checkout" as const,
    },
  ],
  attempts: [
    {
      launchId: ATTEMPT_ID,
      operationKey: "run-1::0",
      attempt: 1,
      executor: "hc",
      target: "hc/claude",
      role: "worker",
      phase: "failed" as const,
      crossed: true,
      cleanup: "done" as const,
      cleanupReason: null,
      failureCode: "invalid_output" as const,
      timing: { startedAt: 11, updatedAt: 19 },
      workerWriteMode: "shared-checkout" as const,
      generation: 2,
      checkoutHeld: true,
      inspectionHold: true,
      stopVerified: true,
      checkout: CHECKOUT_REF,
    },
  ],
  unresolvedWorkers: [],
  gates: [],
  checkout: {
    enforcesReadOnly: false as const,
    enforcesWorktreeIsolation: false as const,
    requests: [
      {
        operationKey: "run-1::0",
        branchPath: "",
        ordinal: 0,
        attempt: 1,
        mode: "shared-checkout" as const,
        state: "held" as const,
        reason: "inspection_hold" as const,
        exclusive: true,
        checkout: CHECKOUT_REF,
        attemptId: ATTEMPT_ID,
        generation: 2,
        blockingRunId: "run-1",
        blockingAttemptId: ATTEMPT_ID,
        blockingGeneration: 2,
      },
      {
        operationKey: "run-1::0",
        branchPath: "",
        ordinal: 1,
        attempt: 1,
        mode: "read-only" as const,
        state: "waiting" as const,
        reason: "queue" as const,
        exclusive: false,
        checkout: CHECKOUT_REF,
        blockingRunId: "run-2",
      },
    ],
  },
};

describe("Phase 6 CLI checkout acknowledgement and visibility", () => {
  it("sends a strict checkout.acknowledge call and renders JSON/human success with exit 0", async () => {
    const daemon = fakeDaemon(() => ACK_RESULT);
    const jsonIo = captureIo();
    expect(
      await runCheckoutCommand(
        [
          "acknowledge",
          "--run",
          "run-1",
          "--attempt",
          ATTEMPT_ID,
          "--generation",
          "2",
          "--checkout",
          CHECKOUT_REF,
          "--json",
        ],
        jsonIo.io,
        { callDaemon: daemon.callDaemon as never },
      ),
    ).toBe(0);
    expect(JSON.parse(jsonIo.stdout)).toEqual(ACK_RESULT);
    expect(daemon.calls).toHaveLength(1);
    expect(daemon.calls[0]?.method).toBe("checkout.acknowledge");
    expect(daemon.calls[0]?.params).toEqual({
      runId: "run-1",
      attempt: ATTEMPT_ID,
      generation: 2,
      checkout: CHECKOUT_REF,
    });

    const humanIo = captureIo();
    expect(
      await runCheckoutCommand(
        [
          "acknowledge",
          "--run",
          "run-1",
          "--attempt",
          ATTEMPT_ID,
          "--generation",
          "2",
          "--checkout",
          CHECKOUT_REF,
        ],
        humanIo.io,
        { callDaemon: fakeDaemon(() => ACK_RESULT).callDaemon as never },
      ),
    ).toBe(0);
    expect(humanIo.stdout).toContain("checkout acknowledged run=run-1");
    expect(humanIo.stdout).toContain(`attempt=${ATTEMPT_ID}`);
    expect(humanIo.stdout).toContain("generation=2");
    expect(humanIo.stdout).toContain(`checkout=${CHECKOUT_REF}`);
    expect(humanIo.stdout).toContain("mode=shared-checkout");

    const helpIo = captureIo();
    expect(await runV2Cli(["checkout", "--help"], helpIo.io)).toBe(0);
    expect(helpIo.stdout).toContain("argos checkout acknowledge --run <id>");
    const rootHelp = captureIo();
    expect(await runV2Cli(["help"], rootHelp.io)).toBe(0);
    expect(rootHelp.stdout).toContain("argos checkout acknowledge");
  });

  it("validates arguments locally with zero daemon calls and maps daemon errors to stable exits", async () => {
    const never = fakeDaemon(() => {
      throw new Error("must not call daemon");
    });
    const options = { callDaemon: never.callDaemon as never };
    const badCases: Array<readonly string[]> = [
      [],
      ["acknowledge"],
      ["unknown", "--run", "run-1", "--attempt", ATTEMPT_ID, "--generation", "1", "--checkout", CHECKOUT_REF],
      ["acknowledge", "--attempt", ATTEMPT_ID, "--generation", "1", "--checkout", CHECKOUT_REF],
      ["acknowledge", "--run", "run-1", "--generation", "1", "--checkout", CHECKOUT_REF],
      ["acknowledge", "--run", "run-1", "--attempt", ATTEMPT_ID, "--checkout", CHECKOUT_REF],
      ["acknowledge", "--run", "run-1", "--attempt", ATTEMPT_ID, "--generation", "1"],
      ["acknowledge", "--run", "run-1", "--attempt", ATTEMPT_ID, "--generation", "0", "--checkout", CHECKOUT_REF],
      ["acknowledge", "--run", "run-1", "--attempt", ATTEMPT_ID, "--generation", "-1", "--checkout", CHECKOUT_REF],
      ["acknowledge", "--run", "run-1", "--attempt", ATTEMPT_ID, "--generation", "01", "--checkout", CHECKOUT_REF],
      ["acknowledge", "--run", "run-1", "--attempt", ATTEMPT_ID, "--generation", "abc", "--checkout", CHECKOUT_REF],
      ["acknowledge", "--run", "run-1", "--attempt", ATTEMPT_ID, "--generation", "1", "--checkout", "not-hex"],
      ["acknowledge", "--run", "x".repeat(129), "--attempt", ATTEMPT_ID, "--generation", "1", "--checkout", CHECKOUT_REF],
      ["acknowledge", "--run", "run-1", "--attempt", "a".repeat(2049), "--generation", "1", "--checkout", CHECKOUT_REF],
      ["acknowledge", "--run", "run-1", "--attempt", ATTEMPT_ID, "--generation", "1", "--checkout", CHECKOUT_REF, "--bogus"],
      ["acknowledge", "--run", "run-1", "--attempt", ATTEMPT_ID, "--generation", "1", "--checkout", CHECKOUT_REF, "extra"],
    ];
    for (const args of badCases) {
      const io = captureIo();
      expect(await runCheckoutCommand([...args, "--json"], io.io, options), args.join(" ")).toBe(2);
      expect((JSON.parse(io.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");
    }
    expect(never.calls).toHaveLength(0);

    const codes: Array<{ readonly code: string; readonly exit: number }> = [
      { code: "invalid_params", exit: 2 },
      { code: "request_conflict", exit: 2 },
      { code: "run_unknown", exit: 1 },
      { code: "run_terminal", exit: 1 },
      { code: "unauthorized", exit: 3 },
      { code: "daemon_unavailable", exit: 3 },
    ];
    for (const entry of codes) {
      const io = captureIo();
      const failing = fakeDaemon(() => {
        throw new ArgosV2Error(entry.code as never, "refused", { runId: "run-1" });
      });
      expect(
        await runCheckoutCommand(
          [
            "acknowledge",
            "--run",
            "run-1",
            "--attempt",
            ATTEMPT_ID,
            "--generation",
            "2",
            "--checkout",
            CHECKOUT_REF,
            "--json",
          ],
          io.io,
          { callDaemon: failing.callDaemon as never },
        ),
      ).toBe(entry.exit);
      expect(JSON.parse(io.stdout)).toMatchObject({ code: entry.code, runId: "run-1" });
    }
    const badResult = fakeDaemon(() => ({ runId: "run-1" }));
    const schemaIo = captureIo();
    expect(
      await runCheckoutCommand(
        [
          "acknowledge",
          "--run",
          "run-1",
          "--attempt",
          ATTEMPT_ID,
          "--generation",
          "2",
          "--checkout",
          CHECKOUT_REF,
          "--json",
        ],
        schemaIo.io,
        { callDaemon: badResult.callDaemon as never },
      ),
    ).toBe(1);
    expect((JSON.parse(schemaIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_rpc");
  });

  it("projects checkout mode, waiting/held reason, blocker, generation, opaque reference and enforcement flags in status JSON and human output", async () => {
    const daemon = fakeDaemon(() => ({ run: CHECKOUT_DETAIL }));
    const jsonIo = captureIo();
    expect(
      await runStatusCommand(["run-1", "--json"], jsonIo.io, {
        callDaemon: daemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(JSON.parse(jsonIo.stdout)).toEqual({ run: CHECKOUT_DETAIL });
    expect(jsonIo.stdout).not.toContain("prompt");

    const humanIo = captureIo();
    expect(
      await runStatusCommand(["run-1"], humanIo.io, {
        callDaemon: daemon.callDaemon as never,
      }),
    ).toBe(0);
    expect(humanIo.stdout).toContain("checkout enforcement enforcesReadOnly=false enforcesWorktreeIsolation=false");
    expect(humanIo.stdout).toContain(
      `checkout held mode=shared-checkout reason=inspection_hold attempt=${ATTEMPT_ID} ` +
        `generation=2 checkout=${CHECKOUT_REF}`,
    );
    expect(humanIo.stdout).toContain(`blockingRun=run-1`);
    expect(humanIo.stdout).toContain(`blockingAttempt=${ATTEMPT_ID}`);
    expect(humanIo.stdout).toContain(
      `checkout waiting mode=read-only reason=queue attempt=- generation=- checkout=${CHECKOUT_REF} blockingRun=run-2`,
    );
    expect(humanIo.stdout).not.toContain("blockingAttempt=run-2");
  });

  it("streams checkout snapshot/event visibility in watch JSONL and human forms", async () => {
    const frames = [
      {
        protocol: 1,
        version: 1,
        type: "event",
        runId: "run-1",
        cursor: 1,
        at: 1_700_000_000_000,
        event: {
          kind: "checkout_waiting",
          operationKey: "run-1::0",
          branchPath: "",
          mode: "shared-checkout",
          reason: "queue",
          checkout: CHECKOUT_REF,
        },
      },
      {
        protocol: 1,
        version: 1,
        type: "event",
        runId: "run-1",
        cursor: 2,
        at: 1_700_000_000_001,
        event: {
          kind: "checkout_held",
          operationKey: "run-1::0",
          attemptId: ATTEMPT_ID,
          mode: "shared-checkout",
          generation: 2,
          checkout: CHECKOUT_REF,
          reason: "inspection_hold",
        },
      },
      {
        protocol: 1,
        version: 1,
        type: "event",
        runId: "run-1",
        cursor: 3,
        at: 1_700_000_000_002,
        event: {
          kind: "checkout_acknowledged",
          operationKey: "run-1::0",
          attemptId: ATTEMPT_ID,
          mode: "shared-checkout",
          generation: 2,
          checkout: CHECKOUT_REF,
        },
      },
    ];
    const streamEnd = {
      protocol: 1,
      version: 1,
      type: "watch_end",
      runId: "run-1",
      status: "failed",
      cursor: 3,
      terminal: true,
    };
    const jsonl = fakeDaemon(() => null);
    const stream = {
      calls: [] as CallRecord[],
      streamDaemon: async (method: string, params: unknown, onResult: (frame: any) => boolean | void | Promise<boolean | void>, options?: unknown) => {
        jsonl.calls.push({ method, params, options });
        for (const frame of [...frames, streamEnd]) {
          if ((await onResult(frame)) === false) break;
        }
      },
    };
    const jsonlIo = captureIo();
    expect(
      await runWatchCommand(["--jsonl", "run-1"], jsonlIo.io, {
        streamDaemon: stream.streamDaemon as never,
      }),
    ).toBe(0);
    expect(jsonlIo.stdout.trimEnd().split("\n").map((line) => JSON.parse(line))).toEqual(
      [...frames, streamEnd],
    );

    const humanStream = {
      streamDaemon: async (_method: string, _params: unknown, onResult: (frame: any) => boolean | void | Promise<boolean | void>) => {
        for (const frame of [...frames, streamEnd]) {
          if ((await onResult(frame)) === false) break;
        }
      },
    };
    const humanIo = captureIo();
    expect(
      await runWatchCommand(["run-1"], humanIo.io, {
        streamDaemon: humanStream.streamDaemon as never,
      }),
    ).toBe(0);
    expect(humanIo.stdout).toContain(
      `checkout_waiting operationKey=run-1::0 mode=shared-checkout reason=queue checkout=${CHECKOUT_REF}`,
    );
    expect(humanIo.stdout).toContain(
      `checkout_held operationKey=run-1::0 attempt=${ATTEMPT_ID} mode=shared-checkout generation=2 reason=inspection_hold checkout=${CHECKOUT_REF}`,
    );
    expect(humanIo.stdout).toContain(
      `checkout_acknowledged operationKey=run-1::0 attempt=${ATTEMPT_ID} mode=shared-checkout generation=2 checkout=${CHECKOUT_REF}`,
    );

    const snapshot = {
      protocol: 1,
      version: 1,
      type: "snapshot",
      run: {
        ...CHECKOUT_DETAIL,
        cursor: 3,
      },
    };
    const end = {
      protocol: 1,
      version: 1,
      type: "watch_end",
      runId: "run-1",
      status: "failed",
      cursor: 3,
      terminal: true,
    };
    const snapIo = captureIo();
    expect(
      await runWatchCommand(["run-1", "--snapshot", "--jsonl"], snapIo.io, {
        streamDaemon: async (_method: string, _params: unknown, onResult: (frame: any) => boolean | void | Promise<boolean | void>) => {
          await onResult(snapshot);
          await onResult(end);
        },
      }),
    ).toBe(0);
    expect(JSON.parse(snapIo.stdout.split("\n")[0] as string)).toEqual(snapshot);
    const snapHumanIo = captureIo();
    expect(
      await runWatchCommand(["run-1", "--snapshot"], snapHumanIo.io, {
        streamDaemon: async (_method: string, _params: unknown, onResult: (frame: any) => boolean | void | Promise<boolean | void>) => {
          await onResult(snapshot);
          await onResult(end);
        },
      }),
    ).toBe(0);
    expect(snapHumanIo.stdout).toContain("waiting=1 held=1");
    expect(snapHumanIo.stdout).toContain(
      "enforcesReadOnly=false enforcesWorktreeIsolation=false",
    );
    expect(snapHumanIo.stdout).toContain("watch_end run=run-1 failed cursor=3 terminal=true");
  });
});
