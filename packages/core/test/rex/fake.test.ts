/**
 * The production-side fake Rex port (`src/rex/fake.ts`), the one `ARGOS_FAKE_EXECUTOR=rex` selects in
 * `argos serve` (Phase 6 verification 1).
 *
 * It is a different fake from `test/fakes/rex.ts`: that one is driven call-by-call by the adapter
 * suites, while this one has to behave like a real server for a whole playbook — settle by itself,
 * honour the block/release knobs, and survive a process restart by replaying `fake-rex.json` plus the
 * append-only creation ledger. The restart case is what the E2E proves with a real `SIGKILL`; this
 * suite proves the persistence contract in-process, and that the fake is honest: it answers the
 * handshake the startup probe gates on, opens no socket, and never spawns the program it stores.
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { rexBlockLabel } from "../../src/rex/agent-step.js";
import {
  FAKE_REX_API_REVISION,
  FAKE_REX_LAUNCHES_FILE,
  FAKE_REX_RESULT_TEXT,
  FAKE_REX_STATE_FILE,
  createFakeRexPort,
  type FakeRexLaunch,
} from "../../src/rex/fake.js";
import { REX_API_REVISION_MAX, REX_API_REVISION_MIN } from "../../src/rex/port.js";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    rmSync(directories.pop() as string, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "argos-fake-rex-"));
  directories.push(directory);
  return directory;
}

const REQUEST_ID = "argos:run-1:step1:1";
const LABEL = rexBlockLabel({ requestId: REQUEST_ID, runId: "run-1", stepId: "step1", attempt: 1 });

function readLaunches(directory: string): FakeRexLaunch[] {
  return readFileSync(join(directory, FAKE_REX_LAUNCHES_FILE), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as FakeRexLaunch);
}

/** One labelled block on the reused `argos` session, exactly as the adapter creates it. */
async function launchOne(port: ReturnType<typeof createFakeRexPort>): Promise<{
  sessionId: string;
  blockId: string;
}> {
  const session = await port.createSession({ label: "argos" });
  const created = await port.newBlock({
    session_id: session.session_id,
    flavor: "com.superlogical.terminal.shell",
    label: LABEL,
    idempotency_key: REQUEST_ID,
    options: {
      shell: "",
      command: ["claude", "do the work"],
      cwd: "/repo",
      exit: { on_completion: false },
      initial_input: "Do the work.",
    },
  });
  if (created.block_id === null) throw new Error("the fake must answer with a block id");
  return { sessionId: session.session_id, blockId: created.block_id };
}

