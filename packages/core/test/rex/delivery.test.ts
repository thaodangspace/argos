/**
 * `rex` prompt delivery and crash-window adoption (plan Phase 5 verification 1–4, FR11, FR14, FR15).
 *
 * Everything is driven through `test/fakes/rex.ts`: no socket, no `argos.step`, no timers. The two
 * facts the adapter may rely on are modelled exactly — a block's `initial_input` (delivered or not)
 * and the program's own status report — so "exactly one write" is a count on the fake's `writes`
 * ledger, not an inference.
 *
 * The delivery rule under test (`src/rex/agent-step.ts`):
 *
 * - a block this lifetime created with `initial_input` is never written to;
 * - a block whose delivery cannot be proven (an adopted one) gets **one**
 *   `com.superlogical.terminal.write`: on the first poll where the program reports `idle`, or on the
 *   first poll after a two-poll idle grace when it never reports `idle`;
 * - a settled program, an empty prompt, and a `file`-mode block are never written to.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type {
  AgentStatusInput,
  CollectInput,
  LaunchInput,
  StepAgentStatus,
} from "../../src/durable/context.js";
import { isArgosError } from "../../src/errors.js";
import {
  createRexStepExecutor,
  rexBlockLabel,
  REX_PROMPTS_DIR,
} from "../../src/rex/agent-step.js";
import { RexCatalog } from "../../src/rex/catalog.js";
import type { RexPort } from "../../src/rex/port.js";
import { RexTransportError } from "../../src/rex/port.js";
import { FakeRexPort } from "../fakes/rex.js";

const PROMPT = "Implement the change.";

/** `claude` (terminal mode) and `filebot` (file mode), the two definitions every test launches. */
const AGENTS = [
  { name: "claude", argv: ["claude", "--dangerously-skip-permissions"], input: "terminal" as const },
  // No `--prompt-file` in the argv: the adapter appends `promptArg` and then the path (FR11).
  { name: "filebot", argv: ["filebot"], input: "file" as const, promptArg: "--prompt-file" },
];

function subject(port: RexPort, home?: string) {
  const catalog = RexCatalog.fromAgents(AGENTS);
  return {
    catalog,
    executor: createRexStepExecutor({
      port,
      catalog,
      ...(home === undefined ? {} : { home }),
    }),
  };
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
    prompt: PROMPT,
    outcomes: ["success", "failure"],
    outputs: ["summary"],
    outputDefs: { summary: { type: "string", required: true } },
    ...overrides,
  };
}

/** The same step with nothing declared, so the rendered prompt is the prompt and nothing else. */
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

/** A temp `$ARGOS_HOME`, removed by the caller's `finally`. */
function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "argos-rex-prompts-"));
}

/** One block an earlier lifetime created, with no `initial_input`: delivery is unproven. */
function seedAdopted(
  port: FakeRexPort,
  input: LaunchInput,
  options: {
    readonly state?: string;
    readonly command?: readonly string[];
    readonly cwd?: string;
  } = {},
): { readonly blockId: string; readonly sessionId: string } {
  const sessionId = port.seedSession({ label: "argos" });
  const blockId = port.seedBlock({
    label: rexBlockLabel(input),
    session_id: sessionId,
    options: {
      shell: "",
      command: [...(options.command ?? ["claude", "--dangerously-skip-permissions"])],
      cwd: options.cwd ?? input.cwd,
      exit: { on_completion: false },
    },
    state: options.state ?? "idle",
  });
  return { blockId, sessionId };
}

/**
 * A Rex server whose `terminal.write` cannot be reached while every other call still answers: the
 * shape of a transport failure on the fallback write alone (the two status calls come first).
 */
class FlakyWriteRexPort extends FakeRexPort {
  down = true;
  attempts = 0;

  override async write(sessionId: string, blockId: string, data: string) {
    this.attempts += 1;
    if (this.down) {
      throw new RexTransportError("cannot reach the rex server at unix:///fake/rex/server.sock", {
        endpoint: "unix:///fake/rex/server.sock",
      });
    }
    return super.write(sessionId, blockId, data);
  }
}

// ------------------------------------------------------------------ terminal mode (FR11)

