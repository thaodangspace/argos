/**
 * In-memory `RexPort` for the `rex` adapter tests (Phase 2–6).
 *
 * It models only what the adapter may rely on: sessions (id + label), detached blocks (label,
 * creation options, the program's own status records, `last_exit`, the screen), and the session
 * scan adoption needs. No socket, no timers, no retries — every transition is an explicit test
 * call, so a test can assert exact call counts (one `newBlock` per attempt, exactly two status
 * calls per poll, one `closeBlock` per settle).
 *
 * The three facts that make the adapter's crash story testable are modelled exactly:
 * `session.new_block` records its payload (so a test can pin `options.shell`, `options.exit`,
 * `options.command`, the label, and the idempotency key); `blocksFor*`/`labels` let a test seed a
 * block that an earlier lifetime created (adoption must find it and create nothing); and
 * `forgetBlock()` removes a block without recording a `block.close`, which is how a "lost block" —
 * the handover path (FR18) — is simulated. `forgetSession()` is the other loss: later calls answer
 * `session_not_found`, which is the session-reuse path, never the handover one.
 *
 * Prompt delivery (FR11) is modelled by two per-block facts: `delivered` (true when the creation
 * carried `initial_input`, or a `…terminal.write` arrived) and `turn` (how many times the program's
 * report left `working`). Seeding a block with no `initial_input` and a `delivered` of `false` is
 * exactly "the block exists but the program never received text", which is the only way a test can
 * reach the adapter's fallback write; a `reportStatus(id, {state: "idle"})` then models the boot
 * report that gates it.
 *
 * A window is never created: {@link FakeRexPort.windows} exists so a test can assert it stays
 * empty (Argos only ever creates detached blocks, FR13).
 */

import {
  REX_TERMINAL_CREATOR,
  RexCallError,
  RexTransportError,
  type RexBlock,
  type RexBlockMethodInput,
  type RexBlockOptions,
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
  type RexProgramStatusRecord,
  type RexServerStatus,
  type RexServerVersion,
  type RexSession,
  type RexSessionAttach,
  type RexSessionCreated,
  type RexWriteResult,
} from "../../src/rex/port.js";

/** The wire method names, so an injected failure names the call it belongs to. */
export type FakeRexMethod =
  | "hello"
  | "server.version"
  | "server.status"
  | "session.list"
  | "session.create"
  | "session.attach"
  | "session.list_blocks"
  | "session.new_block"
  | "session.destroy"
  | "block.close"
  | "program_status"
  | "process"
  | "format"
  | "write";

export interface FakeRexOptions {
  /** Session labels that already exist, in order (the first is created before the test runs). */
  readonly sessionLabels?: readonly string[];
  /** Every call throws `RexTransportError` (settable later through `unreachable`). */
  readonly unreachable?: boolean;
  /** Server build, reported by `hello`/`server.version`. */
  readonly version?: string;
  /** The `api_revision` the fake speaks; default 24 (the verified one). */
  readonly apiRevision?: number;
  /** Status word a program reports while nothing else is set (`null` = never reports). */
  readonly initialStatus?: string | null;
  /** Message a `blocked` status carries (FR16 detail). */
  readonly blockedMessage?: string | null;
  /** Deterministic clock for `updated_at`. */
  readonly now?: () => number;
}

/** One stored block, with everything the fake needs to answer the four block methods. */
export interface FakeRexBlock {
  readonly block_id: string;
  readonly session_id: string;
  readonly label: string;
  readonly options: RexBlockOptions;
  readonly created_ms: number;
  records: RexProgramStatusRecord[];
  last_exit: { readonly exit_code: number; readonly error: string | null } | null;
  screen: string;
  closed: boolean;
  /** FR11: true once the block's program has the prompt (`initial_input`, or a `write`). */
  delivered: boolean;
  /** FR16-ish: how many times the program's report left `working` (the `hc` fake's counter). */
  turn: number;
}

