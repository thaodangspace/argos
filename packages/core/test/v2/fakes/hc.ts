/**
 * Deterministic Phase 10 hc port fake for unit and E2E process tests.
 *
 * It implements the `HcPort` surface structurally without importing any runtime module from
 * `src/` (the E2E owner process loads this file through Node's type stripping), supports an
 * independent append-only launch ledger and optional file-backed terminal state for restart
 * adoption, and exposes explicit controls for lost replies, delayed launch replies, non-zero
 * exits, invalid output, target-mismatch adoption, label-scan failure and cleanup failure.
 * No socket is opened, no program is spawned and no prompt text is written to the ledger.
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

import type {
  HcFirstMessage,
  HcHello,
  HcKillResult,
  HcListOptions,
  HcPort,
  HcReadOptions,
  HcReadResult,
  HcRemoveResult,
  HcRunInput,
  HcRunResult,
  HcSendInput,
  HcSendResult,
  HcServerStatus,
  HcTemplate,
  HcTerminal,
  HcTerminalStatus,
} from "../../../src/hc/port.js";

export type FakeHcRunOutcome = "success" | "exit-nonzero" | "invalid-output" | "running";
export type FakeHcLaunchBehaviour =
  | "normal"
  | "create-then-lost-reply"
  | "lost-reply-no-create"
  | "hold-reply";
export type FakeHcCleanupFailure = "none" | "inspect" | "kill" | "remove";
export type FakeHcScanFailure = "none" | "transport" | "kind";

export interface FakeHcLaunchRecord {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly template: string | null;
  readonly cwd: string;
  readonly address: string;
  readonly at: number;
  readonly pid: number;
  readonly index: number;
}

interface StoredFakeTerminal {
  address: string;
  name: string | null;
  labels: Record<string, string>;
  argv: string[];
  cwd: string;
  template: string | null;
  state: "live" | "finished";
  statusWord: string | null;
  statusMsg: string | null;
  turn: number;
  exit_code: number | null;
  signal: number | null;
  reason: string | null;
  created_ms: number;
  finished_ms: number | null;
  text: string;
  readComplete: boolean;
  readHow: string;
  readWhy: string | null;
  completion: FakeHcRunOutcome;
  resultText: string | null;
  reported: boolean;
  first_message: HcFirstMessage | null;
}

export interface SeedTerminalInput {
  readonly name?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly template?: string | null;
  readonly state?: "live" | "finished";
  readonly statusWord?: string | null;
  readonly exitCode?: number | null;
  readonly signal?: number | null;
  readonly reason?: string | null;
  readonly text?: string;
  readonly readComplete?: boolean;
  readonly completion?: FakeHcRunOutcome;
}

export interface ReleaseTerminalInput {
  readonly text?: string;
  readonly exitCode?: number;
  readonly signal?: number | null;
  readonly reason?: string;
  readonly statusWord?: string | null;
  readonly statusMsg?: string | null;
  readonly readComplete?: boolean;
  readonly readHow?: string;
  readonly readWhy?: string | null;
}

export interface FakeHcOptions {
  readonly statePath?: string;
  readonly ledgerPath?: string;
  readonly templates?: readonly (
    | string
    | {
        readonly name: string;
        readonly description?: string;
        readonly command?: string;
        readonly error?: string | null;
      }
  )[];
  readonly generation?: number;
  readonly outcomes?: readonly FakeHcRunOutcome[];
  readonly launchBehaviour?: FakeHcLaunchBehaviour;
  readonly successText?: string;
  /** Optional per-launch success text derived in memory from the run input (never persisted as prompt). */
  readonly successTextFor?: (input: HcRunInput) => string;
  readonly invalidText?: string;
  readonly failureText?: string;
  readonly cleanupFailure?: FakeHcCleanupFailure;
  readonly labelScanFailure?: FakeHcScanFailure;
  readonly readComplete?: boolean;
  /** Nonsecret route label/digest for route-bound attempt tests; defaults to statePath. */
  readonly routingIdentity?: string;
  /** Optional barrier invoked after a launch is durably recorded/persisted (before any reply). */
  readonly onCreated?: (record: FakeHcLaunchRecord) => void | Promise<void>;
}

