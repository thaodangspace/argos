/**
 * The production-side Paseo fake (`src/paseo/fake.ts`), the one `ARGOS_FAKE_PASEO=1` selects in
 * `argos serve`.
 *
 * It is a different fake from `test/fakes/paseo.ts`: that one is a labelled daemon driven
 * call-by-call by the adapter suites, while this one has to behave like a whole substrate for a
 * run — settle deterministically, honour the block/release and outage knobs, and survive a process
 * restart from `fake-paseo.json` plus the append-only creation ledger. This suite pins the continue
 * contract the durable protocol and the E2E depend on: a send never creates an agent, the send
 * ledger is bounded and ids-only, the scripted outage sequence follows its knob, and a restarted
 * executor resumes it instead of replaying the first outage.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type {
  AgentStatusInput,
  ContinueInput,
  LaunchInput,
  StepExecutor,
} from "../../src/durable/context.js";
import {
  FAKE_PASEO_SEND_LIMIT,
  FAKE_PASEO_STATE_FILE,
  createFakeStepExecutor,
  type FakePaseoAgent,
  type FakePaseoSend,
} from "../../src/paseo/fake.js";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    rmSync(directories.pop() as string, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "argos-fake-paseo-"));
  directories.push(directory);
  return directory;
}

const REQUEST_ID = "argos:run-1:build:1";
const STEP_ID = "build";

function launchInput(overrides: Partial<LaunchInput> = {}): LaunchInput {
  return {
    requestId: REQUEST_ID,
    label: `argos/run=run-1,argos/step=${STEP_ID},argos/attempt=1`,
    runId: "run-1",
    stepId: STEP_ID,
    attempt: 1,
    cwd: "/repo",
    outcomes: ["success"],
    outputs: [],
    outputDefs: {},
    ...overrides,
  };
}

function statusInput(agentId: string): AgentStatusInput {
  return { ...launchInput(), agentId };
}

function continueInput(
  agentId: string,
  overrides: Partial<ContinueInput> = {},
): ContinueInput {
  return { ...launchInput(), agentId, text: "go on", sendIndex: 1, ...overrides };
}

/** The fake's `continue` is optional on the port, so a test states that it must be there. */
async function send(executor: StepExecutor, input: ContinueInput): Promise<void> {
  if (executor.continue === undefined) throw new Error("the paseo fake must implement continue");
  await executor.continue(input);
}

interface Snapshot {
  readonly version: number;
  readonly nextId: number;
  readonly agents: FakePaseoAgent[];
  readonly sends: FakePaseoSend[];
}

function readSnapshot(directory: string): Snapshot {
  return JSON.parse(readFileSync(join(directory, FAKE_PASEO_STATE_FILE), "utf8")) as Snapshot;
}

