/**
 * The `rex` `StepExecutor` and agent catalog (plan Phase 2 verification 2–6, FR9, FR13–FR19).
 *
 * Mirrors `test/hc/agent-step.test.ts`: no socket, no timers, everything driven through
 * `test/fakes/rex.ts`, and every assertion is about a call the adapter did or did not make — one
 * `newBlock` per attempt, one scan before it, exactly two calls per poll, one `closeBlock` per
 * settle, and zero prompt text anywhere but `options.initial_input`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type {
  AgentStatusInput,
  CollectInput,
  LaunchInput,
  StepAgentStatus,
} from "../../src/durable/context.js";
import { playbook, step } from "../../src/engine/test-util.js";
import { isArgosError } from "../../src/errors.js";
import { createRexStepExecutor, rexBlockLabel } from "../../src/rex/agent-step.js";
import { RexCatalog } from "../../src/rex/catalog.js";
import type { RexPort } from "../../src/rex/port.js";
import { FakeRexPort } from "../fakes/rex.js";

const HOME = "/tmp/argos-home";

/** `claude` (terminal mode) and `filebot` (file mode), the two definitions the tests launch. */
const AGENTS = [
  { name: "claude", argv: ["claude", "--dangerously-skip-permissions"], input: "terminal" as const },
  {
    name: "filebot",
    // No `--prompt-file` here: the adapter appends `promptArg` and then the path (FR11).
    argv: ["filebot"],
    input: "file" as const,
    promptArg: "--prompt-file",
  },
];

/** The executor plus the catalog it resolves targets against, both over one fake port. */
function subject(port: RexPort, home?: string) {
  const catalog = RexCatalog.fromAgents(AGENTS);
  return { catalog, executor: createRexStepExecutor({ port, catalog, ...(home === undefined ? {} : { home }) }) };
}

function launchInput(overrides: Partial<LaunchInput> = {}): LaunchInput {
  return {
    requestId: "argos:run-1:build:1",
    label: "argos/run=run-1,argos/step=build,argos/attempt=1",
    runId: "run-1",
    stepId: "build",
    attempt: 1,
    cwd: "/tmp/argos-rex-work",
    target: "rex/claude",
    targets: ["rex/claude"],
    prompt: "Implement the change.",
    outcomes: ["success", "failure"],
    outputs: ["summary"],
    outputDefs: { summary: { type: "string", required: true } },
    ...overrides,
  };
}

/** The same step with nothing declared: a plain "run this and succeed" step. */
function plainInput(overrides: Partial<LaunchInput> = {}): LaunchInput {
  return launchInput({ outputs: [], outputDefs: {}, ...overrides });
}

function statusInput(agentId: string, overrides: Partial<LaunchInput> = {}): AgentStatusInput {
  return { ...launchInput(overrides), agentId };
}

function collectInput(
  agentId: string,
  status: StepAgentStatus,
  overrides: Partial<LaunchInput> = {},
): CollectInput {
  return { ...launchInput(overrides), agentId, status };
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
}