export interface FakeHc extends HcPort {
  readonly routingIdentity: string;
  readonly launches: readonly FakeHcLaunchRecord[];
  readonly kills: readonly string[];
  readonly removes: readonly string[];
  readonly sends: readonly HcSendInput[];
  readonly ledgerPath: string | undefined;
  readonly stateFile: string | undefined;
  cleanupFailure: FakeHcCleanupFailure;
  labelScanFailure: FakeHcScanFailure;
  launchBehaviour: FakeHcLaunchBehaviour;
  /** A mutable per-index outcome override; consumed by launch order unless empty. */
  outcomes: readonly FakeHcRunOutcome[];
  terminals(): readonly HcTerminal[];
  seedTerminal(input?: SeedTerminalInput): HcTerminal;
  releaseTerminal(address: string, input?: ReleaseTerminalInput): HcTerminal;
  releaseLaunchReply(): void;
  pendingLaunchReplies(): number;
}

function frameResultText(body: string): string {
  const bytes = Buffer.from(body, "utf8");
  const digest = createHash("sha256").update(bytes).digest("hex");
  return `ARGOS_V2_RESULT_BEGIN bytes=${String(bytes.byteLength)} sha256=${digest}\n${body}\nARGOS_V2_RESULT_END\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const record: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") record[key] = entry;
  }
  return record;
}

function fakeTransportError(message: string): Error {
  const error = new Error(message);
  error.name = "HcTransportError";
  return error;
}

function fakeKindError(kind: string, method: string): Error {
  const error = new Error(`hc ${method} failed`);
  Object.assign(error, {
    name: "HcKindError",
    kind,
    method,
    argosCode: kind === "not_found" || kind === "machine_unknown" ? "agent_missing" : "step_failed",
  });
  return error;
}

function toBeingTerminal(value: unknown): StoredFakeTerminal | undefined {
  if (!isRecord(value)) return undefined;
  const address = value["address"];
  if (typeof address !== "string" || address.length === 0) return undefined;
  const completion = value["completion"];
  return {
    address,
    name: typeof value["name"] === "string" ? value["name"] : null,
    labels: stringRecord(value["labels"]),
    argv: stringList(value["argv"]),
    cwd: typeof value["cwd"] === "string" ? value["cwd"] : "",
    template: typeof value["template"] === "string" ? value["template"] : null,
    state: value["state"] === "finished" ? "finished" : "live",
    statusWord: typeof value["statusWord"] === "string" ? value["statusWord"] : null,
    statusMsg: typeof value["statusMsg"] === "string" ? value["statusMsg"] : null,
    turn: typeof value["turn"] === "number" ? value["turn"] : 0,
    exit_code: typeof value["exit_code"] === "number" ? value["exit_code"] : null,
    signal: typeof value["signal"] === "number" ? value["signal"] : null,
    reason: typeof value["reason"] === "string" ? value["reason"] : null,
    created_ms: typeof value["created_ms"] === "number" ? value["created_ms"] : 0,
    finished_ms: typeof value["finished_ms"] === "number" ? value["finished_ms"] : null,
    text: typeof value["text"] === "string" ? value["text"] : "",
    readComplete: value["readComplete"] !== false,
    readHow: typeof value["readHow"] === "string" ? value["readHow"] : "screen",
    readWhy: typeof value["readWhy"] === "string" ? value["readWhy"] : null,
    completion:
      completion === "exit-nonzero" || completion === "invalid-output" || completion === "running"
        ? completion
        : "success",
    resultText: typeof value["resultText"] === "string" ? value["resultText"] : null,
    reported: value["reported"] === true,
    first_message: isRecord(value["first_message"])
      ? {
          sent: value["first_message"]["sent"] === true,
          started: typeof value["first_message"]["started"] === "boolean" ? value["first_message"]["started"] : null,
          turn: typeof value["first_message"]["turn"] === "number" ? value["first_message"]["turn"] : null,
          reason: typeof value["first_message"]["reason"] === "string" ? value["first_message"]["reason"] : null,
        }
      : null,
  };
}

function toWireTerminal(stored: StoredFakeTerminal): HcTerminal {
  const status: HcTerminalStatus | null =
    stored.statusWord === null
      ? null
      : {
          state: stored.statusWord,
          msg: stored.statusMsg,
          title: null,
          kind: stored.statusWord === "blocked" ? "question" : null,
          progress: null,
        };
  return {
    address: stored.address,
    name: stored.name,
    state: stored.state,
    status,
    turn: stored.turn,
    exit_code: stored.exit_code,
    signal: stored.signal,
    reason: stored.reason,
    labels: { ...stored.labels },
    argv: [...stored.argv],
    cwd: stored.cwd,
    pid: stored.state === "finished" ? null : 1000 + Number(stored.address.replace(/^t/, "")) || 0,
    created_ms: stored.created_ms,
    finished_ms: stored.finished_ms,
    screen: "exact",
    title: "",
    reported: stored.reported,
    template: stored.template,
    first_message: stored.first_message === null ? null : { ...stored.first_message },
  };
}

export function createFakeHcPort(options: FakeHcOptions = {}): FakeHc {
  const templateEntries = options.templates ?? ["claude"];
  const templates = templateEntries.map((entry) => (typeof entry === "string" ? entry : entry.name));
  const generation = options.generation ?? 1;
  const successText = options.successText ?? frameResultText(JSON.stringify({ areas: ["auth"] }));
  const invalidText = options.invalidText ?? "not structured json";
  const failureText = options.failureText ?? '{"areas":["ignored"]}';
  const defaultReadComplete = options.readComplete ?? true;
  const launches: FakeHcLaunchRecord[] = [];
  const kills: string[] = [];
  const removes: string[] = [];
  const sends: HcSendInput[] = [];
  const terminals = new Map<string, StoredFakeTerminal>();
  const pendingReplies: Array<() => void> = [];
  let nextAddress = 1;
  let launchIndex = 0;
  let loaded = false;

  const stateDir = options.statePath;
  const stateFile = stateDir === undefined ? undefined : join(stateDir, "fake-hc-state.json");
  const ledgerPath = options.ledgerPath ?? (stateDir === undefined ? undefined : join(stateDir, "fake-hc-launches.jsonl"));
  const routeSeed = options.routingIdentity ?? stateDir ?? "argos-v2-fake-hc";
  const routingIdentity = /^[0-9a-f]{64}$/u.test(routeSeed)
    ? routeSeed
    : createHash("sha256").update(`argos-v2-fake-hc:${routeSeed}`).digest("hex");

  const load = (): void => {
    if (loaded) return;
    loaded = true;
    if (stateDir !== undefined) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    if (stateFile !== undefined && existsSync(stateFile)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(stateFile, "utf8"));
        if (isRecord(parsed)) {
          const rows = Array.isArray(parsed["terminals"]) ? parsed["terminals"] : [];
          for (const row of rows) {
            const terminal = toBeingTerminal(row);
            if (terminal !== undefined) terminals.set(terminal.address, terminal);
          }
          if (typeof parsed["nextAddress"] === "number") nextAddress = Math.max(nextAddress, parsed["nextAddress"]);
        }
      } catch {
        // Corrupt snapshot is ignored; ledger below still records launches.
      }
    }
    if (ledgerPath !== undefined && existsSync(ledgerPath)) {
      try {
        for (const line of readFileSync(ledgerPath, "utf8").split("\n")) {
          const text = line.trim();
          if (text.length === 0) continue;
          const record = JSON.parse(text) as FakeHcLaunchRecord;
          if (typeof record.index === "number" && record.index >= launchIndex) launchIndex = record.index + 1;
          launches.push(record);
          const address = record.address;
          if (!terminals.has(address)) {
            const stored: StoredFakeTerminal = {
              address,
              name: record.name,
              labels: { ...record.labels },
              argv: record.template === null ? [] : [record.template],
              cwd: record.cwd,
              template: record.template,
              state: "live",
              statusWord: "working",
              statusMsg: null,
              turn: 0,
              exit_code: null,
              signal: null,
              reason: null,
              created_ms: record.at,
              finished_ms: null,
              text: "",
              readComplete: defaultReadComplete,
              readHow: "screen",
              readWhy: null,
              completion: "success",
              resultText: null,
              reported: true,
              first_message: { sent: true, started: true, turn: 0, reason: null },
            };
            terminals.set(address, stored);
          }
        }
      } catch {
        // A torn final ledger line is ignored.
      }
    }
  };

  const persist = (): void => {
    if (stateFile === undefined) return;
    const temporary = `${stateFile}.tmp-${process.pid}`;
    writeFileSync(
      temporary,
      `${JSON.stringify({ version: 1, nextAddress, terminals: [...terminals.values()] }, null, 2)}\n`,
      { mode: 0o600 },
    );
    renameSync(temporary, stateFile);
  };

  const appendLedger = (record: FakeHcLaunchRecord): void => {
    if (ledgerPath === undefined) return;
    appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    chmodSync(ledgerPath, 0o600);
  };

  const lookup = (addressOrName: string): StoredFakeTerminal | undefined => {
    load();
    const byAddress = terminals.get(addressOrName);
    if (byAddress !== undefined) return byAddress;
    for (const terminal of terminals.values()) {
      if (terminal.name === addressOrName) return terminal;
    }
    return undefined;
  };

  const required = (addressOrName: string, method: string): StoredFakeTerminal => {
    const terminal = lookup(addressOrName);
    if (terminal === undefined) throw fakeKindError("not_found", method);
    return terminal;
  };

  const finishForOutcome = (terminal: StoredFakeTerminal, outcome: FakeHcRunOutcome): void => {
    if (terminal.state === "finished" || outcome === "running") return;
    terminal.state = "finished";
    terminal.statusWord = null;
    terminal.statusMsg = null;
    terminal.finished_ms = Date.now();
    terminal.turn = Math.max(terminal.turn, 1);
    if (outcome === "exit-nonzero") {
      terminal.exit_code = 1;
      terminal.signal = null;
      terminal.reason = "exited";
      terminal.text = failureText;
    } else if (outcome === "invalid-output") {
      terminal.exit_code = 0;
      terminal.signal = null;
      terminal.reason = "exited";
      terminal.text = invalidText;
    } else {
      terminal.exit_code = 0;
      terminal.signal = null;
      terminal.reason = "exited";
      terminal.text = terminal.resultText ?? successText;
    }
  };

  const fake: FakeHc = {
    routingIdentity,
    launches,
    kills,
    removes,
    sends,
    ledgerPath,
    stateFile,
    cleanupFailure: options.cleanupFailure ?? "none",
    labelScanFailure: options.labelScanFailure ?? "none",
    launchBehaviour: options.launchBehaviour ?? "normal",
    outcomes: options.outcomes ?? [],

    terminals(): readonly HcTerminal[] {
      load();
      return [...terminals.values()].map(toWireTerminal);
    },

    seedTerminal(input: SeedTerminalInput = {}): HcTerminal {
      load();
      const address = `t${String(nextAddress)}`;
      nextAddress += 1;
      const template = input.template ?? null;
      const stored: StoredFakeTerminal = {
        address,
        name: input.name === undefined ? null : input.name,
        labels: { ...(input.labels ?? {}) },
        argv: input.argv === undefined ? (template === null ? [] : [template]) : [...input.argv],
        cwd: input.cwd ?? "",
        template,
        state: input.state ?? "finished",
        statusWord: input.statusWord === undefined ? null : input.statusWord,
        statusMsg: null,
        turn: 1,
        exit_code: input.exitCode === undefined ? null : input.exitCode,
        signal: input.signal === undefined ? null : input.signal,
        reason: input.reason === undefined ? null : input.reason,
        created_ms: Date.now(),
        finished_ms: input.state === "live" ? null : Date.now(),
        text: input.text ?? "",
        readComplete: input.readComplete ?? defaultReadComplete,
        readHow: "screen",
        readWhy: null,
        completion: input.completion ?? "success",
        resultText: null,
        reported: true,
        first_message: { sent: true, started: true, turn: 0, reason: null },
      };
      terminals.set(address, stored);
      persist();
      return toWireTerminal(stored);
    },

    releaseTerminal(address: string, input: ReleaseTerminalInput = {}): HcTerminal {
      const terminal = required(address, "terminal.get");
      terminal.state = "finished";
      terminal.statusWord = input.statusWord === undefined ? null : input.statusWord;
      terminal.statusMsg = input.statusMsg ?? null;
      terminal.exit_code = input.exitCode === undefined ? 0 : input.exitCode;
      terminal.signal = input.signal === undefined ? null : input.signal;
      terminal.reason = input.reason === undefined ? "exited" : input.reason;
      terminal.finished_ms = Date.now();
      if (input.text !== undefined) terminal.text = input.text;
      if (input.readComplete !== undefined) terminal.readComplete = input.readComplete;
      if (input.readHow !== undefined) terminal.readHow = input.readHow;
      if (input.readWhy !== undefined) terminal.readWhy = input.readWhy;
      terminal.completion = "success";
      persist();
      return toWireTerminal(terminal);
    },

    releaseLaunchReply(): void {
      const resolvers = pendingReplies.splice(0, pendingReplies.length);
      for (const resolve of resolvers) resolve();
    },

    pendingLaunchReplies(): number {
      return pendingReplies.length;
    },

    async hello(): Promise<HcHello> {
      return {
        generation,
        version: "fake-v2",
        core: { id: "fake-v2-core", name: "fake-hc-v2" },
        framed: false,
        methods: [
          "hello",
          "server.status",
          "templates.list",
          "terminal.run",
          "terminal.get",
          "terminal.list",
          "terminal.send",
          "terminal.read",
          "terminal.kill",
          "terminal.rm",
        ],
        features: ["status"],
      };
    },

    async serverStatus(): Promise<HcServerStatus> {
      load();
      const all = [...terminals.values()];
      return {
        core: { id: "fake-v2-core", name: "fake-hc-v2" },
        pid: process.pid,
        version: "fake-v2",
        uptimeMs: 0,
        live: all.filter((terminal) => terminal.state === "live").length,
        finished: all.filter((terminal) => terminal.state === "finished").length,
      };
    },

    async templatesList(): Promise<HcTemplate[]> {
      return templates.map((name) => ({
        name,
        description: `${name} template`,
        command: name,
        error: null,
      }));
    },

    async runTerminal(input: HcRunInput): Promise<HcRunResult> {
      load();
      if (fake.launchBehaviour === "lost-reply-no-create") {
        throw fakeTransportError("lost launch reply before creation");
      }
      const name = input.name ?? null;
      if (name !== null && [...terminals.values()].some((terminal) => terminal.name === name && terminal.state === "live")) {
        throw fakeKindError("name_taken", "terminal.run");
      }
      const address = `t${String(nextAddress)}`;
      nextAddress += 1;
      const first = input.argv[0];
      const template =
        first !== undefined && templates.includes(first)
          ? first
          : first !== undefined && input.argv.length === 2 && templates.includes(first)
            ? first
            : first !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(first) && input.argv.length >= 2
              ? first
              : null;
      const index = launchIndex;
      launchIndex += 1;
      const at = Date.now();
      const outcome =
        fake.outcomes.length === 0
          ? "success"
          : (fake.outcomes[Math.min(index, fake.outcomes.length - 1)] as FakeHcRunOutcome);
      const stored: StoredFakeTerminal = {
        address,
        name,
        labels: { ...(input.labels ?? {}) },
        argv: [...input.argv],
        cwd: input.cwd ?? "",
        template,
        state: "live",
        statusWord: "working",
        statusMsg: null,
        turn: 0,
        exit_code: null,
        signal: null,
        reason: null,
        created_ms: at,
        finished_ms: null,
        text: "",
        readComplete: defaultReadComplete,
        readHow: "screen",
        readWhy: null,
        completion: outcome,
        resultText: options.successTextFor?.(input) ?? null,
        reported: true,
        first_message: { sent: true, started: true, turn: 0, reason: null },
      };
      terminals.set(address, stored);
      const record: FakeHcLaunchRecord = {
        name: name ?? address,
        labels: { ...stored.labels },
        template,
        cwd: stored.cwd,
        address,
        at,
        pid: process.pid,
        index,
      };
      launches.push(record);
      appendLedger(record);
      persist();
      if (options.onCreated !== undefined) {
        await options.onCreated(record);
      }
      if (fake.launchBehaviour === "create-then-lost-reply") {
        throw fakeTransportError("lost launch reply after creation");
      }
      if (fake.launchBehaviour === "hold-reply") {
        await new Promise<void>((resolve) => {
          pendingReplies.push(resolve);
        });
      }
      return { ...toWireTerminal(stored), output: null };
    },

    async getTerminal(terminal: string): Promise<HcTerminal> {
      const stored = required(terminal, "terminal.get");
      if (stored.state === "live" && stored.completion !== "running") {
        finishForOutcome(stored, stored.completion);
        persist();
      }
      return toWireTerminal(stored);
    },

    async listTerminals(listOptions: HcListOptions = {}): Promise<HcTerminal[]> {
      load();
      if (fake.labelScanFailure === "transport") {
        throw fakeTransportError("label scan transport failure");
      }
      if (fake.labelScanFailure === "kind") {
        throw fakeKindError("invalid_params", "terminal.list");
      }
      const labels = listOptions.labels ?? {};
      return [...terminals.values()]
        .filter((terminal) => listOptions.all === true || terminal.state === "live")
        .filter((terminal) =>
          Object.entries(labels).every(([key, value]) => terminal.labels[key] === value),
        )
        .map(toWireTerminal);
    },

    async sendText(input: HcSendInput): Promise<HcSendResult> {
      sends.push({ ...input });
      return { turn: 0, status: "working", started: true };
    },

    async readTerminal(terminal: string, _readOptions?: HcReadOptions): Promise<HcReadResult> {
      const stored = required(terminal, "terminal.read");
      return {
        text: stored.text,
        complete: stored.readComplete,
        how: stored.readHow,
        why: stored.readWhy,
      };
    },

    async killTerminal(terminal: string): Promise<HcKillResult> {
      const stored = required(terminal, "terminal.kill");
      if (fake.cleanupFailure === "kill") {
        throw fakeTransportError("kill reply lost");
      }
      if (stored.state === "finished") throw fakeKindError("finished", "terminal.kill");
      kills.push(stored.address);
      stored.state = "finished";
      stored.statusWord = null;
      stored.exit_code = null;
      stored.signal = 15;
      stored.reason = "killed";
      stored.finished_ms = Date.now();
      persist();
      return { killed: stored.address };
    },

    async removeTerminal(terminal: string): Promise<HcRemoveResult> {
      const stored = required(terminal, "terminal.rm");
      if (fake.cleanupFailure === "remove") {
        throw fakeTransportError("remove reply lost");
      }
      if (stored.state === "live") throw fakeKindError("live", "terminal.rm");
      removes.push(stored.address);
      terminals.delete(stored.address);
      persist();
      return { removed: stored.address };
    },
  };
  return fake;
}