describe("rex prompt delivery — terminal mode (FR11)", () => {
  it("sends the rendered prompt in initial_input byte-identically, adding nothing", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);

    await executor.launch(plainInput());
    // No declared outputs, so the rendered prompt *is* the prompt: no newline, no marker, no tail.
    expect(port.newBlocks[0]?.options?.initial_input).toBe(PROMPT);

    await executor.launch(launchInput({ requestId: "argos:run-1:review:1", stepId: "review" }));
    const declared = port.newBlocks[1]?.options?.initial_input ?? "";
    // A declared-outputs step appends the one fenced-JSON instruction after the prompt, and still
    // ends on the instruction's own full stop — never on a newline.
    expect(declared.startsWith(`${PROMPT}\n\n`)).toBe(true);
    expect(declared.endsWith("Do not add a second fenced block.")).toBe(true);
    expect(declared.endsWith("\n")).toBe(false);
  });

  it("never writes to a block whose initial_input was accepted", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const block = (await executor.launch(input)).agentId;
    expect(port.blockFor(block)?.delivered).toBe(true);

    for (const state of ["working", "idle", "working", "idle"]) {
      port.reportStatus(block, { state });
      expect(await executor.status(statusInput(block, input))).toEqual({ state: "running" });
    }
    expect(port.writes).toEqual([]);
    // The fake's turn counter follows the program's own report (leaving `working` twice).
    expect(port.blockFor(block)?.turn).toBe(2);
  });

  it("writes the prompt exactly once to an adopted idle block, and never again", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const { blockId } = seedAdopted(port, input);

    // A resumed step re-enters `launch`, adopts the block, and creates nothing.
    const launched = await executor.launch({ ...input, priorCreateAttempt: true });
    expect(launched.agentId).toBe(blockId);
    expect(port.newBlocks).toEqual([]);
    expect(port.blockFor(blockId)?.delivered).toBe(false);

    // The first poll where the program reports `idle` is the delivery: exactly one write.
    const first = await executor.status(statusInput(blockId, input));
    expect(port.writes).toEqual([{ session_id: "session-1", block_id: blockId, data: PROMPT }]);
    expect(port.blockFor(blockId)?.delivered).toBe(true);
    if (first.state !== "running") throw new Error("expected a running status");
    expect(first.detail).toContain("typed the prompt into rex block");
    expect(first.detail).not.toContain(PROMPT);

    // Every later poll is silent, whatever the program does.
    for (const state of ["working", "idle", "blocked"]) {
      port.reportStatus(blockId, { state });
      await executor.status(statusInput(blockId, input));
    }
    expect(port.writes).toHaveLength(1);
  });

  it("maps a fallback write's failure like every other port call, still at most one write", async () => {
    const port = new FlakyWriteRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const { blockId } = seedAdopted(port, input);
    await executor.launch({ ...input, priorCreateAttempt: true });

    // A transport failure on the write is `executor_unreachable`, exactly as a failed poll is, so
    // `argos.step` parks the step instead of failing the attempt — and nothing was delivered.
    const error = await rejected(executor.status(statusInput(blockId, input)));
    expectCode(error, "executor_unreachable");
    expect(port.attempts).toBe(1);
    expect(port.writes).toEqual([]);
    expect(port.blockFor(blockId)?.delivered).toBe(false);

    // The retry poll is that one permitted successful write; the poll after it is silent again.
    port.down = false;
    await executor.status(statusInput(blockId, input));
    await executor.status(statusInput(blockId, input));
    expect(port.attempts).toBe(2);
    expect(port.writes).toHaveLength(1);
    expect(port.blockFor(blockId)?.delivered).toBe(true);
  });

  it("waits the two-poll idle grace for a program that never reports idle", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const { blockId } = seedAdopted(port, input, { state: "working" });
    await executor.launch({ ...input, priorCreateAttempt: true });

    // Two polls of grace: a program still booting is not typed into.
    await executor.status(statusInput(blockId, input));
    await executor.status(statusInput(blockId, input));
    expect(port.writes).toEqual([]);

    // The first poll after the grace delivers, even without an `idle` report.
    await executor.status(statusInput(blockId, input));
    expect(port.writes).toHaveLength(1);
    expect(port.writes[0]?.data).toBe(PROMPT);

    await executor.status(statusInput(blockId, input));
    expect(port.writes).toHaveLength(1);
  });

  it("never writes to a program that has already settled", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const { blockId } = seedAdopted(port, input);

    // Exited before the first poll (the creation reply was lost): `last_exit` settles the attempt,
    // and typing into a finished terminal is never useful.
    port.exitBlock(blockId, { exitCode: 0 });
    const exited = await executor.status(statusInput(blockId, input));
    expect(exited).toMatchObject({ state: "done" });
    expect(port.writes).toEqual([]);

    const second = seedAdopted(port, plainInput({ requestId: "argos:run-1:review:1", stepId: "review" }));
    port.reportStatus(second.blockId, { state: "done" });
    expect(await executor.status(statusInput(second.blockId, input))).toMatchObject({
      state: "done",
    });
    expect(port.writes).toEqual([]);
  });

  it("never writes to a file-mode block it adopted", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = launchInput({ target: "rex/filebot", targets: ["rex/filebot"] });
    const { blockId } = seedAdopted(port, input, { command: ["filebot"] });

    await executor.launch({ ...input, priorCreateAttempt: true });
    port.reportStatus(blockId, { state: "idle" });
    await executor.status(statusInput(blockId, input));
    expect(port.writes).toEqual([]);
  });
});