function expectCode(error: unknown, code: string): void {
  expect(isArgosError(error)).toBe(true);
  if (isArgosError(error)) expect(error.code).toBe(code);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ------------------------------------------------------------------ catalog (FR9)

describe("rex agent catalog (FR9)", () => {
  it("reads <home>/rex/agents into canonical rex/<name> targets", () => {
    const home = mkdtempSync(join(tmpdir(), "argos-rex-agents-"));
    try {
      mkdirSync(join(home, "rex", "agents"), { recursive: true });
      writeFileSync(
        join(home, "rex", "agents", "claude.json"),
        JSON.stringify({ argv: ["claude", "--print"], input: "terminal" }),
      );
      writeFileSync(
        join(home, "rex", "agents", "reviewer.json"),
        JSON.stringify({
          argv: ["./reviewer"],
          cwd: "/tmp/reviewer-work",
          input: "file",
          promptArg: "--prompt-file",
        }),
      );
      // Not an agent file at all: ignored.
      writeFileSync(join(home, "rex", "agents", "notes.txt"), "not json");

      const catalog = RexCatalog.load(home);
      expect(catalog.errors).toEqual([]);
      expect(catalog.describe()).toEqual(["rex/claude", "rex/reviewer"]);
      expect(catalog.has("rex/claude")).toBe(true);
      // The alias provider spellings resolve to the same definition.
      expect(catalog.has("superlogical/claude")).toBe(true);
      expect(catalog.agentFor("rex-server/claude")?.argv).toEqual(["claude", "--print"]);
      expect(catalog.agentFor("rex/reviewer")).toEqual({
        name: "reviewer",
        target: "rex/reviewer",
        argv: ["./reviewer"],
        cwd: "/tmp/reviewer-work",
        input: "file",
        promptArg: "--prompt-file",
      });
      // `input` defaults to `terminal`, and nothing else is invented.
      expect(catalog.agent("claude")?.input).toBe("terminal");
      expect(catalog.agentFor("rex/nope")).toBeUndefined();
      expect(catalog.agentFor("hc/claude")).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports a malformed file per entry and never throws (FR9)", () => {
    const home = mkdtempSync(join(tmpdir(), "argos-rex-bad-"));
    try {
      const dir = join(home, "rex", "agents");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "good.json"), JSON.stringify({ argv: ["good"] }));
      writeFileSync(join(dir, "empty.json"), JSON.stringify({ argv: [] }));
      writeFileSync(join(dir, "relative.json"), JSON.stringify({ argv: ["x"], cwd: "work" }));
      writeFileSync(join(dir, "noarg.json"), JSON.stringify({ argv: ["x"], input: "file" }));
      writeFileSync(join(dir, "extra.json"), JSON.stringify({ argv: ["x"], shell: true }));
      writeFileSync(join(dir, "broken.json"), "{not json");
      writeFileSync(join(dir, "Bad_Name.json"), JSON.stringify({ argv: ["x"] }));

      const catalog = RexCatalog.load(home);
      expect(catalog.describe()).toEqual(["rex/good"]);
      expect(catalog.errors.map((entry) => entry.name).sort()).toEqual([
        "Bad_Name",
        "broken",
        "empty",
        "extra",
        "noarg",
        "relative",
      ]);
      // The reasons are value-free: a field path and a schema issue code.
      for (const entry of catalog.errors) {
        expect(entry.message).not.toContain("--prompt-file");
        expect(entry.file.startsWith(dir)).toBe(true);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("lists the rex targets a playbook names and nothing from another substrate", () => {
    const catalog = RexCatalog.fromAgents(AGENTS);
    const ir = playbook({
      id: "rex-missing",
      steps: [
        step({
          id: "a",
          agent: { provider: "rex", model: "claude", labels: {} },
          fallbacks: [{ provider: "rex-server", model: "ghost" }],
        }),
        step({ id: "b", agent: { provider: "paseo", model: "missing", labels: {} } }),
        step({ id: "c", agent: { provider: "rex", model: "{{ inputs.agent }}", labels: {} } }),
      ],
      after: [
        {
          id: "cleanup",
          title: "cleanup",
          trigger: "auto",
          steps: [step({ id: "d", agent: { provider: "superlogical", model: "nope", labels: {} } })],
        },
      ],
    });

    expect(catalog.missingTargets(ir)).toEqual(["rex/ghost", "rex/nope", "rex/{{ inputs.agent }}"]);
    expect(catalog.missingTargets(ir, { agent: "claude" })).toEqual(["rex/ghost", "rex/nope"]);
    // Everything installed resolves: no refusal for a step the operator can actually run.
    expect(catalog.missingTargets(playbook({ steps: [step({ id: "a", agent: { provider: "rex", model: "claude", labels: {} } })] }))).toEqual([]);
  });

  it("refuses an unknown agent with the target and the install hint (FR9)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);

    const error = await rejected(
      executor.launch(launchInput({ target: "rex/missing", targets: ["rex/missing"] })),
    );
    expectCode(error, "model_unavailable");
    expect(messageOf(error)).toContain("rex/missing");
    expect(messageOf(error)).toContain("argos rex agents add");
    expect(port.newBlocks).toEqual([]);
  });
});

// ------------------------------------------------------------------ launch (FR13/FR14)

describe("rex launch (FR13/FR14)", () => {
  it("creates one detached terminal with shell \"\", the agent argv, and exit.on_completion false", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = launchInput();
    const label = rexBlockLabel(input);

    const launched = await executor.launch(input);
    expect(launched.target).toBe("rex/claude");
    expect(port.newBlocks).toHaveLength(1);
    const created = port.newBlocks[0];
    if (created === undefined) throw new Error("expected one new_block");

    // FR13: an empty shell (never `"none"`), the program and its args, the step's cwd.
    expect(created.options?.shell).toBe("");
    expect(created.options?.shell).not.toBe("none");
    expect(created.options?.command).toEqual(["claude", "--dangerously-skip-permissions"]);
    expect(created.options?.cwd).toBe("/tmp/argos-rex-work");
    expect(created.options?.exit).toEqual({ on_completion: false });
    // FR13: detached, so no window is created and nothing steals the operator's layout.
    expect(port.windows).toEqual([]);
    expect(port.blocks()[0]?.label).toBe(label);
    // FR14: the label is the adoption key, and it names the run, step, attempt and request id.
    expect(label).toMatch(/^argos-run-1-build-1-[0-9a-f]{12}$/);
    expect(created.label).toBe(label);
    // FR15: the idempotency key rides along and is never relied on.
    expect(created.idempotency_key).toBe("argos:run-1:build:1");
    expect(created.flavor).toBe("com.superlogical.terminal.shell");
    // The prompt is delivered as initial_input in terminal mode, and nowhere else.
    expect(created.options?.initial_input).toContain("Implement the change.");
    expect(created.options?.initial_input).toContain("```json");
    expect(launched.agentId).toBe("block-1");
  });

  it("reuses one `argos` session and creates it only when the server has none", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);

    await executor.launch(launchInput());
    await executor.launch(launchInput({ requestId: "argos:run-1:test:1", stepId: "test" }));

    // One session for both steps, labelled `argos`, created by this adapter.
    expect(port.createdSessions).toEqual([{ label: "argos" }]);
    expect(port.sessions()).toEqual([{ session_id: "session-1", label: "argos" }]);
    expect(port.newBlocks.map((block) => block.session_id)).toEqual(["session-1", "session-1"]);

    // An existing `argos` session is adopted, not replaced, and never destroyed.
    const shared = new FakeRexPort({ sessionLabels: ["argos"] });
    const second = subject(shared);
    await second.executor.launch(launchInput());
    expect(shared.createdSessions).toEqual([]);
    expect(shared.newBlocks[0]?.session_id).toBe("session-1");
    expect(shared.destroyed).toEqual([]);
  });

  // The `file` mode is Phase 5's: the prompt goes to `<home>/rex/prompts/<ids>.txt` and the argv
  // carries `promptArg` plus that path, so the block itself is created with no `initial_input`.
  it("sends no initial_input for a file-mode agent, whose prompt is a file", async () => {
    const home = mkdtempSync(join(tmpdir(), "argos-rex-prompts-"));
    try {
      const port = new FakeRexPort();
      const { executor } = subject(port, home);
      await executor.launch(launchInput({ target: "rex/filebot", targets: ["rex/filebot"] }));

      const created = port.newBlocks[0];
      expect(created?.options?.command).toEqual([
        "filebot",
        "--prompt-file",
        join(home, "rex", "prompts", "run-1.build.1.txt"),
      ]);
      expect(created?.options?.initial_input).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("adopts a labelled block before creating and never creates twice (FR14)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = launchInput();
    const label = rexBlockLabel(input);
    const sessionId = port.seedSession({ label: "argos" });
    const blockId = port.seedBlock({ label, session_id: sessionId, options: { cwd: "/tmp/argos-rex-work" } });

    // A second lifetime re-enters `launch` after the crash window.
    const launched = await executor.launch({ ...input, priorCreateAttempt: true });

    expect(launched.agentId).toBe(blockId);
    expect(port.newBlocks).toEqual([]);
    expect(port.createdSessions).toEqual([]);
    // The scan is session.list → session.attach → session.list_blocks.
    expect(port.listSessionsCalls).toBe(1);
    expect(port.attaches).toEqual([sessionId]);
    expect(port.listBlocksCalls).toEqual([sessionId]);
  });

  it("adopts a block with a different cwd/argv and names the mismatch in the next detail", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const label = rexBlockLabel(input);
    const sessionId = port.seedSession({ label: "argos" });
    const blockId = port.seedBlock({
      label,
      session_id: sessionId,
      options: { command: ["someone-else"], cwd: "/tmp/other-work" },
    });

    const launched = await executor.launch({ ...input, priorCreateAttempt: true });
    expect(launched.agentId).toBe(blockId);
    expect(port.newBlocks).toEqual([]);

    const status = await executor.status(statusInput(blockId, input));
    expect(status).toMatchObject({ state: "running" });
    if (status.state !== "running") throw new Error("expected a running status");
    expect(status.detail).toContain("adopted rex block block-1 with a different");
    expect(status.detail).toContain("cwd /tmp/other-work");
    expect(status.detail).toContain("argv[0] someone-else");
    // A note is delivered once, never repeated by the following polls.
    expect(await executor.status(statusInput(blockId, input))).toEqual({ state: "running" });
  });

  it("fails launch_uncertain when the scan cannot run, never creating blindly (FR14)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    port.failNext("session.attach", "refused");

    const error = await rejected(executor.launch(launchInput()));
    expectCode(error, "launch_uncertain");
    expect(messageOf(error)).toContain("could not scan rex sessions");
    expect(port.newBlocks).toEqual([]);
  });

  it("fails launch_uncertain naming both blocks when two carry one label (FR14)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = launchInput();
    const label = rexBlockLabel(input);
    const sessionId = port.seedSession({ label: "argos" });
    const first = port.seedBlock({ label, session_id: sessionId });
    const second = port.duplicateLabel(first);

    const error = await rejected(executor.launch(input));
    expectCode(error, "launch_uncertain");
    expect(messageOf(error)).toContain(first);
    expect(messageOf(error)).toContain(second);
    expect(port.newBlocks).toEqual([]);
  });

  it("fails executor_unreachable (not launch_uncertain) so the step can park", async () => {
    const port = new FakeRexPort({ unreachable: true });
    const { executor } = subject(port);

    const error = await rejected(executor.launch(launchInput()));
    expectCode(error, "executor_unreachable");
    expect(port.newBlocks).toEqual([]);
  });

  it("re-creates a lost session once and retries the call (FR18)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = launchInput();
    await executor.launch(input);

    // Rex restarted (or an operator removed the session): the cached id is gone, and so are its
    // blocks. The adapter re-creates the session and retries the scan once.
    port.forgetSession("session-1");
    const relaunched = await executor.launch({ ...input, priorCreateAttempt: true });

    expect(port.createdSessions).toEqual([{ label: "argos" }, { label: "argos" }]);
    expect(port.newBlocks).toHaveLength(2);
    expect(port.newBlocks[1]?.session_id).toBe("session-2");
    expect(relaunched.agentId).toBe("block-2");
    expect(port.destroyed).toEqual([]);
  });
});

