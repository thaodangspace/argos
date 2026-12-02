/**
 * The deterministic fake {@link RexPort} behind the test-only `ARGOS_FAKE_EXECUTOR=rex` (Phase 6).
 *
 * It is the rex counterpart of `src/hc/fake.ts`, and it exists for the same reason: `argos serve`
 * cannot import from `packages/core/test/`, so the production-side test-only fake lives in `src/`
 * while `test/fakes/rex.ts` stays the richer unit-test fake the adapter suites drive by hand. No
 * socket is ever opened, no session ever reaches a real Rex server, and **no program is ever
 * spawned**: the `command` an agent definition names is stored and never executed. A created block
 * "runs" it, is reported `working` once, then `done` with `last_exit.exit_code = 0` on the next
 * poll.
 *
 * Two modes, exactly like the Paseo and hc fakes:
 *
 * - **In-memory** (default, `createFakeRexPort()`): nothing is written.
 * - **File-backed** (`statePath` set; `argos serve` passes `$ARGOS_HOME` or `ARGOS_FAKE_REX_DIR`):
 *   sessions, blocks, their labels, and their state are persisted as `fake-rex.json`, and every
 *   creation is appended to `fake-rex-launches.jsonl`. That is what lets a `SIGKILL`ed `argos serve`
 *   restart and adopt the block it created in its previous lifetime — the adapter's label scan runs
 *   before every create and finds it here — instead of launching a second terminal. The JSONL ledger
 *   is the append-only creation evidence (the E2E counts it); the JSON file is the atomically
 *   rewritten readable snapshot, and the authority for a block's *state*, so a block that already
 *   finished is not re-run after a restart.
 *
 * Test-only environment knobs (read by `argos serve`, never by production code paths):
 *
 * - `ARGOS_FAKE_EXECUTOR=rex` — select this fake instead of a real Rex server.
 * - `ARGOS_FAKE_REX_DIR` — state directory; defaults to `$ARGOS_HOME`.
 * - `ARGOS_FAKE_REX_BLOCK_STEP=<stepId>` — that step's block reports `working` until the release
 *   file exists. Used to hold a run mid-step for the kill/restart scenario. The step id is read from
 *   the block's `idempotency_key` (`argos:<runId>:<stepId>:<attempt>`, which the adapter always
 *   sends), falling back to the middle of the label, because Rex has no label map.
 * - `ARGOS_FAKE_REX_RELEASE_FILE=<path>` — the file whose appearance releases the blocked step
 *   (checked on every status poll; the E2E playbook polls every 50 ms).
 *
 * What it answers is the part of Rex the adapter actually calls: the hello/server handshake (with an
 * `api_revision` inside the range Argos was built for, so the startup probe accepts it), one reused
 * `argos` session, detached labelled blocks, `program_status`/`process`, `format`, `write`,
 * `block.close`, and `session.destroy`.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  REX_API_REVISION_MAX,
  REX_API_REVISION_MIN,
  REX_BLOCK_METHODS,
  REX_PROTOCOL,
  REX_TERMINAL_CREATOR,
  REX_TERMINAL_FLAVOR,
  RexCallError,
  type RexBlock,
  type RexBlockMethodInput,
  type RexCloseBlockResult,
  type RexCreateSessionInput,
  type RexFormat,
  type RexFormatInput,
  type RexHello,
  type RexNewBlockInput,
  type RexNewBlockResult,
  type RexPort,
  type RexProcess,
  type RexProcessInfo,
  type RexProgramStatus,
  type RexServerStatus,
  type RexServerVersion,
  type RexSession,
  type RexSessionAttach,
  type RexSessionCreated,
  type RexWriteResult,
} from "./port.js";

/** File names inside the state directory; exported so tests can assert the layout. */
export const FAKE_REX_STATE_FILE = "fake-rex.json";
export const FAKE_REX_LAUNCHES_FILE = "fake-rex-launches.jsonl";

/** The build the fake server reports (a preview build, never a real release). */
export const FAKE_REX_VERSION = "0.1.0-preview.25-fake";

/**
 * The `api_revision` the fake negotiates: the newest revision this adapter was built for, so the
 * startup probe's range check passes for the same reason a real preview.25 server's does.
 */
export const FAKE_REX_API_REVISION = REX_API_REVISION_MAX;

