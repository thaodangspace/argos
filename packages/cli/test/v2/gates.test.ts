/**
 * Process-free Phase 13 CLI suite: `argos gates` and `argos decide` argument validation, stable
 * call envelopes, request-id generation/reuse, strict result validation and exit codes over a
 * fake daemon callback. Real sockets, gates and decisions live in the E2E waits suite.
 */

import { afterEach, describe, expect, it } from "vitest";

import { runDecideCommand, runGatesCommand } from "../../src/v2/gates.js";
import { runV2Cli } from "../../src/v2/index.js";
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
  readonly options: Record<string, unknown> | undefined;
}

function fakeDaemon(
  handler: (method: string, params: unknown) => unknown | Promise<unknown>,
): { readonly calls: CallRecord[]; readonly callDaemon: (...args: any[]) => Promise<any> } {
  const calls: CallRecord[] = [];
  return {
    calls,
    callDaemon: async (method: string, params: unknown, options?: Record<string, unknown>) => {
      calls.push({ method, params, options });
      return await handler(method, params);
    },
  };
}

const GATE = {
  runId: "run-1",
  gateId: "gate-0123456789abcdef0123456789abcdef",
  operationKey: "run-1::2",
  branchPath: "",
  ordinal: 2,
  question: "Accept the reported risks?",
  choices: ["accept", "reject"],
  status: "pending" as const,
  createdAt: 1_700_000_000_000,
};

const RECEIPT = {
  runId: "run-1",
  gateId: GATE.gateId,
  decision: "accept",
  decidedAt: 1_700_000_001_000,
  comment: "looks good",
};

afterEach(() => undefined);