// ------------------------------------------------------------------ status (FR16/FR17)

describe("rex status (FR16/FR17)", () => {
  it("makes exactly two calls per poll and maps the program's own words", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const launched = await executor.launch(input);
    const block = launched.agentId;

    const poll = async () => {
      const before = { program: port.programStatusCalls, process: port.processCalls };
      const status = await executor.status(statusInput(block, input));
      expect(port.programStatusCalls - before.program).toBe(1);
      expect(port.processCalls - before.process).toBe(1);
      return status;
    };

    // `working` (the fake's default), then `idle`, then a word Argos has never seen.
    expect(await poll()).toEqual({ state: "running" });
    port.reportStatus(block, { state: "idle" });
    expect(await poll()).toEqual({ state: "running" });
    port.reportStatus(block, { state: "pondering" });
    expect(await poll()).toEqual({ state: "running" });

    // `blocked` is running with its own message — never a gate, never a silent success.
    port.reportStatus(block, { state: "blocked", msg: "waiting for a human" });
    expect(await poll()).toEqual({ state: "running", detail: "blocked: waiting for a human" });

    // Nothing is read while the program runs.
    expect(port.formats).toEqual([]);
  });

  it("reads the root record when the server sends several (FR16)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const block = (await executor.launch(input)).agentId;

    // A child record says done while the root is still working: the root decides.
    port.reportStatus(block, { id: "build/test", state: "done" });
    expect(await executor.status(statusInput(block, input))).toEqual({ state: "running" });

    port.reportStatus(block, { state: "done" });
    expect(await executor.status(statusInput(block, input))).toEqual({ state: "done" });
  });

  it("settles on state done/error, and on last_exit even with no state at all (FR16)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();

    const done = (await executor.launch(launchInput({ requestId: "argos:run-1:a:1", stepId: "a" })))
      .agentId;
    port.reportStatus(done, { state: "done" });
    expect(await executor.status(statusInput(done, input))).toEqual({ state: "done" });

    const errored = (
      await executor.launch(launchInput({ requestId: "argos:run-1:b:1", stepId: "b" }))
    ).agentId;
    port.reportStatus(errored, { state: "error", msg: "the model refused" });
    expect(await executor.status(statusInput(errored, input))).toEqual({
      state: "done",
      errorCode: "step_failed",
      detail: "program error: the model refused",
    });

    // A program that never reports OSC 7501: `last_exit` alone finishes the attempt.
    const silent = (
      await executor.launch(launchInput({ requestId: "argos:run-1:c:1", stepId: "c" }))
    ).agentId;
    port.reportStatus(silent, { state: "working" });
    port.exitBlock(silent, { exitCode: 0 });
    expect(await executor.status(statusInput(silent, input))).toEqual({
      state: "done",
      detail: "exit code 0",
    });
  });

  it("parses one fenced json block from a single read at settle (FR17)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = launchInput();
    const block = (await executor.launch(input)).agentId;

    port.setScreen(block, 'Done.\n```json\n{"summary":"shipped","outcome":"success"}\n```\n');
    port.exitBlock(block, { exitCode: 0 });
    const status = await executor.status(statusInput(block, input));

    expect(status).toEqual({
      state: "done",
      outputs: { summary: "shipped" },
      outcome: "success",
    });
    // Exactly one `format`, asking for plain trimmed text; the prose never travels.
    expect(port.formats).toEqual([
      { session_id: "session-1", block_id: block, input: { format: "text", trim: true } },
    ]);
    expect(JSON.stringify(status)).not.toContain("Done.");
    // FR19: no usage, ever.
    expect(status.state === "done" ? status.usage : undefined).toBeUndefined();
  });

  it("reports invalid_output from the poll for two fences, so `argos.step` retries (FR17)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = launchInput();
    const block = (await executor.launch(input)).agentId;
    port.setScreen(
      block,
      '```json\n{"summary":"one","outcome":"success"}\n```\n```json\n{"summary":"two","outcome":"success"}\n```',
    );
    port.exitBlock(block, { exitCode: 0 });

    const status = await executor.status(statusInput(block, input));
    expect(status).toMatchObject({ state: "done", errorCode: "invalid_output" });
    if (status.state !== "done") throw new Error("expected a done status");
    expect(status.feedback).toContain("found 2");
    expect(status.outputs).toBeUndefined();
    expect(port.formats).toHaveLength(1);
  });

  it("fails a bad process ending without reading the screen (FR17)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = launchInput();
    const block = (await executor.launch(input)).agentId;
    port.setScreen(block, '```json\n{"summary":"fine","outcome":"success"}\n```');
    port.exitBlock(block, { exitCode: 7 });

    expect(await executor.status(statusInput(block, input))).toEqual({
      state: "done",
      errorCode: "step_failed",
      detail: "exit code 7",
    });
    expect(port.formats).toEqual([]);
  });

  it("settles a no-outputs step on the exit code (FR17)", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const block = (await executor.launch(input)).agentId;

    port.exitBlock(block, { exitCode: 0 });
    const ok = await executor.status(statusInput(block, input));
    expect(ok).toEqual({ state: "done", detail: "exit code 0" });
    expect(await executor.collect?.(collectInput(block, ok, input))).toMatchObject({
      outcome: "success",
    });

    const failedBlock = (
      await executor.launch(plainInput({ requestId: "argos:run-1:review:1", stepId: "review" }))
    ).agentId;
    port.exitBlock(failedBlock, { exitCode: 3, error: "signaled" });
    expect(await executor.status(statusInput(failedBlock, input))).toEqual({
      state: "done",
      errorCode: "step_failed",
      detail: "exit failed: signaled",
    });
  });
});