describe("the fake rex port (ARGOS_FAKE_EXECUTOR=rex)", () => {
  it("answers the handshake the registry probes, inside the range Argos was built for", async () => {
    const port = createFakeRexPort();
    const hello = await port.hello();
    expect(hello.protocol).toBe("rex.control.v1");
    expect(hello.api_revision).toBe(FAKE_REX_API_REVISION);
    expect(hello.api_revision).toBeGreaterThanOrEqual(REX_API_REVISION_MIN);
    expect(hello.api_revision).toBeLessThanOrEqual(REX_API_REVISION_MAX);
    expect(hello.limits.max_message_bytes).toBe(1024 * 1024);
    // The reconnect token never crosses the port; the fake never hands one out.
    expect(hello.client).toEqual({ id: "fake-client", resumed: false });

    await expect(port.serverVersion()).resolves.toMatchObject({
      rex_version: "0.1.0-preview.25-fake",
      dirty: false,
      api_revision: FAKE_REX_API_REVISION,
      api_min_revision: REX_API_REVISION_MIN,
    });
    await expect(port.serverStatus()).resolves.toMatchObject({
      instance_id: "fake-rex",
      session_count: 0,
    });
  });

  it("creates one labelled block, reports it working once, then done with exit code 0", async () => {
    // Two polls, so the working → done transition is observable; the default settles on the first
    // poll after creation, exactly like the hc fake's `completeAfterPolls: 1`.
    const port = createFakeRexPort({ completeAfterPolls: 2 });
    const { sessionId, blockId } = await launchOne(port);

    // The adoption scan (`session.list` → `session.attach` → `session.list_blocks`).
    expect(await port.listSessions()).toEqual([{ session_id: sessionId, label: "argos" }]);
    await expect(port.attach(sessionId)).resolves.toMatchObject({ label: "argos" });
    const blocks = await port.listBlocks(sessionId);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      block_id: blockId,
      label: LABEL,
      creator_name: "com.superlogical.terminal",
      flavor: "com.superlogical.terminal.shell",
      placement: "detached",
    });

    // First poll: `working`, no `last_exit`, nothing on screen.
    const first = await port.programStatus(sessionId, blockId);
    expect(first.records[0]).toMatchObject({ id: null, state: "working" });
    expect((await port.process(sessionId, blockId)).last_exit).toBeNull();
    expect((await port.format(sessionId, blockId)).content).toBe("");

    // Second poll: `done` with exit code 0, and the screen a declared-outputs step reads.
    const second = await port.programStatus(sessionId, blockId);
    expect(second.records[0]).toMatchObject({ id: null, state: "done" });
    expect((await port.process(sessionId, blockId)).last_exit).toEqual({
      exit_code: 0,
      error: null,
    });
    expect((await port.format(sessionId, blockId, { format: "text", trim: true })).content).toBe(
      FAKE_REX_RESULT_TEXT,
    );

    // The block methods the adapter calls by full name reach the same answers.
    await expect(
      port.blockMethod({ session_id: sessionId, block_id: blockId, method: "com.superlogical.terminal.process" }),
    ).resolves.toMatchObject({ last_exit: { exit_code: 0 } });
    await expect(
      port.blockMethod({ session_id: sessionId, block_id: blockId, method: "com.superlogical.terminal.nope" }),
    ).rejects.toMatchObject({ rexCode: "method_not_found" });
  });

  it("holds the blocked step's block working until the release file exists", async () => {
    const directory = tempDir();
    const releaseFile = join(directory, "release-step2");
    const requestId = "argos:run-1:step2:1";
    const port = createFakeRexPort({
      blockStep: "step2",
      releaseFile,
      env: {},
    });
    const session = await port.createSession({ label: "argos" });
    const created = await port.newBlock({
      session_id: session.session_id,
      flavor: "com.superlogical.terminal.shell",
      label: rexBlockLabel({ requestId, runId: "run-1", stepId: "step2", attempt: 1 }),
      idempotency_key: requestId,
      options: { shell: "", command: ["claude"], cwd: "/repo" },
    });
    const blockId = created.block_id as string;

    // Every poll stays `working` while the release file is absent.
    for (let poll = 0; poll < 4; poll += 1) {
      const status = await port.programStatus(session.session_id, blockId);
      expect(status.records[0]?.state).toBe("working");
      expect((await port.process(session.session_id, blockId)).last_exit).toBeNull();
    }

    writeFileSync(releaseFile, "released\n", "utf8");
    const released = await port.programStatus(session.session_id, blockId);
    expect(released.records[0]?.state).toBe("done");
    expect((await port.process(session.session_id, blockId)).last_exit).toEqual({
      exit_code: 0,
      error: null,
    });
  });

  it("records a fallback write, closes the block once, and never destroys a session it adopted", async () => {
    const port = createFakeRexPort();
    const { sessionId, blockId } = await launchOne(port);

    const typed = "typed by the adapter";
    await expect(port.write(sessionId, blockId, typed)).resolves.toEqual({
      bytes_written: typed.length,
    });
    expect(port.writes).toEqual([{ session_id: sessionId, block_id: blockId, data: typed }]);

    await expect(port.closeBlock(sessionId, blockId)).resolves.toEqual({
      block_id: blockId,
      revision: 1,
    });
    expect(port.closes).toEqual([{ session_id: sessionId, block_id: blockId }]);
    // A closed block is gone: the next poll is `not_found`, which is the adapter's handover path.
    await expect(port.programStatus(sessionId, blockId)).rejects.toMatchObject({
      rexCode: "not_found",
    });

    // The fake only accepts a destroy for a session it still holds, and the adapter never sends one.
    await port.destroySession(sessionId);
    expect(port.sessions()).toEqual([]);
    await expect(port.programStatus(sessionId, blockId)).rejects.toMatchObject({
      rexCode: "session_not_found",
    });
  });

  it("adopts its own block after a restart, from the snapshot plus the creation ledger", async () => {
    const directory = tempDir();
    const first = createFakeRexPort({ statePath: directory });
    const { sessionId, blockId } = await launchOne(first);
    // A settled block is not re-run after a restart: the snapshot is the authority for its state.
    await first.programStatus(sessionId, blockId);
    await first.programStatus(sessionId, blockId);

    expect(readLaunches(directory)).toEqual([
      {
        blockId,
        sessionId,
        label: LABEL,
        requestId: REQUEST_ID,
        at: expect.any(Number) as number,
        pid: process.pid,
      },
    ]);

    // A second lifetime over the same directory: the scan finds the block and the settled state.
    const second = createFakeRexPort({ statePath: directory });
    expect(await second.listSessions()).toEqual([{ session_id: sessionId, label: "argos" }]);
    expect((await second.listBlocks(sessionId)).map((block) => block.label)).toEqual([LABEL]);
    expect((await second.programStatus(sessionId, blockId)).records[0]?.state).toBe("done");
    // Re-adopting never creates: the ledger still names exactly one creation.
    expect(readLaunches(directory)).toHaveLength(1);

    // A block created after the restart gets the next id, so no two blocks can share one.
    const created = await second.newBlock({
      session_id: sessionId,
      flavor: "com.superlogical.terminal.shell",
      label: "argos-run-1-step2-1-ffffffffffff",
      idempotency_key: "argos:run-1:step2:1",
      options: { shell: "", command: ["claude"] },
    });
    expect(created.block_id).toBe("block-2");
    expect(readLaunches(directory)).toHaveLength(2);
  });

  it("rebuilds a creation the ledger recorded before the snapshot was rewritten", async () => {
    const directory = tempDir();
    const port = createFakeRexPort({ statePath: directory });
    const { sessionId, blockId } = await launchOne(port);
    expect(existsSync(join(directory, FAKE_REX_STATE_FILE))).toBe(true);
    // The crash window: the ledger line survived, the snapshot did not.
    rmSync(join(directory, FAKE_REX_STATE_FILE));

    // A generous poll budget, so "still live" and "already settled" cannot be confused.
    const restarted = createFakeRexPort({ statePath: directory, completeAfterPolls: 5 });
    const blocks = await restarted.listBlocks(sessionId);
    expect(blocks.map((block) => block.block_id)).toEqual([blockId]);
    expect((await restarted.programStatus(sessionId, blockId)).records[0]?.state).toBe("working");
  });

  it("reads its block/release knobs from the environment and writes nothing without a state path", async () => {
    const directory = tempDir();
    const releaseFile = join(directory, "release-step1");
    // The knobs `argos serve` passes through, plus a state directory the fake is *not* given: an
    // in-memory port must write nothing, even when the environment names one.
    const port = createFakeRexPort({
      env: {
        ARGOS_FAKE_REX_BLOCK_STEP: "step1",
        ARGOS_FAKE_REX_RELEASE_FILE: releaseFile,
        ARGOS_FAKE_REX_DIR: directory,
      },
    });
    const { sessionId, blockId } = await launchOne(port);
    for (let poll = 0; poll < 3; poll += 1) {
      expect((await port.programStatus(sessionId, blockId)).records[0]?.state).toBe("working");
    }
    writeFileSync(releaseFile, "released\n", "utf8");
    expect((await port.programStatus(sessionId, blockId)).records[0]?.state).toBe("done");

    // Only the release file this test wrote exists: no snapshot, no ledger, no directory.
    expect(readdirSync(directory)).toEqual(["release-step1"]);
    expect(existsSync(join(directory, FAKE_REX_STATE_FILE))).toBe(false);
    expect(existsSync(join(directory, FAKE_REX_LAUNCHES_FILE))).toBe(false);
  });
});