describe("the fake paseo executor (ARGOS_FAKE_PASEO=1)", () => {
  it("records a continue send without creating an agent, and adopts on relaunch", async () => {
    const directory = tempDir();
    const executor = createFakeStepExecutor({ statePath: directory });
    const launched = await executor.launch(launchInput());
    expect(launched.agentId).toBe("fake-agent-1");

    await send(executor, continueInput(launched.agentId));

    // A continue re-enters the same agent: the next launch is an adoption, not a creation.
    const adopted = await executor.launch(launchInput());
    expect(adopted.agentId).toBe(launched.agentId);

    const snapshot = readSnapshot(directory);
    expect(snapshot.agents).toHaveLength(1);
    expect(snapshot.sends).toEqual([
      {
        requestId: REQUEST_ID,
        agentId: launched.agentId,
        stepId: STEP_ID,
        n: 1,
        at: expect.any(Number) as number,
        pid: process.pid,
      },
    ]);
    // Ids and numbers only: the prompt text is the durable layer's constant, never stored.
    expect(JSON.stringify(snapshot)).not.toContain("go on");
  });

  it("keeps at most FAKE_PASEO_SEND_LIMIT send entries, the newest winning", async () => {
    const directory = tempDir();
    const executor = createFakeStepExecutor({ statePath: directory });
    const { agentId } = await executor.launch(launchInput());
    for (let n = 1; n <= FAKE_PASEO_SEND_LIMIT + 1; n += 1) {
      await send(executor, continueInput(agentId, { sendIndex: n }));
    }

    const { sends } = readSnapshot(directory);
    expect(sends).toHaveLength(FAKE_PASEO_SEND_LIMIT);
    // The oldest entry (n = 1) was dropped; the newest is still the true send number.
    expect(sends[0]?.n).toBe(2);
    expect(sends.at(-1)?.n).toBe(FAKE_PASEO_SEND_LIMIT + 1);
  });

  it("reports the scripted outage with usage then succeeds, and 0 disables it", async () => {
    const executor = createFakeStepExecutor({
      env: { ARGOS_FAKE_PASEO_OUTAGE_STEP: STEP_ID, ARGOS_FAKE_PASEO_OUTAGE_TIMES: "2" },
    });
    const { agentId } = await executor.launch(launchInput());

    // Outage 1: the adapter's classification only exists on a turn that reported usage.
    const first = await executor.status(statusInput(agentId));
    expect(first).toMatchObject({
      state: "done",
      errorCode: "step_failed",
      continueReason: "outage",
      usage: { inputTokens: 1_200, outputTokens: 640 },
    });
    await send(executor, continueInput(agentId));
    // The send must land before the next outage, so one `running` poll follows it.
    expect(await executor.status(statusInput(agentId))).toEqual({ state: "running" });
    const second = await executor.status(statusInput(agentId));
    expect(second).toMatchObject({
      state: "done",
      errorCode: "step_failed",
      continueReason: "outage",
    });

    // Outage 2 is spent: the next turn succeeds.
    await send(executor, continueInput(agentId, { sendIndex: 2 }));
    expect(await executor.status(statusInput(agentId))).toMatchObject({
      state: "done",
      outcome: "success",
    });

    // `ARGOS_FAKE_PASEO_OUTAGE_TIMES=0` disables the script entirely.
    const off = createFakeStepExecutor({
      env: { ARGOS_FAKE_PASEO_OUTAGE_STEP: STEP_ID, ARGOS_FAKE_PASEO_OUTAGE_TIMES: "0" },
    });
    const quiet = await off.launch(launchInput());
    const done = await off.status(statusInput(quiet.agentId));
    expect(done).toMatchObject({ state: "done", outcome: "success" });
    expect(done.state === "done" ? done.continueReason : undefined).toBeUndefined();
  });

  it("resumes the scripted outage sequence after a file-backed restart", async () => {
    const directory = tempDir();
    const first = createFakeStepExecutor({
      statePath: directory,
      outageStep: STEP_ID,
      outageTimes: 1,
    });
    const launched = await first.launch(launchInput());
    expect(await first.status(statusInput(launched.agentId))).toMatchObject({
      continueReason: "outage",
    });
    await send(first, continueInput(launched.agentId));

    // A second lifetime over the same state directory must see the send it already made — not the
    // first outage again, which would repeat the agent's whole turn after a `SIGKILL` mid-continue.
    const second = createFakeStepExecutor({
      statePath: directory,
      outageStep: STEP_ID,
      outageTimes: 1,
    });
    const adopted = await second.launch(launchInput());
    expect(adopted.agentId).toBe(launched.agentId);
    const resumed = await second.status(statusInput(adopted.agentId));
    expect(resumed).toMatchObject({ state: "done", outcome: "success" });
    expect(resumed.state === "done" ? resumed.errorCode : undefined).toBeUndefined();

    // The restarted executor also keeps numbering sends where the previous lifetime stopped.
    await send(second, continueInput(adopted.agentId, { sendIndex: 2 }));
    expect(readSnapshot(directory).sends.map((entry) => entry.n)).toEqual([1, 2]);
  });
});