// ------------------------------------------------------------------ collect + cleanup (FR18)

describe("rex settle cleanup (FR18)", () => {
  it("closes the block exactly once on success", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const block = (await executor.launch(input)).agentId;
    port.reportStatus(block, { state: "done" });

    const status = await executor.status(statusInput(block, input));
    expect(port.closes).toEqual([]);
    await executor.collect?.(collectInput(block, status, input));

    expect(port.closes).toEqual([{ session_id: "session-1", block_id: block }]);
    expect(port.blockFor(block)).toBeUndefined();
    expect(port.destroyed).toEqual([]);
  });

  it("closes the block exactly once on failure and after step_timeout", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();

    const failed = (await executor.launch(launchInput({ requestId: "argos:run-1:a:1" }))).agentId;
    port.exitBlock(failed, { exitCode: 1 });
    const failedStatus = await executor.status(statusInput(failed, input));
    const collectedFailure = await executor.collect?.(collectInput(failed, failedStatus, input));
    expect(collectedFailure?.errorCode).toBeUndefined();
    expect(port.closes).toEqual([{ session_id: "session-1", block_id: failed }]);

    // The step deadline decided this attempt failed; cleanup still runs, and the code is kept.
    const timedOut = (await executor.launch(launchInput({ requestId: "argos:run-1:b:1" }))).agentId;
    const collectedTimeout = await executor.collect?.(
      collectInput(timedOut, { state: "done", errorCode: "step_timeout" }, input),
    );
    expect(collectedTimeout).toEqual({});
    expect(port.closes).toHaveLength(2);
    expect(port.closes[1]).toEqual({ session_id: "session-1", block_id: timedOut });
  });

  it("never fails a step because cleanup failed, or because the block is already gone", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();

    const block = (await executor.launch(input)).agentId;
    port.reportStatus(block, { state: "done" });
    const status = await executor.status(statusInput(block, input));
    port.failNext("block.close", "conflict");
    expect(await executor.collect?.(collectInput(block, status, input))).toMatchObject({
      outcome: "success",
    });

    // A block that vanished before settle: the polled result stands, no throw.
    const lost = (
      await executor.launch(launchInput({ requestId: "argos:run-1:build:2" }))
    ).agentId;
    port.reportStatus(lost, { state: "done" });
    const lostStatus = await executor.status(statusInput(lost, input));
    port.forgetBlock(lost);
    expect(await executor.collect?.(collectInput(lost, lostStatus, input))).toMatchObject({
      outcome: "success",
    });
  });
});