describe("v2 Phase 13 CLI gates and decide", () => {
  it("lists outstanding gates with a strict gate.list call and stable JSON/human output", async () => {
    const daemon = fakeDaemon(() => ({ gates: [GATE] }));
    const jsonIo = captureIo();
    expect(
      await runGatesCommand(["--json"], jsonIo.io, { callDaemon: daemon.callDaemon as never }),
    ).toBe(0);
    expect(JSON.parse(jsonIo.stdout)).toEqual({ gates: [GATE] });
    expect(daemon.calls).toHaveLength(1);
    expect(daemon.calls[0]?.method).toBe("gate.list");
    expect(daemon.calls[0]?.params).toEqual({});

    const humanIo = captureIo();
    expect(
      await runGatesCommand([], humanIo.io, { callDaemon: daemon.callDaemon as never }),
    ).toBe(0);
    expect(humanIo.stdout).toContain(GATE.gateId);
    expect(humanIo.stdout).toContain(GATE.runId);
    expect(humanIo.stdout).toContain("Accept the reported risks?");
    expect(humanIo.stdout).toContain("accept|reject");

    const badIo = captureIo();
    expect(
      await runGatesCommand(["--json", "extra"], badIo.io, {
        callDaemon: daemon.callDaemon as never,
      }),
    ).toBe(2);
    expect((JSON.parse(badIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");
    const optionIo = captureIo();
    expect(
      await runGatesCommand(["--bogus"], optionIo.io, {
        callDaemon: daemon.callDaemon as never,
      }),
    ).toBe(2);
    expect(daemon.calls).toHaveLength(2);

    const schemaIo = captureIo();
    const invalid = fakeDaemon(() => ({ gates: [{ runId: "run-1" }] }));
    expect(
      await runGatesCommand(["--json"], schemaIo.io, {
        callDaemon: invalid.callDaemon as never,
      }),
    ).toBe(1);
    expect((JSON.parse(schemaIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_rpc");
  });

  it("sends a validated gate.decide with a generated or explicit request id and renders the receipt", async () => {
    const daemon = fakeDaemon(() => RECEIPT);
    const jsonIo = captureIo();
    expect(
      await runDecideCommand(
        [
          "run-1",
          GATE.gateId,
          "accept",
          "--comment",
          "looks good",
          "--decided-by",
          "operator",
          "--decided-via",
          "cli",
          "--json",
        ],
        jsonIo.io,
        { callDaemon: daemon.callDaemon as never },
      ),
    ).toBe(0);
    expect(JSON.parse(jsonIo.stdout)).toEqual(RECEIPT);
    expect(daemon.calls).toHaveLength(1);
    expect(daemon.calls[0]?.method).toBe("gate.decide");
    const params = daemon.calls[0]?.params as Record<string, unknown>;
    expect(params).toMatchObject({
      runId: "run-1",
      gateId: GATE.gateId,
      decision: "accept",
      comment: "looks good",
      decidedBy: "operator",
      decidedVia: "cli",
    });
    expect(params["clientRequestId"]).toMatch(/^decide-[0-9a-f]{24}$/u);

    const explicitDaemon = fakeDaemon(() => RECEIPT);
    const explicitIo = captureIo();
    expect(
      await runDecideCommand(
        ["run-1", GATE.gateId, "accept", "--request-id", "decide-race", "--json"],
        explicitIo.io,
        { callDaemon: explicitDaemon.callDaemon as never },
      ),
    ).toBe(0);
    expect((explicitDaemon.calls[0]?.params as Record<string, unknown>)["clientRequestId"]).toBe(
      "decide-race",
    );

    const humanIo = captureIo();
    expect(
      await runDecideCommand(["run-1", GATE.gateId, "accept", "--comment", "looks good"], humanIo.io, {
        callDaemon: fakeDaemon(() => RECEIPT).callDaemon as never,
      }),
    ).toBe(0);
    expect(humanIo.stdout).toContain('gate gate-0123456789abcdef0123456789abcdef decided "accept"');
    expect(humanIo.stdout).toContain("looks good");
  });

  it("validates decide arguments locally, surfaces stable daemon errors and wires through the CLI entry", async () => {
    const never = fakeDaemon(() => {
      throw new Error("must not call daemon");
    });
    const options = { callDaemon: never.callDaemon as never };
    for (const args of [
      ["run-1", GATE.gateId],
      ["run-1", GATE.gateId, "accept", "extra"],
      ["run-1", GATE.gateId, ""],
      ["x".repeat(129), GATE.gateId, "accept"],
      ["run-1", "g".repeat(257), "accept"],
      ["run-1", GATE.gateId, "d".repeat(65)],
      ["run-1", GATE.gateId, "accept", "--request-id", "r".repeat(129)],
      ["run-1", GATE.gateId, "accept", "--comment", "c".repeat(4001)],
      ["run-1", GATE.gateId, "accept", "--bogus"],
    ]) {
      const io = captureIo();
      expect(await runDecideCommand([...args, "--json"], io.io, options), args.join(" ")).toBe(2);
      expect((JSON.parse(io.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");
    }
    expect(never.calls).toHaveLength(0);

    const { ArgosV2Error } = await import("@thaodangspace/argos-core/v2/errors");
    const competing = fakeDaemon(() => {
      throw new ArgosV2Error("gate_already_decided", 'gate was already decided "reject"', {
        runId: "run-1",
      });
    });
    const errorIo = captureIo();
    expect(
      await runDecideCommand(["run-1", GATE.gateId, "accept", "--json"], errorIo.io, {
        callDaemon: competing.callDaemon as never,
      }),
    ).toBe(1);
    expect(JSON.parse(errorIo.stdout)).toEqual({
      code: "gate_already_decided",
      message: 'gate was already decided "reject"',
      runId: "run-1",
    });

    const invalidResult = fakeDaemon(() => ({ runId: "run-1" }));
    const invalidIo = captureIo();
    expect(
      await runDecideCommand(["run-1", GATE.gateId, "accept", "--json"], invalidIo.io, {
        callDaemon: invalidResult.callDaemon as never,
      }),
    ).toBe(1);
    expect((JSON.parse(invalidIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_rpc");

    const helpIo = captureIo();
    expect(await runV2Cli(["gates", "--help"], helpIo.io)).toBe(0);
    expect(helpIo.stdout).toContain("argos gates");
    const decideHelpIo = captureIo();
    expect(await runV2Cli(["decide", "--help"], decideHelpIo.io)).toBe(0);
    expect(decideHelpIo.stdout).toContain("argos decide");
  });
});