// ------------------------------------------------------------------ file mode (FR11)

describe("rex prompt delivery — file mode (FR11)", () => {
  const fileInput = (overrides: Partial<LaunchInput> = {}): LaunchInput =>
    plainInput({ target: "rex/filebot", targets: ["rex/filebot"], ...overrides });

  it("writes 0600 in a 0700 directory and appends promptArg plus the path", async () => {
    const home = tempHome();
    try {
      const port = new FakeRexPort();
      const { executor } = subject(port, home);
      await executor.launch(fileInput());

      const expected = join(home, "rex", "prompts", "run-1.build.1.txt");
      expect(port.newBlocks[0]?.options?.command).toEqual(["filebot", "--prompt-file", expected]);
      expect(port.newBlocks[0]?.options?.initial_input).toBeUndefined();

      // The file carries the rendered prompt byte-identically, and nobody else can read it.
      expect(readFileSync(expected, "utf8")).toBe(PROMPT);
      expect(statSync(expected).mode & 0o777).toBe(0o600);
      expect(statSync(join(home, "rex", "prompts")).mode & 0o777).toBe(0o700);
      // The atomic write leaves exactly one file: the prompt itself.
      expect(readdirSync(join(home, "rex", "prompts"))).toEqual(["run-1.build.1.txt"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("puts the same bytes in the file as terminal mode puts in initial_input", async () => {
    const home = tempHome();
    try {
      const port = new FakeRexPort();
      const { executor } = subject(port, home);

      await executor.launch(launchInput());
      await executor.launch(
        launchInput({
          requestId: "argos:run-1:review:1",
          stepId: "review",
          target: "rex/filebot",
          targets: ["rex/filebot"],
        }),
      );

      const terminal = port.newBlocks[0]?.options?.initial_input ?? "";
      const path = join(home, "rex", "prompts", "run-1.review.1.txt");
      // One prompt rendering, two carriers: the same bytes, neither with an added newline.
      expect(terminal.length).toBeGreaterThan(0);
      expect(readFileSync(path, "utf8")).toBe(terminal);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("names the prompt file path in the attempt detail and never the prompt", async () => {
    const home = tempHome();
    try {
      const port = new FakeRexPort();
      const { executor } = subject(port, home);
      const input = fileInput();
      const block = (await executor.launch(input)).agentId;
      const path = join(home, "rex", "prompts", "run-1.build.1.txt");

      const first = await executor.status(statusInput(block, input));
      if (first.state !== "running") throw new Error("expected a running status");
      expect(first.detail).toBe(`prompt file ${path}`);
      expect(first.detail).not.toContain(PROMPT);

      // The note is delivered once.
      expect(await executor.status(statusInput(block, input))).toEqual({ state: "running" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("removes the prompt file at collect, on success and after step_timeout", async () => {
    const home = tempHome();
    try {
      const port = new FakeRexPort();
      const { executor } = subject(port, home);
      const input = fileInput();
      const block = (await executor.launch(input)).agentId;
      const path = join(home, "rex", "prompts", "run-1.build.1.txt");
      expect(existsSync(path)).toBe(true);

      port.exitBlock(block, { exitCode: 0 });
      const status = await executor.status(statusInput(block, input));
      await executor.collect?.(collectInput(block, status, input));
      expect(existsSync(path)).toBe(false);

      // The step deadline decides the attempt; its collect still removes the file.
      const review = fileInput({ requestId: "argos:run-1:review:1", stepId: "review" });
      const timedOut = (await executor.launch(review)).agentId;
      const timedOutPath = join(home, "rex", "prompts", "run-1.review.1.txt");
      expect(existsSync(timedOutPath)).toBe(true);
      await executor.collect?.(
        collectInput(timedOut, { state: "done", errorCode: "step_timeout" }, review),
      );
      expect(existsSync(timedOutPath)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses a file-mode step with no home, naming the agent and not the prompt", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);

    const error = await rejected(executor.launch(fileInput()));
    expectCode(error, "step_failed");
    expect(messageOf(error)).toContain("rex/filebot");
    expect(messageOf(error)).toContain("$ARGOS_HOME/rex/prompts");
    expect(messageOf(error)).not.toContain(PROMPT);
    expect(port.newBlocks).toEqual([]);
  });

  it("sweeps prompt files older than 24 h on the next launch and keeps fresh ones", async () => {
    const home = tempHome();
    try {
      const dir = join(home, REX_PROMPTS_DIR);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stale = join(dir, "01ARZ3NDEKTSV4RRFFQ69G5FAV.gone.1.txt");
      const fresh = join(dir, "01ARZ3NDEKTSV4RRFFQ69G5FAV.kept.1.txt");
      writeFileSync(stale, "old prompt", { mode: 0o600 });
      writeFileSync(fresh, "fresh prompt", { mode: 0o600 });
      const longAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
      utimesSync(stale, longAgo, longAgo);

      const port = new FakeRexPort();
      const { executor } = subject(port, home);
      // A cancelled run never reaches `collect`: this sweep is the only thing that removes its file.
      await executor.launch(fileInput());

      expect(existsSync(stale)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("sweeps an interrupted write's temp prompt file and keeps a fresh one", async () => {
    const home = tempHome();
    try {
      const dir = join(home, REX_PROMPTS_DIR);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // The shape a process killed between `writeFileSync` and `renameSync` leaves behind.
      const staleTemp = join(dir, "01ARZ3NDEKTSV4RRFFQ69G5FAV.gone.1.txt.argos-tmp-4242-0");
      const freshTemp = join(dir, "01ARZ3NDEKTSV4RRFFQ69G5FAV.kept.1.txt.argos-tmp-4242-1");
      writeFileSync(staleTemp, "half a prompt", { mode: 0o600 });
      writeFileSync(freshTemp, "half a prompt", { mode: 0o600 });
      const longAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
      utimesSync(staleTemp, longAgo, longAgo);

      const port = new FakeRexPort();
      const { executor } = subject(port, home);
      await executor.launch(fileInput());

      // It is a prompt at rest with no other cleanup path, so the 24 h sweep matches it too.
      expect(existsSync(staleTemp)).toBe(false);
      expect(existsSync(freshTemp)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("leaves a cancelled attempt's file behind until the sweep (the documented caveat)", async () => {
    const home = tempHome();
    try {
      const port = new FakeRexPort();
      const { executor } = subject(port, home);
      const input = fileInput();
      const block = (await executor.launch(input)).agentId;
      const path = join(home, "rex", "prompts", "run-1.build.1.txt");

      // A cancelled run reaches neither `collect` nor any other adapter entry point, so the file is
      // still there — the 24 h sweep (the test above) is what removes it.
      expect(existsSync(path)).toBe(true);
      expect(port.closes).toEqual([]);
      expect(block).toBe("block-1");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------ adoption matrix (FR14)

describe("rex adoption matrix (FR14)", () => {
  it("creates when only the session survived the crash", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    // `session.create` landed, `newBlock` did not: the scan finds nothing and a create is correct.
    port.seedSession({ label: "argos" });

    const launched = await executor.launch(input);
    expect(port.newBlocks).toHaveLength(1);
    expect(port.createdSessions).toEqual([]);
    expect(launched.agentId).toBe("block-1");
  });

  it("adopts when newBlock landed but the checkpoint never learned the id", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const { blockId } = seedAdopted(port, input, { state: "working" });

    const launched = await executor.launch({ ...input, priorCreateAttempt: true });
    expect(launched.agentId).toBe(blockId);
    expect(port.newBlocks).toEqual([]);
    expect(port.listSessionsCalls).toBe(1);
  });

  it("keeps two homes' runs apart on one shared Rex server", async () => {
    const port = new FakeRexPort();
    const first = subject(port);
    const second = subject(port);
    const runA = plainInput({ runId: "run-a", requestId: "argos:run-a:build:1" });
    const runB = plainInput({ runId: "run-b", requestId: "argos:run-b:build:1" });
    const { blockId } = seedAdopted(port, runA, { state: "working" });

    // One Rex server, two `argos` homes: the label carries the run id, so neither adopts the other.
    const launchedB = await second.executor.launch(runB);
    expect(port.newBlocks).toHaveLength(1);
    expect(port.newBlocks[0]?.label).toBe(rexBlockLabel(runB));
    expect(launchedB.agentId).not.toBe(blockId);

    const launchedA = await first.executor.launch(runA);
    expect(launchedA.agentId).toBe(blockId);
    expect(port.newBlocks).toHaveLength(1);
  });

  it("adopts a label match with a different cwd and names the mismatch", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    // Same argv (so argv[0] agrees) and a different working directory: the cwd alone must be named.
    const { blockId } = seedAdopted(port, input, { state: "working", cwd: "/tmp/other-work" });

    const launched = await executor.launch({ ...input, priorCreateAttempt: true });
    expect(launched.agentId).toBe(blockId);
    expect(port.newBlocks).toEqual([]);

    const status = await executor.status(statusInput(blockId, input));
    if (status.state !== "running") throw new Error("expected a running status");
    expect(status.detail).toContain(`adopted rex block ${blockId}`);
    expect(status.detail).toContain("cwd /tmp/other-work");
  });

  it("fails launch_uncertain naming both blocks when two carry one label", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const { blockId } = seedAdopted(port, input);
    const duplicate = port.duplicateLabel(blockId);

    const error = await rejected(executor.launch(input));
    expectCode(error, "launch_uncertain");
    expect(messageOf(error)).toContain(blockId);
    expect(messageOf(error)).toContain(duplicate);
    expect(port.newBlocks).toEqual([]);
  });

  it("fails launch_uncertain, never creating blindly, when the scan cannot run", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    port.failNext("session.list_blocks", "refused");

    const error = await rejected(executor.launch(input));
    expectCode(error, "launch_uncertain");
    expect(messageOf(error)).toContain("could not scan rex sessions");
    expect(port.newBlocks).toEqual([]);
  });
});

// ------------------------------------------------------------------ idempotency (FR15)

describe("rex idempotency key (FR15)", () => {
  it("sends the attempt's request id, so a future server-side fix is not blocked", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    await executor.launch(plainInput());
    // Also asserted against the fake's ledger so nothing can rely on it silently disappearing.
    expect(port.newBlocks[0]?.idempotency_key).toBe("argos:run-1:build:1");
  });

  it("still adopts rather than trusting the key to deduplicate", async () => {
    const port = new FakeRexPort();
    const { executor } = subject(port);
    const input = plainInput();
    const { blockId } = seedAdopted(port, input, { state: "working" });

    // Measured on preview.25: two identical back-to-back calls created two blocks, so the label scan
    // is the only deduplication the adapter has.
    const launched = await executor.launch({ ...input, priorCreateAttempt: true });
    expect(launched.agentId).toBe(blockId);
    expect(port.newBlocks).toEqual([]);
  });
});