// ------------------------------------------------------------------ handover (FR18)

describe("rex handover (FR18)", () => {
  it("relaunches a lost block once with a new label, then fails agent_missing", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const block = (await executor.launch(input)).agentId;
    const firstLabel = port.newBlocks[0]?.label ?? "";

    // The block disappeared without a close (a Rex restart, or a human removed it).
    port.forgetBlock(block);
    const handover = await executor.status(statusInput(block, input));
    expect(handover).toMatchObject({ state: "running", handover: true });
    if (handover.state !== "running" || handover.agentId === undefined) {
      throw new Error("expected a handover relaunch");
    }
    const replacement = handover.agentId;
    expect(replacement).not.toBe(block);
    expect(handover.detail).toContain("argos/handover");
    // One new block, one new label: same run/step/attempt, a different request-id digest.
    expect(port.newBlocks).toHaveLength(2);
    const secondLabel = port.newBlocks[1]?.label ?? "";
    expect(secondLabel).not.toBe(firstLabel);
    expect(secondLabel).toMatch(/^argos-run-1-build-1-[0-9a-f]{12}$/);
    expect(secondLabel).toBe(rexBlockLabel(input, true));

    // Exactly one relaunch: a second loss is `agent_missing`, never a second replacement.
    port.forgetBlock(replacement);
    const failed = await executor.status({
      ...statusInput(replacement, input),
      handoverAttempted: true,
    });
    expect(failed).toMatchObject({ state: "done", errorCode: "agent_missing" });
    if (failed.state === "done") expect(failed.feedback).toContain("one handover relaunch");
    expect(port.newBlocks).toHaveLength(2);
  });

  it("adopts the replacement a crashed handover already created", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const block = (await executor.launch(input)).agentId;

    // The handover create landed, but the checkpoint never learned the new id before the crash.
    port.forgetBlock(block);
    const sessionId = "session-1";
    const replacement = port.seedBlock({ label: rexBlockLabel(input, true), session_id: sessionId });
    const handover = await executor.status({
      ...statusInput(block, input),
      handoverAttempted: true,
    });

    expect(handover).toMatchObject({ state: "running", handover: true, agentId: replacement });
    expect(port.newBlocks).toHaveLength(1);
  });

  it("keeps a lost block at collect harmless", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const block = (await executor.launch(input)).agentId;
    port.reportStatus(block, { state: "done" });
    const status = await executor.status(statusInput(block, input));

    port.forgetBlock(block);
    const collected = await executor.collect?.(collectInput(block, status, input));
    expect(collected).toMatchObject({ outcome: "success" });
    expect(collected?.errorCode).toBeUndefined();
  });
});