/**
 * The screen text every fake block ends with. It is a bare JSON object, so a playbook that declares
 * `outputs: {summary}` / `outcomes: [success, …]` settles those outputs through the same fenced-JSON
 * fallback a real Rex run uses; a playbook with no declared outputs never reads it.
 */
export const FAKE_REX_RESULT_TEXT = '{"summary":"fake rex step","outcome":"success"}';

/** The fake server's identity, reported by `server.status`. */
const FAKE_INSTANCE_ID = "fake-rex";

export interface FakeRexPortOptions {
  /** Persist sessions, blocks, and the creation ledger in this directory (the E2E restart proof). */
  readonly statePath?: string;
  /** Environment used for the block/release knobs; default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Blocked step id override (default `ARGOS_FAKE_REX_BLOCK_STEP`). */
  readonly blockStep?: string;
  /** Release file override (default `ARGOS_FAKE_REX_RELEASE_FILE`). */
  readonly releaseFile?: string;
  /**
   * Finish a created block on this poll (default `1`): the first `program_status` after creation
   * reports the program `done`. `0`/a negative value parks it forever, which models a program that
   * never reports status.
   */
  readonly completeAfterPolls?: number;
  /** Build the fake server reports; default {@link FAKE_REX_VERSION}. */
  readonly version?: string;
  /** The `api_revision` the fake negotiates; default {@link FAKE_REX_API_REVISION}. */
  readonly apiRevision?: number;
}

/** One `session.new_block` the fake accepted, as persisted in the append-only creation ledger. */
export interface FakeRexLaunch {
  /** The block id the fake handed back (`block-<n>`). */
  readonly blockId: string;
  readonly sessionId: string;
  /** The one adoption key Rex offers (FR14). */
  readonly label: string;
  /** The call's `idempotency_key`, normally the attempt's request id (`argos:<runId>:<step>:<n>`). */
  readonly requestId: string;
  readonly at: number;
  /** The `argos serve` process that created the block (proves the cross-lifetime ledger). */
  readonly pid: number;
}

/**
 * The fake's persisted block shape: what `listBlocks`/`program_status`/`process`/`format` answer
 * from. The prompt text is deliberately **not** stored — only whether the creation carried one, so
 * the fake can model "the program already has its prompt" without duplicating a secret on disk.
 */
interface StoredBlock {
  block_id: string;
  session_id: string;
  label: string;
  /** The `idempotency_key`; `""` when the caller sent none. It is also the blocked-step source. */
  requestId: string;
  shell: string;
  command: string[];
  cwd: string;
  /** True when `options.initial_input` was present (the prompt arrived with the creation). */
  delivered: boolean;
  /** The root `program_status` word (`working` until the block settles). */
  state: string;
  exitCode: number | null;
  exitError: string | null;
  screen: string;
  created_ms: number;
}

interface StoredSession {
  session_id: string;
  label: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Read one persisted session, or `undefined` when the row is not a session. */
function toStoredSession(value: unknown): StoredSession | undefined {
  if (!isRecord(value)) return undefined;
  const sessionId = value["session_id"];
  const label = value["label"];
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  if (typeof label !== "string") return undefined;
  return { session_id: sessionId, label };
}

/** Read one persisted block, or `undefined` when the row is not a block. */
function toStoredBlock(value: unknown): StoredBlock | undefined {
  if (!isRecord(value)) return undefined;
  const blockId = value["block_id"];
  const sessionId = value["session_id"];
  const label = value["label"];
  if (typeof blockId !== "string" || blockId.length === 0) return undefined;
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  if (typeof label !== "string") return undefined;
  return {
    block_id: blockId,
    session_id: sessionId,
    label,
    requestId: typeof value["requestId"] === "string" ? value["requestId"] : "",
    shell: typeof value["shell"] === "string" ? value["shell"] : "",
    command: stringList(value["command"]),
    cwd: typeof value["cwd"] === "string" ? value["cwd"] : "",
    delivered: value["delivered"] === true,
    state: typeof value["state"] === "string" ? value["state"] : "working",
    exitCode: nullableNumber(value["exitCode"]),
    exitError: nullableString(value["exitError"]),
    screen: typeof value["screen"] === "string" ? value["screen"] : "",
    created_ms: numberOr(value["created_ms"], 0),
  };
}

/** Read every valid line of an append-only JSONL ledger (a torn tail line is ignored). */
function readLaunches(file: string): FakeRexLaunch[] {
  if (!existsSync(file)) return [];
  const launches: FakeRexLaunch[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const text = line.trim();
    if (text === "") continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) continue;
      const { blockId, sessionId, label, requestId, at, pid } = parsed;
      if (
        typeof blockId === "string" &&
        typeof sessionId === "string" &&
        typeof label === "string" &&
        typeof requestId === "string" &&
        typeof at === "number" &&
        typeof pid === "number"
      ) {
        launches.push({ blockId, sessionId, label, requestId, at, pid });
      }
    } catch {
      // A kill during an append can leave a partial final line; the next write rewrites the state.
    }
  }
  return launches;
}