function cloneOptions(options: RexBlockOptions | undefined): RexBlockOptions {
  return options === undefined ? {} : { ...options };
}

export class FakeRexPort implements RexPort {
  readonly version: string;
  readonly apiRevision: number;
  /** Settable at any time: every following call fails as an unreachable server. */
  unreachable: boolean;
  /** Every accepted `session.new_block`, in order (the creation ledger: one per attempt). */
  readonly newBlocks: RexNewBlockInput[] = [];
  /** Every `session.new_block` label, including calls that failed. */
  readonly newBlockLabels: string[] = [];
  /** Every `block.close`, in order (one per settled attempt). */
  readonly closes: { readonly session_id: string; readonly block_id: string }[] = [];
  /** Every `session.destroy` (a session Argos did not create must never appear here). */
  readonly destroyed: string[] = [];
  /** Every `format` call (the settle read: exactly one per declared-outputs attempt). */
  readonly formats: { readonly session_id: string; readonly block_id: string; readonly input?: RexFormatInput }[] = [];
  readonly writes: { readonly session_id: string; readonly block_id: string; readonly data: string }[] = [];
  /** Every `session.attach` / `session.list_blocks` (the adoption scan's two calls). */
  readonly attaches: string[] = [];
  readonly listBlocksCalls: string[] = [];
  readonly createdSessions: RexCreateSessionInput[] = [];
  /** Always empty: Argos creates detached blocks, never a window (FR13). */
  readonly windows: never[] = [];
  helloCalls = 0;
  programStatusCalls = 0;
  processCalls = 0;
  listSessionsCalls = 0;

  readonly #sessions = new Map<string, RexSession>();
  readonly #blocks = new Map<string, FakeRexBlock>();
  readonly #failures = new Map<FakeRexMethod, string[]>();
  readonly #initialStatus: string | null;
  readonly #blockedMessage: string | null;
  readonly #now: () => number;
  #nextSession = 1;
  #nextBlock = 1;
  #revision = 1;

  constructor(options: FakeRexOptions = {}) {
    this.version = options.version ?? "0.1.0-preview.25";
    this.apiRevision = options.apiRevision ?? 24;
    this.unreachable = options.unreachable ?? false;
    this.#initialStatus = options.initialStatus === undefined ? "working" : options.initialStatus;
    this.#blockedMessage = options.blockedMessage ?? null;
    this.#now = options.now ?? (() => 1_700_000_000_000);
    for (const label of options.sessionLabels ?? []) this.seedSession({ label });
  }

  // ---------------------------------------------------------------- test controls

  /** A session the server already has (an earlier lifetime's, or an operator's). */
  seedSession(input: { readonly label: string; readonly session_id?: string }): string {
    const sessionId = input.session_id ?? `session-${this.#nextSession}`;
    this.#nextSession += 1;
    this.#sessions.set(sessionId, { session_id: sessionId, label: input.label });
    return sessionId;
  }

