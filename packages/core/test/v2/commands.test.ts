/**
 * Process-free unit tests for operator-approved `ctx.exec` policy, contracts, bounded results
 * and event projection fields. Real command execution and restart behavior live in the E2E
 * `commands.test.ts` suite.
 */

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildExecResult,
  normalizeExecCommandArgs,
  validateCommandEnvelope,
  validateEventEnvelope,
  validateResultEnvelope,
  validateSchemaDescriptor,
  schemaDigest,
  V2_CONTRACT_VERSION,
  V2_PROTOCOL_MAJOR,
  EXEC_OUTPUT_TAIL_BYTES,
} from "../../src/v2/contracts.js";
import { ArgosV2Error } from "../../src/v2/errors.js";
import { canonicalJsonDigest, JSON_MAX_DEPTH } from "../../src/v2/json.js";
import { V2_PROPOSED_LIMITS } from "../../src/v2/limits.js";
import {
  createPolicySnapshot,
  loadV2Policy,
  requireCurrentCommandGrant,
  requireFrozenCommandGrant,
  samePolicyCommand,
  validateV2Policy,
} from "../../src/v2/policy.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  chmodSync(dir, 0o700);
  return dir;
}

function basePolicy(root: string, commands?: unknown): Record<string, unknown> {
  return {
    version: 1,
    allowedProjectRoots: [root],
    roles: { worker: { executor: "hc", target: "hc/claude" } },
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: { ...V2_PROPOSED_LIMITS },
    ...(commands === undefined ? {} : { commands }),
  };
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ArgosV2Error);
    expect((error as ArgosV2Error).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

function writePolicy(home: string, policy: Record<string, unknown>): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const path = join(home, "policy.json");
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("operator command policy", () => {
  it("validates command definitions, defaults, freezing and revocation", () => {
    const home = makeTempDir("argos-v2-command-policy-");
    const project = makeTempDir("argos-v2-command-project-");
    const policy = validateV2Policy(
      basePolicy(project, {
        test: { argv: ["npm", "test"], timeoutMs: 1_200_000, write: "shared-checkout" },
        echo: { argv: ["/bin/echo", "ok"], timeoutMs: 1_000, allowArgs: true },
      }),
    );
    expect(policy.commands["test"]).toEqual({
      argv: ["npm", "test"],
      timeoutMs: 1_200_000,
      write: "shared-checkout",
      allowArgs: false,
    });
    expect(policy.commands["echo"]).toEqual({
      argv: ["/bin/echo", "ok"],
      timeoutMs: 1_000,
      write: "read-only",
      allowArgs: true,
    });
    expect(requireCurrentCommandGrant(policy, "test").write).toBe("shared-checkout");
    expectCode(() => requireCurrentCommandGrant(policy, "missing"), "policy_denied");
    expectCode(() => requireCurrentCommandGrant(policy, "toString"), "policy_denied");

    const snapshot = createPolicySnapshot(
      policy,
      { projectRoot: realpathSync(project), matchedRoot: realpathSync(project) },
      policy.limits,
    );
    expect(snapshot.commands?.["test"]).toEqual({
      argv: ["npm", "test"],
      timeoutMs: 1_200_000,
      write: "shared-checkout",
      allowArgs: false,
    });
    expect(requireFrozenCommandGrant(snapshot, "test").allowArgs).toBe(false);
    expect(samePolicyCommand(policy.commands["test"]!, requireFrozenCommandGrant(snapshot, "test"))).toBe(true);
    expectCode(() => requireFrozenCommandGrant(snapshot, "missing"), "policy_denied");
    const { commands: _legacyOmitted, ...legacySnapshot } = snapshot;
    expectCode(() => requireFrozenCommandGrant(legacySnapshot, "test"), "policy_denied");

    // A later policy edit cannot widden or replace a frozen definition.
    const changed = validateV2Policy(
      basePolicy(project, {
        test: { argv: ["npm", "run", "test:other"], timeoutMs: 1_200_000, write: "shared-checkout" },
      }),
    );
    expect(
      samePolicyCommand(requireFrozenCommandGrant(snapshot, "test"), requireCurrentCommandGrant(changed, "test")),
    ).toBe(false);

    writePolicy(home, basePolicy(project, { test: { argv: ["npm", "test"], timeoutMs: 1_000 } }));
    expect(loadV2Policy(home).commands["test"]?.write).toBe("read-only");
    expect(loadV2Policy(home).commands["test"]?.allowArgs).toBe(false);
  });

  it("refuses malformed command definitions before use", () => {
    const root = makeTempDir("argos-v2-command-root-");
    for (const bad of [
      "not-an-object",
      { Bad: { argv: ["x"], timeoutMs: 1 } },
      { x: { argv: [], timeoutMs: 1 } },
      { x: { argv: [""], timeoutMs: 1 } },
      { x: { argv: ["a", 3], timeoutMs: 1 } },
      { x: { argv: ["a"], timeoutMs: 0 } },
      { x: { argv: ["a"], timeoutMs: 1.5 } },
      { x: { argv: ["a"], timeoutMs: 86_400_001 } },
      { x: { argv: ["a"], timeoutMs: 1, allowArgs: "yes" } },
      { x: { argv: ["a"], timeoutMs: 1, extra: true } },
    ]) {
      expectCode(() => validateV2Policy(basePolicy(root, bad)), "policy_invalid");
    }
    expectCode(
      () => validateV2Policy(basePolicy(root, { x: { argv: ["a"], timeoutMs: 1, write: "shared" } })),
      "write_mode_unsupported",
    );
  });
});

describe("exec wire contracts and bounded results", () => {
  it("normalizes exec arguments and validates command/result/event envelopes", () => {
    expect(normalizeExecCommandArgs({ command: "test" })).toEqual({ command: "test", args: [] });
    expect(normalizeExecCommandArgs({ command: "test", args: ["a", "b"] })).toEqual({
      command: "test",
      args: ["a", "b"],
    });
    for (const bad of [{}, { command: "Test" }, { command: "test", args: "x" }, { command: "test", args: [1] }]) {
      expectCode(() => normalizeExecCommandArgs(bad), "invalid_command");
    }

    const args = normalizeExecCommandArgs({ command: "test", args: ["--run"] });
    const command = validateCommandEnvelope({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "command",
      invocationId: "inv-1",
      runId: "run-1",
      branchPath: "",
      ordinal: 0,
      kind: "exec",
      args,
      argDigest: canonicalJsonDigest(args, { maxDepth: JSON_MAX_DEPTH }),
      schema: null,
      schemaDigest: null,
      branchCount: null,
      concurrency: null,
    });
    expect(command.kind).toBe("exec");

    const result = { exitCode: 7, outputTail: "failed\n", outputTruncated: false };
    expect(
      validateResultEnvelope({
        protocol: V2_PROTOCOL_MAJOR,
        version: V2_CONTRACT_VERSION,
        type: "result",
        invocationId: "inv-1",
        runId: "run-1",
        branchPath: "",
        ordinal: 0,
        kind: "exec",
        argDigest: canonicalJsonDigest(args, { maxDepth: JSON_MAX_DEPTH }),
        schemaDigest: null,
        status: "settled",
        value: result,
      }).status,
    ).toBe("settled");
    expectCode(
      () =>
        validateResultEnvelope({
          protocol: V2_PROTOCOL_MAJOR,
          version: V2_CONTRACT_VERSION,
          type: "result",
          invocationId: "inv-1",
          runId: "run-1",
          branchPath: "",
          ordinal: 0,
          kind: "exec",
          argDigest: canonicalJsonDigest(args, { maxDepth: JSON_MAX_DEPTH }),
          schemaDigest: null,
          status: "settled",
          value: { exitCode: 999, outputTail: "", outputTruncated: false },
        }),
      "invalid_result",
    );

    const bounded = buildExecResult(3, "x".repeat(EXEC_OUTPUT_TAIL_BYTES * 4), true, 4_096);
    expect(bounded.exitCode).toBe(3);
    expect(bounded.outputTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(bounded), "utf8")).toBeLessThanOrEqual(4_096);
    expect(bounded.outputTail.endsWith("x")).toBe(true);

    const event = validateEventEnvelope({
      protocol: V2_PROTOCOL_MAJOR,
      version: V2_CONTRACT_VERSION,
      type: "event",
      runId: "run-1",
      cursor: 1,
      at: 1_700_000_000_000,
      event: {
        kind: "operation_settled",
        operationKey: "run-1::0",
        operationKind: "exec",
        attempt: 1,
        command: "test",
        exitCode: 7,
        startedAt: 1_700_000_000_000,
        durationMs: 25,
      },
    });
    expect(event.event).toMatchObject({ command: "test", exitCode: 7 });
    expect(schemaDigest(validateSchemaDescriptor({ kind: "string" }))).toHaveLength(64);
  });
});