/** Rebuild a live block from one ledger creation (a crash between the append and the rewrite). */
function launchToStored(launch: FakeRexLaunch): StoredBlock {
  return {
    block_id: launch.blockId,
    session_id: launch.sessionId,
    label: launch.label,
    requestId: launch.requestId,
    shell: "",
    command: [],
    cwd: "",
    delivered: true,
    state: "working",
    exitCode: null,
    exitError: null,
    screen: "",
    created_ms: launch.at,
  };
}

interface FileState {
  load(): {
    sessions: StoredSession[];
    blocks: StoredBlock[];
    nextSession: number;
    nextBlock: number;
  };
  append(launch: FakeRexLaunch): void;
  save(state: {
    sessions: readonly StoredSession[];
    blocks: readonly StoredBlock[];
    nextSession: number;
    nextBlock: number;
  }): void;
}

/**
 * The file-backed registry. The JSONL ledger is append-only (it survives a `SIGKILL` and is the
 * creation evidence); `fake-rex.json` is rewritten atomically and holds the sessions and the blocks.
 */
function createFileState(directory: string): FileState {
  const stateFile = join(directory, FAKE_REX_STATE_FILE);
  const launchesFile = join(directory, FAKE_REX_LAUNCHES_FILE);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  return {
    load() {
      let nextSession = 1;
      let nextBlock = 1;
      const sessions: StoredSession[] = [];
      const blocks: StoredBlock[] = [];
      if (existsSync(stateFile)) {
        try {
          const parsed: unknown = JSON.parse(readFileSync(stateFile, "utf8"));
          if (isRecord(parsed)) {
            for (const row of Array.isArray(parsed["sessions"]) ? parsed["sessions"] : []) {
              const session = toStoredSession(row);
              if (session !== undefined) sessions.push(session);
            }
            for (const row of Array.isArray(parsed["blocks"]) ? parsed["blocks"] : []) {
              const block = toStoredBlock(row);
              if (block !== undefined) blocks.push(block);
            }
            nextSession = Math.max(nextSession, numberOr(parsed["nextSession"], 1));
            nextBlock = Math.max(nextBlock, numberOr(parsed["nextBlock"], 1));
          }
        } catch {
          // A corrupt snapshot is not fatal: the ledger below still names every creation.
        }
      }
      const knownBlocks = new Set(blocks.map((block) => block.block_id));
      const knownSessions = new Set(sessions.map((session) => session.session_id));
      for (const launch of readLaunches(launchesFile)) {
        if (!knownSessions.has(launch.sessionId)) {
          // The session's own creation is not in the ledger; recreate it without a label so the
          // adapter re-adopts or re-creates `argos` exactly as it would against a restarted server.
          sessions.push({ session_id: launch.sessionId, label: "" });
          knownSessions.add(launch.sessionId);
        }
        if (knownBlocks.has(launch.blockId)) continue;
        // A crash between the ledger append and the snapshot rewrite: adopt the creation as live.
        blocks.push(launchToStored(launch));
        knownBlocks.add(launch.blockId);
      }
      for (const session of sessions) {
        const numeric = Number.parseInt(session.session_id.replace(/^session-/, ""), 10);
        if (Number.isInteger(numeric) && numeric >= nextSession) nextSession = numeric + 1;
      }
      for (const block of blocks) {
        const numeric = Number.parseInt(block.block_id.replace(/^block-/, ""), 10);
        if (Number.isInteger(numeric) && numeric >= nextBlock) nextBlock = numeric + 1;
      }
      return { sessions, blocks, nextSession, nextBlock };
    },

    append(launch: FakeRexLaunch) {
      appendFileSync(launchesFile, `${JSON.stringify(launch)}\n`, { mode: 0o600 });
    },

    save(state) {
      const temporary = `${stateFile}.${process.pid}.tmp`;
      writeFileSync(
        temporary,
        `${JSON.stringify(
          {
            version: 1,
            nextSession: state.nextSession,
            nextBlock: state.nextBlock,
            sessions: state.sessions,
            blocks: state.blocks,
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
      renameSync(temporary, stateFile);
    },
  };
}

/** The step id a block belongs to: the request id's third segment, else the label's third one. */
function stepOf(block: StoredBlock): string | undefined {
  const fromRequest = block.requestId.split(":");
  if (fromRequest.length >= 3 && fromRequest[0] === "argos") return fromRequest[2];
  const fromLabel = block.label.split("-");
  return fromLabel.length >= 3 ? fromLabel[2] : undefined;
}

function toBlock(stored: StoredBlock): RexBlock {
  return {
    block_id: stored.block_id,
    label: stored.label,
    creator_name: REX_TERMINAL_CREATOR,
    flavor: REX_TERMINAL_FLAVOR,
    host_id: null,
    placement: "detached",
    window_id: null,
    owner: null,
  };
}

function foregroundOf(stored: StoredBlock): RexProcessInfo {
  const numeric = Number.parseInt(stored.block_id.replace(/^block-/, ""), 10);
  const program = stored.command[0] ?? "terminal";
  return {
    pid: Number.isInteger(numeric) ? 5000 + numeric : 5000,
    user_id: 501,
    user: null,
    name: program,
    path: null,
    script: null,
    cwd: stored.cwd.length === 0 ? null : stored.cwd,
    argv0: stored.command[0] ?? null,
  };
}

/** One block as the fake holds it, with the creation options a test wants to pin. */
export interface FakeRexBlockView {
  readonly block_id: string;
  readonly label: string;
  /** The `idempotency_key` the creation carried (the attempt's request id). */
  readonly requestId: string;
  /** `options.shell`, which the adapter always sends as the empty string (FR13). */
  readonly shell: string;
  /** `options.command`, the agent definition's argv. */
  readonly command: readonly string[];
  readonly cwd: string;
}

/**
 * The fake port plus the counters a test needs (the production code only ever sees {@link RexPort}).
 * Every array is a live view, so a test can assert "exactly one write / one close".
 */
export interface FakeRex extends RexPort {
  /** Every `…terminal.write` that arrived, in order (the fallback prompt delivery). */
  readonly writes: readonly {
    readonly session_id: string;
    readonly block_id: string;
    readonly data: string;
  }[];
  /** Every `block.close`, in order (one per settled attempt). */
  readonly closes: readonly { readonly session_id: string; readonly block_id: string }[];
  /** Every session the fake holds, in creation order. */
  sessions(): readonly RexSession[];
  /** Every block the fake holds, in creation order, with the options it was created with. */
  blocks(): readonly FakeRexBlockView[];
}

/**
 * Build the deterministic port. In-memory unless `statePath` is given, in which case sessions,
 * blocks, labels, and the creation ledger survive the process (a restart adopts, never duplicates).
 */
export function createFakeRexPort(options: FakeRexPortOptions = {}): FakeRex {
  const env = options.env ?? process.env;
  const blockStep = options.blockStep ?? env["ARGOS_FAKE_REX_BLOCK_STEP"];
  const releaseFile = options.releaseFile ?? env["ARGOS_FAKE_REX_RELEASE_FILE"];
  const completeAfterPolls = options.completeAfterPolls ?? 1;
  const version = options.version ?? FAKE_REX_VERSION;
  const apiRevision = options.apiRevision ?? FAKE_REX_API_REVISION;
  const store = options.statePath === undefined ? undefined : createFileState(options.statePath);

  const sessions = new Map<string, StoredSession>();
  const blocks = new Map<string, StoredBlock>();
  const polls = new Map<string, number>();
  const writes: { session_id: string; block_id: string; data: string }[] = [];
  const closes: { session_id: string; block_id: string }[] = [];
  let nextSession = 1;
  let nextBlock = 1;
  let loaded = false;

  const load = (): void => {
    if (loaded) return;
    loaded = true;
    if (store === undefined) return;
    const persisted = store.load();
    for (const session of persisted.sessions) sessions.set(session.session_id, session);
    for (const block of persisted.blocks) blocks.set(block.block_id, block);
    nextSession = Math.max(nextSession, persisted.nextSession);
    nextBlock = Math.max(nextBlock, persisted.nextBlock);
  };

  const persist = (): void => {
    if (store === undefined) return;
    store.save({
      sessions: [...sessions.values()],
      blocks: [...blocks.values()],
      nextSession,
      nextBlock,
    });
  };

  const requireSession = (sessionId: string, method: string): StoredSession => {
    load();
    const session = sessions.get(sessionId);
    if (session === undefined) throw new RexCallError("session_not_found", method);
    return session;
  };

  const requireBlock = (sessionId: string, blockId: string, method: string): StoredBlock => {
    requireSession(sessionId, method);
    const block = blocks.get(blockId);
    if (block === undefined) throw new RexCallError("not_found", method);
    return block;
  };

  /** Test-only hold: that step's block reports `working` until the release file appears. */
  const held = (block: StoredBlock): boolean => {
    if (blockStep === undefined || blockStep.length === 0) return false;
    if (stepOf(block) !== blockStep) return false;
    return releaseFile === undefined || !existsSync(releaseFile);
  };

  /**
   * The status poll (FR16): a created block is `working` on its first poll and `done` with exit
   * code `0` on the next one, unless the block/release knobs hold it. Reported through the root
   * record plus `last_exit`, exactly the two fields the adapter settles on.
   */
  const settle = (block: StoredBlock): void => {
    if (block.exitCode !== null) return;
    if (held(block)) return;
    const count = (polls.get(block.block_id) ?? 0) + 1;
    if (count < completeAfterPolls) {
      polls.set(block.block_id, count);
      return;
    }
    block.state = "done";
    block.exitCode = 0;
    block.exitError = null;
    // The screen a declared-outputs step reads at settle (FR17).
    block.screen = FAKE_REX_RESULT_TEXT;
    persist();
  };

  const createBlock = (sessionId: string, input: RexNewBlockInput): StoredBlock => {
    load();
    const blockId = `block-${nextBlock}`;
    nextBlock += 1;
    const at = Date.now();
    const blockOptions = input.options ?? {};
    const block: StoredBlock = {
      block_id: blockId,
      session_id: sessionId,
      label: input.label ?? "",
      requestId: input.idempotency_key ?? "",
      shell: blockOptions.shell ?? "",
      command: [...(blockOptions.command ?? [])],
      cwd: blockOptions.cwd ?? "",
      delivered: blockOptions.initial_input !== undefined,
      state: "working",
      exitCode: null,
      exitError: null,
      screen: "",
      created_ms: at,
    };
    const launch: FakeRexLaunch = {
      blockId,
      sessionId,
      label: block.label,
      requestId: block.requestId,
      at,
      pid: process.pid,
    };
    // Append first (the crash-proof creation evidence), then rewrite the readable snapshot.
    store?.append(launch);
    blocks.set(blockId, block);
    persist();
    return block;
  };

  const port: FakeRex = {
    writes,
    closes,

    sessions(): readonly RexSession[] {
      load();
      return [...sessions.values()].map((session) => ({ ...session }));
    },

    blocks(): readonly FakeRexBlockView[] {
      load();
      return [...blocks.values()].map((block) => ({
        block_id: block.block_id,
        label: block.label,
        requestId: block.requestId,
        shell: block.shell,
        command: [...block.command],
        cwd: block.cwd,
      }));
    },

    async hello(): Promise<RexHello> {
      return {
        protocol: REX_PROTOCOL,
        api_revision: apiRevision,
        api_server_revision: apiRevision,
        limits: { max_message_bytes: 1024 * 1024 },
        client: { id: "fake-client", resumed: false },
      };
    },

    async serverVersion(): Promise<RexServerVersion> {
      return {
        rex_version: version,
        platform: process.platform,
        commit: null,
        built_at: null,
        dirty: false,
        api_revision: apiRevision,
        api_min_revision: REX_API_REVISION_MIN,
      };
    },

    async serverStatus(): Promise<RexServerStatus> {
      load();
      return {
        pid: process.pid,
        instance_id: FAKE_INSTANCE_ID,
        host_id: null,
        started_at: null,
        session_count: sessions.size,
        api_revision: apiRevision,
      };
    },

    async listSessions(): Promise<RexSession[]> {
      load();
      return [...sessions.values()].map((session) => ({ ...session }));
    },

    async createSession(input: RexCreateSessionInput = {}): Promise<RexSessionCreated> {
      load();
      const sessionId = `session-${nextSession}`;
      nextSession += 1;
      sessions.set(sessionId, { session_id: sessionId, label: input.label ?? "session" });
      persist();
      return { session_id: sessionId };
    },

    async attach(sessionId: string): Promise<RexSessionAttach> {
      const session = requireSession(sessionId, "session.attach");
      return { client_id: "fake-client", label: session.label, revision: 1 };
    },

    async listBlocks(sessionId: string): Promise<RexBlock[]> {
      requireSession(sessionId, "session.list_blocks");
      return [...blocks.values()]
        .filter((block) => block.session_id === sessionId)
        .map((block) => toBlock(block));
    },

    async newBlock(input: RexNewBlockInput): Promise<RexNewBlockResult> {
      requireSession(input.session_id, "session.new_block");
      const block = createBlock(input.session_id, input);
      return { block_id: block.block_id, revision: 1 };
    },

    async blockMethod<T = unknown>(input: RexBlockMethodInput): Promise<T> {
      switch (input.method) {
        case REX_BLOCK_METHODS.programStatus:
          return (await port.programStatus(input.session_id, input.block_id)) as T;
        case REX_BLOCK_METHODS.process:
          return (await port.process(input.session_id, input.block_id)) as T;
        case REX_BLOCK_METHODS.format:
          return (await port.format(
            input.session_id,
            input.block_id,
            (input.args ?? {}) as RexFormatInput,
          )) as T;
        case REX_BLOCK_METHODS.write:
          return (await port.write(
            input.session_id,
            input.block_id,
            String((input.args ?? {})["data"] ?? ""),
          )) as T;
        default:
          throw new RexCallError("method_not_found", input.method);
      }
    },

    async programStatus(sessionId: string, blockId: string): Promise<RexProgramStatus> {
      const block = requireBlock(sessionId, blockId, "program_status");
      settle(block);
      return {
        records: [
          {
            id: null,
            state: block.state,
            kind: block.state === "blocked" ? "question" : null,
            progress: null,
            app: null,
            effective_app: null,
            title: null,
            msg: block.state === "blocked" ? "fake rex program is blocked" : null,
            updated_at: new Date(block.created_ms).toISOString(),
          },
        ],
      };
    },

    async process(sessionId: string, blockId: string): Promise<RexProcess> {
      const block = requireBlock(sessionId, blockId, "process");
      return {
        last_exit:
          block.exitCode === null
            ? null
            : { exit_code: block.exitCode, error: block.exitError },
        foreground: block.exitCode === null ? foregroundOf(block) : null,
      };
    },

    async format(
      sessionId: string,
      blockId: string,
      _input: RexFormatInput = {},
    ): Promise<RexFormat> {
      const block = requireBlock(sessionId, blockId, "format");
      return { content: block.screen, id: null, total: null, eof: true };
    },

    async write(sessionId: string, blockId: string, data: string): Promise<RexWriteResult> {
      const block = requireBlock(sessionId, blockId, "write");
      writes.push({ session_id: sessionId, block_id: blockId, data });
      block.delivered = true;
      persist();
      return { bytes_written: data.length };
    },

    async closeBlock(sessionId: string, blockId: string): Promise<RexCloseBlockResult> {
      const block = requireBlock(sessionId, blockId, "block.close");
      closes.push({ session_id: sessionId, block_id: blockId });
      blocks.delete(block.block_id);
      polls.delete(block.block_id);
      persist();
      return { block_id: blockId, revision: 1 };
    },

    async destroySession(sessionId: string): Promise<void> {
      requireSession(sessionId, "session.destroy");
      sessions.delete(sessionId);
      for (const block of [...blocks.values()]) {
        if (block.session_id !== sessionId) continue;
        blocks.delete(block.block_id);
        polls.delete(block.block_id);
      }
      persist();
    },
  };
  return port;
}