  /** A block an earlier lifetime created (adoption must find this and create nothing). */
  seedBlock(input: {
    readonly label: string;
    readonly session_id?: string;
    readonly options?: RexBlockOptions;
    readonly state?: string;
    readonly screen?: string;
    readonly exitCode?: number;
  }): string {
    const sessionId = input.session_id ?? [...this.#sessions.keys()][0];
    if (sessionId === undefined) throw new Error("seedBlock needs a session");
    const block = this.#createBlock(sessionId, {
      label: input.label,
      options: input.options ?? {},
      status: input.state === undefined ? this.#initialStatus : input.state,
    });
    if (input.screen !== undefined) block.screen = input.screen;
    if (input.exitCode !== undefined) {
      this.exitBlock(block.block_id, { exitCode: input.exitCode });
    }
    return block.block_id;
  }

  /** Report a status word, as the program would through OSC 7501 (`id: null` is the root). */
  reportStatus(
    blockId: string,
    input: {
      readonly state: string;
      readonly msg?: string;
      readonly title?: string;
      readonly kind?: string;
      readonly progress?: number;
      readonly id?: string | null;
    },
  ): void {
    const block = this.#requireBlock(blockId);
    const previous = this.#rootStateOf(block);
    const record: RexProgramStatusRecord = {
      id: input.id ?? null,
      state: input.state,
      kind: input.kind ?? null,
      progress: input.progress ?? null,
      app: null,
      effective_app: null,
      title: input.title ?? null,
      msg: input.msg ?? null,
      updated_at: new Date(this.#now()).toISOString(),
    };
    block.records = [...block.records.filter((candidate) => candidate.id !== record.id), record];
    // The root report turning away from `working` is one turn (the `hc` fake's rule).
    if (record.id === null && previous === "working" && input.state !== "working") {
      block.turn += 1;
    }
  }

  /** The program exited (Rex' `last_exit`): `exitCode` plus an optional reason string. */
  exitBlock(blockId: string, input: { readonly exitCode: number; readonly error?: string | null }): void {
    const block = this.#requireBlock(blockId);
    block.last_exit = { exit_code: input.exitCode, error: input.error ?? null };
  }

  /** Replace the readable screen (`…terminal.format`). */
  setScreen(blockId: string, text: string): void {
    this.#requireBlock(blockId).screen = text;
  }

  appendScreen(blockId: string, text: string): void {
    this.#requireBlock(blockId).screen += text;
  }

  /** The block disappeared without a `block.close`: later calls answer `not_found` (FR18). */
  forgetBlock(blockId: string): void {
    this.#blocks.delete(blockId);
  }

  /**
   * The session disappeared (Rex restarted, or an operator removed it): every call that names it
   * answers `session_not_found` until the adapter re-creates or re-adopts one.
   */
  forgetSession(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  /** Add a second block carrying an existing block's label (the adoption ambiguity, FR14). */
  duplicateLabel(blockId: string): string {
    const block = this.#requireBlock(blockId);
    return this.#createBlock(block.session_id, {
      label: block.label,
      options: cloneOptions(block.options),
      status: this.#initialStatus,
    }).block_id;
  }

  /** Make the next `times` calls to `method` fail with `code` (an injected Rex error). */
  failNext(method: FakeRexMethod, code: string, times = 1): void {
    const queue = this.#failures.get(method) ?? [];
    for (let index = 0; index < times; index += 1) queue.push(code);
    this.#failures.set(method, queue);
  }

  /** The stored block behind an id, for assertions (`undefined` once it is gone). */
  blockFor(blockId: string): FakeRexBlock | undefined {
    return this.#blocks.get(blockId);
  }

  /** Every stored block, in creation order. */
  blocks(): FakeRexBlock[] {
    return [...this.#blocks.values()];
  }

  /** Every block whose label is exactly this one. */
  blocksForLabel(label: string): FakeRexBlock[] {
    return [...this.#blocks.values()].filter((block) => block.label === label);
  }

  /** Sessions the fake still has. */
  sessions(): RexSession[] {
    return [...this.#sessions.values()];
  }

  // ---------------------------------------------------------------- RexPort

  async hello(): Promise<RexHello> {
    this.helloCalls += 1;
    this.#assertReachable();
    this.#throwInjected("hello");
    return {
      protocol: "rex.control.v1",
      api_revision: this.apiRevision,
      api_server_revision: this.apiRevision,
      limits: { max_message_bytes: 1024 * 1024 },
      client: { id: "fake-client", resumed: false },
    };
  }

  async serverVersion(): Promise<RexServerVersion> {
    this.#assertReachable();
    this.#throwInjected("server.version");
    return {
      rex_version: this.version,
      platform: "fake",
      commit: null,
      built_at: null,
      dirty: false,
      api_revision: this.apiRevision,
      api_min_revision: 1,
    };
  }

  async serverStatus(): Promise<RexServerStatus> {
    this.#assertReachable();
    this.#throwInjected("server.status");
    return {
      pid: 4242,
      instance_id: "fake-instance",
      host_id: null,
      started_at: null,
      session_count: this.#sessions.size,
      api_revision: this.apiRevision,
    };
  }

  async listSessions(): Promise<RexSession[]> {
    this.listSessionsCalls += 1;
    this.#assertReachable();
    this.#throwInjected("session.list");
    return [...this.#sessions.values()].map((session) => ({ ...session }));
  }

  async createSession(input: RexCreateSessionInput = {}): Promise<RexSessionCreated> {
    this.#assertReachable();
    this.#throwInjected("session.create");
    this.createdSessions.push({ ...input });
    return { session_id: this.seedSession({ label: input.label ?? "session" }) };
  }

  async attach(sessionId: string): Promise<RexSessionAttach> {
    this.attaches.push(sessionId);
    this.#assertReachable();
    this.#throwInjected("session.attach");
    const session = this.#requireSession(sessionId);
    return { client_id: "fake-client", label: session.label, revision: this.#revision++ };
  }

  async listBlocks(sessionId: string): Promise<RexBlock[]> {
    this.listBlocksCalls.push(sessionId);
    this.#assertReachable();
    this.#throwInjected("session.list_blocks");
    this.#requireSession(sessionId);
    return [...this.#blocks.values()]
      .filter((block) => block.session_id === sessionId && !block.closed)
      .map((block) => ({
        block_id: block.block_id,
        label: block.label,
        creator_name: REX_TERMINAL_CREATOR,
        flavor: "com.superlogical.terminal.shell",
        host_id: null,
        placement: "detached",
        window_id: null,
        owner: null,
      }));
  }

  async newBlock(input: RexNewBlockInput): Promise<RexNewBlockResult> {
    this.newBlockLabels.push(input.label ?? "");
    this.#assertReachable();
    this.#throwInjected("session.new_block");
    this.#requireSession(input.session_id);
    this.newBlocks.push({ ...input, options: cloneOptions(input.options) });
    const block = this.#createBlock(input.session_id, {
      label: input.label ?? "",
      options: cloneOptions(input.options),
      status: this.#initialStatus,
    });
    return { block_id: block.block_id, revision: this.#revision++ };
  }

  async blockMethod<T = unknown>(input: RexBlockMethodInput): Promise<T> {
    switch (input.method) {
      case "com.superlogical.terminal.program_status":
        return (await this.programStatus(input.session_id, input.block_id)) as T;
      case "com.superlogical.terminal.process":
        return (await this.process(input.session_id, input.block_id)) as T;
      case "com.superlogical.terminal.format":
        return (await this.format(
          input.session_id,
          input.block_id,
          (input.args ?? {}) as RexFormatInput,
        )) as T;
      case "com.superlogical.terminal.write":
        return (await this.write(
          input.session_id,
          input.block_id,
          String((input.args ?? {})["data"] ?? ""),
        )) as T;
      default:
        throw new RexCallError("method_not_found", input.method);
    }
  }

  async programStatus(sessionId: string, blockId: string): Promise<RexProgramStatus> {
    this.programStatusCalls += 1;
    this.#assertReachable();
    this.#throwInjected("program_status");
    const block = this.#requireBlock(blockId, sessionId);
    return { records: block.records.map((record) => ({ ...record })) };
  }

  async process(sessionId: string, blockId: string): Promise<RexProcess> {
    this.processCalls += 1;
    this.#assertReachable();
    this.#throwInjected("process");
    const block = this.#requireBlock(blockId, sessionId);
    return {
      last_exit: block.last_exit === null ? null : { ...block.last_exit },
      foreground: block.last_exit === null ? this.#foregroundOf(block) : null,
    };
  }

  async format(
    sessionId: string,
    blockId: string,
    input: RexFormatInput = {},
  ): Promise<RexFormat> {
    this.formats.push({ session_id: sessionId, block_id: blockId, input: { ...input } });
    this.#assertReachable();
    this.#throwInjected("format");
    const block = this.#requireBlock(blockId, sessionId);
    return { content: block.screen, id: null, total: null, eof: true };
  }

  async write(sessionId: string, blockId: string, data: string): Promise<RexWriteResult> {
    this.#assertReachable();
    this.#throwInjected("write");
    const block = this.#requireBlock(blockId, sessionId);
    this.writes.push({ session_id: sessionId, block_id: blockId, data });
    block.delivered = true;
    return { bytes_written: data.length };
  }

  async closeBlock(sessionId: string, blockId: string): Promise<RexCloseBlockResult> {
    this.#assertReachable();
    this.#throwInjected("block.close");
    const block = this.#requireBlock(blockId, sessionId);
    this.closes.push({ session_id: sessionId, block_id: blockId });
    block.closed = true;
    this.#blocks.delete(blockId);
    return { block_id: blockId, revision: this.#revision++ };
  }

  async destroySession(sessionId: string): Promise<void> {
    this.#assertReachable();
    this.#throwInjected("session.destroy");
    this.#requireSession(sessionId);
    this.destroyed.push(sessionId);
    this.#sessions.delete(sessionId);
    for (const block of this.#blocks.values()) {
      if (block.session_id === sessionId) this.#blocks.delete(block.block_id);
    }
  }

  // ---------------------------------------------------------------- internals

  #createBlock(
    sessionId: string,
    input: { readonly label: string; readonly options: RexBlockOptions; readonly status: string | null },
  ): FakeRexBlock {
    const blockId = `block-${this.#nextBlock}`;
    this.#nextBlock += 1;
    const block: FakeRexBlock = {
      block_id: blockId,
      session_id: sessionId,
      label: input.label,
      options: input.options,
      created_ms: this.#now(),
      records:
        input.status === null
          ? []
          : [
              {
                id: null,
                state: input.status,
                kind: input.status === "blocked" ? "question" : null,
                progress: null,
                app: null,
                effective_app: null,
                title: null,
                msg: input.status === "blocked" ? this.#blockedMessage : null,
                updated_at: new Date(this.#now()).toISOString(),
              },
            ],
      last_exit: null,
      screen: "",
      closed: false,
      delivered: input.options.initial_input !== undefined,
      turn: 0,
    };
    this.#blocks.set(block.block_id, block);
    return block;
  }

  /** The root record's state word, lower-cased, or `undefined` when there is no root record. */
  #rootStateOf(block: FakeRexBlock): string | undefined {
    const root = block.records.find((record) => record.id === null);
    return root === undefined ? undefined : root.state.trim().toLowerCase();
  }

  #foregroundOf(block: FakeRexBlock): RexProcessInfo {
    const command = block.options.command ?? [];
    return {
      pid: 5000 + Number(block.block_id.replace("block-", "")),
      user_id: 501,
      user: null,
      name: command[0] ?? "terminal",
      path: null,
      script: null,
      cwd: block.options.cwd ?? null,
      argv0: command[0] ?? null,
    };
  }

  #requireSession(sessionId: string): RexSession {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) throw new RexCallError("session_not_found", "session");
    return session;
  }

  #requireBlock(blockId: string, sessionId?: string): FakeRexBlock {
    if (sessionId !== undefined) this.#requireSession(sessionId);
    const block = this.#blocks.get(blockId);
    if (block === undefined) throw new RexCallError("not_found", "block");
    return block;
  }

  #assertReachable(): void {
    if (!this.unreachable) return;
    throw new RexTransportError("cannot reach the rex server at unix:///fake/rex/server.sock", {
      endpoint: "unix:///fake/rex/server.sock",
    });
  }

  #throwInjected(method: FakeRexMethod): void {
    const queue = this.#failures.get(method);
    if (queue === undefined || queue.length === 0) return;
    const code = queue.shift();
    if (code === undefined) return;
    throw new RexCallError(code, method);
  }
}