// ------------------------------------------------------------------ labels (FR14)

describe("rex block label (FR14)", () => {
  it("truncates the run id and step id and salts the handover digest", () => {
    const long = {
      requestId: "argos:01ARZ3NDEKTSV4RRFFQ69G5FAV:an-extremely-long-step-id-that-needs-trimming:12",
      runId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      stepId: "an-extremely-long-step-id-that-needs-trimming",
      attempt: 12,
    };
    const label = rexBlockLabel(long);
    // `argos-<run 12>-<step 24>-<attempt>-<digest 12>`: the run and step ids are truncated, the
    // request-id digest carries the uniqueness.
    expect(label).toBe(
      `argos-${long.runId.slice(0, 12)}-${long.stepId.slice(0, 24)}-12-${label.slice(-12)}`,
    );
    expect(label.slice(-12)).toMatch(/^[0-9a-f]{12}$/);
    expect(label.length).toBeLessThanOrEqual(128);
    // Stable across calls (adoption recomputes it), and different per attempt and per handover.
    expect(rexBlockLabel(long)).toBe(label);
    expect(rexBlockLabel({ ...long, attempt: 13 })).not.toBe(label);
    expect(rexBlockLabel(long, true)).not.toBe(label);
    expect(rexBlockLabel({ ...long, requestId: `${long.requestId}.1` })).not.toBe(label);
  });
});
